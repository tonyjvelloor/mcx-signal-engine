/**
 * Institutional Live Execution & 9-Point Pre-Flight Engine (shared/live_executor.js)
 * ---------------------------------------------------------------------------------
 * Bridges the 6.2-year proven All-Weather v2 Dual-Trend ETF Core to real Zerodha
 * Kite Connect orders with strict production safeguards:
 *  1. Proven-Bucket Allowlist (blocks unproven MIS_INTRADAY & CNC_SWING from real ₹)
 *  2. Live Zerodha Margin + Holdings + Positions + Open-Orders Reconciliation
 *  3. SQLite Idempotency Key (mathematically prevents duplicate buys on retry/restart)
 *  4. Marketable LIMIT Orders (LTP ±0.15% collar, exact exchange tick rounding)
 *  5. Automatic Sorted Two-Leg GTT OCO Protection on CNC BUY fills
 *  6. Modes: PAPER (simulate only) | SEMI_AUTO (1-click human confirm) | AUTO_LIVE
 */

'use strict';

const crypto = require('crypto');
const kite = require('../kite');
const allWeatherEngine = require('./all_weather_engine');
const fundamentalsEngine = require('./fundamentals_engine');
const mlBrain = require('./ml_brain');
const taxOptimizer = require('./tax_optimizer');
const intradayEngine = require('./intraday_engine');

const PROVEN_ETF_AUTO_BUCKETS = new Set(['ALL_WEATHER_NIFTY', 'ALL_WEATHER_GOLD', 'ALL_WEATHER_LIQUID']);
// 16-Year Blind-OOS-Proven Dual-Momentum V4.1 bucket — ALWAYS requires explicit 1-click user confirmation (never unattended auto-fire!)
const PROVEN_MANUAL_CONFIRM_BUCKETS = new Set(['DUAL_MOMENTUM_V4']);

/**
 * Dynamic Capital-Tier Auto-Scaling (Upgrade #5):
 *   - Removes the static ₹9,000 ceiling as net equity compounds!
 *   - Core ETF cap: max(configured floor ₹9,000, 60% of Net Equity) so core NIFTYBEES/GOLDBEES/LIQUIDBEES never throttle
 *   - Single-stock satellite cap: max(₹5,000, 15% of Net Equity)
 *   - Auto-tracks Tier 1 (<₹75K ETFs) -> Tier 2 (>=₹75K G1 Alpha-LowVol Stocks + >=₹1L MCX Mini) -> Tier 3 (>=₹3L Collateral Spreads)
 */
function computeDynamicOrderCap(netEquityRs = 15000, cfg = {}, { isCoreEtf = true } = {}) {
  const eq = Math.max(15000, Number(netEquityRs || 15000));
  const baseFloor = Math.max(9000, Number(cfg.maxOrderNotionalRs || 9000));
  if (isCoreEtf) {
    return Math.max(baseFloor, Math.round(eq * 0.60));
  }
  return Math.max(5000, Math.round(eq * 0.15));
}

const MCX_MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const MCX_EXPIRY_SPECS = {
  GOLDM:     { expiryDay: 5,  cycle: 'all' },                // 5th of every month (tender starts ~T-5)
  GOLD:      { expiryDay: 5,  cycle: [1, 3, 5, 7, 9, 11] },  // 5th of bi-monthly contract months
  GOLDPETAL: { expiryDay: 28, cycle: 'all' },                // Last business day of month
  CRUDEOILM: { expiryDay: 19, cycle: 'all' },                // ~19th of every month
  CRUDEOIL:  { expiryDay: 19, cycle: 'all' },
  NATGASM:   { expiryDay: 25, cycle: 'all' },                // ~25th of every month
  NATGAS:    { expiryDay: 25, cycle: 'all' },
  SILVERM:   { expiryDay: 28, cycle: [1, 3, 5, 7, 10] },     // Last business day of Feb/Apr/Jun/Aug/Nov
  SILVERMIC: { expiryDay: 28, cycle: [1, 3, 5, 7, 10] },
  SILVER:    { expiryDay: 5,  cycle: [2, 4, 6, 8, 11] }      // 5th of Mar/May/Jul/Sep/Dec
};

function countWeekdaysBetween(fromUtcDate, toUtcDate) {
  const start = new Date(Date.UTC(fromUtcDate.getUTCFullYear(), fromUtcDate.getUTCMonth(), fromUtcDate.getUTCDate()));
  const end = new Date(Date.UTC(toUtcDate.getUTCFullYear(), toUtcDate.getUTCMonth(), toUtcDate.getUTCDate()));
  if (end <= start) return 0;
  let count = 0;
  const cur = new Date(start.getTime());
  while (cur < end) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const dow = cur.getUTCDay();
    if (dow !== 0 && dow !== 6) count++;
  }
  return count;
}

/**
 * Hard T-6 Trading-Day MCX Tender-Period Expiry & Rollover Guard:
 * Prevents entering any MCX futures contract within 6 trading days of expiry (where MCX hikes
 * tender-period margins 20–50% & imposes physical delivery penalties) and returns the exact
 * next valid rollover contract symbol. Always allows closing an expiring open position!
 */
function checkMcxExpiryRolloverGuard(symbol, exchange = 'NSE', {
  nowDate = new Date(),
  isClosingPosition = false,
  rollBufferTradingDays = 6
} = {}) {
  const ex = String(exchange || 'NSE').toUpperCase();
  const sym = String(symbol || '').toUpperCase().trim();
  if (ex !== 'MCX') {
    return { blocked: false, isMcx: false, rolloverRequired: false, symbol: sym };
  }
  const m = sym.match(/^([A-Z]+?)(\d{2})([A-Z]{3})FUT$/);
  if (!m) {
    return {
      blocked: !isClosingPosition,
      isMcx: true,
      code: 'MCX_CONTRACT_SYMBOL_UNPARSED',
      rolloverRequired: true,
      symbol: sym,
      reason: `MCX symbol ${sym} must specify explicit futures expiry (e.g., CRUDEOILM26DECFUT) for T-${rollBufferTradingDays} tender guard.`
    };
  }
  const base = m[1];
  const yr = 2000 + Number(m[2]);
  const moIdx = MCX_MONTHS.indexOf(m[3]);
  const spec = MCX_EXPIRY_SPECS[base];
  if (moIdx < 0 || !spec) {
    return { blocked: false, isMcx: true, rolloverRequired: false, symbol: sym };
  }

  // Approximate expiry date (last weekday <= expiryDay, or last weekday of month for day=28+)
  let expDate;
  if (spec.expiryDay >= 28) {
    expDate = new Date(Date.UTC(yr, moIdx + 1, 0)); // last calendar day of contract month
  } else {
    expDate = new Date(Date.UTC(yr, moIdx, spec.expiryDay));
  }
  while (expDate.getUTCDay() === 0 || expDate.getUTCDay() === 6) {
    expDate.setUTCDate(expDate.getUTCDate() - 1);
  }

  const istNow = new Date(nowDate.getTime() + 5.5 * 3600000);
  const todayUtc = new Date(Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()));
  const tradingDaysLeft = countWeekdaysBetween(todayUtc, expDate);
  const inTenderWindow = tradingDaysLeft <= rollBufferTradingDays;

  // Compute next valid rollover contract
  let nextMo = moIdx + 1;
  let nextYr = yr;
  if (nextMo > 11) { nextMo = 0; nextYr++; }
  if (Array.isArray(spec.cycle)) {
    while (!spec.cycle.includes(nextMo)) {
      nextMo++;
      if (nextMo > 11) { nextMo = 0; nextYr++; }
    }
  }
  const nextContractSymbol = `${base}${String(nextYr).slice(-2)}${MCX_MONTHS[nextMo]}FUT`;
  const expiryDateStr = expDate.toISOString().slice(0, 10);

  if (inTenderWindow && !isClosingPosition) {
    return {
      blocked: true,
      isMcx: true,
      code: 'MCX_TENDER_ROLLOVER_BLOCK',
      rolloverRequired: true,
      symbol: sym,
      expiryDate: expiryDateStr,
      tradingDaysLeft,
      nextContractSymbol,
      reason: `MCX T-${rollBufferTradingDays} Tender Guard: ${sym} expires ${expiryDateStr} (${tradingDaysLeft} trading day(s) left). Blocking new entry to prevent tender-period margin hikes — roll to ${nextContractSymbol}.`
    };
  }
  return {
    blocked: false,
    isMcx: true,
    rolloverRequired: inTenderWindow,
    symbol: sym,
    expiryDate: expiryDateStr,
    tradingDaysLeft,
    nextContractSymbol,
    reason: inTenderWindow
      ? `Closing expiring ${sym} (${tradingDaysLeft}d to ${expiryDateStr}) allowed — roll next leg into ${nextContractSymbol}.`
      : `OK: ${sym} has ${tradingDaysLeft} trading days until ${expiryDateStr} (> T-${rollBufferTradingDays} buffer).`
  };
}

function evaluateCapitalTierUnlocks(netEquityRs = 15000, {
  freeCashRs = null,
  liquidBeesCollateralRs = null,
  nonCashCollateralRs = null,
  requiredSpreadMarginRs = 0
} = {}) {
  const eq = Math.max(0, Number(netEquityRs || 0));
  const tier2StocksUnlocked = eq >= 75000;
  const tier2McxUnlocked = eq >= 100000;
  const tier3EquityQualified = eq >= 300000;

  // Enforce strict 55% Cash+LIQUIDBEES buffer (5% above SEBI 50% floor) against Zerodha 0.035%/day + 18% GST overnight interest!
  let tier3SpreadBuffer = null;
  let tier3CollateralUnlocked = tier3EquityQualified;
  if (requiredSpreadMarginRs > 0 && (freeCashRs != null || liquidBeesCollateralRs != null)) {
    const zerodhaSync = require('./zerodha_sync');
    tier3SpreadBuffer = zerodhaSync.checkTier3SpreadMarginBuffer({
      freeCashRs: Number(freeCashRs || 0),
      liquidBeesCollateralRs: Number(liquidBeesCollateralRs || 0),
      nonCashCollateralRs: Number(nonCashCollateralRs || 0),
      requiredMarginRs: Number(requiredSpreadMarginRs || 0),
      minCashRatio: 0.55
    });
    tier3CollateralUnlocked = tier3EquityQualified && tier3SpreadBuffer.allowed;
  }

  const currentTier = tier3CollateralUnlocked
    ? 'TIER_3_COLLATERAL_SPREADS'
    : (tier2StocksUnlocked ? 'TIER_2_HYBRID_ALPHA_MCX' : 'TIER_1_PROVEN_ETF_CORE');
  return {
    netEquityRs: Math.round(eq),
    currentTier,
    effectiveCoreEtfCapRs: computeDynamicOrderCap(eq, {}, { isCoreEtf: true }),
    effectiveSingleStockCapRs: computeDynamicOrderCap(eq, {}, { isCoreEtf: false }),
    tier2StocksUnlocked,
    tier2McxUnlocked,
    tier3EquityQualified,
    tier3CollateralUnlocked,
    tier3SpreadBuffer,
    nextUnlockHint: !tier2StocksUnlocked
      ? `At ₹75,000 equity: auto-unlocks 25% G1 Alpha-LowVol Quality Stocks (1.83x Blind OOS PF)`
      : (!tier2McxUnlocked
          ? `At ₹1,00,000 equity: auto-unlocks 20% MCX Mini Trend Sleeve (2.16 OOS Calmar, -0.029 corr, T-6 tender rollover guard)`
          : (!tier3EquityQualified
              ? `At ₹3,00,000 equity: auto-unlocks Zerodha ETF Collateral Pledging + Defined-Risk Credit Spreads (requires ≥55% Cash+LIQUIDBEES buffer)`
              : (tier3SpreadBuffer && !tier3SpreadBuffer.allowed
                  ? tier3SpreadBuffer.reason
                  : `All 3 Institutional Capital Velocity Tiers UNLOCKED (≥55% Cash+LIQUIDBEES buffer verified)!`)))
  };
}
const { getKolkataTime, isNseTradingDay } = require('./nse_holidays');

// Empirically proven 6.2-year ETF core ONLY (p=0.0002, 9.49% Max DD, Calmar 1.56).
// Unproven stock-picking (ALL_WEATHER_WASHOUT: 0.87x 6.2Y PF due to DP fees; CNC_SWING: 0.76x OOS PF; MIS: 15% WR) stays paper-only by default.
const DEFAULT_ALLOWED_BUCKETS = [
  'ALL_WEATHER_NIFTY',
  'ALL_WEATHER_GOLD',
  'ALL_WEATHER_LIQUID'
];

const PROVEN_ONLY_BUCKETS = new Set(DEFAULT_ALLOWED_BUCKETS);

function ensureLiveExecutorSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS live_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      mode TEXT NOT NULL DEFAULT 'SEMI_AUTO',
      allowed_buckets_json TEXT NOT NULL,
      max_order_notional REAL NOT NULL DEFAULT 9000,
      max_daily_orders INTEGER NOT NULL DEFAULT 4,
      min_cash_buffer REAL NOT NULL DEFAULT 500,
      satellite_reserve_rs REAL NOT NULL DEFAULT 3750,
      auto_attach_gtt INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS live_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date_ist TEXT NOT NULL,
      idempotency_key TEXT UNIQUE NOT NULL,
      symbol TEXT NOT NULL,
      exchange TEXT NOT NULL DEFAULT 'NSE',
      product TEXT NOT NULL DEFAULT 'CNC',
      side TEXT NOT NULL,
      bucket TEXT NOT NULL,
      qty INTEGER NOT NULL,
      ltp REAL,
      limit_price REAL,
      stop_loss REAL,
      target REAL,
      notional_rs REAL,
      order_id TEXT,
      gtt_trigger_id TEXT,
      mode TEXT,
      simulated INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,
      reason TEXT,
      broker_payload TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS live_staged_orders (
      id TEXT PRIMARY KEY,
      date_ist TEXT NOT NULL,
      symbol TEXT NOT NULL,
      exchange TEXT NOT NULL DEFAULT 'NSE',
      product TEXT NOT NULL DEFAULT 'CNC',
      side TEXT NOT NULL,
      bucket TEXT NOT NULL,
      qty INTEGER NOT NULL,
      ltp REAL,
      limit_price REAL,
      stop_loss REAL,
      target REAL,
      notional_rs REAL,
      will_attach_gtt INTEGER NOT NULL DEFAULT 1,
      reason TEXT,
      status TEXT NOT NULL DEFAULT 'STAGED',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      expires_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_live_orders_date ON live_orders(date_ist);
    CREATE INDEX IF NOT EXISTS idx_live_staged_date ON live_staged_orders(date_ist, status);
    CREATE TABLE IF NOT EXISTS gtt_edit_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date_ist TEXT NOT NULL,
      trigger_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      bucket TEXT DEFAULT 'DUAL_MOMENTUM_V4',
      preset TEXT DEFAULT 'CUSTOM',
      old_sl REAL,
      new_sl REAL NOT NULL,
      entry_price REAL,
      ltp REAL,
      news_verdict TEXT DEFAULT 'NEUTRAL',
      news_headline TEXT,
      reason TEXT,
      simulated INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const existing = db.prepare(`SELECT id FROM live_config WHERE id = 1`).get();
  if (!existing) {
    db.prepare(`
      INSERT INTO live_config (id, mode, allowed_buckets_json, max_order_notional, max_daily_orders, min_cash_buffer, satellite_reserve_rs, auto_attach_gtt, updated_at)
      VALUES (1, 'SEMI_AUTO', ?, 9000, 4, 500, 3750, 1, ?)
    `).run(JSON.stringify(DEFAULT_ALLOWED_BUCKETS), new Date().toISOString());
  }
}

function getLiveConfig(db) {
  if (!db) {
    return {
      mode: 'SEMI_AUTO',
      allowedBuckets: [...DEFAULT_ALLOWED_BUCKETS],
      maxOrderNotionalRs: 9000,
      maxDailyOrders: 4,
      minCashBufferRs: 500,
      satelliteReserveRs: 3750,
      autoAttachGtt: true,
      updatedAt: new Date().toISOString()
    };
  }
  ensureLiveExecutorSchema(db);
  const row = db.prepare(`SELECT * FROM live_config WHERE id = 1`).get();
  let buckets = [...DEFAULT_ALLOWED_BUCKETS];
  try {
    const parsed = JSON.parse(row.allowed_buckets_json || '[]');
    if (Array.isArray(parsed) && parsed.length > 0) buckets = parsed;
  } catch (_) {}
  return {
    mode: String(row.mode || 'SEMI_AUTO').toUpperCase(),
    allowedBuckets: buckets,
    maxOrderNotionalRs: Number(row.max_order_notional || 9000),
    maxDailyOrders: Number(row.max_daily_orders || 4),
    minCashBufferRs: Number(row.min_cash_buffer || 500),
    satelliteReserveRs: Number(row.satellite_reserve_rs ?? 3750),
    autoAttachGtt: Boolean(row.auto_attach_gtt),
    updatedAt: row.updated_at
  };
}

function updateLiveConfig(db, patch = {}) {
  ensureLiveExecutorSchema(db);
  const cur = getLiveConfig(db);
  const validModes = new Set(['PAPER', 'SEMI_AUTO', 'SPLIT_AUTO', 'AUTO_LIVE']);
  const nextMode = patch.mode && validModes.has(String(patch.mode).toUpperCase())
    ? String(patch.mode).toUpperCase()
    : cur.mode;
  const nextBuckets = Array.isArray(patch.allowedBuckets) && patch.allowedBuckets.length > 0
    ? [...new Set(patch.allowedBuckets.map(b => String(b).toUpperCase()))]
    : cur.allowedBuckets;
  const nextMaxNotional = Number.isFinite(Number(patch.maxOrderNotionalRs)) && Number(patch.maxOrderNotionalRs) >= 500
    ? Math.min(100000, Math.round(Number(patch.maxOrderNotionalRs)))
    : cur.maxOrderNotionalRs;
  const nextMaxDaily = Number.isFinite(Number(patch.maxDailyOrders)) && Number(patch.maxDailyOrders) >= 1
    ? Math.min(15, Math.round(Number(patch.maxDailyOrders)))
    : cur.maxDailyOrders;
  const nextBuffer = Number.isFinite(Number(patch.minCashBufferRs)) && Number(patch.minCashBufferRs) >= 0
    ? Math.round(Number(patch.minCashBufferRs))
    : cur.minCashBufferRs;
  const nextSatReserve = Number.isFinite(Number(patch.satelliteReserveRs)) && Number(patch.satelliteReserveRs) >= 0
    ? Math.round(Number(patch.satelliteReserveRs))
    : cur.satelliteReserveRs;
  const nextAutoGtt = typeof patch.autoAttachGtt === 'boolean' ? patch.autoAttachGtt : cur.autoAttachGtt;

  db.prepare(`
    UPDATE live_config
    SET mode = ?, allowed_buckets_json = ?, max_order_notional = ?, max_daily_orders = ?,
        min_cash_buffer = ?, satellite_reserve_rs = ?, auto_attach_gtt = ?, updated_at = ?
    WHERE id = 1
  `).run(
    nextMode,
    JSON.stringify(nextBuckets),
    nextMaxNotional,
    nextMaxDaily,
    nextBuffer,
    nextSatReserve,
    nextAutoGtt ? 1 : 0,
    new Date().toISOString()
  );
  return getLiveConfig(db);
}

/**
 * Fetches live Zerodha Kite broker state (Margins + Demat Holdings + Net Positions + Open Orders + GTTs).
 * Never throws; returns structured `connected: false` if not authenticated today.
 */
async function fetchBrokerSnapshot(kiteClient = kite) {
  const session = kiteClient.loadSession();
  if (!session) {
    return {
      connected: false,
      user: null,
      sessionCreatedAt: null,
      equityAvailableCash: 0,
      equityNet: 0,
      commodityAvailableCash: 0,
      heldQtyBySym: {},
      openOrdersBySym: {},
      activeGttSyms: [],
      holdingsCount: 0,
      positionsCount: 0,
      openOrdersCount: 0,
      error: 'No active Kite session today (Zerodha sessions reset at 06:00 IST).'
    };
  }

  try {
    const [mRes, hRes, pRes, oRes, gRes] = await Promise.all([
      kiteClient.getMargins().catch(e => ({ _err: e.message })),
      kiteClient.getHoldings().catch(e => ({ _err: e.message, data: [] })),
      kiteClient.getPositions().catch(e => ({ _err: e.message, data: { net: [] } })),
      kiteClient.getOrders().catch(e => ({ _err: e.message, data: [] })),
      kiteClient.getGTTs().catch(e => ({ _err: e.message, data: [] }))
    ]);

    if (mRes._err && String(mRes._err).toLowerCase().includes('token')) {
      return {
        connected: false,
        user: session.user_name || session.user_id || null,
        sessionCreatedAt: session.created_at || null,
        equityAvailableCash: 0,
        equityNet: 0,
        commodityAvailableCash: 0,
        heldQtyBySym: {},
        openOrdersBySym: {},
        activeGttSyms: [],
        holdingsCount: 0,
        positionsCount: 0,
        openOrdersCount: 0,
        error: mRes._err
      };
    }

    const eq = mRes?.data?.equity || {};
    const co = mRes?.data?.commodity || {};
    const equityAvailableCash = +(Number(eq?.available?.live_balance ?? eq?.available?.cash ?? eq?.net ?? 0)).toFixed(2);
    const equityNet = +(Number(eq?.net ?? equityAvailableCash)).toFixed(2);
    const commodityAvailableCash = +(Number(co?.available?.live_balance ?? co?.available?.cash ?? co?.net ?? 0)).toFixed(2);

    const holdings = Array.isArray(hRes?.data) ? hRes.data : [];
    const netPositions = Array.isArray(pRes?.data?.net) ? pRes.data.net : [];
    const orders = Array.isArray(oRes?.data) ? oRes.data : [];
    const gtts = Array.isArray(gRes?.data) ? gRes.data : [];

    const heldQtyBySym = {};
    for (const h of holdings) {
      const sym = String(h.tradingsymbol || '').toUpperCase();
      const q = Number(h.quantity || 0) + Number(h.t1_quantity || 0);
      if (sym && q > 0) heldQtyBySym[sym] = (heldQtyBySym[sym] || 0) + q;
    }
    for (const p of netPositions) {
      const sym = String(p.tradingsymbol || '').toUpperCase();
      const q = Number(p.quantity || 0);
      if (sym && q !== 0 && String(p.product || '').toUpperCase() === 'CNC') {
        heldQtyBySym[sym] = (heldQtyBySym[sym] || 0) + q;
      }
    }

    const openOrdersBySym = {};
    const openOrders = orders.filter(o => {
      const st = String(o.status || '').toUpperCase();
      return st === 'OPEN' || st === 'TRIGGER PENDING' || st === 'PUT ORDER REQ RECEIVED' || st === 'VALIDATION PENDING';
    });
    for (const o of openOrders) {
      const sym = String(o.tradingsymbol || '').toUpperCase();
      if (!sym) continue;
      openOrdersBySym[sym] = openOrdersBySym[sym] || [];
      openOrdersBySym[sym].push({
        orderId: o.order_id,
        side: o.transaction_type,
        qty: Number(o.quantity || 0),
        price: Number(o.price || 0),
        status: o.status
      });
    }

    const activeGttSyms = [...new Set(
      gtts
        .filter(g => String(g.status || '').toLowerCase() === 'active')
        .map(g => String(g?.condition?.tradingsymbol || '').toUpperCase())
        .filter(Boolean)
    )];

    return {
      connected: true,
      user: session.user_name || session.user_id || 'Zerodha User',
      userId: session.user_id || null,
      sessionCreatedAt: session.created_at || null,
      equityAvailableCash,
      equityNet,
      commodityAvailableCash,
      heldQtyBySym,
      openOrdersBySym,
      activeGttSyms,
      holdingsCount: Object.keys(heldQtyBySym).length,
      positionsCount: netPositions.filter(p => Number(p.quantity || 0) !== 0).length,
      openOrdersCount: openOrders.length,
      error: null
    };
  } catch (e) {
    return {
      connected: false,
      user: session.user_name || session.user_id || null,
      sessionCreatedAt: session.created_at || null,
      equityAvailableCash: 0,
      equityNet: 0,
      commodityAvailableCash: 0,
      heldQtyBySym: {},
      openOrdersBySym: {},
      activeGttSyms: [],
      holdingsCount: 0,
      positionsCount: 0,
      openOrdersCount: 0,
      error: e.message
    };
  }
}

function isWithinNseLiveWindow(nowDate = new Date()) {
  const kt = getKolkataTime(nowDate);
  if (!isNseTradingDay(kt.dateStr)) {
    return { open: false, dateIst: kt.dateStr, timeIst: `${String(kt.hour).padStart(2, '0')}:${String(kt.minute).padStart(2, '0')}`, reason: `NSE closed (${kt.dateStr} holiday/weekend)` };
  }
  const mins = kt.hour * 60 + kt.minute;
  const open = mins >= (9 * 60 + 16) && mins <= (15 * 60 + 20);
  const timeIst = `${String(kt.hour).padStart(2, '0')}:${String(kt.minute).padStart(2, '0')}`;
  return {
    open,
    dateIst: kt.dateStr,
    timeIst,
    reason: open ? `NSE Live Window ACTIVE (${timeIst} IST)` : `Outside NSE Live Window (${timeIst} IST — opens 09:16–15:20 IST)`
  };
}

/**
 * Builds the exact reconciled All-Weather v2 Live Zerodha Order Plan:
 *  - Uses ACTUAL Zerodha cash & Demat holdings when connected (or fallbackCapital for preview)
 *  - Strictly respects allowedBuckets, maxOrderNotionalRs, satelliteReserveRs & minCashBufferRs
 *  - Computes tick-aligned marketable LIMIT prices + protective GTT OCO triggers
 */
