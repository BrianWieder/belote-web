import { chromium, expect, test, type Page } from '@playwright/test';

declare global {
  interface Window {
    __testTurnConnection?: RTCPeerConnection;
  }
}

async function playFirstTrick(host: Page, guest: Page) {
  await test.step('Seat both players at the table', async () => {
    await host.goto('/?seed=reconnect-e2e-1', { waitUntil: 'domcontentloaded' });
    await host.getByTestId('create-room').click({ timeout: 10_000 });
    const code = (await host.getByTestId('room-code').innerText({ timeout: 10_000 })).trim();
    await guest.goto(`/?join=${code}`, { waitUntil: 'domcontentloaded' });
    await Promise.all([
      expect(host.getByTestId('game-board')).toBeVisible({ timeout: 20_000 }),
      expect(guest.getByTestId('game-board')).toBeVisible({ timeout: 20_000 }),
    ]);
  });

  await test.step('Bid and play a trick on both peers', async () => {
    await guest.getByTestId('bid-take').click({ timeout: 10_000 });
    await guest.locator('button[data-playable]:not(:disabled)').first().click({ timeout: 10_000 });
    await host.locator('button[data-playable]:not(:disabled)').first().click({ timeout: 10_000 });

    await Promise.all([
      expect(host.getByText(/Last trick won by/)).toBeVisible(),
      expect(guest.getByText(/Last trick won by/)).toBeVisible(),
    ]);
  });
}

test('a WebKit guest plays a trick with a Chromium host', { tag: '@webkit' }, async ({ page, baseURL }) => {
  const hostBrowser = await chromium.launch();
  try {
    const host = await hostBrowser.newPage({ baseURL, reducedMotion: 'reduce' });
    // In CI, give both browsers a local fallback if they can't resolve each
    // other's host candidates. Keep normal ICE selection for this match.
    if (process.env.PLAYWRIGHT_TURN === '1') {
      await Promise.all([configureLocalTurn(host), configureLocalTurn(page)]);
    }
    await playFirstTrick(host, page);
  } finally {
    await hostBrowser.close();
  }
});

async function configureLocalTurn(page: Page) {
  await page.route('**/ice-servers', (route) =>
    route.fulfill({
      headers: { 'Access-Control-Allow-Origin': '*' },
      json: {
        iceServers: [{
          urls: 'turn:127.0.0.1:3479',
          username: 'belote-test',
          credential: 'belote-test',
        }],
      },
    }),
  );
}

async function forceTurn(page: Page) {
  await configureLocalTurn(page);
  await page.addInitScript(() => {
    const NativePeerConnection = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativePeerConnection {
      constructor(config?: RTCConfiguration) {
        super({ ...config, iceTransportPolicy: 'relay' });
        window.__testTurnConnection = this;
      }
    };
  });
}

async function expectRelay(page: Page) {
  await expect.poll(() => page.evaluate(async () => {
    const stats = await window.__testTurnConnection?.getStats();
    if (!stats) return null;
    for (const transport of stats.values()) {
      if (transport.type === 'transport' && transport.selectedCandidatePairId) {
        const pair = stats.get(transport.selectedCandidatePairId);
        return stats.get(pair?.localCandidateId)?.candidateType;
      }
    }
    return null;
  })).toBe('relay');
}

test('both peers play a trick over a TURN relay', { tag: '@turn' }, async ({ page: guest, browser, baseURL }) => {
  const hostContext = await browser.newContext({ baseURL, reducedMotion: 'reduce' });
  try {
    const host = await hostContext.newPage();
    await Promise.all([forceTurn(host), forceTurn(guest)]);
    await playFirstTrick(host, guest);
    await Promise.all([expectRelay(host), expectRelay(guest)]);
  } finally {
    await hostContext.close();
  }
});
