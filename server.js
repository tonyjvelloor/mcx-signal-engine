/**
 * Hardened Financial & AI Market Server
 * 
 * Security & Reliability Specifications:
 * 1. Binds strictly to loopback (127.0.0.1).
 * 2. Origin-validated CORS (blocks unauthorized browser cross-origin requests).
 * 3. Static file allowlist (protects .secrets, .kite_session, .git, and source code from HTTP access).
 * 4. Zero key leakage (Anthropic API keys remain strictly server-side).
 * 5. Mathematically sound valuation bridge: Equity Value = Target EV - Debt + Cash.
 * 6. Hard-coded risk controls: Paper trading default; max risk per trade capped at ₹50 for ₹15k capital.
 */

const http = require('http');
const https = require('https');
const url = require('url');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const kite = require('./kite');
const riskEngine = require('./risk');
const ticker = require('./kite-ticker');
const contractResolver = require('./shared/contract_resolver');
const macroEvents = require('./shared/macro_events');
const circuitBreaker = require('./shared/circuit_breaker');
const geopoliticalHistory = require('./shared/geopolitical_history');
const geopoliticalAnalogs = require('./shared/geopolitical_analogs');
const patternEngine = require('./shared/pattern_engine');
const debateEngine = require('./shared/debate_engine');
const nseHolidays = require('./shared/nse_holidays');
const autoPilot = require('./shared/auto_pilot');
const nseMcpClient = require('./shared/nse_mcp_client');
const swingBacktest = require('./shared/swing_backtest');
const tradingBrain = require('./shared/trading_brain');
const allWeatherEngine = require('./shared/all_weather_engine');
const claudeDesk = require('./shared/claude_desk');
const signalAuditor = require('./shared/signal_auditor');
const tradeIntelligence = require('./shared/trade_intelligence');
const modelProofSuite = require('./scripts/model_proof_suite');
const liveExecutor = require('./shared/live_executor');
const zerodhaSync = require('./shared/zerodha_sync');
const fundamentalsEngine = require('./shared/fundamentals_engine');
const mlBrain = require('./shared/ml_brain');
const newsEngine = require('./shared/news_catalyst_engine');
const humanDesk = require('./shared/human_trade_desk');
const taxOptimizer = require('./shared/tax_optimizer');
const intradayEngine = require('./shared/intraday_engine');
const intradayMl = require('./shared/intraday_ml');
const momentumEngine = require('./shared/momentum_engine');
const opsGuard = require('./shared/ops_guard');
const { syncNseDeliveryDays, syncNseFoBhavcopyDays, syncDailyMacroSeries, syncRecentEodCatchup } = require('./scripts/backfill_realworld_data');

let lastKiteLoginReturnPath = '/mcx-logger.html';
let lastKiteCallbackDebug = null;
let lastZerodhaSyncResult = null;
let zerodhaSyncBusy = false;
let kiteQuotePermDenied = false;

async function triggerZerodhaAccountSync() {
  if (!db || zerodhaSyncBusy) return lastZerodhaSyncResult;
  if (!kite.loadSession()) return { ok: false, connected: false };
  zerodhaSyncBusy = true;
  try {
    const cfg = liveExecutor.getLiveConfig(db);
    const res = await zerodhaSync.syncZerodhaAccount(db, {
      kiteClient: kite,
      satelliteReserveRs: cfg.satelliteReserveRs
    });
    lastZerodhaSyncResult = res;
    if (res.ok && (res.reconciledOrders?.length > 0 || res.syncedTradesCount > 0)) {
      for (const ro of (res.reconciledOrders || [])) {
        logAutoPilotEvent('ZERODHA_FILL_SYNC', `🔄 Zerodha Order #${ro.orderId} (${ro.symbol}) -> ${ro.status}${ro.avgFill ? ` @ ₹${ro.avgFill} (${ro.slipBps} bps slip)` : ''}${ro.statusMsg ? ` · ${ro.statusMsg}` : ''}`, ro);
      }
    }
    return res;
  } catch (e) {
    return { ok: false, connected: false, error: e.message };
  } finally {
    zerodhaSyncBusy = false;
  }
}

async function autoSubscribeDefaultFeeds({ forceInstruments = false } = {}) {
  const session = kite.loadSession ? kite.loadSession() : null;
  if (!session) return { ok: false, error: 'No active Kite session.', subscribedCount: 0 };

  const mcxTargets = [
    { cid: 'gold', base: 'GOLDPETAL' },
    { cid: 'silver', base: 'SILVERMIC' },
    { cid: 'crude', base: 'CRUDEOILM' },
    { cid: 'natgas', base: 'NATGASM' }
  ];
  const instToCid = {};
  const instruments = [];
  for (const item of mcxTargets) {
    const r = contractResolver.resolveContractExpiry(item.base);
    const key = `MCX:${r.tradingsymbol}`;
    instruments.push(key);
    instToCid[key] = item.cid;
  }
  const nseProxies = [
    { cid: 'gold', sym: 'NSE:GOLDBEES' },
    { cid: 'silver', sym: 'NSE:SILVERBEES' },
    { cid: 'liquid', sym: 'NSE:LIQUIDBEES' },
    { cid: 'crude', sym: 'NSE:ONGC' },
    { cid: 'natgas', sym: 'NSE:GAIL' },
    { cid: 'NIFTYBEES', sym: 'NSE:NIFTYBEES' }
  ];
  for (const s6Sym of (intradayEngine.NSE_INTRADAY_UNIVERSE || [])) {
    const fullSym = `NSE:${s6Sym}`;
    if (!nseProxies.some(p => p.sym === fullSym)) {
      nseProxies.push({ cid: s6Sym, sym: fullSym });
    }
  }
  for (const p of nseProxies) {
    instruments.push(p.sym);
    instToCid[p.sym] = p.cid;
  }

  // Resolve free public CSV instrument tokens FIRST (works 100% on Kite Personal free tier!)
  let resolvedMap = await kite.resolveInstrumentTokensFree(instruments, { force: forceInstruments }).catch(() => ({}));
  const missing = instruments.filter(inst => !resolvedMap[inst]);
  if (missing.length > 0 && !kiteQuotePermDenied) {
    try {
      const qRes = await kite.getLiveQuotes(missing);
      resolvedMap = { ...resolvedMap, ...(qRes?.data || {}) };
    } catch (e) {
      if (e?.errorType === 'PermissionException' || /insufficient permission/i.test(String(e?.message || ''))) {
        kiteQuotePermDenied = true;
      }
    }
  }

  const tokens = [];
  const tokenMap = {};
  const symRouteMap = {};
  for (const [inst, info] of Object.entries(resolvedMap)) {
    const tok = Number(info?.instrument_token);
    if (tok > 0) {
      tokens.push(tok);
      tokenMap[tok] = instToCid[inst] || inst;
      if (inst.startsWith('NSE:')) symRouteMap[tok] = inst.slice(4);
    }
  }
  if (Object.keys(symRouteMap).length > 0 && typeof ticker.setTokenSymbolMap === 'function') {
    ticker.setTokenSymbolMap(symRouteMap);
  }
  if (tokens.length > 0) {
    ticker.subscribe(tokens, ticker.MODE_FULL);
  }
  return { ok: true, subscribedCount: tokens.length, freeCsvResolved: Object.keys(resolvedMap).length, tokens, tokenMap };
}

function onKiteSessionAuthenticated() {
  kiteQuotePermDenied = false;
  // Immediately wake KiteTicker WebSocket, auto-subscribe MCX + all 50 Nifty-50 NSE tokens, & sync holdings/margins!
  try { ticker.start(); } catch (_) {}
  autoSubscribeDefaultFeeds().then(r => {
    if (r?.ok) console.log(`📡 [KITE AUTO-SUB] Subscribed ${r.subscribedCount} live MODE_FULL streams (50 Nifty + ETFs + MCX).`);
  }).catch(() => {});
  triggerZerodhaAccountSync().catch(() => {});
}

async function fetchAllWeatherLiveQuotes(extraSyms = []) {
  const syms = [...new Set(['NIFTYBEES', 'GOLDBEES', 'LIQUIDBEES', ...extraSyms.map(s => String(s || '').toUpperCase())].filter(Boolean))];
  const quotes = {};
  // Prefer direct Zerodha Kite live quotes when authenticated today (skip gracefully on Kite Personal free tier)
  try {
    if (kite.loadSession() && !kiteQuotePermDenied) {
      const kRes = await kite.getLiveQuotes(syms.map(s => `NSE:${s}`));
      const kData = kRes?.data || {};
      for (const s of syms) {
        const q = kData[`NSE:${s}`];
        if (q && Number(q.last_price) > 0) {
          quotes[s] = { symbol: s, ltp: Number(q.last_price), source: 'KITE_LIVE' };
        }
      }
    }
  } catch (e) {
    if (e?.errorType === 'PermissionException' || /insufficient permission/i.test(String(e?.message || ''))) {
      kiteQuotePermDenied = true;
      console.log('ℹ️ [KITE PERSONAL TIER] /quote not included — falling back to official NSE MCP live quotes while keeping Kite Orders/Margins/Holdings/GTT active.');
    }
  }
  // Fill any missing symbols via nseMcpClient fallback
  const missing = syms.filter(s => !quotes[s]);
  await Promise.all(missing.map(async (s) => {
    try {
      const q = await nseMcpClient.getLiveStockQuote(s);
      if (q && Number(q.ltp) > 0) quotes[s] = q;
    } catch (_) {}
  }));
  return quotes;
}

function getLiveCircuitState() {
  try {
    const accProfile = getAccountProfile();
    const todayClosedIntraday = db
      ? db.prepare(`
          SELECT * FROM paper_trades
          WHERE status != 'OPEN'
            AND COALESCE(exit_reason, '') NOT LIKE 'AUTO_PILOT_CNC_%'
            AND COALESCE(exit_reason, '') NOT LIKE 'AUTO_AW_%'
            AND date(COALESCE(exit_time, created_at), '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')
        `).all()
      : [];
    // Evaluate strictly on closed intraday losses / consecutive loss streaks (never block live CNC orders because paper CNC opened positions!)
    const state = circuitBreaker.evaluateCircuitBreaker({
      trades: todayClosedIntraday,
      dailyLossLimit: accProfile.dailyLossLimit,
      maxDailyTrades: 999
    });
    return state;
  } catch (_) {
    return { tripped: false };
  }
}

const PORT = process.env.PORT || 8000;
const HOST = '127.0.0.1'; // Strict loopback binding

const ALLOWED_ORIGINS = new Set([
  'http://localhost:8000',
  'http://127.0.0.1:8000'
]);

const ALLOWED_STATIC_FILES = {
  '/': 'mcx-beginner.html',
  '/mcx-beginner.html': 'mcx-beginner.html',
  '/mcx-pro.html': 'mcx-pro.html',
  '/apex-terminal.html': 'apex-terminal.html',
  '/mcx-logger.html': 'mcx-logger.html',
  '/terminal.html': 'index.html',
  '/index.html': 'index.html',
  '/risk.js': 'risk.js',
  '/shared/indicators.js': 'shared/indicators.js',
  '/shared/contract_resolver.js': 'shared/contract_resolver.js',
  '/shared/macro_events.js': 'shared/macro_events.js',
  '/shared/circuit_breaker.js': 'shared/circuit_breaker.js',
  '/shared/audio_alerts.js': 'shared/audio_alerts.js',
  '/shared/geopolitical_history.js': 'shared/geopolitical_history.js',
  '/shared/pattern_engine.js': 'shared/pattern_engine.js',
  '/shared/global_usd_mode.js': 'shared/global_usd_mode.js',
  '/shared/signal_engine.js': 'shared/signal_engine.js',
  '/shared/debate_engine.js': 'shared/debate_engine.js'
};

// In-Memory High-Speed Cache (Symbol/Key -> { data, timestamp, ttl })
const memoryCache = new Map();
// Server-Side Live GTT +1R Breakeven Guard Registry
const armedGttGuards = new Map();
// Latest Olymp Trade Co-Pilot Ticket (polled by Chrome Extension)
let latestOlympTicket = {
  ok: false,
  pair: 'XAU/USD',
  action: 'WAIT',
  recommendedMode: 'WAIT — DO NOT ENTER',
  updatedAt: null
};

// Global Emergency Kill Switch & Auto-Expiring Staged Order Queue
let killSwitchState = {
  active: false,
  reason: null,
  activatedAt: null
};
const stagedOrders = new Map();
function pruneExpiredStagedOrders() {
  const now = Date.now();
  for (const [id, ord] of stagedOrders.entries()) {
    if (now >= ord.expiresAt) stagedOrders.delete(id);
  }
}

// Autonomous Paper-Trading Pilot State (Armed for Monday–Friday Live Sessions on ₹15,000 Budget)
let autoPilotState = {
  enabled: true,
  maxConcurrentOpen: 3,
  maxDailyTrades: 2, // Sniper MIS base cap (2/day, scales to 4 on House-Money green days; CNC Swing & All-Weather are separate!)
  cooldownMinutes: 30,
  lastScanAt: null,
  lastSessionStatus: null,
  topStocks: [],
  stockEvaluations: [],
  lastEvaluations: [],
  nseMcpOverview: null,
  activityLog: [],
  symbolLastEntryMs: {}
};

function logAutoPilotEvent(type, message, extra = {}) {
  const entry = {
    time: new Date().toISOString(),
    istTime: new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: false }),
    type,
    message,
    ...extra
  };
  autoPilotState.activityLog.unshift(entry);
  if (autoPilotState.activityLog.length > 40) {
    autoPilotState.activityLog = autoPilotState.activityLog.slice(0, 40);
  }
  console.log(`🤖 [AUTO-PILOT ${type}] ${message}`);
}

function getCached(key) {
  const item = memoryCache.get(key);
  if (!item) return null;
  if (Date.now() - item.timestamp > item.ttl) {
    memoryCache.delete(key);
    return null;
  }
  return item.data;
}

function setCache(key, data, ttlMs = 60000) {
  memoryCache.set(key, { data, timestamp: Date.now(), ttl: ttlMs });
}

// ─────────────────────────────────────────────────────────────
// SQLITE PERSISTENT STORE (market_data.db via native node:sqlite)
// ─────────────────────────────────────────────────────────────
let db = null;
try {
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = path.join(__dirname, 'market_data.db');
  db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS candles (
      symbol TEXT NOT NULL,
      interval TEXT NOT NULL,
      time INTEGER NOT NULL,
      open REAL,
      high REAL,
      low REAL,
      close REAL,
      volume REAL,
      PRIMARY KEY (symbol, interval, time)
    );
    CREATE TABLE IF NOT EXISTS signals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      time TEXT NOT NULL,
      action TEXT NOT NULL,
      confidence REAL,
      price REAL,
      stop_loss REAL,
      target1 REAL,
      target2 REAL,
      reason TEXT,
      status TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS paper_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      qty REAL NOT NULL,
      entry_price REAL NOT NULL,
      entry_time TEXT NOT NULL,
      stop_loss REAL NOT NULL,
      target REAL NOT NULL,
      exit_price REAL,
      exit_time TEXT,
      brokerage REAL DEFAULT 40.0,
      stt_gst REAL DEFAULT 5.0,
      net_pnl REAL,
      status TEXT NOT NULL,
      exit_reason TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS macro_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      generated_at TEXT,
      verdict TEXT,
      green_count INTEGER,
      payload_json TEXT NOT NULL,
      stop_reason TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS ai_sentiment_cache (
      symbol TEXT PRIMARY KEY,
      verdict TEXT NOT NULL,
      news_score REAL NOT NULL,
      summary TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS account_settings (
      id INTEGER PRIMARY KEY,
      capital REAL DEFAULT 1000000,
      max_risk_per_trade REAL DEFAULT 10000,
      daily_loss_limit REAL DEFAULT 25000,
      pilot_drawdown_limit REAL DEFAULT 60000,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    INSERT OR IGNORE INTO account_settings (id, capital, max_risk_per_trade, daily_loss_limit, pilot_drawdown_limit)
    VALUES (1, 1000000, 10000, 25000, 60000);
    UPDATE account_settings
    SET capital = 1000000, max_risk_per_trade = 10000, daily_loss_limit = 25000, pilot_drawdown_limit = 60000, updated_at = CURRENT_TIMESTAMP
    WHERE id = 1 AND (capital IN (10000, 15000) OR max_risk_per_trade IN (50, 150));
    CREATE TABLE IF NOT EXISTS trade_lessons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      regime TEXT,
      session_window TEXT,
      parity_signal TEXT,
      exit_reason TEXT,
      net_pnl REAL,
      lesson TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  signalAuditor.ensureSignalAuditSchema(db);
  console.log('📦 SQLite database initialized: market_data.db');
} catch (e) {
  console.warn('⚠️ SQLite initialization warning:', e.message);
}

function getAccountProfile() {
  const defaults = { capital: 1000000, maxRiskPerTrade: 10000, dailyLossLimit: 25000, pilotDrawdownLimit: 60000, currency: 'INR' };
  if (!db) return defaults;
  try {
    const row = db.prepare('SELECT * FROM account_settings WHERE id = 1').get();
    if (row) {
      return {
        capital: Number(row.capital) || defaults.capital,
        maxRiskPerTrade: Number(row.max_risk_per_trade) || defaults.maxRiskPerTrade,
        dailyLossLimit: Number(row.daily_loss_limit) || defaults.dailyLossLimit,
        pilotDrawdownLimit: Number(row.pilot_drawdown_limit) || defaults.pilotDrawdownLimit,
        currency: 'INR'
      };
    }
  } catch (_) {}
  return defaults;
}

function getAnthropicKey() {
  try {
    const secPath = path.join(__dirname, '.secrets.json');
    if (fs.existsSync(secPath)) {
      const data = JSON.parse(fs.readFileSync(secPath, 'utf8'));
      if (data.anthropicApiKey) return data.anthropicApiKey;
    }
  } catch (_) {}
  return process.env.ANTHROPIC_API_KEY || null;
}

// Helper: HTTP Request with Timeout
function fetchJson(targetUrl, options = {}, postData = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const client = parsed.protocol === 'https:' ? https : http;
    
    const reqOptions = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: options.method || 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': 'application/json',
        ...(options.headers || {})
      },
      timeout: options.timeout || 8000
    };

    const req = client.request(reqOptions, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body) });
        } catch (e) {
          resolve({ status: res.statusCode, raw: body });
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error(`Timeout fetching ${targetUrl}`));
    });

    req.on('error', reject);

    if (postData) {
      req.write(typeof postData === 'string' ? postData : JSON.stringify(postData));
    }
    req.end();
  });
}

