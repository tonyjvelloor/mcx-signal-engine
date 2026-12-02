/**
 * Continuous Real Zerodha Account Sync & Portfolio Intelligence (shared/zerodha_sync.js)
 * --------------------------------------------------------------------------------------
 * Keeps SQLite continuously mirrored to your REAL Zerodha Kite account (every 30s when
 * authenticated) and surfaces high-impact real-money operational intelligence:
 *  1. Live Margins, Collateral, Demat Holdings (incl. T+1 unsettled qty), Positions & GTTs
 *  2. Exact Order Fill & Tradebook Reconciliation (/orders + /trades) -> real slippage (bps)
 *  3. Unprotected Demat Holdings Detector (holdings without active Zerodha GTT SL)
 *  4. Real Portfolio Drift vs All-Weather v2 Target, Concentration Risk & Idle Cash Drag
 *  5. Indian Tax Regime Estimator (STCG 20% / LTCG 12.5% + ₹15.34 DP) & Console CSV Import
 *  6. Daily Real Equity Curve & Real Max-Drawdown Persistence in SQLite
 */

'use strict';

const kite = require('../kite');
const { getKolkataTime } = require('./nse_holidays');

const CASH_EQUIVALENT_SYMS = new Set(['LIQUIDBEES', 'LIQUIDCASE', 'LIQUIDETF', 'LIQUIDIETF']);

function ensureZerodhaSyncSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS zerodha_account_snapshots (
      date_ist TEXT PRIMARY KEY,
      user_id TEXT,
      user_name TEXT,
      cash_available REAL DEFAULT 0,
      cash_net REAL DEFAULT 0,
      collateral_margin REAL DEFAULT 0,
      utilised_margin REAL DEFAULT 0,
      commodity_cash REAL DEFAULT 0,
      holdings_invested REAL DEFAULT 0,
      holdings_value REAL DEFAULT 0,
      holdings_pnl REAL DEFAULT 0,
      positions_mtm REAL DEFAULT 0,
      total_real_equity REAL DEFAULT 0,
      holdings_count INTEGER DEFAULT 0,
      open_orders_count INTEGER DEFAULT 0,
      active_gtt_count INTEGER DEFAULT 0,
      unprotected_count INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS zerodha_holdings_mirror (
      symbol TEXT PRIMARY KEY,
      exchange TEXT DEFAULT 'NSE',
      isin TEXT,
      qty INTEGER DEFAULT 0,
      t1_qty INTEGER DEFAULT 0,
      pledged_qty INTEGER DEFAULT 0,
      avg_price REAL DEFAULT 0,
      ltp REAL DEFAULT 0,
      invested_rs REAL DEFAULT 0,
      current_rs REAL DEFAULT 0,
      pnl_rs REAL DEFAULT 0,
      pnl_pct REAL DEFAULT 0,
      day_chg_pct REAL DEFAULT 0,
      has_active_gtt INTEGER DEFAULT 0,
      gtt_sl REAL DEFAULT 0,
      gtt_target REAL DEFAULT 0,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS zerodha_real_trades (
      trade_id TEXT PRIMARY KEY,
      order_id TEXT,
      date_ist TEXT,
      symbol TEXT NOT NULL,
      exchange TEXT DEFAULT 'NSE',
      side TEXT NOT NULL,
      product TEXT DEFAULT 'CNC',
      qty INTEGER NOT NULL,
      fill_price REAL NOT NULL,
      notional_rs REAL DEFAULT 0,
      est_charges_rs REAL DEFAULT 0,
      source TEXT DEFAULT 'KITE_API',
      fill_time TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_zrt_date ON zerodha_real_trades(date_ist);
    CREATE INDEX IF NOT EXISTS idx_zrt_sym ON zerodha_real_trades(symbol);
  `);

  // Safe migration of live_orders fill-reconciliation columns if live_orders exists
  try {
    const cols = db.prepare(`PRAGMA table_info(live_orders)`).all().map(c => c.name);
    if (cols.length > 0) {
      if (!cols.includes('avg_fill_price')) db.exec(`ALTER TABLE live_orders ADD COLUMN avg_fill_price REAL DEFAULT 0`);
      if (!cols.includes('filled_qty')) db.exec(`ALTER TABLE live_orders ADD COLUMN filled_qty INTEGER DEFAULT 0`);
      if (!cols.includes('slippage_bps')) db.exec(`ALTER TABLE live_orders ADD COLUMN slippage_bps REAL DEFAULT 0`);
      if (!cols.includes('broker_status_msg')) db.exec(`ALTER TABLE live_orders ADD COLUMN broker_status_msg TEXT`);
    }
  } catch (_) {}
}

function estimateZerodhaDeliveryCharges(side, notionalRs, product = 'CNC') {
  const n = Math.max(0, Number(notionalRs || 0));
  const isSell = String(side || '').toUpperCase() === 'SELL';
  if (String(product || 'CNC').toUpperCase() === 'CNC') {
    // ₹0 brokerage + ~0.10% STT + ~0.0035% txn/SEBI/stamp + ₹15.34 CDSL DP on SELL
    return +(n * 0.0011 + (isSell ? 15.34 : 0)).toFixed(2);
  }
  // MIS: min(₹20, 0.03%) brokerage + STT on sell + GST/SEBI
  const brok = Math.min(20, n * 0.0003);
  return +(brok * 1.18 + (isSell ? n * 0.00025 : n * 0.00003)).toFixed(2);
}

/**
 * Full real-time sync from Zerodha Kite Connect into SQLite mirror + live_orders fill reconciliation.
 */
async function syncZerodhaAccount(db, {
  kiteClient = kite,
  satelliteReserveRs = 3750,
  nowDate = new Date()
} = {}) {
  ensureZerodhaSyncSchema(db);
  const session = kiteClient.loadSession();
  const kt = getKolkataTime(nowDate);
  const dateIst = kt.dateStr;

  if (!session) {
    return {
      ok: false,
      connected: false,
      syncedAt: nowDate.toISOString(),
      dateIst,
      error: 'No active Kite session today (Zerodha sessions reset daily at 06:00 IST).'
    };
  }

  try {
    const [mRes, hRes, pRes, oRes, tRes, gRes] = await Promise.all([
      kiteClient.getMargins().catch(e => ({ _err: e.message })),
      kiteClient.getHoldings().catch(e => ({ _err: e.message, data: [] })),
      kiteClient.getPositions().catch(e => ({ _err: e.message, data: { net: [], day: [] } })),
      kiteClient.getOrders().catch(e => ({ _err: e.message, data: [] })),
      kiteClient.getTrades().catch(e => ({ _err: e.message, data: [] })),
      kiteClient.getGTTs().catch(e => ({ _err: e.message, data: [] }))
    ]);

    if (mRes._err && String(mRes._err).toLowerCase().includes('token')) {
      return { ok: false, connected: false, syncedAt: nowDate.toISOString(), dateIst, error: mRes._err };
    }

    const eq = mRes?.data?.equity || {};
    const co = mRes?.data?.commodity || {};
    const cashAvailable = +(Number(eq?.available?.live_balance ?? eq?.available?.cash ?? eq?.net ?? 0)).toFixed(2);
    const cashNet = +(Number(eq?.net ?? cashAvailable)).toFixed(2);
    const collateralMargin = +(Number(eq?.available?.collateral ?? 0)).toFixed(2);
    const utilisedMargin = +(Number(eq?.utilised?.debits ?? 0)).toFixed(2);
    const commodityCash = +(Number(co?.available?.live_balance ?? co?.available?.cash ?? co?.net ?? 0)).toFixed(2);

    const holdings = Array.isArray(hRes?.data) ? hRes.data : [];
    const netPositions = Array.isArray(pRes?.data?.net) ? pRes.data.net : [];
    const orders = Array.isArray(oRes?.data) ? oRes.data : [];
    const trades = Array.isArray(tRes?.data) ? tRes.data : [];
    const gtts = Array.isArray(gRes?.data) ? gRes.data : [];

    // Index active GTTs by symbol (extract lower SL & upper Target trigger)
    const gttBySym = {};
    const activeGtts = gtts.filter(g => String(g.status || '').toLowerCase() === 'active');
    for (const g of activeGtts) {
      const sym = String(g?.condition?.tradingsymbol || '').toUpperCase();
      if (!sym) continue;
      const tv = Array.isArray(g?.condition?.trigger_values) ? g.condition.trigger_values.map(Number).sort((a, b) => a - b) : [];
      gttBySym[sym] = {
        id: g.id,
        sl: tv[0] || 0,
        target: tv[1] || tv[0] || 0
      };
    }

    // Build unified real CNC holdings mirror (Demat holdings + today's newly bought CNC net positions)
    const mergedMap = new Map();
    for (const h of holdings) {
      const sym = String(h.tradingsymbol || '').toUpperCase();
      const qty = Number(h.quantity || 0);
      const t1Qty = Number(h.t1_quantity || 0);
      const totalQ = qty + t1Qty;
      if (!sym || totalQ <= 0) continue;
      const avg = Number(h.average_price || 0);
      const ltp = Number(h.last_price || avg);
      const inv = +(avg * totalQ).toFixed(2);
      const cur = +(ltp * totalQ).toFixed(2);
      const pnl = Number.isFinite(Number(h.pnl)) ? +Number(h.pnl).toFixed(2) : +(cur - inv).toFixed(2);
      const pnlPct = inv > 0 ? +((pnl / inv) * 100).toFixed(2) : 0;
      const gtt = gttBySym[sym];
      mergedMap.set(sym, {
        symbol: sym,
        exchange: h.exchange || 'NSE',
        isin: h.isin || '',
        qty,
        t1_qty: t1Qty,
        pledged_qty: Number(h.collateral_quantity || 0),
        avg_price: +avg.toFixed(2),
        ltp: +ltp.toFixed(2),
        invested_rs: inv,
        current_rs: cur,
        pnl_rs: pnl,
        pnl_pct: pnlPct,
        day_chg_pct: +Number(h.day_change_percentage || 0).toFixed(2),
        has_active_gtt: gtt ? 1 : 0,
        gtt_sl: gtt ? gtt.sl : 0,
        gtt_target: gtt ? gtt.target : 0
      });
    }
    // Include today's freshly bought CNC positions not yet in Demat holdings
    for (const p of netPositions) {
      if (String(p.product || '').toUpperCase() !== 'CNC') continue;
      const sym = String(p.tradingsymbol || '').toUpperCase();
      const q = Number(p.quantity || 0);
      if (!sym || q <= 0 || mergedMap.has(sym)) continue;
      const avg = Number(p.average_price || p.buy_price || 0);
      const ltp = Number(p.last_price || avg);
      const inv = +(avg * q).toFixed(2);
      const cur = +(ltp * q).toFixed(2);
      const pnl = +(cur - inv).toFixed(2);
      const gtt = gttBySym[sym];
      mergedMap.set(sym, {
        symbol: sym,
        exchange: p.exchange || 'NSE',
        isin: '',
        qty: 0,
        t1_qty: q,
        pledged_qty: 0,
        avg_price: +avg.toFixed(2),
        ltp: +ltp.toFixed(2),
        invested_rs: inv,
        current_rs: cur,
        pnl_rs: pnl,
        pnl_pct: inv > 0 ? +((pnl / inv) * 100).toFixed(2) : 0,
        day_chg_pct: 0,
        has_active_gtt: gtt ? 1 : 0,
        gtt_sl: gtt ? gtt.sl : 0,
        gtt_target: gtt ? gtt.target : 0
      });
    }

    const mirroredHoldings = [...mergedMap.values()].sort((a, b) => b.current_rs - a.current_rs);
    let holdingsInvested = 0;
    let holdingsValue = 0;
    let holdingsPnl = 0;
    let unprotectedCount = 0;

    if (db) {
      db.exec('BEGIN');
      try {
        db.exec(`DELETE FROM zerodha_holdings_mirror`);
        const insH = db.prepare(`
          INSERT INTO zerodha_holdings_mirror (
            symbol, exchange, isin, qty, t1_qty, pledged_qty, avg_price, ltp,
            invested_rs, current_rs, pnl_rs, pnl_pct, day_chg_pct,
            has_active_gtt, gtt_sl, gtt_target, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const h of mirroredHoldings) {
          holdingsInvested += h.invested_rs;
          holdingsValue += h.current_rs;
          holdingsPnl += h.pnl_rs;
          if (!h.has_active_gtt && !CASH_EQUIVALENT_SYMS.has(h.symbol) && h.current_rs >= 1500) unprotectedCount++;
          insH.run(
            h.symbol, h.exchange, h.isin, h.qty, h.t1_qty, h.pledged_qty, h.avg_price, h.ltp,
            h.invested_rs, h.current_rs, h.pnl_rs, h.pnl_pct, h.day_chg_pct,
            h.has_active_gtt, h.gtt_sl, h.gtt_target, nowDate.toISOString()
          );
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    } else {
      for (const h of mirroredHoldings) {
        holdingsInvested += h.invested_rs;
        holdingsValue += h.current_rs;
        holdingsPnl += h.pnl_rs;
        if (!h.has_active_gtt && !CASH_EQUIVALENT_SYMS.has(h.symbol) && h.current_rs >= 1500) unprotectedCount++;
      }
    }

    const positionsMtm = +netPositions.reduce((s, p) => s + Number(p.m2m ?? p.pnl ?? 0), 0).toFixed(2);
    const openOrders = orders.filter(o => {
      const st = String(o.status || '').toUpperCase();
      return st === 'OPEN' || st === 'TRIGGER PENDING' || st === 'VALIDATION PENDING';
    });
    const totalRealEquity = +(cashAvailable + holdingsValue).toFixed(2);

    // Sync real filled executions from GET /trades into zerodha_real_trades
    let syncedTradesCount = 0;
    if (db && trades.length > 0) {
      const insT = db.prepare(`
        INSERT OR IGNORE INTO zerodha_real_trades (
          trade_id, order_id, date_ist, symbol, exchange, side, product,
          qty, fill_price, notional_rs, est_charges_rs, source, fill_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'KITE_API', ?)
      `);
      for (const tr of trades) {
        const tid = String(tr.trade_id || `${tr.order_id}_${tr.fill_timestamp || Date.now()}`);
        const sym = String(tr.tradingsymbol || '').toUpperCase();
        const side = String(tr.transaction_type || '').toUpperCase();
        const qty = Number(tr.quantity || 0);
        const px = Number(tr.average_price || tr.price || 0);
        if (!sym || qty <= 0 || px <= 0) continue;
        const notional = +(qty * px).toFixed(2);
        const chg = estimateZerodhaDeliveryCharges(side, notional, tr.product || 'CNC');
        const res = insT.run(
          tid, String(tr.order_id || ''), dateIst, sym, tr.exchange || 'NSE', side,
          tr.product || 'CNC', qty, px, notional, chg, String(tr.fill_timestamp || nowDate.toISOString())
        );
        if (res.changes > 0) syncedTradesCount++;
      }
    }

    // Reconcile our local live_orders table against Zerodha's real /orders status & actual fill prices
    const reconciledOrders = reconcileLiveOrdersWithBroker(db, orders);

    // Persist today's real equity snapshot (upserts daily point for real equity curve & drawdown tracking)
    if (db) {
      db.prepare(`
        INSERT INTO zerodha_account_snapshots (
          date_ist, user_id, user_name, cash_available, cash_net, collateral_margin,
          utilised_margin, commodity_cash, holdings_invested, holdings_value, holdings_pnl,
          positions_mtm, total_real_equity, holdings_count, open_orders_count,
          active_gtt_count, unprotected_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(date_ist) DO UPDATE SET
          user_id = excluded.user_id,
          user_name = excluded.user_name,
          cash_available = excluded.cash_available,
          cash_net = excluded.cash_net,
          collateral_margin = excluded.collateral_margin,
          utilised_margin = excluded.utilised_margin,
          commodity_cash = excluded.commodity_cash,
          holdings_invested = excluded.holdings_invested,
          holdings_value = excluded.holdings_value,
          holdings_pnl = excluded.holdings_pnl,
          positions_mtm = excluded.positions_mtm,
          total_real_equity = excluded.total_real_equity,
          holdings_count = excluded.holdings_count,
          open_orders_count = excluded.open_orders_count,
          active_gtt_count = excluded.active_gtt_count,
          unprotected_count = excluded.unprotected_count,
          updated_at = excluded.updated_at
      `).run(
        dateIst, session.user_id || '', session.user_name || session.user_id || '',
        cashAvailable, cashNet, collateralMargin, utilisedMargin, commodityCash,
        +holdingsInvested.toFixed(2), +holdingsValue.toFixed(2), +holdingsPnl.toFixed(2),
        positionsMtm, totalRealEquity, mirroredHoldings.length, openOrders.length,
        activeGtts.length, unprotectedCount, nowDate.toISOString()
      );
    }

    const intelligence = computeAccountIntelligence(db, {
      cashAvailable,
      holdings: mirroredHoldings,
      totalRealEquity,
      satelliteReserveRs,
      orders
    });

    return {
      ok: true,
      connected: true,
      syncedAt: nowDate.toISOString(),
      dateIst,
      user: session.user_name || session.user_id,
      userId: session.user_id || null,
      margins: { cashAvailable, cashNet, collateralMargin, utilisedMargin, commodityCash },
      portfolio: {
        totalRealEquity,
        holdingsInvested: +holdingsInvested.toFixed(2),
        holdingsValue: +holdingsValue.toFixed(2),
        holdingsPnl: +holdingsPnl.toFixed(2),
        holdingsPnlPct: holdingsInvested > 0 ? +((holdingsPnl / holdingsInvested) * 100).toFixed(2) : 0,
        positionsMtm,
        holdingsCount: mirroredHoldings.length,
        openOrdersCount: openOrders.length,
        activeGttCount: activeGtts.length,
        unprotectedCount
      },
      holdings: mirroredHoldings,
      reconciledOrders,
      syncedTradesCount,
      intelligence
    };
  } catch (err) {
    return { ok: false, connected: false, syncedAt: nowDate.toISOString(), dateIst, error: err.message };
  }
}

/**
 * Matches local `live_orders` rows against Zerodha's real `/orders` array to record exact
 * COMPLETE/REJECTED status, average fill price, real slippage (bps), and rejection message.
 */
function reconcileLiveOrdersWithBroker(db, brokerOrders = []) {
  if (!db || !Array.isArray(brokerOrders) || brokerOrders.length === 0) return [];
  let localRows = [];
  try {
    localRows = db.prepare(`SELECT * FROM live_orders WHERE simulated = 0 AND order_id != '' ORDER BY id DESC LIMIT 40`).all();
  } catch (_) {
    return [];
  }
  const byOrderId = new Map(brokerOrders.map(o => [String(o.order_id), o]));
  const updated = [];

  for (const row of localRows) {
    const bo = byOrderId.get(String(row.order_id));
    if (!bo) continue;
    const brokerStatus = String(bo.status || row.status).toUpperCase();
    const avgFill = Number(bo.average_price || 0);
    const filledQty = Number(bo.filled_quantity || 0);
    const statusMsg = String(bo.status_message || '');
    const refPx = Number(row.ltp || row.limit_price || 0);
    let slipBps = 0;
    if (avgFill > 0 && refPx > 0) {
      const rawDiff = row.side === 'BUY' ? (avgFill - refPx) : (refPx - avgFill);
      slipBps = +((rawDiff / refPx) * 10000).toFixed(1);
    }

    if (brokerStatus !== row.status || avgFill !== Number(row.avg_fill_price || 0) || filledQty !== Number(row.filled_qty || 0)) {
      db.prepare(`
        UPDATE live_orders
        SET status = ?, avg_fill_price = ?, filled_qty = ?, slippage_bps = ?, broker_status_msg = ?
        WHERE id = ?
      `).run(brokerStatus, avgFill, filledQty, slipBps, statusMsg, row.id);
      updated.push({ id: row.id, orderId: row.order_id, symbol: row.symbol, status: brokerStatus, avgFill, filledQty, slipBps, statusMsg });
    }
  }
  return updated;
}

/**
 * Computes actionable portfolio health & future-proof insights from REAL Zerodha account data:
 *  - Unprotected Demat holdings (missing protective GTT)
 *  - Idle cash drag (cash sitting > ₹2,500 above reserve at 0% instead of LIQUIDBEES ~6.5%)
 *  - Single-stock concentration risk (> 25% of total equity)
 *  - T+1 unsettled holdings count & CDSL TPIN/DDPI rejection alerts
 *  - Actual realized execution slippage (avg bps across filled live orders)
 *  - Indian STCG (20%) / LTCG (12.5%) tax-impact estimate on current unrealized gains
 */
const ZERODHA_PLEDGE_HAIRCUTS = {
  LIQUIDBEES: 0.08,
  LIQUIDCASE: 0.08,
  LIQUIDETF: 0.08,
  NIFTYBEES: 0.10,
  GOLDBEES: 0.10,
  SILVERBEES: 0.12,
  JUNIORBEES: 0.12,
  BANKBEES: 0.12,
  ITBEES: 0.14,
  PHARMABEES: 0.14,
  AUTOBEES: 0.14
};

/**
 * Verifies the strict 55% Cash/Cash-Equivalent safety buffer (5% above SEBI's 50% statutory floor)
 * before staging any Tier 3 overnight F&O/credit spread — preventing Zerodha's 0.035%/day + 18% GST
 * (15.07% p.a.) delayed payment interest penalty on overnight cash-collateral shortfalls.
 */
function checkTier3SpreadMarginBuffer({
  freeCashRs = 0,
  liquidBeesCollateralRs = 0,
  nonCashCollateralRs = 0,
  requiredMarginRs = 0,
  minCashRatio = 0.55
} = {}) {
  const cashSideRs = +(Number(freeCashRs || 0) + Number(liquidBeesCollateralRs || 0)).toFixed(2);
  const totalMarginAvailRs = +(cashSideRs + Number(nonCashCollateralRs || 0)).toFixed(2);
  const req = Math.max(0, Number(requiredMarginRs || 0));
  const minCashNeededRs = +(req * minCashRatio).toFixed(2);
  const actualCashRatioPct = req > 0 ? +((cashSideRs / req) * 100).toFixed(1) : 100;
  const cashShortfallRs = Math.max(0, +(minCashNeededRs - cashSideRs).toFixed(2));
  const totalMarginShortfallRs = Math.max(0, +(req - totalMarginAvailRs).toFixed(2));
  // Zerodha charges 0.035%/day + 18% GST = 0.0413%/day on any shortfall below 50% regulatory floor
  const regFloorShortfall = Math.max(0, req * 0.50 - cashSideRs);
  const estDailyInterestPenaltyRs = +(regFloorShortfall * 0.00035 * 1.18).toFixed(2);
  const allowed = req > 0 && cashShortfallRs === 0 && totalMarginShortfallRs === 0;
  return {
    allowed,
    requiredMarginRs: req,
    cashSideRs,
    minCashNeededRs,
    actualCashRatioPct,
    minCashRatioPct: Math.round(minCashRatio * 100),
    cashShortfallRs,
    totalMarginShortfallRs,
    estDailyInterestPenaltyRs,
    reason: allowed
      ? `PASS: Cash+LIQUIDBEES ₹${Math.round(cashSideRs).toLocaleString('en-IN')} = ${actualCashRatioPct}% of ₹${Math.round(req).toLocaleString('en-IN')} margin (≥55% zero-interest buffer).`
      : (totalMarginShortfallRs > 0
          ? `BLOCKED: Total margin ₹${Math.round(totalMarginAvailRs).toLocaleString('en-IN')} < required ₹${Math.round(req).toLocaleString('en-IN')}.`
          : `BLOCKED (55% Cash Buffer): Cash+LIQUIDBEES ₹${Math.round(cashSideRs).toLocaleString('en-IN')} (${actualCashRatioPct}%) < 55% floor ₹${Math.round(minCashNeededRs).toLocaleString('en-IN')} — add ₹${Math.round(cashShortfallRs).toLocaleString('en-IN')} cash/LIQUIDBEES to prevent Zerodha 0.035%/day + 18% GST overnight interest.`)
  };
}

/**
 * Computes live Zerodha ETF Collateral Pledging capacity (Tier 3 >= ₹3,00,000 unlock)
 * respecting official Zerodha haircuts, SEBI's 50:50 rule & our strict 55% cash zero-interest buffer.
 */
function computePledgeableCollateral(holdings = [], cashAvailable = 0) {
  let grossHoldingsRs = 0;
  let pledgeableAfterHaircutRs = 0;
  const breakdown = [];

  for (const h of holdings) {
    const sym = String(h.symbol || '').toUpperCase();
    const val = Number(h.current_rs || 0);
    if (val <= 0) continue;
    grossHoldingsRs += val;
    const isCashEq = CASH_EQUIVALENT_SYMS.has(sym);
    const haircut = ZERODHA_PLEDGE_HAIRCUTS[sym] ?? 0.18;
    const netCollat = +(val * (1 - haircut)).toFixed(2);
    pledgeableAfterHaircutRs += netCollat;
    breakdown.push({ symbol: sym, currentRs: +val.toFixed(2), haircutPct: Math.round(haircut * 100), collateralRs: netCollat, isCashEquivalent: isCashEq });
  }

  const totalEquityRs = +(grossHoldingsRs + Number(cashAvailable || 0)).toFixed(2);
  // SEBI 50:50 Rule + 55% Zero-Interest Safety Buffer (5% above 50% regulatory floor to avoid 0.035%/day + 18% GST charge!)
  const cashEqCollat = breakdown.filter(b => b.isCashEquivalent).reduce((s, b) => s + b.collateralRs, 0);
  const nonCashCollat = Math.max(0, pledgeableAfterHaircutRs - cashEqCollat);
  const cashSide = Number(cashAvailable || 0) + cashEqCollat;
  const sebiUsableSpreadMarginRs = +(cashSide + Math.min(cashSide, nonCashCollat)).toFixed(2);
  const safeSpreadMargin55PctBufferRs = +Math.min(cashSide + nonCashCollat, cashSide / 0.55).toFixed(2);
  const tier3Unlocked = totalEquityRs >= 300000;

  return {
    totalEquityRs,
    grossHoldingsRs: +grossHoldingsRs.toFixed(2),
    pledgeableAfterHaircutRs: +pledgeableAfterHaircutRs.toFixed(2),
    cashEqCollateralRs: +cashEqCollat.toFixed(2),
    nonCashCollateralRs: +nonCashCollat.toFixed(2),
    cashSideMarginRs: +cashSide.toFixed(2),
    sebiUsableSpreadMarginRs,
    safeSpreadMargin55PctBufferRs,
    tier3Unlocked,
    minCapitalToUnlockRs: 300000,
    estAnnualSpreadYieldRs: tier3Unlocked ? Math.round(safeSpreadMargin55PctBufferRs * 0.06) : 0,
    note: tier3Unlocked
      ? `TIER 3 UNLOCKED: ₹${Math.round(safeSpreadMargin55PctBufferRs).toLocaleString('en-IN')} zero-interest spread margin (55% Cash+LIQUIDBEES buffer enforced; +₹${Math.round(safeSpreadMargin55PctBufferRs * 0.06).toLocaleString('en-IN')}/yr est. yield).`
      : `Locked until ₹3,00,000 equity (currently ₹${Math.round(totalEquityRs).toLocaleString('en-IN')}). Enforces 55% Cash+LIQUIDBEES buffer to prevent Zerodha 0.035%/day + GST interest.`
  };
}

function computeAccountIntelligence(db, {
  cashAvailable = 0,
  holdings = [],
  totalRealEquity = 0,
  satelliteReserveRs = 3750,
  orders = []
} = {}) {
  const alerts = [];
  const unprotectedSymbols = [];
  const t1Symbols = [];

  let niftyVal = 0;
  let goldVal = 0;
  let liquidVal = 0;
  let stockVal = 0;
  let unrealizedGainOnly = 0;

  for (const h of holdings) {
    const sym = String(h.symbol || '').toUpperCase();
    const val = Number(h.current_rs || 0);
    if (sym === 'NIFTYBEES') niftyVal += val;
    else if (sym === 'GOLDBEES') goldVal += val;
    else if (CASH_EQUIVALENT_SYMS.has(sym)) liquidVal += val;
    else stockVal += val;

    if (Number(h.pnl_rs || 0) > 0) unrealizedGainOnly += Number(h.pnl_rs);
    // Only flag UNPROTECTED_GTT on meaningful holdings (>= ₹1,500) so tiny 1–2 share legacy lots don't spam alerts
    if (!h.has_active_gtt && !CASH_EQUIVALENT_SYMS.has(sym) && val >= 1500) unprotectedSymbols.push(sym);
    if (Number(h.t1_qty || 0) > 0) t1Symbols.push(`${sym} (T+1 ×${h.t1_qty})`);

    if (totalRealEquity > 0 && val >= 1500 && !CASH_EQUIVALENT_SYMS.has(sym) && sym !== 'NIFTYBEES' && sym !== 'GOLDBEES') {
      const wt = (val / totalRealEquity) * 100;
      if (wt > 25) {
        alerts.push({
          severity: 'WARN',
          code: 'CONCENTRATION',
          message: `${sym} is ${wt.toFixed(1)}% of your real portfolio (>25% single-stock cap).`
        });
      }
    }
  }

  if (unprotectedSymbols.length > 0) {
    alerts.push({
      severity: 'HIGH',
      code: 'UNPROTECTED_GTT',
      message: `${unprotectedSymbols.length} Demat holding(s) have NO active Zerodha GTT stop-loss: ${unprotectedSymbols.join(', ')}.`
    });
  }

  const excessIdleCash = Math.max(0, cashAvailable - satelliteReserveRs);
  if (excessIdleCash >= 2500) {
    const estMissedAnnualRs = Math.round(excessIdleCash * 0.065);
    alerts.push({
      severity: 'TIP',
      code: 'IDLE_CASH_DRAG',
      message: `₹${Math.round(excessIdleCash).toLocaleString('en-IN')} idle above reserve earning 0% (~₹${estMissedAnnualRs}/yr missed vs LIQUIDBEES 6.5%).`
    });
  }

  if (t1Symbols.length > 0) {
    alerts.push({
      severity: 'INFO',
      code: 'T1_SETTLEMENT',
      message: `Unsettled T+1 delivery: ${t1Symbols.join(', ')} (settles to Demat tomorrow; avoid BTST auction risk).`
    });
  }

  // Check if any rejected Zerodha order mentions TPIN / CDSL / DDPI
  const tpinReject = (orders || []).find(o =>
    String(o.status || '').toUpperCase() === 'REJECTED' &&
    /tpin|cdsl|edis|ddpi|authoris/i.test(String(o.status_message || ''))
  );
  if (tpinReject) {
    alerts.push({
      severity: 'HIGH',
      code: 'CDSL_TPIN_REQUIRED',
      message: `Zerodha rejected SELL ${tpinReject.tradingsymbol} (CDSL TPIN/DDPI needed). Authorize TPIN in Kite Console before morning exits, or enable DDPI once.`
    });
  }

  // Real execution slippage stats from live_orders
  let avgSlippageBps = 0;
  let filledLiveCount = 0;
  if (db) {
    try {
      const sRow = db.prepare(`SELECT COUNT(*) AS n, AVG(slippage_bps) AS avg_bps FROM live_orders WHERE simulated = 0 AND status = 'COMPLETE' AND avg_fill_price > 0`).get();
      filledLiveCount = Number(sRow?.n || 0);
      avgSlippageBps = filledLiveCount > 0 ? +Number(sRow.avg_bps || 0).toFixed(1) : 0;
    } catch (_) {}
  }

  // Real equity curve & max drawdown from persisted snapshots
  let peakEquity = totalRealEquity;
  let realDrawdownPct = 0;
  let snapshotsCount = 0;
  if (db) {
    try {
      const eqRow = db.prepare(`SELECT COUNT(*) AS n, MAX(total_real_equity) AS peak FROM zerodha_account_snapshots WHERE total_real_equity > 0`).get();
      snapshotsCount = Number(eqRow?.n || 0);
      peakEquity = Math.max(totalRealEquity, Number(eqRow?.peak || 0));
      realDrawdownPct = peakEquity > 0 ? +(((peakEquity - totalRealEquity) / peakEquity) * 100).toFixed(2) : 0;
    } catch (_) {}
  }

  const denom = Math.max(1, totalRealEquity);
  const allocationPct = {
    niftyBees: +((niftyVal / denom) * 100).toFixed(1),
    goldBees: +((goldVal / denom) * 100).toFixed(1),
    liquidAndCash: +(((liquidVal + cashAvailable) / denom) * 100).toFixed(1),
    singleStocks: +((stockVal / denom) * 100).toFixed(1)
  };

  const collateralSummary = computePledgeableCollateral(holdings, cashAvailable);
  return {
    allocationPct,
    unprotectedSymbols,
    t1Symbols,
    excessIdleCash: +excessIdleCash.toFixed(2),
    avgSlippageBps,
    filledLiveCount,
    peakEquity: +peakEquity.toFixed(2),
    realDrawdownPct,
    snapshotsCount,
    estTaxIfSoldShortTermRs: +(unrealizedGainOnly * 0.20).toFixed(2), // India STCG 20%
    estTaxIfSoldLongTermRs: +(unrealizedGainOnly * 0.125).toFixed(2), // India LTCG 12.5% (above ₹1.25L/yr exempt)
    collateralSummary,
    alerts
  };
}

/**
 * Reads the latest cached Zerodha sync state from SQLite (works even before morning login!).
 */
function getPersistedZerodhaSummary(db, { satelliteReserveRs = 3750 } = {}) {
  if (!db) return { ok: false, hasSnapshot: false };
  ensureZerodhaSyncSchema(db);
  const latest = db.prepare(`SELECT * FROM zerodha_account_snapshots ORDER BY date_ist DESC LIMIT 1`).get();
  const history = db.prepare(`SELECT date_ist, total_real_equity, cash_available, holdings_value, holdings_pnl FROM zerodha_account_snapshots ORDER BY date_ist ASC LIMIT 90`).all();
  const holdings = db.prepare(`SELECT * FROM zerodha_holdings_mirror ORDER BY current_rs DESC`).all();
  const realTrades = db.prepare(`SELECT * FROM zerodha_real_trades ORDER BY date_ist DESC, fill_time DESC LIMIT 50`).all();
  const tradeCount = Number(db.prepare(`SELECT COUNT(*) AS n FROM zerodha_real_trades`).get()?.n || 0);

  const intelligence = computeAccountIntelligence(db, {
    cashAvailable: Number(latest?.cash_available || 0),
    holdings,
    totalRealEquity: Number(latest?.total_real_equity || 0),
    satelliteReserveRs
  });

  return {
    ok: true,
    hasSnapshot: Boolean(latest),
    latestSnapshot: latest || null,
    equityCurve: history,
    holdings,
    realTrades,
    totalRealTradesCount: tradeCount,
    intelligence
  };
}

/**
 * Parses and imports Zerodha Console `tradebook.csv` (multi-month real trade history)
 * into `zerodha_real_trades` with deduplication by `trade_id`.
 */
function importConsoleTradebookCsv(db, csvText) {
  if (!db) return { ok: false, error: 'Database unavailable' };
  ensureZerodhaSyncSchema(db);
  const lines = String(csvText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return { ok: false, error: 'CSV must contain a header row and at least 1 trade row.' };

  const parseCsvRow = (line) => {
    const out = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') { inQ = !inQ; continue; }
      if (ch === ',' && !inQ) { out.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    out.push(cur.trim());
    return out;
  };

  const headers = parseCsvRow(lines[0]).map(h => h.toLowerCase().replace(/\s+/g, '_'));
  const idx = (names) => {
    for (const n of names) {
      const i = headers.indexOf(n);
      if (i !== -1) return i;
    }
    return -1;
  };

  const iSym = idx(['symbol', 'tradingsymbol']);
  const iDate = idx(['trade_date', 'date', 'order_execution_time']);
  const iSide = idx(['trade_type', 'transaction_type', 'side']);
  const iQty = idx(['quantity', 'qty']);
  const iPx = idx(['price', 'average_price', 'fill_price']);
  const iEx = idx(['exchange']);
  const iTid = idx(['trade_id']);
  const iOid = idx(['order_id']);
  const iTime = idx(['order_execution_time', 'fill_time', 'trade_date']);

  if (iSym === -1 || iSide === -1 || iQty === -1 || iPx === -1) {
    return { ok: false, error: 'Unrecognized Zerodha Console CSV headers. Expected symbol, trade_type, quantity, price.' };
  }

  const ins = db.prepare(`
    INSERT OR IGNORE INTO zerodha_real_trades (
      trade_id, order_id, date_ist, symbol, exchange, side, product,
      qty, fill_price, notional_rs, est_charges_rs, source, fill_time
    ) VALUES (?, ?, ?, ?, ?, ?, 'CNC', ?, ?, ?, ?, 'CONSOLE_CSV', ?)
  `);

  let inserted = 0;
  let skipped = 0;
  db.exec('BEGIN');
  try {
    for (let r = 1; r < lines.length; r++) {
      const cols = parseCsvRow(lines[r]);
      const sym = String(cols[iSym] || '').toUpperCase().replace(/-EQ$/, '');
      const side = String(cols[iSide] || '').toUpperCase();
      const qty = Math.round(Number(cols[iQty] || 0));
      const px = Number(cols[iPx] || 0);
      if (!sym || (side !== 'BUY' && side !== 'SELL') || qty <= 0 || !(px > 0)) {
        skipped++;
        continue;
      }
      const rawDate = String(iDate >= 0 ? cols[iDate] : '').slice(0, 10);
      const dateIst = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : getKolkataTime().dateStr;
      const oid = iOid >= 0 ? String(cols[iOid] || '') : '';
      const tid = (iTid >= 0 && cols[iTid]) ? String(cols[iTid]) : `CSV_${dateIst}_${sym}_${side}_${qty}_${px}_${r}`;
      const ex = iEx >= 0 && cols[iEx] ? String(cols[iEx]).toUpperCase() : 'NSE';
      const fillTime = iTime >= 0 && cols[iTime] ? String(cols[iTime]) : dateIst;
      const notional = +(qty * px).toFixed(2);
      const chg = estimateZerodhaDeliveryCharges(side, notional, 'CNC');
      const res = ins.run(tid, oid, dateIst, sym, ex, side, qty, px, notional, chg, fillTime);
      if (res.changes > 0) inserted++;
      else skipped++;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    return { ok: false, error: err.message };
  }

  return { ok: true, inserted, skipped, totalProcessed: inserted + skipped };
}

module.exports = {
  ensureZerodhaSyncSchema,
  estimateZerodhaDeliveryCharges,
  syncZerodhaAccount,
  reconcileLiveOrdersWithBroker,
  computeAccountIntelligence,
  computePledgeableCollateral,
  checkTier3SpreadMarginBuffer,
  getPersistedZerodhaSummary,
  importConsoleTradebookCsv
};
