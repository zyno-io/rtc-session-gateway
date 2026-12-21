import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream, WriteStream } from 'node:fs';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { posix as path } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

import axios, { AxiosError } from 'axios';

import { BaseLogger } from './logger';
import { GatewayLifecycle } from './gateway-lifecycle';
import {
    CreateMediaSessionParams,
    BridgeParams,
    BridgeResult,
    GatewayMediaController,
    GatherParams,
    GatherResult,
    LeaveMessageParams,
    LeaveMessageResult,
    MediaEndpointSnapshot,
    MediaEndpointType,
    RtcIceConfiguration,
    RecordingMergeTarget,
    MediaSessionSnapshot,
    RecordingListItem,
    PlayAndGatherParams,
    PlayAndWaitParams,
    RtpOfferOptions
} from './media-controller';
import { MediaServerManager, RtpbridgeBackend } from './media-server-manager';
import {
    RecordingResult,
    RtpbridgeClient,
    RtpbridgeDtmfEvent,
    RtpbridgeDtmfReceiver,
    RtpbridgeRecordingInfo,
    RtpbridgeServerInfo,
    RtpbridgeRequestError,
    RtpbridgeTimeoutError
} from './rtpbridge-client';
import type { FinalizedSipRecording } from './sip-handoff-contract';
import { mediaAddressKey } from './sip-sdp';

interface MediaSessionRecord {
    sessionId: string;
    callId?: string;
    backendId?: string;
    iceConfiguration?: RtcIceConfiguration;
    ownerConnectionId?: string;
    createdAt: string;
    updatedAt: string;
    client: RtpbridgeClient;
    destroying?: boolean;
    endpoints: Map<string, MediaEndpointSnapshot>;
}

interface MediaEventPublisher {
    sendEvent(connectionId: string, event: { event: string; sessionId?: string; data?: unknown }): boolean;
}

interface RecordingMetadata {
    sessionId: string;
    backendId?: string;
    filePath: string;
    recordingPath: string;
    downloadPath: string;
}

interface ActiveEndpointAction {
    name: string;
    cancel: () => void;
}

export class MediaSessionNotFoundError extends Error {}
export class MediaEndpointNotFoundError extends Error {}
export class MediaUnavailableError extends Error {}
export class MediaActionConflictError extends Error {}
export class MediaRecordingProxyError extends Error {
    constructor(
        public statusCode: number,
        message: string
    ) {
        super(message);
    }
}

const PCAP_HEADER_BYTES = 24;
const MAX_RECORDING_MERGE_TARGETS = 1000;
const MAX_HANDOFF_RECORDINGS = 256;

export class MediaSessionService implements GatewayMediaController {
    private logger = BaseLogger.child({ ns: 'MediaSessionService' });
    private sessions = new Map<string, MediaSessionRecord>();
    private endpointToSession = new Map<string, string>();
    private recordings = new Map<string, RecordingMetadata>();
    private pendingIceRestarts = new Map<string, Promise<{ sdpOffer: string; offerGeneration: number }>>();
    private activeEndpointActions = new Map<string, ActiveEndpointAction>();
    private protectedInputs = new Map<string, string>();
    private handoffSessions = new Map<string, object>();
    /** Endpoint creations (webrtc, rtp, bridge) in flight per session; a handoff guard is refused while any is pending. */
    private endpointCreations = new Map<string, number>();
    /** Sessions where a recording.start timed out locally: rtpbridge may be recording under an id we never learned. */
    private recordingUncertain = new Map<string, number>();
    private uncertainSeq = 0;
    private recordingStarts = new Map<string, Set<Promise<unknown>>>();
    private handoffRecordings = new Map<string, FinalizedSipRecording[]>();
    private rtpLocalSdp = new Map<string, string>();

    constructor(
        private mediaServers: MediaServerManager,
        private recordingsPath = '/var/lib/rtpbridge/recordings',
        private eventPublisher?: MediaEventPublisher,
        private recordingHttpTimeoutMs = 10_000,
        private turnConfig?: {
            authSecret?: string;
            credentialTtlSeconds: number;
            urls?: string[];
            tlsHostnames?: Readonly<Record<string, string>>;
        },
        private lifecycle?: GatewayLifecycle,
        private recordingPathPrefix?: string
    ) {}

    list(): MediaSessionSnapshot[] {
        return [...this.sessions.values()].map(snapshotSession);
    }

    get size() {
        return this.sessions.size;
    }

    get(sessionId: string) {
        const session = this.sessions.get(sessionId);
        return session ? snapshotSession(session) : undefined;
    }

    async createSession(params?: CreateMediaSessionParams) {
        if (this.lifecycle) return this.lifecycle.track(() => this.createAdmittedSession(params));
        return this.createAdmittedSession(params);
    }

    private async createAdmittedSession(params?: CreateMediaSessionParams) {
        const client = await this.mediaServers.createClient({ callId: params?.callId, backendId: params?.backendId });
        let sessionId: string | undefined;
        try {
            sessionId = await client.createSession();
            const iceConfiguration = await this.createIceConfiguration(client, sessionId);
            this.lifecycle?.assertRunning();
            const now = new Date().toISOString();
            const record: MediaSessionRecord = {
                sessionId,
                callId: params?.callId,
                backendId: client.backendId,
                iceConfiguration,
                ownerConnectionId: params?.ownerConnectionId,
                createdAt: now,
                updatedAt: now,
                client,
                endpoints: new Map()
            };
            this.sessions.set(sessionId, record);
            client.onClose(() => this.dropSession(sessionId!));
            client.on(
                'rtpbridge.event',
                this.guarded('rtpbridge.event', (event: unknown) => this.publishRtpbridgeEvent(record, event))
            );
            client.on(
                'recording.stopped',
                this.guarded('recording.stopped', (event: Parameters<MediaSessionService['onBackendRecordingStopped']>[1]) =>
                    this.onBackendRecordingStopped(record, event)
                )
            );
            return snapshotSession(record);
        } catch (err) {
            if (sessionId) await client.destroySession(sessionId).catch(() => undefined);
            client.close();
            if (params?.callId) this.mediaServers.unregisterCall(params.callId, client.backendId);
            throw err;
        }
    }

    async destroySession(sessionId: string) {
        const session = this.requireSession(sessionId);
        session.destroying = true;
        this.cancelSessionActions(session);
        try {
            await session.client.destroySession(sessionId);
        } catch (err) {
            // Owner disconnect or another delete may already have completed teardown.
            if (this.sessions.get(sessionId) === session) throw err;
        } finally {
            session.client.close();
            this.dropSession(sessionId);
        }
    }

    async shutdown() {
        await Promise.allSettled([...this.sessions.keys()].map(sessionId => this.destroySession(sessionId)));
    }

    async createWebrtcOffer(sessionId: string, params: { direction?: string } = {}) {
        const session = this.requireSession(sessionId);
        const result = await this.creatingEndpoint([sessionId], () => session.client.createWebrtcOffer(sessionId, params));
        this.addEndpoint(session, result.endpointId, 'webrtc', params.direction);
        return result;
    }

    async createWebrtcFromOffer(sessionId: string, params: { sdp: string; direction?: string }) {
        const session = this.requireSession(sessionId);
        const result = await this.creatingEndpoint([sessionId], () => session.client.createWebrtcFromOffer(sessionId, params));
        this.addEndpoint(session, result.endpointId, 'webrtc', params.direction);
        return result;
    }

    /**
     * Runs a backend call that adds an endpoint. Refused while a handoff guard holds any of the sessions (the handoff
     * validated their endpoint set); counted while in flight so a handoff cannot validate around it.
     */
    private async creatingEndpoint<T>(sessionIds: string[], create: () => Promise<T>): Promise<T> {
        for (const id of sessionIds) {
            if (this.handoffSessions.has(id)) throw new MediaActionConflictError('Endpoints cannot be added during SIP handoff');
        }
        for (const id of sessionIds) this.endpointCreations.set(id, (this.endpointCreations.get(id) ?? 0) + 1);
        try {
            return await create();
        } finally {
            for (const id of sessionIds) {
                const remaining = (this.endpointCreations.get(id) ?? 1) - 1;
                if (remaining > 0) this.endpointCreations.set(id, remaining);
                else this.endpointCreations.delete(id);
            }
        }
    }

