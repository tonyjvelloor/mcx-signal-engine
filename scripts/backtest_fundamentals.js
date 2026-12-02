/**
 * Empirical 6.2-Year Fundamental Strategy Backtester (scripts/backtest_fundamentals.js)
 * -------------------------------------------------------------------------------------
 * Tests 4 concrete fundamental upgrades head-to-head on our 120K-bar (2020–2026) archive,
 * zero look-ahead (T+1 Open fills), real 0.29% statutory/slippage + ₹15.34 CDSL DP fees:
 *  1. Baseline All-Weather v2 (60% NIFTYBEES > 100-DMA + 40% GOLDBEES > 50-DMA + LIQUIDBEES)
 *  2. Valuation-Tilted All-Weather v3 (70/30 when cheap vs 200-DMA; 45/45/10 when frothy >+14%)
 *  3. Quality Sector ETF Rotation (Top-2 trending ETFs among NIFTYBEES/BANKBEES/ITBEES/PHARMABEES + 40% GOLDBEES)
 *  4. Fundamental Quality Gate (TIER_A High-ROE Compounders vs TIER_B Cyclicals) on RSI(2)<=5 Washouts
 *
 * Also auto-backfills 6.2Y daily bars for BANKBEES, ITBEES, PHARMABEES if missing in SQLite.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { DatabaseSync } = require('node:sqlite');
const fundamentals = require('../shared/fundamentals_engine');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');
const OUT_PATH = path.join(__dirname, '..', 'fundamental_backtest_results.json');

const DP_SELL_FEE_RS = 15.34;
const ONE_SIDE_COST = 0.00145; // 0.29% round-trip statutory + realistic ETF slippage
const LIQUID_DAILY_YIELD = 0.065 / 252;

function sma(arr, idx, len) {
  if (idx < len - 1) return null;
  let s = 0;
  for (let i = idx - len + 1; i <= idx; i++) s += arr[i];
  return s / len;
}

function calcRsi2(closes, idx) {
  if (idx < 3) return 50;
  let gains = 0, losses = 0;
  for (let i = idx - 1; i <= idx; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gains += d; else losses += Math.abs(d);
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return +(100 - (100 / (1 + rs))).toFixed(1);
}

function fetchYahooDaily7Y(sym) {
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'query1.finance.yahoo.com',
      port: 443,
      path: `/v8/finance/chart/${encodeURIComponent(sym + '.NS')}?range=7y&interval=1d`,
      method: 'GET',
      timeout: 12000,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    }, (res) => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          const r0 = j?.chart?.result?.[0];
          const ts = r0?.timestamp || [];
          const q = r0?.indicators?.quote?.[0] || {};
          const adj = r0?.indicators?.adjclose?.[0]?.adjclose || q.close || [];
          const bars = [];
          for (let i = 0; i < ts.length; i++) {
            const c = Number(adj[i] || q.close?.[i] || 0);
            const rawC = Number(q.close?.[i] || c);
            if (!(c > 0) || !(rawC > 0)) continue;
            const ratio = c / rawC;
            const o = Number(q.open?.[i] || rawC) * ratio;
            const h = Number(q.high?.[i] || rawC) * ratio;
            const l = Number(q.low?.[i] || rawC) * ratio;
            const d = new Date(ts[i] * 1000 + 5.5 * 3600000).toISOString().slice(0, 10);
            // Scrub extreme Yahoo ETF single-day glitch (>45% overnight)
            if (bars.length > 0) {
              const prev = bars[bars.length - 1].close;
              if (c / prev < 0.55 || c / prev > 1.85) continue;
            }
            bars.push({ date: d, open: +o.toFixed(2), high: +h.toFixed(2), low: +l.toFixed(2), close: +c.toFixed(2), volume: Number(q.volume?.[i] || 0) });
          }
          resolve(bars);
        } catch (_) { resolve([]); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve([]); });
    req.on('error', () => resolve([]));
    req.end();
  });
}

async function ensureSectorEtfsInDb(db) {
  const etfs = ['BANKBEES', 'ITBEES', 'PHARMABEES'];
  const ins = db.prepare(`
    INSERT OR IGNORE INTO daily_candles (symbol, date, open, high, low, close, volume, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'YAHOO_7Y_ETF')
  `);
  const added = {};
  for (const sym of etfs) {
    const cnt = Number(db.prepare(`SELECT COUNT(*) AS n FROM daily_candles WHERE symbol = ?`).get(sym)?.n || 0);
    if (cnt >= 1000) { added[sym] = { existing: cnt, inserted: 0 }; continue; }
    const bars = await fetchYahooDaily7Y(sym);
    let n = 0;
    db.exec('BEGIN');
    try {
      for (const b of bars) {
        const r = ins.run(sym, b.date, b.open, b.high, b.low, b.close, b.volume);
        if (r.changes > 0) n++;
      }
      db.exec('COMMIT');
    } catch (_) { db.exec('ROLLBACK'); }
    added[sym] = { existing: cnt, inserted: n, total: cnt + n };
  }
  return added;
}

function loadSeriesMap(db, symbols) {
  const map = {};
  for (const sym of symbols) {
    const rows = db.prepare(`SELECT date, open, high, low, close FROM daily_candles WHERE symbol = ? ORDER BY date ASC`).all(sym);
    const byDate = new Map();
    const closes = [];
    for (let i = 0; i < rows.length; i++) {
      closes.push(Number(rows[i].close));
      byDate.set(rows[i].date, { ...rows[i], idx: i });
    }
    map[sym] = { rows, closes, byDate };
  }
  return map;
}

function computePerfStats(equityCurve, startCap, trades, wins, tradingDays) {
  const finalEq = equityCurve[equityCurve.length - 1] || startCap;
  const totalRetPct = +(((finalEq - startCap) / startCap) * 100).toFixed(2);
  const years = Math.max(0.5, tradingDays / 252);
  const cagrPct = +((Math.pow(finalEq / startCap, 1 / years) - 1) * 100).toFixed(2);

  let peak = equityCurve[0] || startCap;
  let maxDd = 0;
  const dailyRets = [];
  for (let i = 0; i < equityCurve.length; i++) {
    const eq = equityCurve[i];
    if (eq > peak) peak = eq;
    const dd = (peak - eq) / peak;
    if (dd > maxDd) maxDd = dd;
    if (i > 0 && equityCurve[i - 1] > 0) dailyRets.push((eq - equityCurve[i - 1]) / equityCurve[i - 1]);
  }
  const maxDdPct = +(maxDd * 100).toFixed(2);
  const meanR = dailyRets.reduce((s, r) => s + r, 0) / Math.max(1, dailyRets.length);
  const varR = dailyRets.reduce((s, r) => s + Math.pow(r - meanR, 2), 0) / Math.max(1, dailyRets.length);
  const stdR = Math.sqrt(varR);
  const annVolPct = +(stdR * Math.sqrt(252) * 100).toFixed(2);
  const sharpe = stdR > 0 ? +(((meanR * 252) - 0.065) / (stdR * Math.sqrt(252))).toFixed(2) : 0;
  const calmar = maxDdPct > 0 ? +(cagrPct / maxDdPct).toFixed(2) : 0;
  const retToDd = maxDdPct > 0 ? +(totalRetPct / maxDdPct).toFixed(2) : 0;

  return {
    finalEquity: Math.round(finalEq),
    totalReturnPct: totalRetPct,
    cagrPct,
    maxDrawdownPct: maxDdPct,
    calmar,
    sharpe,
    annVolPct,
    returnToDd: retToDd,
    trades,
    winRatePct: trades > 0 ? Math.round((wins / trades) * 100) : 0
  };
}

/**
 * Generic Zero-Look-Ahead Weekly Multi-ETF Portfolio Simulator (T+1 Open execution, real DP fees + LIQUIDBEES yield)
 */
