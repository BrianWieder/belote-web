import type { Card, GameState, MatchOptions, Phase, PlayerID, Rank, Suit, TargetScore } from '../game/types';
import { DEFAULT_MATCH_OPTIONS, TARGET_SCORES } from '../game/types';
import type { BotDifficulty } from '../game/bot';

export const SAVED_GAME_STORAGE_KEY = 'belote-web:saved-game:v1';
export const SAVED_BOT_GAME_STORAGE_KEY = 'belote-web:saved-bot-game:v1';
export const BOT_SAVE_CHANGED_EVENT = 'belote:bot-save-changed';

export interface SavedGameSnapshot {
  version: 1;
  savedAt: number;
  gameState: GameState;
}

export interface SavedBotGameSnapshot extends SavedGameSnapshot {
  difficulty: BotDifficulty;
}

export type BotSaveRevision = Pick<GameState, 'seed' | 'sequenceNumber'>;
export type BotSaveResult = 'saved' | 'conflict' | 'unavailable';

const VALID_SUITS = new Set<Suit>(['hearts', 'diamonds', 'clubs', 'spades']);
const VALID_RANKS = new Set<Rank>(['7', '8', '9', '10', 'J', 'Q', 'K', 'A']);
const ALL_PHASES = new Set<Phase>([
  'bidding-round1',
  'bidding-round2',
  'bidding-forced',
  'playing',
  'round-over',
  'game-over',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isPlayerID(value: unknown): value is PlayerID {
  return value === 0 || value === 1;
}

function isValidCard(value: unknown): value is Card {
  return (
    isRecord(value) &&
    typeof value.suit === 'string' &&
    VALID_SUITS.has(value.suit as Suit) &&
    typeof value.rank === 'string' &&
    VALID_RANKS.has(value.rank as Rank)
  );
}

function isCardArray(value: unknown): value is Card[] {
  return Array.isArray(value) && value.every(isValidCard);
}

function isValidTableauSlot(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const faceDownOk = value.faceDown === null || isValidCard(value.faceDown);
  const faceUpOk = value.faceUp === null || isValidCard(value.faceUp);
  return faceDownOk && faceUpOk;
}

function isValidPlayerTableau(value: unknown): boolean {
  return Array.isArray(value) && value.length === 4 && value.every(isValidTableauSlot);
}

function isValidTrick(value: unknown, requireComplete: boolean): boolean {
  if (!isRecord(value)) return false;
  if (!isPlayerID(value.leader)) return false;
  if (value.winner !== undefined && !isPlayerID(value.winner)) return false;
  if (!Array.isArray(value.cards) || value.cards.length !== 2) return false;
  if (!value.cards.every((c) => c === null || isValidCard(c))) return false;

  const leaderCard = value.cards[value.leader];
  const followerCard = value.cards[value.leader === 0 ? 1 : 0];
  if (requireComplete) {
    return leaderCard !== null && followerCard !== null && isPlayerID(value.winner);
  }
  // In an active trick, the follower cannot have played before the leader.
  return !(leaderCard === null && followerCard !== null);
}

function isNumberPair(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)
  );
}

const VALID_TARGET_SCORES = new Set<number>(TARGET_SCORES);

export function isValidMatchOptions(value: unknown): value is MatchOptions {
  if (!isRecord(value)) return false;
  return (
    typeof value.targetScore === 'number' &&
    VALID_TARGET_SCORES.has(value.targetScore) &&
    typeof value.capotEnabled === 'boolean'
  );
}

export function sanitizeMatchOptions(value: unknown): MatchOptions {
  if (!isRecord(value)) return { ...DEFAULT_MATCH_OPTIONS };
  const targetScore: TargetScore =
    typeof value.targetScore === 'number' && VALID_TARGET_SCORES.has(value.targetScore)
      ? (value.targetScore as TargetScore)
      : DEFAULT_MATCH_OPTIONS.targetScore;
  const capotEnabled =
    typeof value.capotEnabled === 'boolean'
      ? value.capotEnabled
      : DEFAULT_MATCH_OPTIONS.capotEnabled;
  return { targetScore, capotEnabled };
}

