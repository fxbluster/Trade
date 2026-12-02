import * as fs from 'node:fs';
import * as path from 'node:path';
import type { KlineCandle } from '@tradeos/shared';
import { runKlineReplay } from '../quant/robustness/klineReplayHarness.js';
import { runWalkForward } from '../quant/robustness/walkForwardRunner.js';
import { runSensitivitySweep } from '../quant/robustness/sensitivitySweep.js';
import { runUpcomersMonteCarlo } from '../quant/robustness/upcomersMonteCarlo.js';
import { runExecutionLatencyAudit } from '../quant/robustness/executionLatencyAudit.js';

type AuditMode = 'wfa' | 'mc' | 'sweep' | 'exec';
const VALID_MODES = new Set<AuditMode>(['wfa', 'mc', 'sweep', 'exec']);

interface CliArgs {
  modes: AuditMode[];
  symbol: string;
  days: number;
}

function parseArgs(argv: string[]): CliArgs {
  let modeRaw = 'wfa,mc,sweep';
  let symbol = 'SOLUSDT';
  let days = 30;

  for (const arg of argv) {
    if (arg.startsWith('--mode=')) {
      modeRaw = arg.slice('--mode='.length);
    } else if (arg.startsWith('--symbol=')) {
      symbol = arg.slice('--symbol='.length).toUpperCase();
    } else if (arg.startsWith('--days=')) {
      days = Number(arg.slice('--days='.length));
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: tsx src/scripts/robustnessCli.ts --mode=wfa,mc,sweep,exec --symbol=SOLUSDT --days=30'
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

  return { modes, symbol, days };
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

function main(): void {
  try {
    const { modes, symbol, days } = parseArgs(process.argv.slice(2));
    const allCandles = loadFixture(symbol);
    const maxBars = Math.min(allCandles.length, days * 96);
    const candles = allCandles.slice(-maxBars);

    const output: Record<string, unknown> = {
      symbol,
      days,
      candleCount: candles.length,
      modes,
    };

    const needsReplay = modes.includes('mc');
    const replay = needsReplay
      ? runKlineReplay({ symbol, candles15m: candles, consensusThreshold: 65 })
      : null;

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

main();
