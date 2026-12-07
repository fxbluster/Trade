import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Award,
  CandlestickChart,
  FlaskConical,
  Pause,
  Percent,
  Play,
  RefreshCw,
  RotateCcw,
  Shield,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import type {
  ShadowLeaderboardResponse,
  ShadowTradeRecord,
  TradeRecord,
} from '@tradeos/shared';
import { apiClient } from '../lib/apiClient';
import { formatUsd } from '../lib/formatters';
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

function toReplayTrade(t: ShadowTradeRecord): TradeRecord {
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
    be_price: null,
    is_breakeven: t.is_breakeven,
    peak_price: t.peak_price,
    peak_mfe: t.peak_mfe,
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

export const ShadowArenaPanel: React.FC = () => {
  const [leaderboard, setLeaderboard] = useState<ShadowLeaderboardResponse | null>(null);
  const [trades, setTrades] = useState<ShadowTradeRecord[]>([]);
  const [selectedVariantId, setSelectedVariantId] = useState<string>('v26_control');
  const [replayTrade, setReplayTrade] = useState<TradeRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      setError(null);
      const [lb, tr] = await Promise.all([
        apiClient.getShadowLeaderboard(),
        apiClient.getShadowTrades(selectedVariantId || undefined, 100),
      ]);
      setLeaderboard(lb);
      setTrades(tr.trades);
      if (lb.variants.length > 0 && !lb.variants.some((v) => v.variantId === selectedVariantId)) {
        setSelectedVariantId(lb.variants[0]!.variantId);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [selectedVariantId]);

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

  const baseline = leaderboard?.liveBaseline;
  const selectedVariant = useMemo(
    () => leaderboard?.variants.find((v) => v.variantId === selectedVariantId) ?? leaderboard?.variants[0] ?? null,
    [leaderboard, selectedVariantId]
  );

  const openTrades = useMemo(() => trades.filter((t) => t.status !== 'CLOSED'), [trades]);
  const closedTrades = useMemo(() => trades.filter((t) => t.status === 'CLOSED'), [trades]);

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

    const equity = 50_000 + totalNet;
    const targetProgressPct = Math.max(0, Math.min(100, (totalNet / 2_500) * 100));
    const maxDdUsd = selectedVariant?.maxDrawdownUsd ?? 0;
    const maxDdPct = (maxDdUsd / 50_000) * 100;
    const dailyRemaining = Math.max(0, 1_250 + Math.min(0, dailyNet));
    const trailingRemaining = Math.max(0, 2_500 - maxDdUsd);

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
  }, [closedTrades, selectedVariant]);

  return (
    <div className="space-y-2.5 text-xs">
      {/* 1. Top Arena Leaderboard Strip */}
      <div className="bg-[#080c14] border border-[#151d2c] rounded-lg p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#151d2c] pb-2">
          <div className="flex items-center gap-2">
            <FlaskConical className="w-4 h-4 text-[#00bcd4]" />
            <span className="font-bold text-[#e6edf3] text-sm">
              Live Shadow Arena — Kölgə Yarışı
            </span>
            {leaderboard && (
              <span className="text-[11px] text-[#7d8590] tabular-nums">
                Başlanğıc: {formatTimeFull(leaderboard.startedAt)}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void loadData()}
              disabled={loading}
              className="flex items-center gap-1 px-2.5 py-1 rounded border border-[#151d2c] bg-[#0e1420] text-[#e6edf3] hover:border-[#2962ff]"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Yenilə</span>
            </button>
            <button
              type="button"
              onClick={() => void handleReset()}
              disabled={loading}
              className="flex items-center gap-1 px-2.5 py-1 rounded border border-[#f6465d]/40 bg-[#f6465d]/10 text-[#f6465d] hover:bg-[#f6465d]/20"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Yarışı Sıfırla</span>
            </button>
          </div>
        </div>

        {error && (
          <div className="px-3 py-2 rounded border border-[#f6465d]/40 bg-[#f6465d]/10 text-[#f6465d]">
            {error}
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse tabular-nums">
            <thead>
              <tr className="border-b border-[#151d2c] text-[#7d8590] text-[11px]">
                <th className="py-1.5 px-2">Variant</th>
                <th className="py-1.5 px-2">Status</th>
                <th className="py-1.5 px-2 text-right">Əməliyyat</th>
                <th className="py-1.5 px-2 text-right">Q / Z</th>
                <th className="py-1.5 px-2 text-right">Win Rate</th>
                <th className="py-1.5 px-2 text-right">PF</th>
                <th className="py-1.5 px-2 text-right">Max DD</th>
                <th className="py-1.5 px-2 text-right">Xalis PnL</th>
                <th className="py-1.5 px-2 text-right">Açıq</th>
                <th className="py-1.5 px-2 text-right">İdarə</th>
              </tr>
            </thead>
            <tbody>
              {baseline && (
                <tr className="border-b border-[#151d2c] bg-[#0e1420]/80 font-semibold">
                  <td className="py-1.5 px-2 text-[#f0b90b]">
                    {baseline.label} ({baseline.brokerMode})
                  </td>
                  <td className="py-1.5 px-2 text-[#0ecb81]">CANLI</td>
                  <td className="py-1.5 px-2 text-right text-[#e6edf3]">{baseline.trades}</td>
                  <td className="py-1.5 px-2 text-right text-[#e6edf3]">
                    {baseline.wins} / {baseline.losses}
                  </td>
                  <td className="py-1.5 px-2 text-right text-[#e6edf3]">{baseline.winRate.toFixed(1)}%</td>
                  <td className="py-1.5 px-2 text-right text-[#e6edf3]">{baseline.profitFactor.toFixed(2)}</td>
                  <td className="py-1.5 px-2 text-right text-[#f6465d]">
                    -{formatUsd(baseline.maxDrawdownUsd)}
                  </td>
                  <td
                    className={`py-1.5 px-2 text-right ${
                      baseline.netPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                    }`}
                  >
                    {formatUsd(baseline.netPnlUsd, true)}
                  </td>
                  <td className="py-1.5 px-2 text-right text-[#e6edf3]">{baseline.openCount}</td>
                  <td className="py-1.5 px-2 text-right text-[#7d8590]">—</td>
                </tr>
              )}

              {(leaderboard?.variants ?? []).map((v) => {
                const isSelected = selectedVariantId === v.variantId;
                return (
                  <tr
                    key={v.variantId}
                    onClick={() => setSelectedVariantId(v.variantId)}
                    className={`border-b border-[#151d2c] cursor-pointer transition-colors ${
                      isSelected ? 'bg-[#151d2c] ring-1 ring-inset ring-[#2962ff]/50' : 'hover:bg-[#0e1420]/50'
                    }`}
                  >
                    <td className="py-1.5 px-2">
                      <div className="font-semibold text-[#e6edf3] flex items-center gap-1.5">
                        <span>{v.name}</span>
                        {isSelected && (
                          <span className="px-1.5 py-0.2 rounded text-[9px] bg-[#2962ff]/20 text-[#2962ff] border border-[#2962ff]/40">
                            SEÇİLİB
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] text-[#7d8590]">{v.description}</div>
                    </td>
                    <td className="py-1.5 px-2">
                      {!v.enabled ? (
                        <span className="text-[#7d8590]">PAUSED</span>
                      ) : v.cooldownActive ? (
                        <span className="text-[#f0b90b]">COOLDOWN</span>
                      ) : (
                        <span className="text-[#0ecb81]">AKTİV</span>
                      )}
                    </td>
                    <td className="py-1.5 px-2 text-right text-[#e6edf3]">{v.trades}</td>
                    <td className="py-1.5 px-2 text-right text-[#e6edf3]">
                      {v.wins} / {v.losses}
                    </td>
                    <td className="py-1.5 px-2 text-right text-[#e6edf3]">{v.winRate.toFixed(1)}%</td>
                    <td className="py-1.5 px-2 text-right text-[#e6edf3]">{v.profitFactor.toFixed(2)}</td>
                    <td className="py-1.5 px-2 text-right text-[#f6465d]">-{formatUsd(v.maxDrawdownUsd)}</td>
                    <td
                      className={`py-1.5 px-2 text-right font-semibold ${
                        v.netPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                      }`}
                    >
                      {formatUsd(v.netPnlUsd, true)}
                    </td>
                    <td className="py-1.5 px-2 text-right text-[#e6edf3]">
                      {v.openCount}
                      {v.openCount > 0 && (
                        <span
                          className={`ml-1 text-[10px] ${
                            v.unrealizedPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                          }`}
                        >
                          ({formatUsd(v.unrealizedPnlUsd, true)})
                        </span>
                      )}
                    </td>
                    <td className="py-1.5 px-2 text-right" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        onClick={() => void handleToggle(v.variantId, !v.enabled)}
                        disabled={loading}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#151d2c] bg-[#0e1420] text-[#e6edf3] hover:border-[#2962ff]"
                      >
                        {v.enabled ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                        <span>{v.enabled ? 'Dayandır' : 'Başlat'}</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* 2. Selected Variant Full Dashboard */}
      {selectedVariant && (
        <>
          {/* 2a. Upcomers $50K Simulation HUD */}
          <div className="bg-[#080c14] border border-[#151d2c] rounded-lg p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Award className="w-4 h-4 text-[#f0b90b]" />
                <span className="font-bold text-[#e6edf3]">
                  Upcomers $50K Simulyasiya Paneli — {selectedVariant.name}
                </span>
              </div>
              <div className="flex items-center gap-2 tabular-nums">
                <span className="text-[#7d8590]">Virtual Balans:</span>
                <span className="font-bold text-[#e6edf3]">{formatUsd(analytics.equity)}</span>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 tabular-nums">
              <div className="bg-[#020305] border border-[#151d2c] rounded p-2.5 space-y-1.5">
                <div className="flex justify-between text-[11px]">
                  <span className="text-[#7d8590]">Hədəf (+$2,500)</span>
                  <span className={analytics.totalNet >= 0 ? 'text-[#0ecb81] font-bold' : 'text-[#f6465d] font-bold'}>
                    {formatUsd(analytics.totalNet, true)} ({analytics.targetProgressPct.toFixed(1)}%)
                  </span>
                </div>
                <div className="w-full h-1.5 bg-[#151d2c] rounded overflow-hidden">
                  <div
                    className="h-full bg-[#0ecb81] transition-all"
                    style={{ width: `${analytics.targetProgressPct}%` }}
                  />
                </div>
                <div className="text-[10px] text-[#7d8590]">
                  Qalan: {formatUsd(Math.max(0, 2_500 - analytics.totalNet))}
                </div>
              </div>

              <div className="bg-[#020305] border border-[#151d2c] rounded p-2.5 space-y-1.5">
                <div className="flex justify-between text-[11px]">
                  <span className="text-[#7d8590]">Gündəlik Zərər Həddi (-$1,250)</span>
                  <span className="text-[#e6edf3] font-bold">{formatUsd(analytics.dailyNet, true)}</span>
                </div>
                <div className="w-full h-1.5 bg-[#151d2c] rounded overflow-hidden">
                  <div
                    className="h-full bg-[#2962ff] transition-all"
                    style={{ width: `${Math.min(100, (analytics.dailyRemaining / 1_250) * 100)}%` }}
                  />
                </div>
                <div className="text-[10px] text-[#7d8590]">
                  Qalan Haqq: {formatUsd(analytics.dailyRemaining)}
                </div>
              </div>

              <div className="bg-[#020305] border border-[#151d2c] rounded p-2.5 space-y-1.5">
                <div className="flex justify-between text-[11px]">
                  <span className="text-[#7d8590]">Maksimum Geriləmə (-$2,500)</span>
                  <span className="text-[#f6465d] font-bold">-{formatUsd(analytics.maxDdUsd)}</span>
                </div>
                <div className="w-full h-1.5 bg-[#151d2c] rounded overflow-hidden">
                  <div
                    className="h-full bg-[#0ecb81] transition-all"
                    style={{ width: `${Math.min(100, (analytics.trailingRemaining / 2_500) * 100)}%` }}
                  />
                </div>
                <div className="text-[10px] text-[#7d8590]">
                  Qalan Haqq: {formatUsd(analytics.trailingRemaining)}
                </div>
              </div>
            </div>
          </div>

          {/* 2b. 7 Quant Analytics Stat Cards (identical to TradeJournalPanel) */}
          <div className="bg-[#080c14] border border-[#151d2c] rounded-lg p-3 space-y-3">
            <div className="flex items-center justify-between">
              <span className="font-bold text-[#e6edf3]">
                Verified Shadow Journal &amp; Quant Analytics — {selectedVariant.name}
              </span>
              <span className="text-[11px] text-[#7d8590]">
                Xalis PnL = Brüt PnL - Komissiya (2 bps)
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 tabular-nums">
              <div className="bg-[#020305] border border-[#151d2c] rounded p-2">
                <div className="flex items-center justify-between text-[10px] text-[#7d8590]">
                  <span>WIN RATE</span>
                  <Award className="w-3 h-3 text-[#f0b90b]" />
                </div>
                <div className="text-base font-bold text-[#e6edf3] mt-1">
                  {selectedVariant.winRate.toFixed(1)}%
                </div>
              </div>

              <div className="bg-[#020305] border border-[#151d2c] rounded p-2">
                <div className="flex items-center justify-between text-[10px] text-[#7d8590]">
                  <span>PROFIT FACTOR</span>
                  <TrendingUp className="w-3 h-3 text-[#0ecb81]" />
                </div>
                <div className="text-base font-bold text-[#e6edf3] mt-1">
                  {selectedVariant.profitFactor.toFixed(2)}
                </div>
              </div>

              <div className="bg-[#020305] border border-[#151d2c] rounded p-2">
                <div className="flex items-center justify-between text-[10px] text-[#7d8590]">
                  <span>MAX DRAWDOWN</span>
                  <TrendingDown className="w-3 h-3 text-[#f6465d]" />
                </div>
                <div className="text-sm font-bold text-[#f6465d] mt-1">
                  {analytics.maxDdPct.toFixed(1)}% (-{formatUsd(analytics.maxDdUsd)})
                </div>
              </div>

              <div className="bg-[#020305] border border-[#151d2c] rounded p-2">
                <div className="flex items-center justify-between text-[10px] text-[#7d8590]">
                  <span>KELLY CRITERION</span>
                  <Percent className="w-3 h-3 text-[#2962ff]" />
                </div>
                <div className="text-base font-bold text-[#e6edf3] mt-1">
                  {analytics.kellyPct.toFixed(1)}%
                </div>
              </div>

              <div className="bg-[#020305] border border-[#151d2c] rounded p-2">
                <div className="flex items-center justify-between text-[10px] text-[#7d8590]">
                  <span>TOTAL TRADES</span>
                  <Shield className="w-3 h-3 text-[#7d8590]" />
                </div>
                <div className="text-base font-bold text-[#e6edf3] mt-1">
                  {closedTrades.length}
                </div>
              </div>

              <div className="bg-[#020305] border border-[#f0b90b]/40 rounded p-2">
                <div className="flex items-center justify-between text-[10px] text-[#7d8590]">
                  <span>ÜMUMİ KOMİSSİYA</span>
                </div>
                <div className="text-base font-bold text-[#f0b90b] mt-1">
                  -{formatUsd(analytics.totalFees)}
                </div>
              </div>

              <div className="bg-[#020305] border border-[#151d2c] rounded p-2">
                <div className="flex items-center justify-between text-[10px] text-[#7d8590]">
                  <span>XALİS PNL (NET)</span>
                </div>
                <div
                  className={`text-base font-bold mt-1 ${
                    analytics.totalNet >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                  }`}
                >
                  {formatUsd(analytics.totalNet, true)}
                </div>
              </div>
            </div>

            {/* 2c. Open / Partially Closed Positions of Selected Variant */}
            {openTrades.length > 0 && (
              <div className="space-y-1.5 pt-1">
                <div className="text-[11px] font-semibold text-[#00bcd4] flex items-center gap-1.5">
                  <Activity className="w-3.5 h-3.5" />
                  <span>Açıq Kölgə Mövqeləri ({openTrades.length})</span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-2 tabular-nums">
                  {openTrades.map((ot) => (
                    <div
                      key={ot.id}
                      className="bg-[#020305] border border-[#2962ff]/40 rounded p-2 space-y-1 text-[11px]"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-[#e6edf3]">
                          {ot.symbol}{' '}
                          <span className={ot.side === 'BUY' ? 'text-[#0ecb81]' : 'text-[#f6465d]'}>
                            {ot.side}
                          </span>
                        </span>
                        <span className="text-[10px] text-[#7d8590]">
                          {formatTimeFull(ot.opened_at)}
                        </span>
                      </div>
                      <div className="flex justify-between text-[#7d8590]">
                        <span>Giriş: <strong className="text-[#e6edf3]">{ot.entry_price}</strong></span>
                        <span>SL: <strong className="text-[#f6465d]">{ot.stop_loss}</strong></span>
                        <span>TP1: <strong className="text-[#0ecb81]">{ot.tp1}</strong></span>
                      </div>
                      <div className="flex items-center justify-between text-[10px]">
                        <span className="text-[#7d8590]">
                          Qty: {ot.remaining_qty}/{ot.qty} · Skor: {ot.score}
                        </span>
                        <div className="flex items-center gap-1">
                          {ot.is_breakeven === 1 && (
                            <span className="px-1 rounded bg-[#0ecb81]/20 text-[#0ecb81]">BE</span>
                          )}
                          {ot.tp1_hit === 1 && (
                            <span className="px-1 rounded bg-[#2962ff]/20 text-[#2962ff]">TP1</span>
                          )}
                          {ot.trailing_stop_active === 1 && (
                            <span className="px-1 rounded bg-[#f0b90b]/20 text-[#f0b90b]">TRAIL</span>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 2d. Full Trade Journal Table with Qrafik -> Bax */}
            {trades.length === 0 ? (
              <div className="text-[#7d8590] py-6 text-center">
                Bu variantda hələ əməliyyat yoxdur — canlı siqnal gözlənilir.
              </div>
            ) : (
              <div className="overflow-x-auto max-h-[380px] overflow-y-auto">
                <table className="w-full text-left border-collapse tabular-nums text-[11px]">
                  <thead>
                    <tr className="border-b border-[#151d2c] text-[#7d8590]">
                      <th className="py-1.5 px-2">TIME</th>
                      <th className="py-1.5 px-2">SYMBOL</th>
                      <th className="py-1.5 px-2">SIDE</th>
                      <th className="py-1.5 px-2 text-right">ENTRY</th>
                      <th className="py-1.5 px-2 text-right">EXIT</th>
                      <th className="py-1.5 px-2 text-right">QTY</th>
                      <th className="py-1.5 px-2 text-right">BRÜT PNL</th>
                      <th className="py-1.5 px-2 text-right">KOMİSSİYA</th>
                      <th className="py-1.5 px-2 text-right">XALİS (NET)</th>
                      <th className="py-1.5 px-2">REASON</th>
                      <th className="py-1.5 px-2 text-right">QRAFİK</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trades.map((t) => {
                      const net = t.realized_pnl_usd - t.fees_usd;
                      const isClosed = t.status === 'CLOSED';
                      return (
                        <tr key={t.id} className="border-b border-[#151d2c]/60 hover:bg-[#0e1420]/40">
                          <td className="py-1.5 px-2 text-[#7d8590]">
                            {formatTimeFull(t.closed_at ?? t.opened_at)}
                          </td>
                          <td className="py-1.5 px-2 font-semibold text-[#e6edf3]">{t.symbol}</td>
                          <td
                            className={`py-1.5 px-2 font-semibold ${
                              t.side === 'BUY' ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                            }`}
                          >
                            {t.side}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#e6edf3]">{t.entry_price}</td>
                          <td className="py-1.5 px-2 text-right text-[#e6edf3]">
                            {t.exit_price ?? '—'}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#e6edf3]">{t.qty}</td>
                          <td
                            className={`py-1.5 px-2 text-right ${
                              t.realized_pnl_usd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                            }`}
                          >
                            {isClosed ? formatUsd(t.realized_pnl_usd, true) : '—'}
                          </td>
                          <td className="py-1.5 px-2 text-right text-[#f0b90b]">
                            -{formatUsd(t.fees_usd)}
                          </td>
                          <td
                            className={`py-1.5 px-2 text-right font-semibold ${
                              net >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                            }`}
                          >
                            {isClosed ? formatUsd(net, true) : 'OPEN'}
                          </td>
                          <td className="py-1.5 px-2">
                            <span className="px-1.5 py-0.5 rounded bg-[#151d2c] text-[#7d8590] text-[10px]">
                              {t.exit_reason ?? t.status}
                            </span>
                          </td>
                          <td className="py-1.5 px-2 text-right">
                            <button
                              type="button"
                              onClick={() => setReplayTrade(toReplayTrade(t))}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#2962ff]/40 bg-[#2962ff]/10 text-[#2962ff] hover:bg-[#2962ff]/20 text-[10px]"
                            >
                              <CandlestickChart className="w-3 h-3" />
                              <span>Bax</span>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {replayTrade && (
        <TradeReplayModal trade={replayTrade} onClose={() => setReplayTrade(null)} />
      )}
    </div>
  );
};
