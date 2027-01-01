import { useGame } from '../hooks/useGame';
import { useGameStore } from '../store/gameStore';
import { Card, SuitButton } from './Card';
import { describeCard } from './suits';
import type { Suit } from '../game/types';

const ALL_SUITS: Suit[] = ['hearts', 'diamonds', 'clubs', 'spades'];

export function BiddingUI() {
  const { gameState, bidTake, bidPass, bidChoose, isMyTurn, isConnected } = useGame();
  const gameMode = useGameStore((s) => s.gameMode);
  if (!gameState) return null;

  const oppName = gameMode === 'bot' ? 'Bot' : 'opponent';

  const isRound1 = gameState.phase === 'bidding-round1';
  const isRound2 = gameState.phase === 'bidding-round2';
  const isForced = gameState.phase === 'bidding-forced';
  const trumpCard = gameState.trumpCard;
  const jackForced = isRound1 && trumpCard?.rank === 'J';
  const turn = isMyTurn
    ? isForced ? 'You must choose trump' : jackForced ? 'You must take' : 'Your turn to bid'
    : isForced
      ? `Waiting for ${oppName} to choose trump...`
      : jackForced
        ? `Jack turned up — ${oppName} must take`
        : `Waiting for ${oppName} to bid...`;

  return (
    <div className="tapis-ring rounded-2xl px-6 py-5 sm:px-9 sm:py-6 flex flex-col items-center gap-4 max-w-md w-full">
      {trumpCard && (
        <div className="flex flex-col items-center text-center">
          <p className="text-xs sm:text-sm text-[#a4bba9] mb-2.5">
            {isRound1
              ? jackForced
                ? 'Jack turned up — non-dealer must take'
                : 'Take with this trump suit?'
              : isForced
                ? 'All passed — choose any suit for trump'
                : 'Choose another suit for trump'}
          </p>
          <Card card={trumpCard} decorative />
        </div>
      )}

      {isForced && !trumpCard && (
        <p className="text-xs sm:text-sm text-[#a4bba9] text-center">
          {isMyTurn
            ? 'All passed — you took the top card and 2 from the deck'
            : `All passed — ${oppName} took the top card and 2 from the deck`}
        </p>
      )}

      <div role="status" aria-atomic="true">
        {trumpCard && (
          <span id="bid-proposal" className="sr-only">
            {isRound1 ? 'Proposed trump' : 'Turned-down card'} is the {describeCard(trumpCard)}.{' '}
          </span>
        )}
        <p
          data-testid={isMyTurn ? 'your-turn-to-bid' : 'waiting-for-opponent'}
          className={isMyTurn
            ? 'font-display text-base sm:text-lg font-semibold text-[#e3ba62]'
            : 'text-sm text-[#a4bba9] text-center'}
        >
          {turn}
        </p>
      </div>

      {isMyTurn && (
        <div className="flex flex-col items-center gap-3 w-full">
          {isRound1 && (
            <div className="flex items-center justify-center gap-3">
              <button
                type="button"
                data-testid="bid-take"
                aria-describedby="bid-proposal"
                onClick={bidTake}
                disabled={!isConnected}
                className="btn-brass font-semibold py-2.5 px-7 rounded-xl cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                Take
              </button>
              {!jackForced && (
                <button
                  type="button"
                  data-testid="bid-pass"
                  aria-describedby="bid-proposal"
                  onClick={bidPass}
                  disabled={!isConnected}
                  className="btn-slate font-semibold py-2.5 px-7 rounded-xl cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                >
                  Pass
                </button>
              )}
            </div>
          )}

          {isRound2 && (
            <div className="flex flex-col items-center gap-3">
              <div className="flex flex-wrap justify-center gap-2 sm:gap-2.5">
                {ALL_SUITS.map((suit) => (
                  <SuitButton
                    key={suit}
                    suit={suit}
                    onClick={() => bidChoose(suit)}
                    disabled={!isConnected || trumpCard?.suit === suit}
                    data-testid={`bid-suit-${suit}`}
                  />
                ))}
              </div>
              <button
                type="button"
                data-testid="bid-pass-round2"
                onClick={bidPass}
                disabled={!isConnected}
                className="btn-slate font-semibold py-2 px-7 rounded-xl cursor-pointer text-sm disabled:opacity-45 disabled:cursor-not-allowed"
              >
                Pass
              </button>
            </div>
          )}

          {isForced && (
            <div className="flex flex-wrap justify-center gap-2 sm:gap-2.5">
              {ALL_SUITS.map((suit) => (
                <SuitButton
                  key={suit}
                  suit={suit}
                  onClick={() => bidChoose(suit)}
                  disabled={!isConnected}
                  data-testid={`bid-suit-${suit}`}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
