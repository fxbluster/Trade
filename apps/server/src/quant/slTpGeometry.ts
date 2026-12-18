import { calculateLiquidationPrice, type TradeSide } from '@tradeos/shared';

export interface SlTpGeometryInput {
  anchorPrice: number;
  side: TradeSide;
  atr: number;
  leverage: number;
  clusters?: Array<{ side: 'LONG_LIQ' | 'SHORT_LIQ'; price: number }>;
  useClusterTp1?: boolean;
  slAtrMult?: number;
  tp1AtrMult?: number;
  tp2AtrMult?: number;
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
  const {
    anchorPrice,
    side,
    atr,
    leverage,
    clusters = [],
    useClusterTp1 = false,
    slAtrMult = 2.0,
    tp1AtrMult = 3.0,
    tp2AtrMult = 4.5,
  } = input;

  // [ARCH-01] Dynamic price precision for sub-$10 pairs (e.g. XRPUSDT)
  const priceDecimals = anchorPrice < 10 ? 4 : 2;
  // [v2.24] Kronos 30d-WFA Calibrated 1.5:1 R:R Geometry: 2.0x ATR SL (0.8% floor), 3.0x ATR TP1 (1.2% floor), 4.5x ATR TP2
  const minSlPct = 0.008;
  const maxSlPct = 0.03;
  const estLiq = calculateLiquidationPrice(side, anchorPrice, leverage, 0.005);
  const safeSlMult = Math.max(0.5, slAtrMult);
  const minEffectiveAtr = (anchorPrice * minSlPct) / safeSlMult;
  const maxEffectiveAtr = (anchorPrice * maxSlPct) / safeSlMult;
  const effectiveAtr = Math.min(maxEffectiveAtr, Math.max(atr, minEffectiveAtr));
  const minSlDist = Math.min(anchorPrice * maxSlPct, Math.max(slAtrMult * effectiveAtr, anchorPrice * minSlPct));
  const rawSl = side === 'BUY' ? anchorPrice - minSlDist : anchorPrice + minSlDist;
  const stopLoss = Number(
    (side === 'BUY' ? Math.max(rawSl, estLiq * 1.005) : Math.min(rawSl, estLiq * 0.995)).toFixed(priceDecimals)
  );

  const minTp1Dist = Math.max(tp1AtrMult * effectiveAtr, anchorPrice * 0.012);
  const maxTp1Dist = Math.max(4.0 * effectiveAtr, anchorPrice * 0.02);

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
    const atrTp1Reward = minTp1Dist;
    tp1 = Number(
      (side === 'BUY' ? anchorPrice + atrTp1Reward : anchorPrice - atrTp1Reward).toFixed(priceDecimals)
    );
  }

  // Dynamic TP2: +4.5x effectiveAtr, 1.5x TP1 distance, or >= 2.40% floor
  const tp2Reward = Math.max(tp2AtrMult * effectiveAtr, Math.abs(tp1 - anchorPrice) * 1.5, anchorPrice * 0.024);
  const tp2 = Number(
    (side === 'BUY' ? anchorPrice + tp2Reward : anchorPrice - tp2Reward).toFixed(priceDecimals)
  );

  return { stopLoss, tp1, tp2 };
}
