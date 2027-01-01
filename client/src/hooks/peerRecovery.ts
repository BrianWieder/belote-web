import type { RejoinRoomResult } from '../networking/signaling';

export const RECONNECT_TIMEOUT_MS = 18_000;
export const SIGNALING_RETRY_DELAY_MS = 1_000;

export interface Negotiation {
  negotiationId: number | null;
  initiator: boolean;
}

export interface NegotiationProgress {
  active: number;
  started: number | null;
  completed: number | null;
}

export function newestNegotiation(
  ack: Negotiation | null,
  event: Negotiation | null,
): Negotiation | null {
  if (!ack || (event?.negotiationId != null &&
      (ack.negotiationId === null || event.negotiationId > ack.negotiationId))) return event;
  return ack;
}

type RejoinDecision =
  | { type: 'ignore' }
  | { type: 'retry'; failedNegotiationId: number }
  | { type: 'start'; target: Negotiation };

// A late ACK can arrive after a replacement connected, or after that channel
// has itself failed. Only the latter should request a new negotiation.
export function resolveRejoin(
  result: RejoinRoomResult,
  progress: NegotiationProgress,
  isHost: boolean,
  retryClosedChannel: boolean,
): RejoinDecision {
  if (!result.success || !result.peerPresent) return { type: 'ignore' };
  const id = result.negotiationId ?? null;
  if (id !== null) {
    if (id < progress.active) return { type: 'ignore' };
    if (progress.completed !== null && id <= progress.completed) {
      return retryClosedChannel && id === progress.completed
        ? { type: 'retry', failedNegotiationId: id }
        : { type: 'ignore' };
    }
    if (progress.started === id) return { type: 'ignore' };
  } else if (result.alreadyNegotiating) {
    return { type: 'ignore' };
  }
  return {
    type: 'start',
    target: { negotiationId: id, initiator: result.role ? result.role === 'host' : isHost },
  };
}

export interface PendingRetry {
  armedNegotiationId: number;
  isRetry: boolean;
  failedNegotiationId?: number;
}

export function mergeRetry(
  next: PendingRetry,
  ...pending: (PendingRetry | null)[]
): PendingRetry {
  const merged = { ...next };
  for (const retry of pending) {
    if (retry?.armedNegotiationId === next.armedNegotiationId) {
      merged.isRetry ||= retry.isRetry;
      merged.failedNegotiationId ??= retry.failedNegotiationId;
    }
  }
  return merged;
}