export function normalizeGameState(state: GameState): GameState {
  if (isValidMatchOptions((state as Partial<GameState>).options)) {
    return state;
  }
  return {
    ...state,
    options: sanitizeMatchOptions((state as Partial<GameState>).options),
  };
}

function isValidRoundScore(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    isNumberPair(value.trickPoints) &&
    isNumberPair(value.beloteBonus) &&
    isNumberPair(value.lastTrickBonus) &&
    typeof value.dedans === 'boolean' &&
    (value.capot === undefined || typeof value.capot === 'boolean') &&
    isPlayerID(value.taker) &&
    typeof value.trumpSuit === 'string' &&
    VALID_SUITS.has(value.trumpSuit as Suit) &&
    isNumberPair(value.finalPoints)
  );
}

export function isValidGameState(value: unknown): value is GameState {
  if (!isRecord(value)) return false;
  if (typeof value.phase !== 'string' || !ALL_PHASES.has(value.phase as Phase)) {
    return false;
  }
  if (typeof value.seed !== 'string' || value.seed.length === 0) return false;
  if (!isPlayerID(value.dealer) || !isPlayerID(value.currentPlayer)) return false;

  if (!Array.isArray(value.hands) || value.hands.length !== 2 || !value.hands.every(isCardArray)) {
    return false;
  }
  if (!isCardArray(value.deck)) return false;
  if (value.trumpCard !== null && !isValidCard(value.trumpCard)) return false;
  if (value.trumpSuit !== null && (typeof value.trumpSuit !== 'string' || !VALID_SUITS.has(value.trumpSuit as Suit))) {
    return false;
  }
  if (value.taker !== null && !isPlayerID(value.taker)) return false;
  if (value.biddingRound !== 1 && value.biddingRound !== 2) return false;
  if (typeof value.bidPasses !== 'number' || !Number.isInteger(value.bidPasses) || value.bidPasses < 0) {
    return false;
  }

  if (!Array.isArray(value.tricks) || !value.tricks.every((t) => isValidTrick(t, true))) {
    return false;
  }
  if (!isValidTrick(value.currentTrick, false)) return false;
  if (
    !Array.isArray(value.tricksWon) ||
    value.tricksWon.length !== 2 ||
    !value.tricksWon.every(isCardArray)
  ) {
    return false;
  }
  if (
    !Array.isArray(value.tableau) ||
    value.tableau.length !== 2 ||
    !value.tableau.every(isValidPlayerTableau)
  ) {
    return false;
  }

  if (
    !Array.isArray(value.beloteDeclared) ||
    value.beloteDeclared.length !== 2 ||
    !value.beloteDeclared.every((v) => typeof v === 'boolean')
  ) {
    return false;
  }
  if (
    !Array.isArray(value.rebeloteDeclared) ||
    value.rebeloteDeclared.length !== 2 ||
    !value.rebeloteDeclared.every((v) => typeof v === 'boolean')
  ) {
    return false;
  }

  if (!Array.isArray(value.roundScores) || !value.roundScores.every(isValidRoundScore)) {
    return false;
  }
  if (!isNumberPair(value.gameScore)) {
    return false;
  }
  if (value.options !== undefined && !isValidMatchOptions(value.options)) {
    return false;
  }
  if (typeof value.sequenceNumber !== 'number' || !Number.isInteger(value.sequenceNumber) || value.sequenceNumber < 0) {
    return false;
  }

  return true;
}

export function isValidResumableGameState(value: unknown): value is GameState {
  return isValidGameState(value) && value.phase !== 'game-over';
}

function isSavedGameSnapshot(value: unknown): value is SavedGameSnapshot {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.savedAt === 'number' &&
    Number.isFinite(value.savedAt) &&
    isValidResumableGameState(value.gameState)
  );
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function saveHostGame(gameState: GameState, storage: Storage | null = getDefaultStorage()): boolean {
  if (!storage) return false;
  if (gameState.phase === 'game-over') {
    clearSavedGame(storage);
    return false;
  }
  try {
    const snapshot: SavedGameSnapshot = {
      version: 1,
      savedAt: Date.now(),
      gameState,
    };
    storage.setItem(SAVED_GAME_STORAGE_KEY, JSON.stringify(snapshot));
    return true;
  } catch {
    // Ignore storage quota or private browsing errors
    return false;
  }
}

