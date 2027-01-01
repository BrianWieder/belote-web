import { expect, it, vi } from 'vitest';
import { createInitialState } from '../game/engine';
import { initTelemetry } from '../telemetry';
import { useGameStore } from '../store/gameStore';

const sdk = vi.hoisted(() => ({
  init: vi.fn(),
  browserTracingIntegration: vi.fn(),
  replayIntegration: vi.fn(),
  addBreadcrumb: vi.fn(),
  setContext: vi.fn(),
  setTag: vi.fn(),
  clearBreadcrumbs: vi.fn(),
}));

vi.mock('@sentry/react', () => ({
  ...sdk,
  getIsolationScope: () => sdk,
}));

it('correlates events without sending deal seeds and clears match details on exit', async () => {
  vi.stubEnv('VITE_SENTRY_DSN', 'test');
  try {
    await initTelemetry();
    const store = useGameStore.getState();
    store.initGame('private-deal', 0);
    const id = sdk.setContext.mock.calls.at(-1)?.[1].matchId;
    expect(id).toBeTruthy();
    store.hydrateGame(createInitialState('private-deal', 0));
    expect(sdk.setContext.mock.calls.at(-1)?.[1].matchId).toBe(id);
    store.initGame('next-private-deal', 1);
    expect(sdk.setContext.mock.calls.at(-1)?.[1].matchId).not.toBe(id);
    expect(JSON.stringify(sdk.setContext.mock.calls)).not.toContain('private-deal');
    expect(JSON.stringify(sdk.addBreadcrumb.mock.calls)).not.toContain('private-deal');
    store.resetConnection();
    expect(sdk.setContext).toHaveBeenLastCalledWith('game', null);
    expect(sdk.setTag).toHaveBeenCalledWith('gamePhase', undefined);
    expect(sdk.setTag).toHaveBeenCalledWith('playerRole', undefined);
    expect(sdk.clearBreadcrumbs).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllEnvs();
  }
});
