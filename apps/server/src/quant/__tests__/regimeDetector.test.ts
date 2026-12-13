import { describe, it, expect } from 'vitest';
import type { KlineCandle, YolRegimeId } from '@tradeos/shared';
import { RegimeDetectorService, type RegimeSettingsStore } from '../regimeDetector.js';

class InMemorySettingsRepo implements RegimeSettingsStore {
  private store = new Map<string, string>();

  get<T = unknown>(key: string): T | null {
    const raw = this.store.get(key);
    if (raw === undefined) return null;
    return JSON.parse(raw) as T;
  }

  set<T = unknown>(key: string, value: T): void {
    this.store.set(key, JSON.stringify(value));
  }
}

const HOUR_MS = 3_600_000;

function makeCandle(
  time: number,
  open: number,
  high: number,
  low: number,
  close: number
): KlineCandle {
  return { time, open, high, low, close, volume: 1000 };
}

/**
 * Generates oscillating chop candles with ~1.2% bar range so ADX stays < 22
 * and Yang-Zhang baseline volatility is well-defined.
 */
function generateChopCandles(
  count: number,
  startPrice = 100,
  startTime = 1_700_000_000_000,
  rangePct = 0.012
): KlineCandle[] {
  const candles: KlineCandle[] = [];
  let prevClose = startPrice;
  for (let i = 0; i < count; i++) {
    const wave = i % 2 === 0 ? 1 : -1;
    const open = prevClose;
    const close = startPrice + wave * startPrice * 0.002;
    const high = Math.max(open, close) * (1 + rangePct * 0.5);
    const low = Math.min(open, close) * (1 - rangePct * 0.5);
    candles.push(makeCandle(startTime + i * HOUR_MS, open, high, low, close));
    prevClose = close;
  }
  return candles;
}

/**
 * Appends steady directional candles with controlled low-to-moderate range
 * so ADX >= 22 and EMA50/EMA200 align without triggering Yang-Zhang panic.
 */
function appendTrendCandles(
  base: KlineCandle[],
  count: number,
  stepPct: number,
  rangePct = 0.004
): KlineCandle[] {
  const result = [...base];
  let last = result[result.length - 1]!;
  for (let i = 1; i <= count; i++) {
    const open = last.close;
    const close = open * (1 + stepPct);
    const high = Math.max(open, close) * (1 + rangePct * 0.5);
    const low = Math.min(open, close) * (1 - rangePct * 0.5);
    const next = makeCandle(last.time + HOUR_MS, open, high, low, close);
    result.push(next);
    last = next;
  }
  return result;
}