export function loadSavedGame(storage: Storage | null = getDefaultStorage()): SavedGameSnapshot | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SAVED_GAME_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isSavedGameSnapshot(parsed)) {
      storage.removeItem(SAVED_GAME_STORAGE_KEY);
      return null;
    }
    return {
      version: 1,
      savedAt: parsed.savedAt,
      gameState: normalizeGameState(parsed.gameState),
    };
  } catch {
    try {
      storage.removeItem(SAVED_GAME_STORAGE_KEY);
    } catch {
      // Ignore cleanup errors
    }
    return null;
  }
}

export function clearSavedGame(storage: Storage | null = getDefaultStorage()): void {
  if (!storage) return;
  try {
    storage.removeItem(SAVED_GAME_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

function readSavedBotGame(storage: Storage): SavedBotGameSnapshot | null {
  const raw = storage.getItem(SAVED_BOT_GAME_STORAGE_KEY);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isSavedGameSnapshot(parsed) ||
    !('difficulty' in parsed) ||
    (parsed.difficulty !== 'casual' && parsed.difficulty !== 'smart')
  ) {
    return null;
  }
  return {
    version: 1,
    savedAt: parsed.savedAt,
    difficulty: parsed.difficulty,
    gameState: normalizeGameState(parsed.gameState),
  };
}

export function loadSavedBotGame(storage: Storage | null = getDefaultStorage()): SavedBotGameSnapshot | null {
  try {
    return storage ? readSavedBotGame(storage) : null;
  } catch {
    return null;
  }
}

export function matchesBotSaveRevision(
  state: BotSaveRevision | undefined,
  expected: BotSaveRevision | 'empty',
): boolean {
  if (expected === 'empty') return state === undefined;
  return state?.seed === expected.seed && state.sequenceNumber === expected.sequenceNumber;
}

async function changeBotSave(
  expected: BotSaveRevision | 'empty',
  snapshot: SavedBotGameSnapshot | null,
  storage: Storage | null,
): Promise<BotSaveResult> {
  try {
    const locks = globalThis.navigator?.locks;
    if (!storage || !locks) return 'unavailable';

    // localStorage's individual operations are atomic; the revision check and
    // mutation need an origin-wide lock to be atomic as a pair.
    const result = await locks.request<BotSaveResult>(SAVED_BOT_GAME_STORAGE_KEY, () => {
      if (!matchesBotSaveRevision(readSavedBotGame(storage)?.gameState, expected)) return 'conflict';
      if (snapshot) {
        storage.setItem(SAVED_BOT_GAME_STORAGE_KEY, JSON.stringify(snapshot));
      } else {
        storage.removeItem(SAVED_BOT_GAME_STORAGE_KEY);
      }
      return 'saved';
    });
    // The native storage event only reaches other tabs.
    if (result === 'saved' && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(BOT_SAVE_CHANGED_EVENT));
    }
    return result;
  } catch {
    return 'unavailable';
  }
}

export function saveBotGame(
  gameState: GameState,
  difficulty: BotDifficulty,
  expected: BotSaveRevision | 'empty',
  storage: Storage | null = getDefaultStorage(),
): Promise<BotSaveResult> {
  const snapshot: SavedBotGameSnapshot | null = gameState.phase === 'game-over'
    ? null
    : { version: 1, savedAt: Date.now(), difficulty, gameState };
  return changeBotSave(expected, snapshot, storage);
}

export function clearSavedBotGame(
  expected: BotSaveRevision,
  storage: Storage | null = getDefaultStorage(),
): Promise<BotSaveResult> {
  return changeBotSave(expected, null, storage);
}

export function describeSavedPhase(gameState: GameState): string {
  switch (gameState.phase) {
    case 'bidding-round1':
    case 'bidding-round2':
    case 'bidding-forced':
      return 'Bidding';
    case 'playing':
      return `Trick ${Math.min(16, gameState.tricks.length + 1)}/16`;
    case 'round-over':
      return 'Between rounds';
    default:
      return '';
  }
}

export function formatSavedAt(savedAt: number, now: number = Date.now()): string {
  const diffMs = Math.max(0, now - savedAt);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(savedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
