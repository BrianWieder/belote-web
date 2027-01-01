import { expect, test, type Page } from '@playwright/test';
import { chooseBotAction } from '../src/game/bot';
import { applyAction, createInitialState, startNewRound } from '../src/game/engine';
import type { GameState } from '../src/game/types';
import { SAVED_BOT_GAME_STORAGE_KEY, type SavedBotGameSnapshot } from '../src/store/savedGame';

function advance(state: GameState) {
  return state.phase === 'round-over'
    ? startNewRound(state)
    : applyAction(state, state.currentPlayer, chooseBotAction(state, state.currentPlayer));
}

async function resumeSolo(page: Page, gameState: GameState) {
  const snapshot: SavedBotGameSnapshot = { version: 1, savedAt: Date.now(), gameState, difficulty: 'smart' };
  await page.addInitScript(({ key, snapshot }) => {
    localStorage.setItem(key, JSON.stringify(snapshot));
  }, { key: SAVED_BOT_GAME_STORAGE_KEY, snapshot });
  await page.goto('/');
  await page.getByTestId('player-name-input').fill('LongPlayerNameOnDuty');
  await page.getByTestId('resume-bot-game').click();
}

test.describe('Short landscape screens', () => {
  test.use({ viewport: { width: 640, height: 320 } });

  test('the round breakdown and deal button are reachable with Dedans and Belote', async ({ page }) => {
    let state = createInitialState('mobile6', 1);
    while (state.phase !== 'round-over') state = advance(state);
    await resumeSolo(page, state);
    const dialog = page.getByRole('dialog', { name: 'Round Over' });
    await expect(dialog).toContainText('Dedans');
    await expect(dialog).toContainText('Belote & Rebelote');
    await dialog.getByRole('heading').scrollIntoViewIfNeeded();
    await expect(dialog.getByRole('heading')).toBeInViewport({ ratio: 1 });
    await dialog.getByRole('button', { name: 'Deal next round' }).click();
    await expect(dialog).toHaveCount(0);
  });

  test('the game-over dialog can scroll to the last button', async ({ page }) => {
    let state = createInitialState('mobile6', 1, { targetScore: 500 });
    let next = advance(state);
    while (next.phase !== 'game-over') {
      state = next;
      next = advance(state);
    }
    await resumeSolo(page, state);
    await page.locator('button[data-playable]').click();
    const dialog = page.getByTestId('game-over');
    await dialog.getByRole('heading').scrollIntoViewIfNeeded();
    await expect(dialog.getByRole('heading')).toBeInViewport({ ratio: 1 });
    await dialog.getByRole('button', { name: 'Return to lobby' }).click();
    await expect(page.getByTestId('play-vs-bot')).toBeVisible();
  });
});

test('an unavailable rules panel can be dismissed without interrupting the match', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('play-vs-bot').click();
  const rules = page.getByTestId('open-rules');
  await page.route('**/*RulesModal*', (route) => route.abort());
  await rules.click();
  await expect(page.getByRole('alert')).toContainText('This panel couldn’t be opened');
  await page.keyboard.press('Escape');
  await expect(rules).toBeFocused();
  await page.getByTestId('bid-take').click();
  await expect(page.getByTestId('play-area')).toBeVisible();
});

test('the lobby defers the board and preserves the solo save after a failed load', async ({ page }) => {
  await page.route('**/*GameBoard*', (route) => route.abort(), { times: 1 });
  await page.goto('/');
  await page.getByTestId('play-vs-bot').click();
  await expect(page.getByRole('alert')).toContainText('The game board couldn’t open');
  await page.getByRole('button', { name: 'Reload lobby' }).click();
  await page.getByTestId('resume-bot-game').click();
  await expect(page.getByTestId('bid-take')).toBeVisible();
});
