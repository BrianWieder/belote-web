import { createHmac } from 'node:crypto';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearIceServersCache,
  DEFAULT_STUN_SERVERS,
  getIceServers,
  resolveMeteredDomain,
} from '../iceServers.js';

describe('iceServers', () => {
  beforeEach(() => {
    clearIceServersCache();
  });

  describe('resolveMeteredDomain', () => {
    it('resolves METERED_DOMAIN and strips scheme/slashes', () => {
      assert.equal(
        resolveMeteredDomain({ METERED_DOMAIN: 'https://belote.metered.live/' }),
        'belote.metered.live',
      );
      assert.equal(
        resolveMeteredDomain({ METERED_DOMAIN: 'custom.example.com' }),
        'custom.example.com',
      );
    });

    it('expands bare METERED_APP_NAME to .metered.live', () => {
      assert.equal(
        resolveMeteredDomain({ METERED_APP_NAME: 'belote' }),
        'belote.metered.live',
      );
      assert.equal(
        resolveMeteredDomain({ METERED_APP_NAME: 'belote.metered.live' }),
        'belote.metered.live',
      );
    });

    it('returns null for missing or invalid domain values', () => {
      assert.equal(resolveMeteredDomain({}), null);
      assert.equal(resolveMeteredDomain({ METERED_DOMAIN: 'bad host/path' }), null);
    });
  });

  describe('getIceServers', () => {
    it('returns default STUN servers when no TURN env vars are configured', async () => {
      const { iceServers: servers } = await getIceServers({ env: {} });
      assert.deepEqual(servers, [...DEFAULT_STUN_SERVERS]);
    });

    it('issues unique coturn REST credentials and limits reuse to their lifetime', async () => {
      const env = {
        TURN_URLS: 'turn:127.0.0.1:3479, turns:relay.example:443',
        TURN_SHARED_SECRET: 'test-secret',
        TURN_TTL_SECONDS: '120',
      };
      const options = { env, now: () => 10_000 };
      const result = await getIceServers(options);
      assert.equal(result.maxAgeMs, 90_000);
      const turn = result.iceServers.at(-1)!;
      assert.deepEqual(turn.urls, ['turn:127.0.0.1:3479', 'turns:relay.example:443']);
      assert.match(turn.username!, /^130:[a-f0-9]{24}$/);
      assert.equal(turn.credential,
        createHmac('sha1', env.TURN_SHARED_SECRET).update(turn.username!).digest('base64'));
      assert.notEqual((await getIceServers(options)).iceServers.at(-1)!.username, turn.username);
      assert.deepEqual((await getIceServers({ env: { ...env, TURN_TTL_SECONDS: '-5' } })).iceServers,
        DEFAULT_STUN_SERVERS);
    });

    it('coalesces simultaneous requests and respects configured Metered expiry', async () => {
      let calls = 0;
      let now = 5_000;
      const options = {
        env: {
          METERED_APP_NAME: 'app',
          METERED_API_KEY: 'test',
          METERED_CREDENTIAL_EXPIRES_AT: new Date(60_000).toISOString(),
        },
        now: () => now,
        fetchImpl: async () => {
          calls++;
          return Response.json([{ urls: 'turn:relay:3478', username: 'u', credential: 'p' }]);
        },
      };
      const [a, b] = await Promise.all([getIceServers(options), getIceServers(options)]);
      assert.equal(calls, 1);
      assert.notEqual(a.iceServers, b.iceServers);
      assert.equal(a.maxAgeMs, 25_000);
      now = 25_000;
      assert.equal((await getIceServers(options)).maxAgeMs, 5_000);
      now = 30_000;
      assert.deepEqual((await getIceServers(options)).iceServers, DEFAULT_STUN_SERVERS);
      assert.equal(calls, 1);
      options.env.METERED_CREDENTIAL_EXPIRES_AT = '';
      assert.equal((await getIceServers(options)).maxAgeMs, 0);
      await getIceServers(options);
      assert.equal(calls, 3);
    });

    it('returns STUN + static TURN servers when TURN_USERNAME and TURN_CREDENTIAL are set', async () => {
      const { iceServers: servers } = await getIceServers({
        env: {
          TURN_USERNAME: 'user-1',
          TURN_CREDENTIAL: 'pass-1',
        },
      });

      assert.equal(servers.length, DEFAULT_STUN_SERVERS.length + 4);
      assert.deepEqual(servers.slice(0, DEFAULT_STUN_SERVERS.length), [
        ...DEFAULT_STUN_SERVERS,
      ]);
      assert.equal(servers[3].urls, 'turn:global.relay.metered.ca:80');
      assert.equal(servers[3].username, 'user-1');
      assert.equal(servers[3].credential, 'pass-1');
      assert.equal(servers[6].urls, 'turns:global.relay.metered.ca:443?transport=tcp');
    });

    it('fetches provider credentials from Metered API, merges STUN without duplicates, and caches within TTL', async () => {
      let fetchCalls = 0;
      let requestedUrl = '';
      let currentTime = 10_000;

      const mockFetch: typeof fetch = async (input) => {
        fetchCalls++;
        requestedUrl = String(input);
        return new Response(
          JSON.stringify([
            { urls: 'stun:stun.relay.metered.ca:80' },
            {
              urls: 'turn:global.relay.metered.ca:443',
              username: 'ephemeral-user',
              credential: 'ephemeral-pass',
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const env = {
        METERED_APP_NAME: 'belote-app',
        METERED_CREDENTIAL_EXPIRES_AT: new Date(200_000).toISOString(),
        METERED_API_KEY: 'secret-key',
      };

      const { iceServers: first } = await getIceServers({
        env,
        fetchImpl: mockFetch,
        now: () => currentTime,
        cacheTtlMs: 60_000,
      });

      assert.equal(fetchCalls, 1);
      assert.equal(
        requestedUrl,
        'https://belote-app.metered.live/api/v1/turn/credentials?apiKey=secret-key',
      );
      // 3 default STUN (deduped stun.relay.metered.ca:80) + 1 TURN
      assert.equal(first.length, 4);
      assert.equal(first[3].username, 'ephemeral-user');

      // Mutating returned array should not poison cache
      first[0].urls = 'mutated';

      // Cached hit within TTL
      currentTime += 30_000;
      const { iceServers: second } = await getIceServers({
        env,
        fetchImpl: mockFetch,
        now: () => currentTime,
        cacheTtlMs: 60_000,
      });
      assert.equal(fetchCalls, 1);
      assert.equal(second[0].urls, DEFAULT_STUN_SERVERS[0].urls);

      // Expired cache triggers fresh fetch
      currentTime += 31_000;
      await getIceServers({
        env,
        fetchImpl: mockFetch,
        now: () => currentTime,
        cacheTtlMs: 60_000,
      });
      assert.equal(fetchCalls, 2);
    });

    it('falls back to static TURN credentials if Metered API fails', async () => {
      const failingFetch: typeof fetch = async () =>
        new Response('Server Error', { status: 500 });

      const { iceServers: servers } = await getIceServers({
        env: {
          METERED_DOMAIN: 'belote.metered.live',
          METERED_API_KEY: 'secret-key',
          TURN_USERNAME: 'fallback-user',
          TURN_CREDENTIAL: 'fallback-pass',
        },
        fetchImpl: failingFetch,
      });

      assert.equal(servers.length, DEFAULT_STUN_SERVERS.length + 4);
      assert.equal(servers[3].username, 'fallback-user');
    });

    it('falls back to STUN-only on Metered API timeout when no static TURN credentials exist', async () => {
      const slowFetch: typeof fetch = (_input, init) =>
        new Promise((_resolve, reject) => {
          const keepAlive = setInterval(() => {}, 1000);
          init?.signal?.addEventListener('abort', () => {
            clearInterval(keepAlive);
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });

      const { iceServers: servers } = await getIceServers({
        env: {
          METERED_DOMAIN: 'belote.metered.live',
          METERED_API_KEY: 'secret-key',
        },
        fetchImpl: slowFetch,
        timeoutMs: 25,
      });

      assert.deepEqual(servers, [...DEFAULT_STUN_SERVERS]);
    });
  });
});
