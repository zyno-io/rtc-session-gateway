import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import WebSocket, { type ClientOptions } from 'ws';

import { scrubControlError, scrubRtpbridgeEvent, scrubRtpbridgeRequest, scrubRtpbridgeResponse } from './control-log';
import { BaseLogger } from './logger';
import type { RtpOfferOptions } from './media-controller';

export interface RtpbridgeClientOptions {
    url: string;
    backendId?: string;
    timeoutMs?: number;
    connectionTimeoutMs?: number;
    websocketOptions?: ClientOptions & { servername?: string };
    iceUrls?: string[];
}

export interface FileEndpointParams {
    source: string;
    loopCount?: number | null;
    startMs?: number;
    timeoutMs?: number;
    cacheTtlSecs?: number;
    shared?: boolean;
    protected?: boolean;
    headers?: Record<string, string>;
}

export interface RecordingResult {
    filePath: string;
    durationMs: number;
    packets: number;
}

export interface VadOptions {
    silenceIntervalMs?: number;
    speechThreshold?: number;
}

export interface RtpbridgeServerInfo {
    hostname: string;
    version?: string;
    mediaIp: string | string[];
    capabilities?: string[];
}

export interface RtpbridgeProtectionState {
    revision: number;
    state: 'inactive' | 'active' | 'faulted' | 'draining';
    modeId: string | null;
    authorizedParticipants: string[];
}

export interface RtpbridgeDtmfReceiver {
    endpointId: string;
    digits: EventEmitter;
    closed: AbortSignal;
    close(): void;
}

export interface RtpbridgeDtmfEvent {
    endpointId: string;
    digit: string;
    durationMs: number;
    sensitive?: boolean;
}

/** A request whose response never arrived: rtpbridge may still have executed it. */
export class RtpbridgeTimeoutError extends Error {
    constructor(readonly method: string) {
        super(`rtpbridge request timed out: ${method}`);
        this.name = 'RtpbridgeTimeoutError';
    }
}

/** An error response from rtpbridge, preserving its backend error code (e.g. SESSION_UNRESPONSIVE). */
export class RtpbridgeRequestError extends Error {
    constructor(
        message: string,
        readonly code?: string
    ) {
        super(message);
        this.name = 'RtpbridgeRequestError';
    }
}

export interface RtpbridgeRecordingInfo {
    recordingId: string;
    endpointId?: string | null;
    filePath: string;
    state: 'active' | 'stopped';
}

interface PendingRequest {
    resolve: (value: any) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
    method: string;
}

export class RtpbridgeClient extends EventEmitter {
    get iceUrls() {
        return this.options.iceUrls;
    }
    private logger = BaseLogger.child({ ns: 'RtpbridgeClient' });
    private ws: WebSocket;
    private ready: Promise<void>;
    private pending = new Map<string, PendingRequest>();
    private closeHandlers: Array<() => void> = [];
    private intentionalClose = false;
    private pingInterval?: NodeJS.Timeout;

