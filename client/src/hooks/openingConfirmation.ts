import {
  confirmPeerConnected, connectSignaling, isSignalingConnected, rejoinRoom,
} from '../networking/signaling';
import { isPeerConnected } from '../networking/peer';
import {
  RECONNECT_TIMEOUT_MS, SIGNALING_RETRY_DELAY_MS, resolveRejoin,
  type Negotiation, type NegotiationProgress,
} from './peerRecovery';

type OpeningOutcome =
  | { type: 'confirmed'; promotion?: Negotiation }
  | { type: 'rejected' | 'expired' | 'unknown' | 'cancelled' };

function waitForRetry(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
  });
}

// No store mutations here. The owning session must still be current before
// applying the outcome, even when the server has already reserved the seat.
export async function confirmGuestOpening(
  roomCode: string | null,
  token: string | null,
  progress: () => NegotiationProgress,
  signal: AbortSignal,
): Promise<OpeningOutcome> {
  const ack = await confirmPeerConnected(roomCode ?? '', progress().active);
  if (signal.aborted) return { type: 'cancelled' };
  if (ack === 'confirmed') return { type: 'confirmed' };
  if (!roomCode || !token) return { type: 'rejected' };

  const deadline = performance.now() + RECONNECT_TIMEOUT_MS;
  const remaining = () => deadline - performance.now();
  while (!signal.aborted && remaining() > 0) {
    try {
      if (!isSignalingConnected()) await connectSignaling(Math.min(4_000, remaining()));
      if (signal.aborted || remaining() <= 0) break;

      const result = await rejoinRoom(roomCode, 'guest', token, Math.min(4_000, remaining()), {
        passive: isPeerConnected(),
      });
      if (signal.aborted) break;
      if (!result.success) return { type: 'rejected' };
      if (remaining() <= 0) return { type: 'expired' };

      const current = progress();
      const decision = resolveRejoin(result, current, false, false);
      if (decision.type === 'start' && result.negotiationId !== undefined &&
          (!result.alreadyNegotiating || result.negotiationId > current.active || !isPeerConnected())) {
        return { type: 'confirmed', promotion: decision.target };
      }
      return { type: 'confirmed' };
    } catch {
      if (signal.aborted) break;
      // Keep the final fraction of the window open for a peer-reconnected event.
      const left = remaining();
      if (left <= 0) break;
      if (left <= 250) {
        await waitForRetry(left, signal);
        break;
      }
      await waitForRetry(Math.min(SIGNALING_RETRY_DELAY_MS, left - 200), signal);
    }
  }
  return { type: signal.aborted ? 'cancelled' : 'unknown' };
}
