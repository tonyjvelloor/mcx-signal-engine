#!/usr/bin/env node
/**
 * scripts/research_human_swing.js — Round 2: Low-Churn Institutional Factor & Tactical Swing Lab
 * Tests EOD-close structural stops (no intraday wick stop-hunts), Nifty Alpha-LowVol-30 style factor,
 * Institutional Monthly Dual-Momentum, Tactical Multi-ETF Dip-Buy, and Hybrid Core+Satellite
 * across FULL 6.2Y (2020–2026) AND STRICT BLIND OOS (2024-02-07 → 2026-12-01), net of 0.29% + ₹15.34 DP!
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const fundamentals = require('../shared/fundamentals_engine');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');
const OUT_FILE = path.join(__dirname, '..', 'human_swing_research.json');
const ONE_SIDE = 0.00145;
const DP_FEE = 15.34;
const OOS_SPLIT_DATE = '2024-02-07';

function sma(arr, idx, len) {
  if (idx + 1 < len) return null;
  let s = 0;
  for (let i = idx - len + 1; i <= idx; i++) s += arr[i];
  return s / len;
}

function realizedVol(closes, idx, len = 60) {
  if (idx < len) return null;
  const rets = [];
  for (let i = idx - len + 1; i <= idx; i++) rets.push((closes[i] - closes[i - 1]) / closes[i - 1]);
  const m = rets.reduce((a, b) => a + b, 0) / rets.length;
  const v = rets.reduce((s, r) => s + Math.pow(r - m, 2), 0) / Math.max(1, rets.length - 1);
  return Math.sqrt(v) * Math.sqrt(252);
}

function calcRsi(closes, idx, len = 2) {
  if (idx < len) return 50;
  let g = 0, l = 0;
  for (let i = idx - len + 1; i <= idx; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) g += d;
    else l -= d;
  }
  if (l === 0) return 100;
  return 100 - 100 / (1 + g / l);
}

function loadUniverse(db) {
  const syms = db.prepare(`SELECT DISTINCT symbol FROM daily_candles ORDER BY symbol`).all().map(r => r.symbol);
  const map = {};
  for (const sym of syms) {
    const rows = db.prepare(`SELECT date, open, high, low, close, volume FROM daily_candles WHERE symbol = ? ORDER BY date ASC`).all(sym);
    if (rows.length < 220) continue;
    const closes = rows.map(r => Number(r.close));
    const byDate = new Map();
    for (let i = 0; i < rows.length; i++) byDate.set(rows[i].date, i);
    map[sym] = { rows, closes, byDate };
  }
  return map;
}

function summarize(trades, eqCurve, startCap, tradingDays) {
  const n = trades.length;
  const wins = trades.filter(t => t.pnl > 0);
  const losses = trades.filter(t => t.pnl <= 0);
  const gw = wins.reduce((s, t) => s + t.pnl, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const net = trades.reduce((s, t) => s + t.pnl, 0);
  const pf = gl > 0 ? +(gw / gl).toFixed(2) : (gw > 0 ? 9.99 : 0);
  const wr = n ? Math.round((wins.length / n) * 100) : 0;
  const payoff = losses.length && wins.length ? +((gw / wins.length) / (gl / losses.length)).toFixed(2) : 0;
  let peak = eqCurve[0] || startCap, maxDd = 0;
  const rets = [];
  for (let i = 0; i < eqCurve.length; i++) {
    const e = eqCurve[i];
    if (e > peak) peak = e;
    const dd = (peak - e) / peak;
    if (dd > maxDd) maxDd = dd;
    if (i > 0 && eqCurve[i - 1] > 0) rets.push((e - eqCurve[i - 1]) / eqCurve[i - 1]);
  }
  const finalEq = eqCurve[eqCurve.length - 1] || startCap;
  const totalRetPct = +(((finalEq - startCap) / startCap) * 100).toFixed(2);
  const maxDdPct = +(maxDd * 100).toFixed(2);
  const years = Math.max(0.5, tradingDays / 252);
  const cagrPct = +((Math.pow(finalEq / startCap, 1 / years) - 1) * 100).toFixed(2);
  const calmar = maxDdPct > 0 ? +(cagrPct / maxDdPct).toFixed(2) : 0;
  const meanR = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
  const stdR = Math.sqrt(rets.reduce((s, r) => s + Math.pow(r - meanR, 2), 0) / Math.max(1, rets.length));
  const sharpe = stdR > 0 ? +(((meanR * 252) - 0.065) / (stdR * Math.sqrt(252))).toFixed(2) : 0;
  return {
    trades: n,
    winRatePct: wr,
    profitFactor: pf,
    payoffRatio: payoff,
    netPnlRs: Math.round(net),
    finalEquity: Math.round(finalEq),
    totalReturnPct: totalRetPct,
    cagrPct,
    maxDrawdownPct: maxDdPct,
    calmar,
    sharpe,
    retToDd: maxDdPct > 0 ? +(totalRetPct / maxDdPct).toFixed(2) : 0
  };
}

/**
 * Low-Churn Monthly Institutional Factor Strategy (EOD Close Stops ONLY, NO intraday wick stop-outs!)
 * Modes:
 *  - 'ALPHA_LOWVOL_STOCKS': Top-K Nifty-50 stocks ranked by (6m+12m return) / 60d volatility, above 100-DMA, monthly rebalance, +40% GOLDBEES sleeve
 *  - 'PURE_ALPHA_LOWVOL': 100% Top-3 Alpha-LowVol Nifty-50 stocks (Nifty > 100-DMA gate, idle -> LIQUIDBEES)
 *  - 'HYBRID_AW_ALPHA': 65% All-Weather v3 ETF Core (NIFTYBEES/GOLDBEES/LIQUIDBEES) + 35% Top-2 Alpha-LowVol Stocks
 *  - 'MULTI_ETF_TACTICAL': Valuation-Tilted All-Weather v3 + Tactical Dip-Buy boost on NIFTYBEES/GOLDBEES when RSI(2) <= 10 above 200-DMA
 */
