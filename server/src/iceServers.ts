import { createHmac, randomBytes } from 'node:crypto';

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export const DEFAULT_STUN_SERVERS: readonly IceServerConfig[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
  { urls: 'stun:stun.relay.metered.ca:80' },
];

export const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_FETCH_TIMEOUT_MS = 5_000;

interface CachedIceServers {
  key: string;
  servers: IceServerConfig[];
  expiresAt: number;
}

let cache: CachedIceServers | null = null;
let inFlight: { key: string; request: Promise<IceServerConfig[]> } | null = null;

export function clearIceServersCache(): void {
  cache = null;
  inFlight = null;
}

function cloneIceServers(servers: readonly IceServerConfig[]): IceServerConfig[] {
  return servers.map((server) => ({
    ...server,
    urls: Array.isArray(server.urls) ? [...server.urls] : server.urls,
  }));
}

export function buildStaticTurnServers(
  username: string,
  credential: string,
): IceServerConfig[] {
  return [
    {
      urls: 'turn:global.relay.metered.ca:80',
      username,
      credential,
    },
    {
      urls: 'turn:global.relay.metered.ca:80?transport=tcp',
      username,
      credential,
    },
    {
      urls: 'turn:global.relay.metered.ca:443',
      username,
      credential,
    },
    {
      urls: 'turns:global.relay.metered.ca:443?transport=tcp',
      username,
      credential,
    },
  ];
}

export function resolveMeteredDomain(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const rawDomain = env.METERED_DOMAIN?.trim();
  const rawAppName = env.METERED_APP_NAME?.trim();

  let candidate: string | null = null;
  let fromAppName = false;

  if (rawDomain) {
    candidate = rawDomain;
  } else if (rawAppName) {
    candidate = rawAppName;
    fromAppName = true;
  }

  if (!candidate) return null;

  candidate = candidate.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (fromAppName && !candidate.includes('.')) {
    candidate = `${candidate}.metered.live`;
  }

  if (!/^[a-z0-9.-]+$/i.test(candidate) || !candidate.includes('.')) {
    return null;
  }

  return candidate;
}

function isValidIceServer(entry: unknown): entry is IceServerConfig {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return false;
  }
  const candidate = entry as Record<string, unknown>;
  const validUrls =
    (typeof candidate.urls === 'string' && candidate.urls.length > 0) ||
    (Array.isArray(candidate.urls) &&
      candidate.urls.length > 0 &&
      candidate.urls.every((u) => typeof u === 'string' && u.length > 0));
  if (!validUrls) return false;
  if (candidate.username !== undefined && typeof candidate.username !== 'string') {
    return false;
  }
  if (
    candidate.credential !== undefined &&
    typeof candidate.credential !== 'string'
  ) {
    return false;
  }
  return true;
}

function normalizeIceServer(entry: IceServerConfig): IceServerConfig {
  const normalized: IceServerConfig = {
    urls: Array.isArray(entry.urls) ? [...entry.urls] : entry.urls,
  };
  if (entry.username !== undefined) normalized.username = entry.username;
  if (entry.credential !== undefined) normalized.credential = entry.credential;
  return normalized;
}

function mergeWithDefaultStun(fetched: IceServerConfig[]): IceServerConfig[] {
  const result = cloneIceServers(DEFAULT_STUN_SERVERS);
  const seenStun = new Set<string>(
    DEFAULT_STUN_SERVERS.map((s) =>
      typeof s.urls === 'string' ? s.urls : s.urls.join(','),
    ),
  );

  for (const entry of fetched) {
    const key =
      typeof entry.urls === 'string' ? entry.urls : entry.urls.join(',');
    if (!entry.username && !entry.credential && seenStun.has(key)) {
      continue;
    }
    result.push(normalizeIceServer(entry));
  }

  return result;
}

export interface GetIceServersOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  cacheTtlMs?: number;
}

export interface IceServerResult {
  iceServers: IceServerConfig[];
  /** Remaining cache budget at issue time. Zero means no reuse. */
  maxAgeMs: number;
}

const EXPIRY_MARGIN_MS = 30_000;