    async acceptWebrtcAnswer(endpointId: string, params: { sdp: string; offerGeneration?: number }) {
        const session = this.requireSessionForEndpoint(endpointId);
        await session.client.acceptWebrtcAnswer(endpointId, params.sdp, params.offerGeneration);
        this.pendingIceRestarts.delete(endpointId);
        return { ok: true as const };
    }

    async acceptWebrtcOffer(endpointId: string, params: { sdp: string }) {
        const session = this.requireSessionForEndpoint(endpointId);
        return session.client.acceptWebrtcOffer(endpointId, params.sdp);
    }

    async restartIce(endpointId: string) {
        const session = this.requireSessionForEndpoint(endpointId);
        let pending = this.pendingIceRestarts.get(endpointId);
        if (!pending) {
            pending = session.client.iceRestart(endpointId).catch(err => {
                this.pendingIceRestarts.delete(endpointId);
                throw err;
            });
            this.pendingIceRestarts.set(endpointId, pending);
        }
        const result = await pending;
        session.iceConfiguration = await this.createIceConfiguration(session.client, session.sessionId);
        this.touch(session);
        return {
            ...result,
            ...(session.iceConfiguration ? { iceConfiguration: session.iceConfiguration } : {})
        };
    }

    private async createIceConfiguration(client: RtpbridgeClient, sessionId: string): Promise<RtcIceConfiguration | undefined> {
        const secret = this.turnConfig?.authSecret;
        const configuredUrls = client.iceUrls ?? this.turnConfig?.urls;
        if (!secret && !configuredUrls) return undefined;

        const serverInfo = await client.getServerInfo();
        const mediaIp = selectCoturnIpv4(serverInfo.mediaIp);
        if (!mediaIp && !configuredUrls)
            throw new MediaUnavailableError('rtpbridge server.info returned no usable IPv4 media_ip for cohosted coturn');
        const backendId = client.backendId ?? client.backendHost ?? mediaIp ?? '';
        const expiresAtSeconds = Math.floor(Date.now() / 1000) + (this.turnConfig?.credentialTtlSeconds ?? 86400);
        const username = String(expiresAtSeconds) + ':rtc-session-' + sessionId;
        const tlsHostname = mediaIp && this.turnConfig?.tlsHostnames?.[mediaIp];
        const urls = configuredUrls ?? [
            'stun:' + mediaIp + ':3478',
            'turn:' + mediaIp + ':3478?transport=udp',
            'turn:' + mediaIp + ':3478?transport=tcp',
            ...(tlsHostname ? [`turns:${tlsHostname}:443?transport=tcp`] : [])
        ];
        const stun = urls.filter(url => url.startsWith('stun:'));
        const turn = urls.filter(url => !url.startsWith('stun:'));
        if (turn.length && !secret) throw new MediaUnavailableError('TURN URLs require COTURN_AUTH_SECRET');
        const credential = secret ? createHmac('sha1', secret).update(username).digest('base64') : undefined;
        return {
            backendId,
            mediaIp: mediaIp ?? '',
            expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
            servers: [...(stun.length ? [{ urls: stun }] : []), ...(turn.length ? [{ urls: turn, username, credential }] : [])]
        };
    }

    async createRtpOffer(sessionId: string, params: RtpOfferOptions = {}) {
        const session = this.requireSession(sessionId);
        const result = await this.creatingEndpoint([sessionId], () => session.client.createRtpOffer(sessionId, params));
        if (this.addEndpoint(session, result.endpointId, 'rtp', params.direction)) this.rtpLocalSdp.set(result.endpointId, result.sdpOffer);
        return result;
    }

    async createRtpFromOffer(sessionId: string, params: { sdp: string; direction?: string }) {
        const session = this.requireSession(sessionId);
        const result = await this.creatingEndpoint([sessionId], () => session.client.createRtpFromOffer(sessionId, params));
        if (this.addEndpoint(session, result.endpointId, 'rtp', params.direction)) this.rtpLocalSdp.set(result.endpointId, result.sdpAnswer);
        return result;
    }

    async acceptRtpAnswer(endpointId: string, params: { sdp: string }) {
        const session = this.requireSessionForEndpoint(endpointId);
        await session.client.acceptRtpAnswer(endpointId, params.sdp);
        return { ok: true as const };
    }

    async rtpReinvite(endpointId: string, params: { sdp: string }) {
        const session = this.requireSessionForEndpoint(endpointId);
        const result = await session.client.rtpReinvite(endpointId, params.sdp);
        if (this.sessions.get(session.sessionId) === session && session.endpoints.has(endpointId)) this.rtpLocalSdp.set(endpointId, result.sdpAnswer);
        return result;
    }

    async play(sessionId: string, params: { source: string; loopCount?: number | null; cacheTtlSecs?: number; headers?: Record<string, string> }) {
        const session = this.requireSession(sessionId);
        const result = await session.client.createFileEndpoint(sessionId, params);
        this.addEndpoint(session, result.endpointId, 'file');
        return result;
    }

    async stopMedia(endpointId: string) {
        const session = this.requireSessionForEndpoint(endpointId);
        this.cancelEndpointAction(endpointId);
        await this.removeTrackedEndpoint(session, endpointId);
        return { ok: true as const };
    }

    async updateDirection(endpointId: string, direction: 'sendrecv' | 'recvonly' | 'sendonly' | 'inactive') {
        const session = this.requireSessionForEndpoint(endpointId);
        await session.client.updateDirection(endpointId, direction);
        const endpoint = session.endpoints.get(endpointId);
        if (endpoint) endpoint.direction = direction;
        this.touch(session);
        return { ok: true as const };
    }

    async bridge(sessionId: string, params: BridgeParams): Promise<BridgeResult> {
        const session = this.requireSession(sessionId);
        const target = this.requireSession(params.targetSessionId);
        const direction = params.direction ?? 'sendrecv';
        if (session.sessionId === target.sessionId) {
            throw new MediaActionConflictError('Cannot bridge a media session to itself');
        }
        if (session.backendId !== target.backendId) {
            throw new MediaActionConflictError('Cannot bridge media sessions on different rtpbridge backends');
        }

        const result = await this.creatingEndpoint([session.sessionId, target.sessionId], () =>
            session.client.bridgeSession(params.targetSessionId, { direction })
        );
        const currentSession = this.sessions.get(sessionId);
        const currentTarget = this.sessions.get(params.targetSessionId);
        if (currentSession !== session || currentTarget !== target) {
            await session.client.removeEndpoint(result.endpointId).catch(() => undefined);
            throw new MediaSessionNotFoundError('Media session was destroyed while bridge was being created');
        }

        this.addEndpoint(session, result.endpointId, 'bridge', direction, {
            pairedSessionId: target.sessionId,
            pairedEndpointId: result.targetEndpointId
        });
        this.addEndpoint(target, result.targetEndpointId, 'bridge', direction, {
            pairedSessionId: session.sessionId,
            pairedEndpointId: result.endpointId
        });
        return {
            sessionId,
            endpointId: result.endpointId,
            targetSessionId: params.targetSessionId,
            targetEndpointId: result.targetEndpointId
        };
    }

    async unbridge(endpointId: string) {
        const session = this.requireSessionForEndpoint(endpointId);
        const endpoint = session.endpoints.get(endpointId);
        if (endpoint?.type !== 'bridge') {
            throw new MediaActionConflictError(`Media endpoint ${endpointId} is not a bridge endpoint`);
        }
        await this.removeTrackedEndpoint(session, endpointId);
        return { ok: true as const };
    }

    async gather(sessionId: string, params: GatherParams) {
        const session = this.requireEndpointInSession(sessionId, params.endpointId);
        this.assertDtmfGatherAvailable(session, params.endpointId, params.sensitive === true);
        const gather = (input?: RtpbridgeDtmfReceiver) => this.collectDtmf(session, params, { input }).result;
        return params.sensitive ? this.withProtectedInput(session, params.endpointId, false, gather) : gather();
    }

