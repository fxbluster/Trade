import React, { useCallback, useEffect, useState } from 'react';
import { FlaskConical, Pause, Play, RefreshCw, RotateCcw } from 'lucide-react';
import type { ShadowLeaderboardResponse, ShadowTradeRecord } from '@tradeos/shared';
import { apiClient } from '../lib/apiClient';
import { formatUsd } from '../lib/formatters';

function formatTimeShort(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${dd}.${mm} ${hh}:${min}`;
}

export const ShadowArenaPanel: React.FC = () => {
  const [leaderboard, setLeaderboard] = useState<ShadowLeaderboardResponse | null>(null);
  const [trades, setTrades] = useState<ShadowTradeRecord[]>([]);
  const [selectedVariantId, setSelectedVariantId] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      setError(null);
      const [lb, tr] = await Promise.all([
        apiClient.getShadowLeaderboard(),
        apiClient.getShadowTrades(selectedVariantId || undefined, 50),
      ]);
      setLeaderboard(lb);
      setTrades(tr.trades);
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

  return (
    <div className="bg-[#080c14] border border-[#151d2c] rounded-lg p-3 space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#151d2c] pb-2">
        <div className="flex items-center gap-2">
          <FlaskConical className="w-4 h-4 text-[#00bcd4]" />
          <span className="font-bold text-[#e6edf3] text-sm">
            Live Shadow Arena (Canlı Kölgə Yarışı)
          </span>
          {leaderboard && (
            <span className="text-[11px] text-[#7d8590] tabular-nums">
              Başlanğıc: {formatTimeShort(leaderboard.startedAt)}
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
                <td className="py-2 px-2 text-[#f0b90b]">
                  {baseline.label} ({baseline.brokerMode})
                </td>
                <td className="py-2 px-2 text-[#0ecb81]">CANLI</td>
                <td className="py-2 px-2 text-right text-[#e6edf3]">{baseline.trades}</td>
                <td className="py-2 px-2 text-right text-[#e6edf3]">
                  {baseline.wins} / {baseline.losses}
                </td>
                <td className="py-2 px-2 text-right text-[#e6edf3]">{baseline.winRate.toFixed(1)}%</td>
                <td className="py-2 px-2 text-right text-[#e6edf3]">{baseline.profitFactor.toFixed(2)}</td>
                <td className="py-2 px-2 text-right text-[#f6465d]">
                  -{formatUsd(baseline.maxDrawdownUsd)}
                </td>
                <td
                  className={`py-2 px-2 text-right ${
                    baseline.netPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                  }`}
                >
                  {formatUsd(baseline.netPnlUsd, true)}
                </td>
                <td className="py-2 px-2 text-right text-[#e6edf3]">{baseline.openCount}</td>
                <td className="py-2 px-2 text-right text-[#7d8590]">—</td>
              </tr>
            )}

            {(leaderboard?.variants ?? []).map((v) => {
              const isSelected = selectedVariantId === v.variantId;
              return (
                <tr
                  key={v.variantId}
                  onClick={() => setSelectedVariantId(isSelected ? '' : v.variantId)}
                  className={`border-b border-[#151d2c] cursor-pointer transition-colors ${
                    isSelected ? 'bg-[#151d2c]' : 'hover:bg-[#0e1420]/50'
                  }`}
                >
                  <td className="py-2 px-2">
                    <div className="font-semibold text-[#e6edf3]">{v.name}</div>
                    <div className="text-[10px] text-[#7d8590]">{v.description}</div>
                  </td>
                  <td className="py-2 px-2">
                    {!v.enabled ? (
                      <span className="text-[#7d8590]">PAUSED</span>
                    ) : v.cooldownActive ? (
                      <span className="text-[#f0b90b]">COOLDOWN</span>
                    ) : (
                      <span className="text-[#0ecb81]">AKTİV</span>
                    )}
                  </td>
                  <td className="py-2 px-2 text-right text-[#e6edf3]">{v.trades}</td>
                  <td className="py-2 px-2 text-right text-[#e6edf3]">
                    {v.wins} / {v.losses}
                  </td>
                  <td className="py-2 px-2 text-right text-[#e6edf3]">{v.winRate.toFixed(1)}%</td>
                  <td className="py-2 px-2 text-right text-[#e6edf3]">{v.profitFactor.toFixed(2)}</td>
                  <td className="py-2 px-2 text-right text-[#f6465d]">-{formatUsd(v.maxDrawdownUsd)}</td>
                  <td
                    className={`py-2 px-2 text-right font-semibold ${
                      v.netPnlUsd >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                    }`}
                  >
                    {formatUsd(v.netPnlUsd, true)}
                  </td>
                  <td className="py-2 px-2 text-right text-[#e6edf3]">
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
                  <td className="py-2 px-2 text-right" onClick={(e) => e.stopPropagation()}>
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

      <div className="pt-2 border-t border-[#151d2c]">
        <div className="flex items-center justify-between mb-2">
          <span className="font-semibold text-[#e6edf3]">
            Son Kölgə Əməliyyatları {selectedVariantId ? `(${selectedVariantId})` : '(Hamısı)'}
          </span>
          {selectedVariantId && (
            <button
              type="button"
              onClick={() => setSelectedVariantId('')}
              className="text-[11px] text-[#2962ff] hover:underline"
            >
              Hamısını göstər
            </button>
          )}
        </div>

        {trades.length === 0 ? (
          <div className="text-[#7d8590] py-4 text-center">
            Hələ kölgə əməliyyatı yoxdur — canlı siqnal gözlənilir.
          </div>
        ) : (
          <div className="overflow-x-auto max-h-[320px] overflow-y-auto">
            <table className="w-full text-left border-collapse tabular-nums text-[11px]">
              <thead>
                <tr className="border-b border-[#151d2c] text-[#7d8590]">
                  <th className="py-1 px-2">Vaxt</th>
                  <th className="py-1 px-2">Variant</th>
                  <th className="py-1 px-2">Coin</th>
                  <th className="py-1 px-2">Tərəf</th>
                  <th className="py-1 px-2">Status</th>
                  <th className="py-1 px-2 text-right">Giriş</th>
                  <th className="py-1 px-2 text-right">Çıxış</th>
                  <th className="py-1 px-2 text-right">Xalis PnL</th>
                  <th className="py-1 px-2">Səbəb</th>
                </tr>
              </thead>
              <tbody>
                {trades.map((t) => {
                  const net = t.realized_pnl_usd - t.fees_usd;
                  return (
                    <tr key={t.id} className="border-b border-[#151d2c]/60">
                      <td className="py-1 px-2 text-[#7d8590]">
                        {formatTimeShort(t.closed_at ?? t.opened_at)}
                      </td>
                      <td className="py-1 px-2 text-[#e6edf3]">{t.variant_id}</td>
                      <td className="py-1 px-2 font-semibold text-[#e6edf3]">{t.symbol}</td>
                      <td
                        className={`py-1 px-2 font-semibold ${
                          t.side === 'BUY' ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                        }`}
                      >
                        {t.side}
                      </td>
                      <td className="py-1 px-2 text-[#7d8590]">{t.status}</td>
                      <td className="py-1 px-2 text-right text-[#e6edf3]">{t.entry_price}</td>
                      <td className="py-1 px-2 text-right text-[#e6edf3]">
                        {t.exit_price ?? '—'}
                      </td>
                      <td
                        className={`py-1 px-2 text-right font-semibold ${
                          net >= 0 ? 'text-[#0ecb81]' : 'text-[#f6465d]'
                        }`}
                      >
                        {t.status === 'CLOSED' ? formatUsd(net, true) : '—'}
                      </td>
                      <td className="py-1 px-2 text-[#7d8590]">{t.exit_reason ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
