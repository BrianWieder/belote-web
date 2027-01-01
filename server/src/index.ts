import express from 'express';
import { createServer, type Server as HttpServer } from 'http';
import { pathToFileURL } from 'url';
import path from 'path';
import { Server } from 'socket.io';
import cors from 'cors';
import { setupSignaling } from './signaling.js';
import { getRoom, isRoomExpired, stopRoomCleanup, tokensMatch } from './rooms.js';
import {
  DEFAULT_STUN_SERVERS,
  getIceServers,
  type IceServerResult,
} from './iceServers.js';

export const DEFAULT_CLIENT_URL = 'http://localhost:5173';

export function parseAllowedOrigins(
  clientUrl: string | undefined = process.env.CLIENT_URL,
): string | string[] {
  const raw = clientUrl?.trim();
  if (!raw) {
    return DEFAULT_CLIENT_URL;
  }

  const origins = raw
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (origins.length === 0) {
    return DEFAULT_CLIENT_URL;
  }

  return origins.length === 1 ? origins[0] : origins;
}

export interface CreateSignalingServerOptions {
  clientUrl?: string;
  getIceServersFn?: () => Promise<IceServerResult>;
}

export function createSignalingServer(
  options: CreateSignalingServerOptions = {},
): {
  app: express.Express;
  httpServer: HttpServer;
  io: Server;
} {
  const allowedOrigins = parseAllowedOrigins(options.clientUrl);
  const fetchIceServers = options.getIceServersFn ?? (() => getIceServers());

  const app = express();
  app.use(cors({ origin: allowedOrigins }));

  const httpServer = createServer(app);
  const io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins,
      methods: ['GET', 'POST'],
    },
  });

  setupSignaling(io);

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Restrict relay issuance to paired, connected seats. The guest may still
  // be confirming its join when the host begins negotiating.
  let resetAt = 0;
  const perAddress = new Map<string, number>();
  const perSeat = new Map<string, number>();
  app.get('/ice-servers', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const fallback = { iceServers: DEFAULT_STUN_SERVERS, maxAgeMs: 0 };
    const code = req.get('X-Room-Code') ?? '';
    const token = req.get('Authorization')?.match(/^Bearer ([a-f0-9]{32})$/i)?.[1];
    const room = getRoom(code);
    const authorizedSeat = () => {
      if (!room?.hostSocketId || !room.guestSocketId || !token ||
          isRoomExpired(room, Date.now()) || getRoom(code) !== room) return null;
      if (tokensMatch(room.hostToken, token)) return `${room.code}:host`;
      if (tokensMatch(room.guestToken, token)) return `${room.code}:guest`;
      return null;
    };
    const seat = authorizedSeat();
    if (!seat) {
      res.json(fallback);
      return;
    }

    const now = Date.now();
    if (now >= resetAt) {
      perAddress.clear();
      perSeat.clear();
      resetAt = now + 60_000;
    }
    const address = req.socket.remoteAddress ?? 'unknown';
    const addressCount = perAddress.get(address) ?? 0;
    const seatCount = perSeat.get(seat) ?? 0;
    if (addressCount >= 120 || seatCount >= 12) {
      res.setHeader('Retry-After', Math.ceil((resetAt - now) / 1000));
      res.status(429).json(fallback);
      return;
    }
    perAddress.set(address, addressCount + 1);
    perSeat.set(seat, seatCount + 1);

    try {
      const result = await fetchIceServers();
      res.json(authorizedSeat() === seat ? result : fallback);
    } catch {
      console.error('Error resolving ICE servers');
      res.json(fallback);
    }
  });

  return { app, httpServer, io };
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isMainModule()) {
  const { httpServer, io } = createSignalingServer();
  const PORT = parseInt(process.env.PORT || '3001', 10);

  httpServer.listen(PORT, () => {
    console.log(`Signaling server running on port ${PORT}`);
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down gracefully...`);
    stopRoomCleanup();

    const forceTimer = setTimeout(() => {
      console.error('Forced shutdown after timeout');
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    io.close(() => {
      if (httpServer.listening) {
        httpServer.close(() => {
          clearTimeout(forceTimer);
          process.exit(0);
        });
      } else {
        clearTimeout(forceTimer);
        process.exit(0);
      }
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
