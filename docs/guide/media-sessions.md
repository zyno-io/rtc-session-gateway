# Media Sessions

Media sessions are backed by the rtpbridge backends in the endpoint catalog's `media` section.

## Session Lifecycle

Create:

```json
{ "type": "request", "id": "1", "method": "session.create", "params": { "callId": "call-1" } }
```

When `COTURN_AUTH_SECRET` or explicit ICE URLs are configured, the response includes an `iceConfiguration` for the rtpbridge backend selected for the session. Its URLs come from that backend's catalog `turn.urls`, then `COTURN_URLS_JSON`. Without either, the gateway returns STUN, TURN/UDP and TURN/TCP URLs on port 3478 of the backend's advertised IPv4 media address, for a cohosted coturn; it never invents a TLS TURN URL. TURN entries carry expiring credentials; STUN entries carry none. Use this configuration before gathering the first browser offer.

TURN credentials default to a 24-hour lifetime. `expiresAt` is explicit so long-lived clients can request `webrtc.restartIce` before expiry. Every restart response carries a freshly minted `iceConfiguration` for the session's current backend; clients must replace their peer-connection ICE servers before answering the restart offer.

Delete:

```json
{ "type": "request", "id": "2", "method": "session.delete", "params": { "sessionId": "media-session-1" } }
```

Media sessions created through a control connection are owned by that connection and are cleaned up when it disconnects. SIP dialogs created or accepted through that connection are terminated at the same time so calls cannot remain alive without an application owner.

## WebRTC

Gateway-generated offer:

```json
{
  "type": "request",
  "id": "3",
  "method": "webrtc.createOffer",
  "params": { "sessionId": "media-session-1", "direction": "sendrecv" }
}
```

Browser-generated offer:

```json
{
  "type": "request",
  "id": "4",
  "method": "webrtc.createFromOffer",
  "params": { "sessionId": "media-session-1", "sdp": "v=0..." }
}
```

ICE restart:

```json
{
  "type": "request",
  "id": "5",
  "method": "webrtc.restartIce",
  "params": { "endpointId": "webrtc-1" }
}
```

## RTP

RTP endpoints can be created from a gateway offer or from a remote offer. RTP re-INVITE is available for SIP media renegotiation.

## Bridge And Unbridge

Bridge sessions:

```json
{
  "type": "request",
  "id": "6",
  "method": "media.bridge",
  "params": {
    "sessionId": "media-session-1",
    "targetSessionId": "media-session-2",
    "direction": "sendrecv"
  }
}
```

Unbridge:

```json
{
  "type": "request",
  "id": "7",
  "method": "media.unbridge",
  "params": { "endpointId": "bridge-1" }
}
```

Bridge operations require both sessions to be on the same rtpbridge backend. Sessions with the same `callId` are pinned to the same backend.

## Media Actions

Implemented commands:

- `media.play`
- `media.playAndWait`
- `media.stop`
- `media.gather`
- `media.playAndGather`
- `media.leaveMessage`
- `dtmf.inject`
- `endpoint.updateDirection`

`media.playAndWait` resolves after the file endpoint finishes playback. `media.gather` and `media.playAndGather` let applications collect digits without repeated application round trips for each RFC4733 event. For `media.playAndGather`, set `postPlaybackTimeoutMs` to restart the no-input timer when prompt playback finishes while continuing to accept digits during the prompt. Set `sensitive: true` for private input. The gateway starts rtpbridge session protection with the input endpoint and a dedicated DTMF receiver in the protected mix. To collect private input without playback, create the session over the control WebSocket and wait for the `session.protection.started` event in `media.rtpbridge` before asking the caller to enter digits. Prompts play in the protected mix and protected audio and digits stay out of rtpbridge recordings. The gateway receives digits through the media WebSocket on the same rtpbridge backend and returns only the completed gather to its requester. It waits for the protection drain before resuming ordinary gathers. An unsupported backend or unconfirmed protection state fails the request.

`media.leaveMessage` waits for sufficient silence using existing rtpbridge VAD behavior, then plays a configured message source.