function runInstitutionalModel(universe, dates, {
  mode = 'ALPHA_LOWVOL_STOCKS',
  startCap = 15000,
  rebalanceDays = 21,
  topK = 3,
  tierOnly = false,
  withGoldSleeve = true
} = {}) {
  const nifty = universe['NIFTYBEES'];
  const gold = universe['GOLDBEES'];
  const stockSyms = Object.keys(universe).filter(s => {
    if (s.includes('BEES')) return false;
    const meta = fundamentals.STOCK_FUNDAMENTAL_META[s];
    if (!meta) return false;
    if (tierOnly && meta.tier !== 'TIER_A') return false;
    return true;
  });

  let cash = startCap;
  const pos = new Map(); // sym -> { qty, cost, entry }
  const trades = [];
  const eqCurve = [];
  let nState = false, gState = false;

  for (let di = 0; di < dates.length - 1; di++) {
    const today = dates[di];
    const tomorrow = dates[di + 1];

    const ni = nifty.byDate.get(today);
    const gi = gold.byDate.get(today);
    const nMa100 = ni != null ? sma(nifty.closes, ni, 100) : null;
    const nMa200 = ni != null ? sma(nifty.closes, ni, 200) : null;
    const gMa50 = gi != null ? sma(gold.closes, gi, 50) : null;

    if (nMa100) {
      if (!nState && nifty.closes[ni] > nMa100 * 1.01) nState = true;
      else if (nState && nifty.closes[ni] < nMa100 * 0.99) nState = false;
    }
    if (gMa50) {
      if (!gState && gold.closes[gi] > gMa50 * 1.01) gState = true;
      else if (gState && gold.closes[gi] < gMa50 * 0.99) gState = false;
    }

    const doRebal = (di % rebalanceDays === 0) || (mode === 'MULTI_ETF_TACTICAL' && di % 5 === 0);

    // Check daily structural EOD stop (-10% hard close drawdown or < 100-DMA on held individual stocks)
    for (const [sym, p] of Array.from(pos.entries())) {
      if (sym.includes('BEES')) continue;
      const u = universe[sym];
      const idxT = u.byDate.get(today);
      const idxN = u.byDate.get(tomorrow);
      if (idxT == null || idxN == null) continue;
      const c = u.closes[idxT];
      const ma100 = sma(u.closes, idxT, 100);
      if ((ma100 && c < ma100 * 0.98) || c <= p.entry * 0.90) {
        const px = Number(u.rows[idxN].open);
        const proc = Math.max(0, p.qty * px * (1 - ONE_SIDE) - DP_FEE);
        cash += proc;
        trades.push({ sym, exitDate: tomorrow, pnl: proc - p.cost, reason: 'EOD_STRUCTURAL_STOP' });
        pos.delete(sym);
      }
    }

    if (doRebal) {
      const targetWeights = {};

      if (mode === 'MULTI_ETF_TACTICAL') {
        const ext200 = nMa200 ? (nifty.closes[ni] - nMa200) / nMa200 : 0.08;
        let nw = 0.60, gw = 0.40;
        if (ext200 > 0.14) { nw = 0.45; gw = 0.45; }
        else if (ext200 < 0.05) { nw = 0.70; gw = 0.30; }
        // Tactical dip boost: if NIFTYBEES > 200-DMA and sharp 2-day RSI <= 12 panic dip, add +10% (disciplined buy-the-dip!)
        const nRsi2 = calcRsi(nifty.closes, ni, 2);
        if (nState && nMa200 && nifty.closes[ni] > nMa200 && nRsi2 <= 12) nw = Math.min(0.75, nw + 0.10);
        if (nState) targetWeights['NIFTYBEES'] = nw;
        if (gState) targetWeights['GOLDBEES'] = gw;
      } else {
        // Rank Nifty-50 stocks by institutional Alpha-LowVol score: (60% 6m ret + 40% 3m ret) / 60d annualized volatility
        const ranked = [];
        for (const sym of stockSyms) {
          const u = universe[sym];
          const idx = u.byDate.get(today);
          if (idx == null || idx < 205) continue;
          const c = u.closes[idx];
          if (c > 4500) continue; // affordable on ₹15K–₹50K
          const ma50 = sma(u.closes, idx, 50);
          const ma100 = sma(u.closes, idx, 100);
          const ma200 = sma(u.closes, idx, 200);
          const vol = realizedVol(u.closes, idx, 60);
          if (!ma50 || !ma100 || !ma200 || !vol || vol <= 0) continue;
          if (!(c > ma100 && c > ma200)) continue;
          const ret63 = (c - u.closes[idx - 63]) / u.closes[idx - 63];
          const ret126 = (c - u.closes[idx - 126]) / u.closes[idx - 126];
          const rawMom = ret126 * 0.6 + ret63 * 0.4;
          if (rawMom <= 0.03) continue; // must have positive absolute momentum
          // Sharpe-like momentum / volatility score (Low-Vol + Momentum)
          const score = rawMom / Math.max(0.12, vol);
          ranked.push({ sym, score, rawMom, vol, c });
        }
        ranked.sort((a, b) => b.score - a.score);

        // Buffer rule (human anti-churn): keep currently held stock if still in Top (topK + 3) and > 100-DMA!
        const chosen = [];
        const topPool = new Set(ranked.slice(0, topK + 3).map(x => x.sym));
        for (const heldSym of pos.keys()) {
          if (!heldSym.includes('BEES') && topPool.has(heldSym) && chosen.length < topK) chosen.push(heldSym);
        }
        for (const r of ranked) {
          if (chosen.length >= topK) break;
          if (!chosen.includes(r.sym)) chosen.push(r.sym);
        }

        if (mode === 'PURE_ALPHA_LOWVOL') {
          if (nState && chosen.length > 0) {
            const w = 0.96 / chosen.length;
            for (const s of chosen) targetWeights[s] = w;
          }
        } else if (mode === 'ALPHA_LOWVOL_STOCKS') {
          const eqW = withGoldSleeve ? 0.60 : 0.96;
          if (nState && chosen.length > 0) {
            for (const s of chosen) targetWeights[s] = eqW / chosen.length;
          }
          if (withGoldSleeve && gState) targetWeights['GOLDBEES'] = 0.40;
        } else if (mode === 'HYBRID_AW_ALPHA') {
          // 40% NIFTYBEES + 35% GOLDBEES + 25% Top-2 Alpha-LowVol Quality Stocks (Valuation-tilted!)
          const ext200 = nMa200 ? (nifty.closes[ni] - nMa200) / nMa200 : 0.08;
          const totalEqW = ext200 > 0.14 ? 0.45 : (ext200 < 0.05 ? 0.70 : 0.60);
          const goldW = ext200 > 0.14 ? 0.45 : (ext200 < 0.05 ? 0.30 : 0.40);
          if (nState) {
            if (chosen.length > 0) {
              const stockTotal = Math.min(0.30, totalEqW * 0.45);
              targetWeights['NIFTYBEES'] = totalEqW - stockTotal;
              for (const s of chosen.slice(0, 2)) targetWeights[s] = stockTotal / Math.min(2, chosen.length);
            } else {
              targetWeights['NIFTYBEES'] = totalEqW;
            }
          }
          if (gState) targetWeights['GOLDBEES'] = goldW;
        }
      }

      // Compute total open equity on tomorrow's open
      let eqOpen = cash;
      for (const [sym, p] of pos.entries()) {
        const u = universe[sym];
        const iN = u.byDate.get(tomorrow);
        eqOpen += p.qty * (iN != null ? Number(u.rows[iN].open) : p.entry);
      }

      // Sells first (full exit if tgt=0, or >=12% trim for ETFs)
      for (const [sym, p] of Array.from(pos.entries())) {
        const u = universe[sym];
        const iN = u.byDate.get(tomorrow);
        if (iN == null) continue;
        const px = Number(u.rows[iN].open);
        const curW = (p.qty * px) / Math.max(1, eqOpen);
        const tgtW = targetWeights[sym] || 0;
        if (tgtW === 0) {
          const proc = Math.max(0, p.qty * px * (1 - ONE_SIDE) - DP_FEE);
          cash += proc;
          trades.push({ sym, exitDate: tomorrow, pnl: proc - p.cost, reason: 'REBAL_EXIT' });
          pos.delete(sym);
        } else if (curW - tgtW >= 0.12) {
          const keepQty = Math.floor((eqOpen * tgtW) / px);
          const sellQty = p.qty - keepQty;
          if (sellQty > 0) {
            const proc = Math.max(0, sellQty * px * (1 - ONE_SIDE) - DP_FEE);
            const fracCost = p.cost * (sellQty / p.qty);
            cash += proc;
            p.qty -= sellQty;
            p.cost -= fracCost;
            trades.push({ sym, exitDate: tomorrow, pnl: proc - fracCost, reason: 'TRIM' });
          }
        }
      }

      // Buys (redeploy cash where underweight by >= 10%)
      for (const [sym, tgtW] of Object.entries(targetWeights)) {
        const u = universe[sym];
        const iN = u.byDate.get(tomorrow);
        if (iN == null) continue;
        const px = Number(u.rows[iN].open);
        const existing = pos.get(sym);
        const curVal = existing ? existing.qty * px : 0;
        const curW = curVal / Math.max(1, eqOpen);
        if (tgtW - curW < 0.10 && existing) continue;
        const needRs = Math.min(cash, eqOpen * tgtW - curVal);
        if (needRs < 1200) continue;
        const fill = px * (1 + ONE_SIDE);
        const qty = Math.floor(needRs / fill);
        if (qty < 1) continue;
        const cost = qty * fill;
        cash -= cost;
        if (existing) {
          existing.qty += qty;
          existing.cost += cost;
          existing.entry = existing.cost / existing.qty;
        } else {
          pos.set(sym, { qty, cost, entry: fill });
        }
      }
    }

    // Idle cash earns LIQUIDBEES ~6.5% p.a.
    cash *= (1 + 0.00025);

    let eod = cash;
    for (const [sym, p] of pos.entries()) {
      const u = universe[sym];
      const iN = u.byDate.get(tomorrow);
      eod += p.qty * (iN != null ? u.closes[iN] : p.entry);
    }
    eqCurve.push(eod);
  }

  return summarize(trades, eqCurve, startCap, dates.length);
}

