# SignalForge

[![CI](https://github.com/eyadghoneim/signalforge/actions/workflows/ci.yml/badge.svg)](https://github.com/eyadghoneim/signalforge/actions/workflows/ci.yml)

A self-hosted crypto signal terminal for BTC, ETH, PAXG and SOL. SignalForge watches
multi-timeframe market structure, scores each setup through a gated deterministic engine,
stores every signal it publishes, tracks how it resolves, and adjusts its factor weights
from those measured results. It runs locally, keeps a full audit trail, and never places
a real order — this is a paper-trading research tool, not a profit machine, and it does
not promise profits. Its own walk-forward analysis ships in the repo so anyone can check
the numbers instead of trusting the marketing.

## Features

| | |
|---|---|
| **Deterministic signal engine** | Multi-timeframe scoring (1h/4h/daily) with regime gates: HTF trend, chop (ADX), volume (RVOL) and funding squeeze. Same inputs always produce the same signal. |
| **Entry quality transparency** | Every signal exposes its 0–100 entry-quality score and the grouped positive/negative factor contributions in Arabic and English |
| **Advanced measurement** | Win rate, profit factor, expectancy (R), payoff, per-trade Sharpe and Sortino, Calmar (when the period is long enough), max drawdown + duration, streaks, time-in-market, score-bucket and exit-reason diagnostics, deterministic 1,000-path Monte Carlo drawdown stress test, equity curve with buy & hold benchmark, CSV export |
| **Walk-forward optimizer** | Grid-search on the first half of the data, verdict on the unseen second half. Ranking uses in-sample performance only, so the validation result cannot flatter itself |
| **Capital protection** | Daily loss circuit breaker (R-based), unique-asset exposure cap with a BTC/ETH correlation guard, automatic expiry of stale signals, 3-loss choppy-market cooldown, and configurable Paper max-hold exit |
| **Self-learning** | Every resolved signal feeds a bounded per-factor bias (clamped, evidence-gated at 10+ samples, >= 8pt deviation from baseline). Every bias change is logged with its evidence in a lessons ledger |
| **Open interest factor** | 24h open-interest change from Binance futures confirms or warns on the prevailing move (graceful degradation when unavailable) |
| **Multi-source market data** | OKX (reachable from restricted regions incl. SA) + Binance, Bybit, Coinbase, CoinGecko with automatic failover and per-provider health tracking |
| **Fear & Greed + whale alerts** | Contrarian FNG factor (alternative.me, no key) and on-chain whale netflow (Whale Alert key optional, graceful degradation) |
| **Deep history** | Binance Vision monthly archives merged with a live tail for multi-year backtests, no rate limits |
| **Telegram alerts** | Signal pushes, daily digest heartbeat, circuit-breaker and scan-failure alerts |
| **Web dashboard** | React + Tailwind terminal: live chart, signal card, history, backtest lab, learning panel, settings |

## Backtest limitations

The backtest reports its own edge cases instead of hiding them:

| Limitation | How it is handled |
|---|---|
| **Same-candle ambiguity** | If a stop and a target are both inside one candle, the stop is assumed FIRST (conservative). The engine takes the worse outcome, not the flattering one. |
| **Stop-loss execution slippage** | Stop-market orders fill worse than the stop price in gaps/flash moves. The backtest applies a slippage of `STOP_SLIPPAGE_ATR` (15% of ATR) on stop exits instead of a perfect fill. |
| **Funding gate disabled in backtests** | Historical funding is not freely available, so this gate is off in the simulation (disclosed). |
| **24h momentum disabled in backtests** | Historical daily change is not available in the simulation, so `change24h` is zero. The OI, FNG, whale, BTC-macro and order-book-wall layers are off for the same reason — the backtest is a reduced version of the live engine, so live and backtest numbers should not be compared literally. |
| **Live candle timing** | Live scans decide on the last CLOSED 1h candle and act at the price of that scan. The backtest decides at the close of candle i and enters at the OPEN of candle i+1 (the first fillable price after the signal is known; stop, targets and sizing are anchored to that fill price using the signal candle's ATR, and a flat fee plus `slippagePercent` cost is also charged). A signal on the final candle never fills. The newest candle in fetched history may still be in progress, so the final backtest step can use an unfinished candle. Live and backtest conventions are close, not identical. |
| **Macro blackout gate not simulated** | Live blocks new entries around FOMC, CPI and NFP events. The backtest passes no macro calendar, so it can enter in windows the live bot would skip. |
| **Learned tag bias not applied** | Live applies the bounded per-factor bias from the learning ledger. The backtest runs with no tag bias, so scores match a bot that has learned nothing. |
| **Daily-trend warm-up** | The daily-trend layer needs 70 daily candles (about 70 days). Early in a short backtest, and in the first half of a walk-forward split, it is missing and signals are built without it. |
| **No label hysteresis in backtests** | Live requires a new BUY label to hold its score on two consecutive sweeps before it counts. The backtest acts on a single candle, so it can take entries the live bot would wait on. |
| **Max-hold** | The backtest exits at the same 168h limit as live Paper (exit reason `MAX_HOLD`), at the candle close. |
| **Liquidity layer disabled in backtests** | DefiLlama history is not freely available; the layer is off in the simulation (disclosed). |
| **Drawdown measured on closes** | The equity curve records points at trade closes, so max drawdown reflects realized (not intratrade) pain. |

## Data disclosures

Two display-only layers deserve explicit framing:

| Layer | Status |
|---|---|
| **Macro calendar tab** | Real-time US release calendar fed from TradingView live feeds (CPI/FOMC/NFP/PPI/GDP). When live data is active, the macro blackout gate automatically blocks BUY entries during high-impact release windows (`MACRO_BLOCKED`). When live data is unavailable, it falls back to a REFERENCE schedule of recurring release times as an advisory notice (display-only, does not block trades). Verify actual dates from official sources. |
| **Order book depth tab** | Live Binance L2 depth when reachable. When every provider fails, the panel falls back to a deterministic synthetic model built from the last known price; it is labeled `isSimulated` with a visible warning banner, and the walls/volumes are NOT real orders. |

## Quick start

```bash
npm install
npm run dev        # dashboard on http://localhost:3000
```

| Script | Purpose |
|---|---|
| `npm run dev` | Run the server + serve the dashboard |
| `npm run lint` | TypeScript check (strict) |
| `npm test` | deterministic test suite |
| `npm run build` | Production build (vite + esbuild server bundle) |
| `npm start` | Run the built server |

Telegram notifications are optional - configure a bot token and chat id in the dashboard settings
(step-by-step guide included in the UI). When enabled, the authorized chat can also send these
**paper-only** commands: `/status`, `/balance`, `/pause`, `/resume`, and `/panic`. The bot never
creates an exchange order; `/panic` closes only paper positions using the latest market ticker.

Admin endpoints (`/api/config`, paper reset, telegram test, `/api/backtest`) and the account-state
read endpoints (`/api/paper`, `/api/logs`, `/api/learning`, `/api/attribution/summary`, `/api/report/daily`) require
`BOT_ADMIN_TOKEN` (sent as `x-bot-admin-token`; enter it in Settings in the dashboard). Without a
token they stay open to localhost in development only and fail closed in production. Set
`PUBLIC_READ_ENDPOINTS=1` only if you deliberately want these five read endpoints public.
Market and signal endpoints stay public. Production responses send HSTS (effective over HTTPS only).

**Database TLS:** certificate validation is on by default. If your provider's CA is not in Node's
trust store (Supabase poolers are the usual case), set `PGSSL_CA` or `PGSSL_CA_FILE` to the
provider CA. `PGSSL_STRICT=0` is an explicit, logged opt-out.

**Backtest simulation assumptions:** OHLC candles do not say whether the high or the low came first.
The simulator checks the stop first, and when a candle both takes TP1 (or raises the trailing stop)
and its low reaches the new stop, it assumes the stop was hit on that same candle. This is a
conservative assumption, not proof of the real price path. `/api/backtest` computes in a child
process (one job at a time, rate limited, 300 s timeout), so it does not block the main server.

### Free durable storage (Supabase)

For a deployment whose filesystem can reset (such as Render Free), create a Supabase Free project
and add its PostgreSQL connection string as `DATABASE_URL` (or `SUPABASE_DB_URL`). On the first
startup SignalForge creates its tables and imports the existing `data/config.json`, `signals.json`,
`logs.json`, `learning.json`, `lessons.json`, and `paper.json` without overwriting rows already in
the database. Subsequent reads use the database-backed cache and writes are queued durably. If the
variable is absent, local JSON remains available as a development fallback; it is not a guarantee
of persistence on an ephemeral host. Supabase Free has usage limits and may pause inactive projects.

## How the learning works

1. Every actionable signal stores the factor tags that produced it.
2. When a signal resolves (TP1 first / stop first), the outcome feeds a per-tag ledger.
3. A tag with 10+ resolved samples whose win rate deviates 8+ points from the baseline earns a
   bounded bias (+/-1..3) that nudges future scores.
4. Every bias change is written to an audited lessons log - what changed, why, and on what evidence.

Thin data earns no bias; the gate refuses to move on a handful of trades.

## Project structure

```
server/    Express API, scan loop, signal engine, backtest, protection, learning
shared/    Types, indicators, strategy constants (used by both server and UI)
src/       React dashboard (Vite + Tailwind)
test/      Deterministic test suite (npm test)
data/      Runtime state (gitignored - contains private config)
```

## Optional: mirror paper trades into Kraken CLI (paper only)

`scripts/krakenPaperMirror.mjs` copies SignalForge's open paper positions into a simulated spot account in the official
[Kraken CLI](https://github.com/krakenfx/kraken-cli). It uses Kraken live prices and fees, needs no Kraken account, and
refuses to run if any Kraken API key variables are set. Spot and long-only. Run it on your own machine (Linux, macOS or WSL):

```bash
SIGNALFORGE_URL=https://signalforge-lupw.onrender.com node scripts/krakenPaperMirror.mjs
```

If the server protects `/api/paper` (`PUBLIC_READ_ENDPOINTS` is not `1`), also set `SIGNALFORGE_ADMIN_TOKEN` to the server's `BOT_ADMIN_TOKEN` (a SignalForge token, not a Kraken credential). A damaged state file stops the script instead of re-buying positions.

The script keeps a state file (`.kraken-mirror-state.json`, or the path in `KRAKEN_MIRROR_STATE`). Keep it between runs and start the script from the same folder, or set an absolute path, otherwise open positions are mirrored again.

## Disclaimer

This project is for educational and research purposes only. Nothing in this repository is financial
advice. Crypto markets are risky; backtested and paper-traded performance is not indicative of
future results. Verify everything yourself.

**Known limitation:** the exposure cap limits the NUMBER of open positions (unique assets with an open
Paper position or an active BUY signal, plus a BTC/ETH correlation allowance). Crypto assets
remain broadly correlated - in a macro sell-off everything moves together. The cap reduces
position count risk, not market beta.

## Credits

SignalForge borrows ideas (and data) from open-source projects:

- [freqtrade](https://github.com/freqtrade/freqtrade) - protection patterns (StoplossGuard, CooldownPeriod) inspired the capital-protection layer
- [trading-signals](https://github.com/bennycode/trading-signals) - used as an external reference to audit the indicator math (zero deviation)
- [CCXT](https://github.com/ccxt/ccxt) - the universal exchange library; a candidate to consolidate the multi-source data layer
- [Binance Vision](https://data.binance.vision) - bulk historical archives powering multi-year backtests
- [awesome-systematic-trading](https://github.com/wangzhe3224/awesome-systematic-trading) - curated list for going deeper
- [Whale Alert](https://whale-alert.io) / [Bitquery](https://bitquery.io) / [DexScreener](https://dexscreener.com) / [alternative.me FNG](https://api.alternative.me/fng/) - data sources behind the factors

## License

MIT - see [LICENSE](LICENSE).
