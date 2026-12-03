import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { KlineCandle } from '@tradeos/shared';
import {
  runKlineReplay,
  resolveIntraBarExit,
  computeReplaySlTpLevels,
} from '../robustness/klineReplayHarness.js';
import { runWalkForward } from '../robustness/walkForwardRunner.js';
import { runSensitivitySweep } from '../robustness/sensitivitySweep.js';
import { runUpcomersMonteCarlo, mulberry32 } from '../robustness/upcomersMonteCarlo.js';
import { runExecutionLatencyAudit } from '../robustness/executionLatencyAudit.js';

function loadSolFixture(): KlineCandle[] {
  const fixturePath = path.resolve(
    import.meta.dirname,
    '../robustness/fixtures/solusdt_15m_sample.json'
  );
  const raw = fs.readFileSync(fixturePath, 'utf-8');
  return JSON.parse(raw) as KlineCandle[];
}

describe('Task 5: Offline Robustness & Upcomers $50K Monte Carlo Harness', () => {
  it('resolveIntraBarExit enforces SL-first tie-break when a single bar hits both SL and TP1', () => {
    const bar: KlineCandle = {
      time: 1_700_000_000_000,
      open: 100,
      high: 103, // hits TP1 at 102
      low: 98,   // hits SL at 99
      close: 101,
      volume: 1000,
    };

    const resLong = resolveIntraBarExit({
      side: 'BUY',
      bar,
      stopLoss: 99,
      tp1: 102,
      tp2: 105,
    });
    expect(resLong.hit).toBe(true);
    expect(resLong.exitReason).toBe('STOP_LOSS');
    expect(resLong.exitPrice).toBe(99);

    const resShort = resolveIntraBarExit({
      side: 'SELL',
      bar,
      stopLoss: 101.5,
      tp1: 98.5,
      tp2: 96,
    });
    expect(resShort.hit).toBe(true);
    expect(resShort.exitReason).toBe('STOP_LOSS');
    expect(resShort.exitPrice).toBe(101.5);
  });

  it('computeReplaySlTpLevels matches AutoPilotManager 1.0% SL floor and TP1/TP2 geometry', () => {
    const levels = computeReplaySlTpLevels({
      anchorPrice: 100,
      side: 'BUY',
      atr: 0.4, // low vol (< 0.6% of price)
      leverage: 10,
    });
    expect(levels.stopLoss).toBeCloseTo(99.0, 2);
    expect(levels.tp1).toBeGreaterThanOrEqual(100.75);
    expect(levels.tp2).toBeGreaterThanOrEqual(102.2);
  });

  it('runKlineReplay bypasses VPIN gating and runs deterministically on fixture', () => {
    const candles15m = loadSolFixture().slice(0, 400);
    const result = runKlineReplay({
      symbol: 'SOLUSDT',
      candles15m,
      consensusThreshold: 60,
    });
    expect(result.vpinBypassed).toBe(true);
    expect(result.slFirstTieBreakEnforced).toBe(true);
    expect(result.symbol).toBe('SOLUSDT');
    expect(Number.isFinite(result.netPnlUsd)).toBe(true);
    expect(Number.isFinite(result.profitFactor)).toBe(true);
  });

  it('runUpcomersMonteCarlo detects intra-day -$1,250 breach even when day ends net positive, and emits lowSampleWarning < 30 days', () => {
    // 1 UTC day with 3 trades: -$700, -$700 (breaches -$1,250 intra-day!), +$1,500 (+$100 net day)
    const dayBase = Date.UTC(2026, 0, 1, 10, 0, 0);
    const trades = [
      { pnlUsd: -700, exitTime: dayBase },
      { pnlUsd: -700, exitTime: dayBase + 60_000 },
      { pnlUsd: 1500, exitTime: dayBase + 120_000 },
    ];

    const mc = runUpcomersMonteCarlo({
      trades,
      iterations: 200,
      blockDays: 2,
      maxDays: 10,
      seed: 42,
    });

    expect(mc.lowSampleWarning).toBe(true);
    expect(mc.tradingDaysInPool).toBe(1);
    expect(mc.pFailDaily).toBeCloseTo(1.0, 4);
    expect(mc.pPass).toBe(0);

    // Verify deterministic mulberry32(42)
    const r1 = mulberry32(42)();
    const r2 = mulberry32(42)();
    expect(r1).toBe(r2);
  });

  it('runWalkForward and runSensitivitySweep run deterministically on solusdt_15m_sample.json', () => {
    const candles15m = loadSolFixture();
    const wfa1 = runWalkForward({
      symbol: 'SOLUSDT',
      candles15m,
      isDays: 14,
      oosDays: 7,
      stepDays: 7,
    });
    const wfa2 = runWalkForward({
      symbol: 'SOLUSDT',
      candles15m,
      isDays: 14,
      oosDays: 7,
      stepDays: 7,
    });
    expect(wfa1.insufficientHistory).toBe(false);
    expect(wfa1.windows.length).toBeGreaterThanOrEqual(1);
    expect(wfa1.oosProfitFactor).toBe(wfa2.oosProfitFactor);

    const sweep = runSensitivitySweep({
      symbol: 'SOLUSDT',
      candles15m: candles15m.slice(0, 960),
    });
    expect(sweep.cells.length).toBe(5 + 5 + 4 + 4);
  });

  it('runExecutionLatencyAudit computes RTT percentiles and slippage bps', () => {
    const report = runExecutionLatencyAudit([
      { symbol: 'SOLUSDT', anchorMarkPrice: 100, fillPrice: 100.05, side: 'BUY', rttMs: 40 },
      { symbol: 'SOLUSDT', anchorMarkPrice: 100, fillPrice: 99.98, side: 'SELL', rttMs: 120 },
    ]);
    expect(report.sampleCount).toBe(2);
    expect(report.rttP95Ms).toBe(120);
    expect(report.avgSlippageBps).toBeCloseTo(3.5, 1);
  });

  it('parses Binance Vision bookDepth CSV and runs Full-Matrix 8-pillar replay with VPIN active', async () => {
    const { parseBookDepthCsv, convertBookDepthToLevels } = await import(
      '../robustness/binanceVisionLoader.js'
    );
    const csv = [
      'timestamp,percentage,depth,notional',
      '2026-12-01 00:00:02,-1.00,200,14000',
      '2026-12-01 00:00:02,-0.20,50,3500',
      '2026-12-01 00:00:02,0.20,40,2800',
      '2026-12-01 00:00:02,1.00,180,12600',
    ].join('\n');
    const snaps = parseBookDepthCsv(csv);
    expect(snaps.length).toBe(1);
    const { bids, asks } = convertBookDepthToLevels(snaps[0]!, 100);
    expect(bids.length).toBe(2);
    expect(asks.length).toBe(2);
    expect(bids[0]![1]).toBe(50);
    expect(bids[1]![1]).toBe(150);

    const sample = loadSolFixture().slice(0, 80);
    const matrixExtras: Record<string, any> = {};
    for (const c of sample) {
      const t = c.time > 1e11 ? c.time : c.time * 1000;
      matrixExtras[String(t)] = {
        barTimeMs: t,
        slices1m: [{ t, p: c.close, buyQty: 100, sellQty: 80 }],
        bids,
        asks,
        fundingRate: 0.0001,
      };
    }
    const res = runKlineReplay({
      symbol: 'SOLUSDT',
      candles15m: sample,
      includeDetailedBarLogs: true,
      matrixExtras,
    });
    expect(res.fullMatrixActive).toBe(true);
    expect(res.vpinBypassed).toBe(false);
    expect(res.auditSummary.totalBarsEvaluated).toBeGreaterThan(0);
    expect(Array.isArray(res.auditSummary.pillarScorecard)).toBe(true);
    expect(Array.isArray(res.auditSummary.missedBigMoves)).toBe(true);
    expect(res.auditSummary.detailedBarLogs?.length).toBe(
      res.auditSummary.totalBarsEvaluated
    );
  });
});
