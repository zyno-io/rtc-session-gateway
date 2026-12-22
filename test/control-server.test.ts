import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import test from 'node:test';

import WebSocket from 'ws';

import { CallRegistry } from '../src/call-registry';
import { ControlConnectionUnavailableError, ControlHub } from '../src/control-hub';
import { ControlServer } from '../src/control-server';
import { loadConfig } from '../src/config';
import { createHttpApp, GatewayController } from '../src/http-server';
import { GatewayMediaController } from '../src/media-controller';
import { SessionCommandHandler } from '../src/session-commands';
import { SipDialRejectedError } from '../src/sipbridge-signaling';

test('control websocket registers routes and supports gateway-initiated requests', async () => {
    const registry = new CallRegistry();
    const gateway: GatewayController = {
        isConnected: true,
        reinvite: async () => ({ sdp: 'remote-sdp' }),
        bye: async () => {}
    };
    const hub = new ControlHub(1_000);
    const server = http.createServer(createHttpApp(registry, gateway));
    new ControlServer(server, { CONTROL_WS_PATH: '/control' }, hub, new SessionCommandHandler(registry, gateway));
    await listen(server);

    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/control`);
    const messages: any[] = [];
    ws.on('message', data => {
        const message = JSON.parse(data.toString());
        messages.push(message);
        if (message.type === 'request' && message.method === 'sip.invite') {
            ws.send(
                JSON.stringify({
                    type: 'response',
                    id: message.id,
                    ok: true,
                    result: { action: 'reject', status: 486, reason: 'Busy Here' }
                })
            );
        }
    });

    try {
        await once(ws, 'open');
        await waitFor(() => messages.some(message => message.event === 'control.connected'));

        ws.send(
            JSON.stringify({
                type: 'request',
                id: 'register-1',
                method: 'route.register',
                params: { routes: [{ match: 'exact', value: 'support' }] }
            })
        );
        await waitFor(() => messages.some(message => message.type === 'response' && message.id === 'register-1'));

        const route = hub.findRoute({
            destinationUri: 'sip:support@example.net',
            destinationUser: 'support'
        });
        assert.equal(route?.route.value, 'support');

        const response = await hub.request(route!.connectionId, 'sip.invite', { callId: 'call-1' });
        assert.deepEqual(response, { action: 'reject', status: 486, reason: 'Busy Here' });
    } finally {
        ws.close();
        server.close();
    }
});

test('outbound SIP rejection retains the carrier status and reason over the control websocket', async () => {
    const registry = new CallRegistry();
    const gateway: GatewayController = {
        isConnected: true,
        createOutbound: async () => {
            throw new SipDialRejectedError(486, 'Busy Here');
        },
        reinvite: async () => ({ sdp: 'remote-sdp' }),
        bye: async () => {}
    };
    const hub = new ControlHub(1_000);
    const server = http.createServer(createHttpApp(registry, gateway));
    new ControlServer(server, { CONTROL_WS_PATH: '/control' }, hub, new SessionCommandHandler(registry, gateway));
    await listen(server);
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/control`);
    const messages: any[] = [];
    ws.on('message', data => messages.push(JSON.parse(data.toString())));
    try {
        await once(ws, 'open');
        ws.send(
            JSON.stringify({
                type: 'request',
                id: 'outbound-1',
                method: 'sip.createOutbound',
                params: { requestUri: 'sip:target@example.net', sdp: 'offer' }
            })
        );
        await waitFor(() => messages.some(message => message.type === 'response' && message.id === 'outbound-1'));
        const reply = messages.find(message => message.type === 'response' && message.id === 'outbound-1');
        assert.equal(reply.ok, false);
        assert.deepEqual(reply.error, {
            code: 'SIP_REJECTED',
            message: 'SIP 486 Busy Here',
            details: { sipStatus: 486, sipReason: 'Busy Here' }
        });
    } finally {
        ws.close();
        server.close();
    }
});