    async playAndGather(sessionId: string, params: PlayAndGatherParams) {
        const session = this.requireEndpointInSession(sessionId, params.endpointId);
        this.assertDtmfGatherAvailable(session, params.endpointId, params.sensitive === true);
        let playbackEndpointId: string | undefined;
        let playbackRemoval: Promise<void> | undefined;

        const stopPlayback = () => {
            if (playbackEndpointId) {
                playbackRemoval ??= this.removeTrackedEndpoint(session, playbackEndpointId).catch(() => undefined);
            }
            return playbackRemoval;
        };

        const gather = async (input?: RtpbridgeDtmfReceiver) => {
            let stopRequested = false;
            const finishedBeforeReply = new Set<string>();
            const startGather = (waitForPlayback: boolean) =>
                this.collectDtmf(session, params, {
                    input,
                    waitForPlayback,
                    onFirstDigit:
                        params.stopPlaybackOnDigit === false
                            ? undefined
                            : () => {
                                  stopRequested = true;
                                  return stopPlayback();
                              },
                    resetTimeoutOn:
                        params.postPlaybackTimeoutMs === undefined
                            ? undefined
                            : {
                                  event: 'endpoint.file.finished',
                                  timeoutMs: params.postPlaybackTimeoutMs,
                                  matches: event => {
                                      if (!event.endpointId) return false;
                                      if (!playbackEndpointId) finishedBeforeReply.add(event.endpointId);
                                      return event.endpointId === playbackEndpointId;
                                  }
                              }
                });

            // The protected receiver can deliver digits as soon as the backend starts the prompt.
            let collection = input ? startGather(true) : undefined;
            collection?.result.catch(() => undefined);
            try {
                const playback = await session.client.createFileEndpoint(sessionId, {
                    source: params.source,
                    loopCount: params.loopCount,
                    cacheTtlSecs: params.cacheTtlSecs,
                    headers: params.headers,
                    ...(input ? { protected: true } : {})
                });
                playbackEndpointId = playback.endpointId;
                const tracked = this.addEndpoint(session, playbackEndpointId, 'file');
                if (input && (!tracked || session.destroying || !session.endpoints.has(params.endpointId))) {
                    return { digits: '', reason: 'cancelled' as const, playbackEndpointId };
                }

                collection ??= startGather(false);
                collection.startTimeout();
                if (finishedBeforeReply.has(playbackEndpointId) && params.postPlaybackTimeoutMs !== undefined) {
                    collection.resetTimeout(params.postPlaybackTimeoutMs);
                }
                if (stopRequested) await stopPlayback();
                const result = await collection.result;
                if (input) {
                    await stopPlayback();
                    if (collection.wasCancelled() || session.destroying || !session.endpoints.has(params.endpointId)) {
                        return { digits: '', reason: 'cancelled' as const, playbackEndpointId };
                    }
                }
                return { ...result, playbackEndpointId };
            } finally {
                collection?.cancel();
                collection?.release();
                await stopPlayback();
            }
        };

        return params.sensitive ? this.withProtectedInput(session, params.endpointId, true, gather) : gather();
    }

    async playAndWait(sessionId: string, params: PlayAndWaitParams) {
        const session = this.requireSession(sessionId);
        const played = await this.playToCompletion(session, params.source, params.playbackTimeoutMs ?? 120_000);
        return { played };
    }

    async leaveMessage(sessionId: string, params: LeaveMessageParams): Promise<LeaveMessageResult> {
        const session = this.requireEndpointInSession(sessionId, params.endpointId);
        const abort = new AbortController();
        const release = this.claimEndpointAction(params.endpointId, 'leave-message', () => abort.abort());
        let vadStopped = false;
        const stopVad = async () => {
            if (vadStopped) return;
            vadStopped = true;
            await session.client.stopVad(params.endpointId).catch(() => undefined);
        };

        try {
            await session.client.startVad(params.endpointId, {
                silenceIntervalMs: params.silenceIntervalMs,
                speechThreshold: params.speechThreshold
            });
            const terminator = await this.waitForLeaveMessageTerminator(session, params, abort.signal);
            await stopVad();

            const messageSource = params.messageSource;
            if (terminator === 'silence' && messageSource) {
                const messagePlayed = await this.playToCompletion(
                    session,
                    messageSource,
                    positiveIntegerOrDefault(params.playbackTimeoutMs, 30_000)!,
                    abort.signal
                );
                return messagePlayed ? { terminator, messagePlayed: true } : { terminator: 'cancelled', messagePlayed: false };
            }
            return { terminator, messagePlayed: false };
        } finally {
            await stopVad();
            release();
        }
    }

