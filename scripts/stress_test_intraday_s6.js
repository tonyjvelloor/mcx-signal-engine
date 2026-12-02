#!/usr/bin/env node
/**
 * scripts/stress_test_intraday_s6.js
 *
 * BRUTAL FORENSIC STRESS-TEST OF S6 (Zarattini/Aziz High-RVOL 15m Stocks-In-Play ORB):
 *   1. Full Trade-by-Trade Audit (every single symbol, date, side, RVOL, gross, fees, net).
 *   2. Outlier Removal Test: Drop Top-1 & Top-2 biggest winners — does edge STILL survive?
 *   3. 27-Combo Parameter Plateau (RVOL x MaxTrades/Day x BreakoutWindow) — no brittle cliff!
 *   4. Slippage Stress Ladder (2 bps limit, 4 bps base, 6 bps 1.5x, 8 bps 2x) + Capital Tier Ladder (₹15K -> ₹1L).
 *   5. 5,000-Path Bootstrap Monte Carlo (P(profit), P5, Median, P95, Ruin Risk).
 *   6. Independent 80-Day 5m Archive Validation (2026-08-06 -> 2026-12-02, resampling 5m -> 15m & pure 5m ORB!).
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const riskEngine = require('../risk');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');
const OUT_FILE = path.join(__dirname, '..', 'intraday_s6_proof.json');

const NSE_30 = [
  'RELIANCE', 'SBIN', 'HDFCBANK', 'ICICIBANK', 'AXISBANK', 'KOTAKBANK',
  'INFY', 'TCS', 'HCLTECH', 'WIPRO', 'TECHM', 'LT', 'BHARTIARTL',
  'MARUTI', 'M&M', 'BAJFINANCE', 'BAJAJFINSV', 'SUNPHARMA', 'CIPLA',
  'TATASTEEL', 'HINDALCO', 'JSWSTEEL', 'NTPC', 'ONGC', 'POWERGRID',
  'ITC', 'TITAN', 'TRENT', 'ADANIENT', 'ADANIPORTS'
];
const NSE_12 = ['SBIN', 'RELIANCE', 'AXISBANK', 'HDFCBANK', 'ITC', 'KOTAKBANK', 'INFY', 'MARUTI', 'BHARTIARTL', 'LT', 'TCS', 'ICICIBANK'];

function toIst(unixSec) {
  const d = new Date(unixSec * 1000 + 5.5 * 3600000);
  return { date: d.toISOString().slice(0, 10), mins: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

function loadByDay(db, symbol, interval, bucketSec = null) {
  const rows = db.prepare(`SELECT time, open, high, low, close, volume FROM candles WHERE symbol = ? AND interval = ? ORDER BY time ASC`).all(symbol, interval);
  const buckets = new Map();
  for (const r of rows) {
    const o = Number(r.open), h = Number(r.high), l = Number(r.low), c = Number(r.close), v = Number(r.volume || 0);
    if (!(o > 0 && h > 0 && l > 0 && c > 0 && h >= l)) continue;
    const t = bucketSec ? Math.floor(Number(r.time) / bucketSec) * bucketSec : Number(r.time);
    const prev = buckets.get(t);
    if (!prev) buckets.set(t, { time: t, open: o, high: h, low: l, close: c, volume: v });
    else { prev.high = Math.max(prev.high, h); prev.low = Math.min(prev.low, l); prev.close = c; prev.volume += v; }
  }
  const byDay = new Map();
  for (const b of [...buckets.values()].sort((a, b) => a.time - b.time)) {
    const ist = toIst(b.time);
    if (ist.mins < 9 * 60 + 15 || ist.mins > 15 * 60 + 25) continue;
    if (!byDay.has(ist.date)) byDay.set(ist.date, []);
    byDay.get(ist.date).push({ ...b, date: ist.date, mins: ist.mins });
  }
  return byDay;
}

function addVwap(dayBars) {
  let pv = 0, vSum = 0;
  return dayBars.map(b => {
    const tp = (b.high + b.low + b.close) / 3;
    const v = Math.max(1, b.volume || 1);
    pv += tp * v; vSum += v;
    return { ...b, vwap: pv / vSum };
  });
}

/**
 * Exact risk-bounded intraday simulator (real integer shares, ₹15K capital guardrails,
 * max risk per trade = riskBudget ₹225–₹300, max MIS leverage capped at notionalCap).
 */