function planLiveAllWeatherOrders(db, {
  broker = null,
  liveQuotes = {},
  claudeTrapVetoes = [],
  fallbackCapital = 15000,
  config = null
} = {}) {
  if (!db) return { ok: false, orders: [], state: null, usingBrokerCash: false };
  const cfg = config || getLiveConfig(db);
  const allowedSet = new Set(cfg.allowedBuckets || DEFAULT_ALLOWED_BUCKETS);
  const vetoSet = new Set((claudeTrapVetoes || []).map(s => String(s).toUpperCase()));

  const usingBrokerCash = Boolean(broker && broker.connected && Number(broker.equityAvailableCash) > 0);
  const rawAvailableCash = usingBrokerCash ? Number(broker.equityAvailableCash) : Number(fallbackCapital || 15000);
  const spendableCash = Math.max(0, rawAvailableCash - cfg.minCashBufferRs);
  const heldQtyBySym = (broker && broker.connected && broker.heldQtyBySym) ? broker.heldQtyBySym : {};
  const openOrdersBySym = (broker && broker.connected && broker.openOrdersBySym) ? broker.openOrdersBySym : {};

  const state = allWeatherEngine.evaluateAllWeatherState(db, {
    capital: Math.max(1000, spendableCash),
    liveQuotes
  });
  if (!state || !state.ok) return { ok: false, orders: [], state, usingBrokerCash };

  const planned = [];
  let remainingCash = spendableCash;

  // ── A. CHECK EXITS FIRST (ONLY on symbols actually held in Zerodha Demat/Positions!) ──
  const heldNifty = Number(heldQtyBySym['NIFTYBEES'] || 0);
  if (heldNifty > 0 && state.niftyCoreTrend?.belowExit && allowedSet.has('ALL_WEATHER_NIFTY') && !openOrdersBySym['NIFTYBEES']) {
    const ltp = state.niftyCoreTrend.price;
    const lim = kite.computeMarketableLimitPrice(ltp, 'SELL', 'NIFTYBEES', 'NSE', 0.0015);
    planned.push({
      symbol: 'NIFTYBEES', exchange: 'NSE', product: 'CNC', side: 'SELL',
      bucket: 'ALL_WEATHER_NIFTY', qty: heldNifty, ltp, limitPrice: lim,
      stopLoss: 0, target: 0, notionalRs: +(lim * heldNifty).toFixed(2),
      willAttachGtt: false,
      reason: `NIFTYBEES closed below 100-DMA × 0.99 (₹${ltp} vs SMA100 ₹${state.niftyCoreTrend.sma100}) — exit to cash/LiquidBees`
    });
  }

  const heldGold = Number(heldQtyBySym['GOLDBEES'] || 0);
  if (heldGold > 0 && state.goldSafeHaven?.belowExit && allowedSet.has('ALL_WEATHER_GOLD') && !openOrdersBySym['GOLDBEES']) {
    const ltp = state.goldSafeHaven.price;
    const lim = kite.computeMarketableLimitPrice(ltp, 'SELL', 'GOLDBEES', 'NSE', 0.0015);
    planned.push({
      symbol: 'GOLDBEES', exchange: 'NSE', product: 'CNC', side: 'SELL',
      bucket: 'ALL_WEATHER_GOLD', qty: heldGold, ltp, limitPrice: lim,
      stopLoss: 0, target: 0, notionalRs: +(lim * heldGold).toFixed(2),
      willAttachGtt: false,
      reason: `GOLDBEES below 50-DMA × 0.99 (₹${ltp} vs SMA50 ₹${state.goldSafeHaven.sma50}) — protect capital`
    });
  }

  // ── B. PLAN PROVEN CORE ENTRIES (Valuation-Tilted v3 + Trained ML Tail-Risk Shield v4: 8.47% OOS DD, 4.20x Ret/DD!) ──
  // Uses official NSE Nifty 50 P/E Regime + Purged Walk-Forward ML 20d Tail-Risk Stress (NIFTY AUC 0.60 · GOLD AUC 0.774)
  let valAlloc = { regime: 'FAIR_VALUE', niftyWeightPct: 60, goldWeightPct: 40, cashBufferPct: 0, rationale: '60/40 baseline' };
  try {
    const fRep = fundamentalsEngine.getFundamentalsReport(db);
    if (fRep?.valuationAllocation) valAlloc = fRep.valuationAllocation;
  } catch (_) {}
  let mlLive = null;
  try {
    mlLive = mlBrain.predictLiveDailyRegimes(db);
  } catch (_) {}
  let newsMacroRisk = 'NORMAL';
  try {
    const newsEngine = require('./news_catalyst_engine');
    newsMacroRisk = newsEngine.getNewsCatalystSummary(db)?.eventRiskLevel || 'NORMAL';
  } catch (_) {}
  // E1 Empirical Tactical Dip-Buy (Blind 2024–26 OOS +43.16%, PF 3.32x): +10% NIFTYBEES when >200-DMA & RSI(2)<=12 in calm macro
  let tacticalDipBoost = 0;
  try {
    const nRowsDip = db.prepare(`SELECT close FROM daily_candles WHERE symbol = 'NIFTYBEES' ORDER BY date DESC LIMIT 205`).all().reverse();
    if (nRowsDip.length >= 200) {
      const nc = nRowsDip.map(r => Number(r.close));
      if (Number(liveQuotes?.NIFTYBEES?.ltp) > 0) nc[nc.length - 1] = Number(liveQuotes.NIFTYBEES.ltp);
      const ma200 = nc.slice(-200).reduce((a, b) => a + b, 0) / 200;
      const d1 = nc[nc.length - 1] - nc[nc.length - 2];
      const d2 = nc[nc.length - 2] - nc[nc.length - 3];
      const g = (d1 > 0 ? d1 : 0) + (d2 > 0 ? d2 : 0);
      const l = (d1 < 0 ? -d1 : 0) + (d2 < 0 ? -d2 : 0);
      const rsi2 = l === 0 ? 100 : (100 - 100 / (1 + g / l));
      if (nc[nc.length - 1] > ma200 && rsi2 <= 12 && newsMacroRisk !== 'HIGH_EVENT_SHOCK') tacticalDipBoost = 0.10;
    }
  } catch (_) {}

  const nStressTrim = mlLive?.niftyRiskState === 'HIGH_STRESS_TRIM' ? 0.55 : (newsMacroRisk === 'HIGH_EVENT_SHOCK' ? 0.75 : 1.0);
  const gStressTrim = mlLive?.goldRiskState === 'HIGH_STRESS_TRIM' ? 0.55 : 1.0;
  const niftyTargetW = +(Math.max(0.20, Math.min(0.75, ((valAlloc.niftyWeightPct || 60) / 100) * nStressTrim + (nStressTrim === 1 ? tacticalDipBoost : 0)))).toFixed(2);
  const goldTargetW = +(Math.max(0.15, Math.min(0.50, ((valAlloc.goldWeightPct || 40) / 100) * gStressTrim))).toFixed(2);
  const mlNiftyTag = `${mlLive?.niftyTailRiskProbPct != null ? ` · ML ${mlLive.niftyTailRiskProbPct}%` : ''}${tacticalDipBoost > 0 ? ' · 🎯 E1 Dip+10%' : ''}${newsMacroRisk === 'HIGH_EVENT_SHOCK' ? ' · 📰 NewsTrim' : ''}`;
  const mlGoldTag = mlLive?.goldTailRiskProbPct != null ? ` · ML Stress ${mlLive.goldTailRiskProbPct}%` : '';

  // Compute total Core ETF Capital (spendable cash + existing NIFTYBEES/GOLDBEES/LIQUIDBEES in Demat)
  // so legacy small holdings (e.g. 2 NIFTYBEES = ₹585) smoothly TOP UP to target sleeve instead of blocking!
  const niftyLtpCur = Number(state.niftyCoreTrend?.price || 0);
  const goldLtpCur = Number(state.goldSafeHaven?.price || 0);
  const liqRowEarly = db.prepare(`SELECT close FROM daily_candles WHERE symbol = 'LIQUIDBEES' ORDER BY date DESC LIMIT 1`).get();
  const liqLtpCur = Number(liveQuotes?.LIQUIDBEES?.ltp || liqRowEarly?.close || 1000);
  const heldLiquid = Number(heldQtyBySym['LIQUIDBEES'] || 0);

  const existingNiftyVal = heldNifty * niftyLtpCur;
  const existingGoldVal = heldGold * goldLtpCur;
  const existingLiquidVal = heldLiquid * liqLtpCur;
  const totalCoreEquity = Math.max(0, (remainingCash - cfg.satelliteReserveRs) + existingNiftyVal + existingGoldVal + existingLiquidVal);
  const netEquityForScaling = Math.max(15000, rawAvailableCash + existingNiftyVal + existingGoldVal + existingLiquidVal);
  const dynamicCoreCapRs = computeDynamicOrderCap(netEquityForScaling, cfg, { isCoreEtf: true });
  const dynamicStockCapRs = computeDynamicOrderCap(netEquityForScaling, cfg, { isCoreEtf: false });
  const capitalTier = evaluateCapitalTierUnlocks(netEquityForScaling);

  const wantNifty = Boolean(state.niftyCoreTrend?.bullish) && allowedSet.has('ALL_WEATHER_NIFTY') && !openOrdersBySym['NIFTYBEES'];
  const wantGold = Boolean(state.goldSafeHaven?.bullish) && allowedSet.has('ALL_WEATHER_GOLD') && !openOrdersBySym['GOLDBEES'];

  if (wantNifty && totalCoreEquity >= 1200) {
    const ltp = niftyLtpCur;
    const lim = kite.computeMarketableLimitPrice(ltp, 'BUY', 'NIFTYBEES', 'NSE', 0.0015);
    const targetNiftyRs = Math.round(totalCoreEquity * niftyTargetW);
    const shortfallRs = targetNiftyRs - existingNiftyVal;
    const deployCash = Math.max(0, remainingCash - cfg.satelliteReserveRs);
    const allocRs = Math.min(dynamicCoreCapRs, deployCash, shortfallRs);
    const qty = Math.floor(allocRs / Math.max(1, lim));
    if (shortfallRs >= 1200 && qty >= 1) {
      const tick = kite.getTickSize('NIFTYBEES', 'NSE');
      const sl = kite.roundToTick(state.niftyCoreTrend.sma100 * 0.99, tick);
      const tgt = kite.roundToTick(ltp * 1.18, tick);
      const notionalRs = +(lim * qty).toFixed(2);
      remainingCash = Math.max(0, remainingCash - notionalRs);
      planned.push({
        symbol: 'NIFTYBEES', exchange: 'NSE', product: 'CNC', side: 'BUY',
        bucket: 'ALL_WEATHER_NIFTY', qty, ltp, limitPrice: lim,
        stopLoss: sl, target: tgt, notionalRs,
        willAttachGtt: cfg.autoAttachGtt,
        allowAddToExisting: heldNifty > 0,
        reason: `All-Weather v4 (${valAlloc.regime} ${Math.round(niftyTargetW * 100)}% wt${mlNiftyTag}${heldNifty > 0 ? `, top-up from ${heldNifty} held` : ''}): NIFTYBEES +${state.niftyCoreTrend.distPct}% > 100-DMA (₹${state.niftyCoreTrend.sma100})`
      });
    }
  }

  if (wantGold && Math.max(0, remainingCash - cfg.satelliteReserveRs) >= 1200) {
    const ltp = goldLtpCur;
    const lim = kite.computeMarketableLimitPrice(ltp, 'BUY', 'GOLDBEES', 'NSE', 0.0015);
    const targetGoldRs = Math.round(totalCoreEquity * goldTargetW);
    const shortfallRs = targetGoldRs - existingGoldVal;
    const goldBudget = Math.min(dynamicCoreCapRs, Math.max(0, remainingCash - cfg.satelliteReserveRs), shortfallRs);
    const qty = Math.floor(goldBudget / Math.max(1, lim));
    if (shortfallRs >= 1200 && qty >= 1) {
      const tick = kite.getTickSize('GOLDBEES', 'NSE');
      const sl = kite.roundToTick(state.goldSafeHaven.sma50 * 0.99, tick);
      const tgt = kite.roundToTick(ltp * 1.15, tick);
      const notionalRs = +(lim * qty).toFixed(2);
      remainingCash = Math.max(0, remainingCash - notionalRs);
      planned.push({
        symbol: 'GOLDBEES', exchange: 'NSE', product: 'CNC', side: 'BUY',
        bucket: 'ALL_WEATHER_GOLD', qty, ltp, limitPrice: lim,
        stopLoss: sl, target: tgt, notionalRs,
        willAttachGtt: cfg.autoAttachGtt,
        allowAddToExisting: heldGold > 0,
        reason: `All-Weather v4 Safe-Haven (${valAlloc.regime} ${Math.round(goldTargetW * 100)}% wt${mlGoldTag}${heldGold > 0 ? `, top-up from ${heldGold} held` : ''}): GOLDBEES +${state.goldSafeHaven.distPct}% > 50-DMA (₹${state.goldSafeHaven.sma50})`
      });
    }
  }

  // ── C. OPTIONAL RSI(2) ≤ 5 WASHOUT CNC DIPS (strictly in RISK_ON breadth ≥ 55%) ──
  if (allowedSet.has('ALL_WEATHER_WASHOUT') && state.breadthState === 'RISK_ON') {
    const washoutPool = Math.max(0, remainingCash - cfg.satelliteReserveRs);
    let washoutRem = washoutPool;
    for (const w of (state.allocation?.slots || []).slice(0, 2)) {
      const sym = String(w.symbol || '').toUpperCase();
      if (!sym || vetoSet.has(sym) || Number(heldQtyBySym[sym] || 0) > 0 || openOrdersBySym[sym]) continue;
      const ltp = Number(liveQuotes?.[sym]?.ltp || w.price);
      if (!(ltp > 0) || washoutRem < ltp) continue;
      const lim = kite.computeMarketableLimitPrice(ltp, 'BUY', sym, 'NSE', 0.0015);
      const slotCap = Math.min(cfg.maxOrderNotionalRs, 3500, washoutRem);
      const qty = Math.floor(slotCap / Math.max(1, lim));
      if (qty < 1) continue;
      const tick = kite.getTickSize(sym, 'NSE');
      const sl = kite.roundToTick(ltp * 0.94, tick);
      const tgt = kite.roundToTick(Math.max(w.sma5, ltp * 1.03), tick);
      const notionalRs = +(lim * qty).toFixed(2);
      washoutRem = Math.max(0, washoutRem - notionalRs);
      remainingCash = Math.max(0, remainingCash - notionalRs);
      planned.push({
        symbol: sym, exchange: 'NSE', product: 'CNC', side: 'BUY',
        bucket: 'ALL_WEATHER_WASHOUT', qty, ltp, limitPrice: lim,
        stopLoss: sl, target: tgt, notionalRs,
        willAttachGtt: cfg.autoAttachGtt,
        reason: `RISK-ON (Br ${state.breadthPct}%) Washout: RSI(2)=${w.rsi2}, 3d ${w.drop3dPct}%, >200-DMA`
      });
    }
  }

  // ── B2. FROTH / DRIFT PROFIT-TRIM WITH UPSTREAM INDIA LTCG (300–365d) HOLDING-PERIOD BUFFER ──
  const deferredByLtcgBuffer = [];
  if (wantNifty && heldNifty > 0 && totalCoreEquity >= 3000 && !openOrdersBySym['NIFTYBEES']) {
    const curNW = existingNiftyVal / totalCoreEquity;
    if (curNW - niftyTargetW >= 0.12) {
      const keepQty = Math.floor((totalCoreEquity * niftyTargetW) / Math.max(1, niftyLtpCur));
      const trimQty = Math.max(0, heldNifty - keepQty);
      if (trimQty >= 1 && trimQty * niftyLtpCur >= 1200) {
        const ltcgGuard = taxOptimizer.checkLtcgHoldingBuffer(db, 'NIFTYBEES', {
          isHardStop: false,
          isSevereVeto: newsMacroRisk === 'HIGH_EVENT_SHOCK'
        });
        if (ltcgGuard.deferSell) {
          deferredByLtcgBuffer.push(ltcgGuard);
        } else {
          const lim = kite.computeMarketableLimitPrice(niftyLtpCur, 'SELL', 'NIFTYBEES', 'NSE', 0.0015);
          planned.push({
            symbol: 'NIFTYBEES', exchange: 'NSE', product: 'CNC', side: 'SELL',
            bucket: 'ALL_WEATHER_NIFTY', qty: trimQty, ltp: niftyLtpCur, limitPrice: lim,
            stopLoss: 0, target: 0, notionalRs: +(lim * trimQty).toFixed(2),
            willAttachGtt: false,
            reason: `Froth/ML Profit Trim (${Math.round(curNW * 100)}% → ${Math.round(niftyTargetW * 100)}% wt${mlNiftyTag})`
          });
        }
      }
    }
  }

  // ── D. PARK REMAINING IDLE CORE CASH INTO LIQUIDBEES (~6.5% p.a., smart top-up supported) ──
  const idleDeployable = Math.max(0, remainingCash - cfg.satelliteReserveRs);
  if (allowedSet.has('ALL_WEATHER_LIQUID') && !openOrdersBySym['LIQUIDBEES'] && idleDeployable >= 2000) {
    const ltp = liqLtpCur;
    const lim = kite.computeMarketableLimitPrice(ltp, 'BUY', 'LIQUIDBEES', 'NSE', 0.0005);
    const qty = Math.floor(Math.min(dynamicCoreCapRs, idleDeployable) / Math.max(1, lim));
    if (qty >= 1) {
      const notionalRs = +(lim * qty).toFixed(2);
      planned.push({
        symbol: 'LIQUIDBEES', exchange: 'NSE', product: 'CNC', side: 'BUY',
        bucket: 'ALL_WEATHER_LIQUID', qty, ltp, limitPrice: lim,
        stopLoss: 0, target: 0, notionalRs,
        willAttachGtt: false,
        allowAddToExisting: heldLiquid > 0,
        reason: `Park idle core cash in LIQUIDBEES (~6.5% p.a. yield, zero brokerage)`
      });
    }
  }

  return {
    ok: true,
    usingBrokerCash,
    rawAvailableCash,
    spendableCash,
    satelliteReserveRs: cfg.satelliteReserveRs,
    plannedCount: planned.length,
    orders: planned,
    deferredByLtcgBuffer,
    capitalTier,
    state: {
      asOfDate: state.asOfDate,
      breadthPct: state.breadthPct,
      breadthState: state.breadthState,
      niftyCoreTrend: state.niftyCoreTrend,
      goldSafeHaven: state.goldSafeHaven,
      directive: state.directive
    }
  };
}

