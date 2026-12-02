import { calculateLiquidationPrice, type TradeSide } from '@tradeos/shared';

export interface SlTpGeometryInput {
  anchorPrice: number;
  side: TradeSide;
  atr: number;
  leverage: number;
  clusters?: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>;
  useClusterTp1?: boolean;
}

export interface SlTpLevels {
  stopLoss: number;
  tp1: number;
  tp2: number;
}

/**
 * Computes Dead-SL armor clamped stop-loss and dynamic TP1/TP2 anchored on a given price.
 * Shared between live AutoPilotManager execution and offline klineReplayHarness.
 */
export function computeSlTpLevels(input: SlTpGeometryInput): SlTpLevels {
  const { anchorPrice, side, atr, leverage, clusters = [], useClusterTp1 = false } = input;

  // [ARCH-01] Dynamic price precision for sub-$10 pairs (e.g. XRPUSDT)
  const priceDecimals = anchorPrice < 10 ? 4 : 2;
  // [v2.20] Dual-Horizon 15m ATR SL/TP Geometry: 1.00% min SL floor, >= 1.00% TP1 (>= 1:1 R:R), >= 2.20% TP2
  const minSlPct = 0.01;
  const estLiq = calculateLiquidationPrice(side, anchorPrice, leverage, 0.005);
  const effectiveAtr = Math.max(atr, (anchorPrice * minSlPct) / 1.5);
  const minSlDist = Math.max(1.5 * effectiveAtr, anchorPrice * minSlPct);
  const rawSl = side === 'BUY' ? anchorPrice - minSlDist : anchorPrice + minSlDist;
  const stopLoss = Number(
    (side === 'BUY' ? Math.max(rawSl, estLiq * 1.005) : Math.min(rawSl, estLiq * 0.995)).toFixed(priceDecimals)
  );

  // [DEF-03 / ARCH-02 / ARCH-22] Calibrate TP1 distance to effectiveAtr (0.8x-1.2x) and adapt TP1 floor
  // to 0.75% in low-volatility regimes (ATR < 0.60% of price) so trades can reach TP1 before 40m TIME_DECAY_EXIT
  // while keeping expectedFeeToTp1Pct < 10%.
  const isLowVolRegime = anchorPrice > 0 && atr > 0 && atr / anchorPrice < 0.006;
  const minTp1FloorPct = isLowVolRegime ? 0.0075 : 0.01;
  const minTp1Dist = Math.max(0.8 * effectiveAtr, anchorPrice * minTp1FloorPct);
  const maxTp1Dist = Math.max(1.2 * effectiveAtr, anchorPrice * minSlPct);

  let clusterTp1: number | null = null;
  if (useClusterTp1 && clusters.length > 0) {
    if (side === 'BUY') {
      const shortClusters = clusters
        .filter((c) => c.side === 'SHORT_LIQ' && c.price > anchorPrice)
        .sort((a, b) => a.price - b.price);

      for (const sc of shortClusters) {
        const reward = sc.price - anchorPrice;
        if (reward >= minTp1Dist && reward <= maxTp1Dist) {
          clusterTp1 = sc.price;
          break;
        }
      }
    } else {
      const longClusters = clusters
        .filter((c) => c.side === 'LONG_LIQ' && c.price < anchorPrice)
        .sort((a, b) => b.price - a.price);

      for (const lc of longClusters) {
        const reward = anchorPrice - lc.price;
        if (reward >= minTp1Dist && reward <= maxTp1Dist) {
          clusterTp1 = lc.price;
          break;
        }
      }
    }
  }

  let tp1: number;
  if (clusterTp1 !== null) {
    tp1 = Number(clusterTp1.toFixed(priceDecimals));
  } else {
    const atrTp1Reward = Math.max(1.0 * effectiveAtr, anchorPrice * minTp1FloorPct);
    tp1 = Number(
      (side === 'BUY' ? anchorPrice + atrTp1Reward : anchorPrice - atrTp1Reward).toFixed(priceDecimals)
    );
  }

  // Dynamic TP2: +2.5x effectiveAtr, 2x TP1 distance, or >= 2.20% floor
  const tp2Reward = Math.max(2.5 * effectiveAtr, Math.abs(tp1 - anchorPrice) * 2, anchorPrice * 0.022);
  const tp2 = Number(
    (side === 'BUY' ? anchorPrice + tp2Reward : anchorPrice - tp2Reward).toFixed(priceDecimals)
  );

  return { stopLoss, tp1, tp2 };
}
