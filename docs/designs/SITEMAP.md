# TradeOS Design Documents Sitemap

| Feature Document | Date | Author | Status | Description |
| :--- | :--- | :--- | :--- | :--- |
| [prop-firm-50k-challenge-and-risk-guard.md](./prop-firm-50k-challenge-and-risk-guard.md) | 2026-11-25 | fxbluster | Implemented | $50,000 Prop Firm Challenge Engine, Drawdown Watchdogs, and 5-Cycle Certification Pipeline. |
| [cockpit-multi-view-workspace-layout.md](./cockpit-multi-view-workspace-layout.md) | 2026-11-25 | fxbluster | Proposed | 3-View Multi-Workspace Cockpit architecture (Trading, Prop Firm $50K, Quant & Logs) eliminating viewport squashing. |
| [critical-execution-security-and-propfirm-remediation.md](./critical-execution-security-and-propfirm-remediation.md) | 2026-11-26 | fxbluster | Implemented | P0-P2 Red-Team remediation: Binance 36-char algo IDs, GTX real fill verification, unified PropFirm guards, broker/symbol sync, auth hardening, and drawdown math fix. |
| [tradeos-v220-dual-horizon-quant.md](./tradeos-v220-dual-horizon-quant.md) | 2026-12-01 | fxbluster | Implemented | Dual-Horizon 30-60m forward-looking quant overhaul (15m ATR & momentum, 1.0%+ SL, 480s+ opposite-exit guard, v2.20 telemetry & audit skill). |
| [tradeos-v223-quant-microstructure-robustness.md](./tradeos-v223-quant-microstructure-robustness.md) | 2026-12-02 | fxbluster | Proposed | Next-gen microstructure (VPIN, Delta-OFI, Kyle's lambda), FundingArbitrageFactor, depth-walked L2 paper fills, Walk-Forward/Upcomers Monte Carlo harness, and optional TimesFM 2.5 sidecar. |
| [live-shadow-arena.md](./live-shadow-arena.md) | 2026-12-07 | fxbluster | Draft | Parallel live Shadow Arena running up to 5 isolated virtual strategy variants on the production WebSocket stream for 1:1 microstructure comparison against live v2.6. |
| [bybit-v5-migration-and-propfirm-profiles.md](./bybit-v5-migration-and-propfirm-profiles.md) | 2026-12-13 | fxbluster | Approved | Full Bybit V5 migration (Dual-Exchange `MarketStreams`, `BybitClient`/`BybitAdapter` for `BYBIT_TESTNET`/`BYBIT_LIVE`, configurable `HyroTrader`/`CFT`/`Upcomers` PropFirm profiles). |
| [4-yol-adaptive-champion.md](./4-yol-adaptive-champion.md) | 2026-12-13 | fxbluster | Proposed | 4-Yol (4-Regime) Adaptive Champion & Shadow Arena Freeze/Switch system with 1h EMA/ADX/Yang-Zhang detection and >= 20 trade auto-promotion. |
| [mobile-responsive-propfirm-and-shadow-arena.md](./mobile-responsive-propfirm-and-shadow-arena.md) | 2026-12-14 | fxbluster | Proposed | Mobile responsive shell (`App.tsx`, `TopBar`, `WorkspaceNavBar`) and `< md` card views for `Fon Hesabı ($5K)` and `Kölgə Yarışı` without changing desktop `>= 1024px`. |

> **Archive Note:** Completed/superseded design documents and older root temporary drafts are archived in `docs/designs/archive/` (ignored by EGM via `.egmignore`).
