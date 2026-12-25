import React, { useState, useEffect } from 'react';
import { apiClient } from '../lib/apiClient';
import { formatUsd } from '../lib/formatters';
import { useMarketStore } from '../store/useMarketStore';
import type { JournalSummary, TradeRecord } from '@tradeos/shared';
import { BookOpen, RefreshCw, TrendingUp, TrendingDown, Award, PieChart, Shield, ChevronDown, ChevronUp, CandlestickChart } from 'lucide-react';
import { TradeReplayModal } from './TradeReplayModal';

interface StrategyMilestone {
  version: string;
  timestampMs: number;
  timeLabel: string;
  summary: string;
}

const STRATEGY_MILESTONES: StrategyMilestone[] = [
  {
    version: 'v2.9',
    timestampMs: Date.parse('2026-12-25T13:15:00Z'),
    timeLabel: '17:15',
    summary: 'Yol 1 Audit Düzəlişi + Paritet Telemetriyası: macroCounterTrendMinScore (84–86), XRPUSDT filtri, MACRO/MOMENTUM_RVOL/SMC çəkiləri, BE 1.8x, TWIN pillars_json/factor_telemetry_json yazılması',
  },
  {
    version: 'v2.8',
    timestampMs: Date.parse('2026-12-14T22:36:00Z'),
    timeLabel: '02:36',
    summary: '10 Müstəqil Qanad (klonsuz, bazasız bərabər rəqabət) + Bybit Maker GTX BBO-join (>=2 tick) & 25s chase düzəlişi',
  },
  {
    version: 'v2.7',
    timestampMs: Date.parse('2026-12-13T09:25:00Z'),
    timeLabel: '13:25',
    summary: 'Protected 2-Slot (Raund #3 Qalibi: 46 tr, 73.9% WR, PF 1.64, +$1,119.77, MDD -$383): 2-ci slot (minScore 72) yalnız 1-ci slot BE/TP1 qorunmasına keçəndə açılır',
  },
  {
    version: 'v2.6',
    timestampMs: Date.parse('2026-12-03T20:30:00Z'),
    timeLabel: '00:30',
    summary: 'Anti-Squeeze Qoruyucusu (COUNTER_IMPULSE_GUARD 1.2%): Aktiv >= 1.2% 15m sıçrayış/çöküş şamının içinə əks girişlər bloklandı (6s incident: PF 1.727 | 30gün: PF 1.470, +$7,012)',
  },
  {
    version: 'v2.5',
    timestampMs: Date.parse('2026-12-03T20:10:00Z'),
    timeLabel: '00:10',
    summary: '1:1 Kronos Eyniliyi: Lazımsız qoruyucular (MacroVeto, NoiseBand, MOMENTUM_RVOL, MGS əritməsi) çıxarıldı; 4-sütunlu (Funding+LIQ+SMC+CVD) konsensus, 8s Time-Decay və 0.35% risk ($175)',
  },
  {
    version: 'v2.4',
    timestampMs: Date.parse('2026-12-03T16:37:00Z'),
    timeLabel: '20:37',
    summary: 'Kronos 30d-WFA Kalibrasiyası (PF 1.556): 1.5:1 R:R (2.0x ATR SL / 3.0x ATR TP1), FundingArbitrage (0.004%/0.015%), LIQ_CLUSTERS sweep korreksiyası və 15m CVD udulması',
  },
  {
    version: 'v2.3',
    timestampMs: Date.parse('2026-12-02T17:45:00Z'),
    timeLabel: '21:45',
    summary: 'Mikrostruktur & Dayanıqlılıq: VPIN zəhərli axın vetosu, Delta-OFI, Kyle λ icra tənzimləməsi, 8-faktorlu FundingArbitrage (5%), 2-hallı YZ volatillik rejimi, L2 dərinlikli kağız icra, 8s funding və WFA/Upcomers $50K Monte Carlo auditi',
  },
  {
    version: 'v2.22',
    timestampMs: Date.parse('2026-12-02T14:20:00Z'),
    timeLabel: '18:20',
    summary: 'DEF-23..27 & ARCH-20..23: RSI [42..58] ölü zona, SENTIMENT_MACRO giriş sayğacından çıxarılması, 40% MGS çəki limiti, SOL >= 75% və aşağı-ATR 0.75% TP1',
  },
  {
    version: 'v2.21',
    timestampMs: Date.parse('2026-12-01T22:50:00Z'),
    timeLabel: '02:50',
    summary: 'DEF-20..22 & ARCH-19: Tək-faktor 100% hijack bloku (2+ faktor + 15m/1h təsdiq), DEGRADED makro vetosu, CVD 19% / LIQ 5% kalibrasiyası',
  },
  {
    version: 'v2.20',
    timestampMs: Date.parse('2026-12-01T21:40:00Z'),
    timeLabel: '01:40',
    summary: 'Dual-Horizon (15m ATR/Momentum + 1m Sniper): min SL/TP1 1.00%, 1% risk həcm limiti, 480s/78+ əks çıxış, AlphaRegistry 71/29 və telemetry',
  },
  {
    version: 'v2.14',
    timestampMs: Date.parse('2026-12-01T17:15:00Z'),
    timeLabel: '21:15',
    summary: 'Canlı WebSocket bazar axını (kline/aggTrade/markPrice/depth) Testnet-dən real Mainnet-ə (fstream.binance.com) keçirildi',
  },
  {
    version: 'v2.13',
    timestampMs: Date.parse('2026-12-01T16:40:00Z'),
    timeLabel: '20:40',
    summary: '20dəq+ zərərdən girişə qayıdanda başabaş çıxış (STALE_RECOVERY_EXIT) və 40dəq+ siqnal sönməsində TIME_DECAY_EXIT',
  },
  {
    version: 'v2.12',
    timestampMs: Date.parse('2026-12-01T15:45:00Z'),
    timeLabel: '19:45',
    summary: 'LOCAL_PAPER bazar qiyməti ilə şam-daxili dolum, TP1 sonrası entry+0.05% SL qoruması, İlkin SL və canlı giriş şamı markeri',
  },
  {
    version: 'v2.11',
    timestampMs: Date.parse('2026-12-01T15:25:00Z'),
    timeLabel: '19:25',
    summary: 'DEF-17..19: Sütun↔MGS tam sinxronizasiya (NEUTRAL=0), ORDER_FLOW_L2 uyğunlaşması və 90+ əks-axın vetosu',
  },
  {
    version: 'v2.10',
    timestampMs: Date.parse('2026-12-01T15:00:00Z'),
    timeLabel: '19:00',
    summary: 'DEF-07..16: >=0.35% BE, >=0.50% SL floor, 68% hədd, 0.55x NoiseBand, IOC>=75, IC/IR çəki cəzası, LOCAL_PAPER PnL',
  },
  {
    version: 'v2.9',
    timestampMs: Date.parse('2026-11-27T20:12:48Z'),
    timeLabel: '00:13',
    summary: 'DEF-01..06: 2-tick GTX offset + IOC fallback, 1-pozisiya kilidi, komissiya-şüurlu BE + ATR TP1, MGS işarə/IR/XRP scaling, 90s PnL cache',
  },
  {
    version: 'v2.8.1',
    timestampMs: Date.parse('2026-11-27T15:55:00Z'),
    timeLabel: '19:55',
    summary: 'LOCAL_PAPER Mainnet parity (0.02% GTX, -5022, OCO SL/TP) + aggTrade Last Price SL/TP & Watchdog sinxronizasiyası',
  },
  {
    version: 'v2.8',
    timestampMs: Date.parse('2026-11-27T14:40:00Z'),
    timeLabel: '18:40',
    summary: 'ARCH-16..18: 0.45% BE + 50% Partial TP, 5 dəq SL cooldown, dust filtr, pillar sinxronizasiyası',
  },
  {
    version: 'v2.7',
    timestampMs: Date.parse('2026-11-27T13:20:00Z'),
    timeLabel: '17:20',
    summary: 'ARCH-13..15: BTC/SOL tickSize/precision düzəlişi, NoiseBand chop qoruması, OrderFlow clamp, SMC çəki kalibrasiyası',
  },
  {
    version: 'v2.6',
    timestampMs: Date.parse('2026-11-27T11:25:00Z'),
    timeLabel: '15:25',
    summary: 'ARCH-10..12: 30% partial fill, 5 dəq dust kilidi, 30s əks siqnal təsdiqi',
  },
  {
    version: 'v2.5',
    timestampMs: Date.parse('2026-11-27T11:08:37Z'),
    timeLabel: '15:08',
    summary: 'İlk 120s əks çıxış bloku + Manual-only Cooldown',
  },
  {
    version: 'v2.4',
    timestampMs: Date.parse('2026-11-27T10:50:12Z'),
    timeLabel: '14:50',
    summary: 'ARCH-09: 3-Slot paralel mövqe (72%+ / 80%+ + risk kilidi)',
  },
  {
    version: 'v2.3',
    timestampMs: Date.parse('2026-11-27T10:15:00Z'),
    timeLabel: '14:15',
    summary: 'ARCH-05..08: Trailing 0.60% MFE / 35% giveback, post-fill SL/TP, sütun çəkiləri',
  },
  {
    version: 'v2.2',
    timestampMs: Date.parse('2026-11-26T23:12:58Z'),
    timeLabel: '03:13',
    summary: 'ARCH-01..04: 4 onluq SL/TP, min 0.30% SL, simmetrik SHORT, dust qoruması',
  },
  {
    version: 'v2.1',
    timestampMs: Date.parse('2026-11-26T21:28:00Z'),
    timeLabel: '01:28',
    summary: 'Fee-aware Trailing Stop (0.21% MFE) + 10x PropFirm sinxronizasiyası',
  },
];

