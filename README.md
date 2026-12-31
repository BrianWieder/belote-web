# Belote Maniee

A two-player Belote card game. Play with a friend over WebRTC or practice solo against a Casual or Smart bot.

## Project Structure

```
belote/
├── client/          # React frontend (Vite + TypeScript + Tailwind)
│   ├── src/
│   │   ├── game/        # Game engine (deterministic, runs on both clients)
│   │   ├── networking/  # WebRTC peer connection + Socket.io signaling
│   │   ├── components/  # React UI components
│   │   ├── hooks/       # React hooks (useGame, usePeer)
│   │   └── store/       # Zustand state management
│   └── e2e/             # Playwright E2E tests
├── server/          # Signaling server (Express + Socket.io)
│   └── src/
│       ├── index.ts      # HTTP server entry point (/health, /ice-servers)
│       ├── signaling.ts  # Socket.io event handlers
│       ├── rooms.ts      # Room management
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

Open `http://localhost:5173`:

- **Play with a friend:** Create a table and share the invite link or 4-character room code. The host can resume a saved match on the same browser and share a new invite. For local testing, open a second tab or browser profile as the guest.
- **Play solo:** Choose Casual or Smart and select **Play vs. Bot**. Solo play needs no signaling server. The browser keeps one solo save, separate from multiplayer. If the browser can’t save or another tab changes that save, you can keep playing and the game tells you that your progress isn’t being saved.
- **Table rules:** Choose a target of 500, 1,000, or 1,500 points (default: 1,000). Enable optional Capot to award 252 points for winning all 16 tricks, plus 20 if the winner declared Belote and Rebelote.

## How It Works

1. **Lobby** -- The host creates a room via the signaling server. The guest joins with its invite link or code. Both browsers must use a compatible game version before the deal starts.
2. **WebRTC Handshake** -- The signaling server relays ICE candidates and SDP offers/answers between peers via Socket.io.
3. **Game Sync** -- The host generates a random seed and sends it to the guest. Both clients run the same deterministic game engine with the same seed, so cards are dealt identically.
4. **Gameplay** -- Actions (bids, card plays) are applied locally and sent to the other player over the WebRTC data channel. No game state passes through the server after the initial handshake.
5. **Scoring** -- The first player to reach the table's target score wins. Rounds are scored with trick points, the last-trick bonus, Belote, Dedans (failed contract), and optional Capot.

## Game Rules

Belote Maniee is a two-player French trick-taking card game using a 32-card deck (7 through Ace in each suit).

- **Dealing**: 5 cards each, plus a face-up trump proposal card. After the bid is taken, each player is dealt up to 8 cards and a 4-slot tableau (face-down card with a face-up card on top).
- **Bidding Round 1**: Players can "Take" (accept the face-up card's suit as trump) or "Pass". If the face-up card is a Jack, the non-dealer is forced to take.
- **Bidding Round 2**: If both pass, players can choose a different suit as trump or pass again. If all pass again, the non-dealer is forced to take and picks any suit.
- **Playing**: 16 tricks. Follow the led suit if possible. If you cannot follow a non-trump suit, play trump if possible. When trump is led, play a higher trump if you can.
- **Trump card values**: J=20, 9=14, A=11, 10=10, K=4, Q=3
- **Non-trump values**: A=11, 10=10, K=4, Q=3, J=2
- **Belote**: Playing both King and Queen of trump (belote/rebelote) scores 20 bonus points, provided both are visible (in hand or face-up on the tableau) when the first is played and you win at least one trick
- **Dedans**: If the taker's total points (including bonuses) are less than or equal to the opponent's, the opponent receives all 162 points (including the 10-point last-trick bonus); only Belote/Rebelote (20 points) stays with the player who declared it

## Environment Variables

### Server (`server/`)

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3001` | Signaling server listen port |
| `CLIENT_URL` | `http://localhost:5173` | Allowed CORS origin(s); supports comma-separated origins (e.g. `https://a.com,https://b.com`) |
| `METERED_DOMAIN` | -- | Metered TURN domain (e.g. `myapp.metered.live`) for retrieving TURN credentials via `GET /ice-servers` |
| `METERED_APP_NAME` | -- | Alternative to `METERED_DOMAIN` (bare app name expanded to `<name>.metered.live`) |
| `METERED_API_KEY` | -- | Credential-scoped Metered API key paired with `METERED_DOMAIN` or `METERED_APP_NAME` (credential expiry/rotation is configured separately in Metered) |
| `TURN_USERNAME` | -- | Static Metered TURN username (fallback when Metered API vars are not configured) |
| `TURN_CREDENTIAL` | -- | Static Metered TURN credential paired with `TURN_USERNAME` |

### Client (`client/`)

| Variable | Default | Description |
|----------|---------|-------------|
| `VITE_SERVER_URL` | `http://localhost:3001` | Signaling server URL (used for Socket.io and `GET /ice-servers`) |

> Legacy `VITE_TURN_USERNAME` and `VITE_TURN_CREDENTIAL` client env vars remain supported as a backwards-compatible fallback if the server only returns STUN servers, but TURN credentials should be configured on the server instead.

## Testing

```bash
# Client unit tests (game engine & networking)
(cd client && npx vitest run)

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

Playwright starts its own client and signaling server on ports 4173 and 3101. Set `PLAYWRIGHT_REUSE_SERVERS=1` locally to reuse servers already configured on those ports. CI retains an HTML report and Playwright traces for failures.

When a change affects peer messages or deterministic game rules, bump `MATCH_VERSION` in `client/src/networking/signaling.ts`. Deploy the version-aware signaling server before deploying the client that requires it.

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite 8, Tailwind CSS 4, Zustand, Framer Motion
- **Networking**: Native WebRTC (`RTCPeerConnection` / `RTCDataChannel`), Socket.io
- **Server**: Express, Socket.io
- **Testing**: Vitest (unit), Playwright (E2E)