function simulateMultiEtf(dates, seriesMap, targetWeightsFn, { startCap = 15000 } = {}) {
  let cash = startCap;
  const pos = {}; // sym -> { qty, avgPrice }
  let trades = 0;
  let wins = 0;
  const eqCurve = [];

  for (let i = 1; i < dates.length; i++) {
    const prevD = dates[i - 1];
    const today = dates[i];

    // Idle cash earns LIQUIDBEES ~6.5% p.a. yield daily
    if (cash > 0) cash *= (1 + LIQUID_DAILY_YIELD);

    // Rebalance weekly (every 5 trading days) using ONLY data through yesterday (prevD) -> execute at today's OPEN
    if (i % 5 === 1) {
      // Mark total portfolio equity at today's open
      let openEq = cash;
      for (const [sym, p] of Object.entries(pos)) {
        const bar = seriesMap[sym]?.byDate.get(today);
        const px = bar ? Number(bar.open) : p.avgPrice;
        openEq += p.qty * px;
      }

      const desiredWeights = targetWeightsFn(prevD, pos); // { SYM: weight 0..1 }

      // 1. Sells first (full exit or >12% drift trim to avoid DP fee churn)
      for (const sym of Object.keys(pos)) {
        const p = pos[sym];
        const bar = seriesMap[sym]?.byDate.get(today);
        if (!bar) continue;
        const wTarget = Number(desiredWeights[sym] || 0);
        const curVal = p.qty * Number(bar.open);
        const curW = openEq > 0 ? curVal / openEq : 0;

        if (wTarget === 0) {
          const fill = Number(bar.open) * (1 - ONE_SIDE_COST);
          const proceeds = p.qty * fill - DP_SELL_FEE_RS;
          if (proceeds > p.qty * p.avgPrice) wins++;
          trades++;
          cash += Math.max(0, proceeds);
          delete pos[sym];
        } else if (curW - wTarget >= 0.14) {
          const trimRs = (curW - wTarget) * openEq;
          const trimQty = Math.min(p.qty - 1, Math.floor(trimRs / Number(bar.open)));
          if (trimQty >= 1 && trimQty * Number(bar.open) >= 1200) {
            const fill = Number(bar.open) * (1 - ONE_SIDE_COST);
            const proceeds = trimQty * fill - DP_SELL_FEE_RS;
            if (fill > p.avgPrice) wins++;
            trades++;
            cash += Math.max(0, proceeds);
            p.qty -= trimQty;
          }
        }
      }

      // 2. Buys / top-ups (only if target >0 and not already within 10% drift)
      for (const [sym, wTarget] of Object.entries(desiredWeights)) {
        if (!(wTarget > 0)) continue;
        const bar = seriesMap[sym]?.byDate.get(today);
        if (!bar) continue;
        const fill = Number(bar.open) * (1 + ONE_SIDE_COST);
        const curQty = pos[sym]?.qty || 0;
        const curVal = curQty * Number(bar.open);
        const targetVal = openEq * wTarget;
        const needRs = targetVal - curVal;
        if (needRs < 1200) continue;
        const spend = Math.min(cash, needRs);
        const addQty = Math.floor(spend / Math.max(1, fill));
        if (addQty < 1) continue;
        const cost = addQty * fill;
        cash -= cost;
        if (pos[sym]) {
          const newQty = pos[sym].qty + addQty;
          pos[sym].avgPrice = ((pos[sym].avgPrice * pos[sym].qty) + cost) / newQty;
          pos[sym].qty = newQty;
        } else {
          pos[sym] = { qty: addQty, avgPrice: fill };
          trades++;
        }
      }
    }

    // Mark EOD equity
    let eodEq = cash;
    for (const [sym, p] of Object.entries(pos)) {
      const bar = seriesMap[sym]?.byDate.get(today);
      eodEq += p.qty * (bar ? Number(bar.close) : p.avgPrice);
    }
    eqCurve.push(eodEq);
  }

  return computePerfStats(eqCurve, startCap, trades, wins, dates.length);
}