test('control websocket rejects missing bearer token when configured', async () => {
    const registry = new CallRegistry();
    const gateway: GatewayController = {
        isConnected: true,
        reinvite: async () => ({ sdp: 'remote-sdp' }),
        bye: async () => {}
    };
    const hub = new ControlHub(1_000);
    const server = http.createServer(createHttpApp(registry, gateway));
    new ControlServer(server, { CONTROL_WS_PATH: '/control', CONTROL_AUTH_TOKEN: 'secret' }, hub, new SessionCommandHandler(registry, gateway));
    await listen(server);

    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/control`);
    try {
        const [err] = await once(ws, 'error');
        assert.match(String((err as Error).message), /401/);
    } finally {
        server.close();
    }
});

test('gateway-initiated response must come from the requested control connection', async () => {
    const { server, hub } = await startControlServer();
    const wsA = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/control`);
    const wsB = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/control`);
    const messagesA: any[] = [];
    const messagesB: any[] = [];
    wsA.on('message', data => messagesA.push(JSON.parse(data.toString())));
    wsB.on('message', data => messagesB.push(JSON.parse(data.toString())));

    try {
        await Promise.all([once(wsA, 'open'), once(wsB, 'open')]);
        const connectionIdA = (await waitForMessage(messagesA, message => message.event === 'control.connected')).data.connectionId;
        await waitForMessage(messagesB, message => message.event === 'control.connected');

        const pending = hub.request(connectionIdA, 'sip.reinvite', { sessionId: 'call-1' }, 1_000);
        const request = await waitForMessage(messagesA, message => message.type === 'request' && message.method === 'sip.reinvite');

        wsB.send(
            JSON.stringify({
                type: 'response',
                id: request.id,
                ok: true,
                result: { sdp: 'wrong-sdp' }
            })
        );

        const early = await Promise.race([pending.then(() => 'resolved'), delay(50).then(() => 'pending')]);
        assert.equal(early, 'pending');

        wsA.send(
            JSON.stringify({
                type: 'response',
                id: request.id,
                ok: true,
                result: { sdp: 'right-sdp' }
            })
        );
        assert.deepEqual(await pending, { sdp: 'right-sdp' });
    } finally {
        wsA.close();
        wsB.close();
        server.close();
    }
});

test('pending gateway-initiated request is rejected when its control connection closes', async () => {
    const { server, hub } = await startControlServer();
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/control`);
    const messages: any[] = [];
    ws.on('message', data => messages.push(JSON.parse(data.toString())));

    try {
        await once(ws, 'open');
        const connectionId = (await waitForMessage(messages, message => message.event === 'control.connected')).data.connectionId;
        const pending = hub.request(connectionId, 'sip.invite', { callId: 'call-1' }, 10_000);
        await waitForMessage(messages, message => message.type === 'request' && message.method === 'sip.invite');
        ws.close();

        await assert.rejects(pending, (err: unknown) => err instanceof ControlConnectionUnavailableError);
    } finally {
        server.close();
    }
});

test('duplicate route registration is rejected deterministically', async () => {
    const { server } = await startControlServer();
    const wsA = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/control`);
    const wsB = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/control`);
    const messagesA: any[] = [];
    const messagesB: any[] = [];
    wsA.on('message', data => messagesA.push(JSON.parse(data.toString())));
    wsB.on('message', data => messagesB.push(JSON.parse(data.toString())));

    try {
        await Promise.all([once(wsA, 'open'), once(wsB, 'open')]);
        await waitForMessage(messagesA, message => message.event === 'control.connected');
        await waitForMessage(messagesB, message => message.event === 'control.connected');

        wsA.send(
            JSON.stringify({
                type: 'request',
                id: 'register-a',
                method: 'route.register',
                params: { routes: [{ match: 'exact', value: 'support' }] }
            })
        );
        const accepted = await waitForMessage(messagesA, message => message.id === 'register-a');
        assert.equal(accepted.ok, true);

        wsB.send(
            JSON.stringify({
                type: 'request',
                id: 'register-b',
                method: 'route.register',
                params: { routes: [{ match: 'exact', value: 'support' }] }
            })
        );
        const rejected = await waitForMessage(messagesB, message => message.id === 'register-b');
        assert.equal(rejected.ok, false);
        assert.equal(rejected.error.code, 'ROUTE_CONFLICT');
    } finally {
        wsA.close();
        wsB.close();
        server.close();
    }
});

test('holdsRoute requires the winning connection with an OPEN socket', () => {
    const hub = new ControlHub(1_000);
    const fake = (readyState: number) => Object.assign(new EventEmitter(), { readyState }) as unknown as WebSocket;
    const owner = fake(WebSocket.OPEN);
    const ownerId = hub.registerConnection(owner);
    hub.setRoutes(ownerId, [{ match: 'userPrefix', value: 'alice' }]);
    const destination = { destinationUri: 'sip:alice@example.com', destinationUser: 'alice' };
    assert.equal(hub.holdsRoute(ownerId, destination), true);
    (owner as unknown as { readyState: number }).readyState = WebSocket.CLOSING;
    assert.equal(hub.holdsRoute(ownerId, destination), false, 'a closing socket cannot terminate a committed call');
});