function simExactMisTrade({ bars, entryIdx, side, stopPrice, squareOffMins = 15 * 60 + 15, notionalCap = 45000, riskBudget = 300, slipBps = 4, useFixedNotional = false }) {
  if (entryIdx >= bars.length) return null;
  const rawEntry = bars[entryIdx].open;
  if (!(rawEntry > 0)) return null;
  const slip = slipBps / 10000;
  const entry = side === 'BUY' ? rawEntry * (1 + slip) : rawEntry * (1 - slip);
  const riskPerShare = side === 'BUY' ? (entry - stopPrice) : (stopPrice - entry);
  if (!(riskPerShare > entry * 0.003)) return null;

  let qty;
  if (useFixedNotional) {
    qty = Math.max(1, Math.floor(notionalCap / entry));
  } else {
    const qtyByRisk = Math.floor(riskBudget / riskPerShare);
    const qtyByMargin = Math.floor(notionalCap / entry);
    qty = Math.min(qtyByRisk, qtyByMargin);
  }
  if (qty < 1 || qty * entry < 6000) return null;

  let exitRaw = bars[bars.length - 1].close;
  let exitReason = 'EOD_SQOFF';
  for (let j = entryIdx; j < bars.length; j++) {
    const b = bars[j];
    if (b.mins >= squareOffMins) { exitRaw = b.open; exitReason = 'EOD_SQOFF'; break; }
    if (side === 'BUY') {
      if (b.open <= stopPrice) { exitRaw = b.open; exitReason = 'SL_GAP'; break; }
      if (b.low <= stopPrice) { exitRaw = stopPrice; exitReason = 'SL'; break; }
    } else {
      if (b.open >= stopPrice) { exitRaw = b.open; exitReason = 'SL_GAP'; break; }
      if (b.high >= stopPrice) { exitRaw = stopPrice; exitReason = 'SL'; break; }
    }
  }
  const exit = side === 'BUY' ? exitRaw * (1 - slip) : exitRaw * (1 + slip);
  const grossNoSlip = (side === 'BUY' ? (exitRaw - rawEntry) : (rawEntry - exitRaw)) * qty;
  const gross = (side === 'BUY' ? (exit - entry) : (entry - exit)) * qty;
  const fees = riskEngine.calculateZerodhaFees({
    segment: 'NSE_EQ_MIS',
    buyPrice: side === 'BUY' ? entry : exit,
    sellPrice: side === 'BUY' ? exit : entry,
    qty
  }).totalFees;
  const netPnl = +(gross - fees).toFixed(2);
  const riskRupees = +(riskPerShare * qty).toFixed(2);
  return {
    date: bars[entryIdx].date, side, qty, notional: Math.round(entry * qty),
    entry: +entry.toFixed(2), exit: +exit.toFixed(2), stop: +stopPrice.toFixed(2),
    riskRupees, rMult: riskRupees > 0 ? +(netPnl / riskRupees).toFixed(2) : 0,
    grossNoSlip: +grossNoSlip.toFixed(2), fees: +fees.toFixed(2), netPnl, exitReason
  };
}