/**
 * Compares RSI(2) <= 5 Washout Stock Picking across 6.2 years:
 *   Group A = TIER_A High-ROE Compounders ONLY vs Group B = TIER_B Cyclicals/Higher-Beta
 */
function backtestWashoutQualityFilter(db, dates) {
  const syms = db.prepare(`SELECT DISTINCT symbol FROM daily_candles WHERE symbol NOT LIKE '%BEES%'`).all().map(r => r.symbol);
  const seriesMap = loadSeriesMap(db, syms);

  const runGroup = (allowedTier) => {
    let trades = 0, wins = 0, grossWin = 0, grossLoss = 0, netSum = 0;
    const slotCap = 5000;
    for (const sym of syms) {
      const meta = fundamentals.STOCK_FUNDAMENTAL_META[sym];
      if (!meta) continue;
      if (allowedTier !== 'ALL' && meta.tier !== allowedTier) continue;
      const s = seriesMap[sym];
      if (!s || s.rows.length < 220) continue;

      let pos = null;
      for (let i = 205; i < s.rows.length - 1; i++) {
        const d = s.rows[i].date;
        if (d < dates[0]) continue;
        const c = s.closes[i];
        const ma5 = sma(s.closes, i, 5);
        const ma200 = sma(s.closes, i, 200);

        if (pos) {
          pos.held++;
          const exitNow = c >= ma5 || pos.held >= 12 || c <= pos.entry * 0.94;
          if (exitNow) {
            const exitPx = Number(s.rows[i + 1].open) * (1 - ONE_SIDE_COST);
            const pnl = (exitPx - pos.entry) * pos.qty - DP_SELL_FEE_RS;
            trades++;
            netSum += pnl;
            if (pnl > 0) { wins++; grossWin += pnl; } else { grossLoss += Math.abs(pnl); }
            pos = null;
          }
          continue;
        }

        const r2 = calcRsi2(s.closes, i);
        const drop3d = (c - s.closes[i - 3]) / s.closes[i - 3];
        if (c > ma200 && r2 <= 5 && drop3d <= -0.025 && c < ma5 && c <= 5000) {
          const entry = Number(s.rows[i + 1].open) * (1 + ONE_SIDE_COST);
          const qty = Math.floor(slotCap / Math.max(1, entry));
          if (qty >= 1) pos = { entry, qty, held: 0 };
        }
      }
    }
    const pf = grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : (grossWin > 0 ? 9.99 : 0);
    return {
      group: allowedTier,
      trades,
      wins,
      winRatePct: trades > 0 ? Math.round((wins / trades) * 100) : 0,
      profitFactor: pf,
      netPnlRs: Math.round(netSum),
      avgPnlPerTradeRs: trades > 0 ? +(netSum / trades).toFixed(2) : 0
    };
  };

  return {
    allStocksUnfiltered: runGroup('ALL'),
    tierAQualityOnly: runGroup('TIER_A'),
    tierBCyclicalsOnly: runGroup('TIER_B')
  };
}

