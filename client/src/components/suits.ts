import type { Card, Suit } from '../game/types';

export const SUIT_NAMES: Record<Suit, string> = {
  hearts: 'Hearts',
  diamonds: 'Diamonds',
  clubs: 'Clubs',
  spades: 'Spades',
};

export function isRedSuit(suit: Suit): boolean {
  return suit === 'hearts' || suit === 'diamonds';
}

export function describeCard(card: Card, trumpSuit?: Suit | null): string {
  return `${card.rank} of ${SUIT_NAMES[card.suit]}${card.suit === trumpSuit ? ', trump' : ''}`;
}
