# Belote Maniee

A two-player Belote card game. Play with a friend over WebRTC or practice solo against a Casual or Smart bot.

## Project Structure

```
belote/
├── client/          # React frontend (Vite + TypeScript + Tailwind)
│   ├── src/
│   │   ├── game/        # Deterministic game engine, heuristic bot, and reactions
│   │   ├── networking/  # WebRTC peer connection, Socket.io signaling, invite links
│   │   ├── components/  # React UI components (table, lobby, modals, reactions)
│   │   ├── hooks/       # React hooks (useGame, usePeer, useBotPlayer, feedback, shortcuts)
│   │   ├── store/       # Zustand state management & localStorage persistence
│   │   ├── audio/       # Synthesized Web Audio sound effects
│   │   └── telemetry.ts # Optional lazy-loaded Sentry telemetry
│   └── e2e/             # Playwright E2E tests (P2P, bot, UI features, reconnection)
├── server/          # Signaling server (Express + Socket.io)
│   └── src/
│       ├── index.ts      # HTTP server entry point (/health, /ice-servers)
│       ├── signaling.ts  # Socket.io event handlers
│       ├── rooms.ts      # Room management & reconnect grace window
│       └── iceServers.ts # STUN/TURN ICE server configuration
└── package.json     # npm workspaces root
```

## Quick Start

```bash
# Install dependencies
npm install

# Start the signaling server (port 3001)
cd server && npm run dev &

# Start the client dev server (port 5173)
cd client && npm run dev
```

Open `http://localhost:5173` to play.

- **Play with a friend.** Choose a display name, create a table, and share the invite link (`?join=CODE`) or 4-character room code. The host can resume a saved match on the same browser and share a new invite. For local testing, open a second tab or browser profile as the guest.
- **Play solo.** Choose Casual or Smart and select **Play vs. Bot**. Solo play needs no signaling server. The browser keeps one solo save, separate from multiplayer. **Resume solo** restores the cards, difficulty, and table rules. **New solo game** replaces the save. If the browser can’t save or another tab changes that save, you can keep playing and the game tells you that your progress isn’t being saved.
- **Table rules.** Choose a target of 500, 1,000, or 1,500 points (default: 1,000). Enable optional Capot to award 252 points for winning all 16 tricks, plus 20 if the winner declared Belote and Rebelote.

## How It Works

Play with people you trust. Both browsers can reconstruct the entire deal, including hidden cards, from the shared seed. The signaling server does not referee play or enforce competitive fairness.

1. **Lobby** -- The host creates a room via the signaling server. The guest joins with its invite link or code. Both browsers must use a compatible game version before the deal starts.
2. **WebRTC handshake** -- The signaling server supplies STUN/TURN configuration through `GET /ice-servers` and relays ICE candidates and SDP offers and answers through Socket.io.
3. **Opening deal** -- Once the data channel opens, the host reserves both seats and sends the seed and table options directly to the guest. Both browsers compute the same deal. For a resumed match, the host sends a saved snapshot.
4. **Gameplay and recovery** -- The browsers exchange bids, card plays, reactions, and ready checks directly. If the connection drops, the client attempts to reconnect for 18 seconds. The server holds reserved seats for up to two minutes after a signaling disconnect. A guest who missed the opening deal can request a fresh snapshot from the host.
5. **Scoring** -- The first player to reach the table's target score wins. Rounds are scored with trick points, the last-trick bonus, Belote, Dedans (failed contract), and optional Capot.

An unused lobby expires after one hour. The waiting players are notified and can create a fresh invite. Connected matches can continue past the hour and retain the same reconnect window.

The browser keeps one host save and one solo save. Starting another multiplayer match as host replaces the previous host save when the deal starts. Saves use local storage and Web Locks to check the match and revision before updating or deleting a save. If another tab takes over or browser storage or locking is unavailable, you can continue playing with a warning that progress is unsaved. Use HTTPS or localhost for Web Locks.

Optional Sentry game reports use a random identifier local to each player's session. The game context and breadcrumbs exclude the deal seed and are cleared on exit. The `?seed=` testing override is available only in a development build without a Sentry DSN.

## Game Rules

Belote Maniee is a two-player French trick-taking card game using a 32-card deck (7 through Ace in each suit).

