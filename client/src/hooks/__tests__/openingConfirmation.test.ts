import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirmPeerConnected, rejoinRoom } from '../../networking/signaling';
import { confirmGuestOpening } from '../openingConfirmation';

vi.mock('../../networking/signaling', () => ({
  confirmPeerConnected: vi.fn(),
  connectSignaling: vi.fn(),
  isSignalingConnected: () => true,
  rejoinRoom: vi.fn(),
}));
vi.mock('../../networking/peer', () => ({ isPeerConnected: () => true }));

const progress = () => ({ active: 2, started: null, completed: 2 });

describe('guest opening confirmation', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('restores an ambiguous opening passively and promotes only a newer negotiation', async () => {
    vi.mocked(confirmPeerConnected).mockResolvedValue('ambiguous');
    const signal = new AbortController().signal;
    for (const negotiationId of [2, 3]) {
      vi.mocked(rejoinRoom).mockResolvedValueOnce({
        success: true, peerPresent: true, alreadyNegotiating: true, negotiationId,
      });
      const outcome = await confirmGuestOpening('ABCD', 'token', progress, signal);
      expect(rejoinRoom).toHaveBeenLastCalledWith('ABCD', 'guest', 'token', 4000, { passive: true });
      expect(outcome).toEqual(negotiationId === 2
        ? { type: 'confirmed' }
        : { type: 'confirmed', promotion: { initiator: false, negotiationId: 3 } });
    }
  });

  it('cancels a pending retry when the guest leaves the table', async () => {
    vi.useFakeTimers();
    vi.mocked(confirmPeerConnected).mockResolvedValue('ambiguous');
    vi.mocked(rejoinRoom).mockRejectedValue(new Error('offline'));
    const controller = new AbortController();
    const result = confirmGuestOpening('ABCD', 'token', progress, controller.signal);
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    await expect(result).resolves.toEqual({ type: 'cancelled' });
    expect(vi.getTimerCount()).toBe(0);
    expect(rejoinRoom).toHaveBeenCalledTimes(1);
  });
});
