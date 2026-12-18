import { describe, it, expect } from 'vitest';
import { clampSlugBounds } from '@tradeos/shared';

describe('SlugConfig bounds', () => {
  it('clamps marginAllocationPct (5..15), riskPct (0.25..0.50), maxDailyTrades (10..30), leverage=10', () => {
    const out = clampSlugBounds({
      marginAllocationPct: 25,
      riskPct: 0.1,
      maxDailyTrades: 50,
      leverage: 20,
    });
    expect(out).toEqual({
      marginAllocationPct: 15,
      riskPct: 0.25,
      maxDailyTrades: 30,
      leverage: 10,
    });
  });
});