/**
 * Reconciles 16Y Blind-OOS-Validated Dual-Momentum V4.1 targets (Top-4 Nifty-100 + Defensive ETFs,
 * honoring Keep-Top-6 hysteresis) against live Zerodha Demat holdings, open orders, and cash margin.
 * NEVER liquidates unrelated legacy Demat holdings — only rotates symbols owned by the momentum sleeve
 * or trims excess quantity on active sleeve slots.
 */
function planLiveMomentumOrders(db, {
  broker = null,
  evalRes = null,
  capital = 15000,
  includeDefensive = true,
  config = null,
  nowDate = new Date()
} = {}) {
  ensureLiveExecutorSchema(db);
  const cfg = config || getLiveConfig(db);
  const brokerConn = Boolean(broker?.connected);
  const heldQtyBySym = brokerConn ? (broker.heldQtyBySym || {}) : {};
  const openOrdersBySym = brokerConn ? (broker.openOrdersBySym || {}) : {};
  const rawAvailableCash = brokerConn ? Number(broker.equityAvailableCash || 0) : Number(capital || 15000);
  const spendableCashBase = brokerConn
    ? Math.max(0, rawAvailableCash - Number(cfg.minCashBufferRs || 500))
    : Math.max(0, Number(capital || 15000));

  const momentumEngine = require('./momentum_engine');
  const nifty100Set = new Set(momentumEngine.NIFTY_100_UNIVERSE || []);
  const coreEtfSet = new Set(['NIFTYBEES', 'GOLDBEES', 'LIQUIDBEES']);

  // Track which symbols belong to the Dual-Momentum sleeve (shadow ledger or live_orders DUAL_MOMENTUM_V4)
  // so we NEVER accidentally generate SELL orders for the user's unrelated personal Demat holdings!
  const trackedSleeveSyms = new Set();
  try {
    for (const r of db.prepare(`SELECT DISTINCT symbol FROM momentum_shadow_positions WHERE sleeve_role = 'MOMENTUM_LEADER'`).all()) {
      trackedSleeveSyms.add(String(r.symbol).toUpperCase());
    }
  } catch (_) {}
  try {
    for (const r of db.prepare(`SELECT DISTINCT symbol FROM live_orders WHERE bucket = 'DUAL_MOMENTUM_V4' AND status NOT IN ('REJECTED','FAILED')`).all()) {
      trackedSleeveSyms.add(String(r.symbol).toUpperCase());
    }
  } catch (_) {}

  const heldSleeveLeaders = Object.keys(heldQtyBySym)
    .filter(s => Number(heldQtyBySym[s]) > 0 && nifty100Set.has(s) && trackedSleeveSyms.has(s));

  const ev = evalRes || momentumEngine.evaluateMomentumSleeve(db, {
    capital,
    currentHeldSymbols: brokerConn && heldSleeveLeaders.length ? heldSleeveLeaders : null
  });
  if (!ev || !ev.ok) {
    return { ok: false, error: ev?.error || 'Dual-Momentum evaluation unavailable' };
  }

  // Build desired target map
  const desiredMap = new Map();
  for (const l of (ev.topLeaders || [])) {
    if (l.qty > 0) {
      desiredMap.set(l.symbol, {
        symbol: l.symbol,
        role: 'MOMENTUM_LEADER',
        targetQty: l.qty,
        ltp: l.price,
        hardStopPrice: l.hardStopPrice,
        catastropheStopPrice: l.catastropheStopPrice || +(l.price * 0.82).toFixed(2),
        fipSmoothness: l.fipSmoothness ?? null,
        retainedByBuffer: Boolean(l.retainedByBuffer),
        qScore: l.qScore ?? null,
        qualityGrade: l.qualityGrade ?? null,
        mlProbPct: l.mlProbPct ?? null,
        v3Score: l.v3Score ?? l.riskAdjScore ?? null,
        corpActionBlocked: Boolean(l.corpActionBlocked),
        corpActionAlert: l.corpActionAlert || null
      });
    }
  }
  if (includeDefensive) {
    if (Number(ev.defensiveAllocation?.goldBeesQty || 0) > 0 && Number(ev.benchmark?.goldClose || 0) > 0) {
      desiredMap.set('GOLDBEES', {
        symbol: 'GOLDBEES',
        role: 'GOLD_SHIELD',
        targetQty: ev.defensiveAllocation.goldBeesQty,
        ltp: ev.benchmark.goldClose,
        hardStopPrice: ev.benchmark.goldMa35 ? +(ev.benchmark.goldMa35 * 0.99).toFixed(2) : 0,
        retainedByBuffer: false
      });
    }
    if (Number(ev.defensiveAllocation?.liquidBeesQty || 0) > 0) {
      const liqRow = db.prepare(`SELECT close FROM daily_candles WHERE symbol = 'LIQUIDBEES' ORDER BY date DESC LIMIT 1`).get();
      const liqPx = Number(liqRow?.close || 1000);
      desiredMap.set('LIQUIDBEES', {
        symbol: 'LIQUIDBEES',
        role: 'CASH_RESERVE',
        targetQty: ev.defensiveAllocation.liquidBeesQty,
        ltp: liqPx,
        hardStopPrice: 0,
        retainedByBuffer: false
      });
    }
  }

  const orders = [];
  const holds = [];
  const ltcgWarnings = [];
  const warnings = [];
  const ignoredLegacyHoldings = [];

  // Identify legacy Demat stocks untouched by Dual-Momentum
  if (brokerConn) {
    for (const [sym, q] of Object.entries(heldQtyBySym)) {
      if (!(Number(q) > 0)) continue;
      if (!desiredMap.has(sym) && !trackedSleeveSyms.has(sym) && !coreEtfSet.has(sym)) {
        ignoredLegacyHoldings.push({ symbol: sym, qty: Number(q) });
      }
    }
  }

  let estSellNotionalRs = 0;
  let estBuyNotionalRs = 0;
  let estTotalFeesRs = 0;
  const ONE_SIDE_STATUTORY = 0.00115; // ~0.10% STT + 0.015% exchange/SEBI/stamp (₹0 Zerodha CNC brokerage!)
  const CDSL_DP_FEE = 15.34;

  // 1. SELLS FIRST: Rotate out tracked sleeve leaders that dropped outside Keep-Top-6 or regime went defensive
  if (brokerConn) {
    for (const sym of trackedSleeveSyms) {
      const heldQty = Number(heldQtyBySym[sym] || 0);
      if (heldQty <= 0) continue;
      const target = desiredMap.get(sym);
      const targetQty = target ? target.targetQty : 0;
      const sellQty = heldQty - targetQty;
      if (sellQty <= 0) continue;
      if (openOrdersBySym[sym]) {
        holds.push({ symbol: sym, status: 'OPEN_ORDER_PENDING', heldQty, targetQty, note: 'Open Zerodha order already active' });
        continue;
      }
      const ltpRow = db.prepare(`SELECT close FROM daily_candles WHERE symbol = ? ORDER BY date DESC LIMIT 1`).get(sym);
      const ltp = Number(target?.ltp || ltpRow?.close || 0);
      if (!(ltp > 0)) continue;
      const lim = kite.computeMarketableLimitPrice(ltp, 'SELL', sym, 'NSE', 0.0015);
      const notionalRs = +(lim * sellQty).toFixed(2);
      const feeRs = +(notionalRs * ONE_SIDE_STATUTORY + CDSL_DP_FEE).toFixed(2);
      const ltcgGuard = taxOptimizer.checkLtcgHoldingBuffer(db, sym, { isHardStop: false, nowDate });
      if (ltcgGuard?.deferSell) {
        ltcgWarnings.push({ symbol: sym, ...ltcgGuard });
      }
      estSellNotionalRs += notionalRs;
      estTotalFeesRs += feeRs;
      orders.push({
        symbol: sym,
        exchange: 'NSE',
        product: 'CNC',
        side: 'SELL',
        bucket: 'DUAL_MOMENTUM_V4',
        role: 'ROTATE_OUT',
        heldQty,
        targetQty,
        qty: sellQty,
        ltp: +ltp.toFixed(2),
        limitPrice: lim,
        stopLoss: 0,
        target: 0,
        notionalRs,
        estFeeRs: feeRs,
        willAttachGtt: false,
        ltcgBufferWarning: ltcgGuard?.deferSell ? ltcgGuard.reason : null,
        reason: targetQty === 0
          ? `V4.1 Rotate-Out (dropped outside Top-${ev.v4MlEngine?.keepRankBuffer || 6} / defensive shift)`
          : `V4.1 Rebalance Trim (${heldQty} → ${targetQty} sh)`
      });
    }
  }

  // 2. BUYS / HOLDS: Deploy into V4.1 Top-4 Leaders + Defensive ETFs within cash & dynamic order cap
  let netEqForCap = Math.max(15000, Number(capital || 15000), rawAvailableCash);
  try {
    const snap = db.prepare(`SELECT total_real_equity FROM zerodha_account_snapshots ORDER BY date_ist DESC LIMIT 1`).get();
    if (Number(snap?.total_real_equity || 0) > netEqForCap) netEqForCap = Number(snap.total_real_equity);
  } catch (_) {}
  const dynamicStockCapRs = computeDynamicOrderCap(netEqForCap, cfg, { isCoreEtf: false });
  let remainingCash = spendableCashBase + estSellNotionalRs * 0.80; // Zerodha grants 80% instant CNC sell proceeds

  for (const t of desiredMap.values()) {
    const sym = t.symbol;
    const heldQty = Number(heldQtyBySym[sym] || 0);
    const deltaQty = t.targetQty - heldQty;

    if (t.corpActionBlocked) {
      warnings.push(`Corporate Action Shield flagged ${sym}: ${t.corpActionAlert}`);
    }
    if (openOrdersBySym[sym]) {
      holds.push({ symbol: sym, role: t.role, status: 'OPEN_ORDER_PENDING', heldQty, targetQty: t.targetQty, note: 'Open Zerodha order pending' });
      continue;
    }
    if (deltaQty <= 0) {
      holds.push({
        symbol: sym,
        role: t.role,
        status: t.retainedByBuffer ? 'RETAINED_BY_TOP6' : 'ALIGNED',
        heldQty,
        targetQty: t.targetQty,
        qScore: t.qScore,
        qualityGrade: t.qualityGrade,
        note: t.retainedByBuffer ? 'Held via Keep-Top-6 buffer (₹0 churn)' : 'Target already matched in Demat'
      });
      continue;
    }

    const lim = kite.computeMarketableLimitPrice(t.ltp, 'BUY', sym, 'NSE', sym === 'LIQUIDBEES' ? 0.0005 : 0.0015);
    const maxAffordableByCash = Math.floor(remainingCash / Math.max(1, lim));
    const capRs = coreEtfSet.has(sym)
      ? computeDynamicOrderCap(netEqForCap, cfg, { isCoreEtf: true })
      : dynamicStockCapRs;
    const maxByCap = Math.floor(capRs / Math.max(1, lim));
    const qty = Math.min(deltaQty, maxAffordableByCash, maxByCap);

    if (qty < 1) {
      warnings.push(`Insufficient available cash (₹${Math.round(remainingCash)}) for ${sym} (₹${lim}/sh) — skipped.`);
      continue;
    }

    const tick = kite.getTickSize(sym, 'NSE');
    const isCashEtf = sym === 'LIQUIDBEES';
    // V4.3 Two-Tier Anti-Flash-Dip Stop:
    //  • Broker GTT on Zerodha sits at the unbreakable -18% Catastrophe Floor (survives crashes, zero 1-sec flash-wick stop-outs!)
    //  • Server EOD discipline stop sits at -12% (2 consecutive closes <= -12%)
    const rawBrokerSl = t.role === 'MOMENTUM_LEADER'
      ? (t.catastropheStopPrice || (t.ltp * 0.82))
      : (t.hardStopPrice || (t.ltp * 0.88));
    const sl = !isCashEtf && rawBrokerSl > 0
      ? kite.roundToTick(Math.min(rawBrokerSl, lim * 0.99), tick)
      : 0;
    const eodDisciplineStop = !isCashEtf && t.hardStopPrice > 0
      ? kite.roundToTick(Math.min(t.hardStopPrice, lim * 0.99), tick)
      : 0;
    // Wide +35% momentum runner target so two-leg GTT OCO never chokes multi-month winners
    const tgt = !isCashEtf && sl > 0 ? kite.roundToTick(t.ltp * 1.35, tick) : 0;
    const notionalRs = +(lim * qty).toFixed(2);
    const feeRs = +(notionalRs * ONE_SIDE_STATUTORY).toFixed(2);
    remainingCash = Math.max(0, remainingCash - notionalRs);
    estBuyNotionalRs += notionalRs;
    estTotalFeesRs += feeRs;

    orders.push({
      symbol: sym,
      exchange: 'NSE',
      product: 'CNC',
      side: 'BUY',
      bucket: 'DUAL_MOMENTUM_V4',
      role: t.role,
      heldQty,
      targetQty: t.targetQty,
      qty,
      ltp: +t.ltp.toFixed(2),
      limitPrice: lim,
      stopLoss: sl,
      eodDisciplineStop,
      target: tgt,
      notionalRs,
      estFeeRs: feeRs,
      willAttachGtt: !isCashEtf && Boolean(cfg.autoAttachGtt) && sl > 0,
      allowAddToExisting: heldQty > 0,
      fipSmoothness: t.fipSmoothness ?? null,
      qScore: t.qScore ?? null,
      qualityGrade: t.qualityGrade ?? null,
      mlProbPct: t.mlProbPct ?? null,
      corpActionWarning: t.corpActionBlocked ? t.corpActionAlert : null,
      reason: `V4.3 ${t.role}${t.qScore != null ? ` · Q:${t.qScore}(${t.qualityGrade})` : ''}${t.fipSmoothness != null ? ` · FIP:${t.fipSmoothness}` : ''}${sl > 0 ? ` · -18% Broker GTT ₹${sl} (-12% 2D EOD ₹${eodDisciplineStop})` : ''}`
    });
  }

  return {
    ok: true,
    strategyId: ev.strategyId,
    asOfDate: ev.asOfDate,
    brokerConnected: brokerConn,
    dryRun: !brokerConn,
    capital: ev.capital,
    regime: ev.regime,
    weights: ev.weights,
    availableCashRs: +rawAvailableCash.toFixed(2),
    spendableCashRs: +spendableCashBase.toFixed(2),
    estBuyNotionalRs: +estBuyNotionalRs.toFixed(2),
    estSellNotionalRs: +estSellNotionalRs.toFixed(2),
    estTotalFeesRs: +estTotalFeesRs.toFixed(2),
    actionableCount: orders.length,
    orders,
    holds,
    ltcgWarnings,
    warnings,
    ignoredLegacyHoldings
  };
}