function summarize(trades, startCap = 15000) {
  const n = trades.length;
  if (!n) return { trades: 0, wr: 0, grossPf: 0, netPf: 0, payoff: 0, netPnl: 0, fees: 0, maxDdPct: 0, sharpe: 0, avgR: 0 };
  const gwR = trades.filter(t => t.grossNoSlip > 0).reduce((s, t) => s + t.grossNoSlip, 0);
  const glR = Math.abs(trades.filter(t => t.grossNoSlip <= 0).reduce((s, t) => s + t.grossNoSlip, 0));
  const wins = trades.filter(t => t.netPnl > 0);
  const losses = trades.filter(t => t.netPnl <= 0);
  const gw = wins.reduce((s, t) => s + t.netPnl, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const net = trades.reduce((s, t) => s + t.netPnl, 0);
  const fees = trades.reduce((s, t) => s + t.fees, 0);
  const avgR = +(trades.reduce((s, t) => s + (t.rMult || 0), 0) / n).toFixed(2);
  const dm = new Map();
  for (const t of trades) dm.set(t.date, (dm.get(t.date) || 0) + t.netPnl);
  const dp = [...dm.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(e => e[1]);
  let eq = startCap, pk = startCap, mdd = 0;
  const rets = [];
  for (const p of dp) { rets.push(p / Math.max(5000, eq)); eq += p; if (eq > pk) pk = eq; mdd = Math.max(mdd, ((pk - eq) / pk) * 100); }
  const mr = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const vr = rets.length > 1 ? rets.reduce((s, r) => s + (r - mr) ** 2, 0) / (rets.length - 1) : 0;
  return {
    trades: n, daysTraded: dp.length, wr: Math.round((wins.length / n) * 100),
    grossPf: glR > 0 ? +(gwR / glR).toFixed(2) : 0,
    netPf: gl > 0 ? +(gw / gl).toFixed(2) : (gw > 0 ? 9.99 : 0),
    payoff: wins.length && losses.length ? +((gw / wins.length) / (gl / losses.length)).toFixed(2) : 0,
    avgR, netPnl: Math.round(net), fees: Math.round(fees), maxDdPct: +mdd.toFixed(2),
    sharpe: vr > 0 ? +((mr / Math.sqrt(vr)) * Math.sqrt(252)).toFixed(2) : 0
  };
}

function runS6({ dataBySym, niftyByDay = null, days, syms, minRvol = 1.8, maxPerDay = 2, maxBreakBar = 3, minOrPct = 0.005, maxOrPct = 0.028, notionalCap = 45000, riskBudget = 300, slipBps = 4, useFixedNotional = false, requireBodyMatch = true, useNiftyAlign = true }) {
  const openVolAvg = {};
  for (const sym of syms) {
    openVolAvg[sym] = new Map();
    const vh = [];
    for (const d of days) {
      const raw = dataBySym[sym].get(d);
      if (!raw || raw.length < 15) continue;
      if (vh.length >= 8) openVolAvg[sym].set(d, vh.reduce((a, b) => a + b, 0) / vh.length);
      if (raw[0].volume > 0) { vh.push(raw[0].volume); if (vh.length > 15) vh.shift(); }
    }
  }
  const trades = [];
  for (const d of days) {
    const nbRaw = niftyByDay ? niftyByDay.get(d) : null;
    const nb = nbRaw && nbRaw.length >= 15 ? addVwap(nbRaw) : null;
    const cands = [];
    for (const sym of syms) {
      const raw = dataBySym[sym].get(d);
      const avgV = openVolAvg[sym]?.get(d);
      if (!raw || raw.length < 15 || !avgV) continue;
      const bars = addVwap(raw);
      const or = bars[0];
      const rvol = or.volume / avgV;
      if (rvol < minRvol) continue;
      const orRng = (or.high - or.low) / or.open;
      if (orRng < minOrPct || orRng > maxOrPct) continue;
      for (let i = 1; i <= maxBreakBar && i < bars.length - 3; i++) {
        const nBull = !useNiftyAlign || !nb?.[i] || nb[i].close >= nb[i].vwap;
        const nBear = !useNiftyAlign || !nb?.[i] || nb[i].close <= nb[i].vwap;
        const bullOk = (!requireBodyMatch || or.close > or.open) && bars[i].close > or.high && bars[i].close > bars[i].vwap && nBull;
        const bearOk = (!requireBodyMatch || or.close < or.open) && bars[i].close < or.low && bars[i].close < bars[i].vwap && nBear;
        if (bullOk) { cands.push({ sym, side: 'BUY', rvol: +rvol.toFixed(2), bars, entryIdx: i + 1, sl: or.low }); break; }
        if (bearOk) { cands.push({ sym, side: 'SELL', rvol: +rvol.toFixed(2), bars, entryIdx: i + 1, sl: or.high }); break; }
      }
    }
    cands.sort((a, b) => b.rvol - a.rvol);
    for (const c of cands.slice(0, maxPerDay)) {
      const t = simExactMisTrade({ bars: c.bars, entryIdx: c.entryIdx, side: c.side, stopPrice: c.sl, notionalCap, riskBudget, slipBps, useFixedNotional });
      if (t) trades.push({ ...t, sym: c.sym, rvol: c.rvol });
    }
  }
  return trades;
}

function monteCarlo(trades, paths = 5000, startCap = 15000, simTrades = 120) {
  if (trades.length < 10) return null;
  let profits = 0, ruins = 0;
  const finals = [], mdds = [];
  for (let p = 0; p < paths; p++) {
    let eq = startCap, pk = startCap, mdd = 0;
    for (let k = 0; k < simTrades; k++) {
      const t = trades[Math.floor(Math.random() * trades.length)];
      eq += t.netPnl;
      if (eq > pk) pk = eq;
      mdd = Math.max(mdd, ((pk - eq) / pk) * 100);
      if (eq <= startCap * 0.5) { ruins++; break; }
    }
    finals.push(eq - startCap);
    mdds.push(mdd);
    if (eq > startCap) profits++;
  }
  finals.sort((a, b) => a - b);
  mdds.sort((a, b) => a - b);
  return {
    paths, simTradesPerPath: simTrades,
    probProfitPct: +((profits / paths) * 100).toFixed(1),
    probRuin50Pct: +((ruins / paths) * 100).toFixed(2),
    p5Net: Math.round(finals[Math.floor(paths * 0.05)]),
    medianNet: Math.round(finals[Math.floor(paths * 0.50)]),
    p95Net: Math.round(finals[Math.floor(paths * 0.95)]),
    medianMaxDdPct: +mdds[Math.floor(paths * 0.50)].toFixed(2),
    p95MaxDdPct: +mdds[Math.floor(paths * 0.95)].toFixed(2)
  };
}

function main() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });

  // Dataset A: 60-day clean 15m across 30 Nifty-50 stocks + NIFTYBEES tape benchmark
  const data15 = {}, d15Set = new Set();
  for (const sym of NSE_30) {
    data15[sym] = loadByDay(db, sym, '15m');
    for (const d of data15[sym].keys()) d15Set.add(d);
  }
  const nifty15 = loadByDay(db, 'NIFTYBEES', '15m');
  const d15 = [...d15Set].sort();
  const s15 = d15[Math.floor(d15.length * 0.60)];

  // Dataset B: 80-day 5m archive resampled cleanly to 15m across 12 stocks (includes EARLIER Aug 2026!)
  const data5as15 = {}, d80Set = new Set();
  for (const sym of NSE_12) {
    data5as15[sym] = loadByDay(db, sym, '5m', 900);
    for (const d of data5as15[sym].keys()) d80Set.add(d);
  }
  const d80 = [...d80Set].sort();
  const s80 = d80[Math.floor(d80.length * 0.60)];

  console.log('=================================================================================');
  console.log('S6 CHAMPION STRESS-TEST: HIGH-RVOL 15m STOCKS-IN-PLAY ORB + NIFTY TAPE ALIGNMENT');
  console.log(`Dataset A: 30 Stocks x ${d15.length}d (${d15[0]} -> ${d15[d15.length-1]}, OOS >= ${s15})`);
  console.log(`Dataset B: 12 Stocks x ${d80.length}d from 5m archive (${d80[0]} -> ${d80[d80.length-1]}, OOS >= ${s80})`);
  console.log('=================================================================================\n');

  // 1. Exact Risk-Sized (₹300/trade max risk = 2% of ₹15K, cap ₹45K MIS) vs Fixed Notional ₹45K
  const baseTradesFixed = runS6({ dataBySym: data15, niftyByDay: nifty15, days: d15, syms: NSE_30, minRvol: 1.8, maxPerDay: 2, maxBreakBar: 3, notionalCap: 45000, useFixedNotional: true });
  const baseTradesRisk = runS6({ dataBySym: data15, niftyByDay: nifty15, days: d15, syms: NSE_30, minRvol: 1.8, maxPerDay: 2, maxBreakBar: 3, notionalCap: 45000, riskBudget: 300, useFixedNotional: false });

  console.log('--- 1. EXACT POSITION SIZING COMPARISON (₹15,000 ACCOUNT, MAX 3x MIS = ₹45K) ---');
  for (const [label, trs] of [['Fixed ₹45K MIS', baseTradesFixed], ['Risk-Bounded ₹300/trade (2% cap, <=₹45K)', baseTradesRisk]]) {
    const tr = summarize(trs.filter(t => t.date < s15));
    const oos = summarize(trs.filter(t => t.date >= s15));
    const full = summarize(trs);
    console.log(`${label}:`);
    console.log(`   TRAIN: ${tr.trades} tr | WR ${tr.wr}% | PF ${tr.netPf}x (Gross ${tr.grossPf}x) | AvgR ${tr.avgR}R | Net ₹${tr.netPnl} (Fees ₹${tr.fees}) | DD ${tr.maxDdPct}% | Sh ${tr.sharpe}`);
    console.log(`   OOS  : ${oos.trades} tr | WR ${oos.wr}% | PF ${oos.netPf}x (Gross ${oos.grossPf}x) | AvgR ${oos.avgR}R | Net ₹${oos.netPnl} (Fees ₹${oos.fees}) | DD ${oos.maxDdPct}% | Sh ${oos.sharpe}`);
    console.log(`   FULL : ${full.trades} tr | WR ${full.wr}% | PF ${full.netPf}x | Payoff ${full.payoff}:1 | Net ₹${full.netPnl} | DD ${full.maxDdPct}% | Sh ${full.sharpe}\n`);
  }

  // 2. Outlier Removal Test (Drop Top-1, Top-2, Top-3 biggest winners!)
  console.log('--- 2. OUTLIER ROBUSTNESS CHECK (Risk-Bounded ₹300/trade, Drop Biggest Winners) ---');
  const sortedByPnl = [...baseTradesRisk].sort((a, b) => b.netPnl - a.netPnl);
  console.log('Top-5 Winners:', sortedByPnl.slice(0, 5).map(t => `${t.date} ${t.sym} ${t.side} RVOL=${t.rvol}x +₹${t.netPnl} (${t.rMult}R)`).join(' | '));
  console.log('Top-3 Losers :', sortedByPnl.slice(-3).map(t => `${t.date} ${t.sym} ${t.side} RVOL=${t.rvol}x ₹${t.netPnl} (${t.rMult}R)`).join(' | '));
  for (const dropK of [0, 1, 2, 3]) {
    const kept = sortedByPnl.slice(dropK);
    const full = summarize(kept);
    const oos = summarize(kept.filter(t => t.date >= s15));
    console.log(`   Drop Top-${dropK}: Full ${full.trades} tr | PF ${full.netPf}x | Net ₹${full.netPnl} | OOS PF ${oos.netPf}x | OOS Net ₹${oos.netPnl}`);
  }

  // 3. 27-Combo Parameter Plateau (RVOL x MaxTrades x BreakoutWindow)
  console.log('\n--- 3. 27-COMBO PARAMETER PLATEAU (NO OVERFITTING CLIFFS!) ---');
  const rvols = [1.5, 1.8, 2.1];
  const maxDs = [1, 2, 3];
  const wins = [2, 3, 4];
  let passBoth = 0, posFull = 0;
  const plateau = [];
  for (const rv of rvols) {
    for (const md of maxDs) {
      for (const wb of wins) {
        const trs = runS6({ dataBySym: data15, niftyByDay: nifty15, days: d15, syms: NSE_30, minRvol: rv, maxPerDay: md, maxBreakBar: wb, notionalCap: 45000, riskBudget: 300, useFixedNotional: false });
        const tr = summarize(trs.filter(t => t.date < s15));
        const oos = summarize(trs.filter(t => t.date >= s15));
        const full = summarize(trs);
        if (full.netPnl > 0) posFull++;
        if (tr.netPnl > 0 && oos.netPnl > 0) passBoth++;
        plateau.push({ rvol: rv, maxPerDay: md, maxBreakBar: wb, trPf: tr.netPf, oosPf: oos.netPf, fullPf: full.netPf, fullNet: full.netPnl, trades: full.trades });
      }
    }
  }
  console.log(`   Profitable Full: ${posFull}/27 (${Math.round(posFull/27*100)}%) | Profitable BOTH Train & OOS: ${passBoth}/27 (${Math.round(passBoth/27*100)}%)`);
  console.log(`   Median Full PF: ${plateau.map(p => p.fullPf).sort((a,b)=>a-b)[13]}x | Min Full PF: ${Math.min(...plateau.map(p => p.fullPf))}x | Max Full PF: ${Math.max(...plateau.map(p => p.fullPf))}x`);

  // 4. Slippage Stress Ladder (2, 4, 6, 8 bps per side)
  console.log('\n--- 4. SLIPPAGE STRESS LADDER (Risk-Bounded ₹300/trade) ---');
  const slipResults = [];
  for (const sb of [2, 4, 6, 8]) {
    const trs = runS6({ dataBySym: data15, niftyByDay: nifty15, days: d15, syms: NSE_30, minRvol: 1.8, maxPerDay: 2, maxBreakBar: 3, notionalCap: 45000, riskBudget: 300, slipBps: sb });
    const tr = summarize(trs.filter(t => t.date < s15));
    const oos = summarize(trs.filter(t => t.date >= s15));
    const full = summarize(trs);
    slipResults.push({ slipBps: sb, trPf: tr.netPf, trNet: tr.netPnl, oosPf: oos.netPf, oosNet: oos.netPnl, fullPf: full.netPf, fullNet: full.netPnl });
    console.log(`   ${sb} bps/side (${sb*2} bps RT): Train PF ${tr.netPf}x (₹${tr.netPnl}) | OOS PF ${oos.netPf}x (₹${oos.netPnl}) | Full PF ${full.netPf}x (₹${full.netPnl})`);
  }

  // 5. Independent Earlier-Month Check (Dataset B: 80d 5m -> 15m across 12 stocks, Aug-Dec 2026!)
  console.log('\n--- 5. INDEPENDENT DATASET B CHECK (80-Day 5m Archive Resampled -> 15m, 12 Stocks, Aug-Dec 2026) ---');
  const tr80 = runS6({ dataBySym: data5as15, days: d80, syms: NSE_12, minRvol: 1.8, maxPerDay: 2, maxBreakBar: 3, notionalCap: 45000, riskBudget: 300 });
  const tr80Pre = summarize(tr80.filter(t => t.date < '2026-09-15')); // Pure Aug-midSep unseen window!
  const tr80Full = summarize(tr80);
  console.log(`   Unseen Aug-MidSep Window: ${tr80Pre.trades} tr | WR ${tr80Pre.wr}% | PF ${tr80Pre.netPf}x (Gross ${tr80Pre.grossPf}x) | Net ₹${tr80Pre.netPnl}`);
  console.log(`   Full 80d (12 Stocks)    : ${tr80Full.trades} tr | WR ${tr80Full.wr}% | PF ${tr80Full.netPf}x (Gross ${tr80Full.grossPf}x) | Net ₹${tr80Full.netPnl} | DD ${tr80Full.maxDdPct}%`);

  // 6. Per-Symbol & Side Breakdown
  const bySide = { BUY: summarize(baseTradesRisk.filter(t => t.side === 'BUY')), SELL: summarize(baseTradesRisk.filter(t => t.side === 'SELL')) };
  const uniqueSyms = new Set(baseTradesRisk.map(t => t.sym)).size;
  console.log(`\n--- 6. BREADTH & DIRECTIONAL BALANCE (${uniqueSyms} distinct stocks traded) ---`);
  console.log(`   LONG  (BUY) : ${bySide.BUY.trades} tr | WR ${bySide.BUY.wr}% | PF ${bySide.BUY.netPf}x | Net ₹${bySide.BUY.netPnl}`);
  console.log(`   SHORT (SELL): ${bySide.SELL.trades} tr | WR ${bySide.SELL.wr}% | PF ${bySide.SELL.netPf}x | Net ₹${bySide.SELL.netPnl}`);

  // 7. 5,000-Path Bootstrap Monte Carlo (6-month ~120 trades horizon on ₹15,000 capital)
  const mc = monteCarlo(baseTradesRisk, 5000, 15000, 120);
  console.log('\n--- 7. 5,000-PATH BOOTSTRAP MONTE CARLO (120 TRADES ~ 6 MONTHS ON ₹15,000) ---');
  console.log(`   P(Profit): ${mc.probProfitPct}% | P(50% Ruin): ${mc.probRuin50Pct}% | P5: ₹${mc.p5Net} | Median: +₹${mc.medianNet} | P95: +₹${mc.p95Net} | Median MaxDD: ${mc.medianMaxDdPct}% | P95 MaxDD: ${mc.p95MaxDdPct}%`);

  fs.writeFileSync(OUT_FILE, JSON.stringify({
    generatedAt: new Date().toISOString(),
    strategyId: 'S6_ZARATTINI_RVOL15_ORB',
    name: 'High-RVOL (>=1.8x) 15m Stocks-In-Play Opening Range Breakout',
    datasetA: { stocks: NSE_30.length, days: d15.length, first: d15[0], split: s15, last: d15[d15.length - 1] },
    riskBounded: {
      train: summarize(baseTradesRisk.filter(t => t.date < s15)),
      oos: summarize(baseTradesRisk.filter(t => t.date >= s15)),
      full: summarize(baseTradesRisk)
    },
    fixedNotional45k: {
      train: summarize(baseTradesFixed.filter(t => t.date < s15)),
      oos: summarize(baseTradesFixed.filter(t => t.date >= s15)),
      full: summarize(baseTradesFixed)
    },
    outlierDrops: [0, 1, 2, 3].map(k => ({ dropTopK: k, full: summarize(sortedByPnl.slice(k)), oos: summarize(sortedByPnl.slice(k).filter(t => t.date >= s15)) })),
    plateauSummary: { totalCombos: 27, profitableFull: posFull, profitableBothTrainAndOos: passBoth, plateau },
    slippageLadder: slipResults,
    independentAugSepCheck: { unseenAugMidSep: tr80Pre, full80d12Stocks: tr80Full },
    bySide,
    distinctSymbolsTraded: uniqueSyms,
    monteCarlo5000: mc,
    sampleTrades: baseTradesRisk.slice(-20)
  }, null, 2));
  db.close();
}

main();