    constructor(private options: RtpbridgeClientOptions) {
        super();
        this.ws = new WebSocket(options.url, options.websocketOptions);
        this.ws.on('message', data => {
            let raw: string;
            try {
                raw = data.toString();
            } catch {
                return;
            }
            this.handleMessage(raw);
        });
        this.ws.on('error', err => {
            this.rejectAllPending(err);
            this.fireCloseHandlers();
        });
        this.ws.on('close', () => {
            this.rejectAllPending(new Error('rtpbridge socket closed'));
            this.fireCloseHandlers();
        });

        const connectionTimeoutMs = options.connectionTimeoutMs ?? 5_000;
        this.ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.ws.close();
                reject(new Error(`rtpbridge connection timeout after ${connectionTimeoutMs}ms`));
            }, connectionTimeoutMs);

            this.ws.once('open', () => {
                clearTimeout(timer);
                this.logger.info({ url: options.url, backendId: options.backendId }, 'rtpbridge socket open');
                resolve();
            });
            this.ws.once('error', err => {
                clearTimeout(timer);
                reject(err);
            });
        });
        this.ready.catch(err => this.logger.debug({ err }, 'rtpbridge ready promise rejected'));
        this.ready
            .then(() => {
                this.pingInterval = setInterval(() => {
                    if (this.ws.readyState === WebSocket.OPEN) this.ws.ping();
                }, 30_000);
            })
            .catch(() => {});
    }

    get backendId() {
        return this.options.backendId;
    }

    get backendHost() {
        try {
            return new URL(this.options.url).hostname;
        } catch {
            return undefined;
        }
    }

    async getServerInfo(): Promise<RtpbridgeServerInfo> {
        return this.sendRequest('server.info', {});
    }

    async createSession(): Promise<string> {
        const response = await this.sendRequest('session.create', {});
        if (typeof response.sessionId !== 'string' || !response.sessionId) {
            throw new Error('session.create returned no sessionId');
        }
        return response.sessionId;
    }

    async destroySession(sessionId: string): Promise<void> {
        await this.sendRequest('session.destroy', { sessionId });
    }

    async createWebrtcOffer(sessionId: string, params: { direction?: string } = {}): Promise<{ endpointId: string; sdpOffer: string }> {
        return this.sendRequest('endpoint.webrtc.create_offer', { sessionId, ...params });
    }

    async createWebrtcFromOffer(sessionId: string, params: { sdp: string; direction?: string }): Promise<{ endpointId: string; sdpAnswer: string }> {
        return this.sendRequest('endpoint.webrtc.create_from_offer', { sessionId, ...params });
    }

    async acceptWebrtcAnswer(endpointId: string, sdp: string, offerGeneration?: number): Promise<void> {
        await this.sendRequest('endpoint.webrtc.accept_answer', {
            endpointId,
            sdp,
            ...(offerGeneration !== undefined ? { offerGeneration } : {})
        });
    }

    async acceptWebrtcOffer(endpointId: string, sdp: string): Promise<{ sdpAnswer: string }> {
        return this.sendRequest('endpoint.webrtc.accept_offer', { endpointId, sdp });
    }

    async iceRestart(endpointId: string): Promise<{ sdpOffer: string; offerGeneration: number }> {
        return this.sendRequest('endpoint.webrtc.ice_restart', { endpointId });
    }

    async createRtpOffer(sessionId: string, params: RtpOfferOptions = {}): Promise<{ endpointId: string; sdpOffer: string }> {
        return this.sendRequest('endpoint.rtp.create_offer', { sessionId, ...params });
    }

    async createRtpFromOffer(sessionId: string, params: { sdp: string; direction?: string }): Promise<{ endpointId: string; sdpAnswer: string }> {
        return this.sendRequest('endpoint.rtp.create_from_offer', { sessionId, ...params });
    }

    async acceptRtpAnswer(endpointId: string, sdp: string): Promise<void> {
        await this.sendRequest('endpoint.rtp.accept_answer', { endpointId, sdp });
    }

    async rtpReinvite(endpointId: string, sdp: string): Promise<{ sdpAnswer: string }> {
        return this.sendRequest('endpoint.rtp.reinvite', { endpointId, sdp });
    }

    async bridgeSession(
        targetSessionId: string,
        params: { direction?: 'sendrecv' | 'recvonly' | 'sendonly' | 'inactive' } = {}
    ): Promise<{ endpointId: string; targetEndpointId: string }> {
        return this.sendRequest('session.bridge', { targetSessionId, ...params });
    }

    async injectDtmf(endpointId: string, digit: string): Promise<void> {
        await this.sendRequest('endpoint.dtmf.inject', { endpointId, digit });
    }

    async getProtection(): Promise<RtpbridgeProtectionState> {
        const reply = await this.sendRequest('session.info', {});
        return parseProtection(reply.protection);
    }

    async startProtection(modeId: string, expectedRevision: number, participants: string[]): Promise<RtpbridgeProtectionState> {
        const reply = await this.sendRequest('session.protection.start', {
            modeId,
            expectedRevision,
            authorizedParticipants: participants,
            context: 'private-input',
            maxDurationMs: 600_000
        });
        return parseProtection(reply);
    }

    async stopProtection(modeId: string, expectedRevision: number): Promise<RtpbridgeProtectionState> {
        const reply = await this.sendRequest('session.protection.stop', { modeId, expectedRevision });
        return parseProtection(reply);
    }

    async openDtmfReceiver(): Promise<RtpbridgeDtmfReceiver> {
        const url = new URL(this.options.url);
        const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
        if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback)) {
            throw new RtpbridgeRequestError('Protected DTMF requires TLS or a loopback connection');
        }
        const response = await this.sendRequest('endpoint.create_websocket', { direction: 'recvonly', receiveDtmf: true });
        const { endpointId, connectToken } = response;
        if (typeof endpointId !== 'string' || !endpointId) {
            throw new RtpbridgeRequestError('Invalid DTMF receiver endpoint', 'protocol_error');
        }

        let socket: WebSocket | undefined;
        try {
            if (typeof connectToken !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(connectToken)) {
                throw new RtpbridgeRequestError('Invalid DTMF receiver token', 'protocol_error');
            }
            url.pathname = '/audio/' + connectToken;
            url.search = '';
            url.hash = '';
            url.username = '';
            url.password = '';
            const { ca, servername } = this.options.websocketOptions ?? {};
            const socketOptions: ClientOptions & { servername?: string } = { ca, servername, maxPayload: 65_536 };
            const peer = new WebSocket(url, socketOptions);
            socket = peer;

            const received = new EventEmitter();
            const closed = new AbortController();
            peer.on('error', () => closed.abort());
            peer.on('close', () => closed.abort());
            peer.on('message', (data, binary) => {
                if (binary || closed.signal.aborted) return;
                let message: { type?: unknown; digit?: unknown } | null;
                try {
                    message = JSON.parse(data.toString());
                } catch {
                    return;
                }
                if (message?.type === 'dtmf' && typeof message.digit === 'string' && /^[0-9A-D*#]$/.test(message.digit)) {
                    received.emit('digit', message.digit);
                }
            });

            // Both the upgrade and the backend's session attachment must finish before authorizing the receiver.
            await new Promise<void>((resolve, reject) => {
                let attached = false;
                const onAttached = (event?: { endpointId?: string }) => {
                    if (event?.endpointId !== endpointId) return;
                    attached = true;
                    onReady();
                };
                const onReady = () => {
                    if (!attached || peer.readyState !== WebSocket.OPEN) return;
                    cleanup();
                    resolve();
                };
                const onFailure = () => {
                    cleanup();
                    reject(new RtpbridgeRequestError('Protected DTMF receiver failed to connect'));
                };
                const timer = setTimeout(onFailure, this.options.connectionTimeoutMs ?? 5_000);
                const cleanup = () => {
                    clearTimeout(timer);
                    peer.off('open', onReady);
                    this.off('endpoint.ws.connected', onAttached);
                    closed.signal.removeEventListener('abort', onFailure);
                };
                peer.on('open', onReady);
                this.on('endpoint.ws.connected', onAttached);
                closed.signal.addEventListener('abort', onFailure, { once: true });
            });
            return { endpointId, digits: received, closed: closed.signal, close: () => peer.close() };
        } catch {
            socket?.terminate();
            await this.removeEndpoint(endpointId).catch(() => undefined);
            // The audio URL contains a one-time capability. Do not propagate a transport error that could include it.
            throw new RtpbridgeRequestError('Protected DTMF receiver failed to connect');
        }
    }

    async createFileEndpoint(sessionId: string, params: FileEndpointParams): Promise<{ endpointId: string }> {
        return this.sendRequest('endpoint.create_with_file', { sessionId, ...params });
    }

    async createToneEndpoint(sessionId: string, params: { tone: string; frequency?: number; durationMs?: number }): Promise<{ endpointId: string }> {
        return this.sendRequest('endpoint.create_tone', { sessionId, ...params });
    }

    async removeEndpoint(endpointId: string): Promise<void> {
        await this.sendRequest('endpoint.remove', { endpointId });
    }

    async updateDirection(endpointId: string, direction: 'sendrecv' | 'recvonly' | 'sendonly' | 'inactive'): Promise<void> {
        await this.sendRequest('endpoint.update_direction', { endpointId, direction });
    }

    async startRecording(sessionId: string, params: { endpointId?: string; filePath: string }): Promise<{ recordingId: string }> {
        const reply = await this.sendRequest('recording.start', { sessionId, ...params });
        // A reply without a usable id cannot be tracked or stopped: treat it as an unknown outcome (the worker may be recording).
        if (typeof reply?.recordingId !== 'string' || !reply.recordingId) {
            throw new RtpbridgeRequestError('rtpbridge protocol error: recording.start reply has no recording_id', 'protocol_error');
        }
        return reply as { recordingId: string };
    }

    async transferEndpoint(endpointId: string, targetSessionId: string): Promise<void> {
        const reply = await this.sendRequest('endpoint.transfer', { endpointId, targetSessionId });
        if (reply?.endpointId !== endpointId || reply?.targetSessionId !== targetSessionId)
            throw new RtpbridgeRequestError('Invalid endpoint.transfer acknowledgement', 'protocol_error');
    }

    async hasSessionEndpoint(endpointId: string): Promise<boolean> {
        const reply = await this.sendRequest('session.info', {});
        const endpoints: unknown = reply?.endpoints;
        if (!Array.isArray(endpoints) || endpoints.some(endpoint => typeof endpoint?.endpointId !== 'string'))
            throw new RtpbridgeRequestError('Invalid session.info endpoint inventory', 'protocol_error');
        return endpoints.some(endpoint => endpoint.endpointId === endpointId);
    }

    /** Recordings rtpbridge currently holds for this connection's session (`session.info`). */
    async listSessionRecordings(): Promise<RtpbridgeRecordingInfo[]> {
        const response = await this.sendRequest('session.info', {});
        if (!Array.isArray(response?.recordings))
            throw new RtpbridgeRequestError('rtpbridge protocol error: session.info returned no recordings', 'protocol_error');
        // An unreadable entry makes the inventory unusable for confirming that a recording has stopped.
        for (const info of response.recordings) {
            if (
                typeof info !== 'object' ||
                info === null ||
                typeof info.recordingId !== 'string' ||
                !info.recordingId ||
                typeof info.filePath !== 'string' ||
                (info.endpointId != null && typeof info.endpointId !== 'string') ||
                (info.state !== 'active' && info.state !== 'stopped')
            ) {
                throw new RtpbridgeRequestError('rtpbridge protocol error: session.info returned an invalid recording entry', 'protocol_error');
            }
        }
        return response.recordings;
    }

    async stopRecording(recordingId: string): Promise<RecordingResult> {
        const reply = await this.sendRequest('recording.stop', { recordingId });
        // protocol.rs RecordingStopResult: an empty or partial reply cannot confirm the recording stopped.
        const isNonnegativeInteger = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0;
        if (
            typeof reply !== 'object' ||
            reply === null ||
            typeof reply.filePath !== 'string' ||
            !isNonnegativeInteger(reply.durationMs) ||
            !isNonnegativeInteger(reply.packets) ||
            !isNonnegativeInteger(reply.droppedPackets) ||
            !isNonnegativeInteger(reply.stoppedAtEpochMs)
        ) {
            throw new RtpbridgeRequestError('rtpbridge protocol error: invalid recording.stop reply', 'protocol_error');
        }
        return reply as RecordingResult;
    }

    async startVad(endpointId: string, options?: VadOptions): Promise<void> {
        await this.sendRequest('vad.start', { endpointId, ...options });
    }

    async stopVad(endpointId: string): Promise<void> {
        await this.sendRequest('vad.stop', { endpointId });
    }

    onClose(handler: () => void) {
        this.closeHandlers.push(handler);
    }

    close() {
        this.intentionalClose = true;
        this.closeHandlers = [];
        clearInterval(this.pingInterval);
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) this.ws.close();
    }

    private async sendRequest(method: string, params: Record<string, unknown>): Promise<any> {
        await this.ready;
        const id = randomUUID();
        const wireParams = toSnakeCase(params);
        const payload = JSON.stringify({ id, method, params: wireParams });
        this.logger.debug(
            {
                payloadBytes: Buffer.byteLength(payload),
                body: scrubRtpbridgeRequest(id, method, wireParams)
            },
            'Sending rtpbridge request'
        );
        const timeoutMs = this.options.timeoutMs ?? 10_000;
        const promise = new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new RtpbridgeTimeoutError(method));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer, method });
        });

        try {
            if (this.ws.readyState !== WebSocket.OPEN) throw new Error(`rtpbridge socket is not open (${this.ws.readyState})`);
            this.ws.send(payload, err => {
                if (err) this.rejectPending(id, err);
            });
        } catch (err) {
            this.rejectPending(id, err instanceof Error ? err : new Error(String(err)));
        }

        return promise;
    }

    private handleMessage(raw: string) {
        // Peer-controlled frame: nothing here may throw into the ws callback (uncaughtException exits the process).
        const ctx: { pending?: PendingRequest } = {};
        try {
            this.processMessage(raw, ctx);
        } catch (err) {
            let reason: unknown = 'unprintable error';
            try {
                reason = scrubControlError(err);
            } catch {
                // keep fixed reason
            }
            try {
                this.logger.warn({ error: reason, messageLength: raw.length }, 'Failed to process rtpbridge message');
            } catch {
                // logging must not throw either
            }
            // Settling twice is a no-op, so this is safe even if the RPC already resolved.
            ctx.pending?.reject(new RtpbridgeRequestError('rtpbridge protocol error: invalid reply frame', 'protocol_error'));
        }
    }

    private processMessage(raw: string, ctx: { pending?: PendingRequest }) {
        let parsed: any;
        try {
            parsed = JSON.parse(raw);
        } catch (err) {
            this.logger.warn({ error: scrubControlError(err), messageLength: raw.length }, 'Failed to parse rtpbridge message');
            return;
        }

        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            this.logger.warn({ messageLength: raw.length }, 'Ignoring non-object rtpbridge message');
            return;
        }

        if (parsed.event !== undefined && parsed.event !== null && parsed.event !== false && parsed.event !== '') {
            if (typeof parsed.event !== 'string') {
                this.logger.warn({ messageLength: raw.length }, 'Ignoring rtpbridge event with a non-string name');
                return;
            }
            const data = toCamelCase(parsed.data);
            this.logger.debug({ payloadBytes: Buffer.byteLength(raw), body: scrubRtpbridgeEvent(parsed.event, data) }, 'Received rtpbridge event');
            try {
                // 'error' is reserved by EventEmitter (throws with no listener): peer input never emits it.
                if (parsed.event === 'error')
                    this.logger.warn({ body: scrubRtpbridgeEvent(parsed.event, data) }, 'rtpbridge reported an error event');
                else this.emit(parsed.event, data);
                this.emit('rtpbridge.event', { event: parsed.event, data });
            } catch (err) {
                this.logger.warn({ error: scrubControlError(err), event: parsed.event }, 'rtpbridge event listener threw');
            }
            return;
        }

        const pending = this.pending.get(parsed.id);
        if (!pending) {
            this.logger.warn({ body: scrubRtpbridgeResponse(parsed.id, '<unknown>', parsed) }, 'No pending rtpbridge request');
            return;
        }
        this.pending.delete(parsed.id);
        clearTimeout(pending.timer);
        ctx.pending = pending;
        this.logger.debug(
            {
                payloadBytes: Buffer.byteLength(raw),
                body: scrubRtpbridgeResponse(parsed.id, pending.method, parsed)
            },
            'Received rtpbridge response'
        );

        if (parsed.error) {
            let message: string;
            let code: string | undefined;
            try {
                const e = parsed.error;
                if (typeof e === 'string') message = e;
                else if (typeof e === 'object' && typeof e.message === 'string') message = e.message;
                else if (typeof e === 'object' && e.message === undefined) message = JSON.stringify(e);
                else message = 'rtpbridge returned an error with a non-string message';
                code = typeof e === 'object' && typeof e?.code === 'string' ? e.code : undefined;
            } catch {
                message = 'rtpbridge returned an unreadable error';
                code = undefined;
            }
            pending.reject(new RtpbridgeRequestError(message, code));
            return;
        }
        pending.resolve(toCamelCase(parsed.result ?? {}));
    }

    private rejectPending(id: string, err: Error) {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(err);
    }

    private rejectAllPending(err: Error) {
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(err);
        }
        this.pending.clear();
    }

    private fireCloseHandlers() {
        if (this.intentionalClose) return;
        this.intentionalClose = true;
        clearInterval(this.pingInterval);
        const handlers = this.closeHandlers;
        this.closeHandlers = [];
        for (const handler of handlers) handler();
    }
}

