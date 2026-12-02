import {
  UPCOMERS_1STEP_50K_DEFAULT,
  type UpcomersChallengeConfig,
} from '@tradeos/shared';
import { calculateUpcomersTrailingFloors } from '../propFirmRiskGuard.js';

export interface MonteCarloTradeInput {
  pnlUsd: number;
  exitTime: number;
}

export interface UpcomersMonteCarloConfig {
  trades: MonteCarloTradeInput[];
  iterations?: number;
  blockDays?: number;
  maxDays?: number;
  seed?: number;
  challengeConfig?: UpcomersChallengeConfig;
}

export interface UpcomersMonteCarloResult {
  iterations: number;
  seed: number;
  tradingDaysInPool: number;
  lowSampleWarning: boolean;
  pPass: number;
  pFailDaily: number;
  pFailTrailing: number;
  pTimeout: number;
  maxDrawdownP95Usd: number;
}

/**
 * Deterministic 32-bit PRNG (mulberry32).
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function toUtcDayKey(ts: number): string {
  const ms = ts > 1e11 ? ts : ts * 1000;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * 2-day block-bootstrapped Monte Carlo simulator stepping trade-by-trade intra-day
 * against Upcomers $50K 1-Step rules.
 */
export function runUpcomersMonteCarlo(
  config: UpcomersMonteCarloConfig
): UpcomersMonteCarloResult {
  const {
    trades,
    iterations = 5_000,
    blockDays = 2,
    maxDays = 90,
    seed = 42,
    challengeConfig = UPCOMERS_1STEP_50K_DEFAULT,
  } = config;

  const dayMap = new Map<string, number[]>();
  const sortedTrades = [...trades].sort((a, b) => a.exitTime - b.exitTime);
  for (const t of sortedTrades) {
    const key = toUtcDayKey(t.exitTime);
    const arr = dayMap.get(key);
    if (arr) {
      arr.push(t.pnlUsd);
    } else {
      dayMap.set(key, [t.pnlUsd]);
    }
  }

  const dayKeys = Array.from(dayMap.keys()).sort();
  const dailyPool: number[][] = dayKeys.map((k) => dayMap.get(k)!);
  const tradingDaysInPool = dailyPool.length;
  const lowSampleWarning = tradingDaysInPool < 30;

  if (tradingDaysInPool === 0 || iterations <= 0) {
    return {
      iterations,
      seed,
      tradingDaysInPool: 0,
      lowSampleWarning: true,
      pPass: 0,
      pFailDaily: 0,
      pFailTrailing: 0,
      pTimeout: 1,
      maxDrawdownP95Usd: 0,
    };
  }

  const rng = mulberry32(seed);
  const passEquityTarget = challengeConfig.accountSizeUsd + challengeConfig.profitTargetUsd;
  const maxDailyLossUsd = challengeConfig.internalDailyHaltUsd;

  let passCount = 0;
  let failDailyCount = 0;
  let failTrailingCount = 0;
  let timeoutCount = 0;
  const maxDrawdowns: number[] = [];

  for (let iter = 0; iter < iterations; iter++) {
    let equity = challengeConfig.accountSizeUsd;
    let hwm = challengeConfig.accountSizeUsd;
    let maxDd = 0;
    let outcome: 'PASS' | 'FAIL_DAILY' | 'FAIL_TRAILING' | 'TIMEOUT' = 'TIMEOUT';

    let simulatedDays = 0;
    while (simulatedDays < maxDays && outcome === 'TIMEOUT') {
      const startDayIdx = Math.floor(rng() * tradingDaysInPool);
      for (let b = 0; b < blockDays && simulatedDays < maxDays && outcome === 'TIMEOUT'; b++) {
        const dayTrades = dailyPool[(startDayIdx + b) % tradingDaysInPool]!;
        const dayStartEquity = equity;
        simulatedDays++;

        for (const pnl of dayTrades) {
          equity += pnl;
          if (equity > hwm) hwm = equity;
          const dd = hwm - equity;
          if (dd > maxDd) maxDd = dd;

          // Intra-day daily loss breach check (before end-of-day netting)
          if (dayStartEquity - equity >= maxDailyLossUsd) {
            outcome = 'FAIL_DAILY';
            break;
          }

          const { internalHaltFloorUsd } = calculateUpcomersTrailingFloors(hwm, challengeConfig);
          if (equity <= internalHaltFloorUsd) {
            outcome = 'FAIL_TRAILING';
            break;
          }

          if (equity >= passEquityTarget) {
            outcome = 'PASS';
            break;
          }
        }
      }
    }

    if (outcome === 'PASS') passCount++;
    else if (outcome === 'FAIL_DAILY') failDailyCount++;
    else if (outcome === 'FAIL_TRAILING') failTrailingCount++;
    else timeoutCount++;

    maxDrawdowns.push(maxDd);
  }

  maxDrawdowns.sort((a, b) => a - b);
  const p95Idx = Math.min(maxDrawdowns.length - 1, Math.floor(maxDrawdowns.length * 0.95));

  return {
    iterations,
    seed,
    tradingDaysInPool,
    lowSampleWarning,
    pPass: Number((passCount / iterations).toFixed(4)),
    pFailDaily: Number((failDailyCount / iterations).toFixed(4)),
    pFailTrailing: Number((failTrailingCount / iterations).toFixed(4)),
    pTimeout: Number((timeoutCount / iterations).toFixed(4)),
    maxDrawdownP95Usd: Number((maxDrawdowns[p95Idx] ?? 0).toFixed(2)),
  };
}
