import type { KlineCandle, YolRegimeId } from '@tradeos/shared';
import { calculateADX, calculateEMA } from './indicators.js';
import { computeYangZhangVolatility } from './factors/macroRegimeFactor.js';
import type { SettingsRepo } from '../db/sqlite.js';

const YZ_WINDOW_BARS = 30;
const YZ_RING_BUFFER_SIZE = 168;
const MIN_WARMUP_CANDLES = 200;
const MIN_PANIC_YZ_SAMPLES = 48;
const NORMAL_CONFIRM_BARS = 3;
const PANIC_EXIT_CONFIRM_BARS = 3;
const PANIC_ENTRY_PERCENTILE = 0.9;
const PANIC_EXIT_PERCENTILE = 0.75;
const ADX_TREND_THRESHOLD = 22;

const SETTING_ACTIVE_YOL = 'active_yol';
const SETTING_PENDING_YOL = 'pending_yol';
const SETTING_CONSECUTIVE_BARS = 'consecutive_bars';

const VALID_YOL_REGIMES = new Set<YolRegimeId>([
  'YOL_1_BULL',
  'YOL_2_BEAR',
  'YOL_3_CHOP',
  'YOL_4_PANIC',
]);

function isValidYol(value: unknown): value is YolRegimeId {
  return typeof value === 'string' && VALID_YOL_REGIMES.has(value as YolRegimeId);
}

export interface RegimeIndicatorsSnapshot {
  adx: number | null;
  ema50: number | null;
  ema200: number | null;
  yzPercentile: number | null;
}

export interface RegimeDetectorState {
  activeYol: YolRegimeId;
  pendingYol: YolRegimeId | null;
  consecutiveBars: number;
  requiredBars: number;
  yzBufferSize: number;
  indicators: RegimeIndicatorsSnapshot;
}

export interface RegimeTransitionResult {
  transitioned: boolean;
  fromYol: YolRegimeId;
  toYol: YolRegimeId;
  pendingYol: YolRegimeId | null;
}

export type RegimeSettingsStore = Pick<SettingsRepo, 'get' | 'set'>;

/**
 * 1h BTCUSDT anchor regime detector with 3-bar hysteresis for normal regimes
 * and 1-bar entry / 3-bar (< 0.75) exit hysteresis for YOL_4_PANIC.
 */
export class RegimeDetectorService {
  private activeYol: YolRegimeId = 'YOL_3_CHOP';
  private pendingYol: YolRegimeId | null = null;
  private consecutiveBars = 0;
  private hasPersistedActiveYol = false;

  private yzRingBuffer: number[] = [];
  private yzHead = 0;

  private lastIndicators: RegimeIndicatorsSnapshot = {
    adx: null,
    ema50: null,
    ema200: null,
    yzPercentile: null,
  };

  constructor(private readonly settingsRepo?: RegimeSettingsStore) {
    this.loadPersistedState();
  }

  private loadPersistedState(): void {
    if (!this.settingsRepo) return;

    const savedActive = this.settingsRepo.get<unknown>(SETTING_ACTIVE_YOL);
    if (isValidYol(savedActive)) {
      this.activeYol = savedActive;
      this.hasPersistedActiveYol = true;
    }

    const savedPending = this.settingsRepo.get<unknown>(SETTING_PENDING_YOL);
    if (isValidYol(savedPending)) {
      this.pendingYol = savedPending;
    } else {
      this.pendingYol = null;
    }

    const savedBars = this.settingsRepo.get<unknown>(SETTING_CONSECUTIVE_BARS);
    if (typeof savedBars === 'number' && Number.isFinite(savedBars) && savedBars >= 0) {
      this.consecutiveBars = Math.floor(savedBars);
    } else {
      this.consecutiveBars = 0;
    }
  }

  private persistState(): void {
    if (!this.settingsRepo) return;
    this.settingsRepo.set(SETTING_ACTIVE_YOL, this.activeYol);
    this.settingsRepo.set(SETTING_PENDING_YOL, this.pendingYol);
    this.settingsRepo.set(SETTING_CONSECUTIVE_BARS, this.consecutiveBars);
  }

