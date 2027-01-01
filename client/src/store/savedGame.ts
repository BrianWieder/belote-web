import type { Card, GameState, MatchOptions, Phase, PlayerID, Rank, Suit, TargetScore } from '../game/types';
import { cardToString, DEFAULT_MATCH_OPTIONS, TARGET_SCORES } from '../game/types';
import { trickWinner, calculateRoundScore } from '../game/scoring';
import type { BotDifficulty } from '../game/bot';

export const SAVED_GAME_STORAGE_KEY = 'belote-web:saved-game:v1';
export const SAVED_BOT_GAME_STORAGE_KEY = 'belote-web:saved-bot-game:v1';
export const HOST_SAVE_CHANGED_EVENT = 'belote:host-save-changed';
export const BOT_SAVE_CHANGED_EVENT = 'belote:bot-save-changed';

export interface SavedGameSnapshot {
  version: 1;
  savedAt: number;
  gameState: GameState;
}

export interface SavedBotGameSnapshot extends SavedGameSnapshot {
  difficulty: BotDifficulty;
}

export type SaveRevision = Pick<GameState, 'seed' | 'sequenceNumber'>;
export type SaveResult = 'saved' | 'conflict' | 'unavailable';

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
    value.every((n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)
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
  if (typeof value.sequenceNumber !== 'number' || !Number.isSafeInteger(value.sequenceNumber) || value.sequenceNumber < 0) {
    return false;
  }

  return isConsistentRound(normalizeGameState(value as unknown as GameState));
}