async function runFundamentalBacktestSuite({ db: externalDb = null, saveToFile = true } = {}) {
  const t0 = Date.now();
  const db = externalDb || new DatabaseSync(DB_PATH);
  const sectorSync = await ensureSectorEtfsInDb(db);

  const etfSyms = ['NIFTYBEES', 'GOLDBEES', 'BANKBEES', 'ITBEES', 'PHARMABEES'];
  const seriesMap = loadSeriesMap(db, etfSyms);

  // Align common 6.2-year window across NIFTYBEES & GOLDBEES (starting after 200-DMA warmup: 2020-09-29)
  const nDates = seriesMap.NIFTYBEES.rows.map(r => r.date).filter(d => d >= '2020-09-29' && seriesMap.GOLDBEES.byDate.has(d));

  const getTrend = (sym, date, maLen, posHeld) => {
    const s = seriesMap[sym];
    const b = s?.byDate.get(date);
    if (!b || b.idx < maLen) return { ok: false, bullish: false, dist200: 0, mom60: 0 };
    const px = s.closes[b.idx];
    const ma = sma(s.closes, b.idx, maLen);
    const ma200 = b.idx >= 200 ? sma(s.closes, b.idx, 200) : ma;
    const prev60 = b.idx >= 60 ? s.closes[b.idx - 60] : px;
    const bullish = posHeld ? (px >= ma * 0.99) : (px > ma * 1.01);
    return {
      ok: true,
      bullish,
      px,
      ma,
      dist200: ma200 > 0 ? (px - ma200) / ma200 : 0,
      mom60: prev60 > 0 ? (px - prev60) / prev60 : 0
    };
  };

  // 1. Baseline All-Weather v2 (60% NIFTYBEES > 100-DMA + 40% GOLDBEES > 50-DMA)
  const baselineV2 = simulateMultiEtf(nDates, seriesMap, (d, pos) => {
    const n = getTrend('NIFTYBEES', d, 100, Boolean(pos.NIFTYBEES));
    const g = getTrend('GOLDBEES', d, 50, Boolean(pos.GOLDBEES));
    return { NIFTYBEES: n.bullish ? 0.60 : 0, GOLDBEES: g.bullish ? 0.40 : 0 };
  });

  // 2. Valuation-Tilted All-Weather v3 (70/30 when cheap near 200-DMA; 45/45/10 when stretched >+14% above 200-DMA)
  const valuationTiltedV3 = simulateMultiEtf(nDates, seriesMap, (d, pos) => {
    const n = getTrend('NIFTYBEES', d, 100, Boolean(pos.NIFTYBEES));
    const g = getTrend('GOLDBEES', d, 50, Boolean(pos.GOLDBEES));
    let nw = 0.60, gw = 0.40;
    if (n.dist200 > 0.14) { nw = 0.45; gw = 0.45; } // Frothy valuation trim -> 10% cash buffer
    else if (n.dist200 < 0.05) { nw = 0.70; gw = 0.30; } // Cheap valuation tilt
    return { NIFTYBEES: n.bullish ? nw : 0, GOLDBEES: g.bullish ? gw : 0 };
  });

  // 3. Multi-Asset + Quality Sector ETF Rotation (60% split across Top-2 bullish among NIFTYBEES/BANKBEES/ITBEES/PHARMABEES + 40% GOLDBEES)
  const sectorRotation = simulateMultiEtf(nDates, seriesMap, (d, pos) => {
    const g = getTrend('GOLDBEES', d, 50, Boolean(pos.GOLDBEES));
    const eqCands = ['NIFTYBEES', 'BANKBEES', 'ITBEES', 'PHARMABEES']
      .map(sym => ({ sym, ...getTrend(sym, d, 100, Boolean(pos[sym])) }))
      .filter(x => x.ok && x.bullish)
      // Fundamental Value-Momentum blend: rewards positive trend + penalizes over-stretched >200-DMA froth
      .sort((a, b) => (b.mom60 - Math.max(0, b.dist200 - 0.12)) - (a.mom60 - Math.max(0, a.dist200 - 0.12)));

    const out = { GOLDBEES: g.bullish ? 0.40 : 0 };
    if (eqCands.length >= 2) {
      out[eqCands[0].sym] = 0.30;
      out[eqCands[1].sym] = 0.30;
    } else if (eqCands.length === 1) {
      out[eqCands[0].sym] = 0.60;
    }
    return out;
  });

  // 4. Fundamental Quality Tier Filter (TIER_A High-ROE vs TIER_B Cyclicals) on RSI(2) <= 5 Washouts across 6.2Y
  const washoutQualityProof = backtestWashoutQualityFilter(db, nDates);

  const variants = [
    { id: 'all_weather_v2_baseline', name: 'Baseline All-Weather v2 (60% NIFTYBEES + 40% GOLDBEES)', ...baselineV2 },
    { id: 'valuation_tilted_v3', name: 'Valuation-Tilted All-Weather v3 (Cheap 70/30 · Frothy 45/45/10)', ...valuationTiltedV3 },
    { id: 'sector_etf_rotation', name: 'Quality Sector ETF Value-Momentum Rotation + 40% GOLDBEES', ...sectorRotation }
  ];

  // Rank by Calmar (risk-adjusted compounding)
  const ranked = [...variants].sort((a, b) => b.calmar - a.calmar || b.totalReturnPct - a.totalReturnPct);
  const winner = ranked[0];
  const tierABeatsTierB = washoutQualityProof.tierAQualityOnly.profitFactor > washoutQualityProof.tierBCyclicalsOnly.profitFactor;

  const report = {
    ok: true,
    generatedAt: new Date().toISOString(),
    runtimeMs: Date.now() - t0,
    dateRange: `${nDates[0]} → ${nDates[nDates.length - 1]}`,
    tradingDays: nDates.length,
    sectorEtfsSynced: sectorSync,
    variants,
    winnerId: winner.id,
    winnerSummary: `${winner.name}: +${winner.totalReturnPct}% (${winner.cagrPct}% CAGR, ${winner.maxDrawdownPct}% DD, Calmar ${winner.calmar}, Sharpe ${winner.sharpe})`,
    washoutQualityProof,
    qualityGateProven: tierABeatsTierB && washoutQualityProof.tierAQualityOnly.profitFactor >= 1.15
  };

  if (saveToFile) {
    fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  }
  if (!externalDb) db.close();
  return report;
}

if (require.main === module) {
  runFundamentalBacktestSuite({ saveToFile: true }).then((r) => {
    console.log(JSON.stringify(r, null, 2));
  }).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = { runFundamentalBacktestSuite };