  private pushYangZhang(yzVol: number): void {
    if (!(yzVol > 0) || !Number.isFinite(yzVol)) return;
    if (this.yzRingBuffer.length < YZ_RING_BUFFER_SIZE) {
      this.yzRingBuffer.push(yzVol);
    } else {
      this.yzRingBuffer[this.yzHead] = yzVol;
      this.yzHead = (this.yzHead + 1) % YZ_RING_BUFFER_SIZE;
    }
  }

  private computeYzPercentile(yzVol: number): number | null {
    if (this.yzRingBuffer.length < 2) return null;
    if (!(yzVol > 0) || !Number.isFinite(yzVol)) return 0;
    let leCount = 0;
    for (const v of this.yzRingBuffer) {
      if (v <= yzVol) leCount++;
    }
    return leCount / this.yzRingBuffer.length;
  }

  private computeIndicators(candles1h: KlineCandle[], currentYzVol: number): RegimeIndicatorsSnapshot {
    const closes = candles1h.map((c) => c.close);
    const ema200 = closes.length >= 200 ? calculateEMA(closes, 200) : null;
    const ema50 = closes.length >= 50 ? calculateEMA(closes, 50) : null;
    const adx = candles1h.length >= 28 ? (calculateADX(candles1h, 14)?.adx ?? null) : null;
    const yzPercentile = this.computeYzPercentile(currentYzVol);
    return { adx, ema50, ema200, yzPercentile };
  }

  private classifyNormalRegime(
    candles1h: KlineCandle[],
    indicators: RegimeIndicatorsSnapshot
  ): YolRegimeId {
    if (
      candles1h.length < MIN_WARMUP_CANDLES ||
      indicators.ema200 === null ||
      indicators.ema50 === null ||
      indicators.adx === null
    ) {
      return 'YOL_3_CHOP';
    }

    const close = candles1h[candles1h.length - 1]!.close;
    const { adx, ema50, ema200 } = indicators;

    if (adx >= ADX_TREND_THRESHOLD) {
      if (close > ema200 && ema50 >= ema200) {
        return 'YOL_1_BULL';
      }
      if (close < ema200 && ema50 <= ema200) {
        return 'YOL_2_BEAR';
      }
    }

    return 'YOL_3_CHOP';
  }

  /**
   * Bootstraps the 1h-only 168-bar Yang-Zhang ring buffer from sliding 30-bar
   * windows across up to 198 closed 1h candles.
   */
  public warmup(candles1h: KlineCandle[]): void {
    this.yzRingBuffer = [];
    this.yzHead = 0;

    const history = candles1h.slice(-198);
    let lastYzVol = 0;

    if (history.length >= YZ_WINDOW_BARS) {
      for (let end = YZ_WINDOW_BARS; end <= history.length; end++) {
        const window = history.slice(end - YZ_WINDOW_BARS, end);
        const yzVol = computeYangZhangVolatility(window);
        if (yzVol > 0 && Number.isFinite(yzVol)) {
          this.pushYangZhang(yzVol);
          lastYzVol = yzVol;
        }
      }
    }

    this.lastIndicators = this.computeIndicators(candles1h, lastYzVol);

    if (candles1h.length < MIN_WARMUP_CANDLES && !this.hasPersistedActiveYol) {
      this.activeYol = 'YOL_3_CHOP';
      this.pendingYol = null;
      this.consecutiveBars = 0;
      this.persistState();
    }
  }