function isConsistentRound(state: GameState): boolean {
  const { phase, trumpCard, trumpSuit, hands, tableau, currentTrick, tricks, roundScores, options } = state;
  const finished = phase === 'round-over' || phase === 'game-over';
  const nonDealer = state.dealer === 0 ? 1 : 0;
  const players = [0, 1] as const;
  if (state.bidPasses > 1 || (finished ? tricks.length !== 16 : tricks.length >= 16)) return false;

  const totals = [0, 0];
  for (const score of roundScores) {
    if (Math.max(...totals) >= options.targetScore) return false;
    if (score.trickPoints[0] + score.trickPoints[1] !== 152) return false;
    if (score.capot && !options.capotEnabled) return false;
    const bonus = score.beloteBonus[0] + score.beloteBonus[1];
    if (bonus !== 0 && bonus !== 20) return false;
    if (score.finalPoints[0] + score.finalPoints[1] !== (score.capot ? 252 : 162) + bonus) return false;
    for (const p of players) totals[p] += score.finalPoints[p];
  }
  if (players.some(p => totals[p] !== state.gameScore[p])) return false;
  if ((Math.max(...totals) >= options.targetScore) !== (phase === 'game-over')) return false;

  // Each physical card occurs once. tricksWon and the final currentTrick
  // duplicate cards in the trick history and must agree with that history.
  const cards = [...state.deck];
  if (trumpCard) cards.push(trumpCard);
  for (const p of players) {
    cards.push(...hands[p]);
    for (const slot of tableau[p]) {
      if (slot.faceDown && !slot.faceUp) return false;
      if (slot.faceUp) cards.push(slot.faceUp);
      if (slot.faceDown) cards.push(slot.faceDown);
    }
  }
  for (const trick of tricks) cards.push(...trick.cards as [Card, Card]);
  if (!finished) {
    if (currentTrick.winner !== undefined || currentTrick.cards.every(Boolean)) return false;
    const lead = currentTrick.cards[currentTrick.leader];
    if (lead) cards.push(lead);
  }
  if (cards.length !== 32 || new Set(cards.map(cardToString)).size !== 32) return false;

  const bidder = state.bidPasses === 0 ? nonDealer : state.dealer;
  if (!finished && phase !== 'playing') {
    const forced = phase === 'bidding-forced';
    if (state.biddingRound !== (phase === 'bidding-round1' ? 1 : 2)) return false;
    if (trumpSuit || state.currentPlayer !== bidder || state.taker !== (forced ? nonDealer : null)) return false;
    if (forced ? (trumpCard || state.bidPasses) : !trumpCard) return false;
    if (trumpCard?.rank === 'J' && (state.bidPasses || state.biddingRound === 2)) return false;
    return tricks.length === 0 && currentTrick.leader === nonDealer && !currentTrick.cards.some(Boolean) &&
      state.deck.length === (forced ? 19 : 21) && hands[state.dealer].length === 5 &&
      hands[nonDealer].length === (forced ? 8 : 5) && players.every(p =>
        !state.tricksWon[p].length && !state.beloteDeclared[p] && !state.rebeloteDeclared[p]);
  }

  if (trumpCard || !trumpSuit || state.taker !== bidder || state.deck.length) return false;
  const won: [Card[], Card[]] = [[], []];
  let leader: PlayerID = nonDealer;
  for (const trick of tricks) {
    const pair = trick.cards as [Card, Card];
    if (trick.leader !== leader || trick.winner !== trickWinner(pair, leader, trumpSuit)) return false;
    leader = trick.winner;
    won[leader].push(...pair);
  }
  for (const p of players) {
    if (state.rebeloteDeclared[p] && !state.beloteDeclared[p]) return false;
    const actual = state.tricksWon[p];
    if (actual.length !== won[p].length || won[p].some((c, i) => cardToString(c) !== cardToString(actual[i]))) return false;
    const onTable = tableau[p].reduce((n, slot) => n + Number(!!slot.faceUp) + Number(!!slot.faceDown), 0);
    const played = tricks.length + Number(!finished && !!currentTrick.cards[p]);
    if (hands[p].length > 8 || hands[p].length + onTable + played !== 16) return false;
  }
  if (!finished) {
    return currentTrick.leader === leader &&
      state.currentPlayer === (currentTrick.cards[leader] ? 1 - leader : leader);
  }

  const last = tricks[15];
  if (currentTrick.leader !== last.leader || currentTrick.winner !== last.winner ||
      players.some(p => !currentTrick.cards[p] || cardToString(currentTrick.cards[p]) !== cardToString(last.cards[p]!))) return false;
  const score = roundScores.at(-1);
  if (!score || score.taker !== state.taker || score.trumpSuit !== trumpSuit) return false;
  const expected = calculateRoundScore(won, state.taker, trumpSuit, state.beloteDeclared,
    state.rebeloteDeclared, leader, options);
  return !!score.capot === expected.capot && score.dedans === expected.dedans &&
    players.every(p => score.finalPoints[p] === expected.finalPoints[p] &&
      score.trickPoints[p] === expected.trickPoints[p] && score.beloteBonus[p] === expected.beloteBonus[p] &&
      score.lastTrickBonus[p] === expected.lastTrickBonus[p]);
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

function readSavedGame(storage: Storage): SavedGameSnapshot | null {
  const raw = storage.getItem(SAVED_GAME_STORAGE_KEY);
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  // A read must never delete a newer snapshot written by another tab.
  return isSavedGameSnapshot(parsed)
    ? { ...parsed, gameState: normalizeGameState(parsed.gameState) }
    : null;
}

export function loadSavedGame(storage: Storage | null = getDefaultStorage()): SavedGameSnapshot | null {
  try {
    return storage ? readSavedGame(storage) : null;
  } catch {
    return null;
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

export function matchesSaveRevision(
  state: SaveRevision | undefined,
  expected: SaveRevision | 'empty',
): boolean {
  if (expected === 'empty') return state === undefined;
  return state?.seed === expected.seed && state.sequenceNumber === expected.sequenceNumber;
}

async function changeSave(
  key: typeof SAVED_GAME_STORAGE_KEY | typeof SAVED_BOT_GAME_STORAGE_KEY,
  expected: SaveRevision | 'empty',
  snapshot: SavedGameSnapshot | null,
  storage: Storage | null,
): Promise<SaveResult> {
  try {
    const locks = globalThis.navigator?.locks;
    if (!storage || !locks) return 'unavailable';

    // localStorage's individual operations are atomic; the revision check and
    // mutation need an origin-wide lock to be atomic as a pair.
    const solo = key === SAVED_BOT_GAME_STORAGE_KEY;
    const read = solo ? readSavedBotGame : readSavedGame;
    const result = await locks.request<SaveResult>(key, () => {
      if (!matchesSaveRevision(read(storage)?.gameState, expected)) return 'conflict';
      if (snapshot) {
        storage.setItem(key, JSON.stringify(snapshot));
      } else {
        storage.removeItem(key);
      }
      return 'saved';
    });
    // The native storage event only reaches other tabs.
    if (result === 'saved' && typeof window !== 'undefined') {
      window.dispatchEvent(new Event(solo ? BOT_SAVE_CHANGED_EVENT : HOST_SAVE_CHANGED_EVENT));
    }
    return result;
  } catch {
    return 'unavailable';
  }
}

export function saveHostGame(
  gameState: GameState,
  expected: SaveRevision | 'empty',
  storage: Storage | null = getDefaultStorage(),
): Promise<SaveResult> {
  const snapshot: SavedGameSnapshot | null = gameState.phase === 'game-over'
    ? null
    : { version: 1, savedAt: Date.now(), gameState };
  return changeSave(SAVED_GAME_STORAGE_KEY, expected, snapshot, storage);
}

export function clearSavedGame(
  expected: SaveRevision,
  storage: Storage | null = getDefaultStorage(),
): Promise<SaveResult> {
  return changeSave(SAVED_GAME_STORAGE_KEY, expected, null, storage);
}

export function saveBotGame(
  gameState: GameState,
  difficulty: BotDifficulty,
  expected: SaveRevision | 'empty',
  storage: Storage | null = getDefaultStorage(),
): Promise<SaveResult> {
  const snapshot: SavedBotGameSnapshot | null = gameState.phase === 'game-over'
    ? null
    : { version: 1, savedAt: Date.now(), difficulty, gameState };
  return changeSave(SAVED_BOT_GAME_STORAGE_KEY, expected, snapshot, storage);
}

export function clearSavedBotGame(
  expected: SaveRevision,
  storage: Storage | null = getDefaultStorage(),
): Promise<SaveResult> {
  return changeSave(SAVED_BOT_GAME_STORAGE_KEY, expected, null, storage);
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