- **Dealing**: 5 cards each, plus a face-up trump proposal card. After the bid is taken, each player is dealt up to 8 cards and a 4-slot tableau (face-down card with a face-up card on top).
- **Bidding Round 1**: Players can "Take" (accept the face-up card's suit as trump) or "Pass". If the face-up card is a Jack, the non-dealer is forced to take.
- **Bidding Round 2**: If both pass, players can choose a different suit as trump or pass again. If all pass again, the non-dealer is dealt the turned-up card plus 2 cards from the deck (seeing their full 8-card hand) and is forced to pick any suit as trump.
- **Playing**: 16 tricks. Follow the led suit if possible. If you cannot follow a non-trump suit, play trump if possible. When trump is led, play a higher trump if you can.
- **Trump card values**: J=20, 9=14, A=11, 10=10, K=4, Q=3
- **Non-trump values**: A=11, 10=10, K=4, Q=3, J=2
- **Belote**: Playing both King and Queen of trump (belote/rebelote) scores 20 bonus points, provided both are visible (in hand or face-up on the tableau) when the first is played and you win at least one trick
- **Dedans**: If the taker's total points (including bonuses) are less than or equal to the opponent's, the opponent receives all 162 points (including the 10-point last-trick bonus); only Belote/Rebelote (20 points) stays with the player who declared it
- **Capot (optional)**: When enabled in table options, winning all 16 tricks awards 252 points (152 card points + 100 capot bonus replacing the 10-point last-trick bonus), plus 20 points if the capot winner declared Belote/Rebelote

## Environment Variables

### Server (`server/`)

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3001` | Signaling server listen port |
| `CLIENT_URL` | `http://localhost:5173` | Allowed CORS origin(s); supports comma-separated origins (e.g. `https://a.com,https://b.com`) |
| `TURN_URLS` | -- | Comma-separated TURN URLs for coturn REST authentication, e.g. `turn:relay.example.com:3478,turns:relay.example.com:443` |
| `TURN_SHARED_SECRET` | -- | Shared secret for the configured relay. Keep it on the server and in coturn. |
| `TURN_TTL_SECONDS` | `3600` | Lifetime of each coturn credential, 60 to 86400 seconds |
| `METERED_DOMAIN` | -- | Alternative Metered domain for an existing credential, e.g. `myapp.metered.live` |
| `METERED_APP_NAME` | -- | Alternative to `METERED_DOMAIN` (bare app name expanded to `<name>.metered.live`) |
| `METERED_API_KEY` | -- | Credential-scoped Metered API key paired with the domain or app name |
| `METERED_CREDENTIAL_EXPIRES_AT` | -- | Optional provider expiry in ISO 8601 UTC format. Omit to disable caching of Metered responses. |
| `TURN_USERNAME` | -- | Legacy static Metered fallback. Leave unset to avoid long-lived credentials. |
| `TURN_CREDENTIAL` | -- | Static Metered TURN credential paired with `TURN_USERNAME` |

### Client (`client/`)

| Variable | Default | Description |
|----------|---------|-------------|
| `VITE_SERVER_URL` | `http://localhost:3001` | Signaling server URL (used for Socket.io and `GET /ice-servers`); accepts scheme-less hostnames (defaults to `https://` for non-loopback hosts and rejects cleartext `http://` outside localhost) |
| `VITE_SENTRY_DSN` | -- | Optional Sentry DSN for lazy-loaded runtime error and performance monitoring |
| `SENTRY_AUTH_TOKEN` | -- | Optional build-time Sentry auth token for emitting and uploading hidden source maps |
| `SENTRY_ORG` | -- | Optional Sentry organization slug paired with `SENTRY_AUTH_TOKEN` |
| `SENTRY_PROJECT` | -- | Optional Sentry project slug paired with `SENTRY_AUTH_TOKEN` |

> Configure [TURN on the signaling server](server/README.md#ice--turn-servers) and deploy it before updating clients. Remove any old browser-side TURN variables and rotate credentials previously embedded in builds. Older clients receive STUN only until refreshed.

Both players should refresh after rollout. Match protocol version 2 requires mutual readiness to advance a round and drops the old `new-round` message. The save format remains version 1.

## Testing

Use Node.js 24 to match CI.

```bash
# Client unit tests (game engine, bot, networking, store, components, hooks, audio)
(cd client && npm test)

# Client unit tests with V8 coverage
(cd client && npm run test:coverage)

# Server unit tests
(cd server && npm test)

# Install the Playwright browsers once
(cd client && npx playwright install --only-shell chromium)
(cd client && npx playwright install webkit)

# Chromium gameplay and reconnect tests, plus a Chromium ↔ WebKit match
(cd client && npx playwright test)

# Include the relay-only match (requires coturn's turnserver on PATH)
(cd client && PLAYWRIGHT_TURN=1 npx playwright test)
```

Playwright starts its own client and signaling server on ports 4173 and 3101. Set `PLAYWRIGHT_REUSE_SERVERS=1` locally to reuse servers already configured on those ports. With `PLAYWRIGHT_TURN=1`, the cross-browser match can fall back to the local relay. A separate Chromium match requires both peers to use it. CI retains an HTML report and Playwright traces for failures.

When a change affects peer messages or deterministic game rules, bump `MATCH_VERSION` in `client/src/networking/signaling.ts`. Deploy the version-aware signaling server before deploying the client that requires it.

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite 8, Tailwind CSS 4, Zustand, Framer Motion, Sentry (optional)
- **Networking**: Native WebRTC (`RTCPeerConnection` / `RTCDataChannel`), Socket.io
- **Server**: Express, Socket.io
- **Testing**: Vitest + React Testing Library + jsdom (unit), Node test runner via `tsx` (server), Playwright (E2E)