  /**
   * Evaluates a newly closed 1h candle and updates hysteresis state.
   */
  public onClosedCandle(
    candle1h: KlineCandle,
    candles1h: KlineCandle[]
  ): RegimeTransitionResult {
    const series =
      candles1h.length === 0 || candles1h[candles1h.length - 1]!.time !== candle1h.time
        ? [...candles1h, candle1h]
        : candles1h;

    const yzWindow = series.slice(-YZ_WINDOW_BARS);
    const yzVol = yzWindow.length >= YZ_WINDOW_BARS ? computeYangZhangVolatility(yzWindow) : 0;
    if (yzVol > 0 && Number.isFinite(yzVol)) {
      this.pushYangZhang(yzVol);
    }

    const indicators = this.computeIndicators(series, yzVol);
    this.lastIndicators = indicators;

    const fromYol = this.activeYol;
    const canEvaluatePanic = this.yzRingBuffer.length >= MIN_PANIC_YZ_SAMPLES;

    // 1. Panic exit hysteresis: stays in YOL_4_PANIC until 3 consecutive bars with yzPercentile < 0.75
    if (this.activeYol === 'YOL_4_PANIC') {
      if (indicators.yzPercentile !== null && indicators.yzPercentile < PANIC_EXIT_PERCENTILE) {
        const targetRegime = this.classifyNormalRegime(series, indicators);
        this.pendingYol = targetRegime;
        this.consecutiveBars += 1;

        if (this.consecutiveBars >= PANIC_EXIT_CONFIRM_BARS) {
          this.activeYol = targetRegime;
          this.pendingYol = null;
          this.consecutiveBars = 0;
          this.persistState();
          return {
            transitioned: true,
            fromYol,
            toYol: this.activeYol,
            pendingYol: null,
          };
        }

        this.persistState();
        return {
          transitioned: false,
          fromYol,
          toYol: this.activeYol,
          pendingYol: this.pendingYol,
        };
      }

      // Still elevated volatility: reset any exit streak
      this.pendingYol = null;
      this.consecutiveBars = 0;
      this.persistState();
      return {
        transitioned: false,
        fromYol,
        toYol: this.activeYol,
        pendingYol: null,
      };
    }

    // 2. Panic 1-bar entry override (only when >= 48 1h Yang-Zhang samples exist)
    if (
      canEvaluatePanic &&
      indicators.yzPercentile !== null &&
      indicators.yzPercentile >= PANIC_ENTRY_PERCENTILE
    ) {
      this.activeYol = 'YOL_4_PANIC';
      this.pendingYol = null;
      this.consecutiveBars = 0;
      this.persistState();
      return {
        transitioned: true,
        fromYol,
        toYol: 'YOL_4_PANIC',
        pendingYol: null,
      };
    }

    // 3. Normal 3-bar confirmation for YOL_1_BULL / YOL_2_BEAR / YOL_3_CHOP
    const classified = this.classifyNormalRegime(series, indicators);

    if (classified === this.activeYol) {
      this.pendingYol = null;
      this.consecutiveBars = 0;
      this.persistState();
      return {
        transitioned: false,
        fromYol,
        toYol: this.activeYol,
        pendingYol: null,
      };
    }

    if (this.pendingYol === classified) {
      this.consecutiveBars += 1;
    } else {
      this.pendingYol = classified;
      this.consecutiveBars = 1;
    }

    if (this.consecutiveBars >= NORMAL_CONFIRM_BARS) {
      this.activeYol = classified;
      this.pendingYol = null;
      this.consecutiveBars = 0;
      this.persistState();
      return {
        transitioned: true,
        fromYol,
        toYol: this.activeYol,
        pendingYol: null,
      };
    }

    this.persistState();
    return {
      transitioned: false,
      fromYol,
      toYol: this.activeYol,
      pendingYol: this.pendingYol,
    };
  }

  public getState(): RegimeDetectorState {
    return {
      activeYol: this.activeYol,
      pendingYol: this.pendingYol,
      consecutiveBars: this.consecutiveBars,
      requiredBars:
        this.activeYol === 'YOL_4_PANIC' ? PANIC_EXIT_CONFIRM_BARS : NORMAL_CONFIRM_BARS,
      yzBufferSize: this.yzRingBuffer.length,
      indicators: { ...this.lastIndicators },
    };
  }

  public setActiveYol(yol: YolRegimeId): void {
    this.activeYol = yol;
    this.pendingYol = null;
    this.consecutiveBars = 0;
    this.hasPersistedActiveYol = true;
    this.persistState();
  }

  public clearPending(): void {
    this.pendingYol = null;
    this.consecutiveBars = 0;
    this.persistState();
  }
}
