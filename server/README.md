# Belote Signaling Server

Lightweight signaling server for WebRTC peer connection establishment. Handles room management, relays ICE/SDP signaling data between players, and serves STUN/TURN ICE server configuration. Contains no game logic.

## Development

```bash
npm run dev        # Start with hot reload (tsx watch) on port 3001
npm start          # Start without watch
npm run typecheck  # TypeScript check without emitting
npm run build      # Compile TypeScript to dist/
npm test           # Run server unit tests
```

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3001` | Server listen port |
| `CLIENT_URL` | `http://localhost:5173` | CORS allowed origin(s); supports a comma-separated list (e.g. `https://a.com,https://b.com`) |
| `TURN_URLS` | -- | Comma-separated TURN URLs for coturn REST authentication, e.g. `turn:relay.example.com:3478,turns:relay.example.com:443` |
| `TURN_SHARED_SECRET` | -- | Shared secret for the configured relay. Keep it on the server and in coturn. |
| `TURN_TTL_SECONDS` | `3600` | Lifetime of each coturn credential, 60 to 86400 seconds |
| `METERED_DOMAIN` | -- | Alternative Metered domain for an existing credential, e.g. `myapp.metered.live` |
| `METERED_APP_NAME` | -- | Alternative to `METERED_DOMAIN` (bare app name expanded to `<name>.metered.live`) |
| `METERED_API_KEY` | -- | Credential-scoped Metered API key paired with the domain or app name |
| `METERED_CREDENTIAL_EXPIRES_AT` | -- | Optional provider expiry in ISO 8601 UTC format. Omit to disable caching of Metered responses. |
| `TURN_USERNAME` | -- | Legacy static Metered fallback. Leave unset to avoid long-lived credentials. |
| `TURN_CREDENTIAL` | -- | Static Metered TURN credential paired with `TURN_USERNAME` |

## API

### Health Check

`GET /health` -- Returns `200` with `{ "status": "ok" }` if the server is running.

### ICE / TURN Servers

`GET /ice-servers` returns `{ iceServers, maxAgeMs }` with `Cache-Control: no-store`. Anonymous requests receive public STUN servers only. After both seats are assigned, each client sends its room code in `X-Room-Code` and its reconnect token in `Authorization: Bearer <token>`. Forward both headers through the proxy, keep them out of logs, and use HTTPS. The server checks that both players are connected before and after the provider call. Each process limits authorized requests to 12 per seat and 120 per direct network address per minute. A shared reverse proxy counts as one address. Excess requests return HTTP 429 with `Retry-After`. Keep provider quotas in place because anyone can create a new table.

1. **Preferred setup.** Set `TURN_URLS` and `TURN_SHARED_SECRET` together and configure [coturn REST authentication](https://github.com/coturn/coturn/wiki/turnserver) with `use-auth-secret` and the same `static-auth-secret`. The server issues a random, time-limited username and a signed credential. Keep clocks synchronized. Choose a TTL that covers expected relay use. Invalid shared-secret configuration falls back to public STUN.
2. **Existing Metered installations.** Without shared-secret settings, the server can retrieve an existing credential using the scoped API key. Configure [expiry and rotation at Metered](https://www.metered.ca/docs/turnserver-guides/expiring-turn-credentials/) and update `METERED_CREDENTIAL_EXPIRES_AT` with the key when rotating it. This environment variable limits local reuse only. The provider enforces actual expiry. Concurrent requests share one lookup. Both caches stop after at most five minutes or 30 seconds before configured expiry, whichever comes first. Unknown expiry disables caching.
3. **Fallback.** When Metered is unavailable, the server uses the separately configured static username and credential, or public STUN alone. Static credentials can be reused by anyone who receives them. Omit them for expiring-only deployments.

### Socket.io Events

The host and guest must supply matching positive integer `matchVersion` values. Older clients that omit the field can play together using the implicit version `0`. Deploy the version-aware server before updating the clients.

Unused lobbies expire after one hour. The host can start a room by reserving the opening deal through `peer-connected`. Otherwise the guest starts it by confirming receipt of the deal. Until then, a guest disconnect frees the seat and a host disconnect closes the room. Started rooms stay open while both players remain connected. After a signaling disconnect the server holds seats for up to two minutes.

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
| `lobby-expired` | Server -> Room | `{ roomCode }` | Closes an unused lobby once its invite expires |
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