describe('RegimeDetectorService', () => {
  it('defaults to YOL_3_CHOP when < 200 warmup candles are provided', () => {
    const repo = new InMemorySettingsRepo();
    const detector = new RegimeDetectorService(repo);
    const shortHistory = generateChopCandles(150);

    detector.warmup(shortHistory);
    const state = detector.getState();

    expect(state.activeYol).toBe('YOL_3_CHOP');
    expect(state.pendingYol).toBeNull();
    expect(state.consecutiveBars).toBe(0);
    expect(state.indicators.ema200).toBeNull();

    // Even a strong move on bar 151 stays YOL_3_CHOP while < 200 candles
    const extended = appendTrendCandles(shortHistory, 1, 0.01);
    const res = detector.onClosedCandle(extended[extended.length - 1]!, extended);
    expect(res.transitioned).toBe(false);
    expect(res.toYol).toBe('YOL_3_CHOP');
  });

  it('never triggers YOL_4_PANIC when Yang-Zhang buffer has < 48 bars', () => {
    const repo = new InMemorySettingsRepo();
    const detector = new RegimeDetectorService(repo);

    // 60 candles -> 31 sliding 30-bar windows (< 48 YZ samples)
    const base = generateChopCandles(60, 100, 1_700_000_000_000, 0.005);
    detector.warmup(base);
    expect(detector.getState().yzBufferSize).toBeLessThan(48);

    // Inject extreme volatility spike (yzPercentile = 1.0)
    const last = base[base.length - 1]!;
    const panicCandle = makeCandle(
      last.time + HOUR_MS,
      last.close * 0.97,
      last.close * 1.08,
      last.close * 0.90,
      last.close * 0.93
    );
    const series = [...base, panicCandle];
    const res = detector.onClosedCandle(panicCandle, series);

    expect(detector.getState().yzBufferSize).toBeLessThan(48);
    expect(detector.getState().indicators.yzPercentile).toBe(1);
    expect(res.toYol).not.toBe('YOL_4_PANIC');
    expect(res.transitioned).toBe(false);
  });

  it('requires 3 consecutive 1h bars for YOL_1_BULL and resets streak if classification breaks', () => {
    const repo = new InMemorySettingsRepo();
    const detector = new RegimeDetectorService(repo);

    // Warmup with 220 chop candles, then build enough bull bars so EMA50 > EMA200 and ADX >= 22
    const chop = generateChopCandles(220, 100, 1_700_000_000_000, 0.015);
    // Warmup only on chop so detector starts in YOL_3_CHOP
    detector.warmup(chop);
    expect(detector.getState().activeYol).toBe('YOL_3_CHOP');

    // Build a bull series up to the point where EMA50 >= EMA200 & ADX >= 22
    // Feed bars one by one until first bull classification appears
    const fullBull = appendTrendCandles(chop, 60, 0.005, 0.004);
    let series = chop.slice();
    let firstBullIdx = -1;

    for (let i = chop.length; i < fullBull.length; i++) {
      const candle = fullBull[i]!;
      series = [...series, candle];
      const res = detector.onClosedCandle(candle, series);
      if (res.pendingYol === 'YOL_1_BULL' && firstBullIdx === -1) {
        firstBullIdx = i;
        expect(res.transitioned).toBe(false);
        expect(detector.getState().consecutiveBars).toBe(1);
        break;
      }
    }
    expect(firstBullIdx).toBeGreaterThan(-1);

    // Bar 2 of bull streak
    const bar2 = fullBull[firstBullIdx + 1]!;
    series = [...series, bar2];
    const res2 = detector.onClosedCandle(bar2, series);
    expect(res2.transitioned).toBe(false);
    expect(res2.pendingYol).toBe('YOL_1_BULL');
    expect(detector.getState().consecutiveBars).toBe(2);

    // Force a chop/reversion bar by setting activeYol? No, test streak break by
    // resetting via a sharp drop below EMA200 (or testing consecutiveBars reset on revert).
    // Let's test streak break cleanly: create a candle that drops below ema200 -> YOL_3_CHOP (since ema50 > ema200)
    const ema200 = detector.getState().indicators.ema200!;
    const lastBar = series[series.length - 1]!;
    const revertCandle = makeCandle(
      lastBar.time + HOUR_MS,
      lastBar.close,
      lastBar.close * 1.001,
      ema200 * 0.99,
      ema200 * 0.995
    );
    const revertedSeries = [...series, revertCandle];
    const resBreak = detector.onClosedCandle(revertCandle, revertedSeries);
    expect(resBreak.transitioned).toBe(false);
    expect(resBreak.pendingYol).toBeNull();
    expect(detector.getState().consecutiveBars).toBe(0);

    // Now feed 3 consecutive bull bars from `series` (continuing the bull trend)
    let bullSeries = series;
    // First clear any lingering state by continuing from `revertedSeries`?
    // Actually let's use a fresh detector from `series` (at bar 2) -> bar 3 transitions!
    const bar3 = fullBull[firstBullIdx + 2]!;
    bullSeries = [...series, bar3];
    // Re-run on a fresh detector? No, on the SAME detector, feed 3 bull bars after the break:
    // After revertCandle, ema50 > ema200 still holds, so closing back above ema200 resumes YOL_1_BULL
    let transitionedToBull = false;
    let bullStreak = 0;
    let lastCandle = revertCandle;
    let s = revertedSeries;
    for (let k = 0; k < 5; k++) {
      const open = k === 0 ? lastBar.close : lastCandle.close;
      const close = Math.max(open, lastBar.close) * 1.005;
      const next = makeCandle(
        lastCandle.time + HOUR_MS,
        open,
        close * 1.002,
        open * 0.998,
        close
      );
      s = [...s, next];
      lastCandle = next;
      const r = detector.onClosedCandle(next, s);
      if (r.transitioned) {
        expect(r.fromYol).toBe('YOL_3_CHOP');
        expect(r.toYol).toBe('YOL_1_BULL');
        expect(bullStreak).toBe(2); // 3rd consecutive bar
        transitionedToBull = true;
        break;
      }
      if (r.pendingYol === 'YOL_1_BULL') {
        bullStreak = detector.getState().consecutiveBars;
      }
    }
    expect(transitionedToBull).toBe(true);
  });

  it('requires 3 consecutive 1h bars for YOL_2_BEAR transition', () => {
    const repo = new InMemorySettingsRepo();
    const detector = new RegimeDetectorService(repo);

    const chop = generateChopCandles(220, 100, 1_700_000_000_000, 0.015);
    detector.warmup(chop);

    const fullBear = appendTrendCandles(chop, 60, -0.005, 0.004);
    let series = chop.slice();
    let transitioned = false;
    let seenBars = 0;

    for (let i = chop.length; i < fullBear.length; i++) {
      const candle = fullBear[i]!;
      series = [...series, candle];
      const res = detector.onClosedCandle(candle, series);
      if (res.pendingYol === 'YOL_2_BEAR') {
        seenBars++;
        expect(res.transitioned).toBe(false);
      } else if (res.transitioned) {
        expect(res.fromYol).toBe('YOL_3_CHOP');
        expect(res.toYol).toBe('YOL_2_BEAR');
        expect(seenBars).toBe(2);
        transitioned = true;
        break;
      }
    }

    expect(transitioned).toBe(true);
    expect(detector.getState().activeYol).toBe('YOL_2_BEAR');
  });

  it('enters YOL_4_PANIC in 1 bar at yzPercentile >= 0.90 and exits only after 3 consecutive bars < 0.75', () => {
    const repo = new InMemorySettingsRepo();
    const detector = new RegimeDetectorService(repo);

    // 220 candles: first 150 have 2% range, last 70 have 0.6% range -> 168-bar YZ buffer has >= 48 bars
    // and current YZ is near the bottom, so a spike jumps >= 0.90 immediately,
    // and once the 30-bar window rolls past the spike, calm bars fall < 0.75.
    const highVol = generateChopCandles(150, 100, 1_700_000_000_000, 0.025);
    const calmStart = highVol[highVol.length - 1]!.time + HOUR_MS;
    const calm = generateChopCandles(70, 100, calmStart, 0.005);
    const warmupSeries = [...highVol, ...calm];

    detector.warmup(warmupSeries);
    expect(detector.getState().yzBufferSize).toBe(168);

    // 1-bar panic entry
    const last = warmupSeries[warmupSeries.length - 1]!;
    const panicBar = makeCandle(
      last.time + HOUR_MS,
      last.close * 0.94,
      last.close * 1.12,
      last.close * 0.88,
      last.close * 0.91
    );
    let series = [...warmupSeries, panicBar];
    const enterRes = detector.onClosedCandle(panicBar, series);

    expect(enterRes.transitioned).toBe(true);
    expect(enterRes.fromYol).toBe('YOL_3_CHOP');
    expect(enterRes.toYol).toBe('YOL_4_PANIC');
    expect(detector.getState().activeYol).toBe('YOL_4_PANIC');

    // Feed calm bars until 30-bar YZ window drops below 0.75 percentile;
    // verify it stays in YOL_4_PANIC for 2 bars < 0.75 and exits on the 3rd.
    let calmBarsBelow75 = 0;
    let exited = false;
    for (let i = 0; i < 40; i++) {
      const prev = series[series.length - 1]!;
      const next = makeCandle(
        prev.time + HOUR_MS,
        prev.close,
        prev.close * 1.002,
        prev.close * 0.998,
        prev.close * (i % 2 === 0 ? 1.0005 : 0.9995)
      );
      series = [...series, next];
      const res = detector.onClosedCandle(next, series);
      const pct = detector.getState().indicators.yzPercentile;
      if (pct !== null && pct < 0.75) {
        calmBarsBelow75++;
        if (calmBarsBelow75 < 3) {
          expect(res.transitioned).toBe(false);
          expect(detector.getState().activeYol).toBe('YOL_4_PANIC');
          expect(detector.getState().consecutiveBars).toBe(calmBarsBelow75);
        } else {
          expect(res.transitioned).toBe(true);
          expect(res.fromYol).toBe('YOL_4_PANIC');
          expect(res.toYol).not.toBe('YOL_4_PANIC');
          exited = true;
          break;
        }
      }
    }

    expect(exited).toBe(true);
  });

  it('persists active_yol, pending_yol, consecutive_bars via SettingsRepo and supports setActiveYol / clearPending', () => {
    const repo = new InMemorySettingsRepo();
    const detector1 = new RegimeDetectorService(repo);
    detector1.setActiveYol('YOL_1_BULL');

    expect(repo.get<YolRegimeId>('active_yol')).toBe('YOL_1_BULL');
    expect(repo.get<YolRegimeId | null>('pending_yol')).toBeNull();
    expect(repo.get<number>('consecutive_bars')).toBe(0);

    // Simulate pending state persisted in repo
    repo.set('pending_yol', 'YOL_2_BEAR');
    repo.set('consecutive_bars', 2);

    const detector2 = new RegimeDetectorService(repo);
    expect(detector2.getState().activeYol).toBe('YOL_1_BULL');
    expect(detector2.getState().pendingYol).toBe('YOL_2_BEAR');
    expect(detector2.getState().consecutiveBars).toBe(2);

    detector2.clearPending();
    expect(detector2.getState().pendingYol).toBeNull();
    expect(detector2.getState().consecutiveBars).toBe(0);
    expect(repo.get<YolRegimeId | null>('pending_yol')).toBeNull();
    expect(repo.get<number>('consecutive_bars')).toBe(0);
  });
});
