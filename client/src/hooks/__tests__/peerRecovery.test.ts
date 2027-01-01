import { describe, expect, it } from 'vitest';
import { mergeRetry, newestNegotiation, resolveRejoin } from '../peerRecovery';

describe('negotiation decisions', () => {
  const current = { active: 3, started: 3, completed: 3 };
  const result = { success: true, peerPresent: true, negotiationId: 3, alreadyNegotiating: true };

  it('ignores stale and duplicate ACKs but retries a failed completed channel', () => {
    expect(resolveRejoin(result, current, true, false)).toEqual({ type: 'ignore' });
    expect(resolveRejoin({ ...result, negotiationId: 2 }, current, true, true)).toEqual({ type: 'ignore' });
    expect(resolveRejoin(result, current, true, true)).toEqual({ type: 'retry', failedNegotiationId: 3 });
    expect(resolveRejoin(result, { ...current, completed: 2 }, true, true)).toEqual({ type: 'ignore' });
  });

  it('recovers a missed ACK for a newer matching negotiation', () => {
    const target = { negotiationId: 4, initiator: true };
    expect(resolveRejoin({ ...result, negotiationId: 4 }, current, true, true))
      .toEqual({ type: 'start', target });
    expect(newestNegotiation(null, target)).toEqual(target);
    expect(newestNegotiation({ ...target, negotiationId: null }, target)).toEqual(target);
    expect(newestNegotiation(target, { ...target, negotiationId: 2 })).toEqual(target);
  });

  it('keeps retry metadata scoped to the negotiation that failed', () => {
    const retry = { armedNegotiationId: 4, isRetry: true, failedNegotiationId: 4 };
    expect(mergeRetry({ armedNegotiationId: 4, isRetry: false }, null, retry)).toEqual(retry);
    const fresh = { armedNegotiationId: 5, isRetry: false };
    expect(mergeRetry(fresh, retry)).toEqual(fresh);
  });
});