export const TradeJournalPanel: React.FC = () => {
  const [journal, setJournal] = useState<JournalSummary | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [expandedMilestoneGroups, setExpandedMilestoneGroups] = useState<Record<string, boolean>>({});
  const [replayTrade, setReplayTrade] = useState<TradeRecord | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<string>(STRATEGY_MILESTONES[0]?.version ?? 'ALL');
  const [shadowStartedAt, setShadowStartedAt] = useState<number | null>(null);
  const [liveVariantByTradeId, setLiveVariantByTradeId] = useState<
    Record<string, { variantId: string; regimeId?: string }>
  >({});
  const propFirmStatus = useMarketStore((s) => s.propFirmStatus);
  const regimeStatus = useMarketStore((s) => s.regimeStatus);
  const activeCycle = propFirmStatus?.cycle ?? null;

  const formatWingShort = (variantIdOrName: string): string => {
    const match = variantIdOrName.match(/v28_([a-z0-9_]+)/i);
    const map: Record<string, string> = {
      v28_sweep_reclaim: 'Wing 1',
      v28_fast_be_xrp: 'Wing 2',
      v28_chop_scalp: 'Wing 3',
      v28_trend_rider: 'Wing 4',
      v28_sniper_78: 'Wing 5',
      v28_majors_only: 'Wing 6',
      v28_alts_strict: 'Wing 7',
      v28_micro_pure: 'Wing 8',
      v28_tight_defense: 'Wing 9',
      v28_multi_slot_3: 'Wing 10',
    };
    if (map[variantIdOrName]) return map[variantIdOrName];
    if (variantIdOrName.startsWith('Wing ')) return variantIdOrName.split(':')[0]!;
    return match ? variantIdOrName : variantIdOrName;
  };

  const promotionsDesc = [...(regimeStatus?.recentPromotions ?? [])].sort(
    (a, b) => b.promotedAt - a.promotedAt
  );
  const activeChampionName =
    regimeStatus?.regimes?.find((r) => r.regimeId === regimeStatus.activeYol)?.championName ??
    regimeStatus?.regimes?.find((r) => r.regimeId === regimeStatus.activeYol)?.championVariantId ??
    null;

  const resolveVariantLabel = (variantId: string, regimeId?: string): string => {
    const regimeMatch = regimeStatus?.regimes?.find(
      (r) => r.championVariantId === variantId || (regimeId && r.regimeId === regimeId && r.championVariantId === variantId)
    );
    if (regimeMatch?.championName) return regimeMatch.championName;
    if (variantId === 'v28_sweep_reclaim') return 'Yol 3.1: Sweep & Reclaim';
    if (variantId === 'v29_bear_2_1') return 'Yol 2.1: Sweep & Reclaim';
    if (variantId === 'v29_bull_1_1') return 'Yol 1.1: Trend Runner';
    if (variantId === 'v29_panic_4_1') return 'Yol 4.1: Panic Shield';
    return formatWingShort(variantId);
  };

  const resolveWingForTrade = (tradeTs: number, tradeId?: string): string | null => {
    if (tradeId) {
      const exact = liveVariantByTradeId[tradeId];
      if (exact?.variantId) {
        return resolveVariantLabel(exact.variantId, exact.regimeId);
      }
    }
    for (const p of promotionsDesc) {
      if (tradeTs >= p.promotedAt) {
        return formatWingShort(p.toVariantId);
      }
    }
    if (promotionsDesc.length > 0) {
      return formatWingShort(promotionsDesc[promotionsDesc.length - 1]!.fromVariantId);
    }
    return activeChampionName ? formatWingShort(activeChampionName) : null;
  };

  const fetchJournal = async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const [data, lb, liveSlugs] = await Promise.all([
        apiClient.getJournal(500, 0),
        apiClient.getShadowLeaderboard().catch(() => null),
        apiClient.getSlugsTrades(undefined, 200, 'LIVE').catch(() => null),
      ]);
      setJournal(data);
      if (lb?.startedAt) setShadowStartedAt(lb.startedAt);
      if (liveSlugs?.trades) {
        const nextMap: Record<string, { variantId: string; regimeId?: string }> = {};
        for (const st of liveSlugs.trades) {
          const cleanId = st.id.replace(/^live_/, '');
          nextMap[cleanId] = {
            variantId: st.variant_id,
            regimeId: (st as { regime_id?: string }).regime_id,
          };
        }
        setLiveVariantByTradeId(nextMap);
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to load trade journal');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchJournal();
  }, []);

  const allTrades = journal?.trades || [];
  const selectedIdx = STRATEGY_MILESTONES.findIndex((m) => m.version === selectedVersion);
  const trades =
    selectedVersion === 'CYCLE_ACTIVE' && activeCycle?.startedAt
      ? allTrades.filter((t) => (t.opened_at || t.closed_at || 0) >= activeCycle.startedAt)
      : selectedVersion === 'SHADOW_WINDOW' && shadowStartedAt
      ? allTrades.filter((t) => (t.opened_at || t.closed_at || 0) >= shadowStartedAt)
      : selectedVersion === 'ALL' || selectedIdx < 0
      ? allTrades
      : allTrades.filter((t) => {
          const ts = t.opened_at || t.closed_at || 0;
          const minTs = STRATEGY_MILESTONES[selectedIdx].timestampMs;
          const maxTs = selectedIdx === 0 ? Infinity : STRATEGY_MILESTONES[selectedIdx - 1].timestampMs;
          return ts >= minTs && ts < maxTs;
        });

  const totalFees = trades.reduce((acc, t) => acc + (t.fees_usd || 0), 0);
  const totalNetPnl = trades.reduce((acc, t) => acc + ((t.realized_pnl || 0) - (t.fees_usd || 0)), 0);

  const computedStats = (() => {
    if (selectedVersion === 'ALL' && journal && trades.length === journal.totalTrades) {
      return {
        winRate: journal.winRate,
        profitFactor: journal.profitFactor,
        maxDrawdown: journal.maxDrawdown,
        maxDrawdownUsd: journal.maxDrawdownUsd ?? 0,
        kellyCriterion: journal.kellyCriterion,
        totalTrades: journal.totalTrades,
      };
    }
    const n = trades.length;
    if (n === 0) {
      return { winRate: 0, profitFactor: 0, maxDrawdown: 0, maxDrawdownUsd: 0, kellyCriterion: 0, totalTrades: 0 };
    }
    let wins = 0;
    let gw = 0;
    let gl = 0;
    const chrono = [...trades].sort((a, b) => (a.closed_at || a.opened_at || 0) - (b.closed_at || b.opened_at || 0));
    let eq = 0;
    let peak = 0;
    let maxDdUsd = 0;
    for (const t of chrono) {
      const net = (t.realized_pnl || 0) - (t.fees_usd || 0);
      if (net > 0) {
        wins++;
        gw += net;
      } else {
        gl += Math.abs(net);
      }
      eq += net;
      if (eq > peak) peak = eq;
      const dd = peak - eq;
      if (dd > maxDdUsd) maxDdUsd = dd;
    }
    const wrFrac = wins / n;
    const pf = gl > 0 ? gw / gl : gw > 0 ? 99.99 : 0;
    const avgW = wins > 0 ? gw / wins : 0;
    const losses = n - wins;
    const avgL = losses > 0 ? gl / losses : 0;
    const kelly = avgW > 0 && avgL > 0 ? Math.max(0, wrFrac - (1 - wrFrac) / (avgW / avgL)) : 0;
    return {
      winRate: wrFrac * 100,
      profitFactor: pf,
      maxDrawdown: maxDdUsd / 50000,
      maxDrawdownUsd: maxDdUsd,
      kellyCriterion: kelly,
      totalTrades: n,
    };
  })();

  return (
    <div className="flex flex-col h-full bg-[#080c14] border border-[#151d2c] rounded-lg p-3 font-mono text-xs select-none">
      {/* Top Bar with Version Selector & Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 mb-3 border-b border-[#151d2c]">
        <div className="flex items-center space-x-2">
          <BookOpen className="w-4 h-4 text-[#2962ff]" />
          <span className="font-bold text-[#e6edf3]">Verified Trade Journal & Quant Analytics</span>
        </div>
        <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
          <select
            aria-label="Strategiya versiyası"
            value={selectedVersion}
            onChange={(e) => setSelectedVersion(e.target.value)}
            className="min-w-0 max-w-full flex-1 sm:flex-initial px-2.5 py-1 rounded bg-[#0d1422] border border-[#2962ff]/40 text-[#e6edf3] text-xs font-mono focus:outline-none focus:border-[#2962ff] cursor-pointer"
          >
            {activeCycle && (
              <option value="CYCLE_ACTIVE">
                Dövrə #{activeCycle.cycleNumber} (Aktiv Fon)
              </option>
            )}
            {shadowStartedAt && (
              <option value="SHADOW_WINDOW">
                Kölgə Yarışı Pəncərəsi
              </option>
            )}
            {STRATEGY_MILESTONES.map((m, idx) => (
              <option key={m.version} value={m.version}>
                {m.version}{idx === 0 ? ' (Aktiv)' : ''} — {m.timeLabel}
              </option>
            ))}
            <option value="ALL">Hamısı (Ümumi)</option>
          </select>
          <button
            onClick={fetchJournal}
            disabled={isLoading}
            className="flex items-center space-x-1 px-2.5 py-1 rounded bg-[#151d2c] text-[#7d8590] hover:text-[#e6edf3] transition-colors"
          >
            <RefreshCw className={`w-3 h-3 ${isLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="mb-2 p-1.5 rounded bg-[#f6465d]/10 border border-[#f6465d]/30 text-[#f6465d] text-[11px]">
          {errorMsg}
        </div>
      )}

      {/* Top 7 Stat Cards (including Total Commissions & Net PnL) */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 mb-3">
        <div className="bg-[#020305] p-2 rounded border border-[#151d2c]">
          <div className="text-[10px] text-[#7d8590] uppercase flex items-center justify-between">
            <span>Win Rate</span>
            <Award className="w-3 h-3 text-[#f0b90b]" />
          </div>
          <div className="text-base font-bold text-[#e6edf3] mt-0.5">
            {journal ? `${computedStats.winRate.toFixed(1)}%` : '--'}
          </div>
        </div>

        <div className="bg-[#020305] p-2 rounded border border-[#151d2c]">
          <div className="text-[10px] text-[#7d8590] uppercase flex items-center justify-between">
            <span>Profit Factor</span>
            <TrendingUp className="w-3 h-3 text-[#0ecb81]" />
          </div>
          <div className="text-base font-bold text-[#e6edf3] mt-0.5">
            {journal ? computedStats.profitFactor.toFixed(2) : '--'}
          </div>
        </div>

        <div className="bg-[#020305] p-2 rounded border border-[#151d2c]">
          <div className="text-[10px] text-[#7d8590] uppercase flex items-center justify-between">
            <span>Max Drawdown</span>
            <TrendingDown className="w-3 h-3 text-[#f6465d]" />
          </div>
          <div className="text-base font-bold text-[#f6465d] mt-0.5" data-testid="journal-max-drawdown">
            {journal ? (
              <>
                <span>{`${(computedStats.maxDrawdown * 100).toFixed(1)}%`}</span>
                <span className="text-xs font-normal text-[#7d8590] ml-1.5">
                  {`(-$${computedStats.maxDrawdownUsd.toFixed(2)})`}
                </span>
              </>
            ) : (
              '--'
            )}
          </div>
        </div>

        <div className="bg-[#020305] p-2 rounded border border-[#151d2c]">
          <div className="text-[10px] text-[#7d8590] uppercase flex items-center justify-between">
            <span>Kelly Criterion</span>
            <PieChart className="w-3 h-3 text-[#2962ff]" />
          </div>
          <div className="text-base font-bold text-[#e6edf3] mt-0.5">
            {journal ? `${(computedStats.kellyCriterion * 100).toFixed(1)}%` : '--'}
          </div>
        </div>

        <div className="bg-[#020305] p-2 rounded border border-[#151d2c]">
          <div className="text-[10px] text-[#7d8590] uppercase flex items-center justify-between">
            <span>Total Trades</span>
            <Shield className="w-3 h-3 text-[#7d8590]" />
          </div>
          <div className="text-base font-bold text-[#e6edf3] mt-0.5">
            {journal ? computedStats.totalTrades : '--'}
          </div>
        </div>

        <div className="bg-[#020305] p-2 rounded border border-[#f0b90b]/30">
          <div className="text-[10px] text-[#7d8590] uppercase flex items-center justify-between">
            <span>Ümumi Komissiya</span>
          </div>
          <div className="text-base font-bold text-[#f0b90b] mt-0.5" data-testid="journal-total-fees">
            {journal ? `-$${totalFees.toFixed(2)}` : '--'}
          </div>
        </div>

        <div className="bg-[#020305] p-2 rounded border border-[#151d2c]">
          <div className="text-[10px] text-[#7d8590] uppercase flex items-center justify-between">
            <span>Xalis PnL (Net)</span>
            {propFirmStatus?.needsTopUp && (
              <span className="text-[9px] text-[#f0b90b] font-semibold">10x Fon</span>
            )}
          </div>
          <div
            className={`text-base font-bold mt-0.5 flex flex-wrap items-baseline gap-1.5 ${totalNetPnl >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}
            data-testid="journal-net-pnl"
          >
            <span>{journal ? formatUsd(totalNetPnl, true) : '--'}</span>
            {journal && propFirmStatus?.needsTopUp && (
              <span className="text-[11px] font-semibold text-[#f0b90b] tabular-nums">
                ({formatUsd(totalNetPnl * 10, true)})
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="mb-2 text-[11px] text-[#7d8590]">
        Xalis PnL = Brüt PnL − Komissiya (komissiya həm qazancda, həm zərərdə hesabdan çıxılır).
      </div>

      {/* Trades Table */}
      {trades.length === 0 ? (
        <div className="flex flex-col items-center justify-center h-40 text-[#7d8590]">
          <span className="text-xs">No closed trades recorded in SQLite WAL database yet</span>
          <span className="text-[10px] text-[#484f58] mt-1">Completed orders will be logged and audited here</span>
        </div>
      ) : (
        <div className="overflow-x-auto md:overflow-y-auto md:max-h-[340px] custom-scrollbar flex-1">
          {/* Mobile Trade Journal Cards (< md) */}
          <div data-testid="trade-journal-mobile-cards" className="md:hidden space-y-2">
            {(() => {
              let milestoneIdx = selectedVersion === 'ALL' || selectedIdx < 0 ? 0 : selectedIdx;
              let insertedShadow = !shadowStartedAt;
              let insertedCycle = !activeCycle?.startedAt;
              const formatShortMarker = (ms: number) => {
                const d = new Date(ms);
                const dd = String(d.getDate()).padStart(2, '0');
                const mm = String(d.getMonth() + 1).padStart(2, '0');
                const hh = String(d.getHours()).padStart(2, '0');
                const min = String(d.getMinutes()).padStart(2, '0');
                return `${dd}.${mm} ${hh}:${min}`;
              };
              const mobileItems: React.ReactNode[] = [];
              const pushShadowCard = () => {
                if (!shadowStartedAt) return;
                mobileItems.push(
                  <div
                    key="mobile-marker-shadow"
                    className="p-2 rounded border border-[#f0b90b]/50 bg-[#f0b90b]/10 text-[10px] space-y-0.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="px-1.5 py-0.5 rounded bg-[#f0b90b]/25 text-[#f0b90b] font-bold border border-[#f0b90b]/50">
                        KÖLGƏ YARIŞI
                      </span>
                      <span className="text-[#e6edf3] font-semibold">
                        Başlanğıc ({formatShortMarker(shadowStartedAt)})
                      </span>
                    </div>
                  </div>
                );
              };
              const pushCycleCard = () => {
                if (!activeCycle?.startedAt) return;
                mobileItems.push(
                  <div
                    key={`mobile-marker-cycle-${activeCycle.cycleNumber}`}
                    className="p-2 rounded border border-[#8b5cf6]/50 bg-[#8b5cf6]/10 text-[10px] space-y-0.5"
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="px-1.5 py-0.5 rounded bg-[#8b5cf6]/25 text-[#c4b5fd] font-bold border border-[#8b5cf6]/50">
                        DÖVRƏ #{activeCycle.cycleNumber}
                      </span>
                      <span className="text-[#e6edf3] font-semibold">
                        Aktiv Fon ({formatShortMarker(activeCycle.startedAt)})
                      </span>
                    </div>
                  </div>
                );
              };

              for (const t of trades) {
                const tradeTs = t.opened_at || t.closed_at || 0;
                if (!insertedShadow && shadowStartedAt && shadowStartedAt >= tradeTs) {
                  pushShadowCard();
                  insertedShadow = true;
                }
                if (!insertedCycle && activeCycle?.startedAt && activeCycle.startedAt >= tradeTs) {
                  pushCycleCard();
                  insertedCycle = true;
                }
                const group: StrategyMilestone[] = [];
                while (
                  milestoneIdx < STRATEGY_MILESTONES.length &&
                  STRATEGY_MILESTONES[milestoneIdx].timestampMs >= tradeTs
                ) {
                  group.push(STRATEGY_MILESTONES[milestoneIdx]);
                  milestoneIdx++;
                }
                if (group.length > 0) {
                  const groupKey = group.map((g) => g.version).join('-');
                  const isExpanded = Boolean(expandedMilestoneGroups[groupKey]);
                  const versionLabel =
                    group.length === 1
                      ? group[0].version
                      : `${group[group.length - 1].version}–${group[0].version}`;
                  const summaryLabel =
                    group.length === 1
                      ? `${group[0].timeLabel} · ${group[0].summary}`
                      : `${group.length} sistem dəyişikliyi — bax`;
                  mobileItems.push(
                    <div
                      key={`mobile-milestone-${groupKey}`}
                      onClick={() =>
                        setExpandedMilestoneGroups((prev) => ({
                          ...prev,
                          [groupKey]: !prev[groupKey],
                        }))
                      }
                      className="p-2 rounded border border-[#2962ff]/30 bg-[#2962ff]/10 text-[10px] cursor-pointer space-y-1"
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="px-1.5 py-0.5 rounded bg-[#2962ff]/25 text-[#60a5fa] font-bold border border-[#2962ff]/40 flex-shrink-0">
                            {versionLabel}
                          </span>
                          <span className="text-[#e6edf3] font-semibold truncate">{summaryLabel}</span>
                        </div>
                        {isExpanded ? <ChevronUp className="w-3.5 h-3.5 text-[#60a5fa] flex-shrink-0" /> : <ChevronDown className="w-3.5 h-3.5 text-[#60a5fa] flex-shrink-0" />}
                      </div>
                      {isExpanded && (
                        <div className="pt-1 border-t border-[#2962ff]/20 space-y-1">
                          {group.map((m) => (
                            <div key={m.version} className="text-[#e6edf3]">
                              <span className="font-bold text-[#60a5fa] mr-1">{m.version}</span>
                              <span className="text-[#7d8590] mr-1">{m.timeLabel}</span>
                              <span>{m.summary}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                }

                const isLong = t.side === 'BUY';
                const isWin = t.realized_pnl >= 0;
                const fee = t.fees_usd || 0;
                const netPnl = (t.realized_pnl || 0) - fee;
                const isNetWin = netPnl >= 0;
                const priceDecimals = t.entry_price < 10 ? 4 : 2;
                const dateStr = t.closed_at
                  ? new Date(t.closed_at).toLocaleString('az-AZ', {
                      timeZone: 'Asia/Baku',
                      day: '2-digit',
                      month: '2-digit',
                      hour: '2-digit',
                      minute: '2-digit',
                      hour12: false,
                    })
                  : '--';

                mobileItems.push(
                  <div key={`mobile-trade-${t.id}`} className="p-2.5 rounded border border-[#151d2c] bg-[#020305] space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-[#e6edf3]">{t.symbol}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${isLong ? 'bg-[#0ecb81]/15 text-[#0ecb81]' : 'bg-[#f6465d]/15 text-[#f6465d]'}`}>
                          {t.side}
                        </span>
                      </div>
                      <div className={`font-bold tabular-nums font-mono text-xs ${isNetWin ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                        <span>{formatUsd(netPnl, true)}</span>
                        {propFirmStatus?.needsTopUp && (
                          <span className="text-[10px] font-semibold text-[#f0b90b] ml-1">
                            ({formatUsd(netPnl * 10, true)})
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-[#7d8590] tabular-nums font-mono">
                      <span>
                        {t.entry_price.toFixed(priceDecimals)} → {t.exit_price ? t.exit_price.toFixed(priceDecimals) : '--'} · Qty {Number(t.quantity.toFixed(4))}
                      </span>
                      <span>
                        Brüt: <span className={isWin ? 'text-[#0ecb81]' : 'text-[#f6465d]'}>{formatUsd(t.realized_pnl, true)}</span> · Kom: <span className="text-[#f0b90b]">{`-$${fee.toFixed(2)}`}</span>
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-[#151d2c]/60">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[10px] text-[#7d8590] flex-shrink-0">{dateStr}</span>
                        <span className="px-1.5 py-0.5 rounded text-[10px] bg-[#151d2c] text-[#7d8590] truncate">
                          {t.exit_reason || 'NORMAL'}
                        </span>
                      </div>
                      <button
                        type="button"
                        data-testid="trade-replay-btn-mobile"
                        onClick={() => setReplayTrade(t)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[#2962ff]/15 hover:bg-[#2962ff]/30 text-[#60a5fa] border border-[#2962ff]/30 text-[10px] font-semibold flex-shrink-0"
                      >
                        <CandlestickChart className="w-3 h-3" />
                        <span>Bax</span>
                      </button>
                    </div>
                  </div>
                );
              }
              if (!insertedShadow && selectedVersion !== 'CYCLE_ACTIVE') pushShadowCard();
              if (!insertedCycle && selectedVersion !== 'SHADOW_WINDOW') pushCycleCard();
              return mobileItems;
            })()}
          </div>

          <table className="hidden md:table w-full text-left">
            <thead>
              <tr className="text-[10px] uppercase text-[#7d8590] border-b border-[#151d2c]/60">
                <th className="py-1.5 px-2">Time</th>
                <th className="py-1.5 px-2">Symbol</th>
                <th className="py-1.5 px-2">Side</th>
                <th className="py-1.5 px-2 text-right tabular-nums font-mono">Entry</th>
                <th className="py-1.5 px-2 text-right tabular-nums font-mono">Exit</th>
                <th className="py-1.5 px-2 text-right tabular-nums font-mono">Qty</th>
                <th className="py-1.5 px-2 text-right tabular-nums font-mono">Brüt PnL</th>
                <th className="py-1.5 px-2 text-right tabular-nums font-mono">Komissiya</th>
                <th className="py-1.5 px-2 text-right tabular-nums font-mono">Xalis (Net)</th>
                <th className="py-1.5 px-2">Reason</th>
                <th className="py-1.5 px-2 text-right">Qrafik</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#151d2c]/40">
              {(() => {
                let milestoneIdx = selectedVersion === 'ALL' || selectedIdx < 0 ? 0 : selectedIdx;
                let promoIdx = 0;
                let insertedShadow = !shadowStartedAt;
                let insertedCycle = !activeCycle?.startedAt;
                const formatShortMarker = (ms: number) => {
                  const d = new Date(ms);
                  const dd = String(d.getDate()).padStart(2, '0');
                  const mm = String(d.getMonth() + 1).padStart(2, '0');
                  const hh = String(d.getHours()).padStart(2, '0');
                  const min = String(d.getMinutes()).padStart(2, '0');
                  return `${dd}.${mm} ${hh}:${min}`;
                };
                const pushShadowRow = (rowsArr: React.ReactNode[]) => {
                  if (!shadowStartedAt) return;
                  rowsArr.push(
                    <tr
                      key="marker-shadow-arena"
                      data-testid="shadow-arena-marker-row"
                      className="bg-[#f0b90b]/15 border-y border-[#f0b90b]/50"
                    >
                      <td colSpan={11} className="py-1.5 px-2 text-[10px]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center space-x-2">
                            <span className="px-1.5 py-0.5 rounded bg-[#f0b90b]/25 text-[#f0b90b] font-bold border border-[#f0b90b]/50">
                              KÖLGƏ YARIŞI
                            </span>
                            <span className="text-[#e6edf3] font-semibold">
                              Canlı vs Kölgə Yarışı Başlanğıcı ({formatShortMarker(shadowStartedAt)})
                            </span>
                          </div>
                          <span className="text-[#f0b90b] font-semibold">
                            ▲ Yuxarıdakılar Kölgə Yarışı ilə 1-ə-1 eyni pəncərədir
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                };
                const pushCycleRow = (rowsArr: React.ReactNode[]) => {
                  if (!activeCycle?.startedAt) return;
                  rowsArr.push(
                    <tr
                      key={`marker-cycle-${activeCycle.cycleNumber}`}
                      data-testid="active-cycle-marker-row"
                      className="bg-[#8b5cf6]/15 border-y border-[#8b5cf6]/50"
                    >
                      <td colSpan={11} className="py-1.5 px-2 text-[10px]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center space-x-2">
                            <span className="px-1.5 py-0.5 rounded bg-[#8b5cf6]/25 text-[#c4b5fd] font-bold border border-[#8b5cf6]/50">
                              DÖVRƏ #{activeCycle.cycleNumber}
                            </span>
                            <span className="text-[#e6edf3] font-semibold">
                              Aktiv Fon Hesabı Başlanğıcı ({formatShortMarker(activeCycle.startedAt)})
                            </span>
                          </div>
                          <span className="text-[#c4b5fd] font-semibold">
                            ▲ Yuxarıdakılar hazırkı Dövrə #{activeCycle.cycleNumber}-də açılıb
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                };
                const rows: React.ReactNode[] = [];
                for (const t of trades) {
                  const tradeTs = t.opened_at || t.closed_at || 0;
                  if (!insertedShadow && shadowStartedAt && shadowStartedAt >= tradeTs) {
                    pushShadowRow(rows);
                    insertedShadow = true;
                  }
                  if (!insertedCycle && activeCycle?.startedAt && activeCycle.startedAt >= tradeTs) {
                    pushCycleRow(rows);
                    insertedCycle = true;
                  }
                  while (
                    promoIdx < promotionsDesc.length &&
                    promotionsDesc[promoIdx]!.promotedAt >= tradeTs
                  ) {
                    const promo = promotionsDesc[promoIdx]!;
                    promoIdx++;
                    rows.push(
                      <tr
                        key={`promo-${promo.id}-${promo.promotedAt}`}
                        className="bg-[#0ecb81]/10 border-y border-[#0ecb81]/40"
                      >
                        <td colSpan={11} className="py-1.5 px-2 text-[10px]">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center space-x-2">
                              <span className="px-1.5 py-0.5 rounded bg-[#0ecb81]/25 text-[#0ecb81] font-bold border border-[#0ecb81]/40">
                                ÇEMPİON DƏYİŞDİ
                              </span>
                              <span className="text-[#e6edf3] font-semibold">
                                {formatWingShort(promo.fromVariantId)} → {formatWingShort(promo.toVariantId)} ({formatShortMarker(promo.promotedAt)})
                              </span>
                            </div>
                            <span className="text-[#0ecb81] font-semibold">
                              ▲ Yuxarıdakılar {formatWingShort(promo.toVariantId)} ilə açılıb
                            </span>
                          </div>
                        </td>
                      </tr>
                    );
                  }
                  const group: StrategyMilestone[] = [];
                  while (
                    milestoneIdx < STRATEGY_MILESTONES.length &&
                    STRATEGY_MILESTONES[milestoneIdx].timestampMs >= tradeTs
                  ) {
                    group.push(STRATEGY_MILESTONES[milestoneIdx]);
                    milestoneIdx++;
                  }

                  if (group.length > 0) {
                    const groupKey = group.map((g) => g.version).join('-');
                    const isExpanded = Boolean(expandedMilestoneGroups[groupKey]);
                    const versionLabel =
                      group.length === 1
                        ? group[0].version
                        : `${group[group.length - 1].version}–${group[0].version}`;
                    const summaryLabel =
                      group.length === 1
                        ? `${group[0].timeLabel} · ${group[0].summary}`
                        : `${group.length} sistem dəyişikliyi — ətraflı bax`;

                    rows.push(
                      <tr
                        key={`milestone-${groupKey}`}
                        data-testid="strategy-milestone-row"
                        onClick={() =>
                          setExpandedMilestoneGroups((prev) => ({
                            ...prev,
                            [groupKey]: !prev[groupKey],
                          }))
                        }
                        className="bg-[#2962ff]/10 border-y border-[#2962ff]/30 cursor-pointer hover:bg-[#2962ff]/15 transition-colors"
                      >
                        <td colSpan={11} className="py-1.5 px-2 text-[10px]">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center space-x-2">
                              <span className="px-1.5 py-0.5 rounded bg-[#2962ff]/25 text-[#60a5fa] font-bold border border-[#2962ff]/40">
                                {versionLabel}
                              </span>
                              <span className="text-[#e6edf3] font-semibold">{summaryLabel}</span>
                            </div>
                            <div className="flex items-center space-x-2 text-[#60a5fa] font-semibold">
                              <span>▲ Yuxarıdakılar sonradır</span>
                              {isExpanded ? (
                                <ChevronUp className="w-3.5 h-3.5" />
                              ) : (
                                <ChevronDown className="w-3.5 h-3.5" />
                              )}
                            </div>
                          </div>
                          {isExpanded && (
                            <div className="mt-2 pt-2 border-t border-[#2962ff]/20 space-y-1">
                              {group.map((m) => (
                                <div key={m.version} className="flex items-center space-x-2 text-[10px]">
                                  <span className="px-1.5 py-0.5 rounded bg-[#2962ff]/20 text-[#60a5fa] font-bold">
                                    {m.version}
                                  </span>
                                  <span className="text-[#7d8590]">{m.timeLabel}</span>
                                  <span className="text-[#e6edf3]">{m.summary}</span>
                                </div>
                              ))}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  }

                  const isLong = t.side === 'BUY';
                  const isWin = t.realized_pnl >= 0;
                  const fee = t.fees_usd || 0;
                  const netPnl = (t.realized_pnl || 0) - fee;
                  const isNetWin = netPnl >= 0;
                  const priceDecimals = t.entry_price < 10 ? 4 : 2;
                  const dateStr = t.closed_at
                    ? new Date(t.closed_at).toLocaleString('az-AZ', {
                        timeZone: 'Asia/Baku',
                        day: '2-digit',
                        month: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                        hour12: false,
                      })
                    : '--';

                  const wingBadge = resolveWingForTrade(tradeTs, t.id);
                  rows.push(
                    <tr key={t.id} className="hover:bg-[#151d2c]/30 transition-colors">
                      <td className="py-2 px-2 text-[#7d8590] whitespace-nowrap">{dateStr}</td>
                      <td className="py-2 px-2 font-semibold text-[#e6edf3]">{t.symbol}</td>
                      <td className="py-2 px-2">
                        <span className={`font-bold ${isLong ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                          {t.side}
                        </span>
                      </td>
                      <td className="py-2 px-2 text-[#e6edf3] text-right tabular-nums font-mono">{t.entry_price.toFixed(priceDecimals)}</td>
                      <td className="py-2 px-2 text-[#e6edf3] text-right tabular-nums font-mono">{t.exit_price ? t.exit_price.toFixed(priceDecimals) : '--'}</td>
                      <td className="py-2 px-2 text-[#7d8590] text-right tabular-nums font-mono">{Number(t.quantity.toFixed(4))}</td>
                      <td className={`py-2 px-2 font-bold text-right tabular-nums font-mono ${isWin ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                        {formatUsd(t.realized_pnl, true)}
                      </td>
                      <td className="py-2 px-2 text-[#f0b90b] text-right tabular-nums font-mono">{`-$${fee.toFixed(2)}`}</td>
                      <td className={`py-2 px-2 font-bold text-right tabular-nums font-mono whitespace-nowrap ${isNetWin ? 'text-[#0ecb81]' : 'text-[#f6465d]'}`}>
                        <span>{formatUsd(netPnl, true)}</span>
                        {propFirmStatus?.needsTopUp && (
                          <span className="text-[10px] font-semibold text-[#f0b90b] ml-1.5">
                            ({formatUsd(netPnl * 10, true)})
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-2">
                        <div className="flex items-center space-x-1">
                          {wingBadge && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#2962ff]/15 text-[#60a5fa] border border-[#2962ff]/30 whitespace-nowrap">
                              {wingBadge}
                            </span>
                          )}
                          <span className="px-1.5 py-0.5 rounded text-[10px] bg-[#151d2c] text-[#7d8590]">
                            {t.exit_reason || 'NORMAL'}
                          </span>
                        </div>
                      </td>
                      <td className="py-2 px-2 text-right">
                        <button
                          type="button"
                          data-testid="trade-replay-btn"
                          onClick={() => setReplayTrade(t)}
                          title="Əməliyyatın tarixi qrafikinə bax"
                          className="inline-flex items-center space-x-1 px-2 py-0.5 rounded bg-[#2962ff]/15 hover:bg-[#2962ff]/30 text-[#60a5fa] border border-[#2962ff]/30 text-[10px] font-semibold transition-colors"
                        >
                          <CandlestickChart className="w-3 h-3" />
                          <span>Bax</span>
                        </button>
                      </td>
                    </tr>
                  );
                }
                if (!insertedShadow && selectedVersion !== 'CYCLE_ACTIVE') {
                  pushShadowRow(rows);
                }
                if (!insertedCycle && selectedVersion !== 'SHADOW_WINDOW') {
                  pushCycleRow(rows);
                }
                return rows;
              })()}
            </tbody>
          </table>
        </div>
      )}

      {replayTrade && (
        <TradeReplayModal trade={replayTrade} onClose={() => setReplayTrade(null)} />
      )}
    </div>
  );
};