function parseProtection(value: unknown): RtpbridgeProtectionState {
    const reply = value as Partial<RtpbridgeProtectionState> | undefined;
    if (
        !reply ||
        typeof reply.revision !== 'number' ||
        !Number.isSafeInteger(reply.revision) ||
        reply.revision < 0 ||
        (reply.state !== 'inactive' && reply.state !== 'active' && reply.state !== 'faulted' && reply.state !== 'draining') ||
        (reply.state === 'inactive' ? reply.modeId !== null : typeof reply.modeId !== 'string' || !reply.modeId) ||
        !Array.isArray(reply.authorizedParticipants) ||
        reply.authorizedParticipants.some(id => typeof id !== 'string')
    ) {
        throw new RtpbridgeRequestError('Invalid rtpbridge protection state', 'protocol_error');
    }
    return reply as RtpbridgeProtectionState;
}

function toSnakeCase(obj: Record<string, unknown>) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
        out[key.replace(/[A-Z]/g, match => `_${match.toLowerCase()}`)] = value;
    }
    return out;
}

const MAX_FRAME_DEPTH = 64;

function toCamelCase(input: any, depth = 0): any {
    if (input == null || typeof input !== 'object') return input;
    if (depth > MAX_FRAME_DEPTH) throw new Error('rtpbridge frame nested too deeply');
    if (Array.isArray(input)) return input.map(item => toCamelCase(item, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) {
        out[key.replace(/_([a-z])/g, (_match, char) => char.toUpperCase())] = toCamelCase(value, depth + 1);
    }
    return out;
}
