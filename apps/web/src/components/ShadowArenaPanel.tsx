import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Award,
  BookOpen,
  CandlestickChart,
  ChevronDown,
  ChevronUp,
  FlaskConical,
  Pause,
  Percent,
  Pin,
  PinOff,
  Play,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import {
  PROPFIRM_PRESETS,
  calculateLiquidationPrice,
  type RegimeSummary,
  type ShadowLeaderboardResponse,
  type ShadowTradeRecord,
  type SlugsLeaderboardResponse,
  type TradeRecord,
  type YolRegimeId,
} from '@tradeos/shared';
import { apiClient } from '../lib/apiClient';
import { formatUsd } from '../lib/formatters';
import { useMarketStore } from '../store/useMarketStore';
import { ChartCanvas } from './ChartCanvas';
import { TradeReplayModal } from './TradeReplayModal';

function formatTimeFull(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${dd}.${mm}, ${hh}:${min}:${ss}`;
}

function toChartTrade(t: ShadowTradeRecord): TradeRecord {
  return {
    id: t.id,
    symbol: t.symbol,
    broker_mode: 'LOCAL_PAPER',
    side: t.side,
    status: t.status,
    entry_price: t.entry_price,
    exit_price: t.exit_price,
    quantity: t.qty,
    remaining_qty: t.remaining_qty,
    leverage: 10,
    margin_usd: Number(((t.entry_price * t.qty) / 10).toFixed(2)),
    stop_loss: t.stop_loss,
    initial_stop_loss: t.initial_stop_loss,
    tp1: t.tp1,
    tp2: t.tp2,
    be_price: t.is_breakeven === 1 ? t.stop_loss : null,
    is_breakeven: t.is_breakeven,
    peak_price: t.peak_price,
    peak_mfe: t.peak_mfe,
    worst_price: t.worst_price,
    score: t.score,
    trailing_stop_active: t.trailing_stop_active,
    client_order_id: null,
    client_sl_id: null,
    client_tp1_id: null,
    client_tp2_id: null,
    entry_order_id: null,
    sl_algo_id: null,
    tp1_algo_id: null,
    tp2_algo_id: null,
    realized_pnl: t.realized_pnl_usd,
    fees_usd: t.fees_usd,
    exit_reason: t.exit_reason,
    opened_at: t.opened_at,
    closed_at: t.closed_at,
  };
}

type ShadowBottomTab = 'POSITION' | 'JOURNAL' | 'UPCOMERS' | 'LOGS';

const YOL_LABELS: Record<YolRegimeId, string> = {
  YOL_1_BULL: 'Yol 1: Yüksəliş',
  YOL_2_BEAR: 'Yol 2: Eniş',
  YOL_3_CHOP: 'Yol 3: Yan',
  YOL_4_PANIC: 'Yol 4: Panika',
};

const YOL_ORDER: YolRegimeId[] = ['YOL_1_BULL', 'YOL_2_BEAR', 'YOL_3_CHOP', 'YOL_4_PANIC'];

interface GateBlockEvent {
  id: number;
  source: string;
  symbol: string;
  side: string;
  score: number;
  gate_reason: string;
  blocking_symbols: string | null;
  price: number;
  timestamp: number;
}

type ShadowSortColumn =
  | 'trades'
  | 'wins'
  | 'winRate'
  | 'profitFactor'
  | 'maxDrawdownUsd'
  | 'netPnlUsd'
  | 'openCount';

export const ShadowArenaPanel: React.FC = () => {
  const [leaderboard, setLeaderboard] = useState<ShadowLeaderboardResponse | null>(null);
  const [slugsMeta, setSlugsMeta] = useState<SlugsLeaderboardResponse | null>(null);
  const [trades, setTrades] = useState<ShadowTradeRecord[]>([]);
  const [blockEvents, setBlockEvents] = useState<GateBlockEvent[]>([]);
  const [selectedVariantId, setSelectedVariantId] = useState<string>('');
  const [selectedRegimeId, setSelectedRegimeId] = useState<YolRegimeId | null>(null);
  const [selectedOpenTradeId, setSelectedOpenTradeId] = useState<string | null>(null);
  const [isLeaderboardOpen, setIsLeaderboardOpen] = useState<boolean>(true);
  const [activeTab, setActiveTab] = useState<ShadowBottomTab>('POSITION');
  const [sortCol, setSortCol] = useState<ShadowSortColumn | null>(null);
  const [sortDir, setSortDir] = useState<'best' | 'worst'>('best');
  const [replayTrade, setReplayTrade] = useState<TradeRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeSymbol = useMarketStore((s) => s.symbol);
  const markPrice = useMarketStore((s) => s.markPrice);
  const setSymbol = useMarketStore((s) => s.setSymbol);
  const propFirmStatus = useMarketStore((s) => s.propFirmStatus);
  const regimeStatus = useMarketStore((s) => s.regimeStatus);
  const fetchRegimeStatus = useMarketStore((s) => s.fetchRegimeStatus);
  const overrideRegime = useMarketStore((s) => s.overrideRegime);

  const viewedRegimeId = selectedRegimeId ?? regimeStatus?.activeYol;

  const activePreset = propFirmStatus?.profileId ? PROPFIRM_PRESETS[propFirmStatus.profileId] : PROPFIRM_PRESETS.HYROTRADER_2STEP_5K;
  const challengeAccountSizeUsd = propFirmStatus?.cycle?.startingBalanceUsd ?? activePreset.accountSizeUsd;
  const challengeTargetUsd = propFirmStatus?.cycle?.profitTargetUsd ?? (challengeAccountSizeUsd * activePreset.profitTargetPct) / 100;
  const challengeDailyLimitUsd = (challengeAccountSizeUsd * activePreset.dailyLossPct) / 100;
  const challengeMaxDdLimitUsd = (challengeAccountSizeUsd * activePreset.maxDrawdownPct) / 100;
  const challengeShortSize = challengeAccountSizeUsd >= 1000 ? `$${Math.round(challengeAccountSizeUsd / 1000)}K` : `$${challengeAccountSizeUsd}`;
  const challengeLabel = propFirmStatus?.profileLabel ?? activePreset.label;

  const loadData = useCallback(async () => {
    try {
      setError(null);
      const [lb, tr, blk, slg] = await Promise.all([
        apiClient.getShadowLeaderboard(viewedRegimeId),
        apiClient.getShadowTrades(selectedVariantId || undefined, 100),
        apiClient.getAuditBlocks(selectedVariantId || undefined, 100).catch(() => ({ events: [] })),
        apiClient.getSlugsLeaderboard(viewedRegimeId).catch(() => null),
      ]);
      setSlugsMeta(slg);
      if (slg && lb) {
        const byId = new Map(slg.slugs.map((s) => [s.variantId, s]));
        lb.variants = lb.variants.map((v) => {
          const s = byId.get(v.variantId);
          return s
            ? {
                ...v,
                trades: s.trades,
                wins: s.wins,
                losses: s.losses,
                winRate: s.winRate,
                profitFactor: s.profitFactor,
                maxDrawdownUsd: s.maxDrawdownUsd,
                netPnlUsd: s.netPnlUsd,
                openCount: s.openCount,
                unrealizedPnlUsd: s.unrealizedPnlUsd,
              }
            : v;
        });
        const targetId = selectedVariantId || slg.canliVariantId;
        const targetSlug = byId.get(targetId);
        const mode = targetSlug?.isLive ? 'TWIN' : 'VIRTUAL';
        const slugTr = await apiClient.getSlugsTrades(targetId, 100, mode).catch(() => null);
        if (slugTr) {
          const openForTarget = slugTr.trades.filter((t) => t.status === 'OPEN' || t.status === 'PARTIALLY_CLOSED');
          lb.variants = lb.variants.map((v) =>
            v.variantId === targetId ? { ...v, openPositions: openForTarget } : v
          );
          setTrades(slugTr.trades);
          setLeaderboard(lb);
          setBlockEvents(blk.events || []);
          return;
        }
      }
      setLeaderboard(lb);
      setTrades(tr.trades);
      setBlockEvents(blk.events || []);
      if (lb.variants.length > 0 && !lb.variants.some((v) => v.variantId === selectedVariantId)) {
        setSelectedVariantId(lb.variants[0]!.variantId);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [selectedVariantId, viewedRegimeId]);

  useEffect(() => {
    void fetchRegimeStatus();
  }, [fetchRegimeStatus]);

  useEffect(() => {
    void loadData();
    const timer = setInterval(() => {
      void loadData();
    }, 5_000);
    return () => clearInterval(timer);
  }, [loadData]);

  const handleToggle = async (variantId: string, nextEnabled: boolean) => {
    setLoading(true);
    try {
      await apiClient.toggleShadowVariant(variantId, nextEnabled);
      await loadData();
    } finally {
      setLoading(false);
    }
  };

  const handleReset = async () => {
    setLoading(true);
    try {
      await apiClient.resetShadowArena();
      await loadData();
    } finally {
      setLoading(false);
    }
  };

  const handlePinToggle = async (regimeId: YolRegimeId) => {
    setLoading(true);
    setError(null);
    try {
      const isCurrentlyPinned = regimeStatus?.pinnedYol === regimeId;
      await overrideRegime(
        isCurrentlyPinned ? { regimeId: null, pin: false } : { regimeId, pin: true }
      );
      await loadData();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const regimeSummaries = useMemo<RegimeSummary[]>(() => {
    const byId = new Map<YolRegimeId, RegimeSummary>();
    for (const r of regimeStatus?.regimes ?? []) {
      byId.set(r.regimeId, r);
    }
    return YOL_ORDER.map((id) => {
      const existing = byId.get(id);
      if (existing) return existing;
      return {
        regimeId: id,
        label: YOL_LABELS[id],
        initialized: false,
        championVariantId: 'v28_sweep_reclaim',
        championName: 'Yol 3.1: Sweep & Reclaim',
        trades: 0,
        profitFactor: 0,
        maxDrawdownUsd: 0,
        netPnlUsd: 0,
      };
    });
  }, [regimeStatus]);

  const baseline = leaderboard?.liveBaseline;
  const isViewingActiveYol = !viewedRegimeId || viewedRegimeId === regimeStatus?.activeYol;
  const activeChampionId = useMemo(
    () =>
      regimeStatus?.regimes.find((r) => r.regimeId === (viewedRegimeId ?? regimeStatus.activeYol))
        ?.championVariantId ?? null,
    [regimeStatus, viewedRegimeId]
  );

  const handleSortClick = (col: ShadowSortColumn) => {
    if (sortCol !== col) {
      setSortCol(col);
      setSortDir('best');
    } else if (sortDir === 'best') {
      setSortDir('worst');
    } else {
      setSortCol(null);
    }
  };

  const displayVariants = leaderboard?.variants ?? [];

  const sortedVariants = useMemo(() => {
    if (!sortCol) return displayVariants;
    return [...displayVariants].sort((a, b) => {
      const av = a[sortCol];
      const bv = b[sortCol];
      if (sortCol === 'maxDrawdownUsd') {
        return sortDir === 'best' ? av - bv : bv - av;
      }
      return sortDir === 'best' ? bv - av : av - bv;
    });
  }, [displayVariants, sortCol, sortDir]);

  const sortArrow = (col: ShadowSortColumn) =>
    sortCol === col ? (sortDir === 'best' ? ' ↓' : ' ↑') : '';

  const selectedVariant = useMemo(
    () => leaderboard?.variants.find((v) => v.variantId === selectedVariantId) ?? leaderboard?.variants[0] ?? null,
    [leaderboard, selectedVariantId]
  );

  const openTrades = useMemo(() => trades.filter((t) => t.status !== 'CLOSED'), [trades]);
  const closedTrades = useMemo(() => trades.filter((t) => t.status === 'CLOSED'), [trades]);

  const activeOpenTrade = useMemo(() => {
    if (openTrades.length === 0) return null;
    return openTrades.find((t) => t.id === selectedOpenTradeId) ?? openTrades[0]!;
  }, [openTrades, selectedOpenTradeId]);

  useEffect(() => {
    if (activeOpenTrade && activeOpenTrade.symbol.toUpperCase() !== activeSymbol.toUpperCase()) {
      setSymbol(activeOpenTrade.symbol);
    }
  }, [activeOpenTrade, activeSymbol, setSymbol]);

  const chartOverridePosition = useMemo(
    () => (activeOpenTrade ? toChartTrade(activeOpenTrade) : null),
    [activeOpenTrade]
  );

  const analytics = useMemo(() => {
    let totalFees = 0;
    let totalGross = 0;
    let totalNet = 0;
    let winSum = 0;
    let lossSum = 0;
    let winCount = 0;
    let lossCount = 0;
    let dailyNet = 0;

    const nowUtc = new Date();
    const utcDayStart = Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate());

    for (const t of closedTrades) {
      const net = t.realized_pnl_usd - t.fees_usd;
      totalFees += t.fees_usd;
      totalGross += t.realized_pnl_usd;
      totalNet += net;
      if ((t.closed_at ?? t.opened_at) >= utcDayStart) {
        dailyNet += net;
      }
      if (net > 0) {
        winCount += 1;
        winSum += net;
      } else if (net < 0) {
        lossCount += 1;
        lossSum += Math.abs(net);
      }
    }

    const avgWin = winCount > 0 ? winSum / winCount : 0;
    const avgLoss = lossCount > 0 ? lossSum / lossCount : 0;
    const wr = closedTrades.length > 0 ? winCount / closedTrades.length : 0;
    let kellyPct = 0;
    if (avgWin > 0 && avgLoss > 0) {
      const b = avgWin / avgLoss;
      kellyPct = Math.max(0, (wr - (1 - wr) / b) * 100);
    } else if (winCount > 0 && lossCount === 0) {
      kellyPct = 100;
    }

    const equity = challengeAccountSizeUsd + totalNet;
    const targetProgressPct = Math.max(0, Math.min(100, (totalNet / Math.max(1, challengeTargetUsd)) * 100));
    const maxDdUsd = selectedVariant?.maxDrawdownUsd ?? 0;
    const maxDdPct = (maxDdUsd / Math.max(1, challengeAccountSizeUsd)) * 100;
    const dailyRemaining = Math.max(0, challengeDailyLimitUsd + Math.min(0, dailyNet));
    const trailingRemaining = Math.max(0, challengeMaxDdLimitUsd - maxDdUsd);

    return {
      totalFees,
      totalGross,
      totalNet,
      dailyNet,
      kellyPct,
      equity,
      targetProgressPct,
      maxDdUsd,
      maxDdPct,
      dailyRemaining,
      trailingRemaining,
    };
  }, [closedTrades, selectedVariant, challengeAccountSizeUsd, challengeTargetUsd, challengeDailyLimitUsd, challengeMaxDdLimitUsd]);

  const activeLivePrice =
    activeOpenTrade && markPrice > 0 && activeOpenTrade.symbol.toUpperCase() === activeSymbol.toUpperCase()
      ? markPrice
      : activeOpenTrade?.entry_price ?? 0;

  const activeFloatingUsd = activeOpenTrade
    ? activeOpenTrade.partial_realized_pnl_usd +
      (activeOpenTrade.side === 'BUY'
        ? (activeLivePrice - activeOpenTrade.entry_price) * activeOpenTrade.remaining_qty
        : (activeOpenTrade.entry_price - activeLivePrice) * activeOpenTrade.remaining_qty) -
      activeOpenTrade.fees_usd
    : 0;
  const activeMarginUsd = activeOpenTrade ? (activeOpenTrade.entry_price * activeOpenTrade.qty) / 10 : 0;
  const activeRoePct = activeMarginUsd > 0 ? (activeFloatingUsd / activeMarginUsd) * 100 : 0;
  const activeLiqPrice = activeOpenTrade
    ? calculateLiquidationPrice(activeOpenTrade.side, activeOpenTrade.entry_price, 10)
    : 0;

  return (
    <div className="flex flex-col lg:flex-row lg:h-full lg:min-h-0 gap-2 text-xs">
      {/* Left Column: Compact Header + Sub-Tabs + Chart & Bottom Details */}
      <div className="flex-1 min-w-0 flex flex-col lg:min-h-0 gap-2">
        {/* 1. Compact Header with Variant Dropdown & Sub-Tabs */}
        <div className="bg-[#080c14] border border-[#151d2c] rounded-lg px-3 py-2 flex-shrink-0 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0 w-full sm:w-auto">
            <FlaskConical className="w-4 h-4 text-[#00bcd4] flex-shrink-0" />
            <span className="font-bold text-[#e6edf3]">Slugs</span>
            {slugsMeta?.parityRadar && (
              <div className="flex items-center gap-1.5">
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-semibold border ${
                    slugsMeta.parityRadar.clean
                      ? 'bg-[#0ecb81]/10 text-[#0ecb81] border-[#0ecb81]/30'
                      : 'bg-[#f6465d]/15 text-[#f6465d] border-[#f6465d]/40'
                  }`}
                  title={slugsMeta.parityRadar.reason ?? 'LIVE vs TWIN parity clean'}
                >
                  {slugsMeta.parityRadar.clean ? 'PARITY OK' : `DRIFT (${slugsMeta.parityRadar.tradeCountDelta}tr / $${slugsMeta.parityRadar.netPnlDeltaUsd.toFixed(0)})`}
                </span>
                {!slugsMeta.parityRadar.clean && (
                  <button
                    type="button"
                    onClick={() => {
                      void apiClient.resyncSlugParity().then(() => loadData()).catch((err: Error) => setError(err.message));
                    }}
                    className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#f6465d]/20 hover:bg-[#f6465d]/30 text-[#f6465d] border border-[#f6465d]/40"
                  >
                    Re-Sync Parity
                  </button>
                )}
              </div>
            )}

            <select
              value={selectedVariant?.variantId ?? selectedVariantId}
              onChange={(e) => {
                setSelectedVariantId(e.target.value);
                setSelectedOpenTradeId(null);
              }}
              className="w-full sm:w-auto max-w-full min-w-0 bg-[#0e1420] border border-[#2962ff]/50 text-[#e6edf3] rounded px-2.5 py-1 text-xs font-semibold focus:outline-none focus:border-[#2962ff]"
            >
              {(leaderboard?.variants ?? []).map((v) => (
                <option key={v.variantId} value={v.variantId}>
                  {v.name} ({v.trades} tr · {v.winRate.toFixed(0)}% WR · PF {v.profitFactor.toFixed(2)} · {formatUsd(v.netPnlUsd, true)})
                </option>
              ))}
            </select>

            {selectedVariant && (
              <div className="flex items-center gap-2 text-[11px] font-mono tabular-nums">
                <span className={selectedVariant.netPnlUsd >= 0 ? 'text-[#0ecb81] font-bold' : 'text-[#f6465d] font-bold'}>
                  {formatUsd(selectedVariant.netPnlUsd, true)}
                </span>
                <span className="text-[#7d8590]">|</span>
                <span className="text-[#e6edf3]">PF {selectedVariant.profitFactor.toFixed(2)}</span>
                <span className="text-[#7d8590]">|</span>
                <span className="text-[#7d8590]">
                  Açıq: {selectedVariant.openCount}
                  {selectedVariant.openCount > 0 && (
                    <span className={`ml-1 font-semibold ${selectedVariant.unrealizedPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                      ({formatUsd(selectedVariant.unrealizedPnlUsd, true)})
                    </span>
                  )}
                </span>
                {selectedVariant.cooldownActive && (
                  <span className="px-1.5 py-0.5 rounded bg-[#f0b90b]/15 text-[#f0b90b] font-bold">COOLDOWN</span>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setIsLeaderboardOpen((v) => !v)}
              className="flex items-center gap-1 px-2.5 py-1 rounded border border-[#151d2c] bg-[#0e1420] text-[#00bcd4] hover:border-[#00bcd4]/50"
            >
              {isLeaderboardOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              <span>{isLeaderboardOpen ? 'Cədvəli Yığ' : 'Bütün Variantlar'}</span>
            </button>
            <button
              type="button"
              onClick={() => void loadData()}
              disabled={loading}
              className="flex items-center gap-1 px-2 py-1 rounded border border-[#151d2c] bg-[#0e1420] text-[#e6edf3] hover:border-[#2962ff]"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Yenilə</span>
            </button>
            <button
              type="button"
              onClick={() => void handleReset()}
              disabled={loading}
              className="flex items-center gap-1 px-2 py-1 rounded border border-[#f6465d]/40 bg-[#f6465d]/10 text-[#f6465d] hover:bg-[#f6465d]/20"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Sıfırla</span>
            </button>
          </div>
        </div>

        <div className="px-2.5 py-1 rounded border border-[#2962ff]/25 bg-[#0e1420]/80 text-[10px] text-[#8b949e] leading-snug">
          <span className="font-semibold text-[#00bcd4]">Ortaq Mühərrik Qaydası:</span>{' '}
          Bütün variantlar öz parametrləri ilə eyni <span className="font-mono text-[#e6edf3]">SlugExecutionEngine</span> nüvəsində işləyir;{' '}
          <span className="text-[#f0b90b] font-semibold">CANLI</span> sətri birbaşa virtual <span className="font-mono text-[#e6edf3]">TWIN</span> nəticəsini göstərir və{' '}
          <span className="font-mono text-[#e6edf3]">CANLI–TWIN</span> sapması &gt; $15 olarsa avtomatik dəyişmə dondurulur.
        </div>

        {error && (
          <div className="px-3 py-1.5 rounded border border-[#f6465d]/40 bg-[#f6465d]/10 text-[#f6465d]">
            {error}
          </div>
        )}

        {/* Top Sub-Tabs (Chart only shown on POSITION tab) */}
        <div className="flex flex-wrap items-center gap-1 pt-1 border-t border-[#151d2c] font-mono text-xs">
          <button
            type="button"
            onClick={() => setActiveTab('POSITION')}
            className={`flex items-center space-x-1.5 px-3 py-1 rounded transition-colors ${
              activeTab === 'POSITION' ? 'bg-[#151d2c] text-[#0ecb81] font-bold' : 'text-[#7d8590] hover:text-[#e6edf3]'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Ticarət &amp; Qrafik ({openTrades.length})</span>
            {openTrades.length > 0 && <span className="w-2 h-2 rounded-full bg-[#0ecb81] animate-pulse" />}
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('JOURNAL')}
            className={`flex items-center space-x-1.5 px-3 py-1 rounded transition-colors ${
              activeTab === 'JOURNAL' ? 'bg-[#151d2c] text-[#e6edf3] font-bold' : 'text-[#7d8590] hover:text-[#e6edf3]'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span>Bağlanmış Əməliyyatlar ({closedTrades.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('UPCOMERS')}
            className={`flex items-center space-x-1.5 px-3 py-1 rounded transition-colors ${
              activeTab === 'UPCOMERS' ? 'bg-[#151d2c] text-[#f0b90b] font-bold' : 'text-[#7d8590] hover:text-[#e6edf3]'
            }`}
          >
            <Award className="w-3.5 h-3.5" />
            <span>Fon Hesabı ({challengeShortSize})</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('LOGS')}
            className={`flex items-center space-x-1.5 px-3 py-1 rounded transition-colors ${
              activeTab === 'LOGS' ? 'bg-[#151d2c] text-[#00bcd4] font-bold' : 'text-[#7d8590] hover:text-[#e6edf3]'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>Blok &amp; Agent Loqları ({blockEvents.length})</span>
          </button>
        </div>
      </div>

      {/* 2. Live Chart Canvas (Desktop only; hidden on mobile so page scrolls cleanly without chart touch-lock) */}
      {activeTab === 'POSITION' && (
        <div className="hidden lg:block lg:flex-[6] lg:min-h-[260px] relative overflow-hidden">
          <ChartCanvas className="h-full" overridePosition={chartOverridePosition} />
          {openTrades.length > 1 && (
            <div className="absolute bottom-3 left-3 right-3 z-20 flex flex-wrap items-center gap-1 bg-[#080c14]/95 border border-[#151d2c] rounded px-2 py-1">
              <span className="text-[10px] text-[#7d8590] mr-1">Slotlar:</span>
              {openTrades.map((t, idx) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSelectedOpenTradeId(t.id)}
                  className={`px-2 py-0.5 rounded text-[11px] font-mono ${
                    activeOpenTrade?.id === t.id
                      ? 'bg-[#2962ff] text-white font-bold'
                      : 'bg-[#0e1420] text-[#7d8590] hover:text-[#e6edf3]'
                  }`}
                >
                  #{idx + 1} {t.symbol} {t.side}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 3. Active Tab Content */}
      <div className={`${activeTab === 'POSITION' ? 'lg:flex-[4] min-h-[220px]' : 'lg:flex-1 lg:min-h-0'} flex flex-col bg-[#080c14] border border-[#151d2c] rounded-lg lg:overflow-hidden`}>
        <div className="flex-1 lg:overflow-auto p-3">
          {activeTab === 'POSITION' && openTrades.length > 1 && (
            <div className="lg:hidden flex flex-wrap items-center gap-1 mb-2.5 pb-2 border-b border-[#151d2c]">
              <span className="text-[10px] text-[#7d8590] mr-1">Slotlar:</span>
              {openTrades.map((t, idx) => (
                <button
                  key={`m-slot-${t.id}`}
                  type="button"
                  onClick={() => setSelectedOpenTradeId(t.id)}
                  className={`px-2 py-1 rounded text-[11px] font-mono ${
                    activeOpenTrade?.id === t.id
                      ? 'bg-[#2962ff] text-white font-bold'
                      : 'bg-[#0e1420] text-[#7d8590]'
                  }`}
                >
                  #{idx + 1} {t.symbol} {t.side}
                </button>
              ))}
            </div>
          )}
          {activeTab === 'POSITION' && (
            activeOpenTrade ? (
              <div className="space-y-2.5 font-mono">
                <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-[#151d2c] pb-2">
                  <div className="flex items-center space-x-2">
                    <span className="text-base font-bold text-[#e6edf3]">{activeOpenTrade.symbol}</span>
                    <span
                      className={`px-2 py-0.5 rounded text-xs font-bold flex items-center space-x-1 ${
                        activeOpenTrade.side === 'BUY' ? 'bg-[#0ecb81]/20 text-[#0ecb81]' : 'bg-[#f6465d]/20 text-[#f6465d]'
                      }`}
                    >
                      {activeOpenTrade.side === 'BUY' ? <TrendingUp className="w-3.5 h-3.5" /> : <TrendingDown className="w-3.5 h-3.5" />}
                      <span>{activeOpenTrade.side === 'BUY' ? 'LONG' : 'SHORT'} 10x</span>
                    </span>
                    <span className="text-[11px] text-[#7d8590]">Skor: {activeOpenTrade.score}</span>
                    {activeOpenTrade.is_breakeven === 1 && <span className="px-1.5 py-0.5 rounded bg-[#f0b90b]/20 text-[#f0b90b] text-[10px]">BE</span>}
                    {activeOpenTrade.tp1_hit === 1 && <span className="px-1.5 py-0.5 rounded bg-[#0ecb81]/20 text-[#0ecb81] text-[10px]">TP1</span>}
                    {activeOpenTrade.trailing_stop_active === 1 && <span className="px-1.5 py-0.5 rounded bg-[#2962ff]/20 text-[#58a6ff] text-[10px]">TRAIL</span>}
                  </div>
                  <div className={`text-sm font-bold tabular-nums ${activeFloatingUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                    {activeRoePct >= 0 ? '+' : ''}{activeRoePct.toFixed(2)}% ({formatUsd(activeFloatingUsd, true)})
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs tabular-nums">
                  <div className="bg-[#020305] p-2.5 rounded border border-[#151d2c]">
                    <div className="text-[10px] text-[#7d8590]">ENTRY PRICE</div>
                    <div className="text-[#e6edf3] font-bold mt-0.5">{activeOpenTrade.entry_price}</div>
                  </div>
                  <div className="bg-[#020305] p-2.5 rounded border border-[#151d2c]">
                    <div className="text-[10px] text-[#7d8590]">MARK PRICE</div>
                    <div className="text-[#e6edf3] font-bold mt-0.5">{activeLivePrice}</div>
                  </div>
                  <div className="bg-[#020305] p-2.5 rounded border border-[#151d2c]">
                    <div className="text-[10px] text-[#7d8590]">REMAINING QTY</div>
                    <div className="text-[#e6edf3] font-bold mt-0.5">{activeOpenTrade.remaining_qty.toFixed(4)}</div>
                  </div>
                  <div className="bg-[#020305] p-2.5 rounded border border-[#151d2c]">
                    <div className="text-[10px] text-[#7d8590]">MARGIN ALLOCATED</div>
                    <div className="text-[#e6edf3] font-bold mt-0.5">${activeMarginUsd.toFixed(2)}</div>
                  </div>
                  <div className="bg-[#020305] p-2.5 rounded border border-[#151d2c]">
                    <div className="text-[10px] text-[#7d8590]">ACTIVE STOP LOSS</div>
                    <div className="text-[#f6465d] font-bold mt-0.5">{activeOpenTrade.stop_loss}</div>
                  </div>
                  <div className="bg-[#020305] p-2.5 rounded border border-[#151d2c]">
                    <div className="text-[10px] text-[#7d8590]">TAKE PROFIT 1</div>
                    <div className="text-[#0ecb81] font-bold mt-0.5">{activeOpenTrade.tp1}</div>
                  </div>
                  <div className="bg-[#020305] p-2.5 rounded border border-[#151d2c]">
                    <div className="text-[10px] text-[#7d8590]">TAKE PROFIT 2</div>
                    <div className="text-[#0ecb81] font-bold mt-0.5">{activeOpenTrade.tp2}</div>
                  </div>
                  <div className="bg-[#020305] p-2.5 rounded border border-[#151d2c]">
                    <div className="text-[10px] text-[#7d8590]">LIQUIDATION PRICE</div>
                    <div className="text-[#7d8590] font-bold mt-0.5">{activeLiqPrice.toFixed(activeOpenTrade.entry_price < 10 ? 4 : 2)}</div>
                  </div>
                </div>
              </div>
            ) : (
              <div className="h-full flex items-center justify-center text-[#7d8590]">
                {selectedVariant?.name ?? 'Seçilmiş variant'} üçün hazırda açıq kölgə mövqeyi yoxdur.
              </div>
            )
          )}

          {activeTab === 'JOURNAL' && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 tabular-nums">
                <div className="bg-[#0e1420] border border-[#151d2c] rounded p-2">
                  <div className="text-[10px] text-[#7d8590] flex justify-between"><span>WIN RATE</span><Award className="w-3 h-3 text-[#f0b90b]" /></div>
                  <div className="text-sm font-bold text-[#e6edf3]">{(selectedVariant?.winRate ?? 0).toFixed(1)}%</div>
                </div>
                <div className="bg-[#0e1420] border border-[#151d2c] rounded p-2">
                  <div className="text-[10px] text-[#7d8590] flex justify-between"><span>PROFIT FACTOR</span><TrendingUp className="w-3 h-3 text-[#0ecb81]" /></div>
                  <div className="text-sm font-bold text-[#e6edf3]">{(selectedVariant?.profitFactor ?? 0).toFixed(2)}</div>
                </div>
                <div className="bg-[#0e1420] border border-[#151d2c] rounded p-2">
                  <div className="text-[10px] text-[#7d8590] flex justify-between"><span>MAX DRAWDOWN</span><TrendingDown className="w-3 h-3 text-[#f6465d]" /></div>
                  <div className="text-sm font-bold text-[#f6465d]">{analytics.maxDdPct.toFixed(1)}% (-{formatUsd(analytics.maxDdUsd)})</div>
                </div>
                <div className="bg-[#0e1420] border border-[#151d2c] rounded p-2">
                  <div className="text-[10px] text-[#7d8590] flex justify-between"><span>KELLY CRITERION</span><Percent className="w-3 h-3 text-[#00bcd4]" /></div>
                  <div className="text-sm font-bold text-[#e6edf3]">{analytics.kellyPct.toFixed(1)}%</div>
                </div>
                <div className="bg-[#0e1420] border border-[#151d2c] rounded p-2">
                  <div className="text-[10px] text-[#7d8590] flex justify-between"><span>TOTAL TRADES</span><Shield className="w-3 h-3 text-[#7d8590]" /></div>
                  <div className="text-sm font-bold text-[#e6edf3]">{closedTrades.length}</div>
                </div>
                <div className="bg-[#0e1420] border border-[#f0b90b]/40 rounded p-2">
                  <div className="text-[10px] text-[#7d8590]">ÜMUMİ KOMİSSİYA</div>
                  <div className="text-sm font-bold text-[#f0b90b]">-{formatUsd(analytics.totalFees)}</div>
                </div>
                <div className={`bg-[#0e1420] border rounded p-2 ${analytics.totalNet >= 0 ? 'border-[#0ecb81]/40' : 'border-[#f6465d]/40'}`}>
                  <div className="text-[10px] text-[#7d8590]">XALİS PNL (NET)</div>
                  <div className={`text-sm font-bold ${analytics.totalNet >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                    {formatUsd(analytics.totalNet, true)}
                  </div>
                </div>
              </div>

              {/* Mobile Closed Shadow Trades (< md) */}
              <div data-testid="shadow-journal-mobile-cards" className="md:hidden space-y-2">
                {closedTrades.length === 0 ? (
                  <div className="py-4 text-center text-[#7d8590]">
                    Hələ bağlanmış kölgə əməliyyatı yoxdur.
                  </div>
                ) : (
                  closedTrades.map((t) => {
                    const net = t.realized_pnl_usd - t.fees_usd;
                    return (
                      <div key={`m-shadow-trade-${t.id}`} className="p-2.5 rounded border border-[#151d2c] bg-[#0e1420] space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <span className="font-bold text-[#e6edf3]">{t.symbol}</span>
                            <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${t.side === 'BUY' ? 'bg-[#0ecb81]/15 text-[#0ecb81]' : 'bg-[#f6465d]/15 text-[#f6465d]'}`}>
                              {t.side}
                            </span>
                            <span className="text-[10px] text-[#7d8590]">Skor {t.score}</span>
                          </div>
                          <span className={`font-bold tabular-nums ${net >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                            {formatUsd(net, true)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-[#7d8590] tabular-nums">
                          <span>{t.entry_price} → {t.exit_price ?? '—'}</span>
                          <span>Brüt: {formatUsd(t.realized_pnl_usd, true)} · Kom: -{formatUsd(t.fees_usd)}</span>
                        </div>
                        <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#151d2c]/60">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-[10px] text-[#7d8590] flex-shrink-0">{formatTimeFull(t.closed_at ?? t.opened_at)}</span>
                            <span className="px-1.5 py-0.5 rounded bg-[#151d2c] text-[#e6edf3] text-[10px] truncate">{t.exit_reason ?? t.status}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setReplayTrade(toChartTrade(t))}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[#2962ff]/40 bg-[#2962ff]/10 text-[#58a6ff] text-[10px] flex-shrink-0"
                          >
                            <CandlestickChart className="w-3 h-3" />
                            <span>Bax</span>
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left border-collapse tabular-nums">
                  <thead>
                    <tr className="border-b border-[#151d2c] text-[#7d8590] text-[11px]">
                      <th className="py-1.5 px-2">TIME</th>
                      <th className="py-1.5 px-2">SYMBOL</th>
                      <th className="py-1.5 px-2">SIDE</th>
                      <th className="py-1.5 px-2 text-right">ENTRY</th>
                      <th className="py-1.5 px-2 text-right">EXIT</th>
                      <th className="py-1.5 px-2 text-right">SKOR</th>
                      <th className="py-1.5 px-2 text-right">BRÜT PNL</th>
                      <th className="py-1.5 px-2 text-right">KOMİSSİYA</th>
                      <th className="py-1.5 px-2 text-right">XALİS (NET)</th>
                      <th className="py-1.5 px-2">REASON</th>
                      <th className="py-1.5 px-2 text-right">QRAFİK</th>
                    </tr>
                  </thead>
                  <tbody>
                    {closedTrades.length === 0 ? (
                      <tr>
                        <td colSpan={11} className="py-4 text-center text-[#7d8590]">
                          Hələ bağlanmış kölgə əməliyyatı yoxdur.
                        </td>
                      </tr>
                    ) : (
                      (() => {
                        const slugRow = slugsMeta?.slugs?.find((s) => s.variantId === selectedVariantId);
                        const YOL3_TUNED_IDS = new Set([
                          'v28_fast_be_xrp',
                          'v28_chop_scalp',
                          'v28_trend_rider',
                          'v28_sniper_78',
                          'v28_majors_only',
                          'v28_alts_strict',
                          'v28_micro_pure',
                          'v28_tight_defense',
                          'v28_multi_slot_3',
                        ]);
                        const YOL2_TUNED_IDS = new Set([
                          'v29_bear_2_1',
                          'v29_bear_2_2',
                          'v29_bear_2_3',
                          'v29_bear_2_4',
                          'v29_bear_2_5',
                          'v29_bear_2_6',
                          'v29_bear_2_7',
                          'v29_bear_2_8',
                          'v29_bear_2_9',
                          'v29_bear_2_10',
                        ]);
                        const markers: Array<{ ts: number; badge: string; label: string }> = [];
                        if (slugRow?.editedAt) {
                          markers.push({
                            ts: slugRow.editedAt,
                            badge: `DƏYİŞİKLİK (E${slugRow.configEpoch ?? 1})`,
                            label: `${formatTimeFull(slugRow.editedAt)} · Variant ayarları yeniləndi`,
                          });
                        }
                        if (YOL3_TUNED_IDS.has(selectedVariantId)) {
                          markers.push({
                            ts: 1797943740000,
                            badge: 'AYAR DƏYİŞİKLİYİ',
                            label: '22.12, 16:49 · Audit düzəlişi (65db779)',
                          });
                        }
                        if (YOL2_TUNED_IDS.has(selectedVariantId)) {
                          markers.push({
                            ts: 1797977900000,
                            badge: 'AYAR DƏYİŞİKLİYİ',
                            label: '23.12, 02:18 · Audit düzəlişi + staleBe 0.45% (cc0968d)',
                          });
                        } else {
                          markers.push({
                            ts: 1797977900000,
                            badge: 'AYAR DƏYİŞİKLİYİ',
                            label: '23.12, 02:18 · staleRecoveryBePct 0.45% (cc0968d)',
                          });
                        }
                        if (selectedVariantId === 'v28_micro_pure') {
                          markers.push({
                            ts: Date.parse('2026-12-23T16:33:00Z'),
                            badge: 'AYAR DƏYİŞİKLİYİ',
                            label: '23.12, 20:33 · Balanced Triad (>=76)',
                          });
                        }
                        if (selectedVariantId.startsWith('v29_panic_4_')) {
                          markers.push({
                            ts: Date.parse('2026-12-23T21:22:00Z'),
                            badge: 'AYAR DƏYİŞİKLİYİ',
                            label: '24.12, 01:22 · Yol 4 Panic düzəlişi (staleBe 0.45%, R:R 1.5:1, BE 1.8x)',
                          });
                        }
                        if (selectedVariantId.startsWith('v29_bull_1_')) {
                          markers.push({
                            ts: Date.parse('2026-12-25T13:15:00Z'),
                            badge: 'AYAR DƏYİŞİKLİYİ',
                            label: '25.12, 17:15 · Yol 1 Audit düzəlişi (macroCounter>=84, XRP filtri, MOM/MACRO çəkiləri, BE 1.8x)',
                          });
                        }
                        markers.sort((a, b) => b.ts - a.ts);
                        let mIdx = 0;
                        const rows: React.ReactNode[] = [];
                        for (const t of closedTrades) {
                          const tradeTs = t.closed_at ?? t.opened_at;
                          while (mIdx < markers.length && markers[mIdx].ts >= tradeTs) {
                            const mk = markers[mIdx++];
                            rows.push(
                              <tr key={`slug-marker-${mk.ts}-${mk.badge}`} className="bg-[#2962ff]/10 border-y border-[#2962ff]/30">
                                <td colSpan={11} className="py-1.5 px-2 text-[10px]">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div className="flex items-center space-x-2">
                                      <span className="px-1.5 py-0.5 rounded bg-[#2962ff]/25 text-[#60a5fa] font-bold border border-[#2962ff]/40">
                                        {mk.badge}
                                      </span>
                                      <span className="text-[#e6edf3] font-semibold">{mk.label}</span>
                                    </div>
                                    <span className="text-[#60a5fa] font-semibold">
                                      ▲ Yuxarıdakılar yeni qaydalarla açılıb
                                    </span>
                                  </div>
                                </td>
                              </tr>
                            );
                          }
                          const net = t.realized_pnl_usd - t.fees_usd;
                          rows.push(
                            <tr key={t.id} className="border-b border-[#151d2c]/60 hover:bg-[#0e1420]/60">
                              <td className="py-1.5 px-2 text-[#7d8590]">{formatTimeFull(t.closed_at ?? t.opened_at)}</td>
                              <td className="py-1.5 px-2 font-semibold text-[#e6edf3]">{t.symbol}</td>
                              <td className={`py-1.5 px-2 font-semibold ${t.side === 'BUY' ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>{t.side}</td>
                              <td className="py-1.5 px-2 text-right text-[#e6edf3]">{t.entry_price}</td>
                              <td className="py-1.5 px-2 text-right text-[#e6edf3]">{t.exit_price ?? '—'}</td>
                              <td className="py-1.5 px-2 text-right text-[#7d8590]">{t.score}</td>
                              <td className={`py-1.5 px-2 text-right ${t.realized_pnl_usd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                                {formatUsd(t.realized_pnl_usd, true)}
                              </td>
                              <td className="py-1.5 px-2 text-right text-[#f0b90b]">-{formatUsd(t.fees_usd)}</td>
                              <td className={`py-1.5 px-2 text-right font-semibold ${net >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                                {formatUsd(net, true)}
                              </td>
                              <td className="py-1.5 px-2">
                                <span className="px-1.5 py-0.5 rounded bg-[#151d2c] text-[#e6edf3] text-[10px]">
                                  {t.exit_reason ?? t.status}
                                </span>
                              </td>
                              <td className="py-1.5 px-2 text-right">
                                <button
                                  type="button"
                                  onClick={() => setReplayTrade(toChartTrade(t))}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#2962ff]/40 bg-[#2962ff]/10 text-[#58a6ff] hover:bg-[#2962ff]/20"
                                >
                                  <CandlestickChart className="w-3 h-3" />
                                  <span>Bax</span>
                                </button>
                              </td>
                            </tr>
                          );
                        }
                        return rows;
                      })()
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {activeTab === 'UPCOMERS' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="font-bold text-[#e6edf3]">{challengeLabel} Simulyasiya — {selectedVariant?.name}</span>
                <span className="font-semibold text-[#e6edf3] tabular-nums">Virtual Balans: {formatUsd(analytics.equity)}</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 tabular-nums">
                <div className="bg-[#0e1420] border border-[#151d2c] rounded p-3">
                  <div className="flex justify-between text-[11px] mb-1.5">
                    <span className="text-[#7d8590]">Hədəf (+${challengeTargetUsd.toLocaleString('en-US')})</span>
                    <span className={analytics.totalNet >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}>
                      {formatUsd(analytics.totalNet, true)} ({analytics.targetProgressPct.toFixed(1)}%)
                    </span>
                  </div>
                  <div className="h-2 rounded bg-[#151d2c] overflow-hidden">
                    <div className="h-full bg-[#0ecb81]" style={{ width: `${analytics.targetProgressPct}%` }} />
                  </div>
                  <div className="text-[10px] text-[#7d8590] mt-1.5">Qalan: {formatUsd(Math.max(0, challengeTargetUsd - analytics.totalNet))}</div>
                </div>
                <div className="bg-[#0e1420] border border-[#151d2c] rounded p-3">
                  <div className="flex justify-between text-[11px] mb-1.5">
                    <span className="text-[#7d8590]">Gündəlik Zərər Həddi (-${challengeDailyLimitUsd.toLocaleString('en-US')})</span>
                    <span className="text-[#e6edf3]">{formatUsd(analytics.dailyNet, true)}</span>
                  </div>
                  <div className="h-2 rounded bg-[#151d2c] overflow-hidden">
                    <div className="h-full bg-[#2962ff]" style={{ width: `${Math.min(100, (analytics.dailyRemaining / Math.max(1, challengeDailyLimitUsd)) * 100)}%` }} />
                  </div>
                  <div className="text-[10px] text-[#7d8590] mt-1.5">Qalan Haqq: {formatUsd(analytics.dailyRemaining)}</div>
                </div>
                <div className="bg-[#0e1420] border border-[#151d2c] rounded p-3">
                  <div className="flex justify-between text-[11px] mb-1.5">
                    <span className="text-[#7d8590]">Maksimum Geriləmə (-${challengeMaxDdLimitUsd.toLocaleString('en-US')})</span>
                    <span className="text-[#f6465d]">-{formatUsd(analytics.maxDdUsd)}</span>
                  </div>
                  <div className="h-2 rounded bg-[#151d2c] overflow-hidden">
                    <div className="h-full bg-[#0ecb81]" style={{ width: `${Math.min(100, (analytics.trailingRemaining / Math.max(1, challengeMaxDdLimitUsd)) * 100)}%` }} />
                  </div>
                  <div className="text-[10px] text-[#7d8590] mt-1.5">Qalan Haqq: {formatUsd(analytics.trailingRemaining)}</div>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'LOGS' && (
            <div className="space-y-3 font-mono">
              {selectedVariant?.rejectionCounts && Object.keys(selectedVariant.rejectionCounts).length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {Object.entries(selectedVariant.rejectionCounts).map(([reason, cnt]) => (
                    <span key={reason} className="px-2 py-0.5 rounded bg-[#0e1420] border border-[#151d2c] text-[11px] text-[#e6edf3]">
                      <span className="text-[#00bcd4]">{reason}:</span> {cnt}
                    </span>
                  ))}
                </div>
              )}

              {/* Mobile Block Logs (< md) */}
              <div data-testid="shadow-logs-mobile-cards" className="md:hidden space-y-2">
                {blockEvents.length === 0 ? (
                  <div className="py-4 text-center text-[#7d8590]">
                    Bu variant üçün hələ bloklanma loqu qeydə alınmayıb.
                  </div>
                ) : (
                  blockEvents.map((ev) => (
                    <div key={`m-log-${ev.id}`} className="p-2.5 rounded border border-[#151d2c] bg-[#0e1420] space-y-1 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="font-bold text-[#e6edf3]">{ev.symbol}</span>
                          <span className={`font-semibold ${ev.side === 'BUY' ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>{ev.side}</span>
                          <span className="text-[#7d8590]">Skor {ev.score}</span>
                        </div>
                        <span className="text-[#e6edf3] tabular-nums">{ev.price}</span>
                      </div>
                      <div className="text-[#f0b90b] text-[10px] break-words">{ev.gate_reason}</div>
                      <div className="flex items-center justify-between text-[10px] text-[#7d8590]">
                        <span>Dolu: {ev.blocking_symbols ?? '—'}</span>
                        <span>{formatTimeFull(ev.timestamp)}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left border-collapse tabular-nums">
                  <thead>
                    <tr className="border-b border-[#151d2c] text-[#7d8590] text-[11px]">
                      <th className="py-1.5 px-2">VAXT</th>
                      <th className="py-1.5 px-2">SİMVOL</th>
                      <th className="py-1.5 px-2">TƏRƏF</th>
                      <th className="py-1.5 px-2 text-right">SKOR</th>
                      <th className="py-1.5 px-2">BLOK SƏBƏBİ</th>
                      <th className="py-1.5 px-2">KİMLƏ DOLU İDİ</th>
                      <th className="py-1.5 px-2 text-right">QİYMƏT</th>
                    </tr>
                  </thead>
                  <tbody>
                    {blockEvents.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-4 text-center text-[#7d8590]">
                          Bu variant üçün hələ bloklanma loqu qeydə alınmayıb.
                        </td>
                      </tr>
                    ) : (
                      blockEvents.map((ev) => (
                        <tr key={ev.id} className="border-b border-[#151d2c]/60 hover:bg-[#0e1420]/60">
                          <td className="py-1 px-2 text-[#7d8590]">{formatTimeFull(ev.timestamp)}</td>
                          <td className="py-1 px-2 font-semibold text-[#e6edf3]">{ev.symbol}</td>
                          <td className={`py-1 px-2 font-semibold ${ev.side === 'BUY' ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>{ev.side}</td>
                          <td className="py-1 px-2 text-right text-[#e6edf3]">{ev.score}</td>
                          <td className="py-1 px-2 text-[#f0b90b]">{ev.gate_reason}</td>
                          <td className="py-1 px-2 text-[#7d8590]">{ev.blocking_symbols ?? '—'}</td>
                          <td className="py-1 px-2 text-right text-[#e6edf3]">{ev.price}</td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </div>
      </div>

      {/* Right Column: 4-Yol Regime Cards + Champion History + Variants Leaderboard */}
      <aside className="w-full lg:w-[500px] xl:w-[560px] flex-shrink-0 flex flex-col lg:min-h-0 gap-2 bg-[#080c14] border border-[#151d2c] rounded-lg p-2.5 lg:overflow-y-auto">
        {/* 4-Yol Frozen/Active Regime Status Strip */}
        <div
          data-testid="shadow-4yol-strip"
          className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 flex-shrink-0"
        >
          {regimeSummaries.map((r) => {
            const isActive = regimeStatus?.activeYol === r.regimeId;
            const isPending = regimeStatus?.pendingYol === r.regimeId;
            const isPinned = regimeStatus?.pinnedYol === r.regimeId;
            const isViewed = viewedRegimeId === r.regimeId;
            const statusText = isActive ? 'AKTİV' : r.initialized ? 'DONMUŞ' : 'YENİ';
            const statusTone = isActive
              ? 'bg-[#0ecb81]/15 text-[#0ecb81] border-[#0ecb81]/40'
              : r.initialized
              ? 'bg-[#58a6ff]/15 text-[#58a6ff] border-[#58a6ff]/35'
              : 'bg-[#151d2c] text-[#7d8590] border-[#1f293d]';

            return (
              <div
                key={r.regimeId}
                role="button"
                tabIndex={0}
                data-testid={`shadow-yol-card-${r.regimeId}`}
                onClick={() => setSelectedRegimeId(r.regimeId)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelectedRegimeId(r.regimeId);
                  }
                }}
                className={`px-2.5 py-1.5 rounded border cursor-pointer transition-colors ${
                  isViewed
                    ? 'bg-[#151d2c]/90 border-[#2962ff]'
                    : 'bg-[#0e1420]/70 border-[#151d2c] hover:border-[#2962ff]/50'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-bold text-[#e6edf3] truncate">
                    {YOL_LABELS[r.regimeId]}
                  </span>
                  <div className="flex items-center gap-1 flex-shrink-0">
                    {isPending && (
                      <span className="px-1 py-0.5 rounded bg-[#f0b90b]/15 text-[#f0b90b] text-[10px] font-bold leading-none">
                        GÖZLƏYİR {regimeStatus?.consecutiveBars}/{regimeStatus?.requiredBars}
                      </span>
                    )}
                    <span className={`px-1.5 py-0.5 rounded border text-[10px] font-bold leading-none ${statusTone}`}>
                      {statusText}
                    </span>
                    <button
                      type="button"
                      title={isPinned ? 'Sabitləməni ləğv et (Avto rejim)' : 'Bu Yolu sabitlə'}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handlePinToggle(r.regimeId);
                      }}
                      disabled={loading}
                      className={`p-1.5 md:p-0.5 rounded border ${
                        isPinned
                          ? 'border-[#58a6ff]/60 bg-[#58a6ff]/20 text-[#58a6ff]'
                          : 'border-[#151d2c] bg-[#080c14] text-[#7d8590] hover:text-[#e6edf3]'
                      }`}
                    >
                      {isPinned ? <Pin className="w-3 h-3" /> : <PinOff className="w-3 h-3" />}
                    </button>
                  </div>
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums text-[#7d8590]">
                  <span className="truncate text-[#c9d1d9]" title={r.championName}>
                    {r.championName}
                  </span>
                  <span className="whitespace-nowrap">
                    {r.trades} tr · PF {r.profitFactor.toFixed(2)} ·{' '}
                    <span className={r.netPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}>
                      {formatUsd(r.netPnlUsd, true)}
                    </span>
                  </span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Champion Promotion / Demotion History */}
        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-[#7d8590] pt-1.5 border-t border-[#151d2c]/70 flex-shrink-0">
          <span className="font-semibold text-[#e6edf3] flex-shrink-0">Çempion Dəyişmə Tarixçəsi:</span>
          {regimeStatus?.recentPromotions && regimeStatus.recentPromotions.length > 0 ? (
            regimeStatus.recentPromotions.slice(0, 4).map((p) => (
              <span
                key={p.id}
                className="px-1.5 py-0.5 rounded bg-[#0e1420] border border-[#151d2c] text-[#e6edf3] tabular-nums"
              >
                {formatTimeFull(p.promotedAt)} · {p.regimeId.replace('YOL_', 'Yol ').replace(/_[A-Z]+$/, '')}:{' '}
                <span className="text-[#7d8590]">{p.fromVariantId}</span> →{' '}
                <span className="text-[#0ecb81] font-semibold">{p.toVariantId}</span> (PF {p.candidatePf.toFixed(2)}, {p.tradesCount} tr)
              </span>
            ))
          ) : (
            <span>Hələ avtomatik dəyişmə olmayıb (min 15 əməliyyat + üstün PF/PnL gözlənilir)</span>
          )}
        </div>

        {/* Variants Leaderboard */}
        {isLeaderboardOpen && (
          <div className="lg:flex-1 lg:min-h-0 lg:overflow-auto pt-1.5 border-t border-[#151d2c]">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#7d8590] mb-1.5">
              <span className="truncate" title={selectedVariant?.description}>{selectedVariant?.description}</span>
              <div className="flex flex-wrap items-center gap-2 whitespace-nowrap flex-shrink-0">
                {baseline && isViewingActiveYol && (
                  <span className="px-1.5 py-0.5 rounded bg-[#f0b90b]/10 border border-[#f0b90b]/30 text-[10px] font-mono tabular-nums text-[#e6edf3]">
                    <span className="text-[#f0b90b] font-bold">CANLI İCRA:</span>{' '}
                    {baseline.trades} əm. ({baseline.wins}/{baseline.losses}) · WR {baseline.winRate.toFixed(0)}% · PF {baseline.profitFactor.toFixed(2)} ·{' '}
                    <span className={baseline.netPnlUsd >= 0 ? 'text-[#0ecb81] font-semibold' : 'text-[#f6465d] font-semibold'}>
                      {formatUsd(baseline.netPnlUsd, true)}
                    </span>
                  </span>
                )}
                {leaderboard && <span>Başlanğıc: {formatTimeFull(leaderboard.startedAt)}</span>}
              </div>
            </div>

            {/* Mobile Variants Cards (< md) */}
            <div data-testid="shadow-leaderboard-mobile-cards" className="md:hidden space-y-1.5">
              {sortedVariants.map((v) => {
                const isSelected = v.variantId === selectedVariant?.variantId;
                const isLiveChamp = v.variantId === activeChampionId;
                return (
                  <div
                    key={`m-var-${v.variantId}`}
                    onClick={() => {
                      setSelectedVariantId(v.variantId);
                      setSelectedOpenTradeId(null);
                    }}
                    className={`p-2 rounded border cursor-pointer space-y-1 text-[11px] tabular-nums ${
                      isSelected ? 'border-[#2962ff] bg-[#2962ff]/15' : 'border-[#151d2c] bg-[#0e1420]/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="font-semibold text-[#e6edf3] truncate">{v.name}</span>
                        {isLiveChamp && (
                          <span className="text-[9px] px-1 rounded bg-[#f0b90b]/20 text-[#f0b90b] border border-[#f0b90b]/40 font-bold flex-shrink-0">CANLI</span>
                        )}
                        {isSelected && (
                          <span className="text-[9px] px-1 rounded bg-[#2962ff]/30 text-[#58a6ff] flex-shrink-0">SEÇİLİ</span>
                        )}
                        <span className={`text-[9px] font-bold flex-shrink-0 ${!v.enabled ? 'text-[#7d8590]' : v.cooldownActive ? 'text-[#f0b90b]' : 'text-[#0ecb81]'}`}>
                          {!v.enabled ? 'DAYANDI' : v.cooldownActive ? 'CD' : 'AKTİV'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0">
                        <span className={`font-bold ${v.netPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                          {formatUsd(v.netPnlUsd, true)}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleToggle(v.variantId, !v.enabled);
                          }}
                          disabled={loading}
                          title={v.enabled ? 'Dayandır' : 'Aktiv et'}
                          className="inline-flex items-center justify-center px-2 py-1.5 rounded border border-[#151d2c] bg-[#080c14] text-[#e6edf3]"
                        >
                          {v.enabled ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-[#7d8590]">
                      <span>{v.trades} əm ({v.wins}/{v.losses}) · WR {v.winRate.toFixed(0)}% · PF {v.profitFactor.toFixed(2)}</span>
                      <span>
                        DD <span className="text-[#f6465d]">-{formatUsd(v.maxDrawdownUsd)}</span> · Açıq {v.openCount}
                        {v.openCount > 0 && (
                          <span className={`ml-1 ${v.unrealizedPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                            ({formatUsd(v.unrealizedPnlUsd, true)})
                          </span>
                        )}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>

            <table className="hidden md:table w-full text-left border-collapse tabular-nums text-[11px]">
              <thead>
                <tr className="border-b border-[#151d2c] text-[#7d8590]">
                  <th className="py-1 px-1.5">Variant</th>
                  <th className="py-1 px-1">Status</th>
                  <th onClick={() => handleSortClick('trades')} className="py-1 px-1 text-right cursor-pointer select-none hover:text-[#e6edf3]">Əm.{sortArrow('trades')}</th>
                  <th onClick={() => handleSortClick('wins')} className="py-1 px-1 text-right cursor-pointer select-none hover:text-[#e6edf3]">Q/Z{sortArrow('wins')}</th>
                  <th onClick={() => handleSortClick('winRate')} className="py-1 px-1 text-right cursor-pointer select-none hover:text-[#e6edf3]">WR{sortArrow('winRate')}</th>
                  <th onClick={() => handleSortClick('profitFactor')} className="py-1 px-1 text-right cursor-pointer select-none hover:text-[#e6edf3]">PF{sortArrow('profitFactor')}</th>
                  <th onClick={() => handleSortClick('maxDrawdownUsd')} className="py-1 px-1 text-right cursor-pointer select-none hover:text-[#e6edf3]">DD{sortArrow('maxDrawdownUsd')}</th>
                  <th onClick={() => handleSortClick('netPnlUsd')} className="py-1 px-1 text-right cursor-pointer select-none hover:text-[#e6edf3]">Xalis PnL{sortArrow('netPnlUsd')}</th>
                  <th onClick={() => handleSortClick('openCount')} className="py-1 px-1 text-right cursor-pointer select-none hover:text-[#e6edf3]">Açıq{sortArrow('openCount')}</th>
                  <th className="py-1 px-1 text-right">İdarə</th>
                </tr>
              </thead>
              <tbody>
                {sortedVariants.map((v) => {
                  const isSelected = v.variantId === selectedVariant?.variantId;
                  const isLiveChamp = v.variantId === activeChampionId;
                  return (
                    <tr
                      key={v.variantId}
                      onClick={() => {
                        setSelectedVariantId(v.variantId);
                        setSelectedOpenTradeId(null);
                      }}
                      className={`border-b border-[#151d2c] cursor-pointer ${
                        isSelected
                          ? 'bg-[#2962ff]/15'
                          : isLiveChamp
                            ? 'bg-[#f0b90b]/5 hover:bg-[#f0b90b]/10'
                            : 'hover:bg-[#0e1420]/60'
                      }`}
                    >
                      <td className="py-1 px-1.5 font-semibold text-[#e6edf3] max-w-[175px]">
                        <div className="flex items-center gap-1 truncate" title={v.name}>
                          {isLiveChamp && (
                            <span className="text-[9px] px-1 rounded bg-[#f0b90b]/20 text-[#f0b90b] border border-[#f0b90b]/40 font-bold flex-shrink-0">
                              {isViewingActiveYol ? 'CANLI' : 'ÇEMPİON'}
                            </span>
                          )}
                          <span className={`truncate ${isLiveChamp ? 'text-[#f0b90b]' : ''}`}>{v.name}</span>
                          {isSelected && <span className="text-[9px] px-1 rounded bg-[#2962ff]/30 text-[#58a6ff] flex-shrink-0">SEÇİLİ</span>}
                        </div>
                      </td>
                      <td className="py-1 px-1 whitespace-nowrap">
                        {!v.enabled ? (
                          <span className="text-[#7d8590]">DAYANDI</span>
                        ) : v.cooldownActive ? (
                          <span className="text-[#f0b90b]">CD</span>
                        ) : (
                          <span className="text-[#0ecb81]">AKTİV</span>
                        )}
                      </td>
                      <td className="py-1 px-1 text-right text-[#e6edf3]">{v.trades}</td>
                      <td className="py-1 px-1 text-right text-[#e6edf3]">{v.wins}/{v.losses}</td>
                      <td className="py-1 px-1 text-right text-[#e6edf3]">{v.winRate.toFixed(0)}%</td>
                      <td className="py-1 px-1 text-right text-[#e6edf3]">{v.profitFactor.toFixed(2)}</td>
                      <td className="py-1 px-1 text-right text-[#f6465d]">-{formatUsd(v.maxDrawdownUsd)}</td>
                      <td className={`py-1 px-1 text-right font-semibold ${v.netPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                        {formatUsd(v.netPnlUsd, true)}
                      </td>
                      <td className="py-1 px-1 text-right text-[#e6edf3] tabular-nums whitespace-nowrap">
                        {v.openCount}
                        {v.openCount > 0 && (
                          <span className={`ml-0.5 ${v.unrealizedPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                            ({formatUsd(v.unrealizedPnlUsd, true)})
                          </span>
                        )}
                      </td>
                      <td className="py-1 px-1 text-right" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          onClick={() => void handleToggle(v.variantId, !v.enabled)}
                          disabled={loading}
                          title={v.enabled ? 'Dayandır' : 'Aktiv et'}
                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-[#151d2c] bg-[#0e1420] text-[#e6edf3] hover:border-[#2962ff]"
                        >
                          {v.enabled ? <Pause className="w-2.5 h-2.5" /> : <Play className="w-2.5 h-2.5" />}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </aside>

      {replayTrade && (
        <TradeReplayModal trade={replayTrade} onClose={() => setReplayTrade(null)} />
      )}
    </div>
  );
};
