import * as fs from 'node:fs';
import * as path from 'node:path';
import type { KlineCandle } from '@tradeos/shared';
import { runKlineReplay } from '../quant/robustness/klineReplayHarness.js';
import { runWalkForward } from '../quant/robustness/walkForwardRunner.js';
import { runSensitivitySweep } from '../quant/robustness/sensitivitySweep.js';
import { runUpcomersMonteCarlo } from '../quant/robustness/upcomersMonteCarlo.js';
import { runExecutionLatencyAudit } from '../quant/robustness/executionLatencyAudit.js';
import {
  loadOrFetchFullMatrixDataset,
  type FullMatrixBarExtras,
} from '../quant/robustness/binanceVisionLoader.js';

type AuditMode = 'wfa' | 'mc' | 'sweep' | 'exec';
const VALID_MODES = new Set<AuditMode>(['wfa', 'mc', 'sweep', 'exec']);

interface CliArgs {
  modes: AuditMode[];
  symbol: string;
  days: number;
  fullMatrix: boolean;
  refresh: boolean;
  threshold: number;
  detailedLogs: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let modeRaw = 'wfa,mc,sweep';
  let symbol = 'SOLUSDT';
  let days = 30;
  let fullMatrix = false;
  let refresh = false;
  let threshold = 70;
  let detailedLogs = false;

  for (const arg of argv) {
    if (arg.startsWith('--mode=')) {
      modeRaw = arg.slice('--mode='.length);
    } else if (arg.startsWith('--symbol=')) {
      symbol = arg.slice('--symbol='.length).toUpperCase();
    } else if (arg.startsWith('--days=')) {
      days = Number(arg.slice('--days='.length));
    } else if (arg.startsWith('--threshold=')) {
      threshold = Number(arg.slice('--threshold='.length));
    } else if (arg === '--full-matrix') {
      fullMatrix = true;
    } else if (arg === '--refresh') {
      refresh = true;
    } else if (arg === '--detailed-logs') {
      detailedLogs = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: tsx src/scripts/robustnessCli.ts --mode=wfa,mc,sweep,exec --symbol=SOLUSDT --days=30 [--full-matrix] [--refresh] [--threshold=70]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const modes = modeRaw
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean) as AuditMode[];

  if (modes.length === 0 || modes.some((m) => !VALID_MODES.has(m))) {
    throw new Error(`Invalid --mode value "${modeRaw}". Allowed: wfa, mc, sweep, exec`);
  }

  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(`Invalid --days value "${days}". Must be a positive number.`);
  }

  return { modes, symbol, days, fullMatrix, refresh, threshold, detailedLogs };
}

function loadFixture(symbol: string): KlineCandle[] {
  const filename = `${symbol.toLowerCase()}_15m_sample.json`;
  const fixturePath = path.resolve(
    import.meta.dirname,
    '../quant/robustness/fixtures',
    filename
  );
  if (!fs.existsSync(fixturePath)) {
    throw new Error(`Missing fixture file: ${fixturePath}`);
  }
  return JSON.parse(fs.readFileSync(fixturePath, 'utf-8')) as KlineCandle[];
}

async function main(): Promise<void> {
  try {
    const { modes, symbol, days, fullMatrix, refresh, threshold, detailedLogs } = parseArgs(process.argv.slice(2));
    let candles: KlineCandle[];
    let matrixExtras: Record<string, FullMatrixBarExtras> | undefined;

    if (fullMatrix) {
      const ds = await loadOrFetchFullMatrixDataset({ symbol, days, refresh });
      candles = ds.candles15m;
      matrixExtras = ds.extrasByBarTime;
    } else {
      const allCandles = loadFixture(symbol);
      const maxBars = Math.min(allCandles.length, days * 96);
      candles = allCandles.slice(-maxBars);
    }

    const output: Record<string, unknown> = {
      engine: 'Kronos',
      symbol,
      days,
      fullMatrix,
      threshold,
      candleCount: candles.length,
      modes,
    };

    const needsReplay = modes.includes('mc') || fullMatrix;
    const replay = needsReplay
      ? runKlineReplay({
          symbol,
          candles15m: candles,
          consensusThreshold: fullMatrix ? threshold : 65,
          includeDetailedBarLogs: detailedLogs,
          ...(matrixExtras ? { matrixExtras } : {}),
        })
      : null;

    if (fullMatrix && replay) {
      let detailedLogsPath: string | undefined;
      const { detailedBarLogs, ...cleanAuditSummary } = replay.auditSummary;
      if (detailedLogs && detailedBarLogs) {
        const cacheDir = path.resolve(import.meta.dirname, '../quant/robustness/fixtures/cache');
        fs.mkdirSync(cacheDir, { recursive: true });
        detailedLogsPath = path.join(cacheDir, `kronos_${symbol.toLowerCase()}_${days}d_logs.json`);
        fs.writeFileSync(detailedLogsPath, JSON.stringify(detailedBarLogs, null, 2));
      }

      output.fullMatrixReplay = {
        totalTrades: replay.totalTrades,
        winRate: replay.winRate,
        profitFactor: replay.profitFactor,
        netPnlUsd: replay.netPnlUsd,
        maxDrawdownUsd: replay.maxDrawdownUsd,
        fullMatrixActive: replay.fullMatrixActive,
        vpinBypassed: replay.vpinBypassed,
        auditSummary: cleanAuditSummary,
        ...(detailedLogsPath ? { detailedLogsPath } : {}),
        trades: replay.trades,
      };
    }

    if (modes.includes('wfa')) {
      output.wfa = runWalkForward({ symbol, candles15m: candles });
    }

    if (modes.includes('mc') && replay) {
      output.mc = runUpcomersMonteCarlo({
        trades: replay.trades,
        iterations: 5_000,
        blockDays: 2,
        maxDays: 90,
        seed: 42,
      });
    }

    if (modes.includes('sweep')) {
      output.sweep = runSensitivitySweep({ symbol, candles15m: candles });
    }

    if (modes.includes('exec')) {
      output.exec = runExecutionLatencyAudit([]);
    }

    console.log(JSON.stringify(output, null, 2));
    process.exit(0);
  } catch (err) {
    console.error(`[audit:robustness] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

void main();