/**
 * Stages planned live orders in SQLite (`live_staged_orders`) for 1-click user confirmation.
 */
function stageLiveOrders(db, orders = [], { dateIst = null, replaceStaleToday = true, replaceBucketOnly = null } = {}) {
  ensureLiveExecutorSchema(db);
  const kt = getKolkataTime();
  const d = dateIst || kt.dateStr;
  // Clear prior-day stale staged rows AND optionally refresh today's old pre-sync previews so UI never shows stale qtys!
  if (replaceBucketOnly) {
    db.prepare(`UPDATE live_staged_orders SET status = 'EXPIRED' WHERE status = 'STAGED' AND date_ist < ?`).run(d);
    db.prepare(`UPDATE live_staged_orders SET status = 'SUPERSEDED' WHERE status = 'STAGED' AND date_ist = ? AND bucket = ?`).run(d, String(replaceBucketOnly).toUpperCase());
  } else if (replaceStaleToday) {
    db.prepare(`UPDATE live_staged_orders SET status = 'SUPERSEDED' WHERE status = 'STAGED' AND date_ist <= ?`).run(d);
  } else {
    db.prepare(`UPDATE live_staged_orders SET status = 'EXPIRED' WHERE status = 'STAGED' AND date_ist < ?`).run(d);
  }

  const staged = [];
  const expiresAt = new Date(Date.now() + 6 * 3600 * 1000).toISOString();
  for (const o of orders) {
    const existing = db.prepare(`
      SELECT * FROM live_staged_orders
      WHERE date_ist = ? AND symbol = ? AND side = ? AND bucket = ? AND status = 'STAGED'
      LIMIT 1
    `).get(d, o.symbol, o.side, o.bucket);
    if (existing) {
      staged.push(existing);
      continue;
    }
    const id = `LIVE-${d.replace(/-/g, '')}-${o.symbol}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    db.prepare(`
      INSERT INTO live_staged_orders (
        id, date_ist, symbol, exchange, product, side, bucket, qty,
        ltp, limit_price, stop_loss, target, notional_rs, will_attach_gtt, reason, status, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'STAGED', ?, ?)
    `).run(
      id, d, o.symbol, o.exchange || 'NSE', o.product || 'CNC', o.side, o.bucket, o.qty,
      o.ltp, o.limitPrice, o.stopLoss || 0, o.target || 0, o.notionalRs,
      o.willAttachGtt ? 1 : 0, o.reason || '', new Date().toISOString(), expiresAt
    );
    staged.push(db.prepare(`SELECT * FROM live_staged_orders WHERE id = ?`).get(id));
  }
  return staged;
}

function listStagedLiveOrders(db) {
  if (!db) return [];
  ensureLiveExecutorSchema(db);
  const todayIst = getKolkataTime().dateStr;
  db.prepare(`UPDATE live_staged_orders SET status = 'EXPIRED' WHERE status = 'STAGED' AND date_ist < ?`).run(todayIst);
  return db.prepare(`SELECT * FROM live_staged_orders WHERE date_ist = ? AND status = 'STAGED' ORDER BY created_at DESC`).all(todayIst);
}

function cancelStagedLiveOrder(db, id) {
  ensureLiveExecutorSchema(db);
  if (id) {
    db.prepare(`UPDATE live_staged_orders SET status = 'CANCELLED' WHERE id = ? AND status = 'STAGED'`).run(String(id));
  } else {
    db.prepare(`UPDATE live_staged_orders SET status = 'CANCELLED' WHERE status = 'STAGED'`).run();
  }
  return listStagedLiveOrders(db);
}

function listLiveOrders(db, limit = 50) {
  if (!db) return [];
  ensureLiveExecutorSchema(db);
  return db.prepare(`SELECT * FROM live_orders ORDER BY id DESC LIMIT ?`).all(limit);
}

function listGttEditAudits(db, limit = 25) {
  if (!db) return [];
  ensureLiveExecutorSchema(db);
  return db.prepare(`SELECT * FROM gtt_edit_audit ORDER BY id DESC LIMIT ?`).all(limit);
}

/**
 * Guarded Live News-Aware GTT Stop-Loss Editor (`kite.modifyGTT()`):
 * Allows tightening stops on news jumps OR widening up to the unbreakable -18% catastrophe floor
 * during broad macro news dips — with 4 hard anti-blowup rails:
 *  1. Requires explicit 1-click user confirmation (`explicitUserConfirm === true`)
 *  2. Blocks widening downward on MIS / intraday trades (`MIS_WIDEN_BLOCKED`)
 *  3. Blocks widening downward whenever `SEVERE_VETO` company news is active (`SEVERE_NEWS_WIDEN_BLOCKED`)
 *  4. Hard unbreakable `-18%` catastrophe floor (`newSl >= entryPrice * 0.82`) — impossible to remove stops!
 */
async function editLiveGttStopSafely(db, {
  triggerId,
  symbol,
  exchange = 'NSE',
  side = 'SELL',
  product = 'CNC',
  quantity = 1,
  entryPrice = 0,
  currentSl = 0,
  newSl = 0,
  target = 0,
  ltp = 0,
  bucket = 'DUAL_MOMENTUM_V4',
  preset = 'CUSTOM',
  reason = '',
  newsOverride = null,
  kiteClient = kite,
  explicitUserConfirm = false,
  envLiveEnabled = process.env.ENABLE_LIVE_ORDERS === 'true',
  nowDate = new Date()
} = {}) {
  ensureLiveExecutorSchema(db);
  const sym = String(symbol || '').toUpperCase().trim();
  const exch = String(exchange || 'NSE').toUpperCase();
  const prod = String(product || 'CNC').toUpperCase();
  const bkt = String(bucket || 'DUAL_MOMENTUM_V4').toUpperCase();
  const qty = Math.floor(Number(quantity || 0));
  const entry = Number(entryPrice || 0);
  const oldSl = Number(currentSl || 0);
  const curLtp = Number(ltp || entry || 0);
  const tick = kiteClient.getTickSize(sym, exch);
  const roundedNewSl = kiteClient.roundToTick(Number(newSl || 0), tick);
  const roundedTgt = Number(target || 0) > 0
    ? kiteClient.roundToTick(Number(target), tick)
    : kiteClient.roundToTick(Math.max(curLtp, entry) * 1.35, tick);

  if (!explicitUserConfirm) {
    return { ok: false, code: 'EXPLICIT_CONFIRM_REQUIRED', error: 'Live GTT stop edits ALWAYS require explicit 1-click confirmation.' };
  }
  if (!triggerId || !sym || qty < 1 || !(roundedNewSl > 0) || !(curLtp > 0)) {
    return { ok: false, code: 'INVALID_PARAMS', error: 'triggerId, symbol, qty, ltp, and positive newSl are required.' };
  }
  if (side === 'SELL' && roundedNewSl >= curLtp * 0.995) {
    return { ok: false, code: 'GEOMETRY_ERROR', error: `Stop-loss ₹${roundedNewSl} must stay at least 0.5% below current LTP ₹${curLtp}.` };
  }

  // Check live company news catalyst status (zero extra API cost — reads local SQLite RSS/Claude cache)
  let newsCheck = newsOverride;
  if (!newsCheck) {
    try {
      const newsEngine = require('./news_catalyst_engine');
      newsCheck = newsEngine.getSymbolNewsCheck(db, sym);
    } catch (_) {
      newsCheck = { verdict: 'NEUTRAL', topHeadlines: [] };
    }
  }
  const newsVerdict = String(newsCheck?.verdict || 'NEUTRAL').toUpperCase();
  const newsHeadline = newsCheck?.topHeadlines?.[0]?.title || null;
  const isWideningDown = side === 'SELL' && oldSl > 0 && roundedNewSl < oldSl;

  // Hard Safety Rails against emotional stop widening on disasters
  if (isWideningDown) {
    if (prod === 'MIS' || bkt === 'S6_MIS_INTRADAY' || bkt === 'MIS_INTRADAY') {
      return { ok: false, code: 'MIS_WIDEN_BLOCKED', error: 'Widening stop-loss on intraday MIS positions is strictly prohibited.' };
    }
    if (newsVerdict === 'SEVERE_VETO') {
      return {
        ok: false,
        code: 'SEVERE_NEWS_WIDEN_BLOCKED',
        newsVerdict,
        newsHeadline,
        error: `Widening stop on ${sym} is BLOCKED due to active SEVERE_VETO company news (${newsHeadline || 'adverse catalyst'}). Tighten stop or use Stage News Exit instead.`
      };
    }
  }
  if (side === 'SELL' && entry > 0) {
    const catastropheFloor = kiteClient.roundToTick(entry * 0.82, tick);
    if (roundedNewSl < catastropheFloor) {
      return {
        ok: false,
        code: 'CATASTROPHE_FLOOR_BREACH',
        catastropheFloor,
        error: `Stop-loss ₹${roundedNewSl} breaches the unbreakable -18% Catastrophe Floor (₹${catastropheFloor} for entry ₹${entry}).`
      };
    }
  }

  const cfg = getLiveConfig(db);
  const dateIst = getKolkataTime(nowDate).dateStr;
  const wantsReal = Boolean(envLiveEnabled) && cfg.mode !== 'PAPER' && Boolean(kiteClient?.loadSession && kiteClient.loadSession());

  let modRes = null;
  try {
    modRes = await kiteClient.modifyGTT(triggerId, {
      tradingsymbol: sym,
      exchange: exch,
      side,
      entry: curLtp,
      stoploss: roundedNewSl,
      target: Math.max(roundedTgt, kiteClient.roundToTick(curLtp * 1.02, tick)),
      quantity: qty,
      product: prod
    }, wantsReal);
  } catch (err) {
    return { ok: false, code: 'BROKER_MODIFY_ERROR', error: err.message };
  }

  const status = wantsReal ? 'MODIFIED_LIVE' : 'MODIFIED_SIM';
  const info = db.prepare(`
    INSERT INTO gtt_edit_audit (
      date_ist, trigger_id, symbol, bucket, preset, old_sl, new_sl,
      entry_price, ltp, news_verdict, news_headline, reason, simulated, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    dateIst, String(triggerId), sym, bkt, String(preset || 'CUSTOM'), oldSl, roundedNewSl,
    entry, curLtp, newsVerdict, newsHeadline, String(reason || ''), wantsReal ? 0 : 1, status, nowDate.toISOString()
  );

  return {
    ok: true,
    live: wantsReal,
    simulated: !wantsReal,
    auditId: Number(info.lastInsertRowid),
    triggerId: String(triggerId),
    symbol: sym,
    bucket: bkt,
    preset: String(preset || 'CUSTOM'),
    oldSl,
    newSl: roundedNewSl,
    target: roundedTgt,
    newsVerdict,
    newsHeadline,
    status,
    brokerResponse: modRes
  };
}

/**
 * 1-Click Safe News Exit Staging (`SEMI_AUTO` — never fires without human confirmation!):
 * Stages a marketable LIMIT SELL order into `live_staged_orders` without overwriting other staged orders.
 */
function stageImmediateNewsExit(db, {
  symbol,
  qty,
  ltp,
  bucket = 'DUAL_MOMENTUM_V4',
  exchange = 'NSE',
  product = 'CNC',
  reason = 'Breaking negative news exit',
  dateIst = null
} = {}) {
  ensureLiveExecutorSchema(db);
  const sym = String(symbol || '').toUpperCase().trim();
  const q = Math.floor(Number(qty || 0));
  const px = Number(ltp || 0);
  if (!sym || q < 1 || !(px > 0)) {
    return { ok: false, code: 'INVALID_PARAMS', error: 'symbol, positive qty, and ltp are required to stage a news exit.' };
  }
  const lim = kite.computeMarketableLimitPrice(px, 'SELL', sym, exchange, 0.002);
  const order = {
    symbol: sym,
    exchange: String(exchange || 'NSE').toUpperCase(),
    product: String(product || 'CNC').toUpperCase(),
    side: 'SELL',
    bucket: String(bucket || 'DUAL_MOMENTUM_V4').toUpperCase(),
    qty: q,
    ltp: +px.toFixed(2),
    limitPrice: lim,
    stopLoss: 0,
    target: 0,
    notionalRs: +(lim * q).toFixed(2),
    willAttachGtt: false,
    reason: `⚡ NEWS EXIT: ${reason}`
  };
  const staged = stageLiveOrders(db, [order], { dateIst, replaceStaleToday: false });
  return { ok: true, staged: staged[0] || null, order };
}

/**
 * 9-Point Live Pre-Flight Readiness Report.
 */
async function runLivePreflight(db, {
  kiteClient = kite,
  killSwitchState = { active: false },
  circuitBreakerState = { tripped: false },
  liveQuotes = {},
  nowDate = new Date(),
  envLiveEnabled = process.env.ENABLE_LIVE_ORDERS === 'true'
} = {}) {
  ensureLiveExecutorSchema(db);
  const config = getLiveConfig(db);
  const broker = await fetchBrokerSnapshot(kiteClient);
  const mkt = isWithinNseLiveWindow(nowDate);
  const todayCountRow = db.prepare(`SELECT COUNT(*) AS n FROM live_orders WHERE date_ist = ? AND status NOT IN ('REJECTED', 'FAILED')`).get(mkt.dateIst);
  const todayLiveOrdersCount = Number(todayCountRow?.n || 0);

  const unprovenBlocked = !config.allowedBuckets.includes('MIS_INTRADAY') && !config.allowedBuckets.includes('CNC_SWING');
  const checks = [
    {
      id: 'env_live_cap',
      label: 'Server Live Order Capability (ENABLE_LIVE_ORDERS)',
      passed: Boolean(envLiveEnabled),
      blocking: true,
      detail: envLiveEnabled ? 'ENABLE_LIVE_ORDERS=true armed in daemon' : 'Paper-only mode (ENABLE_LIVE_ORDERS not set)'
    },
    {
      id: 'live_mode',
      label: 'Execution Mode Armed (SEMI_AUTO, SPLIT_AUTO or AUTO_LIVE)',
      passed: config.mode === 'SEMI_AUTO' || config.mode === 'SPLIT_AUTO' || config.mode === 'AUTO_LIVE',
      blocking: true,
      detail: config.mode === 'SEMI_AUTO'
        ? 'SEMI_AUTO (1-click human approval required per order)'
        : (config.mode === 'SPLIT_AUTO'
            ? 'SPLIT_AUTO (Proven Core ETFs & E1 Dip-Buy AUTO; Stocks 1-Click SEMI_AUTO)'
            : (config.mode === 'AUTO_LIVE' ? 'AUTO_LIVE (09:20 IST auto-exec for proven ETFs)' : 'PAPER (simulations only)'))
    },
    {
      id: 'kite_session',
      label: 'Zerodha Kite Daily OAuth Session (Valid Today)',
      passed: broker.connected,
      blocking: true,
      detail: broker.connected
        ? `Connected as ${broker.user} (${broker.userId || 'active'})`
        : 'Not logged in today — click "Connect Zerodha Kite" after 06:00 IST'
    },
    {
      id: 'broker_margin',
      label: 'Live Zerodha Equity Cash Margin Synced (≥ ₹1,000)',
      passed: broker.connected && broker.equityAvailableCash >= 1000,
      blocking: true,
      detail: broker.connected
        ? `Available Cash: ₹${broker.equityAvailableCash.toLocaleString('en-IN')} (Buffer: ₹${config.minCashBufferRs})`
        : 'Connect Kite to verify live equity balance'
    },
    {
      id: 'holdings_sync',
      label: 'Zerodha Holdings & Open Orders Reconciled (Anti-Duplicate)',
      passed: broker.connected,
      blocking: true,
      detail: broker.connected
        ? `${broker.holdingsCount} Demat holdings · ${broker.openOrdersCount} open orders · ${broker.activeGttSyms.length} active GTTs`
        : 'Awaiting Kite login to verify existing Demat holdings'
    },
    {
      id: 'kill_switch',
      label: 'Global Emergency Kill Switch Disarmed',
      passed: !killSwitchState?.active,
      blocking: true,
      detail: killSwitchState?.active ? `ENGAGED: ${killSwitchState.reason || 'Halted'}` : 'DISARMED (Clear)'
    },
    {
      id: 'circuit_breaker',
      label: 'Daily Loss Circuit Breaker Green',
      passed: !circuitBreakerState?.tripped,
      blocking: true,
      detail: circuitBreakerState?.tripped ? (circuitBreakerState.message || 'Tripped') : 'Within daily loss cap'
    },
    {
      id: 'market_hours',
      label: 'NSE Cash Live Execution Window (09:16–15:20 IST)',
      passed: mkt.open,
      blocking: true,
      detail: mkt.reason
    },
    {
      id: 'proven_buckets_guard',
      label: 'Proven-Only Bucket Guard (Unproven MIS/Swing Blocked)',
      passed: unprovenBlocked,
      blocking: false,
      detail: unprovenBlocked
        ? `Allowed: ${config.allowedBuckets.join(', ')}`
        : `WARNING: Unproven bucket enabled (${config.allowedBuckets.join(', ')})`
    }
  ];

  const passedChecks = checks.filter(c => c.passed).length;
  const readyNow = checks.filter(c => c.blocking).every(c => c.passed);
  const readyForMorningOpen = checks.filter(c => c.blocking && c.id !== 'market_hours' && c.id !== 'kite_session' && c.id !== 'broker_margin' && c.id !== 'holdings_sync').every(c => c.passed);

  const plan = planLiveAllWeatherOrders(db, { broker, liveQuotes, config });
  const stagedOrders = listStagedLiveOrders(db);

  return {
    ok: true,
    checkedAt: nowDate.toISOString(),
    dateIst: mkt.dateIst,
    timeIst: mkt.timeIst,
    envLiveEnabled: Boolean(envLiveEnabled),
    readyNow,
    readyForMorningOpen,
    passedChecks,
    totalChecks: checks.length,
    checks,
    config,
    broker,
    todayLiveOrdersCount,
    remainingDailyOrders: Math.max(0, config.maxDailyOrders - todayLiveOrdersCount),
    plan,
    stagedOrders
  };
}

/**
 * Safely executes ONE approved live/simulated order with all hard guards,
 * SQLite idempotency lock, marketable LIMIT pricing, and automatic GTT OCO.
 */
async function executeLiveOrder(db, orderReq, {
  kiteClient = kite,
  killSwitchState = { active: false },
  circuitBreakerState = { tripped: false },
  explicitUserConfirm = false,
  bypassMarketHoursForTest = false,
  nowDate = new Date(),
  envLiveEnabled = process.env.ENABLE_LIVE_ORDERS === 'true'
} = {}) {
  ensureLiveExecutorSchema(db);
  const cfg = getLiveConfig(db);
  const mkt = isWithinNseLiveWindow(nowDate);
  const dateIst = mkt.dateIst;

  const symbol = String(orderReq.symbol || orderReq.tradingsymbol || '').toUpperCase();
  const exchange = String(orderReq.exchange || 'NSE').toUpperCase();
  const product = String(orderReq.product || 'CNC').toUpperCase();
  const side = String(orderReq.side || orderReq.transaction_type || 'BUY').toUpperCase();
  const bucket = String(orderReq.bucket || 'ALL_WEATHER_NIFTY').toUpperCase();
  const qty = Math.floor(Number(orderReq.qty || orderReq.quantity || 0));
  const ltp = Number(orderReq.ltp || orderReq.price || 0);
  const tick = kiteClient.getTickSize(symbol, exchange);
  const limitPrice = kiteClient.roundToTick(
    Number(orderReq.limitPrice || orderReq.limit_price || kiteClient.computeMarketableLimitPrice(ltp, side, symbol, exchange, 0.0015)),
    tick
  );
  const stopLoss = Number(orderReq.stopLoss || orderReq.stop_loss || 0) > 0
    ? kiteClient.roundToTick(Number(orderReq.stopLoss || orderReq.stop_loss), tick)
    : 0;
  const target = Number(orderReq.target || 0) > 0
    ? kiteClient.roundToTick(Number(orderReq.target), tick)
    : 0;
  const notionalRs = +(limitPrice * qty).toFixed(2);
  const idempotencyKey = String(orderReq.idempotencyKey || `${dateIst}:${symbol}:${side}:${bucket}`);

  // ── HARD SAFETY GATES (UNBYPASSABLE) ──
  if (killSwitchState?.active) {
    return { ok: false, code: 'KILL_SWITCH', error: `🛑 Kill Switch ACTIVE (${killSwitchState.reason || 'Halted'})` };
  }
  if (circuitBreakerState?.tripped) {
    return { ok: false, code: 'CIRCUIT_BREAKER', error: circuitBreakerState.message || 'Daily loss circuit breaker tripped' };
  }
  if (!symbol || qty < 1 || !(limitPrice > 0)) {
    return { ok: false, code: 'INVALID_PARAMS', error: 'Symbol, positive integer qty, and valid limitPrice are required.' };
  }
  // Hard T-6 Trading-Day MCX Tender-Period Expiry & Rollover Guard (blocks new MCX entries inside T-6)
  if (exchange === 'MCX') {
    const mcxGuard = checkMcxExpiryRolloverGuard(symbol, exchange, {
      nowDate,
      isClosingPosition: Boolean(orderReq.isClosingPosition),
      rollBufferTradingDays: 6
    });
    if (mcxGuard.blocked) {
      return {
        ok: false,
        code: mcxGuard.code || 'MCX_TENDER_ROLLOVER_BLOCK',
        nextContractSymbol: mcxGuard.nextContractSymbol || null,
        tradingDaysLeft: mcxGuard.tradingDaysLeft,
        error: mcxGuard.reason
      };
    }
  }
  const isManualConfirmProven = PROVEN_MANUAL_CONFIRM_BUCKETS.has(bucket);
  if (!cfg.allowedBuckets.includes(bucket)) {
    if (isManualConfirmProven) {
      if (!explicitUserConfirm) {
        return { ok: false, code: 'EXPLICIT_CONFIRM_REQUIRED', error: `Bucket ${bucket} (16Y Dual-Momentum V4.1) requires explicit 1-click user confirmation — never unattended auto-execution.` };
      }
    } else {
      return { ok: false, code: 'BUCKET_BLOCKED', error: `Bucket ${bucket} is NOT approved for live money. Allowed: ${cfg.allowedBuckets.join(', ')}` };
    }
  }
  const isCoreEtfOrder = PROVEN_ETF_AUTO_BUCKETS.has(bucket);
  let netEqForCap = 15000;
  try {
    const snap = db.prepare(`SELECT total_real_equity FROM zerodha_account_snapshots ORDER BY date_ist DESC LIMIT 1`).get();
    if (Number(snap?.total_real_equity || 0) > netEqForCap) netEqForCap = Number(snap.total_real_equity);
  } catch (_) {}
  const effectiveNotionalCap = computeDynamicOrderCap(netEqForCap, cfg, { isCoreEtf: isCoreEtfOrder });
  if (notionalRs > effectiveNotionalCap) {
    return { ok: false, code: 'NOTIONAL_CAP', error: `Order notional ₹${notionalRs} exceeds dynamic cap ₹${effectiveNotionalCap} (equity ₹${Math.round(netEqForCap)}).` };
  }
  if (side === 'BUY' && stopLoss > 0 && stopLoss >= limitPrice) {
    return { ok: false, code: 'GEOMETRY_ERROR', error: `BUY stopLoss (₹${stopLoss}) must be below limitPrice (₹${limitPrice}).` };
  }

  // Daily live order count cap
  const countRow = db.prepare(`SELECT COUNT(*) AS n FROM live_orders WHERE date_ist = ? AND status NOT IN ('REJECTED', 'FAILED')`).get(dateIst);
  if (Number(countRow?.n || 0) >= cfg.maxDailyOrders) {
    return { ok: false, code: 'DAILY_ORDER_CAP', error: `Max ${cfg.maxDailyOrders} live orders/day reached (${countRow.n} placed today).` };
  }

  // Idempotency duplicate lock
  const dup = db.prepare(`SELECT id, order_id, status FROM live_orders WHERE idempotency_key = ?`).get(idempotencyKey);
  if (dup) {
    return { ok: false, code: 'DUPLICATE_LOCK', error: `Duplicate order blocked: ${idempotencyKey} already recorded (#${dup.id}, ${dup.order_id || dup.status}).` };
  }

  // Decide whether this actually hits real Zerodha API or simulates safely
  const isProvenEtfBucket = PROVEN_ETF_AUTO_BUCKETS.has(bucket);
  const wantsRealFire = Boolean(envLiveEnabled) && (
    (cfg.mode === 'AUTO_LIVE' && (!isManualConfirmProven || Boolean(explicitUserConfirm))) ||
    (cfg.mode === 'SPLIT_AUTO' && (isProvenEtfBucket || Boolean(explicitUserConfirm))) ||
    (cfg.mode === 'SEMI_AUTO' && Boolean(explicitUserConfirm))
  );

  if (wantsRealFire) {
    if (!bypassMarketHoursForTest && !mkt.open) {
      return { ok: false, code: 'MARKET_CLOSED', error: `Live orders blocked outside NSE hours: ${mkt.reason}` };
    }
    const broker = await fetchBrokerSnapshot(kiteClient);
    if (!broker.connected) {
      return { ok: false, code: 'KITE_NOT_CONNECTED', error: `Kite session not active: ${broker.error || 'Login at /api/kite/login first.'}` };
    }
    if (broker.openOrdersBySym[symbol]) {
      return { ok: false, code: 'OPEN_ORDER_EXISTS', error: `Zerodha already has an open order for ${symbol}. Preventing duplicate.` };
    }
    if (side === 'BUY') {
      if (Number(broker.heldQtyBySym[symbol] || 0) > 0 && !orderReq.allowAddToExisting) {
        return { ok: false, code: 'ALREADY_HELD', error: `Zerodha Demat already holds ${broker.heldQtyBySym[symbol]} shares of ${symbol}. Preventing double-buy.` };
      }
      if (broker.equityAvailableCash < notionalRs + cfg.minCashBufferRs) {
        return {
          ok: false,
          code: 'INSUFFICIENT_MARGIN',
          error: `Zerodha cash ₹${broker.equityAvailableCash} < required ₹${(notionalRs + cfg.minCashBufferRs).toFixed(2)} (incl. ₹${cfg.minCashBufferRs} buffer).`
        };
      }
    } else if (side === 'SELL') {
      const held = Number(broker.heldQtyBySym[symbol] || 0);
      if (held < qty) {
        return { ok: false, code: 'INSUFFICIENT_HOLDINGS', error: `Cannot SELL ${qty} ${symbol}: Zerodha holds only ${held}.` };
      }
    }
  }

  // Place Broker Order (LIMIT order with exchange tick rounding)
  let orderRes = null;
  let gttRes = null;
  let orderId = null;
  let gttTriggerId = null;
  try {
    orderRes = await kiteClient.placeOrder({
      exchange,
      tradingsymbol: symbol,
      transaction_type: side,
      order_type: 'LIMIT',
      quantity: qty,
      product,
      price: limitPrice,
      validity: 'DAY',
      tag: bucket === 'DUAL_MOMENTUM_V4' ? 'AGY_MOMV4' : 'AGY_AWV2'
    }, wantsRealFire);
    orderId = String(orderRes?.data?.order_id || orderRes?.order_id || '');

    // Automatically attach two-leg GTT OCO on BUY CNC entries (except LIQUIDBEES cash-equivalent)
    const shouldAttachGtt = side === 'BUY'
      && (orderReq.willAttachGtt !== false && cfg.autoAttachGtt)
      && symbol !== 'LIQUIDBEES'
      && stopLoss > 0
      && target > limitPrice;

    if (shouldAttachGtt) {
      try {
        gttRes = await kiteClient.placeGTT({
          exchange,
          tradingsymbol: symbol,
          side: 'SELL',
          quantity: qty,
          product,
          entry: limitPrice,
          last_price: ltp || limitPrice,
          stoploss: stopLoss,
          target
        }, wantsRealFire);
        gttTriggerId = String(gttRes?.data?.trigger_id || gttRes?.trigger_id || '');
      } catch (gttErr) {
        gttRes = { error: gttErr.message };
      }
    }

    const status = wantsRealFire ? 'SUBMITTED_LIVE' : 'SIMULATED';
    const info = db.prepare(`
      INSERT INTO live_orders (
        date_ist, idempotency_key, symbol, exchange, product, side, bucket, qty,
        ltp, limit_price, stop_loss, target, notional_rs, order_id, gtt_trigger_id,
        mode, simulated, status, reason, broker_payload, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      dateIst, idempotencyKey, symbol, exchange, product, side, bucket, qty,
      ltp, limitPrice, stopLoss, target, notionalRs, orderId, gttTriggerId,
      cfg.mode, wantsRealFire ? 0 : 1, status, orderReq.reason || '',
      JSON.stringify({ orderRes, gttRes }).slice(0, 1500),
      nowDate.toISOString()
    );

    if (orderReq.stagedId) {
      db.prepare(`UPDATE live_staged_orders SET status = ? WHERE id = ?`).run(status, String(orderReq.stagedId));
    }

    return {
      ok: true,
      live: wantsRealFire,
      simulated: !wantsRealFire,
      recordId: Number(info.lastInsertRowid),
      orderId,
      gttTriggerId,
      symbol,
      side,
      qty,
      limitPrice,
      stopLoss,
      target,
      notionalRs,
      status,
      gttError: gttRes?.error || null
    };
  } catch (err) {
    db.prepare(`
      INSERT OR IGNORE INTO live_orders (
        date_ist, idempotency_key, symbol, exchange, product, side, bucket, qty,
        ltp, limit_price, stop_loss, target, notional_rs, order_id, gtt_trigger_id,
        mode, simulated, status, reason, broker_payload, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, 'FAILED', ?, ?, ?)
    `).run(
      dateIst, `${idempotencyKey}:ERR:${Date.now()}`, symbol, exchange, product, side, bucket, qty,
      ltp, limitPrice, stopLoss, target, notionalRs,
      cfg.mode, wantsRealFire ? 0 : 1, err.message, JSON.stringify({ error: err.message }), nowDate.toISOString()
    );
    return { ok: false, code: 'BROKER_ERROR', error: err.message };
  }
}

/**
 * S6 v2 Gate-Locked Live Zerodha MIS Staging (`SEMI_AUTO` ONLY — NEVER unattended full-auto!).
 * Hard-locked behind the 40-trade Clean-Room Shadow Promotion Gate (`READY_BOTH_SIDES`,
 * `READY_SHORT_ONLY_HEDGE`, `READY_LONG_ONLY`, or `READY_FOR_LIVE_MIS`) AND live tick
 * slippage budget (<= 8.0 bps/side). Stages entry + paired SL-M stop-loss for 1-click approval.
 */
function stageS6IntradayLiveOrder(db, {
  symbol,
  side = 'BUY',
  entryPrice,
  stopLoss,
  capital = 15000,
  rvol = 0,
  claudeVerdict = 'UNVERIFIED',
  nowDate = new Date()
} = {}) {
  ensureLiveExecutorSchema(db);
  const sym = String(symbol || '').toUpperCase().trim();
  const dir = String(side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
  const nowIst = intradayEngine.getNowIst(nowDate);

  // 1. HARD 40-TRADE SHADOW PROMOTION GATE (Zero premature real-money risk!)
  const ledger = intradayEngine.getPaperLedgerSummary(db, capital);
  const gate = ledger.promotionGate || {};
  const allowedStatuses = new Set(['READY_BOTH_SIDES', 'READY_SHORT_ONLY_HEDGE', 'READY_LONG_ONLY', 'READY_FOR_LIVE_MIS']);
  if (!allowedStatuses.has(gate.status)) {
    return {
      ok: false,
      code: gate.status === 'SLIPPAGE_BREACH_HOLD' ? 'SLIPPAGE_BREACH_HOLD' : 'S6_SHADOW_GATE_LOCKED',
      gateStatus: gate.status,
      tradesDone: gate.tradesDone || 0,
      tradesRequired: gate.tradesRequired || 40,
      error: `Live MIS LOCKED by 40-Trade Shadow Gate (${gate.status}: ${gate.tradesDone || 0}/${gate.tradesRequired || 40} clean-room trades). ${gate.message || ''}`
    };
  }
  if (gate.status === 'READY_SHORT_ONLY_HEDGE' && dir !== 'SELL') {
    return {
      ok: false,
      code: 'S6_SIDE_BLOCKED_BY_GATE',
      gateStatus: gate.status,
      error: `Shadow Gate approved SHORT-ONLY HEDGE (SELL PF ${ledger.bySide?.SELL?.netPf}x vs BUY PF ${ledger.bySide?.BUY?.netPf}x). Live BUY orders are blocked.`
    };
  }
  if (gate.status === 'READY_LONG_ONLY' && dir !== 'BUY') {
    return {
      ok: false,
      code: 'S6_SIDE_BLOCKED_BY_GATE',
      gateStatus: gate.status,
      error: `Shadow Gate approved LONG-ONLY (BUY PF ${ledger.bySide?.BUY?.netPf}x vs SELL PF ${ledger.bySide?.SELL?.netPf}x). Live SELL orders are blocked.`
    };
  }
  if (!ledger.slippageAudit?.withinStressBudget) {
    return {
      ok: false,
      code: 'SLIPPAGE_BREACH_HOLD',
      error: `Measured slippage (${ledger.slippageAudit?.avgEntrySlipBps} bps/side) breaches 8.0 bps/side limit.`
    };
  }

  // 2. CAS Safe Time Cutoff (refuse new live MIS entries past 14:45 IST)
  if (nowIst.mins >= 14 * 60 + 45) {
    return { ok: false, code: 'PAST_MIS_ENTRY_CUTOFF', error: 'No new live MIS entries after 14:45 IST (CAS 15:08 square-off guard).' };
  }

  // 3. Exact Zero-Assumption MIS Plan (2% max risk, 3x MIS cap, 0.025% NSE MIS STT)
  const plan = intradayEngine.calculateMisTradePlan({ symbol: sym, side: dir, entryPrice, stopLoss, capital });
  if (!plan.valid) {
    return { ok: false, code: 'INVALID_MIS_PLAN', error: `MIS sizing rejected: ${plan.reason}` };
  }

  // 4. Max 2 live S6 MIS trades/day + Duplicate Symbol Lock
  const todayLiveMis = db.prepare(`
    SELECT symbol FROM live_orders
    WHERE date_ist = ? AND bucket = 'S6_MIS_INTRADAY' AND status NOT IN ('REJECTED', 'FAILED')
  `).all(nowIst.date);
  if (todayLiveMis.length >= 2) {
    return { ok: false, code: 'S6_LIVE_DAILY_CAP', error: 'Max 2 live S6 MIS trades/day already placed today.' };
  }
  if (todayLiveMis.some(r => r.symbol === sym)) {
    return { ok: false, code: 'S6_LIVE_DUPLICATE_LOCK', error: `${sym} already executed live today.` };
  }

  const tick = p => +(Math.round(Number(p) / 0.05) * 0.05).toFixed(2);
  const limitPrice = tick(dir === 'BUY' ? plan.entryPrice * 1.002 : plan.entryPrice * 0.998);
  const stopRounded = tick(plan.stopLoss);
  const id = `S6MIS_${nowIst.date.replace(/-/g, '')}_${sym}_${dir}_${Date.now().toString(36).slice(-4)}`;
  const reason = `S6 v2 MIS ${dir} (RVOL ${rvol}x · Claude:${claudeVerdict} · Gate:${gate.status} · Paired SL-M ₹${stopRounded} · Auto-SqOff 15:08 IST CAS)`;

  db.prepare(`
    INSERT INTO live_staged_orders (
      id, date_ist, symbol, exchange, product, side, bucket, qty, ltp, limit_price,
      stop_loss, target, notional_rs, will_attach_gtt, reason, status, created_at, expires_at
    ) VALUES (?, ?, ?, 'NSE', 'MIS', ?, 'S6_MIS_INTRADAY', ?, ?, ?, ?, ?, ?, 0, ?, 'STAGED', ?, ?)
  `).run(
    id, nowIst.date, sym, dir, plan.qty, plan.entryPrice, limitPrice, stopRounded,
    plan.target2R, plan.notionalRs, reason, nowDate.toISOString(),
    new Date(nowDate.getTime() + 15 * 60 * 1000).toISOString()
  );

  return {
    ok: true,
    stagedId: id,
    gateStatus: gate.status,
    mode: 'SEMI_AUTO_1CLICK_ONLY',
    symbol: sym,
    side: dir,
    product: 'MIS',
    qty: plan.qty,
    limitPrice,
    pairedStopLossSlm: stopRounded,
    notionalRs: plan.notionalRs,
    exactRiskRs: plan.exactRiskRs,
    statutoryFeesRs: plan.statutoryFeesRs,
    casAutoSquareOff: '15:08 IST (4m before Zerodha 15:12 CAS sweep)',
    reason
  };
}

/**
 * Executes a 1-click confirmed S6 MIS staged order on Zerodha Kite + IMMEDIATELY attaches
 * a paired opposite-side protective SL-M Stop-Loss order.
 */
async function executeS6IntradayLiveOrder(db, stagedId, {
  kiteClient = kite,
  explicitUserConfirm = false,
  envLiveEnabled = process.env.ENABLE_LIVE_ORDERS === 'true',
  killSwitchState = { active: false },
  nowDate = new Date()
} = {}) {
  ensureLiveExecutorSchema(db);
  if (!explicitUserConfirm) {
    return { ok: false, code: 'EXPLICIT_CONFIRM_REQUIRED', error: 'S6 MIS live orders ALWAYS require explicit 1-click SEMI_AUTO confirmation.' };
  }
  if (killSwitchState?.active) {
    return { ok: false, code: 'KILL_SWITCH_ACTIVE', error: 'Emergency Kill Switch is engaged.' };
  }
  const st = db.prepare(`SELECT * FROM live_staged_orders WHERE id = ? AND bucket = 'S6_MIS_INTRADAY' AND status = 'STAGED'`).get(String(stagedId));
  if (!st) return { ok: false, code: 'STAGED_NOT_FOUND', error: 'Staged S6 MIS order not found or already processed.' };

  const wantsReal = Boolean(envLiveEnabled && kiteClient?.loadSession && kiteClient.loadSession());
  const exitSide = st.side === 'BUY' ? 'SELL' : 'BUY';
  let entryOrderId = `SIM_MIS_${Date.now()}`;
  let slOrderId = `SIM_SLM_${Date.now()}`;
  let status = 'OPEN_MIS_SIM';

  if (wantsReal) {
    const entryResp = await kiteClient.placeOrder({
      exchange: 'NSE',
      tradingsymbol: st.symbol,
      transaction_type: st.side,
      quantity: st.qty,
      order_type: 'LIMIT',
      price: st.limit_price,
      product: 'MIS',
      validity: 'DAY',
      tag: 'S6V2_ENTRY'
    });
    entryOrderId = String(entryResp?.order_id || entryResp?.data?.order_id || '');
    // Immediately attach paired opposite-side SL-M protective stop-loss!
    const slResp = await kiteClient.placeOrder({
      exchange: 'NSE',
      tradingsymbol: st.symbol,
      transaction_type: exitSide,
      quantity: st.qty,
      order_type: 'SL-M',
      trigger_price: st.stop_loss,
      product: 'MIS',
      validity: 'DAY',
      tag: 'S6V2_SLM'
    }).catch(err => ({ error: err.message }));
    slOrderId = String(slResp?.order_id || slResp?.data?.order_id || '');
    status = 'OPEN_MIS';
  }

  db.prepare(`UPDATE live_staged_orders SET status = 'EXECUTED' WHERE id = ?`).run(st.id);
  const idem = `S6MIS:${st.date_ist}:${st.symbol}:${st.side}`;
  db.prepare(`
    INSERT OR IGNORE INTO live_orders (
      date_ist, idempotency_key, symbol, exchange, product, side, bucket, qty,
      ltp, limit_price, stop_loss, target, notional_rs, order_id, gtt_trigger_id,
      mode, simulated, status, reason, broker_payload, created_at
    ) VALUES (?, ?, ?, 'NSE', 'MIS', ?, 'S6_MIS_INTRADAY', ?, ?, ?, ?, ?, ?, ?, ?, 'SEMI_AUTO', ?, ?, ?, ?, ?)
  `).run(
    st.date_ist, idem, st.symbol, st.side, st.qty, st.ltp, st.limit_price,
    st.stop_loss, st.target, st.notional_rs, entryOrderId, slOrderId,
    wantsReal ? 0 : 1, status, st.reason, JSON.stringify({ slOrderId, stagedId: st.id }), nowDate.toISOString()
  );

  return { ok: true, live: wantsReal, symbol: st.symbol, side: st.side, qty: st.qty, entryOrderId, slOrderId, stopLoss: st.stop_loss, status };
}

/**
 * HARD 15:08 IST CAS AUTO-SQUARE-OFF SWEEP FOR LIVE S6 MIS POSITIONS:
 * Cancels paired protective SL-M triggers and places MARKET MIS exits 4 minutes BEFORE
 * Zerodha's 15:12 IST CAS RMS sweep -> guarantees ZERO ₹50+18% GST (₹59) penalties!
 */
async function autoSquareOffLiveMisPositionsAt1508(db, {
  kiteClient = kite,
  envLiveEnabled = process.env.ENABLE_LIVE_ORDERS === 'true',
  nowDate = new Date()
} = {}) {
  ensureLiveExecutorSchema(db);
  const nowIst = intradayEngine.getNowIst(nowDate);
  if (!nowIst.isWeekday || nowIst.mins < 15 * 60 + 8) {
    return { ok: true, triggered: false, squaredOff: [], reason: 'BEFORE_1508_IST' };
  }

  const openRows = db.prepare(`
    SELECT * FROM live_orders
    WHERE date_ist = ? AND bucket = 'S6_MIS_INTRADAY' AND status IN ('OPEN_MIS', 'OPEN_MIS_SIM')
  `).all(nowIst.date);

  const squaredOff = [];
  for (const row of openRows) {
    const isReal = row.simulated === 0 && Boolean(envLiveEnabled && kiteClient?.loadSession && kiteClient.loadSession());
    const exitSide = row.side === 'BUY' ? 'SELL' : 'BUY';
    let exitOrderId = `SIM_CAS1508_${Date.now()}`;
    if (isReal) {
      // 1. Cancel paired SL-M order first so it cannot trigger a double flip!
      if (row.gtt_trigger_id && typeof kiteClient.cancelOrder === 'function') {
        await kiteClient.cancelOrder('regular', row.gtt_trigger_id).catch(() => null);
      }
      // 2. Place immediate MARKET MIS square-off order before 15:12 IST CAS sweep
      const exResp = await kiteClient.placeOrder({
        exchange: 'NSE',
        tradingsymbol: row.symbol,
        transaction_type: exitSide,
        quantity: row.qty,
        order_type: 'MARKET',
        product: 'MIS',
        validity: 'DAY',
        tag: 'S6V2_CAS1508'
      });
      exitOrderId = String(exResp?.order_id || exResp?.data?.order_id || '');
    }
    db.prepare(`UPDATE live_orders SET status = 'SQUARED_OFF_1508_CAS' WHERE id = ?`).run(row.id);
    squaredOff.push({ id: row.id, symbol: row.symbol, exitSide, qty: row.qty, exitOrderId, simulated: !isReal });
  }
  return { ok: true, triggered: true, squaredOff };
}

module.exports = {
  DEFAULT_ALLOWED_BUCKETS,
  PROVEN_ONLY_BUCKETS,
  PROVEN_ETF_AUTO_BUCKETS,
  PROVEN_MANUAL_CONFIRM_BUCKETS,
  computeDynamicOrderCap,
  checkMcxExpiryRolloverGuard,
  evaluateCapitalTierUnlocks,
  ensureLiveExecutorSchema,
  getLiveConfig,
  updateLiveConfig,
  fetchBrokerSnapshot,
  isWithinNseLiveWindow,
  planLiveAllWeatherOrders,
  planLiveMomentumOrders,
  stageLiveOrders,
  listStagedLiveOrders,
  cancelStagedLiveOrder,
  listLiveOrders,
  listGttEditAudits,
  editLiveGttStopSafely,
  stageImmediateNewsExit,
  runLivePreflight,
  executeLiveOrder,
  stageS6IntradayLiveOrder,
  executeS6IntradayLiveOrder,
  autoSquareOffLiveMisPositionsAt1508
};