test('websocket session commands preserve not-found error parity', async () => {
    const { server } = await startControlServer();
    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/control`);
    const messages: any[] = [];
    ws.on('message', data => messages.push(JSON.parse(data.toString())));

    try {
        await once(ws, 'open');
        await waitForMessage(messages, message => message.event === 'control.connected');
        ws.send(
            JSON.stringify({
                type: 'request',
                id: 'get-missing',
                method: 'session.get',
                params: { sessionId: 'missing' }
            })
        );
        const response = await waitForMessage(messages, message => message.id === 'get-missing');
        assert.equal(response.ok, false);
        assert.equal(response.error.code, 'NOT_FOUND');
    } finally {
        ws.close();
        server.close();
    }
});

test('websocket-created media sessions receive the owner control connection id', async () => {
    const registry = new CallRegistry();
    const gateway: GatewayController = {
        isConnected: true,
        reinvite: async () => ({ sdp: 'remote-sdp' }),
        bye: async () => {}
    };
    const media = new FakeMediaController();
    const hub = new ControlHub(1_000);
    const server = http.createServer(createHttpApp(registry, gateway, media));
    new ControlServer(server, { CONTROL_WS_PATH: '/control' }, hub, new SessionCommandHandler(registry, gateway, media));
    await listen(server);

    const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as any).port}/control`);
    const messages: any[] = [];
    ws.on('message', data => messages.push(JSON.parse(data.toString())));

    try {
        await once(ws, 'open');
        const connected = await waitForMessage(messages, message => message.event === 'control.connected');
        ws.send(
            JSON.stringify({
                type: 'request',
                id: 'create-session',
                method: 'session.create',
                params: { callId: 'call-1' }
            })
        );
        const response = await waitForMessage(messages, message => message.id === 'create-session');
        assert.equal(response.ok, true);
        assert.deepEqual(media.createSessionCalls, [{ callId: 'call-1', ownerConnectionId: connected.data.connectionId }]);
    } finally {
        ws.close();
        server.close();
    }
});

test('production config requires control auth unless explicitly disabled', () => {
    assert.throws(() => loadConfig({ NODE_ENV: 'production' } as NodeJS.ProcessEnv), /CONTROL_AUTH_TOKEN/);
    const config = loadConfig({
        NODE_ENV: 'production',
        CONTROL_AUTH_MODE: 'none'
    } as NodeJS.ProcessEnv);
    assert.equal(config.CONTROL_AUTH_MODE, 'none');
});

test('retired SRF configuration fails closed', () => {
    assert.throws(() => loadConfig({ DRACHTIO_HOST: 'old' }), /Removed SRF/);
    assert.throws(() => loadConfig({ RTPBRIDGE_ENDPOINTS_FILE: '/old-v1.json' }), /catalog-v1/);
});

test('coturn credential configuration defaults to an all-day lifetime and validates overrides', () => {
    assert.equal(loadConfig({} as NodeJS.ProcessEnv).COTURN_CREDENTIAL_TTL_SECONDS, 86_400);
    const config = loadConfig({
        COTURN_AUTH_SECRET: 'turn-secret',
        COTURN_CREDENTIAL_TTL_SECONDS: '43200'
    } as NodeJS.ProcessEnv);
    assert.equal(config.COTURN_AUTH_SECRET, 'turn-secret');
    assert.equal(config.COTURN_CREDENTIAL_TTL_SECONDS, 43_200);
    assert.throws(() => loadConfig({ COTURN_CREDENTIAL_TTL_SECONDS: '0' } as NodeJS.ProcessEnv), /positive integer/);
});

async function listen(server: http.Server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
}

async function startControlServer() {
    const registry = new CallRegistry();
    const gateway: GatewayController = {
        isConnected: true,
        reinvite: async () => ({ sdp: 'remote-sdp' }),
        bye: async () => {}
    };
    const hub = new ControlHub(1_000);
    const server = http.createServer(createHttpApp(registry, gateway));
    new ControlServer(server, { CONTROL_WS_PATH: '/control' }, hub, new SessionCommandHandler(registry, gateway));
    await listen(server);
    return { server, hub };
}

