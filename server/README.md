# Belote Signaling Server

Lightweight signaling server for WebRTC peer connection establishment. Handles room management, relays ICE/SDP signaling data between players, and serves STUN/TURN ICE server configuration. Contains no game logic.

## Development

Install dependencies with `npm ci` at the repository root using Node.js 24. Run these commands from `server/`.

```bash
npm run dev        # Start with hot reload (tsx watch) on port 3001
npm run typecheck  # TypeScript check without emitting
npm run build      # Compile TypeScript to dist/
npm start          # Run the compiled dist/index.js after building
npm test           # Run server unit tests
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3001` | Server listen port |
| `CLIENT_URL` | `http://localhost:5173` | CORS allowed origin(s); supports a comma-separated list (e.g. `https://a.com,https://b.com`) |
| `METERED_DOMAIN` | -- | Metered TURN domain (e.g. `myapp.metered.live`) for retrieving TURN credentials via Metered's REST API |
| `METERED_APP_NAME` | -- | Alternative to `METERED_DOMAIN` (app name such as `myapp`, automatically expanded to `myapp.metered.live`) |
| `METERED_API_KEY` | -- | Credential-scoped Metered API key paired with `METERED_DOMAIN` or `METERED_APP_NAME` (credential expiry/rotation is configured separately in Metered) |
| `TURN_USERNAME` | -- | Static Metered TURN username (used if `METERED_DOMAIN`/`METERED_APP_NAME` + `METERED_API_KEY` are not configured or unavailable) |
| `TURN_CREDENTIAL` | -- | Static Metered TURN credential paired with `TURN_USERNAME` |

## API

### Health Check

`GET /health` -- Returns `200` with `{ "status": "ok" }` if the server is running.

### ICE / TURN Servers

`GET /ice-servers` -- Returns `{ "iceServers": RTCIceServer[] }` with `Cache-Control: no-store`.

- Always includes default public STUN servers (`stun:stun.l.google.com:19302`, `stun:global.stun.twilio.com:3478`, `stun:stun.relay.metered.ca:80`).
- If `METERED_DOMAIN` (or `METERED_APP_NAME`) and a credential-scoped `METERED_API_KEY` are set, retrieves the configured TURN credential from Metered's REST API and caches the response in memory for 5 minutes (credential expiry and rotation are managed separately via Metered's credential configuration).
- Otherwise (or if Metered is unreachable), falls back to static Metered TURN entries when `TURN_USERNAME` and `TURN_CREDENTIAL` are set, or STUN-only if neither is configured.

### Socket.io Events

The host and guest must supply matching positive integer `matchVersion` values. Older clients that omit the field can play together using the implicit version `0`. Deploy the version-aware server before updating the clients.

The server holds seats for up to two minutes after a signaling disconnect once the room has started. The host can start the room by reserving the opening deal through `peer-connected`. Otherwise the guest starts it by confirming receipt of the deal. Until then, a guest disconnect frees the seat and a host disconnect closes the room.

| Event | Direction | Payload | Description |
|-------|-----------|---------|-------------|
| `create-room` | Client -> Server | `--` or `{ attemptId?, matchVersion? }` | Replaces the socket's prior room. Returns `{ code, reconnectToken, matchVersion }` or `{ error }`. The optional `attemptId` scopes cleanup after a timeout. |
| `join-room` | Client -> Server | `code: string` or `{ code, attemptId?, matchVersion? }` | Checks the code and version before assigning a provisional guest seat. Rejects self-joins and allows retries by the same guest socket. Returns `{ success, error?, reconnectToken?, matchVersion? }`. |
| `confirm-join` | Client -> Server | `code: string` or `{ code, attemptId? }` | Records that the guest received the token and protects the seat from late `cancel-join` requests. The room remains unstarted. |
| `cancel-join` | Client -> Server | `code: string` or `{ code, attemptId? }` | Releases a matching provisional guest join after a client-side join timeout so the room returns to open lobby state |
| `rejoin-room` | Client -> Server | `{ code, role, token, passive?, retry?, failedNegotiationId? }` | Rejoins an active room within the 2-minute disconnect grace window. Acknowledges with `{ success, error?, role?, peerPresent?, alreadyNegotiating?, negotiationId? }`. Pass `passive: true` to restore a signaling seat while the data channel is still open without triggering renegotiation, `retry: true` when retrying after a missed acknowledgement, and `failedNegotiationId` when a replacement peer failed locally and requires a fresh negotiation. Clients check `peerPresent`, `alreadyNegotiating`, and `negotiationId` before creating a WebRTC peer: if `!peerPresent`, wait for `peer-reconnected`; if `peerPresent` and `!alreadyNegotiating` (or if `negotiationId` has not yet been initialized locally), start a fresh peer for `role`; if already initialized for that `negotiationId`, keep the in-progress negotiation |
| `peer-connected` | Client -> Server | `code: string` or `{ code, negotiationId?, reserveOpening? }` | The host sends `reserveOpening: true` with the current negotiation ID after the guest confirms its seat and before sending the deal. The server replies `{ ok, openingSupported: true }`. Guest confirmation and later negotiation completions receive `{ ok }`. |
| `leave-room` | Client -> Server | `--`, `{ createAttemptId }`, or `{ code, role, token }` | Explicitly leaves and closes the room (unscoped closes all rooms for this socket; `{ createAttemptId }` cancels a timed-out room creation; `{ code, role, token }` scopes closure to a specific room or cancels a provisional guest join). Acknowledges `{ ok }` |
| `peer-joined` | Server -> Host | `{ socketId }` | Notifies the host that a guest has joined |
| `peer-join-cancelled` | Server -> Host | -- | Notifies the host that a timed-out or disconnected provisional guest join was released |
| `peer-reconnected` | Server -> Peer | `{ role, negotiationId? }` | Notifies the waiting peer to negotiate a fresh WebRTC connection for `negotiationId` |
| `signal` | Client -> Server | `{ roomCode, signal }` | Validates payload and relays WebRTC signaling data to the other peer in the room |
| `signal` | Server -> Client | `{ roomCode, signal, from }` | Forwarded signaling data from the other peer |
| `peer-disconnected` | Server -> Peer | `{ preserved, roomCode? }` | Notifies the remaining peer when a player disconnects (`preserved: true`) or explicitly leaves (`preserved: false`); `roomCode` is included on disconnect and `leave-room` events |

## Structure

```
src/
├── index.ts       # Express + Socket.io server setup, CORS, /health, /ice-servers, graceful shutdown
├── signaling.ts   # Socket.io event handlers with input validation
├── rooms.ts       # Room CRUD, room cap, code generation, auto-cleanup (1 hour TTL)
├── iceServers.ts  # STUN/TURN configuration and Metered credential fetching + cache
└── __tests__/     # Unit tests (rooms, iceServers, signaling)
```

Room codes use `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (no `I`, `O`, `0`, `1` to avoid ambiguity).