async function fetchMetered(
  domain: string, apiKey: string, fetchImpl: typeof fetch, timeoutMs: number,
): Promise<IceServerConfig[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const url = `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(apiKey)}`;
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'error' });
    if (!response.ok) throw new Error('Metered request failed');
    const payload: unknown = await response.json();
    const validEntries = Array.isArray(payload) ? payload.filter(isValidIceServer) : [];
    if (!validEntries.some((s) => s.username && s.credential &&
      [s.urls].flat().some((url) => /^turns?:/i.test(url)))) {
      throw new Error('Metered returned no TURN credentials');
    }
    return mergeWithDefaultStun(validEntries);
  } finally {
    clearTimeout(timer);
  }
}

export async function getIceServers(
  options: GetIceServersOptions = {},
): Promise<IceServerResult> {
  const {
    env = process.env,
    fetchImpl = fetch,
    now = Date.now,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  } = options;
  const stun = cloneIceServers(DEFAULT_STUN_SERVERS);
  const secret = env.TURN_SHARED_SECRET?.trim();
  const urls = env.TURN_URLS?.split(',').map((url) => url.trim()).filter(Boolean);
  if (secret || urls?.length) {
    // coturn TURN REST API. A random identifier keeps the seat token off the relay.
    const ttl = Number(env.TURN_TTL_SECONDS?.trim() || 3600);
    if (!secret || !urls?.length || !urls.every((url) => /^turns?:[^\s]+$/i.test(url)) ||
        !Number.isInteger(ttl) || ttl < 60 || ttl > 86400) {
      console.warn('Invalid TURN URL, shared secret or TTL configuration. Using STUN only.');
      return { iceServers: stun, maxAgeMs: 0 };
    }
    const expiresAt = Math.floor(now() / 1000) + ttl;
    const username = `${expiresAt}:${randomBytes(12).toString('hex')}`;
    const credential = createHmac('sha1', secret).update(username).digest('base64');
    return {
      iceServers: [...stun, { urls, username, credential }],
      maxAgeMs: Math.max(0, Math.min(cacheTtlMs, expiresAt * 1000 - now() - EXPIRY_MARGIN_MS)),
    };
  }

  // Metered GET returns a pre-provisioned credential, with no guaranteed expiry
  // metadata. Reuse it only when the operator supplied its actual expiry.
  const meteredDomain = resolveMeteredDomain(env);
  const meteredApiKey = env.METERED_API_KEY?.trim();
  const expiry = env.METERED_CREDENTIAL_EXPIRES_AT?.trim();
  const validUntil = expiry ? Date.parse(expiry) - EXPIRY_MARGIN_MS : null;
  if (meteredDomain && meteredApiKey && (validUntil === null || validUntil > now())) {
    const key = `${meteredDomain}:${meteredApiKey}:${validUntil}`;
    const currentTime = now();
    if (cache && cache.key === key && currentTime < cache.expiresAt) {
      return { iceServers: cloneIceServers(cache.servers), maxAgeMs: cache.expiresAt - currentTime };
    }
    if (inFlight?.key !== key) {
      inFlight = { key, request: fetchMetered(meteredDomain, meteredApiKey, fetchImpl, timeoutMs) };
    }
    const pending = inFlight;
    try {
      const servers = await pending.request;
      const resolvedAt = now();
      if (validUntil === null || validUntil > resolvedAt) {
        const maxAgeMs = validUntil === null ? 0 : Math.min(cacheTtlMs, validUntil - resolvedAt);
        if (inFlight === pending && maxAgeMs > 0) {
          cache = { key, servers, expiresAt: resolvedAt + maxAgeMs };
        }
        return { iceServers: cloneIceServers(servers), maxAgeMs };
      }
    } catch {
      // Fetch errors can contain the secret-bearing request URL.
      if (inFlight === pending) console.warn('Failed to fetch Metered TURN credentials');
    } finally {
      if (inFlight === pending) inFlight = null;
    }
  }

  const username = env.TURN_USERNAME?.trim();
  const credential = env.TURN_CREDENTIAL?.trim();
  if (username && credential) stun.push(...buildStaticTurnServers(username, credential));
  return { iceServers: stun, maxAgeMs: 0 };
}