    async injectDtmf(endpointId: string, digit: string) {
        if (!/^[0-9A-D#*]$/i.test(digit)) throw new MediaRecordingProxyError(400, 'digit must be one DTMF character');
        const session = this.requireSessionForEndpoint(endpointId);
        await session.client.injectDtmf(endpointId, digit.toUpperCase());
        return { ok: true as const };
    }

    async startRecording(sessionId: string, params: { endpointId?: string; filePath?: string }) {
        if (this.handoffSessions.has(sessionId)) throw new MediaActionConflictError('Recording is suspended during SIP handoff');
        const starts = this.recordingStarts.get(sessionId) ?? new Set<Promise<unknown>>();
        this.recordingStarts.set(sessionId, starts);
        const pending = this.startRecordingInternal(sessionId, params);
        starts.add(pending);
        try {
            return await pending;
        } finally {
            starts.delete(pending);
            if (!starts.size) this.recordingStarts.delete(sessionId);
        }
    }

    private async startRecordingInternal(sessionId: string, params: { endpointId?: string; filePath?: string }) {
        const session = this.requireSession(sessionId);
        const filePath = this.recordingFilePath(params.filePath, sessionId);
        let result: { recordingId: string };
        try {
            result = await session.client.startRecording(sessionId, {
                endpointId: params.endpointId,
                filePath
            });
        } catch (err) {
            // SESSION_UNRESPONSIVE means rtpbridge's own reply deadline expired; protocol_error means the reply was unreadable. Either way
            // the worker may still have installed it.
            const unknownOutcome =
                err instanceof RtpbridgeTimeoutError ||
                (err instanceof RtpbridgeRequestError && (err.code === 'SESSION_UNRESPONSIVE' || err.code === 'protocol_error'));
            if (unknownOutcome && this.sessions.get(sessionId) === session) this.recordingUncertain.set(sessionId, ++this.uncertainSeq);
            throw err;
        }
        if (typeof result?.recordingId !== 'string' || !result.recordingId) {
            // Defensive: never track a recording under an undefined id; reconcile through session.info on the next handoff.
            if (this.sessions.get(sessionId) === session) this.recordingUncertain.set(sessionId, ++this.uncertainSeq);
            throw new RtpbridgeRequestError('rtpbridge protocol error: recording.start reply has no recording_id', 'protocol_error');
        }
        const metadata = this.recordingMetadata(session, filePath);
        this.recordings.set(result.recordingId, { sessionId, ...metadata });
        return { ...result, ...metadata };
    }

    /** Returns the id of the RTP endpoint carrying `sourceSdp` (when given); `sourceEndpointId` pins it to one specific endpoint. */
    assertHandoffMedia(sessionId: string, ownerConnectionId?: string, sourceSdp?: string, sourceEndpointId?: string): string | undefined {
        const session = this.requireSession(sessionId);
        if (session.ownerConnectionId !== ownerConnectionId) throw new MediaActionConflictError('Media session belongs to another owner');
        if ([...session.endpoints.values()].some(endpoint => endpoint.type === 'webrtc')) {
            throw new MediaActionConflictError('Handoff requires a dedicated call media session');
        }
        const rtpEndpoints = [...session.endpoints.values()].filter(endpoint => endpoint.type === 'rtp');
        if (rtpEndpoints.length === 0) throw new MediaActionConflictError('Handoff requires established RTP call media');
        // Handoff tears down the whole media session: a second RTP endpoint is another live call's audio.
        if (rtpEndpoints.length > 1) throw new MediaActionConflictError('Handoff requires a media session with a single RTP endpoint');
        if (sourceEndpointId && rtpEndpoints[0].endpointId !== sourceEndpointId)
            throw new MediaActionConflictError('Media endpoint of the source SIP dialog was replaced');
        if (sourceSdp) {
            const sourceKey = mediaAddressKey(sourceSdp);
            const carrier = [...session.endpoints.values()].find(endpoint => {
                const localSdp = this.rtpLocalSdp.get(endpoint.endpointId);
                return endpoint.type === 'rtp' && localSdp && mediaAddressKey(localSdp) === sourceKey;
            });
            if (!carrier) throw new MediaActionConflictError('Media session does not carry the source SIP dialog');
            return carrier.endpointId;
        }
        return undefined;
    }

    /**
     * `source` binds the guard to the endpoint the caller validated: it is re-verified here and again with the guard held,
     * so an endpoint replaced since the caller's check (another call's media) is never stopped or destroyed.
     */
    async prepareHandoff(sessionId: string, ownerConnectionId: string | undefined, token: object, source?: { endpointId?: string; sdp: string }) {
        this.assertHandoffMedia(sessionId, ownerConnectionId, source?.sdp, source?.endpointId);
        if (this.protectedInputs.has(sessionId)) throw new MediaActionConflictError('Handoff refused during protected input');
        // An endpoint being created now could land after validation and be destroyed with the session.
        if (this.endpointCreations.get(sessionId)) throw new MediaActionConflictError('Handoff refused while a media endpoint is being created');
        this.handoffSessions.set(sessionId, token);
        const results = this.handoffRecordings.get(sessionId) ?? [];
        this.handoffRecordings.set(sessionId, results);
        const holds = () => {
            if (this.handoffSessions.get(sessionId) !== token) throw new MediaActionConflictError('Handoff attempt is no longer current');
        };
        try {
            await Promise.allSettled([...(this.recordingStarts.get(sessionId) ?? [])]);
            holds();
            const session = this.requireSession(sessionId);
            // Snapshot: a recording the application starts after a failed handoff must not be stopped by it.
            for (const [recordingId, metadata] of [...this.recordings]) {
                if (metadata.sessionId !== sessionId) continue;
                holds();
                try {
                    await this.stopRecording(recordingId);
                } catch (err) {
                    // Keep tracking the recording until a validated inventory confirms it is inactive.
                    const active = await this.isRecordingActive(session, recordingId);
                    holds();
                    if (active) throw err;
                    this.recordings.delete(recordingId);
                    // The stop took effect but its reply was lost: keep the finalized entry (deduped by id when a
                    // recording.stopped event already recorded it). Size and duration are unknown here.
                    this.appendFinalizedRecording(
                        session,
                        recordingId,
                        { filePath: metadata.filePath, durationMs: 0, packets: 0 },
                        metadata.filePath
                    );
                }
            }
            holds();
            if (this.recordingUncertain.has(sessionId)) await this.stopUnknownRecordings(session, holds);
            holds();
            // Re-validated with the guard held (no endpoint can be added meanwhile): the rule still holds at the end.
            this.assertHandoffMedia(sessionId, ownerConnectionId, source?.sdp, source?.endpointId);
            return [...results];
        } catch (err) {
            this.releaseHandoff(sessionId, token);
            throw err;
        }
    }

    async moveHandoffEndpoint(sessionId: string, endpointId: string, targetSessionId: string) {
        const session = this.requireSession(sessionId);
        if (!this.handoffSessions.has(sessionId) || !session.endpoints.has(endpointId))
            throw new MediaActionConflictError('Handoff media is no longer reserved');
        if (this.activeEndpointActions.has(endpointId) || this.protectedInputs.has(sessionId))
            throw new MediaActionConflictError('Cannot move an endpoint with an active media action');
        await session.client.transferEndpoint(endpointId, targetSessionId);
    }

    releaseMovedHandoffEndpoint(sessionId: string, endpointId: string) {
        const session = this.sessions.get(sessionId);
        if (session) this.removeEndpointSnapshot(session, endpointId);
    }

    async hasHandoffEndpoint(sessionId: string, endpointId: string) {
        const session = this.requireSession(sessionId);
        return session.client.hasSessionEndpoint(endpointId);
    }

    async adoptHandoffEndpoint(sessionId: string, endpointId: string, sdp: string) {
        const session = this.requireSession(sessionId);
        if (session.endpoints.size || this.endpointToSession.has(endpointId)) throw new MediaActionConflictError('Handoff target is no longer empty');
        await session.client.updateDirection(endpointId, 'sendrecv');
        if (!this.addEndpoint(session, endpointId, 'rtp', 'sendrecv')) throw new MediaActionConflictError('Handoff target session ended');
        this.rtpLocalSdp.set(endpointId, sdp);
    }

    /** True if rtpbridge still reports the recording active. Fails closed when state cannot be verified. */
    private async isRecordingActive(session: MediaSessionRecord, recordingId: string) {
        try {
            const recordings = await session.client.listSessionRecordings();
            return recordings.some(info => info.recordingId === recordingId && info.state === 'active');
        } catch (err) {
            throw new MediaActionConflictError(`Cannot verify recording state for handoff: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    /** rtpbridge stops recordings itself (endpoint removed/transferred); drop the id and keep the finalized metadata. */
    private onBackendRecordingStopped(
        session: MediaSessionRecord,
        event: { recordingId?: string; filePath?: string; durationMs?: number; packets?: number }
    ) {
        const recordingId = event?.recordingId;
        if (!recordingId) return;
        const metadata = this.recordings.get(recordingId);
        if (metadata && metadata.sessionId !== session.sessionId) return;
        // rtpbridge may report a canonical (symlink-resolved) path that fails prefix validation; for a tracked
        // recording the path validated at start is authoritative. An untracked one is recorded only if its path validates.
        const filePath = metadata ? metadata.filePath : (event.filePath ?? '');
        if (!metadata) {
            try {
                this.recordingMetadata(session, filePath);
            } catch (err) {
                this.logger.warn({ err, recordingId, filePath }, 'Ignoring recording.stopped for an untracked recording with an invalid path');
                return;
            }
        }
        this.recordings.delete(recordingId);
        this.appendFinalizedRecording(session, recordingId, { filePath, durationMs: event.durationMs ?? 0, packets: event.packets ?? 0 }, filePath);
    }

    /** Wraps an rtpbridge event handler: it runs on the client's emitter, so a throw would reach uncaughtException. */
    private guarded<A extends unknown[]>(name: string, fn: (...args: A) => void): (...args: A) => void {
        return (...args: A) => {
            try {
                fn(...args);
            } catch (err) {
                this.logger.error({ err, event: name }, 'rtpbridge event listener failed');
            }
        };
    }

    /** Stops recordings rtpbridge reports active that the gateway never learned of (a timed-out recording.start). Fails closed. */
    private async stopUnknownRecordings(session: MediaSessionRecord, holds: () => void) {
        let active: RtpbridgeRecordingInfo[];
        // Only starts that timed out before this query are covered by it; a later one stays uncertain.
        const covered = this.recordingUncertain.get(session.sessionId);
        try {
            const recordings = await session.client.listSessionRecordings();
            active = recordings.filter(info => info.state === 'active' && !this.recordings.has(info.recordingId));
        } catch (err) {
            throw new MediaActionConflictError(`Cannot verify recording state for handoff: ${err instanceof Error ? err.message : String(err)}`);
        }
        holds();
        for (const info of active) {
            const result = await session.client.stopRecording(info.recordingId);
            try {
                this.appendFinalizedRecording(session, info.recordingId, { ...result, filePath: info.filePath }, info.filePath);
            } catch (err) {
                // Stopped, but its path is outside what the gateway may report: skip the entry rather than fail the handoff.
                this.logger.warn(
                    { recordingId: info.recordingId, error: err instanceof Error ? err.message : String(err) },
                    'Skipping unreportable recording'
                );
            }
            holds();
        }
        if (this.recordingUncertain.get(session.sessionId) === covered) this.recordingUncertain.delete(session.sessionId);
    }

    /** Releases the handoff guard only if `token` still holds it; a stale attempt cannot release a newer one. */
    releaseHandoff(sessionId: string, token: object) {
        if (this.handoffSessions.get(sessionId) === token) this.handoffSessions.delete(sessionId);
    }

    async destroySessionsForOwner(ownerConnectionId: string) {
        const owned = [...this.sessions.values()].filter(session => session.ownerConnectionId === ownerConnectionId);
        for (const session of owned) this.dropSession(session.sessionId);
        await Promise.allSettled(
            owned.map(async session => {
                try {
                    await session.client.destroySession(session.sessionId);
                } finally {
                    session.client.close();
                }
            })
        );
    }

    async stopRecording(recordingId: string) {
        const metadata = this.recordings.get(recordingId);
        if (!metadata) throw new MediaEndpointNotFoundError(`Recording ${recordingId} not found`);
        const session = this.requireSession(metadata.sessionId);
        let result: RecordingResult;
        try {
            result = await session.client.stopRecording(recordingId);
        } catch (err) {
            // An unreadable stop reply leaves the outcome unknown: keep the recording tracked and mark the session uncertain.
            if (err instanceof RtpbridgeRequestError && err.code === 'protocol_error' && this.sessions.get(session.sessionId) === session) {
                this.recordingUncertain.set(session.sessionId, ++this.uncertainSeq);
            }
            throw err;
        }
        this.recordings.delete(recordingId);
        // The start-validated path is authoritative: rtpbridge's reply may carry a canonical/symlink-resolved one.
        return this.appendFinalizedRecording(session, recordingId, { ...result, filePath: metadata.filePath }, metadata.filePath);
    }

    private appendFinalizedRecording(session: MediaSessionRecord, recordingId: string, result: RecordingResult, fallbackPath: string) {
        const finalized = { ...result, ...this.recordingMetadata(session, result.filePath || fallbackPath) };
        // A late reply for a dropped session must not resurrect history that nothing will clean up.
        if (this.sessions.get(session.sessionId) !== session) return finalized;
        const completed = this.handoffRecordings.get(session.sessionId) ?? [];
        this.handoffRecordings.set(session.sessionId, completed);
        if (completed.some(item => item.recordingId === recordingId)) return finalized;
        completed.push({ recordingId, ...finalized });
        if (completed.length > MAX_HANDOFF_RECORDINGS) completed.splice(0, completed.length - MAX_HANDOFF_RECORDINGS);
        return finalized;
    }

    async listRecordings(params: { backendId?: string; startsWith?: string; skip?: number; limit?: number } = {}) {
        if (this.recordingPathPrefix && params.startsWith && !params.startsWith.startsWith(this.recordingPathPrefix)) {
            throw new MediaRecordingProxyError(403, 'Recording path is outside the configured prefix');
        }
        const skip = Math.max(0, params.skip ?? 0);
        const limit = Math.min(Math.max(1, params.limit ?? 100), 1000);
        const backends = params.backendId ? [await this.mediaServers.resolveBackend(params.backendId)] : await this.mediaServers.resolveBackends();

        const byBackend = await Promise.all(
            backends.map(async backend => this.listBackendRecordings(backend, params.startsWith ?? this.recordingPathPrefix))
        );
        const all = byBackend
            .flat()
            .filter(item => !this.recordingPathPrefix || this.ownsRecordingPath(item.path))
            .sort((a, b) => `${a.backendId}/${a.path}`.localeCompare(`${b.backendId}/${b.path}`));
        return {
            recordings: all.slice(skip, skip + limit),
            total: all.length,
            skip,
            limit
        };
    }

    async downloadRecording(backendId: string, recordingPath: string) {
        this.requireOwnedRecordingPath(recordingPath);
        const backend = await this.mediaServers.resolveBackend(backendId);
        try {
            const url = this.recordingUrl(backend, recordingPath);
            const response = await axios.get(url, {
                ...this.mediaServers.getHttpRequestOptions('GET', url, backend),
                responseType: 'stream',
                timeout: this.recordingHttpTimeoutMs,
                validateStatus: () => true
            });
            return {
                status: response.status,
                headers: response.headers,
                stream: response.data as NodeJS.ReadableStream
            };
        } catch (err) {
            if (err instanceof MediaRecordingProxyError) throw err;
            throw recordingProxyError(err, 'rtpbridge recording download failed');
        }
    }

    async mergeRecordings(targets: RecordingMergeTarget[]) {
        if (!Array.isArray(targets) || targets.length === 0) {
            throw new MediaRecordingProxyError(400, 'recording merge requires at least one target');
        }
        if (targets.length > MAX_RECORDING_MERGE_TARGETS) {
            throw new MediaRecordingProxyError(400, `recording merge supports at most ${MAX_RECORDING_MERGE_TARGETS} targets`);
        }
        for (const target of targets) this.requireOwnedRecordingPath(target.path);

        const tempDir = await mkdtemp(path.join(tmpdir(), 'rtc-session-gateway-recording-merge-'));
        try {
            const sourcePaths: string[] = [];
            for (const [index, target] of targets.entries()) {
                const backend = await this.mediaServers.resolveBackend(target.backendId);
                const sourcePath = path.join(tempDir, `${index + 1}.pcap`);
                await this.downloadRecordingToFile(backend, target.path, sourcePath);
                sourcePaths.push(sourcePath);
            }

            const outputPath = path.join(tempDir, 'merged.pcap');
            await mergePcapFiles(sourcePaths, outputPath);
            const outputStat = await stat(outputPath);

            return {
                status: 200,
                headers: {
                    'content-type': 'application/vnd.tcpdump.pcap',
                    'content-length': outputStat.size,
                    'cache-control': 'no-store'
                },
                stream: createCleanupReadStream(outputPath, tempDir)
            };
        } catch (err) {
            await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
            if (err instanceof MediaRecordingProxyError) throw err;
            throw recordingProxyError(err, 'rtpbridge recording merge failed');
        }
    }

    async deleteRecording(backendId: string, recordingPath: string) {
        this.requireOwnedRecordingPath(recordingPath);
        const backend = await this.mediaServers.resolveBackend(backendId);
        try {
            const url = this.recordingUrl(backend, recordingPath);
            const response = await axios.delete(url, {
                ...this.mediaServers.getHttpRequestOptions('DELETE', url, backend),
                timeout: this.recordingHttpTimeoutMs,
                validateStatus: () => true
            });
            if (response.status >= 200 && response.status < 300) return { deleted: true as const };
            throw new MediaRecordingProxyError(response.status, response.data?.error ?? `rtpbridge recording delete failed with ${response.status}`);
        } catch (err) {
            if (err instanceof MediaRecordingProxyError) throw err;
            throw recordingProxyError(err, 'rtpbridge recording delete failed');
        }
    }

    private requireSession(sessionId: string) {
        const session = this.sessions.get(sessionId);
        if (!session) throw new MediaSessionNotFoundError(`Media session ${sessionId} not found`);
        return session;
    }

    private requireSessionForEndpoint(endpointId: string) {
        const sessionId = this.endpointToSession.get(endpointId);
        if (!sessionId) throw new MediaEndpointNotFoundError(`Media endpoint ${endpointId} not found`);
        return this.requireSession(sessionId);
    }

    private requireEndpointInSession(sessionId: string, endpointId: string) {
        const session = this.requireSession(sessionId);
        const endpointSessionId = this.endpointToSession.get(endpointId);
        if (endpointSessionId !== sessionId || !session.endpoints.has(endpointId)) {
            throw new MediaEndpointNotFoundError(`Media endpoint ${endpointId} not found in session ${sessionId}`);
        }
        return session;
    }

    private addEndpoint(
        session: MediaSessionRecord,
        endpointId: string,
        type: MediaEndpointType,
        direction?: string,
        bridge?: { pairedSessionId?: string; pairedEndpointId?: string }
    ): boolean {
        // A late backend reply for a dropped session must not repopulate indexes that nothing will clean up.
        if (this.sessions.get(session.sessionId) !== session) return false;
        const now = new Date().toISOString();
        session.endpoints.set(endpointId, { endpointId, type, direction, ...bridge, createdAt: now });
        this.endpointToSession.set(endpointId, session.sessionId);
        this.touch(session);
        return true;
    }

    private touch(session: MediaSessionRecord) {
        session.updatedAt = new Date().toISOString();
    }

    private dropSession(sessionId: string) {
        this.handoffSessions.delete(sessionId);
        this.protectedInputs.delete(sessionId);
        this.recordingUncertain.delete(sessionId);
        this.handoffRecordings.delete(sessionId);
        const session = this.sessions.get(sessionId);
        if (!session) return;
        this.cancelSessionActions(session);
        this.dropPairedBridgeEndpoints(session);
        this.sessions.delete(sessionId);
        for (const endpointId of session.endpoints.keys()) {
            this.rtpLocalSdp.delete(endpointId);
            this.endpointToSession.delete(endpointId);
        }
        for (const endpointId of session.endpoints.keys()) this.pendingIceRestarts.delete(endpointId);
        for (const [recordingId, metadata] of this.recordings) {
            if (metadata.sessionId === sessionId) this.recordings.delete(recordingId);
        }
        if (session.callId) this.mediaServers.unregisterCall(session.callId, session.backendId);
    }

    private collectDtmf(
        session: MediaSessionRecord,
        params: GatherParams,
        hooks: {
            input?: RtpbridgeDtmfReceiver;
            waitForPlayback?: boolean;
            onFirstDigit?: () => Promise<void> | void;
            resetTimeoutOn?: {
                event: string;
                timeoutMs: number;
                matches: (event: { endpointId?: string }) => boolean;
            };
        } = {}
    ) {
        const numDigits = positiveIntegerOrDefault(params.numDigits, undefined);
        const timeoutMs = positiveIntegerOrDefault(params.timeoutMs, 5_000)!;
        const interDigitTimeoutMs = positiveIntegerOrDefault(params.interDigitTimeoutMs, timeoutMs)!;
        const terminator = params.terminator ?? '#';
        const { promise: result, resolve, reject } = Promise.withResolvers<GatherResult>();
        const release = this.claimEndpointAction(params.endpointId, 'gather', () => cancel());

        const input = hooks.input;
        let digits = '';
        let timer: NodeJS.Timeout | undefined;
        let finished = false;
        let cancelled = false;
        let firstDigit = true;

        const cleanup = () => {
            if (timer) clearTimeout(timer);
            if (input) {
                input.digits.off('digit', onPrivateDigit);
                input.closed.removeEventListener('abort', cancel);
                session.client.off('session.protection.faulted', onProtectionFailure);
            } else {
                session.client.off('dtmf', onDtmf);
            }
            if (hooks.resetTimeoutOn) session.client.removeListener(hooks.resetTimeoutOn.event, onTimeoutReset);
            if (!hooks.waitForPlayback) release();
        };

        const finish = (reason: GatherResult['reason']) => {
            if (finished) return;
            finished = true;
            cleanup();
            resolve({ digits, reason });
        };

        const armTimer = (delayMs: number) => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => finish('timeout'), delayMs);
        };

        const resetTimeout = (delayMs: number) => {
            if (!finished && !digits) armTimer(delayMs);
        };
        const startTimeout = () => {
            if (!finished && !timer) armTimer(timeoutMs);
        };

        const onTimeoutReset = this.guarded('gather.timeoutReset', (event: { endpointId?: string }) => {
            if (hooks.resetTimeoutOn?.matches(event)) resetTimeout(hooks.resetTimeoutOn.timeoutMs);
        });

        const onDtmf = this.guarded('dtmf', (event: { endpointId?: string; digit?: string }) => {
            if (event.endpointId !== params.endpointId || !event.digit) return;
            const digit = event.digit.toUpperCase();
            if (terminator.includes(digit)) {
                finish('terminator');
                return;
            }

            digits += digit;
            if (firstDigit) {
                firstDigit = false;
                void hooks.onFirstDigit?.();
            }
            if (numDigits && digits.length >= numDigits) {
                finish('digits');
                return;
            }
            armTimer(interDigitTimeoutMs);
        });

        const onPrivateDigit = (digit: string) => onDtmf({ endpointId: params.endpointId, digit });
        const onProtectionFailure = () => {
            if (finished) return;
            finished = true;
            cleanup();
            reject(new MediaUnavailableError('Protected DTMF input was interrupted'));
        };

        const cancel = () => {
            cancelled = true;
            if (input) digits = '';
            finish('cancelled');
        };
        if (input) {
            input.digits.on('digit', onPrivateDigit);
            input.closed.addEventListener('abort', cancel, { once: true });
            session.client.on('session.protection.faulted', onProtectionFailure);
        } else {
            session.client.on('dtmf', onDtmf);
        }
        if (hooks.resetTimeoutOn) session.client.on(hooks.resetTimeoutOn.event, onTimeoutReset);
        if (input?.closed.aborted) cancel();
        else if (!hooks.waitForPlayback) startTimeout();
        return { result, cancel, release, startTimeout, resetTimeout, wasCancelled: () => cancelled };
    }

    private async waitForLeaveMessageTerminator(
        session: MediaSessionRecord,
        params: LeaveMessageParams,
        signal: AbortSignal
    ): Promise<LeaveMessageResult['terminator']> {
        const maxDurationMs = positiveIntegerOrDefault(params.maxWaitMs, 60_000)!;
        const terminator = params.terminator ?? '#';

        return new Promise(resolve => {
            let resolved = false;
            const done = (reason: LeaveMessageResult['terminator']) => {
                if (resolved) return;
                resolved = true;
                cleanup();
                resolve(reason);
            };
            const maxTimer = setTimeout(() => done('max-duration'), maxDurationMs);
            const onSilence = this.guarded('vad.silence', (event?: { endpointId?: string }) => {
                if (event?.endpointId && event.endpointId !== params.endpointId) return;
                done('silence');
            });
            const onDtmf = this.guarded('dtmf', (event: { endpointId?: string; digit?: string }) => {
                if (event.endpointId === params.endpointId && event.digit && terminator.includes(event.digit.toUpperCase())) {
                    done('dtmf');
                }
            });
            const cleanup = () => {
                clearTimeout(maxTimer);
                session.client.removeListener('vad.silence', onSilence);
                session.client.removeListener('dtmf', onDtmf);
                signal.removeEventListener('abort', onAbort);
            };
            const onAbort = () => done('cancelled');

            session.client.on('vad.silence', onSilence);
            session.client.on('dtmf', onDtmf);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) done('cancelled');
        });
    }

    private async playToCompletion(session: MediaSessionRecord, source: string, timeoutMs: number, signal?: AbortSignal) {
        const playback = await session.client.createFileEndpoint(session.sessionId, { source });
        this.addEndpoint(session, playback.endpointId, 'file');
        try {
            if (signal?.aborted) return false;
            return await new Promise<boolean>((resolve, reject) => {
                const timeout = setTimeout(() => {
                    cleanup();
                    reject(new Error(`Media playback timed out after ${timeoutMs}ms`));
                }, timeoutMs);
                const onFinished = this.guarded('endpoint.file.finished', (event: { endpointId?: string; reason?: string; error?: string }) => {
                    if (event.endpointId !== playback.endpointId) return;
                    cleanup();
                    if (event.reason === 'error' || event.error) {
                        reject(new Error(`Media playback failed: ${event.error ?? 'unknown error'}`));
                    } else {
                        resolve(true);
                    }
                });
                const onAbort = () => {
                    cleanup();
                    resolve(false);
                };
                const cleanup = () => {
                    clearTimeout(timeout);
                    session.client.removeListener('endpoint.file.finished', onFinished);
                    signal?.removeEventListener('abort', onAbort);
                };
                session.client.on('endpoint.file.finished', onFinished);
                signal?.addEventListener('abort', onAbort, { once: true });
                if (signal?.aborted) onAbort();
            });
        } finally {
            await this.removeTrackedEndpoint(session, playback.endpointId).catch(() => undefined);
        }
    }

    private async playTone(session: MediaSessionRecord, tone: string, durationMs: number) {
        const playback = await session.client.createToneEndpoint(session.sessionId, { tone, durationMs });
        this.addEndpoint(session, playback.endpointId, 'tone');
        try {
            await new Promise(resolve => setTimeout(resolve, durationMs + 100));
        } finally {
            await this.removeTrackedEndpoint(session, playback.endpointId).catch(() => undefined);
        }
    }

    private async removeTrackedEndpoint(session: MediaSessionRecord, endpointId: string) {
        const endpoint = session.endpoints.get(endpointId);
        try {
            await session.client.removeEndpoint(endpointId);
        } catch (err) {
            if (this.sessions.get(session.sessionId) === session && session.endpoints.has(endpointId)) throw err;
        }
        this.removeEndpointSnapshot(session, endpointId);
        if (endpoint?.type === 'bridge') this.removePairedBridgeEndpoint(endpoint);
    }

    private removeEndpointSnapshot(session: MediaSessionRecord, endpointId: string) {
        this.rtpLocalSdp.delete(endpointId);
        session.endpoints.delete(endpointId);
        this.endpointToSession.delete(endpointId);
        this.pendingIceRestarts.delete(endpointId);
        this.activeEndpointActions.delete(endpointId);
        this.touch(session);
    }

    private removePairedBridgeEndpoint(endpoint: MediaEndpointSnapshot) {
        if (!endpoint.pairedSessionId || !endpoint.pairedEndpointId) return;
        const pairedSession = this.sessions.get(endpoint.pairedSessionId);
        if (!pairedSession) return;
        this.removeEndpointSnapshot(pairedSession, endpoint.pairedEndpointId);
    }

    private dropPairedBridgeEndpoints(session: MediaSessionRecord) {
        for (const endpoint of session.endpoints.values()) {
            if (endpoint.type === 'bridge') this.removePairedBridgeEndpoint(endpoint);
        }
    }

    private claimEndpointAction(endpointId: string, action: string, cancel: () => void = () => undefined) {
        const active = this.activeEndpointActions.get(endpointId);
        if (active) throw new MediaActionConflictError(`Endpoint ${endpointId} already has active ${active.name}`);
        const record = { name: action, cancel };
        this.activeEndpointActions.set(endpointId, record);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            if (this.activeEndpointActions.get(endpointId) === record) this.activeEndpointActions.delete(endpointId);
        };
    }

    private cancelEndpointAction(endpointId: string) {
        this.activeEndpointActions.get(endpointId)?.cancel();
    }

    private cancelSessionActions(session: MediaSessionRecord) {
        for (const endpointId of session.endpoints.keys()) this.cancelEndpointAction(endpointId);
    }

    private assertDtmfGatherAvailable(session: MediaSessionRecord, endpointId: string, sensitive: boolean) {
        if (this.protectedInputs.has(session.sessionId)) {
            throw new MediaActionConflictError('Media session already has protected input');
        }
        if (sensitive && (this.activeEndpointActions.has(endpointId) || this.handoffSessions.has(session.sessionId))) {
            throw new MediaActionConflictError('Cannot protect an endpoint with an active media action');
        }
    }

    private async withProtectedInput<T>(
        session: MediaSessionRecord,
        endpointId: string,
        playback: boolean,
        operation: (input: RtpbridgeDtmfReceiver) => Promise<T>
    ): Promise<T> {
        const { client, sessionId } = session;
        const modeId = randomUUID();
        const endpoint = session.endpoints.get(endpointId);
        if (endpoint?.type !== 'rtp' && endpoint?.type !== 'webrtc') {
            throw new MediaActionConflictError('Protected DTMF requires an RTP or WebRTC participant');
        }
        this.protectedInputs.set(sessionId, endpointId);
        let input: RtpbridgeDtmfReceiver | undefined;
        let startingProtection = false;
        let receiverRetired = false;
        let releaseGuard = true;
        try {
            const { capabilities } = await client.getServerInfo();
            if (
                !capabilities?.includes('protection_split_mixer') ||
                !capabilities.includes('websocket_receive_dtmf') ||
                (playback && !capabilities.includes('playback_routing'))
            ) {
                throw new MediaUnavailableError('rtpbridge does not support protected DTMF input');
            }
            const initial = await client.getProtection();
            if (initial.state !== 'inactive') throw new MediaActionConflictError('rtpbridge session already has active protection');
            input = await client.openDtmfReceiver();
            this.requireEndpointInSession(sessionId, endpointId);
            if (session.destroying) throw new MediaUnavailableError('Media session is closing');
            if (input.closed.aborted) throw new MediaUnavailableError('Protected DTMF receiver closed');
            startingProtection = true;
            const participants = [endpointId, input.endpointId];
            const active = await client.startProtection(modeId, initial.revision, participants);
            if (
                active.modeId !== modeId ||
                active.state !== 'active' ||
                active.authorizedParticipants.length !== participants.length ||
                !participants.every(id => active.authorizedParticipants.includes(id)) ||
                input.closed.aborted
            ) {
                throw new MediaUnavailableError('rtpbridge did not confirm protected DTMF input');
            }
            this.requireEndpointInSession(sessionId, endpointId);
            if (session.destroying) throw new MediaUnavailableError('Media session is closing');
            return await operation(input);
        } finally {
            try {
                if (startingProtection && !session.destroying && this.sessions.get(sessionId) === session) {
                    // A lost start or stop response can still have changed the backend. Read the live mode before releasing it.
                    let state = await client.getProtection();
                    const ownedMode = state.modeId === modeId;
                    if (ownedMode && state.state !== 'draining') {
                        try {
                            state = await client.stopProtection(modeId, state.revision);
                        } catch (err) {
                            if (!(err instanceof RtpbridgeTimeoutError)) throw err;
                            state = await client.getProtection();
                        }
                    }
                    const deadline = Date.now() + 6_000;
                    while (state.modeId === modeId && state.state === 'draining' && Date.now() < deadline) {
                        await delay(100);
                        state = await client.getProtection();
                    }
                    if (state.state !== 'inactive') throw new Error('rtpbridge protection did not return to inactive');
                    // rtpbridge retires the private receiver as part of draining this mode.
                    receiverRetired = ownedMode;
                }
            } catch {
                if (!session.destroying && this.sessions.get(sessionId) === session) {
                    releaseGuard = false;
                    this.logger.error({ sessionId, endpointId }, 'Could not confirm that protected input ended');
                    throw new MediaUnavailableError('Could not confirm that protected input ended');
                }
            } finally {
                if (input) {
                    input.close();
                    if (!receiverRetired && !session.destroying && this.sessions.get(sessionId) === session)
                        await client.removeEndpoint(input.endpointId).catch(() => undefined);
                }
                if (releaseGuard) this.protectedInputs.delete(sessionId);
            }
        }
    }

    private publishRtpbridgeEvent(session: MediaSessionRecord, event: unknown) {
        if (!session.ownerConnectionId || !this.eventPublisher) return;
        const publishableEvent = redactSensitiveDtmfEvent(event, this.protectedInputs.get(session.sessionId));
        this.eventPublisher.sendEvent(session.ownerConnectionId, {
            event: 'media.rtpbridge',
            sessionId: session.sessionId,
            data: publishableEvent
        });
    }

    private recordingMetadata(session: MediaSessionRecord, filePath: string) {
        const recordingPath = this.relativeRecordingPath(filePath);
        this.requireOwnedRecordingPath(recordingPath);
        return {
            backendId: session.backendId,
            filePath,
            recordingPath,
            downloadPath: session.backendId ? `/recordings/${encodeURIComponent(session.backendId)}/${encodeRecordingPath(recordingPath)}` : ''
        };
    }

    private relativeRecordingPath(filePath: string) {
        const root = this.recordingsRootPath();
        const normalized = filePath.replace(/\\/g, '/');
        if (path.isAbsolute(normalized)) {
            const relative = path.relative(root, normalized);
            if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative;
        }
        return normalized.replace(/^\/+/, '');
    }

    private recordingFilePath(requestedPath: string | undefined, sessionId: string) {
        const root = this.recordingsRootPath();
        const requested = (requestedPath ?? `${this.recordingPathPrefix ?? ''}${sessionId}-${randomUUID()}.pcap`).replace(/\\/g, '/');
        const resolved = path.resolve(root, requested);
        const relative = path.relative(root, resolved);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
            throw new MediaRecordingProxyError(400, 'recording filePath must be inside configured recordings path');
        }
        this.requireOwnedRecordingPath(relative);
        return resolved;
    }

    private ownsRecordingPath(recordingPath: string): boolean {
        const segments = safeRecordingPathSegments(recordingPath);
        return (
            segments.length === 1 &&
            !!this.recordingPathPrefix &&
            segments[0].startsWith(this.recordingPathPrefix) &&
            segments[0].length > this.recordingPathPrefix.length
        );
    }

    private requireOwnedRecordingPath(recordingPath: string): void {
        if (this.recordingPathPrefix && !this.ownsRecordingPath(recordingPath)) {
            throw new MediaRecordingProxyError(403, 'Recording path is outside the configured prefix');
        }
    }

    private recordingsRootPath() {
        return path.resolve(this.recordingsPath.replace(/\\/g, '/').replace(/\/+$/, '') || '/');
    }

    private async listBackendRecordings(backend: RtpbridgeBackend, startsWith?: string): Promise<RecordingListItem[]> {
        const recordings: RecordingListItem[] = [];
        const pageLimit = 1000;
        let skip = 0;
        let total: number | undefined;

        do {
            const url = new URL('/recordings', ensureTrailingSlash(backend.httpUrl));
            if (startsWith) url.searchParams.set('startsWith', startsWith);
            url.searchParams.set('skip', String(skip));
            url.searchParams.set('limit', String(pageLimit));
            // rtpbridge percent-decodes query values without translating '+'
            // into a space, so use percent encoding for prefix whitespace.
            url.search = url.search.replaceAll('+', '%20');

            try {
                const response = await axios.get<{ recordings?: string[]; total?: number }>(url.toString(), {
                    ...this.mediaServers.getHttpRequestOptions('GET', url.toString(), backend),
                    timeout: this.recordingHttpTimeoutMs
                });
                const page = response.data.recordings ?? [];
                total = typeof response.data.total === 'number' ? response.data.total : undefined;
                recordings.push(
                    ...page.map(recordingPath => ({
                        backendId: backend.id,
                        path: recordingPath
                    }))
                );
                if (page.length === 0 || page.length < pageLimit) break;
                skip += page.length;
            } catch (err) {
                throw recordingProxyError(err, 'rtpbridge recording list failed');
            }
        } while (total === undefined || skip < total);

        return recordings;
    }

    private recordingUrl(backend: RtpbridgeBackend, recordingPath: string) {
        return new URL(`/recordings/${encodeRecordingPath(recordingPath)}`, ensureTrailingSlash(backend.httpUrl)).toString();
    }

    private async downloadRecordingToFile(backend: RtpbridgeBackend, recordingPath: string, destinationPath: string) {
        let response;
        try {
            const url = this.recordingUrl(backend, recordingPath);
            response = await axios.get(url, {
                ...this.mediaServers.getHttpRequestOptions('GET', url, backend),
                responseType: 'stream',
                timeout: this.recordingHttpTimeoutMs,
                validateStatus: () => true
            });
        } catch (err) {
            throw recordingProxyError(err, 'rtpbridge recording download failed');
        }

        if (response.status < 200 || response.status >= 300) {
            destroyStream(response.data);
            throw new MediaRecordingProxyError(response.status, `rtpbridge recording download failed with ${response.status}`);
        }

        try {
            await pipeline(response.data as NodeJS.ReadableStream, createWriteStream(destinationPath));
        } catch (err) {
            throw recordingProxyError(err, 'rtpbridge recording download failed');
        }
    }
}

function redactSensitiveDtmfEvent(event: unknown, protectedEndpointId?: string): unknown {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return event;
    const message = event as { event?: unknown; data?: unknown };
    if (message.event !== 'dtmf' || !message.data || typeof message.data !== 'object' || Array.isArray(message.data)) {
        return event;
    }
    const data = message.data as Partial<RtpbridgeDtmfEvent>;
    const sensitive = data.sensitive === true || (protectedEndpointId !== undefined && data.endpointId === protectedEndpointId);
    if (!sensitive) return event;
    return {
        ...message,
        data: {
            ...data,
            digit: '~',
            sensitive: true
        }
    };
}

function selectCoturnIpv4(mediaIp: RtpbridgeServerInfo['mediaIp']): string | undefined {
    const candidates = Array.isArray(mediaIp) ? mediaIp : [mediaIp];
    for (const candidate of candidates) {
        if (typeof candidate !== 'string') continue;
        const trimmed = candidate.trim();
        if (isIP(trimmed) === 4) return trimmed;
    }
    return undefined;
}

function snapshotSession(session: MediaSessionRecord): MediaSessionSnapshot {
    return {
        sessionId: session.sessionId,
        callId: session.callId,
        backendId: session.backendId,
        ...(session.iceConfiguration ? { iceConfiguration: session.iceConfiguration } : {}),
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        endpoints: [...session.endpoints.values()]
    };
}

function encodeRecordingPath(recordingPath: string) {
    return safeRecordingPathSegments(recordingPath)
        .map(segment => encodeURIComponent(segment))
        .join('/');
}

function safeRecordingPathSegments(recordingPath: string) {
    const segments = recordingPath
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .split('/')
        .filter(Boolean)
        .map(segment => {
            let decoded: string;
            try {
                decoded = decodeURIComponent(segment);
            } catch {
                throw new MediaRecordingProxyError(400, 'Invalid recording path');
            }
            if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
                throw new MediaRecordingProxyError(400, 'Invalid recording path');
            }
            return decoded;
        });

    if (!segments.length) throw new MediaRecordingProxyError(400, 'Invalid recording path');
    return segments;
}

async function mergePcapFiles(segmentPaths: string[], outputPath: string) {
    if (!segmentPaths.length) throw new MediaRecordingProxyError(400, 'No PCAP segments to merge');

    const firstHeader = await readPcapHeader(segmentPaths[0]);
    const output = createWriteStream(outputPath);
    try {
        output.write(firstHeader);
        for (const segmentPath of segmentPaths) {
            const header = await readPcapHeader(segmentPath);
            if (!header.equals(firstHeader)) {
                throw new MediaRecordingProxyError(422, 'PCAP segments have incompatible headers');
            }
            await appendFileRange(output, segmentPath, PCAP_HEADER_BYTES);
        }
    } catch (err) {
        output.destroy();
        throw err;
    }

    output.end();
    await once(output, 'close');
}

async function readPcapHeader(filePath: string) {
    const file = await open(filePath, 'r');
    try {
        const header = Buffer.alloc(PCAP_HEADER_BYTES);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        if (bytesRead !== header.length) throw new MediaRecordingProxyError(422, 'Invalid PCAP segment');
        return header;
    } finally {
        await file.close();
    }
}

async function appendFileRange(output: WriteStream, filePath: string, start: number) {
    const input = createReadStream(filePath, { start });
    try {
        for await (const chunk of input) {
            if (!output.write(chunk)) await once(output, 'drain');
        }
    } finally {
        input.destroy();
    }
}

function createCleanupReadStream(filePath: string, tempDir: string) {
    const stream = createReadStream(filePath);
    let cleaned = false;
    const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    };
    stream.once('close', cleanup);
    stream.once('error', cleanup);
    return stream;
}

function destroyStream(stream: unknown) {
    if (stream && typeof (stream as any).destroy === 'function') {
        (stream as any).destroy();
    }
}

function positiveIntegerOrDefault(value: number | undefined, fallback: number | undefined) {
    if (value === undefined) return fallback;
    if (!Number.isInteger(value) || value <= 0)
        throw new MediaRecordingProxyError(400, 'media action timing and count values must be positive integers');
    return value;
}

function recordingProxyError(err: unknown, fallbackMessage: string) {
    if (err instanceof AxiosError) {
        if (err.response) {
            return new MediaRecordingProxyError(err.response.status, err.response.data?.error ?? fallbackMessage);
        }
        if (err.code === 'ECONNABORTED') {
            return new MediaRecordingProxyError(504, `${fallbackMessage}: timeout`);
        }
    }
    return new MediaRecordingProxyError(502, fallbackMessage);
}

function ensureTrailingSlash(url: string) {
    return url.endsWith('/') ? url : `${url}/`;
}
