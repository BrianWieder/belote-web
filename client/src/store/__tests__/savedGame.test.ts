import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createInitialState, applyAction, startNewRound } from '../../game/engine';
import { cardToString, DEFAULT_MATCH_OPTIONS } from '../../game/types';
import { getPlayableCards } from '../../game/validation';
import {
  SAVED_GAME_STORAGE_KEY,
  SAVED_BOT_GAME_STORAGE_KEY,
  clearSavedBotGame,
  clearSavedGame,
  describeSavedPhase,
  formatSavedAt,
  isValidGameState,
  isValidResumableGameState,
  loadSavedGame,
  loadSavedBotGame,
  saveBotGame,
  saveHostGame,
} from '../savedGame';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe('savedGame persistence', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { locks: { request: (_key: string, update: () => unknown) => update() } });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('protects a host save against stale moves, completion, discard and resurrection', async () => {
    const storage = createMemoryStorage();
    const request = vi.fn(async (_key: string, update: () => unknown) => update());
    vi.stubGlobal('navigator', { locks: { request } });
    const first = createInitialState('test', 0);
    const move = applyAction(first, 1, { type: 'bid-take' });
    const otherMove = applyAction(first, 1, { type: 'bid-pass' });
    const second = createInitialState('replacement', 1);
    expect(await saveHostGame(first, 'empty', storage)).toBe('saved');
    expect(await Promise.all([
      saveHostGame(move, first, storage),
      saveHostGame(otherMove, first, storage),
    ])).toEqual(['saved', 'conflict']);
    expect(loadSavedGame(storage)?.gameState).toEqual(move);

    expect(await saveHostGame(second, move, storage)).toBe('saved');
    expect(await clearSavedGame(move, storage)).toBe('conflict');
    expect(await saveHostGame({ ...move, phase: 'game-over' }, move, storage)).toBe('conflict');
    expect(loadSavedGame(storage)?.gameState).toEqual(second);
    expect(await clearSavedGame(second, storage)).toBe('saved');
    expect(await saveHostGame(move, second, storage)).toBe('conflict');
    expect(loadSavedGame(storage)).toBeNull();
    expect(request).toHaveBeenCalledWith(SAVED_GAME_STORAGE_KEY, expect.any(Function));
  });

  it('validates every phase and rejects impossible cards, turns and results', () => {
    let state = createInitialState('test', 0);
    expect(isValidGameState({ ...state, trumpCard: null })).toBe(false);
    expect(isValidGameState({ ...state, phase: 'round-over' })).toBe(false);
    expect(isValidGameState({ ...state, deck: [state.hands[0][0], ...state.deck.slice(1)] })).toBe(false);
    for (let i = 0; i < 4; i++) {
      state = applyAction(state, state.currentPlayer, { type: 'bid-pass' });
      expect(isValidGameState(state)).toBe(true);
    }
    expect(state.phase).toBe('bidding-forced');
    expect(isValidGameState({ ...state, taker: null })).toBe(false);
    state = applyAction(state, state.currentPlayer, { type: 'bid-choose', suit: 'hearts' });
    expect(isValidGameState({ ...state, trumpSuit: null })).toBe(false);
    expect(isValidGameState({ ...state, taker: null })).toBe(false);
    expect(isValidGameState({ ...state, currentPlayer: state.dealer })).toBe(false);
    for (let i = 0; i < 32; i++) {
      state = applyAction(state, state.currentPlayer, {
        type: 'play-card', card: cardToString(getPlayableCards(state)[0]),
      });
      expect(isValidGameState(state)).toBe(true);
    }
    expect(state.phase).toBe('round-over');
    expect(isValidGameState({ ...state, roundScores: [], gameScore: [0, 0] })).toBe(false);
    expect(isValidGameState({ ...state, gameScore: [42, 56] })).toBe(false);
    expect(isValidGameState({ ...state, tricksWon: [[], []] })).toBe(false);
    expect(isValidGameState(startNewRound(state))).toBe(true);
    expect(isValidGameState({ ...state, options: undefined })).toBe(true);
  });

  it('saves and loads an in-progress playing state round-trip', async () => {
    const storage = createMemoryStorage();
    const initial = createInitialState('resume-seed', 0);
    const playing = applyAction(initial, initial.currentPlayer, { type: 'bid-take' });
    const playable = getPlayableCards(playing);
    const afterCard = applyAction(playing, playing.currentPlayer, {
      type: 'play-card',
      card: cardToString(playable[0]),
    });

    await saveHostGame(afterCard, 'empty', storage);

    const loaded = loadSavedGame(storage);
    expect(loaded).not.toBeNull();
    expect(loaded!.version).toBe(1);
    expect(loaded!.gameState).toEqual(afterCard);
  });

  it('clears saved game when phase reaches game-over', async () => {
    const storage = createMemoryStorage();
    const initial = createInitialState('finish-seed', 0);
    await saveHostGame(initial, 'empty', storage);
    expect(loadSavedGame(storage)).not.toBeNull();

    const finished = { ...initial, phase: 'game-over' as const };
    await saveHostGame(finished, initial, storage);
    expect(loadSavedGame(storage)).toBeNull();
    expect(storage.getItem(SAVED_GAME_STORAGE_KEY)).toBeNull();
  });

  it('only updates or discards the expected solo revision and leaves the host save alone', async () => {
    const storage = createMemoryStorage();
    const host = createInitialState('host-save', 0);
    const solo = createInitialState('solo-save', 1, { targetScore: 500, capotEnabled: true });
    const advanced = applyAction(solo, solo.currentPlayer, { type: 'bid-take' });
    const finished = { ...advanced, phase: 'game-over' as const };
    let queue = Promise.resolve<unknown>(undefined);
    const request = vi.fn((_key: string, update: () => unknown) => {
      const mutation = queue.then(update);
      queue = mutation.catch(() => {});
      return mutation;
    });
    vi.stubGlobal('navigator', { locks: { request } });

    try {
      await saveHostGame(host, 'empty', storage);
      await expect(saveBotGame(solo, 'casual', 'empty', storage)).resolves.toBe('saved');
      const other = createInitialState('another-solo-save', 1);
      await expect(Promise.all([
        saveBotGame(advanced, 'casual', solo, storage),
        saveBotGame(other, 'smart', solo, storage),
      ])).resolves.toEqual(['saved', 'conflict']);
      await expect(clearSavedBotGame(solo, storage)).resolves.toBe('conflict');

      const fullStorage = {
        ...storage,
        setItem() { throw new Error('QuotaExceededError'); },
      };
      await expect(saveBotGame(other, 'smart', advanced, fullStorage)).resolves.toBe('unavailable');
      expect(loadSavedBotGame(storage)).toMatchObject({ difficulty: 'casual', gameState: advanced });

      await expect(saveBotGame(other, 'smart', advanced, storage)).resolves.toBe('saved');
      await expect(clearSavedBotGame(advanced, storage)).resolves.toBe('conflict');
      await expect(saveBotGame(finished, 'casual', advanced, storage)).resolves.toBe('conflict');
      expect(loadSavedBotGame(storage)?.gameState).toEqual(other);

      await expect(saveBotGame({ ...other, phase: 'game-over' }, 'smart', other, storage))
        .resolves.toBe('saved');
      await expect(saveBotGame(other, 'smart', other, storage)).resolves.toBe('conflict');
      expect(loadSavedBotGame(storage)).toBeNull();
      expect(loadSavedGame(storage)?.gameState).toEqual(host);

      const malformed = JSON.stringify({ version: 1, savedAt: Date.now(), gameState: solo, difficulty: 'unknown' });
      storage.setItem(SAVED_BOT_GAME_STORAGE_KEY, malformed);
      expect(loadSavedBotGame(storage)).toBeNull();
      expect(storage.getItem(SAVED_BOT_GAME_STORAGE_KEY)).toBe(malformed);
      expect(request).toHaveBeenCalledWith(SAVED_BOT_GAME_STORAGE_KEY, expect.any(Function));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('ignores corrupted JSON or mismatched version safely', () => {
    const storage = createMemoryStorage();
    storage.setItem(SAVED_GAME_STORAGE_KEY, '{not valid json');
    expect(loadSavedGame(storage)).toBeNull();
    expect(storage.getItem(SAVED_GAME_STORAGE_KEY)).not.toBeNull();

    const initial = createInitialState('v2-seed', 0);
    storage.setItem(
      SAVED_GAME_STORAGE_KEY,
      JSON.stringify({ version: 2, savedAt: Date.now(), gameState: initial }),
    );
    expect(loadSavedGame(storage)).toBeNull();
    expect(storage.getItem(SAVED_GAME_STORAGE_KEY)).not.toBeNull();
  });

  it('rejects game-over or malformed game states in validator', () => {
    const initial = createInitialState('validate-seed', 0);
    expect(isValidResumableGameState(initial)).toBe(true);
    expect(isValidResumableGameState({ ...initial, phase: 'game-over' })).toBe(false);
    expect(isValidGameState({ ...initial, phase: 'game-over' })).toBe(false);
    expect(isValidGameState({ ...initial, phase: 'bogus-phase' })).toBe(false);
    expect(isValidResumableGameState({ ...initial, seed: '' })).toBe(false);
    expect(isValidResumableGameState({ ...initial, hands: [initial.hands[0]] })).toBe(false);
    expect(isValidResumableGameState({ ...initial, roundScores: [{ bad: true }] })).toBe(false);
    // Active trick with follower card but missing leader card would crash getPlayableCards
    expect(
      isValidResumableGameState({
        ...initial,
        currentTrick: { leader: 0, cards: [null, { suit: 'hearts', rank: 'A' }] },
      }),
    ).toBe(false);
    // Completed trick missing winner or a card must be rejected
    expect(
      isValidResumableGameState({
        ...initial,
        tricks: [{ leader: 0, cards: [{ suit: 'hearts', rank: 'A' }, null] }],
      }),
    ).toBe(false);
  });

  it('saveHostGame reports unavailable when storage throws', async () => {
    const failingStorage = {
      ...createMemoryStorage(),
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    await expect(saveHostGame(createInitialState('quota-seed', 0), 'empty', failingStorage))
      .resolves.toBe('unavailable');
  });

  it('clearSavedGame removes the entry', async () => {
    const storage = createMemoryStorage();
    const initial = createInitialState('clear-seed', 0);
    await saveHostGame(initial, 'empty', storage);
    await clearSavedGame(initial, storage);
    expect(loadSavedGame(storage)).toBeNull();
  });

  it('formats phase descriptions and relative timestamps', () => {
    const initial = createInitialState('desc-seed', 0);
    expect(describeSavedPhase(initial)).toBe('Bidding');

    const playing = applyAction(initial, initial.currentPlayer, { type: 'bid-take' });
    expect(describeSavedPhase(playing)).toBe('Trick 1/16');

    expect(describeSavedPhase({ ...playing, phase: 'round-over' })).toBe('Between rounds');

    const now = 1_700_000_000_000;
    expect(formatSavedAt(now - 20_000, now)).toBe('Just now');
    expect(formatSavedAt(now - 12 * 60_000, now)).toBe('12m ago');
    expect(formatSavedAt(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(formatSavedAt(now - 2 * 86_400_000, now)).toBe('2d ago');
  });

  it('validates and hydrates legacy snapshots saved without options', () => {
    const storage = createMemoryStorage();
    const initial = createInitialState('legacy-seed', 0);
    const legacyState: Record<string, unknown> = { ...initial };
    delete legacyState.options;

    expect(isValidResumableGameState(legacyState)).toBe(true);

    storage.setItem(
      SAVED_GAME_STORAGE_KEY,
      JSON.stringify({ version: 1, savedAt: Date.now(), gameState: legacyState }),
    );
    const loaded = loadSavedGame(storage);
    expect(loaded).not.toBeNull();
    expect(loaded!.gameState.options).toEqual(DEFAULT_MATCH_OPTIONS);
  });

  it('round-trips custom match options and rejects malformed options', async () => {
    const storage = createMemoryStorage();
    const custom = createInitialState('custom-opts-seed', 0, {
      targetScore: 500,
      capotEnabled: true,
    });
    await saveHostGame(custom, 'empty', storage);

    const loaded = loadSavedGame(storage);
    expect(loaded).not.toBeNull();
    expect(loaded!.gameState.options).toEqual({ targetScore: 500, capotEnabled: true });

    expect(
      isValidResumableGameState({
        ...custom,
        options: { targetScore: 750, capotEnabled: true },
      }),
    ).toBe(false);
    expect(
      isValidResumableGameState({
        ...custom,
        options: { targetScore: 500, capotEnabled: 'yes' },
      }),
    ).toBe(false);
  });
});
