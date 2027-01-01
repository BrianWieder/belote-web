import { defineConfig } from '@playwright/test';

const clientUrl = 'http://localhost:4173';
const serverUrl = 'http://localhost:3101';
const reuseExistingServer = !process.env.CI && process.env.PLAYWRIGHT_REUSE_SERVERS === '1';
const testTurn = process.env.PLAYWRIGHT_TURN === '1';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  workers: process.env.CI ? 3 : undefined,
  timeout: 60_000,
  retries: 0,
  reporter: process.env.CI ? [['line'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: clientUrl,
    contextOptions: { reducedMotion: 'reduce' },
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: 'multiplayer.spec.ts',
      use: { browserName: 'chromium' },
    },
    {
      name: 'webkit',
      testMatch: 'multiplayer.spec.ts',
      grep: /@webkit/,
      use: { browserName: 'webkit' },
    },
    ...(testTurn ? [{
      name: 'turn',
      testMatch: 'multiplayer.spec.ts',
      grep: /@turn/,
      use: { browserName: 'chromium' as const },
    }] : []),
  ],
  webServer: [
    {
      command: 'npm run dev -- --port 4173 --strictPort',
      url: clientUrl,
      env: { VITE_SERVER_URL: serverUrl },
      reuseExistingServer,
    },
    {
      command: 'npm start',
      url: `${serverUrl}/health`,
      env: {
        PORT: '3101', CLIENT_URL: clientUrl,
        TURN_URLS: testTurn ? 'turn:127.0.0.1:3479' : '',
        TURN_SHARED_SECRET: testTurn ? 'belote-test-secret' : '',
        TURN_TTL_SECONDS: '3600',
        METERED_API_KEY: '', TURN_USERNAME: '', TURN_CREDENTIAL: '',
      },
      cwd: '../server',
      reuseExistingServer,
    },
    ...(testTurn ? [{
      // Loopback-only relay with disposable credentials for the browser test.
      command: [
        'turnserver -n --listening-port=3479 --listening-ip=127.0.0.1 --relay-ip=127.0.0.1',
        '--min-port=49160 --max-port=49200 --relay-threads=1 --no-cli --no-tls --userdb=:memory:',
        '--no-multicast-peers --allow-loopback-peers --use-auth-secret --pidfile=',
        '--realm=belote.test --static-auth-secret=belote-test-secret --log-file=stdout',
      ].join(' '),
      port: 3479,
      reuseExistingServer: false,
    }] : []),
  ],
});
