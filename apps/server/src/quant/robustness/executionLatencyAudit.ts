import type { TradeSide } from '@tradeos/shared';

export interface ExecutionSample {
  symbol: string;
  anchorMarkPrice: number;
  fillPrice: number;
  side: TradeSide;
  rttMs: number;
}

export interface ExecutionLatencyAuditReport {
  sampleCount: number;
  rttP50Ms: number;
  rttP95Ms: number;
  rttP99Ms: number;
  avgSlippageBps: number;
  p95SlippageBps: number;
  passed: boolean;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

/**
 * Audits BinanceClient REST RTT distribution and realized chase slippage (bps).
 */
export function runExecutionLatencyAudit(
  samples: ExecutionSample[],
  maxP95RttMs: number = 500,
  maxAvgSlippageBps: number = 15
): ExecutionLatencyAuditReport {
  if (samples.length === 0) {
    return {
      sampleCount: 0,
      rttP50Ms: 0,
      rttP95Ms: 0,
      rttP99Ms: 0,
      avgSlippageBps: 0,
      p95SlippageBps: 0,
      passed: true,
    };
  }

  const rtts = samples.map((s) => Math.max(0, s.rttMs)).sort((a, b) => a - b);
  const slippages = samples
    .map((s) => {
      if (s.anchorMarkPrice <= 0) return 0;
      const diff =
        s.side === 'BUY' ? s.fillPrice - s.anchorMarkPrice : s.anchorMarkPrice - s.fillPrice;
      return (diff / s.anchorMarkPrice) * 10_000;
    })
    .sort((a, b) => a - b);

  const avgSlippageBps =
    slippages.reduce((acc, v) => acc + v, 0) / slippages.length;
  const rttP50Ms = Number(percentile(rtts, 50).toFixed(2));
  const rttP95Ms = Number(percentile(rtts, 95).toFixed(2));
  const rttP99Ms = Number(percentile(rtts, 99).toFixed(2));
  const p95SlippageBps = Number(percentile(slippages, 95).toFixed(2));

  return {
    sampleCount: samples.length,
    rttP50Ms,
    rttP95Ms,
    rttP99Ms,
    avgSlippageBps: Number(avgSlippageBps.toFixed(2)),
    p95SlippageBps,
    passed: rttP95Ms <= maxP95RttMs && avgSlippageBps <= maxAvgSlippageBps,
  };
}