function main() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const universe = loadUniverse(db);
  db.close();

  const allDates = universe['NIFTYBEES'].rows.map(r => r.date).filter(d => d >= '2020-09-29');
  const oosDates = allDates.filter(d => d >= OOS_SPLIT_DATE);

  const models = [
    { id: 'E1_ETF_TACTICAL', name: 'E1: Valuation-Tilted All-Weather v3 + Tactical Dip-Buy (ETFs only, ₹15K)', mode: 'MULTI_ETF_TACTICAL', startCap: 15000 },
    { id: 'F1_ALPHA_LOWVOL_GOLD_15K', name: 'F1: 60% Top-3 Alpha-LowVol Nifty-50 + 40% GOLDBEES (Monthly, ₹15K)', mode: 'ALPHA_LOWVOL_STOCKS', startCap: 15000, topK: 3, tierOnly: false, withGoldSleeve: true },
    { id: 'F2_ALPHA_LOWVOL_TIERA_GOLD_15K', name: 'F2: 60% Top-3 TIER_A Alpha-LowVol + 40% GOLDBEES (Monthly, ₹15K)', mode: 'ALPHA_LOWVOL_STOCKS', startCap: 15000, topK: 3, tierOnly: true, withGoldSleeve: true },
    { id: 'F3_PURE_ALPHA_LOWVOL_15K', name: 'F3: 100% Top-3 Alpha-LowVol Nifty-50 (Nifty>100DMA, Monthly, ₹15K)', mode: 'PURE_ALPHA_LOWVOL', startCap: 15000, topK: 3, tierOnly: false, withGoldSleeve: false },
    { id: 'F4_ALPHA_LOWVOL_GOLD_50K', name: 'F4: 60% Top-3 Alpha-LowVol Nifty-50 + 40% GOLDBEES (Monthly, ₹50K)', mode: 'ALPHA_LOWVOL_STOCKS', startCap: 50000, topK: 3, tierOnly: false, withGoldSleeve: true },
    { id: 'G1_HYBRID_CORE_ALPHA_15K', name: 'G1: Hybrid Core (NIFTYBEES+GOLDBEES) + 25% Top-2 Alpha-LowVol Stocks (₹15K)', mode: 'HYBRID_AW_ALPHA', startCap: 15000, topK: 2, tierOnly: true },
    { id: 'G2_HYBRID_CORE_ALPHA_50K', name: 'G2: Hybrid Core (NIFTYBEES+GOLDBEES) + 25% Top-2 Alpha-LowVol Stocks (₹50K)', mode: 'HYBRID_AW_ALPHA', startCap: 50000, topK: 2, tierOnly: false }
  ];

  console.log('=== ROUND 2: LOW-CHURN INSTITUTIONAL FACTOR & HYBRID RESEARCH (6.2Y + BLIND 2024–2026 OOS) ===\n');
  const out = [];
  for (const m of models) {
    const full = runInstitutionalModel(universe, allDates, m);
    const oos = runInstitutionalModel(universe, oosDates, m);
    const passes = oos.totalReturnPct >= 20 && oos.calmar >= 1.0 && full.calmar >= 1.2 && oos.maxDrawdownPct <= 14;
    out.push({ id: m.id, name: m.name, passes, full, oos });
    console.log(`[${passes ? '🏆 PROVEN PASS' : 'REJECT'}] ${m.name}`);
    console.log(`   FULL 6.2Y: +${full.totalReturnPct}% (CAGR ${full.cagrPct}%) | DD ${full.maxDrawdownPct}% | Calmar ${full.calmar} | Sharpe ${full.sharpe} | ${full.trades} exits (${full.winRatePct}% WR, PF ${full.profitFactor}x, Payoff ${full.payoffRatio}:1)`);
    console.log(`   BLIND OOS: +${oos.totalReturnPct}% (CAGR ${oos.cagrPct}%) | DD ${oos.maxDrawdownPct}% | Calmar ${oos.calmar} | Sharpe ${oos.sharpe} | ${oos.trades} exits (${oos.winRatePct}% WR, PF ${oos.profitFactor}x, Payoff ${oos.payoffRatio}:1)\n`);
  }

  fs.writeFileSync(OUT_FILE, JSON.stringify({ generatedAt: new Date().toISOString(), oosSplitDate: OOS_SPLIT_DATE, models: out }, null, 2));
}

main();