async function waitFor(predicate: () => boolean) {
    const start = Date.now();
    while (!predicate()) {
        if (Date.now() - start > 1_000) throw new Error('Timed out waiting for condition');
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

async function waitForMessage<T>(messages: T[], predicate: (message: T) => boolean): Promise<T> {
    const start = Date.now();
    while (true) {
        const message = messages.find(predicate);
        if (message) return message;
        if (Date.now() - start > 1_000) throw new Error('Timed out waiting for message');
        await delay(10);
    }
}

function delay(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

class FakeMediaController implements GatewayMediaController {
    createSessionCalls: unknown[] = [];

    list = () => [];
    get = () => undefined;
    async createSession(params?: { callId?: string; ownerConnectionId?: string }) {
        this.createSessionCalls.push(params);
        return {
            sessionId: 'media-session-1',
            callId: params?.callId,
            backendId: 'rtpbridge-0',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            endpoints: []
        };
    }
    async destroySession() {}
    async createWebrtcOffer() {
        return { endpointId: 'webrtc-1', sdpOffer: 'offer-sdp' };
    }
    async createWebrtcFromOffer() {
        return { endpointId: 'webrtc-1', sdpAnswer: 'answer-sdp' };
    }
    async acceptWebrtcAnswer() {
        return { ok: true as const };
    }
    async acceptWebrtcOffer() {
        return { sdpAnswer: 'answer-sdp' };
    }
    async restartIce() {
        return { sdpOffer: 'offer-sdp', offerGeneration: 1 };
    }
    async createRtpOffer() {
        return { endpointId: 'rtp-1', sdpOffer: 'offer-sdp' };
    }
    async createRtpFromOffer() {
        return { endpointId: 'rtp-1', sdpAnswer: 'answer-sdp' };
    }
    async acceptRtpAnswer() {
        return { ok: true as const };
    }
    async rtpReinvite() {
        return { sdpAnswer: 'answer-sdp' };
    }
    async play() {
        return { endpointId: 'file-1' };
    }
    async playAndWait() {
        return { played: true };
    }
    async stopMedia() {
        return { ok: true as const };
    }
    async updateDirection() {
        return { ok: true as const };
    }
    async bridge() {
        return {
            sessionId: 'media-session-1',
            endpointId: 'bridge-1',
            targetSessionId: 'media-session-2',
            targetEndpointId: 'bridge-2'
        };
    }
    async unbridge() {
        return { ok: true as const };
    }
    async gather() {
        return { digits: '', reason: 'timeout' as const };
    }
    async playAndGather() {
        return { digits: '', reason: 'timeout' as const, playbackEndpointId: 'file-1' };
    }
    async leaveMessage() {
        return {
            terminator: 'silence' as const,
            messagePlayed: true
        };
    }
    async injectDtmf() {
        return { ok: true as const };
    }
    async startRecording() {
        return { recordingId: 'rec-1' };
    }
    async stopRecording() {
        return { filePath: '/tmp/rec.pcap', durationMs: 0, packets: 0 };
    }
    async listRecordings() {
        return { recordings: [], total: 0, skip: 0, limit: 100 };
    }
    async downloadRecording() {
        return { status: 200, headers: {}, stream: Readable.from([]) };
    }
    async mergeRecordings() {
        return { status: 200, headers: {}, stream: Readable.from([]) };
    }
    async deleteRecording() {
        return { deleted: true as const };
    }
}

test('an upgrade to the wrong path is answered 404 and closed, and a reset does not raise an uncaught exception', async () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    new ControlServer(server, { CONTROL_WS_PATH: '/control' }, new ControlHub(1_000), {} as any);
    await listen(server);
    const port = (server.address() as any).port;
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
        const head = 'GET /other HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';
        const normal = net.connect(port, '127.0.0.1');
        normal.on('error', () => {});
        normal.write(head);
        let reply = '';
        normal.on('data', chunk => (reply += chunk.toString()));
        await once(normal, 'close');
        assert.match(reply, /^HTTP\/1\.1 404 Not Found/);

        const reset = net.connect(port, '127.0.0.1');
        reset.on('error', () => {});
        await once(reset, 'connect');
        reset.write(head);
        await new Promise(resolve => setTimeout(resolve, 50));
        reset.resetAndDestroy();
        await new Promise(resolve => setTimeout(resolve, 100));
        assert.deepEqual(uncaught, []);
    } finally {
        process.off('uncaughtException', onUncaught);
        await new Promise(resolve => server.close(resolve));
    }
});

test('upgrade handler installs a socket error listener: a late socket error is absorbed and destroys the socket', () => {
    const server = new EventEmitter() as unknown as http.Server;
    new ControlServer(server, { CONTROL_WS_PATH: '/control' }, new ControlHub(1_000), {} as any);
    const socket = new EventEmitter() as EventEmitter & { write(data: string): void; destroy(): void; destroyed: number };
    socket.destroyed = 0;
    socket.write = () => {};
    socket.destroy = () => {
        socket.destroyed++;
    };
    server.emit('upgrade', { url: '/other', headers: {} }, socket, Buffer.alloc(0));
    assert.equal(socket.destroyed, 1, 'wrong path closed');
    assert.ok(socket.listenerCount('error') >= 1, 'error listener installed');
    // Without a listener EventEmitter throws on 'error'; with the fix the error is absorbed and the socket destroyed again.
    assert.doesNotThrow(() => socket.emit('error', new Error('ECONNRESET')));
    assert.equal(socket.destroyed, 2);
});
