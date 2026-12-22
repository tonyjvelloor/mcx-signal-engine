# MCX & NSE Signal Engine

Zero-dependency Node.js toolkit for **Indian MCX commodity and NSE equity** market analysis, Zerodha Kite binary tick decoding, fee-aware position sizing, walk-forward backtesting, and paper-trading research workflows.

> **Disclaimer:** This software is provided for educational, research, and engineering purposes only. It is **not** financial or investment advice. Paper trading is enabled by default.

## Key Features

- **Hardened local HTTP server (`server.js`)**
  - Binds strictly to loopback (`127.0.0.1`) with origin-validated CORS and a static file allowlist so local secrets, sessions, and source files are not exposed over HTTP.
  - Serves local dashboard UIs (`index.html`, `apex-terminal.html`, `mcx-pro.html`, `mcx-beginner.html`, `mcx-logger.html`).
- **Zerodha Kite Connect integration (`kite.js`, `kite-ticker.js`)**
  - Pure Node.js binary packet decoder supporting `MODE_LTP`, `MODE_QUOTE`, and `MODE_FULL` without third-party dependencies.
- **Risk & fee engine (`risk.js`)**
  - Fee-aware sizing and cost modeling for NSE cash equity and MCX commodity segments, including slippage/spread assumptions and strict per-trade risk caps.
- **Walk-forward backtesting & hypothesis tracking (`backtest/`, `docs/`, `h2/`, `h3/`)**
  - Zero-lookahead simulation engine (`backtest/sim.js`, `backtest/run.js`, `backtest/metrics.js`).
  - Pre-registered strategy hypotheses documented under `docs/` (`hypothesis_1_preregistration.md` – `hypothesis_3_preregistration.md`).
- **Modular shared engines (`shared/`)**
  - Contract resolution, NSE 2026 holiday & special session calendar (`shared/nse_holidays.js`), dual-momentum engine, circuit breaker, macro event tracking, signal auditing, and execution-integrity guards.
- **Zero npm dependencies**
  - Built directly on Node.js built-in modules (`http`, `https`, `fs`, `path`, `url`, `child_process`, `assert`).

## Repository Layout

```text
├── server.js                 # Hardened loopback HTTP server & API router
├── kite.js                   # Kite REST integration helper
├── kite-ticker.js            # Binary WebSocket packet decoder (LTP/Quote/Full)
├── risk.js                   # Fee modeling & position-sizing engine
├── config.json               # Placeholder configuration template (no live keys)
├── backtest/                 # Walk-forward simulator, metrics, audit logger
├── shared/                   # Indicators, calendars, momentum & guard modules
├── scripts/                  # Data sync, backfill, backtest & proof scripts
├── docs/                     # Strategy pre-registrations & audit logs
├── h2/, h3/                  # Calibration & evaluation pipelines
└── test/                     # Self-contained unit & integrity test suites
```

## Quick Start

### Prerequisites
- **Node.js** (tested on v24+)
- Optional: Zerodha Kite Connect API credentials configured locally (never commit live keys; `config.json` ships with placeholders only).

### Run the Test Suite

No `npm install` is required:

```bash
node test/test_holidays.js
node test/test_protections.js
node test/test_ticker.js
```

Latest verified suite results (local run, Dec 2026):
- `test/test_holidays.js` — **5/5 passed** (NSE 2026 circular holiday & Muhurat schedule checks)
- `test/test_protections.js` — **56/56 passed** (risk, fee math, V4.1–V4.6 execution-integrity & signal isolation checks)
- `test/test_ticker.js` — **36/36 passed** (binary packet parser for LTP/Quote/Full modes)

### Start the Local Server

```bash
node server.js
```

The server binds to `127.0.0.1` (loopback only) with paper trading as the default mode.

## Contributing

Issues, bug reports, and pull requests for bug fixes, test coverage, documentation, or NSE/MCX exchange rule updates are welcome. Please do not submit PRs containing live API keys, session files, or local database dumps.

## License

Released under the [MIT License](LICENSE).