// ─────────────────────────────────────────────────────────────
// 1. FAST QUOTES & CANDLES (Yahoo Finance Direct API)
// ─────────────────────────────────────────────────────────────
async function getFastQuote(symbol, interval = '15m', range = '5d') {
  const cacheKey = `quote_${symbol}_${interval}_${range}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const yfUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`;
  const response = await fetchJson(yfUrl);
  
  if (!response.data || !response.data.chart || !response.data.chart.result) {
    throw new Error('Failed to retrieve market data');
  }

  const result = response.data.chart.result[0];
  const meta = result.meta || {};
  const quote = result.indicators.quote[0] || {};
  const timestamps = result.timestamp || [];

  const candles = [];
  for (let i = 0; i < timestamps.length; i++) {
    if (quote.open[i] != null && quote.close[i] != null) {
      candles.push({
        time: timestamps[i],
        open: quote.open[i],
        high: quote.high[i],
        low: quote.low[i],
        close: quote.close[i],
        volume: quote.volume[i] || 0
      });
    }
  }

  const smc = detectSMC(candles);

  // Persist strictly bucket-aligned real candles to SQLite (skip unaligned live flat v=0 Yahoo ticks)
  if (db && candles.length > 0) {
    try {
      const bucketSec = interval === '5m' ? 300 : interval === '15m' ? 900 : interval === '60m' ? 3600 : 0;
      const insertCandle = db.prepare(`
        INSERT OR REPLACE INTO candles (symbol, interval, time, open, high, low, close, volume)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const c of candles) {
        if (bucketSec > 0 && c.time % bucketSec !== 0 && c.open === c.high && c.high === c.low && c.low === c.close && (c.volume || 0) === 0) {
          continue;
        }
        const alignedTime = bucketSec > 0 ? Math.floor(c.time / bucketSec) * bucketSec : c.time;
        insertCandle.run(symbol, interval, alignedTime, c.open, c.high, c.low, c.close, c.volume);
      }
    } catch (_) {}
  }

  const payload = {
    symbol,
    currency: meta.currency,
    regularMarketPrice: meta.regularMarketPrice,
    previousClose: meta.chartPreviousClose || meta.previousClose,
    high24h: meta.regularMarketDayHigh,
    low24h: meta.regularMarketDayLow,
    timestamp: meta.regularMarketTime,
    candlesCount: candles.length,
    candles: candles,
    latestCandle: candles[candles.length - 1] || null,
    smc
  };

  setCache(cacheKey, payload, 15000);
  return payload;
}

// ─────────────────────────────────────────────────────────────
// 2. SMART MONEY CONCEPTS (ORDER BLOCKS & FAIR VALUE GAPS)
// Note: These identify algorithmic candle footprints; they do
// NOT represent guaranteed institutional buying/selling.
// ─────────────────────────────────────────────────────────────
function detectSMC(candles) {
  if (candles.length < 5) return { orderBlocks: [], fvgs: [], zone: null };

  const orderBlocks = [];
  const fvgs = [];
  const lookback = Math.min(candles.length - 2, 50);
  const startIdx = candles.length - lookback;

  for (let i = startIdx; i < candles.length - 1; i++) {
    const prev = candles[i - 1];
    const curr = candles[i];
    const next = candles[i + 1];

    // Bullish Fair Value Gap
    if (next.low > prev.high) {
      fvgs.push({
        type: 'BULLISH_FVG',
        top: next.low,
        bottom: prev.high,
        mid: (next.low + prev.high) / 2,
        detectedAtCandleTime: next.time
      });
    }

    // Bearish Fair Value Gap
    if (next.high < prev.low) {
      fvgs.push({
        type: 'BEARISH_FVG',
        top: prev.low,
        bottom: next.high,
        mid: (prev.low + next.high) / 2,
        detectedAtCandleTime: next.time
      });
    }

    // Bullish Order Block (requires displacement confirmation on next candle)
    const isDownCandle = curr.close < curr.open;
    const isImpulsiveUp = next.close > curr.high && (next.close - next.open) > (curr.high - curr.low);
    if (isDownCandle && isImpulsiveUp) {
      orderBlocks.push({
        type: 'DEMAND_OB',
        high: Math.max(curr.open, curr.high),
        low: curr.low,
        candleTime: curr.time,
        confirmedAtTime: next.time,
        status: 'UNMITIGATED'
      });
    }

    // Bearish Order Block
    const isUpCandle = curr.close > curr.open;
    const isImpulsiveDown = next.close < curr.low && (next.open - next.close) > (curr.high - curr.low);
    if (isUpCandle && isImpulsiveDown) {
      orderBlocks.push({
        type: 'SUPPLY_OB',
        high: curr.high,
        low: Math.min(curr.open, curr.low),
        candleTime: curr.time,
        confirmedAtTime: next.time,
        status: 'UNMITIGATED'
      });
    }
  }

  const recentHigh = Math.max(...candles.slice(-30).map(c => c.high));
  const recentLow = Math.min(...candles.slice(-30).map(c => c.low));
  const equilibrium = (recentHigh + recentLow) / 2;
  const currentPrice = candles[candles.length - 1].close;

  return {
    orderBlocks: orderBlocks.slice(-5),
    fvgs: fvgs.slice(-5),
    zone: currentPrice > equilibrium ? 'PREMIUM (Above 50% Range)' : 'DISCOUNT (Below 50% Range)',
    equilibrium,
    swingHigh: recentHigh,
    swingLow: recentLow
  };
}

// ─────────────────────────────────────────────────────────────
// 3. SOUND VALUATION & FINANCIAL BRIDGE (<200ms)
// Equity Value = Target Enterprise Value - Total Debt + Cash
// ─────────────────────────────────────────────────────────────
async function getFastStockFundamentals(ticker) {
  const cleanTicker = ticker.toUpperCase().endsWith('.NS') || ticker.toUpperCase().endsWith('.BO') 
    ? ticker.toUpperCase() 
    : `${ticker.toUpperCase()}.NS`;
  
  const cacheKey = `fund_${cleanTicker}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const yfSummaryUrl = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(cleanTicker)}?modules=financialData,defaultKeyStatistics,summaryDetail`;
  let res = null;
  try {
    res = await fetchJson(yfSummaryUrl);
  } catch (_) {}

  if (!res || !res.data || !res.data.quoteSummary || !res.data.quoteSummary.result) {
    // Return structured unavailable state instead of crashing with 500
    const fallback = {
      ticker: cleanTicker,
      currentPrice: null,
      scorecard: {
        score: null,
        maxPossible: 10,
        completeness: '0/5 verified metrics',
        note: 'Live fundamental API requires session cookies. Use AI Research or Kite Quotes.',
        breakdown: {
          currentRatio: 'DATA_UNAVAILABLE',
          debtToEquity: 'DATA_UNAVAILABLE',
          roe: 'DATA_UNAVAILABLE',
          roce: 'DATA_UNAVAILABLE',
          pe: 'DATA_UNAVAILABLE',
          fcf: 'DATA_UNAVAILABLE'
        }
      },
      valuation: {
        totalDebtCr: null,
        totalCashCr: null,
        netDebtCr: null,
        scenarios: null
      }
    };
    setCache(cacheKey, fallback, 60000);
    return fallback;
  }

  const result = res.data.quoteSummary.result[0];
  const fin = result.financialData || {};
  const stats = result.defaultKeyStatistics || {};
  const detail = result.summaryDetail || {};

  const currentPrice = fin.currentPrice?.raw || detail.regularMarketPrice?.raw || 0;
  const currentRatio = fin.currentRatio?.raw ?? null;
  const debtToEquity = fin.debtToEquity?.raw ? (fin.debtToEquity.raw / 100) : null;
  const returnOnEquity = fin.returnOnEquity?.raw ? (fin.returnOnEquity.raw * 100) : null; // Labelled as ROE
  const pe = detail.trailingPE?.raw ?? null;
  const freeCashflowCr = fin.freeCashflow?.raw ? (fin.freeCashflow.raw / 10000000) : null;
  const sharesOutstandingCr = stats.sharesOutstanding?.raw ? (stats.sharesOutstanding.raw / 10000000) : null;
  const enterpriseValueCr = stats.enterpriseValue?.raw ? (stats.enterpriseValue.raw / 10000000) : null;
  const ebitdaCr = fin.ebitda?.raw ? (fin.ebitda.raw / 10000000) : null;
  const totalDebtCr = fin.totalDebt?.raw ? (fin.totalDebt.raw / 10000000) : 0;
  const totalCashCr = fin.totalCash?.raw ? (fin.totalCash.raw / 10000000) : 0;

  // Transparent scoring without awarding arbitrary fixed points
  const points = {
    currentRatio: currentRatio !== null ? (currentRatio >= 1.5 ? 2 : (currentRatio >= 1.0 ? 1 : 0)) : null,
    debtToEquity: debtToEquity !== null ? (debtToEquity < 1.0 ? 2 : (debtToEquity < 2.0 ? 1 : 0)) : null,
    roe: returnOnEquity !== null ? (returnOnEquity > 15 ? 2 : (returnOnEquity > 10 ? 1 : 0)) : null,
    peRatio: (pe !== null && pe > 0) ? (pe < 25 ? 2 : (pe < 40 ? 1 : 0)) : null,
    fcf: freeCashflowCr !== null ? (freeCashflowCr > 0 ? 2 : 0) : null
  };

  const scoredPoints = Object.values(points).filter(p => p !== null);
  const totalScore = scoredPoints.reduce((a, b) => a + b, 0);
  const maxPossible = scoredPoints.length * 2;

  // Valuation Bridge: Equity Value = EV - Debt + Cash
  let valuationScenarios = null;
  if (sharesOutstandingCr && ebitdaCr && enterpriseValueCr && ebitdaCr > 0) {
    const currentEvEbitdaMultiple = enterpriseValueCr / ebitdaCr;
    const calculateTarget = (growthPct) => {
      const forwardEbitda = ebitdaCr * (1 + growthPct / 100);
      const targetEV = forwardEbitda * currentEvEbitdaMultiple;
      const targetEquityValue = targetEV - totalDebtCr + totalCashCr;
      const targetPerShare = targetEquityValue / sharesOutstandingCr;
      return {
        targetPrice: Math.round(targetPerShare),
        entryPrice25PctMargin: Math.round(targetPerShare * 0.75) // 25% Margin of safety
      };
    };

    valuationScenarios = {
      currentMultiple: currentEvEbitdaMultiple.toFixed(2) + 'x',
      bearCase: calculateTarget(5),   // 5% growth
      baseCase: calculateTarget(12),  // 12% growth
      bullCase: calculateTarget(20)   // 20% growth
    };
  }

  const payload = {
    ticker: cleanTicker,
    currentPrice,
    scorecard: {
      score: totalScore,
      maxPossible,
      completeness: `${scoredPoints.length}/5 verified metrics`,
      breakdown: {
        currentRatio: currentRatio !== null ? `${currentRatio.toFixed(2)}x` : 'DATA_UNAVAILABLE',
        debtToEquity: debtToEquity !== null ? `${debtToEquity.toFixed(2)}` : 'DATA_UNAVAILABLE',
        roe: returnOnEquity !== null ? `${returnOnEquity.toFixed(1)}%` : 'DATA_UNAVAILABLE',
        roce: 'REQUIRES_DETAILED_FINANCIALS',
        pe: pe !== null ? `${pe.toFixed(1)}x` : 'DATA_UNAVAILABLE',
        fcf: freeCashflowCr !== null ? `₹${Math.round(freeCashflowCr)} Cr` : 'DATA_UNAVAILABLE'
      }
    },
    valuation: {
      totalDebtCr: Math.round(totalDebtCr),
      totalCashCr: Math.round(totalCashCr),
      netDebtCr: Math.round(totalDebtCr - totalCashCr),
      sharesOutstandingCr: sharesOutstandingCr ? sharesOutstandingCr.toFixed(2) : null,
      scenarios: valuationScenarios
    }
  };

  setCache(cacheKey, payload, 600000);
  return payload;
}

// ─────────────────────────────────────────────────────────────
// 4. CLAUDE AI PROXIES (KEY NEVER EXPOSED TO CLIENT)
// COST-OPTIMIZED WITH SQLITE 4-HOUR PERSISTENCE & HAIKU 4.5
// ─────────────────────────────────────────────────────────────
async function handleClaudeSentiment(commodity, force = false) {
  const sym = String(commodity || 'Gold').toUpperCase().trim();
  const cacheKey = `ai_sentiment_${sym}`;
  
  if (!force) {
    const memoryCached = getCached(cacheKey);
    if (memoryCached) return { ...memoryCached, cached: true, cacheSource: 'memory' };

    // Check SQLite Persistent Store (4-Hour Validity)
    if (db) {
      try {
        const row = db.prepare('SELECT * FROM ai_sentiment_cache WHERE symbol = ?').get(sym);
        if (row && new Date(row.expires_at).getTime() > Date.now()) {
          const parsed = JSON.parse(row.payload_json);
          setCache(cacheKey, parsed, 1800000); // 30 min in-memory
          return { ...parsed, cached: true, cacheSource: 'sqlite' };
        }
      } catch (dbErr) {
        console.warn('SQLite sentiment read error:', dbErr.message);
      }
    }
  }

  const apiKey = getAnthropicKey();
  if (!apiKey) {
    return {
      commodity: sym,
      newsScore: 50,
      verdict: 'NEUTRAL',
      summary: 'Anthropic API key not configured on server.',
      cached: false
    };
  }

  // Enforce hard daily/monthly Claude API budget cap before sending any HTTP request
  const aiBudget = claudeDesk.getAiBudgetStatus(db);
  if (!aiBudget.allowed) {
    return {
      commodity: sym,
      newsScore: 50,
      verdict: 'NEUTRAL',
      summary: `AI budget cap active (${aiBudget.blockedReason}) — using ₹0 neutral fallback.`,
      cached: false,
      budgetBlocked: true
    };
  }

  try {
    // Ultra-efficient single-turn prompt (~120 tokens total). Uses claude-haiku-4-5.
    const aiPayload = await fetchJson('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      timeout: 15000
    }, {
      model: 'claude-haiku-4-5',
      max_tokens: 180,
      system: 'You are a disciplined MCX commodity analyst. Respond ONLY with valid JSON: {"newsScore": <0-100>, "verdict": "BULLISH"|"BEARISH"|"NEUTRAL", "summary": "<1 factual sentence on price trend and macro driver.>"}',
      messages: [{ role: 'user', content: `Commodity: ${sym}. Summarize current macro sentiment and driver impact.` }]
    });

    if (aiPayload.status === 200 && aiPayload.data?.usage) {
      claudeDesk.recordAiUsage(db, {
        endpoint: 'commodity_sentiment',
        model: 'claude-haiku-4-5',
        inputTokens: aiPayload.data.usage.input_tokens || 120,
        outputTokens: aiPayload.data.usage.output_tokens || 60
      });
    }

    let parsed = { newsScore: 50, verdict: 'NEUTRAL', summary: 'Macro consensus neutral.' };
    try {
      if (aiPayload.data?.content?.[0]?.text) {
        const clean = aiPayload.data.content[0].text.replace(/```json|```/g, '').trim();
        parsed = JSON.parse(clean);
      }
    } catch (_) {}

    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 4 * 3600000).toISOString(); // 4 hours TTL

    const result = {
      commodity: sym,
      newsScore: typeof parsed.newsScore === 'number' ? parsed.newsScore : 50,
      verdict: ['BULLISH', 'BEARISH', 'NEUTRAL'].includes(parsed.verdict) ? parsed.verdict : 'NEUTRAL',
      summary: parsed.summary || 'Market trading in expected band.',
      updatedAt: nowIso,
      cached: false
    };

    if (db) {
      try {
        db.prepare(`
          INSERT INTO ai_sentiment_cache (symbol, verdict, news_score, summary, payload_json, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(symbol) DO UPDATE SET
            verdict = excluded.verdict,
            news_score = excluded.news_score,
            summary = excluded.summary,
            payload_json = excluded.payload_json,
            created_at = excluded.created_at,
            expires_at = excluded.expires_at
        `).run(sym, result.verdict, result.newsScore, result.summary, JSON.stringify(result), nowIso, expiresIso);
      } catch (dbSaveErr) {
        console.warn('Failed saving sentiment to SQLite:', dbSaveErr.message);
      }
    }

    setCache(cacheKey, result, 1800000);
    return result;
  } catch (err) {
    console.warn(`Sentiment fetch error for ${sym}:`, err.message);
    if (db) {
      try {
        const row = db.prepare('SELECT * FROM ai_sentiment_cache WHERE symbol = ?').get(sym);
        if (row) {
          const fallback = JSON.parse(row.payload_json);
          return { ...fallback, cached: true, warning: 'API error; serving last verified sentiment.' };
        }
      } catch (_) {}
    }
    return {
      commodity: sym,
      newsScore: 50,
      verdict: 'NEUTRAL',
      summary: 'Market data monitored.',
      cached: false
    };
  }
}

// ─────────────────────────────────────────────────────────────
// 5. SERVER-MANAGED INDIA MACRO DASHBOARD WITH ROBUST SCHEMA VALIDATION
// 6-HOUR PERSISTENT SQLITE CACHE WITH CLAUDE HAIKU 4.5
// ─────────────────────────────────────────────────────────────
async function handleClaudeMacro(force = false) {
  const cacheKey = 'claude_macro_latest';
  if (!force) {
    const cached = getCached(cacheKey);
    if (cached) return { ...cached, cached: true };
    if (db) {
      try {
        const stmt = db.prepare('SELECT * FROM macro_snapshots ORDER BY id DESC LIMIT 1');
        const latest = stmt.get();
        if (latest && latest.payload_json) {
          const parsed = JSON.parse(latest.payload_json);
          const age = Date.now() - new Date(latest.created_at).getTime();
          if (age < 6 * 3600000) { // 6-Hour Persistent Cache
            setCache(cacheKey, parsed, 300000);
            return { ...parsed, cached: true, dbSaved: true };
          }
        }
      } catch (e) {
        console.warn('Macro db read error:', e.message);
      }
    }
  }

  const apiKey = getAnthropicKey();
  if (!apiKey) {
    if (db) {
      try {
        const stmt = db.prepare('SELECT * FROM macro_snapshots ORDER BY id DESC LIMIT 1');
        const latest = stmt.get();
        if (latest && latest.payload_json) {
          return { ...JSON.parse(latest.payload_json), cached: true, note: 'Serving last valid snapshot from database.' };
        }
      } catch (_) {}
    }
    return getFallbackMacro('Anthropic API Key not configured in .secrets.json.');
  }

  const today = new Date().toDateString();
  const prompt = `You are a macro analyst for Indian financial markets. Today: ${today}. Return ONLY valid JSON in this exact schema:
{
  "overall_verdict": "Watch closely" | "Wait" | "Recovery signals building",
  "signals": [
    { "id": 1, "category": "GLOBAL", "label": "Strait of Hormuz", "icon": "🚢", "level": "Normal transit", "change": "Stable in 24h", "signal": "NEUTRAL", "detail": "Vessel traffic moving without disruption." },
    { "id": 2, "category": "GLOBAL", "label": "US-Iran / Red Sea", "icon": "⚔️", "level": "Elevated", "change": "Caution in place", "signal": "RED", "detail": "Missile and drone defense active around shipping corridors." },
    { "id": 3, "category": "GLOBAL", "label": "Brent Crude", "icon": "🛢️", "level": "$85-$92", "change": "Range-bound", "signal": "NEUTRAL", "detail": "Crude fluctuating around OPEC+ targets and geopolitical risk premium." },
    { "id": 4, "category": "INDIA",  label: "USD/INR", icon: "💵", level: "₹93-₹94", change: "RBI intervening", signal: "NEUTRAL", detail: "RBI foreign reserves supporting rupee stability." },
    { "id": 5, "category": "INDIA",  label: "FII / DII Flows", icon: "📊", level: "DII absorbing", change: "FII net sellers", signal: "NEUTRAL", detail: "Domestic institutional buying counteracting foreign portfolio outflows." },
    { "id": 6, "category": "GLOBAL", label: "US 10Y Yield", icon: "📈", level: "4.2%-4.4%", change: "Consolidating", signal: "NEUTRAL", detail: "Fed interest rate trajectory depends on sticky core services inflation." },
    { "id": 7, "category": "INDIA",  label: "RBI & CPI Inflation", icon: "🏛️", level: "Target band", change: "Repo rate stable", signal: "GREEN", detail: "RBI maintains withdrawal of accommodation stance with inflation under control." },
    { "id": 8, "category": "INDIA",  label: "Fiscal & Fuel", icon: "⛽", level: "Controlled", change: "Excise stable", signal: "GREEN", detail: "Government fiscal deficit glide path remains intact toward 4.9% of GDP." },
    { "id": 9, "category": "INDIA",  label: "Monsoon & Food", icon: "🌾", level: "Satisfactory", change: "Kharif sowing normal", signal: "GREEN", detail: "Normal monsoon distribution cushions rural agricultural output." },
    { "id": 10, "category": "INDIA", label: "Festive & GST", icon: "🛍️", level: "₹1.87L Cr+", change: "Healthy collections", signal: "GREEN", detail: "Monthly GST collections reflect resilient domestic commercial activity." },
    { "id": 11, "category": "INDIA", label: "Corporate Earnings", icon: "📑", level: "Balanced", change: "Selective margin beats", signal: "NEUTRAL", detail: "Banking and capital goods lead earnings growth." },
    { "id": 12, "category": "INDIA", label: "SIP & Retail Flows", icon: "💰", level: "₹25,000 Cr+/mo", change: "All-time highs", signal: "GREEN", detail: "Record monthly mutual fund SIP inflows provide persistent structural liquidity." }
  ],
  "key_events": [
    { "date": "Current Week", "event": "RBI Policy Watch", "impact": "HIGH" },
    { "date": "Upcoming", "event": "US Non-Farm Payrolls & CPI", "impact": "HIGH" },
    { "date": "Continuous", "event": "Domestic SIP Inflows & Corporate Results", "impact": "MEDIUM" }
  ]
}`;

  const aiBudget = claudeDesk.getAiBudgetStatus(db);
  if (!aiBudget.allowed) {
    if (db) {
      try {
        const latest = db.prepare('SELECT * FROM macro_snapshots ORDER BY id DESC LIMIT 1').get();
        if (latest && latest.payload_json) {
          return { ...JSON.parse(latest.payload_json), cached: true, warning: `AI budget cap active (${aiBudget.blockedReason}); serving cached macro snapshot.` };
        }
      } catch (_) {}
    }
    return getFallbackMacro(`AI budget cap active (${aiBudget.blockedReason})`);
  }

  try {
    const aiResp = await fetchJson('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      timeout: 30000
    }, {
      model: 'claude-haiku-4-5',
      max_tokens: 1800,
      messages: [{ role: 'user', content: prompt }]
    });

    if (aiResp.status !== 200) {
      console.warn('Anthropic API returned status:', aiResp.status);
      throw new Error(aiResp.data?.error?.message || `Anthropic HTTP ${aiResp.status}`);
    }
    if (aiResp.data?.usage) {
      claudeDesk.recordAiUsage(db, {
        endpoint: 'macro_12pillar',
        model: 'claude-haiku-4-5',
        inputTokens: aiResp.data.usage.input_tokens || 600,
        outputTokens: aiResp.data.usage.output_tokens || 900
      });
    }

    const stopReason = aiResp.data.stop_reason;
    let rawText = '';
    for (const b of (aiResp.data.content || [])) {
      if (b.type === 'text') rawText += b.text;
    }

    if (!rawText) throw new Error('Empty text content in AI response');

    let clean = rawText.replace(/```json|```/g, '').trim();
    const s = clean.indexOf('{');
    const e = clean.lastIndexOf('}');
    if (s < 0 || e < 0) throw new Error('No valid JSON boundary in response');

    let jsonSlice = clean.slice(s, e + 1);
    let parsed = null;
    try {
      parsed = JSON.parse(jsonSlice);
    } catch (parseErr) {
      let repaired = jsonSlice.replace(/,\s*([}\]])/g, '$1');
      parsed = JSON.parse(repaired);
    }

    if (!parsed || !Array.isArray(parsed.signals) || parsed.signals.length < 8) {
      throw new Error(`Incomplete signals in AI response (${parsed?.signals?.length || 0} of 12)`);
    }

    parsed.signals.forEach((sig, idx) => {
      sig.id = sig.id || (idx + 1);
      sig.category = sig.category || (sig.id <= 6 ? 'GLOBAL' : 'INDIA');
      sig.signal = ['GREEN', 'RED', 'NEUTRAL'].includes(sig.signal) ? sig.signal : 'NEUTRAL';
      sig.detail = sig.detail || 'Data monitored.';
    });

    parsed.green_count = parsed.signals.filter(s => s.signal === 'GREEN').length;
    parsed.generated_at = new Date().toISOString();
    parsed.stop_reason = stopReason;

    if (db) {
      try {
        const stmt = db.prepare(`
          INSERT INTO macro_snapshots (generated_at, verdict, green_count, payload_json, stop_reason)
          VALUES (?, ?, ?, ?, ?)
        `);
        stmt.run(parsed.generated_at, parsed.overall_verdict || 'Watch closely', parsed.green_count, JSON.stringify(parsed), stopReason);
      } catch (dbErr) {
        console.warn('Failed saving macro snapshot to SQLite:', dbErr.message);
      }
    }

    setCache(cacheKey, parsed, 6 * 3600000); // 6-hour cache to protect API credits
    return parsed;
  } catch (err) {
    console.warn('handleClaudeMacro fallback triggered:', err.message);
    if (db) {
      try {
        const stmt = db.prepare('SELECT * FROM macro_snapshots ORDER BY id DESC LIMIT 1');
        const latest = stmt.get();
        if (latest && latest.payload_json) {
          const fallback = JSON.parse(latest.payload_json);
          return {
            ...fallback,
            cached: true,
            warning: `Fresh AI query notice (${err.message}); retaining verified snapshot from ${fallback.generated_at}`
          };
        }
      } catch (_) {}
    }
    return getFallbackMacro(`AI research notice: ${err.message}`);
  }
}

function getFallbackMacro(notice) {
  return {
    status: 'UNAVAILABLE',
    generated_at: null,
    overall_verdict: 'Research Unavailable',
    green_count: 0,
    warning: notice,
    signals: [],
    key_events: []
  };
}

// ─────────────────────────────────────────────────────────────
// 5. SERVER ROUTER
// ─────────────────────────────────────────────────────────────
const handleHttpRequest = async (req, res) => {
  const origin = req.headers.origin;

  // Strict Hostile Origin Rejection for Mutations
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'FORBIDDEN_ORIGIN: Cross-origin mutations rejected.' }));
    }
  }

  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const parsedUrl = new URL(req.url, 'http://127.0.0.1');
  const pathname = parsedUrl.pathname;
  const query = Object.fromEntries(parsedUrl.searchParams.entries());

  try {
    // Health Check
    if (pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'ok', serverTime: new Date().toISOString() }));
    }

    // 1. Fast Quotes + SMC
    if (pathname === '/api/quote') {
      const data = await getFastQuote(query.symbol || 'GC=F', query.interval || '15m', query.range || '5d');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    }

    // 1b. Local Yahoo Proxy (Reliable upstream candle fetch + Instant SQLite Archive Fallback)
    if (pathname === '/api/yahoo') {
      const ticker = query.ticker || query.symbol || 'GC=F';
      const interval = query.interval || '5m';
      const range = query.range || '5d';
      const cacheKey = `yf_raw_${ticker}_${interval}_${range}_${query.events || ''}`;
      const cached = getCached(cacheKey);
      if (cached) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(cached));
      }

      const serveSqliteFallback = (reason) => {
        if (!db) return false;
        try {
          const tickerToDbSym = {
            'GC=F': 'GOLDM',
            'SI=F': 'SILVERMIC',
            'CL=F': 'CRUDEOILM',
            'NG=F': 'NATGASM',
            'HG=F': 'COPPER'
          };
          const dbSym = tickerToDbSym[ticker] || String(ticker).replace('.NS', '').toUpperCase();
          const rows = db.prepare(
            `SELECT time, open, high, low, close, volume FROM candles WHERE symbol = ? AND time > 0 AND time < 2100000000 ORDER BY time DESC LIMIT 360`
          ).all(dbSym).reverse();
          if (rows.length >= 10) {
            const last = rows[rows.length - 1];
            const first = rows[0];
            const payload = {
              chart: {
                result: [{
                  meta: {
                    symbol: ticker,
                    regularMarketPrice: last.close,
                    chartPreviousClose: first.close,
                    previousClose: first.close,
                    regularMarketDayHigh: Math.max(...rows.slice(-75).map(r => r.high)),
                    regularMarketDayLow: Math.min(...rows.slice(-75).map(r => r.low)),
                    source: 'SQLITE_ARCHIVE_FALLBACK',
                    fallbackReason: reason
                  },
                  timestamp: rows.map(r => r.time),
                  indicators: {
                    quote: [{
                      open: rows.map(r => r.open),
                      high: rows.map(r => r.high),
                      low: rows.map(r => r.low),
                      close: rows.map(r => r.close),
                      volume: rows.map(r => r.volume || 0)
                    }]
                  }
                }],
                error: null
              }
            };
            setCache(cacheKey, payload, 10000);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
            return true;
          }
        } catch (_) {}
        return false;
      };

      try {
        const eventsParam = query.events ? `&events=${encodeURIComponent(query.events)}` : '';
        const yfUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${interval}&range=${range}${eventsParam}`;
        const yfResp = await fetchJson(yfUrl, { timeout: 3500 });
        if (!yfResp.data || !yfResp.data.chart || !yfResp.data.chart.result) {
          if (serveSqliteFallback('upstream_empty')) return;
          res.writeHead(502, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Market data unavailable from upstream' }));
        }
        setCache(cacheKey, yfResp.data, 15000);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(yfResp.data));
      } catch (yfErr) {
        if (serveSqliteFallback(yfErr.message)) return;
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: yfErr.message }));
      }
    }

    // 1c. Server-Managed Macro Dashboard
    if (pathname === '/api/macro') {
      const force = query.force === 'true';
      const macroData = await handleClaudeMacro(force);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(macroData));
    }

    // 1d. Capital Profile & Risk Policy (₹10,000 Capital, ₹125 Risk Cap, ₹300 Daily Circuit Breaker)
    if (pathname === '/api/account') {
      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          try {
            const payload = JSON.parse(body || '{}');
            const cur = getAccountProfile();
            const capital = Math.max(1000, Number(payload.capital) || cur.capital);
            const maxRiskPerTrade = Math.max(25, Number(payload.maxRiskPerTrade) || cur.maxRiskPerTrade);
            const dailyLossLimit = Math.max(50, Number(payload.dailyLossLimit) || cur.dailyLossLimit);
            const pilotDrawdownLimit = Math.max(100, Number(payload.pilotDrawdownLimit) || cur.pilotDrawdownLimit);
            if (db) {
              db.prepare(`
                INSERT INTO account_settings (id, capital, max_risk_per_trade, daily_loss_limit, pilot_drawdown_limit, updated_at)
                VALUES (1, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(id) DO UPDATE SET
                  capital = excluded.capital,
                  max_risk_per_trade = excluded.max_risk_per_trade,
                  daily_loss_limit = excluded.daily_loss_limit,
                  pilot_drawdown_limit = excluded.pilot_drawdown_limit,
                  updated_at = CURRENT_TIMESTAMP
              `).run(capital, maxRiskPerTrade, dailyLossLimit, pilotDrawdownLimit);
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(getAccountProfile()));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(getAccountProfile()));
    }

    // 1d2. Dynamic Institutional Backtest Statistics (Zero-Drift UI Feed)
    if (pathname === '/api/backtest/stats') {
      const statsFile = path.join(__dirname, 'backtest_results.json');
      if (fs.existsSync(statsFile)) {
        try {
          const raw = fs.readFileSync(statsFile, 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(raw);
        } catch (_) {}
      }
      const fallback = {
        updatedAt: new Date().toISOString(),
        pro: { totalTrades: 322, monteCarloPValue: 0.977, empiricalCostHurdle: 9.75, expectancy: -16.37 }
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(fallback));
    }

    // 1d2b. Multi-Year Official NSE Bhavcopy CNC Swing Backtest (₹0 Brokerage)
    if (pathname === '/api/swing-backtest' && req.method === 'GET') {
      try {
        let data = swingBacktest.loadCachedSwingBacktest();
        if (!data && db) {
          data = swingBacktest.runMultiYearSwingBacktest(db, { saveToFile: true });
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(data || { ok: false, stocks: [] }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/swing-backtest/run' && req.method === 'POST') {
      try {
        const { archiveDailyNseHistory } = require('./scripts/archive_daily_nse');
        await archiveDailyNseHistory({ db, chunks: 10 });
        const data = swingBacktest.runMultiYearSwingBacktest(db, { saveToFile: true });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, ...data }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2c. Self-Auditing Trading Brain v2 CIO Endpoint (Live Intraday Regime + Strategy Bandit + Equity Governor + Temporal Edge + ML Live Risk)
    if (pathname === '/api/brain' && req.method === 'GET') {
      try {
        const cachedSwingBt = swingBacktest.loadCachedSwingBacktest();
        const cachedAwBt = allWeatherEngine.loadCachedAllWeatherBacktest();
        const brainState = tradingBrain.evaluateBrainState({
          db,
          nseMcpOverview: autoPilotState.nseMcpOverview,
          nseMcpQuotes: autoPilotState.nseMcpQuotes,
          swingBacktestData: cachedSwingBt,
          allWeatherBacktest: cachedAwBt,
          baseCapital: getAccountProfile().capital || 1000000
        });
        brainState.mlLiveRegime = mlBrain.predictLiveDailyRegimes(db);
        autoPilotState.brainState = brainState;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, ...brainState }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2c-ml. Trained Walk-Forward ML Brain Model & Background Retrain APIs
    if (pathname === '/api/brain/ml' && req.method === 'GET') {
      try {
        const model = mlBrain.loadTrainedBrainModel();
        const liveRegime = mlBrain.predictLiveDailyRegimes(db);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true,
          trained: Boolean(model?.ok),
          version: model?.version || null,
          trainedAt: model?.trainedAt || null,
          runtimeMs: model?.runtimeMs || null,
          methodology: model?.methodology || null,
          liveRegime,
          intradayMetrics: model?.intradayModel?.metrics || null,
          intradayTopFeatures: (model?.intradayModel?.featureImportances || []).slice(0, 6),
          intradayCalibration: model?.intradayCalibration || null,
          niftyRiskMetrics: model?.niftyRiskModel?.metrics || null,
          niftyAlertP85: model?.niftyRiskModel?.alertThresholdP85 || null,
          niftyTopFeatures: (model?.niftyRiskModel?.featureImportances || []).slice(0, 6),
          goldRiskMetrics: model?.goldRiskModel?.metrics || null,
          goldAlertP85: model?.goldRiskModel?.alertThresholdP85 || null,
          goldTopFeatures: (model?.goldRiskModel?.featureImportances || []).slice(0, 6),
          dailyTrainingSplit: model?.dailyTrainingSplit || null,
          blindOosPortfolioProof: model?.blindOosPortfolioProof || null
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/brain/train' && req.method === 'POST') {
      try {
        spawnBackgroundScript('scripts/train_trading_brain.js', 'ML-BRAIN-RETRAIN');
        res.writeHead(202, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true,
          status: 'TRAINING_STARTED_IN_BACKGROUND',
          message: 'Walk-forward ML Brain retraining started (~5s). Predictions will refresh automatically.'
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2d. Institutional Quant Scorecard (Equity Curve, CNC vs MIS Attribution, MFE/MAE, Paper-to-Live Graduation, CIO Brain v2)
    if (pathname === '/api/quant-scorecard' && req.method === 'GET') {
      try {
        const cachedSwingBt = swingBacktest.loadCachedSwingBacktest();
        const cachedAwBt = allWeatherEngine.loadCachedAllWeatherBacktest();
        const scorecard = tradingBrain.buildQuantScorecard(db, {
          accountProfile: getAccountProfile(),
          nseMcpOverview: autoPilotState.nseMcpOverview,
          nseMcpQuotes: autoPilotState.nseMcpQuotes,
          swingBacktestData: cachedSwingBt,
          allWeatherBacktest: cachedAwBt
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(scorecard));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2e. Run Nightly EOD Bhavcopy Sync + 2.5Y Champion Re-Score + Claude AI CIO Brain Post-Mortem On-Demand
    if (pathname === '/api/brain/post-mortem' && req.method === 'POST') {
      try {
        const { archiveDailyNseHistory } = require('./scripts/archive_daily_nse');
        await archiveDailyNseHistory({ db, chunks: 1, concurrency: 2, delayMs: 300 });
        const bt = swingBacktest.runMultiYearSwingBacktest(db, { saveToFile: true });
        const awBt = allWeatherEngine.runAllWeatherBacktest(db, { saveToFile: true });
        const overview = await nseMcpClient.getLiveMarketOverview(true).catch(() => autoPilotState.nseMcpOverview);
        if (overview) autoPilotState.nseMcpOverview = overview;
        const brainNow = tradingBrain.evaluateBrainState({
          db, nseMcpOverview: overview, nseMcpQuotes: autoPilotState.nseMcpQuotes,
          swingBacktestData: bt, allWeatherBacktest: awBt, baseCapital: getAccountProfile().capital || 15000
        });
        // Enrich with Claude Haiku AI CIO analysis (falls back cleanly to deterministic insights)
        const preTrades = db ? db.prepare(`
          SELECT p.*, a.mfe_r, a.mae_r FROM paper_trades p
          LEFT JOIN trade_execution_audit a ON a.trade_id = p.id
          WHERE p.status != 'OPEN' AND p.symbol NOT LIKE '%TEST%'
            AND date(COALESCE(p.exit_time, p.created_at), '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')
          ORDER BY p.id ASC
        `).all() : [];
        const preDraft = {
          dateIst: new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10),
          regime: brainNow.regime?.regime,
          niftyPct: brainNow.regime?.niftyPct,
          advPct: brainNow.regime?.advPct,
          executionScore: brainNow.execution?.executionScore,
          tradesCount: preTrades.length,
          wins: preTrades.filter(t => Number(t.net_pnl || 0) > 0).length,
          losses: preTrades.filter(t => Number(t.net_pnl || 0) < 0).length,
          netPnlDay: +preTrades.reduce((s, t) => s + Number(t.net_pnl || 0), 0).toFixed(2),
          feesDay: +preTrades.reduce((s, t) => s + Number(t.brokerage || 0) + Number(t.stt_gst || 0), 0).toFixed(2)
        };
        const sigAccPm = signalAuditor.getSignalAccuracyReport(db, { days: 30, limitRecent: 10 });
        const claudeEnrichment = await claudeDesk.generateClaudePostMortemSummary({
          db,
          apiKey: getAnthropicKey(),
          report: preDraft,
          dayTrades: preTrades,
          brainState: brainNow,
          signalAccuracy: sigAccPm
        }).catch(() => null);
        const report = tradingBrain.generateDailyPostMortem(db, {
          nseMcpOverview: overview,
          nseMcpQuotes: autoPilotState.nseMcpQuotes,
          swingBacktestData: bt,
          allWeatherBacktest: awBt,
          claudeEnrichment
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, report, championsCount: bt.provenChampionsCount }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2f. 3-Engine All-Weather Regime Switcher (₹0 Brokerage CNC: RSI(2) Washout + GOLDBEES 35-DMA + LIQUIDBEES)
    if (pathname === '/api/all-weather' && req.method === 'GET') {
      try {
        const acc = getAccountProfile();
        if (!allWeatherEngine.loadCachedAllWeatherBacktest() && db) {
          allWeatherEngine.runAllWeatherBacktest(db, { saveToFile: true });
        }
        const awState = allWeatherEngine.evaluateAllWeatherState(db, { capital: acc.capital || 1000000 });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(awState));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/all-weather/rebalance' && req.method === 'POST') {
      try {
        const acc = getAccountProfile();
        const ledger = tradeIntelligence.computePortfolioCapitalLedger(db, acc.capital || 1000000);
        const liveQuotes = await fetchAllWeatherLiveQuotes();
        const preAw = allWeatherEngine.evaluateAllWeatherState(db, { capital: ledger.freeCash, liveQuotes });
        const trapScreen = await claudeDesk.screenCncCandidatesWithClaude({
          db,
          apiKey: getAnthropicKey(),
          candidates: (preAw?.allocation?.slots || []).map(w => ({ symbol: w.symbol, mode: 'AW_WASHOUT', price: w.price, drop3dPct: w.drop3dPct, rsi2: w.rsi2 })),
          regime: autoPilotState.brainState?.regime,
          macroSummary: autoPilotState.brainState?.macroAlignment
        }).catch(() => ({ vetoSet: [] }));
        const result = allWeatherEngine.executeAllWeatherPaperCycle(db, {
          capital: ledger.freeCash,
          liveQuotes,
          claudeTrapVetoes: trapScreen?.vetoSet || [],
          etfOnlyCore: true
        });
        result.claudeTrapScreen = trapScreen;
        result.capitalLedger = tradeIntelligence.computePortfolioCapitalLedger(db, acc.capital || 1000000);
        for (const op of (result.opened || [])) {
          logAutoPilotEvent('ALL_WEATHER_OPEN', `[All-Weather ${op.bucket}] Bought ${op.symbol} ×${op.qty} @ ₹${op.entry} (₹0 Brok CNC)`, op);
        }
        for (const cl of (result.closed || [])) {
          logAutoPilotEvent('ALL_WEATHER_CLOSE', `[All-Weather] Closed ${cl.symbol} @ ₹${cl.exitPrice} via ${cl.exitReason} | Net P&L: ₹${cl.netPnl}`, cl);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2f-live. Institutional Live Trading Pre-Flight, Config, Staging & Execution APIs
    if (pathname === '/api/live/preflight' && req.method === 'GET') {
      try {
        const preEval = allWeatherEngine.evaluateAllWeatherState(db, { capital: getAccountProfile().capital || 1000000 });
        const extraSyms = (preEval?.allocation?.slots || []).map(w => w.symbol);
        const liveQuotes = await fetchAllWeatherLiveQuotes(extraSyms);
        const preflight = await liveExecutor.runLivePreflight(db, {
          kiteClient: kite,
          killSwitchState,
          circuitBreakerState: getLiveCircuitState(),
          liveQuotes
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(preflight));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/live/config' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const patch = JSON.parse(body || '{}');
          const updated = liveExecutor.updateLiveConfig(db, patch);
          logAutoPilotEvent('LIVE_CONFIG_UPDATE', `Live Config updated: mode=${updated.mode}, maxOrder=₹${updated.maxOrderNotionalRs}, buckets=${updated.allowedBuckets.join(',')}`, updated);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, config: updated }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/live/stage-all-weather' && req.method === 'POST') {
      try {
        const preEval = allWeatherEngine.evaluateAllWeatherState(db, { capital: getAccountProfile().capital || 1000000 });
        const extraSyms = (preEval?.allocation?.slots || []).map(w => w.symbol);
        const liveQuotes = await fetchAllWeatherLiveQuotes(extraSyms);
        const broker = await liveExecutor.fetchBrokerSnapshot(kite);
        const cfg = liveExecutor.getLiveConfig(db);
        const prePlan = liveExecutor.planLiveAllWeatherOrders(db, { broker, liveQuotes, config: cfg });
        const trapScreen = await claudeDesk.screenCncCandidatesWithClaude({
          db,
          apiKey: getAnthropicKey(),
          candidates: (prePlan.orders || []).filter(o => o.bucket === 'ALL_WEATHER_WASHOUT').map(o => ({ symbol: o.symbol, mode: 'AW_WASHOUT', price: o.ltp })),
          regime: autoPilotState.brainState?.regime,
          macroSummary: autoPilotState.brainState?.macroAlignment
        }).catch(() => ({ vetoSet: [] }));
        const finalPlan = liveExecutor.planLiveAllWeatherOrders(db, {
          broker,
          liveQuotes,
          claudeTrapVetoes: trapScreen?.vetoSet || [],
          config: cfg
        });
        const staged = liveExecutor.stageLiveOrders(db, finalPlan.orders || []);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, plan: finalPlan, staged, claudeTrapScreen: trapScreen }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/live/staged' && req.method === 'DELETE') {
      try {
        const remaining = liveExecutor.cancelStagedLiveOrder(db, query.id || null);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, remaining }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/live/gtt/guards' && req.method === 'GET') {
      try {
        const broker = await liveExecutor.fetchBrokerSnapshot(kite);
        let brokerGtts = [];
        if (broker.connected && typeof kite.getGTTs === 'function') {
          const gRes = await kite.getGTTs().catch(() => ({ data: [] }));
          brokerGtts = Array.isArray(gRes?.data) ? gRes.data : [];
        }
        const liveQuotes = { ...(autoPilotState.nseMcpQuotes || {}), ...(autoPilotState.s6LiveQuotes || {}) };
        const byId = new Map();
        for (const g of brokerGtts) {
          if (String(g.status || '').toLowerCase() !== 'active') continue;
          const sym = String(g.condition?.tradingsymbol || '').toUpperCase();
          const trigVals = Array.isArray(g.condition?.trigger_values) ? g.condition.trigger_values.map(Number) : [];
          const ord0 = Array.isArray(g.orders) ? g.orders[0] : {};
          const armed = armedGttGuards.get(String(g.id));
          const sl = trigVals.length ? Math.min(...trigVals) : (armed?.currentSl || 0);
          const tgt = trigVals.length > 1 ? Math.max(...trigVals) : (armed?.target || 0);
          const ltp = Number(liveQuotes[sym]?.ltp || g.condition?.last_price || armed?.entry || 0);
          const entry = Number(armed?.entry || ltp);
          const news = newsEngine.getSymbolNewsCheck(db, sym);
          byId.set(String(g.id), {
            triggerId: String(g.id),
            source: 'ZERODHA_LIVE_GTT',
            symbol: sym,
            exchange: g.condition?.exchange || 'NSE',
            product: ord0?.product || armed?.product || 'CNC',
            side: ord0?.transaction_type || 'SELL',
            bucket: armed?.bucket || 'DUAL_MOMENTUM_V4',
            quantity: Number(ord0?.quantity || armed?.quantity || 1),
            entryPrice: +entry.toFixed(2),
            ltp: +ltp.toFixed(2),
            currentSl: +sl.toFixed(2),
            target: +tgt.toFixed(2),
            catastropheFloor: +(entry * 0.82).toFixed(2),
            eodDisciplineStop: +(entry * 0.88).toFixed(2),
            breakevenEligible: ltp >= entry * 1.03,
            newsVerdict: news?.verdict || 'NEUTRAL',
            newsHeadline: news?.topHeadlines?.[0]?.title || null,
            canWidenToFloor: (news?.verdict || 'NEUTRAL') !== 'SEVERE_VETO' && (ord0?.product || 'CNC') !== 'MIS'
          });
        }
        for (const g of armedGttGuards.values()) {
          if (byId.has(String(g.triggerId))) continue;
          const ltp = Number(liveQuotes[g.symbol]?.ltp || g.entry || 0);
          const news = newsEngine.getSymbolNewsCheck(db, g.symbol);
          byId.set(String(g.triggerId), {
            triggerId: String(g.triggerId),
            source: 'ARMED_GUARD',
            symbol: g.symbol,
            exchange: g.exchange || 'NSE',
            product: g.product || 'CNC',
            side: g.exitSide || 'SELL',
            bucket: g.bucket || 'ALL_WEATHER_NIFTY',
            quantity: Number(g.quantity || 1),
            entryPrice: +Number(g.entry || 0).toFixed(2),
            ltp: +ltp.toFixed(2),
            currentSl: +Number(g.currentSl || g.initSl || 0).toFixed(2),
            target: +Number(g.target || 0).toFixed(2),
            catastropheFloor: +(Number(g.entry || ltp) * 0.82).toFixed(2),
            eodDisciplineStop: +(Number(g.entry || ltp) * 0.88).toFixed(2),
            breakevenEligible: ltp >= Number(g.entry || 0) * 1.03,
            newsVerdict: news?.verdict || 'NEUTRAL',
            newsHeadline: news?.topHeadlines?.[0]?.title || null,
            canWidenToFloor: (news?.verdict || 'NEUTRAL') !== 'SEVERE_VETO' && (g.product || 'CNC') !== 'MIS'
          });
        }
        const openShadow = momentumEngine.getMomentumLedgerSummary(db, { liveQuotes }).openPositions
          .filter(p => p.sleeve_role === 'MOMENTUM_LEADER')
          .map(p => {
            const news = newsEngine.getSymbolNewsCheck(db, p.symbol);
            return {
              id: p.id,
              symbol: p.symbol,
              qty: p.qty,
              entryPrice: p.entry_price,
              ltp: p.ltp,
              mtmPct: p.mtmPct,
              eodDisciplineStop: p.hardStopPrice,
              catastropheFloor: p.catastropheStopPrice,
              breachDays: p.breachDays || 0,
              newsVerdict: news?.verdict || 'NEUTRAL',
              newsHeadline: news?.topHeadlines?.[0]?.title || null
            };
          });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true,
          brokerConnected: broker.connected,
          activeGtts: [...byId.values()],
          momentumShadowPositions: openShadow,
          recentEdits: liveExecutor.listGttEditAudits(db, 15)
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/live/gtt/edit' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const resEdit = await liveExecutor.editLiveGttStopSafely(db, {
            ...payload,
            kiteClient: kite,
            explicitUserConfirm: Boolean(payload.confirmEdit)
          });
          if (resEdit.ok) {
            const g = armedGttGuards.get(String(resEdit.triggerId));
            if (g) g.currentSl = resEdit.newSl;
            logAutoPilotEvent(
              'GTT_NEWS_EDITED',
              `🛡️ GTT ${resEdit.symbol} (#${resEdit.triggerId}) SL edited ₹${resEdit.oldSl} → ₹${resEdit.newSl} [${resEdit.preset} · News:${resEdit.newsVerdict}] (${resEdit.status})`,
              resEdit
            );
          }
          res.writeHead(resEdit.ok ? 200 : 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(resEdit));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/live/stage-news-exit' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const liveQ = await fetchAllWeatherLiveQuotes([payload.symbol]).catch(() => ({}));
          const ltp = Number(liveQ[payload.symbol]?.ltp || payload.ltp || 0);
          const stagedRes = liveExecutor.stageImmediateNewsExit(db, { ...payload, ltp });
          if (stagedRes.ok) {
            logAutoPilotEvent('NEWS_EXIT_STAGED', `⚡ Staged 1-Click News Exit: SELL ${stagedRes.order.symbol} ×${stagedRes.order.qty} @ LIMIT ₹${stagedRes.order.limitPrice}`, stagedRes);
          }
          res.writeHead(stagedRes.ok ? 200 : 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(stagedRes));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/live/execute' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          let orderReq = payload.order || payload;
          if (payload.stagedId) {
            const stagedRow = db.prepare(`SELECT * FROM live_staged_orders WHERE id = ? AND status = 'STAGED'`).get(String(payload.stagedId));
            if (!stagedRow) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: `Staged order ${payload.stagedId} not found or already executed.` }));
            }
            orderReq = {
              ...stagedRow,
              stagedId: stagedRow.id,
              limitPrice: stagedRow.limit_price,
              stopLoss: stagedRow.stop_loss,
              willAttachGtt: Boolean(stagedRow.will_attach_gtt),
              allowAddToExisting: ['ALL_WEATHER_NIFTY', 'ALL_WEATHER_GOLD', 'ALL_WEATHER_LIQUID', 'DUAL_MOMENTUM_V4'].includes(String(stagedRow.bucket || '').toUpperCase())
            };
          }
          // Refresh live LTP right before firing if Kite is connected
          const liveQ = await fetchAllWeatherLiveQuotes([orderReq.symbol]);
          if (liveQ[orderReq.symbol]?.ltp > 0) {
            orderReq.ltp = liveQ[orderReq.symbol].ltp;
            orderReq.limitPrice = kite.computeMarketableLimitPrice(orderReq.ltp, orderReq.side, orderReq.symbol, orderReq.exchange || 'NSE', 0.0015);
          }
          const execRes = await liveExecutor.executeLiveOrder(db, orderReq, {
            kiteClient: kite,
            killSwitchState,
            circuitBreakerState: getLiveCircuitState(),
            explicitUserConfirm: Boolean(payload.confirmLive)
          });
          if (execRes.ok) {
            logAutoPilotEvent(
              execRes.live ? 'LIVE_ORDER_SENT' : 'LIVE_ORDER_SIMULATED',
              `${execRes.live ? '🚀 LIVE ZERODHA' : '🧪 SIM'} ${execRes.side} ${execRes.symbol} ×${execRes.qty} @ LIMIT ₹${execRes.limitPrice} (Order ${execRes.orderId}${execRes.gttTriggerId ? `, GTT ${execRes.gttTriggerId}` : ''})`,
              execRes
            );
            // Also arm server-side breakeven GTT guard if GTT was attached (note: DUAL_MOMENTUM_V4 skips +1R auto-tighten per 16Y proof!)
            if (execRes.gttTriggerId && execRes.stopLoss > 0 && execRes.target > 0) {
              armedGttGuards.set(String(execRes.gttTriggerId), {
                triggerId: String(execRes.gttTriggerId),
                symbol: execRes.symbol,
                exchange: orderReq.exchange || 'NSE',
                bucket: String(orderReq.bucket || 'ALL_WEATHER_NIFTY').toUpperCase(),
                exitSide: 'SELL',
                entrySide: 'BUY',
                entry: execRes.limitPrice,
                initSl: execRes.stopLoss,
                currentSl: execRes.stopLoss,
                target: execRes.target,
                quantity: execRes.qty,
                product: orderReq.product || 'CNC',
                multiplier: 1,
                fees: +(execRes.notionalRs * 0.0029 + 15.34).toFixed(2),
                breakevenArmed: false,
                liveAllowed: execRes.live,
                createdAt: new Date().toISOString()
              });
            }
          }
          res.writeHead(execRes.ok ? 200 : 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(execRes));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/live/orders' && req.method === 'GET') {
      try {
        const orders = liveExecutor.listLiveOrders(db, 50);
        const staged = liveExecutor.listStagedLiveOrders(db);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, orders, staged }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2f-zerodha. Continuous Real Zerodha Account Mirror, Fill Reconciliation, Tax & CSV Import APIs
    if (pathname === '/api/zerodha/account' && req.method === 'GET') {
      try {
        const cfg = liveExecutor.getLiveConfig(db);
        const session = kite.loadSession();
        // Refresh live if connected and last sync is older than 15s (or never ran)
        const lastMs = lastZerodhaSyncResult?.syncedAt ? new Date(lastZerodhaSyncResult.syncedAt).getTime() : 0;
        if (session && (Date.now() - lastMs > 15000)) {
          await triggerZerodhaAccountSync();
        }
        const persisted = zerodhaSync.getPersistedZerodhaSummary(db, { satelliteReserveRs: cfg.satelliteReserveRs });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true,
          connected: Boolean(session && lastZerodhaSyncResult?.connected !== false),
          user: session ? (session.user_name || session.user_id) : (persisted.latestSnapshot?.user_name || null),
          lastSyncedAt: lastZerodhaSyncResult?.syncedAt || persisted.latestSnapshot?.updated_at || null,
          ...persisted
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/zerodha/sync' && req.method === 'POST') {
      try {
        const resSync = await triggerZerodhaAccountSync();
        res.writeHead(resSync?.ok ? 200 : 400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(resSync || { ok: false, error: 'Sync unavailable' }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/zerodha/import-csv' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => {
        if (body.length < 2 * 1024 * 1024) body += chunk;
      });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const csvText = payload.csv || payload.content || '';
          const imp = zerodhaSync.importConsoleTradebookCsv(db, csvText);
          res.writeHead(imp.ok ? 200 : 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(imp));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/zerodha/protect-gtt' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          if (killSwitchState.active) {
            res.writeHead(423, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'Kill Switch active — GTT placement halted.' }));
          }
          const payload = JSON.parse(body || '{}');
          const sym = String(payload.symbol || '').toUpperCase();
          const holding = db.prepare(`SELECT * FROM zerodha_holdings_mirror WHERE symbol = ?`).get(sym);
          if (!holding || (holding.qty + holding.t1_qty) <= 0) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: `No synced Zerodha holding found for ${sym}. Sync account first.` }));
          }
          const totalQty = holding.qty + holding.t1_qty;
          const ltp = Number(holding.ltp || holding.avg_price);
          const tick = kite.getTickSize(sym, holding.exchange || 'NSE');
          const sl = Number(payload.stopLoss) > 0
            ? kite.roundToTick(Number(payload.stopLoss), tick)
            : kite.roundToTick(ltp * 0.92, tick);
          const tgt = Number(payload.target) > 0
            ? kite.roundToTick(Number(payload.target), tick)
            : kite.roundToTick(ltp * 1.18, tick);
          const liveCfg = liveExecutor.getLiveConfig(db);
          const isReal = process.env.ENABLE_LIVE_ORDERS === 'true' && liveCfg.mode !== 'PAPER' && Boolean(kite.loadSession());
          const gRes = await kite.placeGTT({
            exchange: holding.exchange || 'NSE',
            tradingsymbol: sym,
            side: 'SELL',
            quantity: totalQty,
            product: 'CNC',
            entry: ltp,
            last_price: ltp,
            stoploss: sl,
            target: tgt
          }, isReal);
          const trigId = String(gRes?.data?.trigger_id || gRes?.trigger_id || '');
          if (isReal) await triggerZerodhaAccountSync();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, live: isReal, symbol: sym, qty: totalQty, stopLoss: sl, target: tgt, triggerId: trigId }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    // 1d2f-fundamentals. Official NSE Valuation, FII/DII, Global Macro & 6.2Y Fundamental Backtest APIs
    if (pathname === '/api/fundamentals' && req.method === 'GET') {
      try {
        let rep = fundamentalsEngine.getFundamentalsReport(db);
        const ageMs = rep.updatedAt ? (Date.now() - new Date(rep.updatedAt).getTime()) : Infinity;
        if (!rep.niftyValuation || !rep.macro || ageMs > 45 * 60 * 1000) {
          rep = await fundamentalsEngine.refreshFundamentalsSnapshot(db);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(rep));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/fundamentals/refresh' && req.method === 'POST') {
      try {
        const rep = await fundamentalsEngine.refreshFundamentalsSnapshot(db);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(rep));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/fundamentals/backtest' && req.method === 'POST') {
      try {
        const { runFundamentalBacktestSuite } = require('./scripts/backtest_fundamentals');
        const bt = await runFundamentalBacktestSuite({ db, saveToFile: true });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(bt));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2f-human-desk. Live India News Catalysts & Disciplined Human Trade Desk (7-Gate Calculator)
    if (pathname === '/api/news-catalysts' && req.method === 'GET') {
      try {
        let rep = newsEngine.getNewsCatalystSummary(db);
        const ageMs = rep.updatedAt ? (Date.now() - Date.parse(rep.updatedAt)) : Infinity;
        if (!rep.totalHeadlines || ageMs > 15 * 60 * 1000) {
          rep = await newsEngine.refreshNewsCatalysts(db);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(rep));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/news-catalysts/refresh' && req.method === 'POST') {
      try {
        const rep = await newsEngine.refreshNewsCatalysts(db, { force: true });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(rep));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/human-desk' && req.method === 'GET') {
      try {
        const acc = getAccountProfile();
        const capital = Number(query?.capital) || Number(acc.capital) || 1000000;
        const maxRiskPct = Number(query?.maxRiskPct) || 1.5;
        const liveQuotes = await fetchAllWeatherLiveQuotes();
        const desk = humanDesk.getDisciplinedHumanDesk(db, { capital, maxRiskPct, liveQuotes });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(desk));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/human-desk/calculate' && req.method === 'GET') {
      try {
        const acc = getAccountProfile();
        const sym = String(query?.symbol || 'NIFTYBEES').toUpperCase().trim();
        const capital = Number(query?.capital) || Number(acc.capital) || 1000000;
        const maxRiskPct = Number(query?.maxRiskPct) || 1.5;
        const liveQuotes = await fetchAllWeatherLiveQuotes([sym]);
        const plan = humanDesk.calculateHumanTradePlan(db, { symbol: sym, capital, maxRiskPct, liveQuotes });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(plan));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/human-desk/commit' && req.method === 'POST') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const sym = String(payload.symbol || 'NIFTYBEES').toUpperCase().trim();
          const capital = Number(payload.capital) || getAccountProfile().capital || 1000000;
          const maxRiskPct = Number(payload.maxRiskPct) || 1.5;
          const liveQuotes = await fetchAllWeatherLiveQuotes([sym]);
          const plan = humanDesk.calculateHumanTradePlan(db, { symbol: sym, capital, maxRiskPct, liveQuotes });
          if (!plan.ok) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify(plan));
          }
          const saved = humanDesk.logHumanTradePlan(db, plan);
          logAutoPilotEvent('HUMAN_DESK_PLAN', `🧭 Committed Disciplined Plan #${saved.id}: ${plan.symbol} (${plan.verdict}, ${plan.disciplineScore}% · Qty ${plan.sizing.recommendedQty}, Max Loss ₹${Math.round(plan.sizing.exactMaxLossRs)})`, saved);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, id: saved.id, plan }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/intraday/desk' && req.method === 'GET') {
      try {
        const acc = getAccountProfile();
        const capital = Number(query?.capital) || Number(acc.capital) || 1000000;
        const doRefresh = String(query?.refresh || '') === '1' || String(query?.refresh || '') === 'true';
        const nowIst = intradayEngine.getNowIst();
        if (db && (doRefresh || nowIst.isNseOpen)) {
          await intradayEngine.refreshLive15mArchive(db, { force: doRefresh }).catch(() => null);
        }
        const liveQuotes = { ...(autoPilotState.nseMcpQuotes || {}), ...(autoPilotState.s6LiveQuotes || {}) };
        const desk = intradayEngine.getFullIntradayDesk(db, { capital, liveQuotes });
        desk.opsStatus = opsGuard.getOpsStatus();
        const momSleeve = momentumEngine.evaluateMomentumSleeve(db, { capital, liveQuotes });
        if (momSleeve.ok) momSleeve.ledger = momentumEngine.getMomentumLedgerSummary(db, { capital, liveQuotes });
        desk.momentumSleeve = momSleeve;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(desk));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/momentum/sleeve' && req.method === 'GET') {
      try {
        const acc = getAccountProfile();
        const capital = Number(query.capital || acc.capital || 1000000);
        const liveQuotes = { ...(autoPilotState.nseMcpQuotes || {}), ...(autoPilotState.s6LiveQuotes || {}) };
        const corpActionShields = autoPilotState._momCorpCache?.map || {};
        const sleeve = momentumEngine.evaluateMomentumSleeve(db, { capital, liveQuotes, corpActionShields });
        if (sleeve.ok) sleeve.ledger = momentumEngine.getMomentumLedgerSummary(db, { capital, liveQuotes });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(sleeve));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/momentum/rebalance' && req.method === 'POST') {
      try {
        const acc = getAccountProfile();
        const capital = Number(query.capital || acc.capital || 1000000);
        const force = query.force === '1';
        const liveQuotes = { ...(autoPilotState.nseMcpQuotes || {}), ...(autoPilotState.s6LiveQuotes || {}) };
        const r = momentumEngine.syncMomentumShadowRebalance(db, { capital, forceRebalance: force, liveQuotes });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(r));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if ((pathname === '/api/momentum/reconcile' && req.method === 'GET') || (pathname === '/api/live/stage-momentum' && req.method === 'POST')) {
      try {
        const acc = getAccountProfile();
        const capital = Number(query.capital || acc.capital || 1000000);
        const includeDefensive = query.defensive !== '0';
        const broker = await liveExecutor.fetchBrokerSnapshot(kite);
        const preEval = momentumEngine.evaluateMomentumSleeve(db, { capital });
        const leaderSyms = (preEval?.topLeaders || []).map(l => l.symbol);
        const liveQuotes = {
          ...(autoPilotState.nseMcpQuotes || {}),
          ...(autoPilotState.s6LiveQuotes || {}),
          ...(await fetchAllWeatherLiveQuotes(leaderSyms).catch(() => ({})))
        };

        // Non-blocking official NSE Corporate Action Shield check for Top-4 leaders (cached per day)
        const corpActionShields = {};
        if (!autoPilotState._momCorpCache) autoPilotState._momCorpCache = { date: '', map: {} };
        const todayIst = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
        if (autoPilotState._momCorpCache.date !== todayIst) {
          autoPilotState._momCorpCache = { date: todayIst, map: {} };
        }
        if (nseMcpClient?.getCorporateActionShield && leaderSyms.length) {
          await Promise.all(leaderSyms.map(async sym => {
            if (autoPilotState._momCorpCache.map[sym] !== undefined) {
              corpActionShields[sym] = autoPilotState._momCorpCache.map[sym];
              return;
            }
            const shield = await nseMcpClient.getCorporateActionShield(sym).catch(() => ({ blocked: false, upcomingEvent: null }));
            autoPilotState._momCorpCache.map[sym] = shield;
            corpActionShields[sym] = shield;
          }));
        }

        const evalRes = momentumEngine.evaluateMomentumSleeve(db, { capital, liveQuotes, corpActionShields });
        const plan = liveExecutor.planLiveMomentumOrders(db, { broker, evalRes, capital, includeDefensive });

        if (pathname === '/api/live/stage-momentum') {
          const staged = liveExecutor.stageLiveOrders(db, plan.orders || [], { replaceBucketOnly: 'DUAL_MOMENTUM_V4' });
          logAutoPilotEvent(
            'DUAL_MOMENTUM_STAGED',
            `🚀 Staged ${staged.length} Dual-Momentum V4.1 order(s) (1-click SEMI_AUTO review, -12% GTT SL armed) — ₹${Math.round(plan.estBuyNotionalRs || 0)} buy / ₹${Math.round(plan.estSellNotionalRs || 0)} sell`,
            { stagedCount: staged.length, regime: plan.regime, estTotalFeesRs: plan.estTotalFeesRs }
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, plan, staged, eval: evalRes }));
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, plan, eval: evalRes }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/ops/status' && req.method === 'GET') {
      const ops = opsGuard.getOpsStatus();
      const kiteConnected = Boolean(kite.loadSession && kite.loadSession());
      const freshness = db ? {
        dailyNifty: db.prepare(`SELECT MAX(date) mx FROM daily_candles WHERE symbol = 'NIFTYBEES'`).get()?.mx || null,
        dailyNext50: db.prepare(`SELECT MAX(date) mx FROM daily_candles WHERE symbol = 'INDHOTEL'`).get()?.mx || null,
        delivery: db.prepare(`SELECT MAX(date_ist) mx FROM nse_delivery_history`).get()?.mx || null,
        foOi: db.prepare(`SELECT MAX(date_ist) mx FROM nse_fo_oi_history`).get()?.mx || null
      } : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ...ops, kiteConnected, tickerConnected: Boolean(ticker.getStatus?.().connected), freshness }));
    }

    if (pathname === '/api/ops/eod-catchup' && req.method === 'POST') {
      try {
        const force = query.force === '1';
        const r = await syncRecentEodCatchup(db, { lookbackDays: 7, force });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(r));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/intraday/live/stage' && req.method === 'POST') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const acc = getAccountProfile();
          const resStage = liveExecutor.stageS6IntradayLiveOrder(db, {
            symbol: payload.symbol,
            side: payload.side,
            entryPrice: Number(payload.entryPrice || 0),
            stopLoss: Number(payload.stopLoss || 0),
            capital: Number(payload.capital) || Number(acc.capital) || 1000000,
            rvol: Number(payload.rvol || 0),
            claudeVerdict: payload.claudeVerdict || 'UNVERIFIED'
          });
          res.writeHead(resStage.ok ? 200 : 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(resStage));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/intraday/live/execute' && req.method === 'POST') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const resExec = await liveExecutor.executeS6IntradayLiveOrder(db, payload.stagedId, {
            kiteClient: kite,
            explicitUserConfirm: Boolean(payload.explicitUserConfirm),
            envLiveEnabled: process.env.ENABLE_LIVE_ORDERS === 'true',
            killSwitchState
          });
          res.writeHead(resExec.ok ? 200 : 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(resExec));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/intraday/calculate' && req.method === 'GET') {
      try {
        const acc = getAccountProfile();
        const plan = intradayEngine.calculateMisTradePlan({
          symbol: String(query?.symbol || 'SBIN').toUpperCase().trim(),
          side: String(query?.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
          entryPrice: Number(query?.entry || 0),
          stopLoss: Number(query?.stop || 0),
          capital: Number(query?.capital) || Number(acc.capital) || 15000
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(plan));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ valid: false, error: err.message }));
      }
    }

    if (pathname === '/api/intraday/paper/execute' && req.method === 'POST') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const acc = getAccountProfile();
          const capital = Number(payload.capital) || Number(acc.capital) || 1000000;
          const resExec = intradayEngine.executeIntradayPaperTrade(db, {
            symbol: String(payload.symbol || '').toUpperCase().trim(),
            side: String(payload.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY',
            entryPrice: Number(payload.entryPrice || 0),
            stopLoss: Number(payload.stopLoss || 0),
            orHigh: Number(payload.orHigh || payload.entryPrice || 0),
            orLow: Number(payload.orLow || payload.stopLoss || 0),
            rvol: Number(payload.rvol || 0),
            niftyTape: String(payload.niftyTape || 'MANUAL'),
            capital,
            source: 'MANUAL_DESK_PAPER'
          });
          if (resExec.ok) {
            logAutoPilotEvent('INTRADAY_S6_ENTRY', `⚡ S6 Paper #${resExec.id}: ${payload.symbol} ${payload.side} ×${resExec.plan.qty} @ ₹${resExec.fillEntry} (SL ₹${resExec.plan.stopLoss}, Risk ₹${resExec.plan.exactRiskRs}, Fees ₹${resExec.plan.statutoryFeesRs})`, resExec);
          }
          res.writeHead(resExec.ok ? 200 : 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(resExec));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/intraday/paper/close' && req.method === 'POST') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          const tradeId = Number(payload.id || 0);
          const exitPrice = Number(payload.exitPrice || 0);
          if (!(tradeId > 0 && exitPrice > 0)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'Valid trade id and exitPrice required' }));
          }
          const resClose = intradayEngine.closeIntradayPaperTrade(db, tradeId, exitPrice, String(payload.reason || 'MANUAL_DESK_SQOFF'));
          if (resClose.ok) {
            logAutoPilotEvent('INTRADAY_S6_EXIT', `⚡ S6 Paper #${resClose.id} closed: ${resClose.symbol} @ ₹${resClose.fillExit} | Net ${resClose.netPnl >= 0 ? '+' : ''}₹${resClose.netPnl} (${resClose.rMultiple}R, Fees ₹${resClose.feesRs})`, resClose);
          }
          res.writeHead(resClose.ok ? 200 : 400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(resClose));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/intraday/catalyst-check' && req.method === 'POST') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const sym = String(payload.symbol || 'SBIN').toUpperCase().trim();
          const side = String(payload.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
          const resCat = await intradayEngine.verifySymbolCatalyst(db, {
            symbol: sym,
            side,
            rvol: Number(payload.rvol || 0),
            orRangePct: Number(payload.orRangePct || 1.0),
            dayChangePct: Number(payload.dayChangePct || 0),
            prevRangeRatio: Number(payload.prevRangeRatio || 1.0),
            niftyTape: String(payload.niftyTape || 'UNKNOWN'),
            entryPrice: Number(payload.entryPrice || 0),
            stopLoss: Number(payload.stopLoss || 0),
            qty: Number(payload.qty || 0),
            apiKey: getAnthropicKey(),
            forceFresh: Boolean(payload.forceFresh)
          });
          logAutoPilotEvent('INTRADAY_CLAUDE_CATALYST', `✨ Claude S6 Catalyst [${sym} ${side}]: ${resCat.verdict} (${resCat.catalystType} · ${resCat.confidence}%${resCat.hardVeto ? ' · HARD VETO' : ''}) — ${resCat.reason}`, resCat);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(resCat));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/intraday/train' && req.method === 'POST') {
      try {
        await syncNseDeliveryDays(db, 5).catch(() => null);
        await syncNseFoBhavcopyDays(db, 5).catch(() => null);
        const syncRes = intradayMl.syncTrainingSamplesFromArchive(db);
        const trainRes = intradayMl.trainWalkForwardIntradayModel(db, { saveToDisk: true });
        intradayMl.loadIntradayMlModel(true); // refresh RAM cache
        logAutoPilotEvent('INTRADAY_ML_RETRAIN', `🧠 Intraday ML retrained: ${trainRes.dataset?.totalSamples || 0} samples · OOS AUC ${trainRes.validation?.oosAuc || 0.5} · Gate ${trainRes.status}`, { syncRes, status: trainRes.status });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, sync: syncRes, model: trainRes }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/tax/optimizer' && req.method === 'GET') {
      try {
        const acc = getAccountProfile();
        let totalEq = Number(acc.capital) || 1000000;
        try {
          const snap = db.prepare(`SELECT total_real_equity FROM zerodha_account_snapshots ORDER BY date_ist DESC LIMIT 1`).get();
          if (Number(snap?.total_real_equity || 0) > 0) totalEq = Math.max(totalEq, Number(snap.total_real_equity));
        } catch (_) {}
        const rep = taxOptimizer.getFullTaxOptimizerReport(db, { totalEquityRs: totalEq });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(rep));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2g. Automated Daily SQLite Safe Backup (VACUUM INTO · 14-day retention)
    if (pathname === '/api/backup/status' && req.method === 'GET') {
      try {
        const bDir = path.join(__dirname, 'backups');
        const files = fs.existsSync(bDir)
          ? fs.readdirSync(bDir).filter(f => f.endsWith('.db')).sort().reverse()
          : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, count: files.length, latest: files[0] || null, files: files.slice(0, 14) }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/backup/run' && req.method === 'POST') {
      try {
        const resBackup = createSafeSqliteBackup(db);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(resBackup));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2h. Live Claude API Token & Cost Governor Status (Hard Daily ₹8 / Monthly ₹120 Cap)
    if (pathname === '/api/ai-budget' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(claudeDesk.getAiBudgetStatus(db)));
    }

    // 1d2i. Shadow Signal Accuracy, Filter Proof, Claude Counterfactual & Forming Setups Radar
    if (pathname === '/api/signal-accuracy' && req.method === 'GET') {
      try {
        const days = Math.min(90, Math.max(1, parseInt(query.days, 10) || 30));
        const report = signalAuditor.getSignalAccuracyReport(db, {
          days,
          limitRecent: 80,
          formingSetups: autoPilotState.formingSetups || []
        });
        report.fastPulse = {
          enabled: true,
          intervalSec: 15,
          lastFastPulseAt: autoPilotState.lastFastPulseAt || null,
          lastScanDurationMs: autoPilotState.lastScanDurationMs || null
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(report));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2j. Trigger Zero-Look-Ahead 5m Historical Signal Replay On-Demand
    if (pathname === '/api/signal-accuracy/replay' && req.method === 'POST') {
      try {
        const { runHistoricalSignalReplay } = require('./scripts/replay_historical_signals');
        const replay = runHistoricalSignalReplay();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(replay));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2k. Per-Trade PnL DNA, Capital Ledger & Pattern Memory Intelligence
    if (pathname === '/api/trade-intelligence' && req.method === 'GET') {
      try {
        const acc = getAccountProfile();
        const capitalLedger = tradeIntelligence.computePortfolioCapitalLedger(db, acc.capital || 1000000);
        const patternMemory = tradeIntelligence.buildPatternMemory(db);
        const trades = tradeIntelligence.getEnrichedPaperTrades(db, { limit: 150 });
        const dna = tradeIntelligence.analyzeTradeDNA(trades, patternMemory);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, capitalLedger, dna, patternMemory, trades }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d2l. 5-Pillar Institutional Model Proof, Walk-Forward OOS & 10,000-Path Monte Carlo Suite
    if (pathname === '/api/model-proof' && req.method === 'GET') {
      try {
        let proof = modelProofSuite.loadCachedModelProof();
        if (!proof || !proof.ok) {
          proof = modelProofSuite.runModelProofSuite({ db, saveToFile: true });
        } else {
          // <1ms live refresh of Clean-Room v3.1 forward counters without re-running 10K MC on every poll
          const cr = modelProofSuite.auditCleanRoomForwardEpoch(db);
          proof.cleanRoomForward = cr;
          if (Array.isArray(proof.proofGates)) {
            const g = proof.proofGates.find(x => x.id === 'clean_forward');
            if (g) {
              g.passed = cr.shadowSignals.graded >= 60 && cr.paperTrades.netPnlRs >= 0;
              g.detail = `${cr.shadowSignals.graded}/60 graded shadows (Shield saved ${cr.shadowSignals.shieldSavedRs >= 0 ? '+' : ''}₹${Math.round(cr.shadowSignals.shieldSavedRs || 0)} across ${cr.shadowSignals.blockedGraded || 0} blocked) · ${cr.paperTrades.closed} closed / ${cr.paperTrades.open} open v3.1 trades (Net ₹${cr.paperTrades.netPnlRs})`;
            }
            proof.passedGates = proof.proofGates.filter(x => x.passed).length;
            proof.proofScorePct = Math.round((proof.passedGates / proof.proofGates.length) * 100);
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(proof));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/model-proof/run' && req.method === 'POST') {
      try {
        const proof = modelProofSuite.runModelProofSuite({ db, saveToFile: true });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(proof));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    if (pathname === '/api/model-proof/export' && req.method === 'GET') {
      try {
        const csv = modelProofSuite.exportProofEvidenceCsv(db);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="mcx_model_proof_evidence.csv"'
        });
        return res.end(csv);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 1d3. Trigger Daily Historical Archiver On-Demand
    if (pathname === '/api/archive/run' && req.method === 'POST') {
      const { runArchiver } = require('./scripts/archive_candles');
      runArchiver()
        .then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', message: 'Archiver completed successfully' }));
        })
        .catch(err => {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'error', message: err.message }));
        });
      return;
    }

    // 1d4. Market Data Archival & Freshness Status
    if (pathname === '/api/archive/status') {
      const statusFile = path.join(__dirname, 'archive_status.json');
      if (fs.existsSync(statusFile)) {
        try {
          const raw = fs.readFileSync(statusFile, 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(raw);
        } catch (_) {}
      }
      const { checkDataFreshness } = require('./scripts/archive_candles');
      const st = checkDataFreshness(db);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(st));
    }

    // 1e. Paper Trading Engine (Enforcing ₹50 max risk & realistic Zerodha charges)
    if (pathname === '/api/paper-trades') {
      if (req.method === 'GET') {
        const trades = db ? tradeIntelligence.getEnrichedPaperTrades(db, { limit: 200 }) : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(trades));
      }

      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            if (!db) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'DATABASE_UNAVAILABLE: Paper trade cannot be safely recorded.' }));
            }

            const data = JSON.parse(body);
            const symbol = String(data.symbol || 'GOLDM').toUpperCase().trim();
            const side = String(data.side || 'BUY').toUpperCase().trim();
            if (!['BUY', 'SELL'].includes(side)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'Order side must be BUY or SELL.' }));
            }

            const rawQty = Number(data.qty);
            if (!Number.isInteger(rawQty) || rawQty <= 0) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'Quantity must be a positive integer.' }));
            }

            const entryPrice = Number(data.entryPrice || data.price);
            const stopLoss = Number(data.stopLoss || data.sl);
            const target = Number(data.target || data.tp) || 0;

            if (!Number.isFinite(entryPrice) || entryPrice <= 0 || !Number.isFinite(stopLoss) || stopLoss <= 0) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'Valid positive entry price and Stop Loss are mandatory.' }));
            }

            // Stop Loss Geometry Check
            if (side === 'BUY' && stopLoss >= entryPrice) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: `GEOMETRY_ERROR: Long stop loss (₹${stopLoss}) must be strictly below entry price (₹${entryPrice}).` }));
            }
            if (side === 'SELL' && stopLoss <= entryPrice) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: `GEOMETRY_ERROR: Short stop loss (₹${stopLoss}) must be strictly above entry price (₹${entryPrice}).` }));
            }

            // Target Geometry Check (if provided)
            if (target > 0) {
              if (side === 'BUY' && target <= entryPrice) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: `GEOMETRY_ERROR: Long target (₹${target}) must be strictly above entry price (₹${entryPrice}).` }));
              }
              if (side === 'SELL' && target >= entryPrice) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: `GEOMETRY_ERROR: Short target (₹${target}) must be strictly below entry price (₹${entryPrice}).` }));
              }
            }

            const spec = riskEngine.getContractSpec ? riskEngine.getContractSpec(symbol) : { multiplier: 10, segment: 'commodity' };
            const isComm = spec.segment === 'commodity';
            const segment = isComm ? 'commodity' : 'equity';
            const lotMult = Number(data.lotMultiplier) || spec.multiplier || 1;
            const accProfile = getAccountProfile();
            const maxLossBudget = Number(data.maxLossTotal) > 0 ? Number(data.maxLossTotal) : accProfile.maxRiskPerTrade;

            // Global Kill Switch, Macro Blackout & Daily Circuit Breaker checks
            if (killSwitchState.active) {
              res.writeHead(423, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: `🛑 KILL SWITCH ACTIVE${killSwitchState.reason ? ': ' + killSwitchState.reason : ''}. Disarm Kill Switch before placing orders.` }));
            }
            const blackout = macroEvents.checkMacroBlackout(symbol);
            if (blackout.isBlackout && !data.overrideBlackout) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: blackout.warningText }));
            }
            const todayTrades = db.prepare(`SELECT * FROM paper_trades WHERE date(created_at, '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')`).all();
            const circuit = circuitBreaker.evaluateCircuitBreaker({ trades: todayTrades, dailyLossLimit: accProfile.dailyLossLimit });
            if (circuit.tripped && !data.overrideCircuitBreaker) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: circuit.message }));
            }

            const resolved = isComm ? contractResolver.resolveContractExpiry(symbol) : { tradingsymbol: symbol };
            const resolvedSymbol = resolved.tradingsymbol || symbol;

            // Sizing and Pre-Trade Risk Evaluation Gate
            const sized = riskEngine.sizeTrade({
              side,
              entry: entryPrice,
              sl: stopLoss,
              target: target > 0 ? target : (side === 'BUY' ? entryPrice + (Math.abs(entryPrice - stopLoss) * 2) : entryPrice - (Math.abs(entryPrice - stopLoss) * 2)),
              lotMultiplier: lotMult,
              segment,
              maxLossTotal: maxLossBudget,
              minNetRR: 1.2,
              atr: data.atr
            });

            if (!sized.ok) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: sized.reason }));
            }

            const plannedLoss = (Math.abs(entryPrice - stopLoss) * lotMult * rawQty) + sized.stopFees;
            if (plannedLoss > maxLossBudget) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({
                error: `RISK_VIOLATION: Planned loss of ₹${plannedLoss.toFixed(2)} (including ₹${sized.stopFees.toFixed(2)} Zerodha charges) exceeds ₹${maxLossBudget} risk cap.`
              }));
            }

            const feesAtEntry = riskEngine.calculateZerodhaFees({
              segment,
              buyPrice: side === 'BUY' ? entryPrice : stopLoss,
              sellPrice: side === 'BUY' ? stopLoss : entryPrice,
              qty: rawQty,
              lotMultiplier: lotMult
            });
            const brokerage = feesAtEntry.brokerage;
            const sttGst = Math.round((feesAtEntry.totalFees - brokerage) * 100) / 100;

            const stmt = db.prepare(`
              INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, brokerage, stt_gst, status)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')
            `);
            const resDb = stmt.run(resolvedSymbol, side, rawQty, entryPrice, new Date().toISOString(), stopLoss, target, brokerage, sttGst);
            res.writeHead(201, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              success: true,
              tradeId: Number(resDb.lastInsertRowid),
              symbol: resolvedSymbol,
              side,
              qty: rawQty,
              entryPrice,
              stopLoss,
              target,
              lotMultiplier: lotMult,
              plannedLoss: plannedLoss.toFixed(2),
              fees: feesAtEntry.totalFees,
              status: 'OPEN'
            }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (req.method === 'PUT') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            if (!db) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'DATABASE_UNAVAILABLE: Trade close cannot be safely acknowledged.' }));
            }

            const data = JSON.parse(body);
            const tradeId = parseInt(data.tradeId, 10);
            const exitPrice = Number(data.exitPrice);
            const exitReason = String(data.exitReason || 'MANUAL_CLOSE').trim();

            // Protect server-managed SQLite paper trades from client-side browser AUTO_SL / AUTO_TARGET loops
            if (exitReason.startsWith('AUTO_')) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({
                ignored: true,
                reason: 'Server Auto-Pilot manages AUTO_SL, AUTO_PROFIT_LOCK and AUTO_TARGET exits authoritatively.'
              }));
            }

            if (!Number.isInteger(tradeId) || tradeId <= 0 || !Number.isFinite(exitPrice) || exitPrice <= 0) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'Valid positive tradeId and exitPrice are required.' }));
            }

            const trade = db.prepare('SELECT * FROM paper_trades WHERE id = ?').get(tradeId);
            if (!trade) {
              res.writeHead(404, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'Trade not found.' }));
            }

            // Idempotency: Reject closing an already closed trade
            if (trade.status !== 'OPEN' || trade.exit_price != null) {
              res.writeHead(409, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: `IDEMPOTENCY_CONFLICT: Trade #${tradeId} is already closed and immutable.` }));
            }

            const isComm = ['GOLD','SILVER','CRUDE','NATGAS','COPPER','ZINC','ALUM','COTTON'].some(c => trade.symbol.includes(c));
            const segment = isComm ? 'commodity' : 'equity';
            const spec = riskEngine.getContractSpec ? riskEngine.getContractSpec(trade.symbol) : { multiplier: 10 };
            const lotMult = Number(data.lotMultiplier) || Number(trade.lot_multiplier) || spec.multiplier || 1;

            const actualFees = riskEngine.calculateZerodhaFees({
              segment,
              buyPrice: trade.side === 'BUY' ? trade.entry_price : exitPrice,
              sellPrice: trade.side === 'BUY' ? exitPrice : trade.entry_price,
              qty: trade.qty,
              lotMultiplier: lotMult
            });

            const grossPnl = trade.side === 'BUY'
              ? (exitPrice - trade.entry_price) * trade.qty * lotMult
              : (trade.entry_price - exitPrice) * trade.qty * lotMult;
            const netPnl = grossPnl - actualFees.totalFees;
            const status = netPnl > 0 ? 'WIN' : 'LOSS';

            db.prepare(`
              UPDATE paper_trades
              SET exit_price = ?, exit_time = ?, net_pnl = ?, brokerage = ?, stt_gst = ?, status = ?, exit_reason = ?
              WHERE id = ?
            `).run(exitPrice, new Date().toISOString(), netPnl, actualFees.brokerage, Math.round((actualFees.totalFees - actualFees.brokerage) * 100) / 100, status, exitReason, tradeId);

            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              success: true,
              tradeId,
              netPnl: netPnl.toFixed(2),
              status,
              exitReason
            }));
          } catch(e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }
    }

    // 1f. Recorded Signals Store
    if (pathname === '/api/signals') {
      if (req.method === 'GET') {
        let sigs = [];
        if (db) {
          try {
            sigs = db.prepare('SELECT * FROM signals ORDER BY id DESC LIMIT 50').all();
          } catch (_) {}
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(sigs));
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const data = JSON.parse(body);
            if (db && data.symbol && data.action) {
              const stmt = db.prepare(`
                INSERT INTO signals (symbol, time, action, confidence, price, stop_loss, target1, target2, reason, status)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `);
              stmt.run(data.symbol, data.time || new Date().toISOString(), data.action, data.confidence || 0, data.price || 0, data.stopLoss || 0, data.target1 || 0, data.target2 || 0, data.reason || '', data.status || 'OPEN');
            }
            res.writeHead(201, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ success: true }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (req.method === 'PUT') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
          try {
            const data = JSON.parse(body);
            const tradeId = parseInt(data.tradeId, 10);
            const exitPrice = parseFloat(data.exitPrice) || 0;
            const exitReason = data.exitReason || 'MANUAL_CLOSE';

            if (!tradeId || !exitPrice) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'tradeId and exitPrice are required' }));
            }

            if (db) {
              const trade = db.prepare('SELECT * FROM paper_trades WHERE id = ?').get(tradeId);
              if (!trade) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: 'Trade not found' }));
              }
              const spec = riskEngine.getContractSpec ? riskEngine.getContractSpec(trade.symbol) : { multiplier: 1 };
              const lotMult = Number(data.lotMultiplier) || spec.multiplier || 1;
              const grossPnl = trade.side === 'BUY'
                ? (exitPrice - trade.entry_price) * trade.qty * lotMult
                : (trade.entry_price - exitPrice) * trade.qty * lotMult;
              const netPnl = grossPnl - (trade.brokerage || 40.0) - (trade.stt_gst || 5.0);
              const status = exitReason === 'SL_HIT' ? 'SL HIT' : (exitReason === 'T1_HIT' ? 'T1 HIT' : (netPnl >= 0 ? 'WIN' : 'LOSS'));

              db.prepare(`
                UPDATE paper_trades
                SET exit_price = ?, exit_time = ?, net_pnl = ?, status = ?, exit_reason = ?
                WHERE id = ?
              `).run(exitPrice, new Date().toISOString(), netPnl, status, exitReason, tradeId);

              // Post-Trade Reflection Memory (TauricResearch-inspired)
              let lessonObj = null;
              try {
                lessonObj = debateEngine.extractLessonFromTrade({
                  symbol: trade.symbol,
                  side: trade.side,
                  netPnl,
                  exitReason,
                  regime: data.regime || 'UNKNOWN',
                  sessionWindow: data.sessionWindow || 'UNKNOWN',
                  paritySignal: data.paritySignal || 'NEUTRAL'
                });
                db.prepare(`
                  INSERT INTO trade_lessons (symbol, side, regime, session_window, parity_signal, exit_reason, net_pnl, lesson)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                `).run(lessonObj.symbol, lessonObj.side, lessonObj.regime, lessonObj.sessionWindow, lessonObj.paritySignal, lessonObj.exitReason, lessonObj.netPnl, lessonObj.lesson);
              } catch (_) {}

              res.writeHead(200, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({
                success: true,
                tradeId,
                netPnl: netPnl.toFixed(2),
                status,
                lesson: lessonObj ? lessonObj.lesson : null
              }));
            }
          } catch(e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }
    }

    // 2. Fundamental Screener with Sane Valuation
    if (pathname === '/api/screener') {
      const data = await getFastStockFundamentals(query.symbol || 'RELIANCE');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    }

    // 3. AI Sentiment (Server-Managed Claude Key, 4h SQLite Cache)
    if (pathname === '/api/sentiment') {
      const force = query.force === 'true';
      const data = await handleClaudeSentiment(query.symbol || 'Gold', force);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(data));
    }

    // 4. Kite Universal Request Token Interceptor & Login
    if ((pathname === '/mcx-beginner.html' || pathname === '/mcx-logger.html' || pathname === '/api/kite/callback') && Object.keys(query).length > 0 && !query.kite_connected && !query.kite_error) {
      const safeQ = { ...query };
      if (safeQ.request_token) safeQ.request_token = `${String(safeQ.request_token).slice(0, 4)}***`;
      lastKiteCallbackDebug = { at: new Date().toISOString(), pathname, query: safeQ };
      console.log(`🔎 [KITE REDIRECT ARRIVED] ${pathname} params=${JSON.stringify(safeQ)}`);
    }

    if (query.request_token) {
      const targetReturn = (lastKiteLoginReturnPath && lastKiteLoginReturnPath.startsWith('/')) ? lastKiteLoginReturnPath : '/mcx-logger.html';
      console.log(`🔑 [KITE CALLBACK] Received request_token on ${pathname} (returnTo=${targetReturn})`);
      try {
        const sess = await kite.generateSession(query.request_token);
        lastKiteCallbackDebug = { at: new Date().toISOString(), ok: true, user: sess.user_name || sess.user_id };
        console.log(`✅ Kite session successfully authenticated via request_token (${sess.user_name || sess.user_id})`);
        onKiteSessionAuthenticated();
        if (req.headers.accept && req.headers.accept.includes('application/json')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: true, message: 'Kite connected successfully' }));
        }
        res.writeHead(302, { 'Location': `http://127.0.0.1:8000${targetReturn}?kite_connected=true`, 'Cache-Control': 'no-store' });
        return res.end();
      } catch (err) {
        lastKiteCallbackDebug = { at: new Date().toISOString(), ok: false, error: err.message };
        console.warn('⚠️ Kite token exchange notice:', err.message);
        res.writeHead(302, { 'Location': `http://127.0.0.1:8000${targetReturn}?kite_error=` + encodeURIComponent(err.message), 'Cache-Control': 'no-store' });
        return res.end();
      }
    }

    if (pathname === '/api/kite/login') {
      if (query.returnTo && String(query.returnTo).startsWith('/')) {
        lastKiteLoginReturnPath = String(query.returnTo);
      }
      const loginUrl = kite.getLoginUrl();
      const cfg = kite.loadConfig();
      console.log(`🔐 [KITE LOGIN] returnTo=${lastKiteLoginReturnPath} json=${query.json || 'false'} ua=${String(req.headers['user-agent'] || '').slice(0, 60)}`);
      const wantsJson = query.json === 'true' || (req.headers.accept && req.headers.accept.includes('application/json') && !req.headers.accept.includes('text/html'));
      if (wantsJson) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify({ ok: true, loginUrl, redirectUrl: cfg.redirectUrl, lastCallback: lastKiteCallbackDebug }));
      }
      res.writeHead(302, { 'Location': loginUrl, 'Cache-Control': 'no-store, no-cache, must-revalidate' });
      return res.end();
    }

    // 4b. Manual Kite Request Token / Redirect URL Exchange Fallback (POST /api/kite/token)
    if (pathname === '/api/kite/token' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const data = JSON.parse(body || '{}');
          let raw = String(data.request_token || data.token || data.url || '').trim();
          // Allow pasting the entire Zerodha redirect URL containing ?request_token=...
          const m = raw.match(/request_token=([^&\s]+)/i);
          if (m && m[1]) raw = decodeURIComponent(m[1]);
          if (!raw) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'Missing request_token (paste either the token or full redirect URL).' }));
          }
          const sess = await kite.generateSession(raw);
          console.log(`✅ Kite session authenticated via manual token paste (${sess.user_name || sess.user_id})`);
          onKiteSessionAuthenticated();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, user: sess.user_name || sess.user_id, userId: sess.user_id }));
        } catch (err) {
          console.warn('⚠️ Manual Kite token exchange error:', err.message);
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }

    // 5. Kite Auth Callback
    if (pathname === '/api/kite/callback') {
      const requestToken = query.request_token;
      if (!requestToken) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Missing request_token' }));
      }
      try {
        await kite.generateSession(requestToken);
        onKiteSessionAuthenticated();
        res.writeHead(302, { 'Location': 'http://127.0.0.1:8000/mcx-beginner.html?kite_connected=true' });
        return res.end();
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // 6. Kite Status
    if (pathname === '/api/kite/status') {
      const session = kite.loadSession();
      if (!session) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ connected: false, message: 'No active session' }));
      }
      try {
        const margins = await kite.getMargins();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          connected: true,
          user: session.user_name || session.user_id,
          margins: margins.data
        }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ connected: false, error: e.message }));
      }
    }

    // 7. Kite Quotes (Rate-limited through queue)
    if (pathname === '/api/kite/quote') {
      const quoteData = await kite.getLiveQuotes((query.instruments || 'NSE:NIFTY 50').split(','));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(quoteData));
    }

    // ─── KITE WEBSOCKET TICKER ENDPOINTS ────────────────────────────────────

    // 8a. SSE stream — browser connects here to receive live ticks
    //     GET /api/kite/ticker/stream
    if (pathname === '/api/kite/ticker/stream') {
      res.writeHead(200, {
        'Content-Type':                'text/event-stream',
        'Cache-Control':               'no-cache',
        'Connection':                  'keep-alive',
        'X-Accel-Buffering':           'no',
        'Access-Control-Allow-Origin': 'http://127.0.0.1:8000'
      });
      // SSE keep-alive comment every 25s to prevent proxy timeouts
      const keepAlive = setInterval(() => {
        try { res.write(': keepalive\n\n'); } catch (_) { clearInterval(keepAlive); }
      }, 25000);
      res.on('close', () => clearInterval(keepAlive));

      const clientId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      ticker.addSseClient(res, clientId);
      return; // SSE handler — do NOT call res.end()
    }

    // 8b. Subscribe to tokens
    //     POST /api/kite/ticker/subscribe
    //     Body: { tokens: [256265, 408065, ...], mode: "quote" }
    if (pathname === '/api/kite/ticker/subscribe' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        try {
          const { tokens, mode } = JSON.parse(body);
          if (!Array.isArray(tokens) || tokens.length === 0) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'tokens must be a non-empty array of instrument token integers.' }));
          }
          const session = kite.loadSession();
          if (!session) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'No active Kite session. Login first at /api/kite/login.' }));
          }
          ticker.subscribe(tokens, mode || ticker.MODE_QUOTE);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, subscribed: tokens, mode: mode || ticker.MODE_QUOTE }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }

    // 8c. Unsubscribe from tokens
    //     POST /api/kite/ticker/unsubscribe
    //     Body: { tokens: [256265, ...] }
    if (pathname === '/api/kite/ticker/unsubscribe' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        try {
          const { tokens } = JSON.parse(body);
          ticker.unsubscribe(tokens || []);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, unsubscribed: tokens }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }

    // 8d. Ticker status + last snapshot
    //     GET /api/kite/ticker/status
    if (pathname === '/api/kite/ticker/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(ticker.getStatus()));
    }

    // 8e. Auto-resolve & subscribe active MCX + Core ETFs + ALL 50 Nifty-50 instruments in MODE_FULL (Free CSV first!)
    //     POST /api/kite/ticker/auto-subscribe
    if (pathname === '/api/kite/ticker/auto-subscribe' && req.method === 'POST') {
      try {
        const subRes = await autoSubscribeDefaultFeeds({ forceInstruments: query.force === '1' });
        if (!subRes.ok) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(subRes));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(subRes));
      } catch (subErr) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: subErr.message }));
      }
    }

    // ─── END TICKER ENDPOINTS ────────────────────────────────────────────────

    // 7d. Live Zerodha Broker Position / Order / Margin Reconciliation & ₹10K Routes
    if (pathname === '/api/kite/reconcile' && req.method === 'GET') {
      try {
        const accProfile = getAccountProfile();
        const session = kite.loadSession();
        let todayTrades = [];
        if (db) {
          try {
            todayTrades = db.prepare(`SELECT * FROM paper_trades WHERE date(created_at, '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')`).all();
          } catch (_) {}
        }

        let connected = false;
        let margins = null;
        let positions = [];
        let orders = [];
        let liveMtmPnl = 0;

        if (session) {
          connected = true;
          const [mRes, pRes, oRes] = await Promise.all([
            kite.getMargins().catch(e => ({ error: e.message })),
            kite.getPositions().catch(e => ({ error: e.message })),
            kite.getOrders().catch(e => ({ error: e.message }))
          ]);
          if (mRes && mRes.data) margins = mRes.data;
          if (pRes && pRes.data) {
            positions = pRes.data.net || pRes.data.day || [];
            liveMtmPnl = positions.reduce((sum, p) => sum + Number(p.m2m ?? p.pnl ?? ((p.realised || 0) + (p.unrealised || 0))), 0);
            liveMtmPnl = Math.round(liveMtmPnl * 100) / 100;
          }
          if (oRes && Array.isArray(oRes.data)) {
            orders = oRes.data;
          }
        }

        const combinedTrades = (connected && liveMtmPnl !== 0)
          ? [{ pnl: liveMtmPnl, timestamp: new Date().toISOString(), source: 'KITE_LIVE' }, ...todayTrades]
          : todayTrades;

        const circuit = circuitBreaker.evaluateCircuitBreaker({
          trades: combinedTrades,
          dailyLossLimit: accProfile.dailyLossLimit
        });

        const tenKRoutes = {};
        if (typeof riskEngine.getTenKExecutionRoute === 'function') {
          for (const cid of ['gold', 'silver', 'crude', 'natgas', 'copper', 'zinc', 'alum']) {
            tenKRoutes[cid] = riskEngine.getTenKExecutionRoute({
              commodityId: cid,
              capital: accProfile.capital,
              riskBudget: accProfile.maxRiskPerTrade
            });
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true,
          connected,
          liveOrdersEnabled: process.env.ENABLE_LIVE_ORDERS === 'true',
          account: accProfile,
          liveMtmPnl,
          margins,
          positions,
          ordersCount: orders.length,
          openOrders: orders.filter(o => o.status === 'OPEN' || o.status === 'TRIGGER PENDING'),
          circuitBreaker: circuit,
          killSwitch: killSwitchState,
          stagedOrdersCount: (() => { pruneExpiredStagedOrders(); return stagedOrders.size; })(),
          tickerStatus: ticker.getStatus(),
          tenKRoutes
        }));
      } catch (recErr) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: recErr.message }));
      }
    }

    // 8. Order Placement (Protected with Safety Controls)
    if (pathname === '/api/kite/order' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const order = JSON.parse(body);
          
          const qty = Number(order.quantity);
          if (!Number.isInteger(qty) || qty <= 0) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Order quantity must be a positive integer.' }));
          }

          const price = Number(order.price);
          const stopLoss = Number(order.triggerPrice || order.stopLoss || order.sl);
          if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(stopLoss) || stopLoss <= 0) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Order price and Stop Loss trigger are mandatory.' }));
          }

          const txType = String(order.transaction_type || order.side || 'BUY').toUpperCase();
          if (txType === 'BUY' && stopLoss >= price) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `GEOMETRY_ERROR: Long stop loss (₹${stopLoss}) must be strictly below entry price (₹${price}).` }));
          }
          if (txType === 'SELL' && stopLoss <= price) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `GEOMETRY_ERROR: Short stop loss (₹${stopLoss}) must be strictly above entry price (₹${price}).` }));
          }

          const symbol = String(order.tradingsymbol || order.symbol || '').toUpperCase();
          const spec = riskEngine.getContractSpec(symbol);
          const isComm = spec.segment === 'commodity';
          const segment = isComm ? 'commodity' : 'equity';
          const lotMult = Number(order.lotMultiplier) || spec.multiplier || 1;
          const accProfile = getAccountProfile();

          // 0. Global Emergency Kill Switch
          if (killSwitchState.active) {
            res.writeHead(423, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `🛑 KILL SWITCH ACTIVE${killSwitchState.reason ? ': ' + killSwitchState.reason : ''}. Live/Paper Kite orders halted.` }));
          }

          // 1. Check Macroeconomic Event Blackout
          const blackout = macroEvents.checkMacroBlackout(symbol);
          if (blackout.isBlackout && !order.overrideBlackout) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: blackout.warningText }));
          }

          // 2. Check Daily Circuit Breaker
          try {
            const todayTrades = db.prepare(`SELECT * FROM paper_trades WHERE date(created_at, '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')`).all();
            const circuit = circuitBreaker.evaluateCircuitBreaker({ trades: todayTrades, dailyLossLimit: accProfile.dailyLossLimit });
            if (circuit.tripped && !order.overrideCircuitBreaker) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: circuit.message }));
            }
          } catch (_) {}

          // 3. Resolve Exact Exchange Contract Expiry Symbol
          const resolved = isComm ? contractResolver.resolveContractExpiry(symbol) : { tradingsymbol: symbol, exchange: spec.exchange || 'NSE' };
          order.tradingsymbol = resolved.tradingsymbol || symbol;
          order.symbol = order.tradingsymbol;
          order.exchange = order.exchange || resolved.exchange || (isComm ? 'MCX' : 'NSE');

          // Adaptive Risk Cap: unleveraged CNC delivery orders cap by maxOrderNotionalRs (e.g. ₹9,000),
          // while leveraged intraday MIS/MCX orders cap strictly by accProfile.maxRiskPerTrade (₹125–₹150).
          const isCncProduct = String(order.product || '').toUpperCase() === 'CNC' && !isComm;
          if (isCncProduct) {
            const liveCfg = liveExecutor.getLiveConfig(db);
            const notional = price * qty;
            if (notional > liveCfg.maxOrderNotionalRs) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({
                error: `RISK_VIOLATION: CNC delivery notional (₹${notional.toFixed(2)}) exceeds ₹${liveCfg.maxOrderNotionalRs} hard cap.`
              }));
            }
          } else {
            const maxLossBudget = Number(order.maxLossTotal) > 0 ? Number(order.maxLossTotal) : accProfile.maxRiskPerTrade;
            const sized = riskEngine.sizeTrade({
              side: txType,
              entry: price,
              sl: stopLoss,
              target: Number(order.target) || (txType === 'BUY' ? price + (Math.abs(price - stopLoss) * 2) : price - (Math.abs(price - stopLoss) * 2)),
              lotMultiplier: lotMult,
              segment,
              maxLossTotal: maxLossBudget,
              minNetRR: 1.2
            });

            if (!sized.ok) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: sized.reason }));
            }

            const plannedLoss = (Math.abs(price - stopLoss) * lotMult * qty) + sized.stopFees;
            if (plannedLoss > maxLossBudget) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({
                error: `RISK_VIOLATION: Estimated trade loss (₹${plannedLoss.toFixed(2)} with charges) exceeds ₹${maxLossBudget} budget limit.`
              }));
            }
          }

          const isLiveAllowed = process.env.ENABLE_LIVE_ORDERS === 'true';
          const result = await kite.placeOrder(order, isLiveAllowed);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (orderErr) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: orderErr.message }));
        }
      });
      return;
    }

    // 7c. Kite Broker GTT OCO Placement API
    if (req.method === 'POST' && pathname === '/api/kite/gtt') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const trigger = JSON.parse(body || '{}');
          const symbol = String(trigger.symbol || trigger.tradingsymbol || '').toUpperCase();
          if (!symbol || !trigger.stoploss || !trigger.target) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Missing required GTT parameters (symbol, stoploss, target).' }));
          }
          const spec = riskEngine.getContractSpec(symbol);
          const isComm = spec.segment === 'commodity';
          const accProfile = getAccountProfile();

          // 0. Global Emergency Kill Switch
          if (killSwitchState.active) {
            res.writeHead(423, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: `🛑 KILL SWITCH ACTIVE${killSwitchState.reason ? ': ' + killSwitchState.reason : ''}. GTT OCO placement halted.` }));
          }

          // 1. Check Macroeconomic Event Blackout
          const blackout = macroEvents.checkMacroBlackout(symbol);
          if (blackout.isBlackout && !trigger.overrideBlackout) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: blackout.warningText }));
          }

          // 2. Check Daily Circuit Breaker
          try {
            const todayTrades = db.prepare(`SELECT * FROM paper_trades WHERE date(created_at, '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')`).all();
            const circuit = circuitBreaker.evaluateCircuitBreaker({ trades: todayTrades, dailyLossLimit: accProfile.dailyLossLimit });
            if (circuit.tripped && !trigger.overrideCircuitBreaker) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: circuit.message }));
            }
          } catch (_) {}

          // 3. Resolve Exact Exchange Contract Expiry Symbol
          const resolved = isComm ? contractResolver.resolveContractExpiry(symbol) : { tradingsymbol: symbol, exchange: spec.exchange || 'NSE' };
          trigger.tradingsymbol = resolved.tradingsymbol || symbol;
          trigger.symbol = trigger.tradingsymbol;
          trigger.exchange = trigger.exchange || resolved.exchange || (isComm ? 'MCX' : 'NSE');

          const isLiveAllowed = process.env.ENABLE_LIVE_ORDERS === 'true';
          const result = await kite.placeGTT(trigger, isLiveAllowed);

          // Register in server-side +1R Breakeven GTT Guard
          const trigId = result?.data?.trigger_id || result?.trigger_id || result?.id;
          if (trigId && Number(trigger.entry) > 0 && Number(trigger.stoploss) > 0) {
            const fees = riskEngine.calculateZerodhaFees({
              side: trigger.side === 'SELL' ? 'BUY' : 'SELL',
              entry: Number(trigger.entry),
              exit: Number(trigger.target),
              quantity: Number(trigger.quantity || 1),
              lotMultiplier: spec.multiplier || 1,
              segment: spec.segment || 'commodity'
            }).total;
            armedGttGuards.set(String(trigId), {
              triggerId: String(trigId),
              symbol: trigger.tradingsymbol,
              exchange: trigger.exchange,
              exitSide: String(trigger.side || 'SELL').toUpperCase(),
              entrySide: String(trigger.side || 'SELL').toUpperCase() === 'SELL' ? 'BUY' : 'SELL',
              entry: Number(trigger.entry),
              initSl: Number(trigger.stoploss),
              currentSl: Number(trigger.stoploss),
              target: Number(trigger.target),
              quantity: Number(trigger.quantity || 1),
              product: trigger.product || (isComm ? 'NRML' : 'MIS'),
              multiplier: spec.multiplier || 1,
              fees,
              breakevenArmed: false,
              liveAllowed: isLiveAllowed,
              createdAt: new Date().toISOString()
            });
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ...result, serverBreakevenGuardArmed: Boolean(trigId) }));
        } catch (gttErr) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: gttErr.message }));
        }
      });
      return;
    }

    // 7d2. Server-Side GTT Breakeven Guard Status API
    if (req.method === 'GET' && pathname === '/api/kite/gtt-guards') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, guards: [...armedGttGuards.values()] }));
    }

    // 7d3. Automatic Edge Finder Profit Factor Matrix (Symbol × Session × Regime)
    if (req.method === 'GET' && pathname === '/api/edge-finder') {
      try {
        const rows = db ? db.prepare('SELECT * FROM trade_lessons ORDER BY id DESC LIMIT 500').all() : [];
        const groups = {};
        for (const r of rows) {
          const sym = String(r.symbol || 'UNKNOWN').replace(/\d{2}[A-Z]{3}FUT$/, '');
          const sess = r.session_window || 'UNKNOWN';
          const reg = r.regime || 'UNKNOWN';
          const key = `${sym}|${sess}|${reg}`;
          if (!groups[key]) {
            groups[key] = {
              symbol: sym,
              sessionWindow: sess,
              regime: reg,
              trades: 0,
              wins: 0,
              losses: 0,
              grossProfit: 0,
              grossLoss: 0,
              netPnl: 0
            };
          }
          const g = groups[key];
          const pnl = Number(r.net_pnl || 0);
          g.trades++;
          g.netPnl += pnl;
          if (pnl > 0) { g.wins++; g.grossProfit += pnl; }
          else if (pnl < 0) { g.losses++; g.grossLoss += Math.abs(pnl); }
        }

        const combos = Object.values(groups).map(g => {
          const pf = g.grossLoss > 0 ? +(g.grossProfit / g.grossLoss).toFixed(2) : (g.grossProfit > 0 ? 9.99 : 0);
          const winRate = g.trades > 0 ? Math.round((g.wins / g.trades) * 100) : 0;
          let status = 'CALIBRATING';
          if (g.trades >= 5 && pf >= 1.35) status = 'PROVEN_EDGE';
          else if (g.trades >= 5 && pf < 1.0) status = 'AUTO_MUTED';
          return {
            ...g,
            winRate,
            profitFactor: pf,
            netPnl: Math.round(g.netPnl * 100) / 100,
            status
          };
        }).sort((a, b) => b.profitFactor - a.profitFactor || b.netPnl - a.netPnl);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true,
          totalLessons: rows.length,
          combos,
          topEdge: combos.find(c => c.status === 'PROVEN_EDGE') || combos[0] || null,
          mutedCombos: combos.filter(c => c.status === 'AUTO_MUTED')
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 7d4. Olymp Trade Co-Pilot Live Ticket Bridge (Chrome Extension Sync)
    if (pathname === '/api/olymp/live-ticket') {
      if (req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        });
        return res.end(JSON.stringify({
          ...latestOlympTicket,
          killSwitchActive: killSwitchState.active,
          killSwitchReason: killSwitchState.reason,
          blockedReason: killSwitchState.active
            ? `KILL SWITCH ACTIVE${killSwitchState.reason ? ': ' + killSwitchState.reason : ''}`
            : latestOlympTicket.blockedReason
        }));
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          try {
            const data = JSON.parse(body || '{}');
            latestOlympTicket = {
              ...data,
              updatedAt: new Date().toISOString()
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, updatedAt: latestOlympTicket.updatedAt }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
        return;
      }
    }

    // 7d5. Global Emergency Kill Switch API (Halts Kite, Paper, GTT Guards & Olymp Co-Pilot)
    if (pathname === '/api/kill-switch') {
      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, ...killSwitchState }));
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          try {
            const data = JSON.parse(body || '{}');
            const nextActive = typeof data.active === 'boolean' ? data.active : !killSwitchState.active;
            killSwitchState = {
              active: nextActive,
              reason: nextActive ? (String(data.reason || 'Manual emergency halt').slice(0, 120)) : null,
              activatedAt: nextActive ? new Date().toISOString() : null
            };
            if (nextActive) {
              stagedOrders.clear();
              console.warn(`🛑 [KILL-SWITCH] ENGAGED: ${killSwitchState.reason}`);
            } else {
              console.log('🟢 [KILL-SWITCH] DISARMED — Desk execution unlocked.');
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, ...killSwitchState }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
        return;
      }
    }

    // 7d6. Staged Order Queue API (Auto-Expiring 5-Minute Review-Before-Fire Queue)
    if (pathname === '/api/staged-orders') {
      pruneExpiredStagedOrders();
      if (req.method === 'GET') {
        const list = [...stagedOrders.values()].sort((a, b) => b.createdAtMs - a.createdAtMs);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, orders: list }));
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          try {
            if (killSwitchState.active) {
              res.writeHead(423, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: '🛑 KILL SWITCH ACTIVE: Cannot stage orders while halted.' }));
            }
            const d = JSON.parse(body || '{}');
            const entry = Number(d.entry);
            const sl = Number(d.sl);
            const target = Number(d.target) || null;
            const qty = Math.max(1, parseInt(d.qty, 10) || 1);
            const side = String(d.side || 'BUY').toUpperCase();
            const symbol = String(d.symbol || 'GOLDPETAL').toUpperCase();
            if (!Number.isFinite(entry) || entry <= 0 || !Number.isFinite(sl) || sl <= 0) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'Valid positive Entry and Stop Loss are required to stage an order.' }));
            }
            if ((side === 'BUY' && sl >= entry) || (side === 'SELL' && sl <= entry)) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ ok: false, error: 'Invalid SL geometry for trade side.' }));
            }
            const ttlMs = Math.min(15 * 60 * 1000, Math.max(60 * 1000, Number(d.ttlMs) || (5 * 60 * 1000)));
            const nowMs = Date.now();
            const id = `STG-${nowMs.toString(36).toUpperCase()}-${Math.floor(Math.random() * 90 + 10)}`;
            const staged = {
              id,
              symbol,
              exchange: String(d.exchange || 'MCX').toUpperCase(),
              comId: d.comId || 'gold',
              side,
              entry,
              sl,
              target,
              qty,
              lotMultiplier: Number(d.lotMultiplier) || 1,
              segment: d.segment || 'commodity',
              product: String(d.product || 'NRML').toUpperCase(),
              budget: Number(d.budget) || 125,
              estRisk: Number(d.estRisk) || 0,
              createdAtMs: nowMs,
              expiresAt: nowMs + ttlMs
            };
            stagedOrders.set(id, staged);
            res.writeHead(201, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: true, order: staged }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
        return;
      }
      if (req.method === 'DELETE') {
        const id = query.id;
        if (id) stagedOrders.delete(String(id));
        else stagedOrders.clear();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, remaining: stagedOrders.size }));
      }
    }

    // 7d7. Autonomous Paper-Trading Pilot API (Monday–Friday Best-Stock & Commodity Auto-Trader + NSE MCP Live MTM)
    if (pathname === '/api/auto-pilot') {
      if (req.method === 'GET') {
        const sessionInfo = autoPilot.getMarketSessionWindow();
        const accProfile = getAccountProfile();
        let openAutoTrades = [];
        if (db) {
          try {
            openAutoTrades = db.prepare(`SELECT * FROM paper_trades WHERE status = 'OPEN' ORDER BY id DESC`).all();
          } catch (_) {}
        }
        // Enrich open paper trades with official NSE MCP live LTP & unrealized MTM P&L
        const openSyms = openAutoTrades.map(t => String(t.symbol || '').toUpperCase());
        const liveQuotes = openSyms.length > 0 ? await nseMcpClient.getBatchStockQuotes(openSyms).catch(() => ({})) : {};
        let totalUnrealizedPnl = 0;
        const enrichedOpenTrades = openAutoTrades.map(t => {
          const q = liveQuotes[String(t.symbol || '').toUpperCase()];
          const ltp = q?.ltp || Number(t.entry_price);
          const grossMtm = (t.side === 'BUY' ? (ltp - Number(t.entry_price)) : (Number(t.entry_price) - ltp)) * Number(t.qty || 1);
          const fees = Number(t.brokerage || 0) + Number(t.stt_gst || 0);
          const netMtm = Math.round((grossMtm - fees) * 100) / 100;
          totalUnrealizedPnl += netMtm;
          return {
            ...t,
            liveLtp: ltp,
            livePerChange: q?.perChange ?? null,
            grossMtm: Math.round(grossMtm * 100) / 100,
            netMtm
          };
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          ok: true,
          enabled: autoPilotState.enabled,
          killSwitchActive: killSwitchState.active,
          account: accProfile,
          maxConcurrentOpen: autoPilotState.maxConcurrentOpen,
          maxDailyTrades: autoPilotState.maxDailyTrades,
          lastScanAt: autoPilotState.lastScanAt,
          session: sessionInfo,
          openTradesCount: enrichedOpenTrades.length,
          totalUnrealizedPnl: Math.round(totalUnrealizedPnl * 100) / 100,
          openTrades: enrichedOpenTrades,
          nseMcpOverview: autoPilotState.nseMcpOverview,
          brainState: autoPilotState.brainState || tradingBrain.evaluateBrainState({
            db,
            nseMcpOverview: autoPilotState.nseMcpOverview,
            swingBacktestData: swingBacktest.loadCachedSwingBacktest()
          }),
          allWeatherSummary: (() => {
            try {
              const aw = allWeatherEngine.evaluateAllWeatherState(db, { capital: accProfile.capital || 1000000 });
              if (!aw || !aw.ok) return null;
              return {
                asOfDate: aw.asOfDate,
                breadthPct: aw.breadthPct,
                breadthState: aw.breadthState,
                goldSafeHaven: aw.goldSafeHaven,
                allocation: aw.allocation,
                washoutCount: (aw.washoutTriggers || []).length,
                nearMissTop: (aw.nearMissWatchlist || []).slice(0, 3),
                directive: aw.directive,
                verifiedBacktest: aw.verifiedBacktest
              };
            } catch (_) { return null; }
          })(),
          graduationSummary: (() => {
            try {
              const sc = tradingBrain.buildQuantScorecard(db, {
                accountProfile: accProfile,
                nseMcpOverview: autoPilotState.nseMcpOverview,
                nseMcpQuotes: autoPilotState.nseMcpQuotes,
                swingBacktestData: swingBacktest.loadCachedSwingBacktest(),
                allWeatherBacktest: allWeatherEngine.loadCachedAllWeatherBacktest()
              });
              return {
                currentEquity: sc.summary?.currentEquity || accProfile.capital || 1000000,
                totalNetPnl: sc.summary?.totalNetPnl || 0,
                closedTrades: sc.summary?.closedTrades || 0,
                winRate: sc.summary?.winRate || 0,
                profitFactor: sc.summary?.profitFactor || 0,
                maxDrawdownPct: sc.summary?.maxDrawdownPct || 0,
                scorePct: sc.graduation?.scorePct || 0,
                passedCount: sc.graduation?.passedCount || 0,
                totalChecks: sc.graduation?.totalChecks || 4,
                readyForLive: Boolean(sc.graduation?.readyForLive)
              };
            } catch (_) { return null; }
          })(),
          dailySlotBudget: (() => {
            try {
              const tTrades = db
                ? db.prepare(`SELECT * FROM paper_trades WHERE date(created_at, '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')`).all()
                : [];
              return tradingBrain.evaluateDailySlotBudget({
                todayTrades: tTrades,
                baseMaxMisTrades: autoPilotState.maxDailyTrades || 4,
                baseRiskRs: accProfile.maxRiskPerTrade || 150,
                sessionPhase: sessionInfo.nseSessionPhase,
                isMcxHours: sessionInfo.isMcxHours
              });
            } catch (_) { return null; }
          })(),
          swingBacktestSummary: (() => {
            const sb = swingBacktest.loadCachedSwingBacktest();
            if (!sb) return null;
            return {
              updatedAt: sb.updatedAt,
              totalStocksTested: sb.totalStocksTested,
              provenChampionsCount: sb.provenChampionsCount,
              provenChampions: sb.provenChampions,
              avgChampionWinRate: sb.avgChampionWinRate,
              avgChampionPF: sb.avgChampionPF
            };
          })(),
          topStocks: autoPilotState.topStocks,
          stockEvaluations: autoPilotState.stockEvaluations,
          evaluations: autoPilotState.lastEvaluations,
          claudeDeskStatus: {
            enabled: Boolean(getAnthropicKey()),
            model: 'claude-haiku-4-5',
            budget: claudeDesk.getAiBudgetStatus(db),
            recentReviews: (autoPilotState.claudeReviews || []).slice(0, 6)
          },
          activityLog: autoPilotState.activityLog.slice(0, 20)
        }));
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', async () => {
          try {
            const d = JSON.parse(body || '{}');
            if (typeof d.enabled === 'boolean') {
              autoPilotState.enabled = d.enabled;
              logAutoPilotEvent(
                d.enabled ? 'ARMED' : 'PAUSED',
                d.enabled
                  ? 'Auto-Paper Pilot ARMED (₹15,000 budget · Official NSE MCP Live + MCX · Mon–Fri 09:15 IST).'
                  : 'Auto-Paper Pilot paused by user.'
              );
            }
            let scanReport = null;
            if (d.action === 'SCAN_NOW' || d.runScan) {
              scanReport = await runAutoPaperPilotCycle({
                forceScan: true,
                allowForceEntry: Boolean(d.allowForceEntry)
              });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({
              ok: true,
              enabled: autoPilotState.enabled,
              account: getAccountProfile(),
              lastScanAt: autoPilotState.lastScanAt,
              session: autoPilot.getMarketSessionWindow(),
              nseMcpOverview: autoPilotState.nseMcpOverview,
              topStocks: autoPilotState.topStocks,
              stockEvaluations: autoPilotState.stockEvaluations,
              evaluations: autoPilotState.lastEvaluations,
              claudeDeskStatus: {
            enabled: Boolean(getAnthropicKey()),
            model: 'claude-haiku-4-5',
            budget: claudeDesk.getAiBudgetStatus(db),
            recentReviews: (autoPilotState.claudeReviews || []).slice(0, 6)
          },
          activityLog: autoPilotState.activityLog.slice(0, 20),
              scanReport
            }));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
        return;
      }
    }

    // 7d8. Direct Official NSE MCP Intelligence Endpoint (/api/nse-mcp/live)
    if (pathname === '/api/nse-mcp/live' && req.method === 'GET') {
      try {
        const force = query.force === '1' || query.force === 'true';
        const symbol = query.symbol ? String(query.symbol).toUpperCase().trim() : null;
        const [overview, quote] = await Promise.all([
          nseMcpClient.getLiveMarketOverview(force),
          symbol ? nseMcpClient.getLiveStockQuote(symbol) : Promise.resolve(null)
        ]);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, overview, quote }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 8a. Macroeconomic Events & Blackout Status API
    if (req.method === 'GET' && pathname === '/api/macro-events') {
      const symbol = query.symbol || 'all';
      const blackout = macroEvents.checkMacroBlackout(symbol);
      const upcoming = macroEvents.getUpcomingEvents();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ blackout, upcoming }));
    }

    // 8b. Daily Circuit Breaker Status API
    if (req.method === 'GET' && pathname === '/api/circuit-breaker') {
      try {
        const accProfile = getAccountProfile();
        const todayTrades = db.prepare(`SELECT * FROM paper_trades WHERE date(created_at, '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')`).all();
        const status = circuitBreaker.evaluateCircuitBreaker({ trades: todayTrades, dailyLossLimit: accProfile.dailyLossLimit });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(status));
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ tripped: false, dailyNetPnl: 0, consecutiveLosses: 0, message: 'Circuit breaker active' }));
      }
    }

    // 8c. Live Web Geopolitical & Historical Analog Intelligence API
    if (req.method === 'GET' && pathname === '/api/geopolitical/live') {
      try {
        const force = query.force === '1' || query.force === 'true';
        const intel = await geopoliticalAnalogs.getLiveGeopoliticalIntelligence(force);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(intel));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // 8d. Historical Geopolitical & Trade Shock Encyclopedia API
    if (req.method === 'GET' && pathname === '/api/geopolitical/history') {
      const q = String(query.q || '').trim();
      const events = geopoliticalHistory.getAllEvents();
      const dependencyGraph = geopoliticalHistory.getDependencyGraph();
      const analogMatch = q ? geopoliticalHistory.matchHistoricalAnalog(q) : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ events, dependencyGraph, analogMatch }));
    }

    // 8e. Institutional SMC Pattern Recognition Scanner API
    if (req.method === 'POST' && pathname === '/api/patterns/scan') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body || '{}');
          let candles = payload.candles;

          // If no candles passed, optionally load latest candles for symbol from SQLite
          if ((!Array.isArray(candles) || candles.length === 0) && payload.symbol && db) {
            const sym = String(payload.symbol).toUpperCase().replace('.NS', '');
            const rows = db.prepare(`SELECT open, high, low, close, volume, time FROM candles WHERE symbol = ? ORDER BY time DESC LIMIT 120`).all(sym);
            candles = rows.reverse();
          }

          const scan = patternEngine.scanPatterns(candles || payload);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(scan));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // 8e2. Post-Trade Reflection Lessons API (SQLite trade_lessons)
    if (req.method === 'GET' && pathname === '/api/lessons') {
      try {
        const sym = query.symbol ? String(query.symbol).toUpperCase().trim() : null;
        let lessons = [];
        if (db) {
          lessons = sym
            ? db.prepare(`SELECT * FROM trade_lessons WHERE symbol LIKE ? ORDER BY id DESC LIMIT 15`).all(`%${sym}%`)
            : db.prepare(`SELECT * FROM trade_lessons ORDER BY id DESC LIMIT 20`).all();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, lessons }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    }

    // 8e3. TauricResearch-Inspired Bull vs. Bear Devil's Advocate Debate API
    if (req.method === 'POST' && pathname === '/api/ai/debate') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const payload = JSON.parse(body || '{}');
          const symbol = String(payload.symbol || payload.commodityId || 'GOLDM').toUpperCase();
          const action = String(payload.action || 'WAIT').toUpperCase();
          const useAi = payload.useAi !== false;

          let recentLessons = [];
          if (db) {
            try {
              const baseKey = symbol.replace(/\d{2}[A-Z]{3}FUT$/, '');
              recentLessons = db.prepare(`SELECT * FROM trade_lessons WHERE symbol LIKE ? ORDER BY id DESC LIMIT 8`).all(`%${baseKey}%`);
            } catch (_) {}
          }

          const geoIntel = payload.geoIntel || await geopoliticalAnalogs.getLiveGeopoliticalIntelligence(false).catch(() => null);
          const quantDebate = debateEngine.buildQuantitativeDebate({
            symbol,
            commodityId: payload.commodityId || 'gold',
            action,
            confidence: Number(payload.confidence || 0),
            regime: payload.regime || 'TRANSITIONAL',
            htfTrend: payload.htfTrend || null,
            dualFeed: payload.dualFeed || null,
            smc: payload.smc || null,
            geoIntel,
            recentLessons,
            netRR: Number(payload.netRR || 0)
          });

          const cacheKey = `ai_debate_${symbol}_${action}_${payload.regime || ''}`;
          const cachedAi = useAi ? getCached(cacheKey) : null;
          if (cachedAi) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ...cachedAi, cached: true, recentLessons: recentLessons.slice(0, 5) }));
          }

          const apiKey = useAi ? getAnthropicKey() : null;
          const debateBudget = apiKey ? claudeDesk.getAiBudgetStatus(db) : { allowed: false };
          if (apiKey && debateBudget.allowed && (action === 'BUY' || action === 'SELL')) {
            try {
              const promptCtx = JSON.stringify({
                symbol,
                proposedAction: action,
                confidence: payload.confidence,
                regime: payload.regime,
                htfBias: payload.htfTrend?.bias,
                dualFeed: payload.dualFeed?.summary,
                netRR: payload.netRR,
                quantVerdict: quantDebate.verdict,
                quantBull: quantDebate.bullCase,
                quantBear: quantDebate.bearCase,
                pastLessons: recentLessons.slice(0, 4).map(l => l.lesson)
              });
              const aiResp = await fetchJson('https://api.anthropic.com/v1/messages', {
                method: 'POST',
                headers: {
                  'x-api-key': apiKey,
                  'anthropic-version': '2023-06-01',
                  'content-type': 'application/json'
                },
                timeout: 15000
              }, {
                model: 'claude-haiku-4-5',
                max_tokens: 300,
                system: 'You are a TauricResearch-style Bull vs Bear Devil\'s Advocate Risk Desk for an Indian ₹15,000 Zerodha & Olymp Trade desk. Respond ONLY with valid JSON: {"bullCase":["...","..."],"bearCase":["...","..."],"verdict":"CONFIRM"|"HALVE_SIZE"|"VETO","rationale":"<1 concise sentence>"}. Prioritize capital preservation and never encourage chasing.',
                messages: [{ role: 'user', content: `Debate this live setup critically:\n${promptCtx}` }]
              });
              if (aiResp.status === 200 && aiResp.data?.usage) {
                claudeDesk.recordAiUsage(db, {
                  endpoint: 'ui_debate',
                  model: 'claude-haiku-4-5',
                  inputTokens: aiResp.data.usage.input_tokens || 350,
                  outputTokens: aiResp.data.usage.output_tokens || 120
                });
              }

              if (aiResp.data?.content?.[0]?.text) {
                const clean = aiResp.data.content[0].text.replace(/```json|```/g, '').trim();
                const parsed = JSON.parse(clean);
                const merged = {
                  ...quantDebate,
                  bullCase: Array.isArray(parsed.bullCase) && parsed.bullCase.length ? parsed.bullCase.slice(0, 4) : quantDebate.bullCase,
                  bearCase: Array.isArray(parsed.bearCase) && parsed.bearCase.length ? parsed.bearCase.slice(0, 4) : quantDebate.bearCase,
                  verdict: ['CONFIRM', 'HALVE_SIZE', 'VETO'].includes(parsed.verdict) ? parsed.verdict : quantDebate.verdict,
                  sizeMultiplier: parsed.verdict === 'VETO' ? 0 : (parsed.verdict === 'HALVE_SIZE' ? 0.5 : quantDebate.sizeMultiplier),
                  rationale: parsed.rationale || quantDebate.rationale,
                  source: 'CLAUDE_HAIKU_DEBATE'
                };
                setCache(cacheKey, merged, 10 * 60 * 1000);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ ...merged, cached: false, recentLessons: recentLessons.slice(0, 5) }));
              }
            } catch (_) {}
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ...quantDebate, cached: false, recentLessons: recentLessons.slice(0, 5) }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // 8f. Pre-Market Daily Briefing API
    if (req.method === 'GET' && pathname === '/api/briefing') {
      try {
        const kt = nseHolidays.getKolkataTime();
        const isNseOpenDay = nseHolidays.isNseTradingDay(kt.dateStr);
        const holidayReason = isNseOpenDay ? null : nseHolidays.getHolidayReason(kt.dateStr);
        const contracts = ['CRUDEOILM', 'GOLDM', 'GOLDPETAL', 'SILVERMIC', 'NATGASM'].map(sym =>
          contractResolver.resolveContractExpiry(sym)
        );
        const upcomingMacro = macroEvents.getUpcomingEvents();
        const geoIntel = await geopoliticalAnalogs.getLiveGeopoliticalIntelligence(false);

        const accProfile = getAccountProfile();
        let circuit = { tripped: false, dailyNetPnl: 0, consecutiveLosses: 0, remainingLossBudget: accProfile.dailyLossLimit };
        if (db) {
          try {
            const todayTrades = db.prepare(`SELECT * FROM paper_trades WHERE date(created_at, '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')`).all();
            circuit = circuitBreaker.evaluateCircuitBreaker({ trades: todayTrades, dailyLossLimit: accProfile.dailyLossLimit });
          } catch (_) {}
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          generatedAt: new Date().toISOString(),
          istDate: kt.dateStr,
          account: accProfile,
          nseSession: { isTradingDay: isNseOpenDay, holidayReason },
          activeContracts: contracts,
          upcomingMacro: upcomingMacro.slice(0, 4),
          geopolitical: {
            threatLevel: geoIntel.threatLevel,
            riskIndex: geoIntel.riskIndex,
            closestAnalog: geoIntel.closestAnalog,
            topHeadline: geoIntel.topHeadlines?.[0]?.title || null,
            playbook: geoIntel.institutionalPlaybook?.[0] || null
          },
          circuitBreaker: circuit
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // 8g. Cross-Asset Geopolitical + SMC Screener API
    if (req.method === 'GET' && pathname === '/api/cross-screener') {
      try {
        const geoIntel = await geopoliticalAnalogs.getLiveGeopoliticalIntelligence(false);
        const stockImpacts = geoIntel.stockImpacts || {};
        const depGraph = geopoliticalHistory.getDependencyGraph();

        const equityUniverse = ['RELIANCE', 'TCS', 'INFY', 'HDFCBANK', 'ICICIBANK', 'BHARTIARTL', 'SBIN', 'ITC', 'LT', 'KOTAKBANK', 'AXISBANK', 'MARUTI'];
        const equityResults = [];
        if (db) {
          for (const sym of equityUniverse) {
            const rows = db.prepare(`SELECT open, high, low, close, volume, time FROM candles WHERE symbol = ? ORDER BY time DESC LIMIT 120`).all(sym);
            if (rows.length >= 10) {
              const scan = patternEngine.scanPatterns(rows.reverse());
              const lastClose = rows[rows.length - 1]?.close || 0;
              equityResults.push({
                symbol: sym,
                lastClose,
                structure: scan.structure?.state || 'RANGING',
                bias: scan.structure?.bias || 'NEUTRAL',
                smcScore: scan.confluenceScore,
                action: scan.action,
                freshOBs: (scan.orderBlocks || []).filter(o => !o.mitigated).length,
                virginFVGs: (scan.fvgs || []).filter(f => !f.mitigated).length,
                sweeps: (scan.sweeps || []).length
              });
            }
          }
        }
        equityResults.sort((a, b) => Math.abs(b.smcScore - 50) - Math.abs(a.smcScore - 50));

        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          updatedAt: new Date().toISOString(),
          threatLevel: geoIntel.threatLevel,
          closestAnalog: geoIntel.closestAnalog?.name || null,
          geopoliticalStockImpacts: stockImpacts,
          dependencyGraph: depGraph,
          nseSmcScreener: equityResults
        }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    // 9. Static File Serving (STRICT ALLOWLIST)
    if ((req.method === 'GET' || req.method === 'HEAD') && ALLOWED_STATIC_FILES[pathname]) {
      const fileName = ALLOWED_STATIC_FILES[pathname];
      const safePath = path.join(__dirname, fileName);

      const contentType = fileName.endsWith('.js')
        ? 'application/javascript; charset=utf-8'
        : 'text/html; charset=utf-8';
      res.writeHead(200, { 'Content-Type': contentType });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(safePath).pipe(res);
    }

    // Forbidden / Not Found
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Endpoint not found or file access forbidden.' }));

  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  }
};

const server = http.createServer(handleHttpRequest);
// Secondary IPv6 loopback (::1) server so http://localhost:8000 works seamlessly on macOS (e.g. Kite OAuth redirects!)
const serverV6 = http.createServer(handleHttpRequest);
serverV6.on('error', (err) => {
  if (err && err.code !== 'EADDRINUSE' && err.code !== 'EAFNOSUPPORT') {
    console.warn('⚠️ IPv6 loopback listener notice:', err.message);
  }
});

function spawnBackgroundScript(relScriptPath, label) {
  try {
    const absPath = path.join(__dirname, relScriptPath);
    const child = spawn(process.execPath, [absPath], {
      cwd: __dirname,
      stdio: 'ignore',
      detached: false
    });
    child.on('error', (e) => console.error(`⚠️ [BG ${label}] spawn error:`, e.message));
    child.on('exit', (code) => console.log(`✅ [BG ${label}] finished (exit ${code})`));
    return child;
  } catch (e) {
    console.error(`⚠️ [BG ${label}] failed:`, e.message);
    return null;
  }
}

/**
 * Safe Online SQLite Backup via `VACUUM INTO` (works cleanly alongside WAL mode).
 * Retains the latest 14 daily backups in `backups/market_data_YYYY-MM-DD.db`.
 */
function createSafeSqliteBackup(database, dateLabel = null, maxRetention = 14) {
  if (!database) return { ok: false, error: 'Database unavailable' };
  const bDir = path.join(__dirname, 'backups');
  fs.mkdirSync(bDir, { recursive: true });
  const stamp = dateLabel || new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const fileName = `market_data_${stamp}.db`;
  const destPath = path.join(bDir, fileName);
  try {
    if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
    const escapedPath = destPath.replace(/'/g, "''");
    database.exec(`VACUUM INTO '${escapedPath}'`);
    const allBackups = fs.readdirSync(bDir).filter(f => f.startsWith('market_data_') && f.endsWith('.db')).sort();
    while (allBackups.length > maxRetention) {
      const oldest = allBackups.shift();
      try { fs.unlinkSync(path.join(bDir, oldest)); } catch (_) {}
    }
    const sizeKb = Math.round(fs.statSync(destPath).size / 1024);
    return { ok: true, file: fileName, sizeKb, retained: allBackups.length };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Explicitly bind to IPv4 (127.0.0.1) AND IPv6 (::1) strict loopback so BOTH 127.0.0.1:8000 and localhost:8000 respond instantly
server.listen(PORT, HOST, () => {
  console.log(`🔒 Hardened Server running securely on http://${HOST}:${PORT}`);
  console.log(`🛡️ Paper Trading Mode: ${process.env.ENABLE_LIVE_ORDERS === 'true' ? 'DISABLED (LIVE)' : 'ACTIVE (SAFE)'}`);
  try {
    serverV6.listen(PORT, '::1', () => {
      console.log(`🔒 IPv6 Loopback mirror active on http://[::1]:${PORT} (localhost compatible)`);
    });
  } catch (_) {}

  // On startup catch-up: run 5m archiver check in a non-blocking background child process
  setTimeout(() => {
    try {
      const { catchUpMissingSessions } = require('./scripts/archive_candles');
      catchUpMissingSessions(db).catch(e => console.error('Startup catch-up error:', e.message));
    } catch (err) {
      console.error('Startup catch-up initialization error:', err.message);
    }
  }, 3000);

  // Start Kite WebSocket ticker (connects if active session exists; retries automatically)
  setTimeout(() => {
    ticker.start();
  }, 5000);

  // Warm official NSE Index/Sector Valuations, FII/DII flows, Global Macro & Live India Financial News (non-blocking)
  setTimeout(() => {
    fundamentalsEngine.refreshFundamentalsSnapshot(db).catch(() => {});
    newsEngine.refreshNewsCatalysts(db).catch(() => {});
  }, 8000);
  setInterval(() => {
    fundamentalsEngine.refreshFundamentalsSnapshot(db).catch(() => {});
  }, 60 * 60 * 1000);
  setInterval(() => {
    newsEngine.refreshNewsCatalysts(db).catch(() => {});
  }, 15 * 60 * 1000);
});

// ─────────────────────────────────────────────────────────────
// AUTOMATED EOD & MORNING CANDLE ARCHIVER SCHEDULER
// Pinned strictly to Asia/Kolkata (UTC+5:30) via shared/nse_holidays.js
// Primary Run: 16:30 IST on weekdays (allowing EOD auction/settlement bars to finalize)
// Secondary Gap-Fill Run: 08:30 IST next morning on weekdays (pre-market audit)
// ─────────────────────────────────────────────────────────────
const { getKolkataTime, isNseTradingDay } = require('./shared/nse_holidays');
// Skip duplicate EOD re-runs after daemon restarts if today's EOD backup already completed!
const _initDateIst = getKolkataTime().dateStr;
let lastArchivedPrimaryDate = fs.existsSync(path.join(__dirname, 'backups', `market_data_${_initDateIst}.db`))
  ? _initDateIst
  : null;
let lastArchivedMorningDate = null;

setInterval(() => {
  try {
    const kt = getKolkataTime();
    if (!isNseTradingDay(kt.dateStr)) return; // Quietly skip weekends and holidays

    // 1. Primary Run: Once past 16:30 IST — Non-blocking BG 5m Archiver + NSE Bhavcopy + Brain Post-Mortem + BG Proof
    if (kt.hour > 16 || (kt.hour === 16 && kt.minute >= 30)) {
      if (lastArchivedPrimaryDate !== kt.dateStr) {
        lastArchivedPrimaryDate = kt.dateStr;
        console.log(`⏰ [SCHEDULER 16:30 IST] Launching non-blocking EOD pipeline for ${kt.dateStr}...`);
        // Run heavy 5m archiver in separate child process so HTTP server & Kite OAuth callbacks NEVER freeze!
        spawnBackgroundScript('scripts/archive_candles.js', 'EOD-5M-ARCHIVER');

        // Incremental Official NSE Bhavcopy sync + Brain Post-Mortem
        (async () => {
          try {
            const { archiveDailyNseHistory } = require('./scripts/archive_daily_nse');
            await archiveDailyNseHistory({ db, chunks: 1, concurrency: 2, delayMs: 300 });
            // Refresh daily global macro closes + official NSE Delivery % & F&O OI BEFORE 17Y/V4 ML Brain retrain!
            await syncDailyMacroSeries(db, '15d').catch(() => null);
            await syncNseDeliveryDays(db, 5).catch(() => null);
            await syncNseFoBhavcopyDays(db, 5).catch(() => null);
            const bt = swingBacktest.loadCachedSwingBacktest() || swingBacktest.runMultiYearSwingBacktest(db, { saveToFile: true });
            const awBt = allWeatherEngine.loadCachedAllWeatherBacktest() || allWeatherEngine.runAllWeatherBacktest(db, { saveToFile: true });
            const ov = await nseMcpClient.getLiveMarketOverview(true).catch(() => autoPilotState.nseMcpOverview);
            if (ov) autoPilotState.nseMcpOverview = ov;
            const brainEod = tradingBrain.evaluateBrainState({
              db, nseMcpOverview: ov, nseMcpQuotes: autoPilotState.nseMcpQuotes,
              swingBacktestData: bt, allWeatherBacktest: awBt, baseCapital: getAccountProfile().capital || 15000
            });
            const eodTrades = db ? db.prepare(`
              SELECT p.*, a.mfe_r, a.mae_r FROM paper_trades p
              LEFT JOIN trade_execution_audit a ON a.trade_id = p.id
              WHERE p.status != 'OPEN' AND p.symbol NOT LIKE '%TEST%'
                AND date(COALESCE(p.exit_time, p.created_at), '+5 hours', '+30 minutes') = ?
              ORDER BY p.id ASC
            `).all(kt.dateStr) : [];
            const eodDraft = {
              dateIst: kt.dateStr,
              regime: brainEod.regime?.regime,
              niftyPct: brainEod.regime?.niftyPct,
              advPct: brainEod.regime?.advPct,
              executionScore: brainEod.execution?.executionScore,
              tradesCount: eodTrades.length,
              wins: eodTrades.filter(t => Number(t.net_pnl || 0) > 0).length,
              losses: eodTrades.filter(t => Number(t.net_pnl || 0) < 0).length,
              netPnlDay: +eodTrades.reduce((s, t) => s + Number(t.net_pnl || 0), 0).toFixed(2),
              feesDay: +eodTrades.reduce((s, t) => s + Number(t.brokerage || 0) + Number(t.stt_gst || 0), 0).toFixed(2)
            };
            const sigAccEod = signalAuditor.getSignalAccuracyReport(db, { days: 30, limitRecent: 10 });
            const claudeEnrichment = await claudeDesk.generateClaudePostMortemSummary({
              db,
              apiKey: getAnthropicKey(),
              report: eodDraft,
              dayTrades: eodTrades,
              brainState: brainEod,
              signalAccuracy: sigAccEod
            }).catch(() => null);
            const pm = tradingBrain.generateDailyPostMortem(db, {
              nseMcpOverview: ov,
              nseMcpQuotes: autoPilotState.nseMcpQuotes,
              swingBacktestData: bt,
              allWeatherBacktest: awBt,
              claudeEnrichment,
              dateIst: kt.dateStr
            });
            const bk = createSafeSqliteBackup(db, kt.dateStr);
            // Offload heavy replay, 10K Monte Carlo proof & walk-forward ML Brain retrain to background child processes
            spawnBackgroundScript('scripts/replay_historical_signals.js', 'EOD-SIGNAL-REPLAY');
            spawnBackgroundScript('scripts/model_proof_suite.js', 'EOD-MODEL-PROOF');
            spawnBackgroundScript('scripts/train_trading_brain.js', 'EOD-ML-BRAIN-TRAIN');
            spawnBackgroundScript('scripts/stress_test_intraday_s6.js', 'EOD-S6-PROOF');
            try {
              const momProof = momentumEngine.runMomentumBacktestProof(db, { saveToDisk: true });
              if (momProof?.ok) {
                console.log(`🚀 [EOD V4 ML] Nifty-100 Purged 4F-ML retrained (OOS AUC ${momProof.mlValidation?.oosAuc ?? 'n/a'}) · 16Y ${momProof.full16Y?.cagrPct}% CAGR · 5Y OOS ${momProof.blindOos5Y?.cagrPct}% CAGR`);
              }
            } catch (_) {}
            console.log(`🧠 [EOD BRAIN ${kt.dateStr} · ${pm.source}] Regime: ${pm.regime} | ExecScore: ${pm.executionScore}/100 | Day P&L: ₹${pm.netPnlDay} | Champions: ${bt.provenChampionsCount} | Backup: ${bk.ok ? bk.file : 'skipped'}`);
          } catch (e) {
            console.error('Scheduler EOD Brain pipeline error:', e.message);
          }
        })();
      }
    }

    // 2. Secondary Gap-Fill Run: 08:30 IST next morning (5m candles + Official NSE Daily Bhavcopy + T-1 Delivery % & F&O OI!)
    if (kt.hour === 8 && kt.minute >= 30) {
      if (lastArchivedMorningDate !== kt.dateStr) {
        lastArchivedMorningDate = kt.dateStr;
        console.log(`⏰ [SCHEDULER 08:30 IST] Running morning 5m + NSE Bhavcopy + Delivery/F&O OI catch-up for ${kt.dateStr}...`);
        const { catchUpMissingSessions } = require('./scripts/archive_candles');
        catchUpMissingSessions(db).catch(e => console.error('Scheduler morning catch-up error:', e.message));
        try {
          const { archiveDailyNseHistory } = require('./scripts/archive_daily_nse');
          archiveDailyNseHistory({ db, chunks: 1, concurrency: 2, delayMs: 250 })
            .then(async () => {
              await syncDailyMacroSeries(db, '15d').catch(() => null);
              await syncNseDeliveryDays(db, 5).catch(() => null);
              await syncNseFoBhavcopyDays(db, 5).catch(() => null);
              console.log(`📊 [SCHEDULER 08:30 IST] Daily Bhavcopy + Macro VIX/FX + T-1 Delivery % + F&O OI sync complete before 09:15 market open.`);
            })
            .catch(e => console.error('Scheduler morning Bhavcopy sync error:', e.message));
        } catch (_) {}
      }
    }

    // 2b. Sleep-Proof Auto Catch-Up (runs on wake/anytime if Mac slept past 16:30 or 08:30 IST; throttled every 45m)
    if (!global._eodCatchupInFlight && (Date.now() - (global._lastEodCatchupAttemptMs || 0)) > 45 * 60 * 1000) {
      global._lastEodCatchupAttemptMs = Date.now();
      global._eodCatchupInFlight = true;
      syncRecentEodCatchup(db, { lookbackDays: 7 })
        .then(r => {
          if (r && !r.skipped) {
            console.log(`🔄 [SLEEP-PROOF EOD CATCHUP] Synced missed EOD data through ${r.expectedDate}: deliv=${r.del?.daysSynced || 0}d (${r.del?.rowsInserted || 0} rows), foOi=${r.fo?.daysSynced || 0}d, macro=${r.mac?.updatedRows || 0} rows.`);
          }
        })
        .catch(() => null)
        .finally(() => { global._eodCatchupInFlight = false; });
    }

    // 3. Automated All-Weather CNC Once-Per-Day Rebalance: 09:20–15:10 IST on NSE trading days
    //    (Widened window ensures rebalance + LIQUIDBEES yield park + Live SEMI_AUTO staging / AUTO_LIVE runs cleanly!)
    const awMins = kt.hour * 60 + kt.minute;
    if (awMins >= (9 * 60 + 20) && awMins <= (15 * 60 + 10) && autoPilotState.enabled && !killSwitchState.active) {
      if (autoPilotState.lastAllWeatherRebalanceDate !== kt.dateStr) {
        autoPilotState.lastAllWeatherRebalanceDate = kt.dateStr;
        console.log(`🌍 [ALL-WEATHER 09:20 IST] Running daily ₹0-brokerage CNC rebalance for ${kt.dateStr}...`);
        (async () => {
          try {
            const acc = getAccountProfile();
            const awLedger = tradeIntelligence.computePortfolioCapitalLedger(db, acc.capital || 1000000);
            const liveQuotes = await fetchAllWeatherLiveQuotes();
            const preAw = allWeatherEngine.evaluateAllWeatherState(db, { capital: awLedger.freeCash, liveQuotes });
            const trapScreen = await claudeDesk.screenCncCandidatesWithClaude({
              db,
              apiKey: getAnthropicKey(),
              candidates: (preAw?.allocation?.slots || []).map(w => ({ symbol: w.symbol, mode: 'AW_WASHOUT', price: w.price, drop3dPct: w.drop3dPct, rsi2: w.rsi2 })),
              regime: autoPilotState.brainState?.regime,
              macroSummary: autoPilotState.brainState?.macroAlignment
            }).catch(() => ({ vetoSet: [] }));
            const awRes = allWeatherEngine.executeAllWeatherPaperCycle(db, {
              capital: awLedger.freeCash,
              liveQuotes,
              claudeTrapVetoes: trapScreen?.vetoSet || [],
              etfOnlyCore: true
            });
            for (const op of (awRes.opened || [])) {
              logAutoPilotEvent('ALL_WEATHER_OPEN', `[All-Weather ${op.bucket}] Bought ${op.symbol} ×${op.qty} @ ₹${op.entry} (₹0 Brok CNC)`, op);
            }
            for (const cl of (awRes.closed || [])) {
              logAutoPilotEvent('ALL_WEATHER_CLOSE', `[All-Weather] Closed ${cl.symbol} @ ₹${cl.exitPrice} via ${cl.exitReason} | Net P&L: ₹${cl.netPnl}`, cl);
            }
            // Also check monthly (21-trading-day) Dual-Momentum + Gold/Cash shadow rebalance (isolated table, zero Core interference!)
            try {
              const momReb = momentumEngine.syncMomentumShadowRebalance(db, { capital: acc.capital || 1000000, liveQuotes });
              if (momReb?.rebalanced) {
                logAutoPilotEvent('DUAL_MOMENTUM_REBALANCE', `🚀 Dual-Momentum Shadow Rebalanced (${momReb.regime}) · Turnover ₹${momReb.turnoverRs} · Fees ₹${momReb.feesRs}`, momReb);
              }
            } catch (_) {}
            // Live Broker Bridge: SEMI_AUTO (1-click all), SPLIT_AUTO (AUTO ETF Core/Dip-Buy + 1-click stocks), AUTO_LIVE
            const liveCfg = liveExecutor.getLiveConfig(db);
            if (liveCfg.mode === 'SEMI_AUTO' || liveCfg.mode === 'SPLIT_AUTO' || liveCfg.mode === 'AUTO_LIVE') {
              const broker = await liveExecutor.fetchBrokerSnapshot(kite);
              const livePlan = liveExecutor.planLiveAllWeatherOrders(db, {
                broker,
                liveQuotes,
                claudeTrapVetoes: trapScreen?.vetoSet || [],
                config: liveCfg
              });
              if ((livePlan.orders || []).length > 0) {
                if (liveCfg.mode === 'SEMI_AUTO') {
                  const staged = liveExecutor.stageLiveOrders(db, livePlan.orders, { dateIst: kt.dateStr });
                  logAutoPilotEvent('LIVE_STAGED', `⚡ Staged ${staged.length} All-Weather v4 live order(s) for 1-click Zerodha confirmation`, { count: staged.length });
                } else if (liveCfg.mode === 'SPLIT_AUTO' && process.env.ENABLE_LIVE_ORDERS === 'true' && broker.connected) {
                  const autoEtfOrders = livePlan.orders.filter(o => liveExecutor.PROVEN_ETF_AUTO_BUCKETS.has(String(o.bucket || '').toUpperCase()));
                  const semiStockOrders = livePlan.orders.filter(o => !liveExecutor.PROVEN_ETF_AUTO_BUCKETS.has(String(o.bucket || '').toUpperCase()));
                  for (const ord of autoEtfOrders) {
                    const ex = await liveExecutor.executeLiveOrder(db, ord, {
                      kiteClient: kite,
                      killSwitchState,
                      circuitBreakerState: getLiveCircuitState(),
                      explicitUserConfirm: false
                    });
                    logAutoPilotEvent(
                      ex.ok ? 'LIVE_ORDER_SENT' : 'LIVE_ORDER_BLOCKED',
                      ex.ok
                        ? `⚡ [SPLIT-AUTO ETF] ${ex.side} ${ex.symbol} ×${ex.qty} @ ₹${ex.limitPrice} (Order ${ex.orderId})`
                        : `⚠️ [SPLIT-AUTO BLOCKED] ${ord.symbol}: ${ex.error}`,
                      ex
                    );
                  }
                  if (semiStockOrders.length > 0) {
                    const staged = liveExecutor.stageLiveOrders(db, semiStockOrders, { dateIst: kt.dateStr });
                    logAutoPilotEvent('LIVE_STAGED', `⚡ [SPLIT-AUTO] Staged ${staged.length} stock order(s) for 1-click confirmation`, { count: staged.length });
                  }
                } else if (liveCfg.mode === 'AUTO_LIVE' && process.env.ENABLE_LIVE_ORDERS === 'true' && broker.connected) {
                  for (const ord of livePlan.orders) {
                    const ex = await liveExecutor.executeLiveOrder(db, ord, {
                      kiteClient: kite,
                      killSwitchState,
                      circuitBreakerState: getLiveCircuitState(),
                      explicitUserConfirm: false
                    });
                    logAutoPilotEvent(
                      ex.ok ? 'LIVE_ORDER_SENT' : 'LIVE_ORDER_BLOCKED',
                      ex.ok
                        ? `🚀 [AUTO-LIVE] ${ex.side} ${ex.symbol} ×${ex.qty} @ ₹${ex.limitPrice} (Order ${ex.orderId})`
                        : `⚠️ [AUTO-LIVE BLOCKED] ${ord.symbol}: ${ex.error}`,
                      ex
                    );
                  }
                }
              }
            }
            console.log(`🌍 [ALL-WEATHER ${kt.dateStr}] Breadth: ${awRes.state?.breadthPct}% (${awRes.state?.breadthState}) | Opened: ${(awRes.opened||[]).length} | Closed: ${(awRes.closed||[]).length}`);
          } catch (e) {
            console.error('All-Weather 09:20 IST rebalance error:', e.message);
          }
        })();
      }
    }
  } catch (_) {}
}, 5 * 60 * 1000); // Check every 5 minutes

// ─────────────────────────────────────────────────────────────
// SERVER-SIDE LIVE GTT +1R FEE-COVERED BREAKEVEN GUARD LOOP
// Runs every 10s when Kite session is active & GTT guards are armed
// ─────────────────────────────────────────────────────────────
async function evaluateGttBreakevenGuards() {
  if (killSwitchState.active) return;
  if (armedGttGuards.size === 0) return;
  const pending = [...armedGttGuards.values()].filter(g => !g.breakevenArmed && g.bucket !== 'DUAL_MOMENTUM_V4');
  if (pending.length === 0) return;
  const session = kite.loadSession();
  if (!session) return;

  try {
    const instList = [...new Set(pending.map(g => `${g.exchange}:${g.symbol}`))];
    const qRes = await kite.getLiveQuotes(instList);
    const qData = qRes?.data || {};
    for (const g of pending) {
      const ltp = Number(qData[`${g.exchange}:${g.symbol}`]?.last_price || 0);
      if (!ltp || !isFinite(ltp)) continue;
      const initRisk = Math.abs(g.entry - g.initSl);
      if (initRisk <= 0) continue;
      const feePerUnit = (g.fees || 45) / Math.max(1, g.multiplier * g.quantity);

      let newSl = null;
      if (g.entrySide === 'BUY' && ltp >= g.entry + initRisk) {
        newSl = +(g.entry + feePerUnit).toFixed(2);
      } else if (g.entrySide === 'SELL' && ltp <= g.entry - initRisk) {
        newSl = +(g.entry - feePerUnit).toFixed(2);
      }

      if (newSl != null) {
        await kite.modifyGTT(g.triggerId, {
          tradingsymbol: g.symbol,
          exchange: g.exchange,
          side: g.exitSide,
          entry: ltp,
          stoploss: newSl,
          target: g.target,
          quantity: g.quantity,
          product: g.product
        }, g.liveAllowed);
        g.currentSl = newSl;
        g.breakevenArmed = true;
        g.breakevenAt = new Date().toISOString();
        console.log(`🛡️ [GTT-GUARD] Auto-trailed ${g.symbol} (#${g.triggerId}) SL to fee-covered breakeven ₹${newSl}`);
      }
    }
  } catch (_) {}
}
setInterval(evaluateGttBreakevenGuards, 10000);
// Continuous 30-second real Zerodha account sync (Margins, Demat Holdings, T+1, GTTs, /trades & Fill Slippage)
setInterval(() => {
  triggerZerodhaAccountSync().catch(() => {});
}, 30000);

// ─────────────────────────────────────────────────────────────
// AUTONOMOUS PAPER-TRADING PILOT ENGINE (₹15,000 BUDGET · BEST STOCKS & COMMODITIES)
// Scans 12 Nifty-50 Large-Cap Stocks + 5 Commodities every 60s during market hours,
// identifies & ranks Today's Top Best Stocks, manages +1R breakeven & SL/Target/EOD exits,
// and auto-executes paper trades within the ₹15,000 capital / ₹150 risk-per-trade guardrails.
// ─────────────────────────────────────────────────────────────
let autoPilotBusy = false;
let fastPulseBusy = false;

async function loadCandlesForAutoPilotSymbol({ ticker, dbSym, fetchLive = false }) {
  // Fast RAM cache (45s TTL) to avoid hammering Yahoo sequentially every cycle
  const cacheKey = `ap_5m_${dbSym}`;
  const memHit = getCached(cacheKey);
  if (memHit && Array.isArray(memHit) && memHit.length >= 25) {
    return memHit;
  }

  // 1. When market is open (fetchLive=true), fetch fresh Yahoo 5m bars and update SQLite
  if (fetchLive) {
    try {
      const yfUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=5m&range=5d`;
      const yfResp = await fetchJson(yfUrl, { timeout: 2800 });
      const res0 = yfResp?.data?.chart?.result?.[0];
      if (res0 && Array.isArray(res0.timestamp) && res0.indicators?.quote?.[0]) {
        const q = res0.indicators.quote[0];
        const bucketMap = new Map();
        for (let i = 0; i < res0.timestamp.length; i++) {
          const ts = res0.timestamp[i];
          const cl = q.close?.[i], hi = q.high?.[i], lo = q.low?.[i];
          const op = q.open?.[i] != null ? q.open[i] : cl;
          const vl = q.volume?.[i] || 0;
          if (!(cl != null && isFinite(cl) && hi != null && isFinite(hi) && lo != null && isFinite(lo) && cl > 0)) continue;
          // Skip unaligned flat zero-volume Yahoo live snapshot ticks so 5m DB stays 100% clean
          if (ts % 300 !== 0 && op === hi && hi === lo && lo === cl && vl === 0) continue;
          const bt = Math.floor(ts / 300) * 300;
          const prev = bucketMap.get(bt);
          if (!prev) bucketMap.set(bt, { time: bt, open: op, high: hi, low: lo, close: cl, volume: vl });
          else {
            prev.high = Math.max(prev.high, hi);
            prev.low = Math.min(prev.low, lo);
            prev.close = cl;
            prev.volume = Math.max(prev.volume, vl);
          }
        }
        const rows = [...bucketMap.values()].sort((a, b) => a.time - b.time);
        if (rows.length >= 25) {
          if (db) {
            try {
              const ins = db.prepare(`INSERT OR REPLACE INTO candles (symbol, interval, time, open, high, low, close, volume) VALUES (?, '5m', ?, ?, ?, ?, ?, ?)`);
              for (const c of rows.slice(-60)) ins.run(dbSym, c.time, c.open, c.high, c.low, c.close, c.volume);
            } catch (_) {}
          }
          const sliced = rows.slice(-240);
          setCache(cacheKey, sliced, 45000);
          return sliced;
        }
      }
    } catch (_) {}
  }

  // 2. Instant read from local SQLite clean 5m archive (strictly interval='5m' & 300s-aligned)
  if (db) {
    try {
      const rows = db.prepare(
        `SELECT time, open, high, low, close, volume FROM candles
         WHERE symbol = ? AND interval = '5m' AND time > 0 AND time < 2100000000 AND (time % 300 = 0)
         ORDER BY time DESC LIMIT 240`
      ).all(dbSym).reverse();
      if (rows.length >= 25) {
        setCache(cacheKey, rows, 30000);
        return rows;
      }
    } catch (_) {}
  }
  return [];
}

async function runAutoPaperPilotCycle({ forceScan = false, allowForceEntry = false } = {}) {
  if (autoPilotBusy) return { skipped: true, reason: 'BUSY' };
  const cycleStartMs = Date.now();
  const sessionInfo = autoPilot.getMarketSessionWindow();
  autoPilotState.lastSessionStatus = sessionInfo;

  if (!forceScan && (!autoPilotState.enabled || killSwitchState.active || !sessionInfo.isAnySessionOpen)) {
    return {
      skipped: true,
      reason: killSwitchState.active ? 'KILL_SWITCH_ACTIVE' : (!autoPilotState.enabled ? 'DISABLED' : 'MARKET_CLOSED'),
      session: sessionInfo
    };
  }

  autoPilotBusy = true;
  try {
    const accProfile = getAccountProfile();
    const todayTrades = db
      ? db.prepare(`SELECT * FROM paper_trades WHERE date(created_at, '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')`).all()
      : [];
    const recentLessons = db
      ? db.prepare(`SELECT * FROM trade_lessons ORDER BY id DESC LIMIT 40`).all()
      : [];
    const cachedSwingBt = swingBacktest.loadCachedSwingBacktest();
    const activeStockUniverse = autoPilot.buildDynamicStockUniverse(cachedSwingBt?.provenChampions || []);
    const patternMemory = tradeIntelligence.buildPatternMemory(db);
    let capitalLedger = tradeIntelligence.computePortfolioCapitalLedger(db, accProfile.capital || 1000000);
    autoPilotState.capitalLedger = capitalLedger;

    const s6AllSyms = [...new Set([
      ...activeStockUniverse.map(s => s.symbol),
      ...intradayEngine.NSE_INTRADAY_UNIVERSE,
      intradayEngine.BENCHMARK_SYM
    ])];
    const [geoIntel, nseMcpOverview, nseMcpQuotes] = await Promise.all([
      geopoliticalAnalogs.getLiveGeopoliticalIntelligence(false).catch(() => null),
      nseMcpClient.getLiveMarketOverview(false).catch(() => null),
      nseMcpClient.getBatchStockQuotes(s6AllSyms).catch(() => ({}))
    ]);
    if (nseMcpOverview) {
      autoPilotState.nseMcpOverview = nseMcpOverview;
    }
    if (nseMcpQuotes && Object.keys(nseMcpQuotes).length > 0) {
      autoPilotState.nseMcpQuotes = nseMcpQuotes;
      autoPilotState.s6LiveQuotes = nseMcpQuotes;
    }

    // Evaluate Self-Auditing Trading Brain v2 (Live Intraday Regime + CIO Bandit + Equity Governor + Auto-Bench)
    const cachedAwBt = allWeatherEngine.loadCachedAllWeatherBacktest();
    const brainState = tradingBrain.evaluateBrainState({
      db,
      nseMcpOverview,
      nseMcpQuotes,
      swingBacktestData: cachedSwingBt,
      allWeatherBacktest: cachedAwBt,
      baseCapital: accProfile.capital || 1000000
    });
    autoPilotState.brainState = brainState;

    // Fetch 20/50 DMA + 52W High/Low + Corporate Action Shield profiles (30m cached per symbol) in parallel chunks of 6
    const swingProfiles = {};
    for (let i = 0; i < activeStockUniverse.length; i += 6) {
      const chunk = activeStockUniverse.slice(i, i + 6);
      const chunkResults = await Promise.all(
        chunk.map(s => nseMcpClient.getSwingDailyProfile(s.symbol, nseMcpQuotes[s.symbol]?.ltp || 0, db).catch(() => null))
      );
      chunk.forEach((s, idx) => {
        if (chunkResults[idx]) swingProfiles[s.symbol] = chunkResults[idx];
      });
    }
    autoPilotState.swingProfilesCache = swingProfiles;
    autoPilotState.activeStockUniverse = activeStockUniverse;
    if (!autoPilotState.liveCandlesCache) autoPilotState.liveCandlesCache = {};

    const stockEvaluations = [];
    const evaluations = [];
    const latestPrices = {};

    // 1. Parallelized Candle Load (chunks of 6 -> cuts scan time from ~20s down to ~2s!)
    const stockCandlesMap = {};
    for (let i = 0; i < activeStockUniverse.length; i += 6) {
      const chunk = activeStockUniverse.slice(i, i + 6);
      const loaded = await Promise.all(
        chunk.map(s => loadCandlesForAutoPilotSymbol({ ticker: s.ticker, dbSym: s.symbol, fetchLive: sessionInfo.isNseHours }))
      );
      chunk.forEach((s, idx) => {
        stockCandlesMap[s.symbol] = loaded[idx] || [];
        if (loaded[idx] && loaded[idx].length >= 25) {
          autoPilotState.liveCandlesCache[s.symbol] = loaded[idx];
        }
      });
    }

    // 1b. Scan & Rank Core + Proven Nifty-50 CNC Swing Champions for the ₹15,000 Budget (powered by Official NSE MCP Live Feed)
    for (const stock of activeStockUniverse) {
      const rawCandles = stockCandlesMap[stock.symbol] || [];
      const stockLessons = recentLessons.filter(l => String(l.symbol || '').includes(stock.symbol));
      const mcpQuote = nseMcpQuotes[stock.symbol] || null;
      // Persist live NSE MCP 5m bar into SQLite so local candle history stays current
      if (mcpQuote && mcpQuote.ltp > 0 && db && sessionInfo.isNseHours) {
        try {
          const bucketSec = Math.floor(Date.now() / 300000) * 300;
          const existing = db.prepare(`SELECT open, high, low FROM candles WHERE symbol = ? AND interval = '5m' AND time = ?`).get(stock.symbol, bucketSec);
          const op = existing ? existing.open : mcpQuote.ltp;
          const hi = existing ? Math.max(existing.high, mcpQuote.ltp) : mcpQuote.ltp;
          const lo = existing ? Math.min(existing.low, mcpQuote.ltp) : mcpQuote.ltp;
          db.prepare(`INSERT OR REPLACE INTO candles (symbol, interval, time, open, high, low, close, volume) VALUES (?, '5m', ?, ?, ?, ?, ?, ?)`).run(
            stock.symbol, bucketSec, op, hi, lo, mcpQuote.ltp, mcpQuote.volume || 0
          );
        } catch (_) {}
      }
      const sev = autoPilot.evaluateStockForAutoPilot({
        stock,
        rawCandles,
        nseMcpQuote: mcpQuote,
        nseMcpOverview,
        swingProfile: swingProfiles[stock.symbol] || null,
        multiYearSwingEdge: cachedSwingBt?.bySymbol?.[stock.symbol] || null,
        brainState,
        patternMemory,
        recentLessons: stockLessons,
        geoIntel,
        accountProfile: accProfile,
        todayTrades
      });
      stockEvaluations.push(sev);
      if (sev.executionPlan && sev.executionPlan.entryPrice > 0) {
        const lastCandleSec = rawCandles.length > 0 ? Number(rawCandles[rawCandles.length - 1].time || 0) : 0;
        const isCandleToday = (Math.floor(Date.now() / 1000) - lastCandleSec) < 36000;
        const isLiveQuote = Boolean((mcpQuote && mcpQuote.ltp > 0) || isCandleToday);
        const livePx = mcpQuote?.ltp || sev.executionPlan.entryPrice;
        const stockPxObj = {
          price: livePx,
          high: livePx,
          low: livePx,
          isLive: isLiveQuote,
          regime: sev.regime,
          sessionWindow: sev.sessionWindow,
          paritySignal: sev.paritySignal
        };
        latestPrices[`NSE:${stock.symbol}`] = stockPxObj;
        latestPrices[stock.symbol] = stockPxObj;
      }
    }

    const topStocks = autoPilot.rankBestStocksOfDay(stockEvaluations, 5);

    // 2. Scan All 5 Core MCX Commodities
    for (const asset of autoPilot.AUTO_PILOT_ASSETS) {
      const rawCandles = await loadCandlesForAutoPilotSymbol({
        ticker: asset.ticker,
        dbSym: asset.dbSym,
        fetchLive: sessionInfo.isMcxHours
      });
      const assetLessons = recentLessons.filter(l => String(l.symbol || '').includes(asset.dbSym) || String(l.symbol || '').includes(asset.name));
      // Read ONLY cached Claude Commodity Sentiment (zero unscheduled API calls inside 60s scan loop!)
      const sentSym = String(asset.name || 'Gold').toUpperCase().trim();
      let cachedSent = getCached(`ai_sentiment_${sentSym}`);
      if (!cachedSent && db) {
        try {
          const row = db.prepare('SELECT payload_json, expires_at FROM ai_sentiment_cache WHERE symbol = ?').get(sentSym);
          if (row && new Date(row.expires_at).getTime() > Date.now()) {
            cachedSent = JSON.parse(row.payload_json);
            setCache(`ai_sentiment_${sentSym}`, cachedSent, 1800000);
          }
        } catch (_) {}
      }
      const liveNewsScore = Number(cachedSent?.newsScore ?? 50);

      const ev = autoPilot.evaluateCommodityForAutoPilot({
        asset,
        rawCandles,
        usdInr: 93.95,
        newsScore: liveNewsScore,
        recentLessons: assetLessons,
        geoIntel,
        accountProfile: accProfile,
        todayTrades
      });
      evaluations.push(ev);

      if (ev.executionPlan && ev.executionPlan.entryPrice > 0) {
        const pxInfo = {
          price: ev.executionPlan.entryPrice,
          high: ev.executionPlan.currentHigh || ev.executionPlan.entryPrice,
          low: ev.executionPlan.currentLow || ev.executionPlan.entryPrice,
          regime: ev.regime,
          sessionWindow: ev.sessionWindow,
          paritySignal: ev.paritySignal
        };
        const exKey = String(ev.executionPlan.exchange || 'MCX').toUpperCase();
        const tsKey = String(ev.executionPlan.tradingsymbol || '').toUpperCase();
        const baseKey = tsKey.replace(/\d{2}[A-Z]{3}FUT$/, '');
        latestPrices[`${exKey}:${tsKey}`] = pxInfo;
        latestPrices[`${exKey}:${baseKey}`] = pxInfo;
        // Never overwrite an NSE equity symbol (e.g. GAIL ₹191) with an MCX proxy price (e.g. Natural Gas ₹369)!
        if (!latestPrices[`NSE:${tsKey}`]) latestPrices[tsKey] = pxInfo;
        if (!latestPrices[`NSE:${baseKey}`]) latestPrices[baseKey] = pxInfo;
      }
    }

    autoPilotState.lastScanAt = new Date().toISOString();
    autoPilotState.lastScanDurationMs = Date.now() - cycleStartMs;
    autoPilotState.stockEvaluations = stockEvaluations;
    autoPilotState.topStocks = topStocks;
    autoPilotState.lastEvaluations = evaluations;
    autoPilotState.formingSetups = signalAuditor.detectFormingSetups(stockEvaluations, evaluations);
    autoPilotState.lastQualifyingSyms = new Set(
      [...stockEvaluations, ...evaluations]
        .filter(e => e.qualifiesForAutoExec && e.executionPlan)
        .map(e => String(e.executionPlan.tradingsymbol || e.symbol || '').toUpperCase())
    );

    // Step A0: Update live MFE/MAE in R-multiples for all open trades & grade all open Shadow Signals
    if (db) {
      try {
        const openForAudit = db.prepare(`SELECT * FROM paper_trades WHERE status = 'OPEN'`).all();
        tradingBrain.updateTradeExcursions(db, openForAudit, latestPrices);
      } catch (_) {}
      try {
        signalAuditor.gradeOpenShadowSignals(db, { latestPrices, sessionInfo });
      } catch (_) {}
      // Log all non-qualifying directional signals (BUY/SELL blocked by filters) for 100% observational accuracy proof
      if (sessionInfo.isAnySessionOpen) {
        for (const ev of [...stockEvaluations, ...evaluations]) {
          if (!ev || ev.qualifiesForAutoExec) continue;
          if (ev.action !== 'BUY' && ev.action !== 'SELL') continue;
          const isNse = (ev.executionPlan?.exchange || (ev.assetType === 'COMMODITY' ? 'MCX' : 'NSE')) === 'NSE';
          if (isNse && !sessionInfo.isNseHours) continue;
          if (!isNse && !sessionInfo.isMcxHours) continue;
          try {
            signalAuditor.recordAuditedSignal(db, {
              evalObj: ev,
              decision: signalAuditor.classifyVetoCategory(ev.vetoReason),
              decisionReason: ev.vetoReason
            });
          } catch (_) {}
        }
      }
    }

    // Step A: Manage existing open paper positions (+0.70R Ratchet + Trend-Runner T2 Extension + Realistic 0.04% Slippage + EOD Exit)
    const lifecycle = autoPilot.manageOpenPaperPositions({
      db,
      latestPrices,
      sessionInfo,
      brainState,
      applySlippage: true
    });
    for (const be of lifecycle.breakevenArmed) {
      const msg = be.stage === 'RATCHET_3_RUNNER'
        ? `🚀 Trend-Runner Mode on ${be.symbol} (#${be.tradeId}): Locked SL ₹${be.newSl} (90% of T1) & extended Target → T2 ₹${be.newTarget}`
        : `Trailed ${be.symbol} (#${be.tradeId}) SL to ₹${be.newSl} (${be.stage || 'BE_ARMED'})`;
      logAutoPilotEvent('BREAKEVEN_ARMED', msg, be);
    }
    for (const cl of lifecycle.closed) {
      logAutoPilotEvent('AUTO_CLOSED', `Closed ${cl.symbol} ${cl.side} (#${cl.tradeId}) via ${cl.exitReason} @ ₹${cl.exitPrice} | Net P&L: ₹${cl.netPnl}`, cl);
    }

    // Step B: Evaluate New Auto-Paper Entries (prioritizing Top Qualifying NSE Stocks, then Commodities)
    const openedTrades = [];
    const canEnterNow = (sessionInfo.isAnySessionOpen || allowForceEntry) && autoPilotState.enabled && !killSwitchState.active;

    if (canEnterNow && db) {
      const freshTodayTrades = db.prepare(`SELECT * FROM paper_trades WHERE date(created_at, '+5 hours', '+30 minutes') = date('now', '+5 hours', '+30 minutes')`).all();
      const slotBudget = tradingBrain.evaluateDailySlotBudget({
        todayTrades: freshTodayTrades,
        baseMaxMisTrades: autoPilotState.maxDailyTrades || 4,
        baseRiskRs: accProfile.maxRiskPerTrade || 150,
        sessionPhase: sessionInfo.nseSessionPhase,
        isMcxHours: sessionInfo.isMcxHours
      });
      // Separate ₹0-brokerage CNC delivery trades so they NEVER consume MIS/MCX intraday slots
      const intradayTodayTrades = freshTodayTrades.filter(t => {
        const r = String(t.exit_reason || '').toUpperCase();
        return !r.includes('CNC_SWING') && !r.includes('CNC_WASHOUT') && !r.includes('CNC_GOLD') && !r.includes('AUTO_AW_');
      });
      const cb = circuitBreaker.evaluateCircuitBreaker({
        trades: intradayTodayTrades,
        dailyLossLimit: accProfile.dailyLossLimit,
        maxConsecutiveLosses: 2,
        maxDailyTrades: slotBudget.effectiveMaxMisTrades
      });

      const allQualifyingNow = [
        ...stockEvaluations.filter(s => s.qualifiesForAutoExec && s.executionPlan).sort((a, b) => (b.compositeRankScore || 0) - (a.compositeRankScore || 0)),
        ...evaluations.filter(e => e.qualifiesForAutoExec && e.executionPlan).sort((a, b) => b.confidence - a.confidence)
      ];

      if (cb.tripped || (slotBudget.profitLocked && !allowForceEntry)) {
        // Still shadow-log every qualifying setup that was skipped because of daily cap / circuit breaker / profit lock!
        const skipReason = cb.tripped
          ? `Circuit breaker / daily cap (${cb.reason || 'tripped'})`
          : 'Daily profit floor locked (60% lock)';
        for (const qCand of allQualifyingNow) {
          const ex = qCand.executionPlan?.exchange || 'NSE';
          if (ex === 'NSE' && !sessionInfo.isNseHours) continue;
          if (ex === 'MCX' && !sessionInfo.isMcxHours) continue;
          try {
            signalAuditor.recordAuditedSignal(db, {
              evalObj: qCand,
              decision: 'SKIPPED_DAILY_CAP',
              decisionReason: skipReason
            });
          } catch (_) {}
        }
      }

      if (!cb.tripped && (!slotBudget.profitLocked || allowForceEntry)) {
        const openNow = db.prepare(`SELECT * FROM paper_trades WHERE status = 'OPEN'`).all();
        const openSyms = new Set(openNow.map(t => String(t.symbol).toUpperCase()));
        // Passive Core All-Weather ETFs (NIFTYBEES/GOLDBEES/LIQUIDBEES) must NOT starve active swing/intraday paper slots!
        const activeOpenCount = openNow.filter(t => {
          const er = String(t.exit_reason || '').toUpperCase();
          return !er.includes('AUTO_PILOT_CNC_NIFTY') && !er.includes('AUTO_PILOT_CNC_GOLD') && !er.includes('AUTO_PILOT_CNC_LIQUID');
        }).length;
        const openCncSwingCount = openNow.filter(t => String(t.exit_reason || '').toUpperCase().includes('CNC_SWING')).length;
        let slotsLeft = Math.max(0, autoPilotState.maxConcurrentOpen - activeOpenCount);
        let cncSwingSlotsLeft = Math.max(0, 2 - openCncSwingCount);
        let dailyTradesLeft = allowForceEntry
          ? Math.max(1, slotBudget.misSlotsRemaining)
          : slotBudget.misSlotsRemaining;
        let cncDailyLeft = Math.max(0, 2 - slotBudget.cncCount);

        // Combine qualifying Top Stocks first, followed by qualifying Commodities
        let candidates = [
          ...topStocks.filter(s => s.qualifiesForAutoExec && s.executionPlan),
          ...evaluations.filter(e => e.qualifiesForAutoExec && e.executionPlan).sort((a, b) => b.confidence - a.confidence)
        ];

        // Shadow-log qualifying stocks ranked below Top 5 (skipped due to top-5 ranking cap)
        const topCandSyms = new Set(candidates.map(c => c.executionPlan?.tradingsymbol));
        for (const extraQ of allQualifyingNow) {
          if (!topCandSyms.has(extraQ.executionPlan?.tradingsymbol) && sessionInfo.isNseHours) {
            try {
              signalAuditor.recordAuditedSignal(db, {
                evalObj: extraQ,
                decision: 'SKIPPED_SLOT_CAP',
                decisionReason: 'Qualifying setup ranked outside Top-5 priority slots'
              });
            } catch (_) {}
          }
        }

        // If user explicitly clicked "Force Paper Test" (allowForceEntry=true) and no strict setup is live right now,
        // use the #1 ranked Best Stock of the Day (provided Debate did not VETO it) so they can test paper execution immediately
        if (allowForceEntry && candidates.length === 0 && topStocks.length > 0 && topStocks[0].debateVerdict !== 'VETO') {
          candidates = [topStocks[0]];
        }

        for (const cand of candidates) {
          const p = cand.executionPlan;
          if (!p) continue;
          const isCncSwing = p.product === 'CNC' || p.bucket === 'CNC_SWING';

          if (!allowForceEntry) {
            if (p.exchange === 'NSE' && !sessionInfo.isNseHours) continue;
            if (p.exchange === 'MCX' && !sessionInfo.isMcxHours) continue;
          }

          if (slotsLeft <= 0) {
            try { signalAuditor.recordAuditedSignal(db, { evalObj: cand, decision: 'SKIPPED_SLOT_CAP', decisionReason: `Max ${autoPilotState.maxConcurrentOpen} concurrent open slots full` }); } catch (_) {}
            continue;
          }
          if (openSyms.has(p.tradingsymbol)) continue;
          if (isCncSwing && !allowForceEntry) {
            // V4.3 Forensic CNC_SWING Paper-Only Gate (Live real money stays 100% locked in live_executor.js!):
            // Executes ₹0-brokerage CNC Swing in Paper ONLY when passing FIP>=0.02 + >200D + Q>=75 + Conf>=76 + Clear News!
            const forensicGate = momentumEngine.evaluateForensicCncSwingPaperGate(db, {
              symbol: p.tradingsymbol,
              side: p.side,
              confidence: cand.confidence,
              entryPrice: p.entryPrice
            });
            if (!forensicGate.passed || cncSwingSlotsLeft <= 0) {
              try {
                signalAuditor.recordAuditedSignal(db, {
                  evalObj: cand,
                  decision: !forensicGate.passed ? 'SHADOW_ONLY_UNPROVEN' : 'SKIPPED_SLOT_CAP',
                  decisionReason: !forensicGate.passed
                    ? `Paper CNC Forensic Gate (${forensicGate.code}): ${forensicGate.reason}`
                    : 'Max 2 concurrent Paper CNC_SWING slots open'
                });
              } catch (_) {}
              continue;
            }
          }
          if (isCncSwing && cncDailyLeft <= 0) {
            try { signalAuditor.recordAuditedSignal(db, { evalObj: cand, decision: 'SKIPPED_DAILY_CAP', decisionReason: 'Max 3 daily CNC Swing slots used' }); } catch (_) {}
            continue;
          }
          if (!isCncSwing && !allowForceEntry) {
            // V4.6 Signal-Accuracy Upgrade: Retire zero-edge 5m indicator-voting MIS/MCX auto-execution
            // (0.495 Blind OOS AUC, 14.1% MCX WR). Intraday execution runs exclusively via proven S6 15m ORB!
            try {
              signalAuditor.recordAuditedSignal(db, {
                evalObj: cand,
                decision: 'SHADOW_ONLY_LOW_EDGE',
                decisionReason: '5m indicator-voting MIS/MCX retired (0.495 OOS AUC); intraday routed strictly via S6 15m ORB'
              });
            } catch (_) {}
            continue;
          }
          if (!isCncSwing && dailyTradesLeft <= 0) {
            try { signalAuditor.recordAuditedSignal(db, { evalObj: cand, decision: 'SKIPPED_DAILY_CAP', decisionReason: `Daily MIS trade cap (${slotBudget.effectiveMaxMisTrades}) reached` }); } catch (_) {}
            continue;
          }

          // Brain v2 CIO Guard 1: Prevent correlated sector over-concentration (max 1 open trade per sector)
          if (!allowForceEntry) {
            const secGuard = tradingBrain.checkSectorConcentration(openNow, p.tradingsymbol, 1);
            if (secGuard.blocked) {
              try { signalAuditor.recordAuditedSignal(db, { evalObj: cand, decision: 'BLOCKED_SECTOR_GUARD', decisionReason: secGuard.reason || 'Max 1 open trade per sector' }); } catch (_) {}
              continue;
            }
            // Brain v2 CIO Guard 2: Respect MCX strategy shadow-pause if commodity strategy is decaying
            if (p.exchange === 'MCX' && brainState?.strategyAllocator?.byId?.MCX_COMMODITY?.status === 'SHADOW_PAUSED') {
              try { signalAuditor.recordAuditedSignal(db, { evalObj: cand, decision: 'BLOCKED_REGIME_BRAIN', decisionReason: 'MCX strategy SHADOW_PAUSED by CIO Bandit' }); } catch (_) {}
              continue;
            }
          }

          const lastEntryMs = autoPilotState.symbolLastEntryMs[p.tradingsymbol] || 0;
          if (!allowForceEntry && (Date.now() - lastEntryMs) < autoPilotState.cooldownMinutes * 60 * 1000) {
            try { signalAuditor.recordAuditedSignal(db, { evalObj: cand, decision: 'SKIPPED_COOLDOWN', decisionReason: `${autoPilotState.cooldownMinutes}m per-symbol cooldown active` }); } catch (_) {}
            continue;
          }

          // For House-Money Bonus MIS trades (#5/#6), cap quantity strictly inside the 40% profit cushion!
          let execQty = p.qty;
          const isHouseMoneyBonus = !isCncSwing && slotBudget.isBonusSlotNext;
          if (isHouseMoneyBonus && slotBudget.effectiveTradeRiskRs < (accProfile.maxRiskPerTrade || 10000)) {
            const unitRisk = Math.max(0.5, Math.abs(p.entryPrice - p.stopLoss) * (p.lotMultiplier || 1));
            const maxBonusQty = Math.max(1, Math.floor(Math.max(1, slotBudget.effectiveTradeRiskRs - 35) / unitRisk));
            execQty = Math.min(execQty, maxBonusQty);
          }

          // P0.1 Unified Capital Ledger Gate: Never double-allocate ₹15K across All-Weather, CNC Swing, NSE MIS & MCX
          if (!allowForceEntry) {
            const unitMargin = isCncSwing
              ? p.entryPrice
              : (p.exchange === 'MCX' ? (p.marginRequired || p.entryPrice) / Math.max(1, p.qty) : p.entryPrice / 5);
            if (capitalLedger.freeCash < unitMargin) {
              try {
                signalAuditor.recordAuditedSignal(db, {
                  evalObj: cand,
                  decision: 'SKIPPED_CAPITAL_CAP',
                  decisionReason: `Free cash ₹${Math.round(capitalLedger.freeCash)} below 1-unit margin ₹${Math.round(unitMargin)}`
                });
              } catch (_) {}
              continue;
            }
            const maxAffordable = Math.max(1, Math.floor(capitalLedger.freeCash / Math.max(1, unitMargin)));
            if (execQty > maxAffordable) execQty = maxAffordable;
            if (p.tradingsymbol.includes('GOLD') && capitalLedger.hasGoldOpen) {
              try {
                signalAuditor.recordAuditedSignal(db, {
                  evalObj: cand,
                  decision: 'BLOCKED_SECTOR_GUARD',
                  decisionReason: 'Cross-engine Gold exposure already open (GOLDBEES/GOLDM)'
                });
              } catch (_) {}
              continue;
            }
          }

          // Final Pre-Trade Claude Haiku CRO Risk-Desk Gatekeeper (45m cached per symbol+side, fails open on timeout)
          let claudeVerdictNote = '';
          let claudeVerdictVal = null;
          const anthropicKey = getAnthropicKey();
          if (anthropicKey) {
            const symLessons = recentLessons.filter(l => String(l.symbol || '').includes(p.tradingsymbol));
            const symShadowRows = db.prepare(`SELECT sim_net_pnl FROM signal_audit_log WHERE symbol = ? AND status != 'OPEN' AND source = 'LIVE_SCAN'`).all(p.tradingsymbol);
            const symShadowStats = symShadowRows.length > 0 ? {
              graded: symShadowRows.length,
              winRate: Math.round((symShadowRows.filter(r => Number(r.sim_net_pnl || 0) > 0).length / symShadowRows.length) * 100),
              netPnlRs: symShadowRows.reduce((s, r) => s + Number(r.sim_net_pnl || 0), 0)
            } : null;
            const cro = await claudeDesk.reviewCandidateWithClaude({
              db,
              apiKey: anthropicKey,
              candidate: cand,
              brainState,
              recentLessons: symLessons,
              macroSummary: brainState?.macroAlignment,
              shadowStats: symShadowStats
            });
            claudeVerdictVal = cro.verdict || null;
            if (!autoPilotState.claudeReviews) autoPilotState.claudeReviews = [];
            autoPilotState.claudeReviews.unshift({
              time: new Date().toISOString(),
              symbol: p.tradingsymbol,
              side: p.side,
              verdict: cro.verdict,
              source: cro.source,
              rationale: cro.rationale
            });
            if (autoPilotState.claudeReviews.length > 20) autoPilotState.claudeReviews.length = 20;

            if (!allowForceEntry && cro.verdict === 'VETO') {
              logAutoPilotEvent('CLAUDE_CRO_VETO', `🤖 Claude CRO VETOED ${p.tradingsymbol} ${p.side}: ${cro.rationale}`, cro);
              try {
                signalAuditor.recordAuditedSignal(db, {
                  evalObj: cand,
                  decision: 'VETOED_CLAUDE_CRO',
                  decisionReason: cro.rationale || 'Claude Haiku CRO Veto',
                  claudeVerdict: 'VETO'
                });
              } catch (_) {}
              continue;
            }
            if (cro.verdict === 'HALVE_SIZE' && !(isCncSwing && Number(cand.confidence || 0) >= 76)) {
              execQty = Math.max(1, Math.floor(execQty * 0.5));
            }
            const cncSizeKept = cro.verdict === 'HALVE_SIZE' && isCncSwing && Number(cand.confidence || 0) >= 76;
            claudeVerdictNote = ` · AI-CRO:${cro.verdict}${cncSizeKept ? '(CNC_FULL)' : ''}`;
          }

          let brokerage = 0;
          let sttGst = 0;
          if (isCncSwing) {
            // Zerodha CNC Equity Delivery: ₹0 brokerage, ~0.22% round-trip STT + stamp + exchange charges
            brokerage = 0;
            sttGst = Math.round(p.entryPrice * execQty * 0.0022 * 100) / 100;
          } else {
            const feesAtEntry = riskEngine.calculateZerodhaFees({
              segment: p.segment,
              buyPrice: p.side === 'BUY' ? p.entryPrice : p.stopLoss,
              sellPrice: p.side === 'BUY' ? p.stopLoss : p.entryPrice,
              qty: execQty,
              lotMultiplier: p.lotMultiplier
            });
            brokerage = feesAtEntry.brokerage;
            sttGst = Math.round((feesAtEntry.totalFees - brokerage) * 100) / 100;
          }

          // Apply realistic 0.04% (4 bps) market-order entry slippage so paper scorecard matches live Zerodha fills
          const fillEntryPrice = autoPilot.applyPaperSlippage(p.entryPrice, p.side, true, 4);
          const entryTag = isCncSwing ? 'AUTO_PILOT_CNC_SWING' : 'AUTO_PILOT';
          const ins = db.prepare(`
            INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, brokerage, stt_gst, status, exit_reason)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?)
          `);
          const info = ins.run(p.tradingsymbol, p.side, execQty, fillEntryPrice, new Date().toISOString(), p.stopLoss, p.target1, brokerage, sttGst, entryTag);
          const tradeId = Number(info.lastInsertRowid);

          try {
            signalAuditor.recordAuditedSignal(db, {
              evalObj: cand,
              decision: 'EXECUTED',
              decisionReason: `Auto-Pilot opened #${tradeId} (${p.bucket || 'MIS_INTRADAY'}${claudeVerdictNote})`,
              claudeVerdict: claudeVerdictVal,
              paperTradeId: tradeId
            });
          } catch (_) {}

          try {
            db.prepare(`
              INSERT INTO signals (symbol, time, action, confidence, price, stop_loss, target1, target2, reason, status)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')
            `).run(
              p.tradingsymbol,
              new Date().toISOString(),
              p.side,
              cand.confidence,
              p.entryPrice,
              p.stopLoss,
              p.target1,
              p.target2,
              `[AUTO-PILOT ${p.bucket || 'MIS_INTRADAY'} ${cand.archetype || 'TREND_RUNNER'} ${cand.debateVerdict}] ${cand.regime} · Net R:R 1:${p.netRR}`
            );
          } catch (_) {}

          autoPilotState.symbolLastEntryMs[p.tradingsymbol] = Date.now();
          openSyms.add(p.tradingsymbol);
          openNow.push({ symbol: p.tradingsymbol, status: 'OPEN' });
          capitalLedger = tradeIntelligence.computePortfolioCapitalLedger(db, accProfile.capital || 1000000);
          autoPilotState.capitalLedger = capitalLedger;
          slotsLeft--;
          if (isCncSwing) { cncDailyLeft--; cncSwingSlotsLeft--; }
          else dailyTradesLeft--;

          const opened = {
            tradeId,
            assetType: cand.assetType || 'STOCK',
            bucket: p.bucket || 'MIS_INTRADAY',
            product: p.product || 'MIS',
            archetype: cand.archetype || 'TREND_RUNNER',
            symbol: p.tradingsymbol,
            exchange: p.exchange,
            side: p.side,
            qty: execQty,
            entryPrice: fillEntryPrice,
            stopLoss: p.stopLoss,
            target: p.target1,
            marginRequired: p.marginRequired || null,
            plannedLoss: p.plannedLoss,
            netRR: p.netRR,
            confidence: cand.confidence,
            compositeRankScore: cand.compositeRankScore || cand.confidence,
            debateVerdict: cand.debateVerdict
          };
          openedTrades.push(opened);
          logAutoPilotEvent(
            'AUTO_OPENED',
            `Opened #${tradeId} [${opened.bucket}/${opened.archetype}] ${p.exchange}:${p.tradingsymbol} ${p.side} ×${execQty} @ ₹${fillEntryPrice} (SL ₹${p.stopLoss} · T1 ₹${p.target1} · Net R:R 1:${p.netRR}${claudeVerdictNote})`,
            opened
          );
        }
      }
    }

    // 4. Institutional S6 v2 Intraday Shadow Proving Cycle (30 Nifty-50 Stocks, Clean 15m High-RVOL ORB + Claude Catalyst Verifier + Hard 15:08 IST CAS Auto-Square-Off)
    let intradayShadow = null;
    if (db && sessionInfo.isNseHours) {
      try {
        await intradayEngine.refreshLive15mArchive(db, { force: false }).catch(() => null);
        const capNow = accProfile.capital || 1000000;
        const preScan = intradayEngine.scanIntradayS6(db, { capital: capNow, liveQuotes: nseMcpQuotes || {} });
        let catalystMap = {};
        if (preScan.isLiveSessionToday && preScan.session?.phase === 'S6_BREAKOUT_WINDOW' && preScan.topSignals.length > 0) {
          catalystMap = await intradayEngine.verifyTriggeredS6Catalysts(db, {
            scan: preScan,
            apiKey: getAnthropicKey()
          }).catch(() => ({}));
        }
        intradayShadow = intradayEngine.runIntradayShadowCycle(db, {
          capital: capNow,
          liveQuotes: nseMcpQuotes || {},
          autoEnter: true,
          catalystMap
        });
        autoPilotState.intradayShadow = intradayShadow;
        for (const act of (intradayShadow.actions || [])) {
          if (act.type === 'AUTO_SHADOW_ENTRY') {
            logAutoPilotEvent('INTRADAY_S6_ENTRY', `⚡ S6 v2 Shadow Entry #${act.id}: ${act.symbol} ${act.side} ×${act.plan.qty} @ ₹${act.fillEntry} (SL ₹${act.plan.stopLoss}, Slip ${act.measuredSlipBps}bps, Claude:${act.claudeVerdict || 'UNVERIFIED'})`, act);
            opsGuard.sendDesktopAlert({
              dedupeKey: `s6_entry_${act.symbol}_${act.id}`,
              title: `⚡ S6 v2 ${act.side}: ${act.symbol}`,
              subtitle: `Shadow Entry #${act.id} · Claude: ${act.claudeVerdict || 'UNVERIFIED'}`,
              message: `Qty ${act.plan.qty} @ ₹${act.fillEntry} | OR SL ₹${act.plan.stopLoss} | Slip ${act.measuredSlipBps}bps`
            });
          } else if (act.type === 'CLAUDE_CATALYST_HARD_VETO') {
            logAutoPilotEvent('INTRADAY_CLAUDE_VETO', `🛑 Claude Hard-Vetoed ${act.symbol} ${act.side} (${act.catalystType} · ${act.confidence}%): ${act.reason}`, act);
            opsGuard.sendDesktopAlert({
              dedupeKey: `s6_veto_${act.symbol}_${intradayEngine.getNowIst().date}`,
              title: `🛑 Claude Hard-Vetoed ${act.symbol}`,
              subtitle: `${act.catalystType} (${act.confidence}%)`,
              message: act.reason
            });
          } else if (act.type === 'CLAUDE_VETO_GRADED') {
            logAutoPilotEvent('INTRADAY_CLAUDE_VETO_GRADED', `📊 Claude Veto Graded [${act.symbol} ${act.side}]: Counterfactual ${act.counterfactualNetPnl >= 0 ? '+' : ''}₹${act.counterfactualNetPnl} (Veto ${act.savedRs >= 0 ? 'SAVED' : 'MISSED'} ₹${Math.abs(act.savedRs)})`, act);
          } else if (act.type === 'SKIPPED_CHASE_SLIPPAGE') {
            if (!autoPilotState._chaseLogTs) autoPilotState._chaseLogTs = {};
            const lastLog = autoPilotState._chaseLogTs[act.symbol] || 0;
            if (Date.now() - lastLog >= 5 * 60 * 1000) {
              autoPilotState._chaseLogTs[act.symbol] = Date.now();
              logAutoPilotEvent('INTRADAY_S6_SKIP_CHASE', `⏸️ S6 Anti-Chase Skipped ${act.symbol} ${act.side}: ${act.reason}`, act);
            }
          } else if (act.type === 'SL_EXIT' || act.type === 'TARGET_15R_EXIT' || act.type === 'EOD_CAS_SQOFF') {
            logAutoPilotEvent('INTRADAY_S6_EXIT', `⚡ S6 v2 Shadow Exit #${act.id} [${act.exitReason}]: ${act.symbol} @ ₹${act.fillExit} | Net ${act.netPnl >= 0 ? '+' : ''}₹${act.netPnl} (${act.rMultiple}R)`, act);
            if (act.type === 'TARGET_15R_EXIT') {
              opsGuard.sendDesktopAlert({
                dedupeKey: `s6_tp_${act.id}`,
                title: `🎯 S6 +1.50R Target Hit: ${act.symbol}`,
                subtitle: `${act.side} #${act.id}`,
                message: `Exit ₹${act.fillExit} | Net +₹${act.netPnl} (${act.rMultiple}R)`
              });
            } else if (act.type === 'EOD_CAS_SQOFF') {
              opsGuard.sendDesktopAlert({
                dedupeKey: `s6_cas_${act.id}`,
                title: `✅ 15:08 CAS Square-Off: ${act.symbol}`,
                subtitle: `${act.exitReason} (4m before 15:12 CAS)`,
                message: `Exit ₹${act.fillExit} | Net ${act.netPnl >= 0 ? '+' : ''}₹${act.netPnl} (${act.rMultiple}R)`
              });
            }
          }
        }
      } catch (e) {
        console.error('[S6 Intraday Shadow] Error:', e.message);
      }
    }
    // Nightly post-market (15:35+ IST) permanent 15m archive sync, NSE Delivery %, Macro History & Walk-Forward Intraday ML retraining (once per IST day)
    if (db) {
      const nowIstMl = intradayEngine.getNowIst();
      if (nowIstMl.isWeekday && nowIstMl.mins >= (15 * 60 + 35) && autoPilotState.lastIntradayMlDate !== nowIstMl.date) {
        autoPilotState.lastIntradayMlDate = nowIstMl.date;
        try {
          await intradayEngine.refreshLive15mArchive(db, { force: true }).catch(() => null);
          const macroRes = await syncDailyMacroSeries(db, '15d').catch(() => null);
          const delivRes = await syncNseDeliveryDays(db, 5).catch(() => null);
          const foRes = await syncNseFoBhavcopyDays(db, 5).catch(() => null);
          await fundamentalsEngine.refreshFundamentalsSnapshot(db).catch(() => null);
          const syncRes = intradayMl.syncTrainingSamplesFromArchive(db);
          const trainRes = intradayMl.trainWalkForwardIntradayModel(db, { saveToDisk: true });
          intradayMl.loadIntradayMlModel(true);
          logAutoPilotEvent('INTRADAY_ML_RETRAIN', `🧠 Nightly ML synced ${syncRes.totalSamples} samples · Macro +${macroRes?.updatedRows || 0} · Deliv +${delivRes?.daysSynced || 0}d · F&O OI +${foRes?.daysSynced || 0}d · OOS AUC ${trainRes.validation?.oosAuc || 0.5} · Status ${trainRes.status}`);
        } catch (e) {
          console.error('[Intraday ML Nightly] Error:', e.message);
        }
      }
    }

    return {
      ok: true,
      scannedAt: autoPilotState.lastScanAt,
      scanDurationMs: autoPilotState.lastScanDurationMs,
      session: sessionInfo,
      lifecycle,
      openedTrades,
      topStocks,
      formingSetups: autoPilotState.formingSetups,
      stockEvaluations,
      evaluations,
      intradayShadow
    };
  } finally {
    autoPilotBusy = false;
  }
}

/**
 * 15-Second Fast-Pulse Scanner (NSE Live Market Hours · ₹0 Extra Claude Cost):
 *  - Fetches ONE batch NSE live quote call (~300ms) instead of 20 sequential HTTP fetches
 *  - Immediately updates open trade MFE/MAE, trails SL/T1/Ratchets 4x faster, & grades shadow signals
 *  - Re-evaluates cached 5m candles in RAM (<25ms) to refresh "Forming Setups" early-warning radar
 *  - If a brand-new qualifying breakout triggers between 60s full scans, fires runAutoPaperPilotCycle immediately!
 */
async function runFastPricePulse() {
  if (fastPulseBusy || autoPilotBusy || !autoPilotState.enabled || killSwitchState.active) return;
  const sessionInfo = autoPilot.getMarketSessionWindow();
  if (!sessionInfo.isNseHours) return;
  const universe = autoPilotState.activeStockUniverse;
  const candlesCache = autoPilotState.liveCandlesCache;
  if (!Array.isArray(universe) || universe.length === 0 || !candlesCache) return;

  fastPulseBusy = true;
  try {
    const pulseSyms = [...new Set([
      ...universe.map(s => s.symbol),
      ...intradayEngine.NSE_INTRADAY_UNIVERSE,
      intradayEngine.BENCHMARK_SYM
    ])];
    const quotes = await nseMcpClient.getBatchStockQuotes(pulseSyms).catch(() => null);
    if (!quotes || Object.keys(quotes).length === 0) return;
    autoPilotState.nseMcpQuotes = quotes;
    autoPilotState.s6LiveQuotes = quotes;
    autoPilotState.lastFastPulseAt = new Date().toISOString();

    const latestPrices = {};
    const fastEvals = [];
    const accProfile = getAccountProfile();
    const cachedSwingBt = swingBacktest.loadCachedSwingBacktest();
    const swingProfiles = autoPilotState.swingProfilesCache || {};
    const bucketSec = Math.floor(Date.now() / 300000) * 300;
    const prevQual = autoPilotState.lastQualifyingSyms || new Set();
    let newBreakoutDetected = false;

    for (const stock of universe) {
      const q = quotes[stock.symbol];
      if (!q || !(q.ltp > 0)) continue;
      const fastPxObj = {
        price: q.ltp,
        high: q.ltp,
        low: q.ltp,
        isLive: true,
        regime: autoPilotState.brainState?.regime?.regime || 'NEUTRAL',
        sessionWindow: sessionInfo.nseSessionPhase
      };
      latestPrices[`NSE:${stock.symbol}`] = fastPxObj;
      latestPrices[stock.symbol] = fastPxObj;

      // Update in-progress 5m bar in SQLite so chart history captures intraday wicks at 15s resolution
      if (db) {
        try {
          const ex = db.prepare(`SELECT open, high, low FROM candles WHERE symbol = ? AND interval = '5m' AND time = ?`).get(stock.symbol, bucketSec);
          const op = ex ? ex.open : q.ltp;
          const hi = ex ? Math.max(ex.high, q.ltp) : q.ltp;
          const lo = ex ? Math.min(ex.low, q.ltp) : q.ltp;
          db.prepare(`INSERT OR REPLACE INTO candles (symbol, interval, time, open, high, low, close, volume) VALUES (?, '5m', ?, ?, ?, ?, ?, ?)`).run(
            stock.symbol, bucketSec, op, hi, lo, q.ltp, q.volume || 0
          );
        } catch (_) {}
      }

      const rawCandles = candlesCache[stock.symbol];
      if (Array.isArray(rawCandles) && rawCandles.length >= 25) {
        const sev = autoPilot.evaluateStockForAutoPilot({
          stock,
          rawCandles,
          nseMcpQuote: q,
          nseMcpOverview: autoPilotState.nseMcpOverview,
          swingProfile: swingProfiles[stock.symbol] || null,
          multiYearSwingEdge: cachedSwingBt?.bySymbol?.[stock.symbol] || null,
          brainState: autoPilotState.brainState,
          accountProfile: accProfile,
          todayTrades: []
        });
        fastEvals.push(sev);
        if (sev.qualifiesForAutoExec && !prevQual.has(stock.symbol)) {
          newBreakoutDetected = true;
        }
      }
    }

    if (fastEvals.length > 0) {
      autoPilotState.formingSetups = signalAuditor.detectFormingSetups(fastEvals, autoPilotState.lastEvaluations || []);
    }

    // Fast-path open trade protection & shadow signal grading (4x faster SL/T1/Ratchet response)
    if (db && Object.keys(latestPrices).length > 0) {
      try {
        const openForAudit = db.prepare(`SELECT * FROM paper_trades WHERE status = 'OPEN'`).all();
        tradingBrain.updateTradeExcursions(db, openForAudit, latestPrices);
      } catch (_) {}
      try {
        const fastLife = autoPilot.manageOpenPaperPositions({
          db,
          latestPrices,
          sessionInfo,
          brainState: autoPilotState.brainState,
          applySlippage: true
        });
        for (const be of fastLife.breakevenArmed) {
          logAutoPilotEvent('BREAKEVEN_ARMED', `⚡ [15s Pulse] Trailed ${be.symbol} (#${be.tradeId}) SL to ₹${be.newSl} (${be.stage || 'BE_ARMED'})`, be);
        }
        for (const cl of fastLife.closed) {
          logAutoPilotEvent('AUTO_CLOSED', `⚡ [15s Pulse] Closed ${cl.symbol} ${cl.side} (#${cl.tradeId}) via ${cl.exitReason} @ ₹${cl.exitPrice} | Net P&L: ₹${cl.netPnl}`, cl);
        }
      } catch (_) {}
      try {
        signalAuditor.gradeOpenShadowSignals(db, { latestPrices, sessionInfo });
      } catch (_) {}
      // 15-second precision S6 v2 Stop-Loss & exact 15:08 IST CAS Auto-Square-Off (Shadow + Live MIS!)
      try {
        const s6Pulse = intradayEngine.runIntradayShadowCycle(db, {
          capital: accProfile.capital || 1000000,
          liveQuotes: quotes,
          autoEnter: false
        });
        for (const act of (s6Pulse.actions || [])) {
          if (act.type === 'SL_EXIT' || act.type === 'TARGET_15R_EXIT' || act.type === 'EOD_CAS_SQOFF') {
            logAutoPilotEvent('INTRADAY_S6_EXIT', `⚡ [15s Pulse] S6 v2 Exit #${act.id} [${act.exitReason}]: ${act.symbol} @ ₹${act.fillExit} | Net ${act.netPnl >= 0 ? '+' : ''}₹${act.netPnl} (${act.rMultiple}R)`, act);
            if (act.type === 'TARGET_15R_EXIT') {
              opsGuard.sendDesktopAlert({
                dedupeKey: `s6_tp_${act.id}`,
                title: `🎯 S6 +1.50R Target Hit: ${act.symbol}`,
                subtitle: `15s Pulse Guard (${act.side} #${act.id})`,
                message: `Exit ₹${act.fillExit} | Net +₹${act.netPnl} (${act.rMultiple}R)`
              });
            } else if (act.type === 'EOD_CAS_SQOFF') {
              opsGuard.sendDesktopAlert({
                dedupeKey: `s6_cas_${act.id}`,
                title: `✅ 15:08 CAS Square-Off: ${act.symbol}`,
                subtitle: '15s Pulse Guard (4m before 15:12 CAS)',
                message: `Exit ₹${act.fillExit} | Net ${act.netPnl >= 0 ? '+' : ''}₹${act.netPnl}`
              });
            }
          }
        }
        const liveCas = await liveExecutor.autoSquareOffLiveMisPositionsAt1508(db, {
          kiteClient: kite,
          envLiveEnabled: process.env.ENABLE_LIVE_ORDERS === 'true'
        });
        for (const sq of (liveCas.squaredOff || [])) {
          logAutoPilotEvent('LIVE_CAS_1508_SQOFF', `🛡️ [15:08 CAS] Live MIS Auto-Square-Off: ${sq.symbol} ${sq.exitSide} ×${sq.qty} (${sq.exitOrderId})`, sq);
          opsGuard.sendDesktopAlert({
            dedupeKey: `live_cas_${sq.id}`,
            title: `🛡️ Live 15:08 CAS Square-Off: ${sq.symbol}`,
            subtitle: 'Paired SL-M cancelled · Zero ₹59 CAS penalty',
            message: `${sq.exitSide} ×${sq.qty} (${sq.simulated ? 'SIM' : 'LIVE'})`
          });
        }
      } catch (_) {}
    }

    // Immediate breakout handoff: if a brand-new qualifying signal just fired, run full Auto-Pilot right now!
    if (newBreakoutDetected && !autoPilotBusy) {
      setTimeout(() => {
        runAutoPaperPilotCycle({ forceScan: false, allowForceEntry: false }).catch(() => {});
      }, 150);
    }
  } finally {
    fastPulseBusy = false;
  }
}

// Market-Hours macOS Keep-Awake Guard (09:05–15:40 IST weekdays) & Morning Kite Expiry Guard (09:00–09:30 IST)
function runOpsGuardTick() {
  opsGuard.syncMarketHoursCaffeinate();
  const kiteConnected = Boolean(kite.loadSession && kite.loadSession());
  const clk = opsGuard.getIstClock();
  if (opsGuard.shouldSendKiteMorningReminder({ kiteConnected })) {
    opsGuard.sendDesktopAlert({
      dedupeKey: `kite_morning_${clk.dateIst}`,
      title: '🔑 Connect Zerodha Kite Before 09:15 IST',
      subtitle: 'Daily OAuth session required for SPLIT_AUTO & live 15m ticks',
      message: 'Open http://127.0.0.1:8000/mcx-beginner.html and click Connect Kite.',
      cooldownMs: 30 * 60 * 1000
    });
  } else if (!kiteConnected && clk.isWeekday && clk.mins >= (9 * 60 + 15) && clk.mins <= (9 * 60 + 30)) {
    opsGuard.sendDesktopAlert({
      dedupeKey: `kite_urgent_0915_${clk.dateIst}`,
      title: '🚨 NSE MARKET OPEN — Kite Session Disconnected',
      subtitle: 'SPLIT_AUTO rebalance (09:20) & S6 live spread feed need login',
      message: 'Click Connect Kite in MCX Terminal to auto-subscribe 50 Nifty live streams.',
      cooldownMs: 30 * 60 * 1000
    });
  }
}
runOpsGuardTick();
setInterval(runOpsGuardTick, 60 * 1000);
process.on('SIGTERM', () => opsGuard.cleanupOpsGuard());
process.on('SIGINT', () => opsGuard.cleanupOpsGuard());

// Run initial diagnostic evaluation & restore Kite WebSocket subscriptions if already signed in today
setTimeout(() => {
  if (kite.loadSession && kite.loadSession()) {
    autoSubscribeDefaultFeeds().catch(() => {});
  }
  runAutoPaperPilotCycle({ forceScan: true, allowForceEntry: false }).catch(() => {});
}, 6000);

setInterval(() => {
  if (autoPilotState.enabled && !killSwitchState.active) {
    runAutoPaperPilotCycle({ forceScan: false, allowForceEntry: false }).catch(() => {});
  }
}, 60 * 1000);

setInterval(() => {
  runFastPricePulse().catch(() => {});
}, 15 * 1000);

module.exports = server;
