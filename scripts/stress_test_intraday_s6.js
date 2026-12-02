#!/usr/bin/env node
/**
 * scripts/stress_test_intraday_s6.js
 *
 * OFFICIAL FORENSIC PROOF FOR S6 v2 (CAS-SAFE 15:00 EXIT + FUEL <= 1.25x ATR + ASYM LONG 20-DMA):
 *   1. Exact Risk-Bounded Sizing (₹300/trade = 2% cap, <= 3x MIS = ₹45K, 0.025% NSE MIS STT).
 *   2. Safe CAS Exit (15:00 IST conservative proxy for live 15:08 IST exit ahead of Zerodha 15:12 CAS sweep!).
 *   3. Outlier Removal Check (drop Top-1, Top-2, Top-3 biggest winners).
 *   4. 27-Combo Parameter Plateau (RVOL x MaxTrades x BreakoutWindow).
 *   5. Slippage Stress Ladder (2, 4, 6, 8 bps/side up to 16 bps RT!).
 *   6. Independent 80-Day 5m Archive Validation (12 Stocks, Aug-Dec 2026).
 *   7. 5,000-Path Bootstrap Monte Carlo (120 trades ~ 6 months on ₹15,000).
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

function loadDailyContext(db, syms) {
  const out = {};
  for (const sym of syms) {
    const rows = db.prepare(`SELECT date, open, high, low, close FROM daily_candles WHERE symbol = ? ORDER BY date ASC`).all(sym);
    const m = new Map();
    for (let i = 20; i < rows.length; i++) {
      let s20 = 0, atrSum = 0;
      for (let k = i - 20; k < i; k++) {
        s20 += Number(rows[k].close);
        const pc = k > 0 ? Number(rows[k - 1].close) : Number(rows[k].open);
        atrSum += Math.max(Number(rows[k].high) - Number(rows[k].low), Math.abs(Number(rows[k].high) - pc), Math.abs(Number(rows[k].low) - pc));
      }
      const p = rows[i - 1];
      m.set(rows[i].date, {
        above20: Number(p.close) > s20 / 20,
        prevRangeRatio: (atrSum / 20) > 0 ? (Number(p.high) - Number(p.low)) / (atrSum / 20) : 1.0
      });
    }
    out[sym] = m;
  }
  return out;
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

function simExactMisTrade({ bars, entryIdx, side, stopPrice, squareOffMins = 15 * 60, notionalCap = 45000, riskBudget = 300, slipBps = 4, useFixedNotional = false }) {
  if (entryIdx >= bars.length) return null;
  const rawEntry = bars[entryIdx].open;
  if (!(rawEntry > 0)) return null;
  const slip = slipBps / 10000;
  const entry = side === 'BUY' ? rawEntry * (1 + slip) : rawEntry * (1 - slip);
  const riskPerShare = side === 'BUY' ? (entry - stopPrice) : (stopPrice - entry);
  if (!(riskPerShare > entry * 0.003)) return null;

  const qty = useFixedNotional
    ? Math.max(1, Math.floor(notionalCap / entry))
    : Math.min(Math.floor(riskBudget / riskPerShare), Math.floor(notionalCap / entry));
  if (qty < 1 || qty * entry < 6000) return null;

  let exitRaw = bars[bars.length - 1].close;
  let exitReason = 'EOD_CAS_SAFE';
  for (let j = entryIdx; j < bars.length; j++) {
    const b = bars[j];
    if (b.mins >= squareOffMins) { exitRaw = b.open; exitReason = 'EOD_CAS_SAFE'; break; }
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

function runS6v2({ dataBySym, niftyByDay, dailyCtx, days, syms, minRvol = 1.8, maxPerDay = 2, maxBreakBar = 3, maxPrevRatio = 1.25, asymLong20 = true, notionalCap = 45000, riskBudget = 300, slipBps = 4, useFixedNotional = false }) {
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
    const nd = dailyCtx['NIFTYBEES']?.get(d);
    const cands = [];
    for (const sym of syms) {
      const raw = dataBySym[sym].get(d), avgV = openVolAvg[sym]?.get(d), sd = dailyCtx[sym]?.get(d);
      if (!raw || raw.length < 15 || !avgV || !sd) continue;
      if (sd.prevRangeRatio > maxPrevRatio) continue;
      const bars = addVwap(raw), or = bars[0], rvol = or.volume / avgV;
      if (rvol < minRvol) continue;
      const orRng = (or.high - or.low) / or.open;
      if (orRng < 0.005 || orRng > 0.028) continue;
      for (let i = 1; i <= maxBreakBar && i < bars.length - 3; i++) {
        const nBull = !nb?.[i] || nb[i].close >= nb[i].vwap;
        const nBear = !nb?.[i] || nb[i].close <= nb[i].vwap;
        const longOk = !asymLong20 || (sd.above20 && (nd?.above20 ?? true));
        if (or.close > or.open && bars[i].close > or.high && bars[i].close > bars[i].vwap && nBull && longOk) {
          cands.push({ sym, side: 'BUY', rvol: +rvol.toFixed(2), bars, entryIdx: i + 1, sl: or.low }); break;
        }
        if (or.close < or.open && bars[i].close < or.low && bars[i].close < bars[i].vwap && nBear) {
          cands.push({ sym, side: 'SELL', rvol: +rvol.toFixed(2), bars, entryIdx: i + 1, sl: or.high }); break;
        }
      }
    }
    cands.sort((a, b) => b.rvol - a.rvol);
    for (const c of cands.slice(0, maxPerDay)) {
      const t = simExactMisTrade({ bars: c.bars, entryIdx: c.entryIdx, side: c.side, stopPrice: c.sl, squareOffMins: 15 * 60, notionalCap, riskBudget, slipBps, useFixedNotional });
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
  const dailyCtx = loadDailyContext(db, [...NSE_30, 'NIFTYBEES']);

  const data15 = {}, d15Set = new Set();
  for (const sym of NSE_30) {
    data15[sym] = loadByDay(db, sym, '15m');
    for (const d of data15[sym].keys()) d15Set.add(d);
  }
  const nifty15 = loadByDay(db, 'NIFTYBEES', '15m');
  const d15 = [...d15Set].sort();
  const s15 = d15[Math.floor(d15.length * 0.60)];

  const data5as15 = {}, d80Set = new Set();
  for (const sym of NSE_12) {
    data5as15[sym] = loadByDay(db, sym, '5m', 900);
    for (const d of data5as15[sym].keys()) d80Set.add(d);
  }
  const d80 = [...d80Set].sort();

  const baseRisk = runS6v2({ dataBySym: data15, niftyByDay: nifty15, dailyCtx, days: d15, syms: NSE_30 });
  const baseFixed = runS6v2({ dataBySym: data15, niftyByDay: nifty15, dailyCtx, days: d15, syms: NSE_30, useFixedNotional: true });

  const sortedByPnl = [...baseRisk].sort((a, b) => b.netPnl - a.netPnl);
  let posFull = 0, passBoth = 0;
  const plateau = [];
  for (const rv of [1.5, 1.8, 2.1]) {
    for (const md of [1, 2, 3]) {
      for (const wb of [2, 3, 4]) {
        const trs = runS6v2({ dataBySym: data15, niftyByDay: nifty15, dailyCtx, days: d15, syms: NSE_30, minRvol: rv, maxPerDay: md, maxBreakBar: wb });
        const tr = summarize(trs.filter(t => t.date < s15));
        const oos = summarize(trs.filter(t => t.date >= s15));
        const full = summarize(trs);
        if (full.netPnl > 0) posFull++;
        if (tr.netPnl > 0 && oos.netPnl > 0) passBoth++;
        plateau.push({ rvol: rv, maxPerDay: md, maxBreakBar: wb, trPf: tr.netPf, oosPf: oos.netPf, fullPf: full.netPf, fullNet: full.netPnl, trades: full.trades });
      }
    }
  }

  const slipResults = [2, 4, 6, 8].map(sb => {
    const trs = runS6v2({ dataBySym: data15, niftyByDay: nifty15, dailyCtx, days: d15, syms: NSE_30, slipBps: sb });
    const tr = summarize(trs.filter(t => t.date < s15));
    const oos = summarize(trs.filter(t => t.date >= s15));
    const full = summarize(trs);
    return { slipBps: sb, trPf: tr.netPf, trNet: tr.netPnl, oosPf: oos.netPf, oosNet: oos.netPnl, fullPf: full.netPf, fullNet: full.netPnl };
  });

  const tr80 = runS6v2({ dataBySym: data5as15, niftyByDay: nifty15, dailyCtx, days: d80, syms: NSE_12 });
  const tr80Pre = summarize(tr80.filter(t => t.date < '2026-09-15'));
  const tr80Full = summarize(tr80);
  const bySide = { BUY: summarize(baseRisk.filter(t => t.side === 'BUY')), SELL: summarize(baseRisk.filter(t => t.side === 'SELL')) };
  const mc = monteCarlo(baseRisk, 5000, 15000, 120);

  const result = {
    generatedAt: new Date().toISOString(),
    strategyId: 'S6_V2_RVOL15_FUEL_CAS',
    name: 'S6 v2 High-RVOL 15m Stocks-In-Play ORB (Fuel<=1.25x + Asym 20-DMA + CAS 15:08 Safe Exit)',
    casSquareOffNote: 'Backtested conservatively at 15:00 IST exit; live engine squares off at 15:08 IST (4m ahead of Zerodha 15:12 CAS RMS sweep -> zero ₹59 penalty)',
    datasetA: { stocks: NSE_30.length, days: d15.length, first: d15[0], split: s15, last: d15[d15.length - 1] },
    riskBounded: {
      train: summarize(baseRisk.filter(t => t.date < s15)),
      oos: summarize(baseRisk.filter(t => t.date >= s15)),
      full: summarize(baseRisk)
    },
    fixedNotional45k: {
      train: summarize(baseFixed.filter(t => t.date < s15)),
      oos: summarize(baseFixed.filter(t => t.date >= s15)),
      full: summarize(baseFixed)
    },
    outlierDrops: [0, 1, 2, 3].map(k => ({ dropTopK: k, full: summarize(sortedByPnl.slice(k)), oos: summarize(sortedByPnl.slice(k).filter(t => t.date >= s15)) })),
    plateauSummary: { totalCombos: 27, profitableFull: posFull, profitableBothTrainAndOos: passBoth, plateau },
    slippageLadder: slipResults,
    independentAugSepCheck: { unseenAugMidSep: tr80Pre, full80d12Stocks: tr80Full },
    bySide,
    distinctSymbolsTraded: new Set(baseRisk.map(t => t.sym)).size,
    monteCarlo5000: mc,
    sampleTrades: baseRisk.slice(-20)
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(result, null, 2));
  console.log('=== S6 v2 CAS-SAFE PROOF LOCKED ===');
  console.log('Train:', result.riskBounded.train);
  console.log('OOS  :', result.riskBounded.oos);
  console.log('Full :', result.riskBounded.full);
  console.log('Plateau:', `${posFull}/27 Full | ${passBoth}/27 BOTH Train & OOS`);
  console.log('By Side:', bySide);
  console.log('5K Monte Carlo:', mc);
  db.close();
}

main();
