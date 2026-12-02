#!/usr/bin/env node
/**
 * scripts/research_intraday_deep.js
 *
 * ROUND 4 DEEP-DIVE: HIGH-CONVICTION INSTITUTIONAL INTRADAY DISCOVERY & STRESS LAB
 *
 * Tests whether filtering for TRUE institutional catalysts (High RVOL, 20-Day Breakout,
 * NR7 + Range Expansion, Zarattini 5m/15m High-RVOL Stocks-In-Play ORB, and 1-Day Hold comparison)
 * clears the real Indian NSE MIS 0.18% round-trip cost hurdle across BOTH Train & Blind OOS!
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const riskEngine = require('../risk');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');

const NSE_30 = [
  'RELIANCE', 'SBIN', 'HDFCBANK', 'ICICIBANK', 'AXISBANK', 'KOTAKBANK',
  'INFY', 'TCS', 'HCLTECH', 'WIPRO', 'TECHM', 'LT', 'BHARTIARTL',
  'MARUTI', 'M&M', 'BAJFINANCE', 'BAJAJFINSV', 'SUNPHARMA', 'CIPLA',
  'TATASTEEL', 'HINDALCO', 'JSWSTEEL', 'NTPC', 'ONGC', 'POWERGRID',
  'ITC', 'TITAN', 'TRENT', 'ADANIENT', 'ADANIPORTS'
];
const NSE_12_5M = ['SBIN', 'RELIANCE', 'AXISBANK', 'HDFCBANK', 'ITC', 'KOTAKBANK', 'INFY', 'MARUTI', 'BHARTIARTL', 'LT', 'TCS', 'ICICIBANK'];

function toIst(unixSec) {
  const d = new Date(unixSec * 1000 + 5.5 * 3600000);
  return { date: d.toISOString().slice(0, 10), mins: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

function loadIntervalByDay(db, symbol, interval, minMins, maxMins) {
  const rows = db.prepare(`
    SELECT time, open, high, low, close, volume
    FROM candles WHERE symbol = ? AND interval = ?
    ORDER BY time ASC
  `).all(symbol, interval);
  const byDay = new Map();
  for (const r of rows) {
    const o = Number(r.open), h = Number(r.high), l = Number(r.low), c = Number(r.close), v = Number(r.volume || 0);
    if (!(o > 0 && h > 0 && l > 0 && c > 0 && h >= l)) continue;
    const ist = toIst(Number(r.time));
    if (ist.mins < minMins || ist.mins > maxMins) continue;
    if (!byDay.has(ist.date)) byDay.set(ist.date, []);
    byDay.get(ist.date).push({ time: Number(r.time), date: ist.date, mins: ist.mins, open: o, high: h, low: l, close: c, volume: v });
  }
  return byDay;
}

function loadDailyContext(db, symbols) {
  const ctx = {};
  for (const sym of symbols) {
    const rows = db.prepare(`SELECT date, open, high, low, close, volume FROM daily_candles WHERE symbol = ? ORDER BY date ASC`).all(sym);
    const m = new Map();
    for (let i = 20; i < rows.length; i++) {
      let s20 = 0, hi20 = 0, lo20 = Infinity, atrSum = 0;
      for (let k = i - 20; k < i; k++) {
        const ck = Number(rows[k].close), hk = Number(rows[k].high), lk = Number(rows[k].low);
        s20 += ck;
        hi20 = Math.max(hi20, hk);
        lo20 = Math.min(lo20, lk);
        const pc = k > 0 ? Number(rows[k - 1].close) : Number(rows[k].open);
        atrSum += Math.max(hk - lk, Math.abs(hk - pc), Math.abs(lk - pc));
      }
      const p = rows[i - 1];
      const pRange = Number(p.high) - Number(p.low);
      let isNr7 = true;
      for (let k = Math.max(0, i - 7); k < i - 1; k++) {
        if ((Number(rows[k].high) - Number(rows[k].low)) <= pRange) { isNr7 = false; break; }
      }
      m.set(rows[i].date, {
        prevClose: Number(p.close), prevHigh: Number(p.high), prevLow: Number(p.low),
        hi20, lo20, ma20: s20 / 20, bullTrend: Number(p.close) > s20 / 20,
        atrPct: (atrSum / 20) / Number(p.close), isNr7
      });
    }
    ctx[sym] = m;
  }
  return ctx;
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

function simTrade({ bars, entryIdx, side, stopPrice = null, stopPct = null, targetPrice = null, squareOffMins = 15 * 60 + 15, notional = 30000, slipBps = 4, trailAfter1R = false }) {
  if (entryIdx >= bars.length) return null;
  const rawEntry = bars[entryIdx].open;
  if (!(rawEntry > 0)) return null;
  const slip = slipBps / 10000;
  const entry = side === 'BUY' ? rawEntry * (1 + slip) : rawEntry * (1 - slip);

  let sl = stopPrice != null ? stopPrice : (stopPct != null ? (side === 'BUY' ? entry * (1 - stopPct) : entry * (1 + stopPct)) : null);
  const riskDist = sl != null ? Math.abs(entry - sl) : entry * 0.015;
  if (sl != null && ((side === 'BUY' && sl >= entry * 0.997) || (side === 'SELL' && sl <= entry * 1.003))) return null;

  let exitRaw = bars[bars.length - 1].close;
  let exitReason = 'EOD_SQOFF';
  for (let j = entryIdx; j < bars.length; j++) {
    const b = bars[j];
    if (b.mins >= squareOffMins) { exitRaw = b.open; exitReason = 'EOD_SQOFF'; break; }
    if (side === 'BUY') {
      if (sl != null && b.open <= sl) { exitRaw = b.open; exitReason = 'SL_GAP'; break; }
      if (sl != null && b.low <= sl) { exitRaw = sl; exitReason = sl > entry ? 'TRAIL_WIN' : 'SL'; break; }
      if (targetPrice != null && b.high >= targetPrice) { exitRaw = targetPrice; exitReason = 'TARGET'; break; }
      if (trailAfter1R && b.high >= entry + riskDist) sl = Math.max(sl || 0, entry * 1.002);
    } else {
      if (sl != null && b.open >= sl) { exitRaw = b.open; exitReason = 'SL_GAP'; break; }
      if (sl != null && b.high >= sl) { exitRaw = sl; exitReason = sl < entry ? 'TRAIL_WIN' : 'SL'; break; }
      if (targetPrice != null && b.low <= targetPrice) { exitRaw = targetPrice; exitReason = 'TARGET'; break; }
      if (trailAfter1R && b.low <= entry - riskDist) sl = Math.min(sl || Infinity, entry * 0.998);
    }
  }
  const exit = side === 'BUY' ? exitRaw * (1 - slip) : exitRaw * (1 + slip);
  const rawPct = side === 'BUY' ? (exitRaw - rawEntry) / rawEntry : (rawEntry - exitRaw) / rawEntry;
  const netRetPct = side === 'BUY' ? (exit - entry) / entry : (entry - exit) / entry;
  const buyN = side === 'BUY' ? notional : notional * (exit / entry);
  const sellN = side === 'BUY' ? notional * (exit / entry) : notional;
  const fees = riskEngine.calculateZerodhaFees({ segment: 'NSE_EQ_MIS', buyPrice: buyN / 100, sellPrice: sellN / 100, qty: 100 }).totalFees;
  return {
    date: bars[entryIdx].date, side, rawPct: +(rawPct * 100).toFixed(3),
    grossNoSlip: +(rawPct * notional).toFixed(2),
    fees: +fees.toFixed(2),
    netPnl: +(netRetPct * notional - fees).toFixed(2),
    exitReason
  };
}

function summarize(trades) {
  const n = trades.length;
  if (!n) return { trades: 0, wr: 0, grossPf: 0, netPf: 0, avgRawBps: 0, grossNoSlip: 0, netPnl: 0, fees: 0, maxDdPct: 0, sharpe: 0 };
  const gwR = trades.filter(t => t.grossNoSlip > 0).reduce((s, t) => s + t.grossNoSlip, 0);
  const glR = Math.abs(trades.filter(t => t.grossNoSlip <= 0).reduce((s, t) => s + t.grossNoSlip, 0));
  const wins = trades.filter(t => t.netPnl > 0);
  const losses = trades.filter(t => t.netPnl <= 0);
  const gw = wins.reduce((s, t) => s + t.netPnl, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const net = trades.reduce((s, t) => s + t.netPnl, 0);
  const grossRaw = trades.reduce((s, t) => s + t.grossNoSlip, 0);
  const fees = trades.reduce((s, t) => s + t.fees, 0);
  const avgRawBps = +(trades.reduce((s, t) => s + t.rawPct * 100, 0) / n).toFixed(1);
  const dm = new Map();
  for (const t of trades) dm.set(t.date, (dm.get(t.date) || 0) + t.netPnl);
  const dp = [...dm.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(e => e[1]);
  let eq = 15000, pk = 15000, mdd = 0;
  const rets = [];
  for (const p of dp) { rets.push(p / Math.max(5000, eq)); eq += p; if (eq > pk) pk = eq; mdd = Math.max(mdd, ((pk - eq) / pk) * 100); }
  const mr = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const vr = rets.length > 1 ? rets.reduce((s, r) => s + (r - mr) ** 2, 0) / (rets.length - 1) : 0;
  const sharpe = vr > 0 ? +((mr / Math.sqrt(vr)) * Math.sqrt(252)).toFixed(2) : 0;
  return {
    trades: n, wr: Math.round((wins.length / n) * 100),
    grossPf: glR > 0 ? +(gwR / glR).toFixed(2) : 0,
    netPf: gl > 0 ? +(gw / gl).toFixed(2) : (gw > 0 ? 9.99 : 0),
    avgRawBps, grossNoSlip: Math.round(grossRaw), netPnl: Math.round(net), fees: Math.round(fees),
    maxDdPct: +mdd.toFixed(2), sharpe
  };
}

function run() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const dailyCtx = loadDailyContext(db, NSE_30);

  // Load 3Y 60m, 60d 15m (30 stocks), 80d clean 5m (12 stocks)
  const nse60 = {}, d60Set = new Set();
  const nse15 = {}, d15Set = new Set();
  for (const sym of NSE_30) {
    nse60[sym] = loadIntervalByDay(db, sym, '60m', 9 * 60 + 15, 15 * 60 + 25);
    nse15[sym] = loadIntervalByDay(db, sym, '15m', 9 * 60 + 15, 15 * 60 + 25);
    for (const d of nse60[sym].keys()) d60Set.add(d);
    for (const d of nse15[sym].keys()) d15Set.add(d);
  }
  const d60 = [...d60Set].sort(); const s60 = d60[Math.floor(d60.length * 0.60)];
  const d15 = [...d15Set].sort(); const s15 = d15[Math.floor(d15.length * 0.60)];

  const nse5 = {}, d5Set = new Set();
  for (const sym of NSE_12_5M) {
    nse5[sym] = loadIntervalByDay(db, sym, '5m', 9 * 60 + 15, 15 * 60 + 25);
    for (const d of nse5[sym].keys()) d5Set.add(d);
  }
  const d5 = [...d5Set].sort(); const s5 = d5[Math.floor(d5.length * 0.60)];

  // Rolling 20-day baselines for 60m
  const rs60 = {};
  for (const sym of NSE_30) {
    rs60[sym] = new Map();
    const rh = [], vh10 = [];
    for (const d of d60) {
      const bars = nse60[sym].get(d);
      if (!bars || bars.length < 6) continue;
      rs60[sym].set(d, {
        avgRng: rh.length >= 10 ? rh.reduce((a, b) => a + b, 0) / rh.length : null,
        avgVol10: vh10.length >= 10 ? vh10.reduce((a, b) => a + b, 0) / vh10.length : null
      });
      rh.push((bars[0].high - bars[0].low) / bars[0].open); if (rh.length > 20) rh.shift();
      if (bars[1]?.volume > 0) { vh10.push(bars[1].volume); if (vh10.length > 20) vh10.shift(); }
    }
  }

  const out = [];
  const check = (name, split, trades) => {
    const tr = summarize(trades.filter(t => t.date < split));
    const oos = summarize(trades.filter(t => t.date >= split));
    const pass = oos.trades >= 15 && oos.netPf >= 1.25 && oos.netPnl > 0 && tr.netPf >= 1.15 && tr.netPnl > 0;
    out.push({ name, split, pass, tr, oos });
    console.log(`[${pass ? '🏆 PASS BOTH' : 'FAIL'}] ${name}`);
    console.log(`   TR : ${tr.trades} tr | WR ${tr.wr}% | AvgRaw ${tr.avgRawBps}bps | GrossPF ${tr.grossPf}x | NetPF ${tr.netPf}x | Net ₹${tr.netPnl} (Fees ₹${tr.fees}) | Sh ${tr.sharpe}`);
    console.log(`   OOS: ${oos.trades} tr | WR ${oos.wr}% | AvgRaw ${oos.avgRawBps}bps | GrossPF ${oos.grossPf}x | NetPF ${oos.netPf}x | Net ₹${oos.netPnl} (Fees ₹${oos.fees}, DD ${oos.maxDdPct}%) | Sh ${oos.sharpe}\n`);
  };

  // S1: 3Y 20-Day High/Low Intraday Breakout (1st hour breaks 20-day High/Low with strong body -> 15:15)
  {
    const tr = [];
    for (const d of d60) {
      const cands = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d), dt = dailyCtx[sym]?.get(d), rs = rs60[sym]?.get(d);
        if (!bars || bars.length < 6 || !dt || !rs?.avgRng) continue;
        const b0 = bars[0];
        const relRng = ((b0.high - b0.low) / b0.open) / rs.avgRng;
        if (b0.close > dt.hi20 && b0.open <= dt.hi20 * 1.015 && b0.close > b0.open && relRng >= 1.3) {
          cands.push({ sym, side: 'BUY', score: relRng, bars, sl: b0.low });
        } else if (b0.close < dt.lo20 && b0.open >= dt.lo20 * 0.985 && b0.close < b0.open && relRng >= 1.3) {
          cands.push({ sym, side: 'SELL', score: relRng, bars, sl: b0.high });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 1)) {
        const t = simTrade({ bars: c.bars, entryIdx: 1, side: c.side, stopPrice: c.sl, notional: 60000 });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    check('S1: 3Y 20-Day High/Low Fresh Intraday Breakout (Top-1, RelRng>=1.3x, ₹60K MIS)', s60, tr);
  }

  // S2: 3Y Ultra-Selective Stocks-In-Play (RelRng >= 2.0x + |Body| >= 1.8% + Top/Bot 20% close + Daily Trend, Top-1)
  {
    const tr = [];
    for (const d of d60) {
      const cands = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d), dt = dailyCtx[sym]?.get(d), rs = rs60[sym]?.get(d);
        if (!bars || bars.length < 6 || !dt || !rs?.avgRng) continue;
        const b0 = bars[0];
        const relRng = ((b0.high - b0.low) / b0.open) / rs.avgRng;
        const body = (b0.close - b0.open) / b0.open;
        const cp = b0.high > b0.low ? (b0.close - b0.low) / (b0.high - b0.low) : 0.5;
        if (relRng >= 2.0 && body >= 0.018 && cp >= 0.75 && dt.bullTrend) {
          cands.push({ sym, side: 'BUY', score: relRng * body, bars, sl: b0.low });
        } else if (relRng >= 2.0 && body <= -0.018 && cp <= 0.25 && !dt.bullTrend) {
          cands.push({ sym, side: 'SELL', score: relRng * Math.abs(body), bars, sl: b0.high });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 1)) {
        const t = simTrade({ bars: c.bars, entryIdx: 1, side: c.side, stopPrice: c.sl, notional: 60000 });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    check('S2: 3Y Ultra-Selective SIP Breakout (RelRng>=2.0x, |Body|>=1.8%, Top-1, ₹60K MIS)', s60, tr);
  }

  // S3: 3Y High-RVOL (>=2.5x) 10:15-11:15 Surge + Daily Trend Alignment (Top-1, ₹60K MIS)
  {
    const tr = [];
    for (const d of d60) {
      const cands = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d), dt = dailyCtx[sym]?.get(d), rs = rs60[sym]?.get(d);
        if (!bars || bars.length < 6 || !dt || !rs?.avgVol10) continue;
        const b1 = bars[1];
        const rvol = b1.volume / rs.avgVol10;
        const mv = (b1.close - bars[0].open) / bars[0].open;
        if (rvol >= 2.5 && mv >= 0.015 && b1.close > b1.open && dt.bullTrend) {
          cands.push({ sym, side: 'BUY', score: rvol * mv, bars, sl: Math.min(b1.low, b1.close * 0.985) });
        } else if (rvol >= 2.5 && mv <= -0.015 && b1.close < b1.open && !dt.bullTrend) {
          cands.push({ sym, side: 'SELL', score: rvol * Math.abs(mv), bars, sl: Math.max(b1.high, b1.close * 1.015) });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 1)) {
        const t = simTrade({ bars: c.bars, entryIdx: 2, side: c.side, stopPrice: c.sl, notional: 60000 });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    check('S3: 3Y Ultra-High RVOL (>=2.5x) Volume Breakout + Daily Trend (11:15->15:15, ₹60K MIS)', s60, tr);
  }

  // S4: 3Y NR7 + RelRng >= 1.4x Breakout (Top-1, ₹60K MIS)
  {
    const tr = [];
    for (const d of d60) {
      const cands = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d), dt = dailyCtx[sym]?.get(d), rs = rs60[sym]?.get(d);
        if (!bars || bars.length < 6 || !dt || !dt.isNr7 || !rs?.avgRng) continue;
        const b0 = bars[0];
        const relRng = ((b0.high - b0.low) / b0.open) / rs.avgRng;
        if (relRng < 1.3) continue;
        if (b0.close > dt.prevHigh && b0.close > b0.open && dt.bullTrend) {
          cands.push({ sym, side: 'BUY', score: relRng, bars, sl: b0.low });
        } else if (b0.close < dt.prevLow && b0.close < b0.open && !dt.bullTrend) {
          cands.push({ sym, side: 'SELL', score: relRng, bars, sl: b0.high });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 1)) {
        const t = simTrade({ bars: c.bars, entryIdx: 1, side: c.side, stopPrice: c.sl, notional: 60000 });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    check('S4: 3Y NR7 + Range Expansion (>=1.3x) PDH/PDL Breakout (Top-1, ₹60K MIS)', s60, tr);
  }

  // S5: Zarattini/Aziz EXACT 5-Minute High-RVOL ORB (09:15–09:20 -> 15:15) on CLEAN 80d 5m (12 Stocks)
  {
    const openV5 = {};
    for (const sym of NSE_12_5M) {
      openV5[sym] = new Map();
      const vh = [];
      for (const d of d5) {
        const raw = nse5[sym].get(d);
        if (!raw || raw.length < 40) continue;
        if (vh.length >= 10) openV5[sym].set(d, vh.reduce((a, b) => a + b, 0) / vh.length);
        if (raw[0].volume > 0) { vh.push(raw[0].volume); if (vh.length > 15) vh.shift(); }
      }
    }
    const tr = [];
    for (const d of d5) {
      const cands = [];
      for (const sym of NSE_12_5M) {
        const raw = nse5[sym].get(d), avgV = openV5[sym]?.get(d);
        if (!raw || raw.length < 40 || !avgV) continue;
        const bars = addVwap(raw);
        const or = bars[0]; // 09:15–09:20 exact 5-minute opening bar!
        const rvol = or.volume / avgV;
        if (rvol < 1.5) continue;
        const orRng = (or.high - or.low) / or.open;
        if (orRng < 0.003 || orRng > 0.020) continue;
        const isBull = or.close > or.open;
        const isBear = or.close < or.open;
        for (let i = 1; i <= 5; i++) {
          if (isBull && bars[i].close > or.high && bars[i].close > bars[i].vwap) {
            cands.push({ sym, side: 'BUY', score: rvol, bars, entryIdx: i + 1, sl: or.low });
            break;
          } else if (isBear && bars[i].close < or.low && bars[i].close < bars[i].vwap) {
            cands.push({ sym, side: 'SELL', score: rvol, bars, entryIdx: i + 1, sl: or.high });
            break;
          }
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 2)) {
        const t = simTrade({ bars: c.bars, entryIdx: c.entryIdx, side: c.side, stopPrice: c.sl, notional: 45000 });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    check('S5: 80d Clean 5m Zarattini/Aziz High-RVOL (>=1.5x) 5m ORB -> 15:15 (12 Stocks)', s5, tr);
  }

  // S6: Clean 60d 15m High-RVOL ORB across 30 Stocks (RVOL>=1.8x, ₹45K MIS + 1.5x Slippage Stress!)
  for (const slipBps of [4, 6]) {
    const openV15 = {};
    for (const sym of NSE_30) {
      openV15[sym] = new Map();
      const vh = [];
      for (const d of d15) {
        const raw = nse15[sym].get(d);
        if (!raw || raw.length < 18) continue;
        if (vh.length >= 8) openV15[sym].set(d, vh.reduce((a, b) => a + b, 0) / vh.length);
        if (raw[0].volume > 0) { vh.push(raw[0].volume); if (vh.length > 15) vh.shift(); }
      }
    }
    const tr = [];
    for (const d of d15) {
      const cands = [];
      for (const sym of NSE_30) {
        const raw = nse15[sym].get(d), avgV = openV15[sym]?.get(d), dt = dailyCtx[sym]?.get(d);
        if (!raw || raw.length < 18 || !avgV || !dt) continue;
        const bars = addVwap(raw);
        const or = bars[0];
        const rvol = or.volume / avgV;
        if (rvol < 1.8) continue;
        const orRng = (or.high - or.low) / or.open;
        if (orRng < 0.005 || orRng > 0.028) continue;
        // Direction must match OR candle body (Zarattini rule!)
        for (let i = 1; i <= 3; i++) {
          if (or.close > or.open && bars[i].close > or.high && bars[i].close > bars[i].vwap) {
            cands.push({ sym, side: 'BUY', score: rvol, bars, entryIdx: i + 1, sl: or.low });
            break;
          } else if (or.close < or.open && bars[i].close < or.low && bars[i].close < bars[i].vwap) {
            cands.push({ sym, side: 'SELL', score: rvol, bars, entryIdx: i + 1, sl: or.high });
            break;
          }
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 2)) {
        const t = simTrade({ bars: c.bars, entryIdx: c.entryIdx, side: c.side, stopPrice: c.sl, notional: 45000, slipBps });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    check(`S6: 60d Clean 15m Zarattini High-RVOL (>=1.8x) ORB + Body Match (30 Stocks, ${slipBps}bps slip)`, s15, tr);
  }

  // S7: SAME S1/S2/S3/S4 Signals -> What if held 1-Day CNC (10:15 Today -> 09:30 Next Day, ₹0 Brokerage on Zerodha)?
  {
    // Test 3Y High-RVOL 20-Day High Breakout held to Next-Day Close (1-Day Swing CNC, ₹0 brok, 0.1% STT + ₹15.34 DP)
    const tr = [];
    for (const d of d60) {
      const idxD = d60.indexOf(d);
      if (idxD + 1 >= d60.length) continue;
      const nextD = d60[idxD + 1];
      const cands = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d), nextBars = nse60[sym].get(nextD), dt = dailyCtx[sym]?.get(d), rs = rs60[sym]?.get(d);
        if (!bars || bars.length < 6 || !nextBars || nextBars.length < 2 || !dt || !rs?.avgRng) continue;
        const b0 = bars[0];
        const relRng = ((b0.high - b0.low) / b0.open) / rs.avgRng;
        if (b0.close > dt.hi20 && b0.open <= dt.hi20 * 1.015 && b0.close > b0.open && relRng >= 1.3) {
          cands.push({ sym, score: relRng, entryRaw: bars[1].open, exitRaw: nextBars[0].open, sl: b0.low, bars });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 1)) {
        const entry = c.entryRaw * 1.0004;
        // Check intraday stop
        let stopped = false;
        for (let j = 1; j < c.bars.length; j++) if (c.bars[j].low <= c.sl) { stopped = true; break; }
        const exit = (stopped ? c.sl : c.exitRaw) * 0.9996;
        const notional = 15000; // CNC 1x cash
        const rawPct = ((stopped ? c.sl : c.exitRaw) - c.entryRaw) / c.entryRaw;
        const netRetPct = (exit - entry) / entry;
        const fees = +(notional * 0.002 + 15.34 + 3).toFixed(2); // 0.1% buy + 0.1% sell STT + ₹15.34 DP + stamp
        tr.push({ date: d, sym: c.sym, side: 'BUY', rawPct: +(rawPct * 100).toFixed(3), grossNoSlip: +(rawPct * notional).toFixed(2), fees, netPnl: +(netRetPct * notional - fees).toFixed(2) });
      }
    }
    check('S7: 3Y Same S1 20D-High Breakout Held Overnight (10:15 -> Next 09:15 Open CNC)', s60, tr);
  }

  // S8: 3Y 1-Hour ORB Breakout WITHOUT Daily-Trend Filter, WIDE Stop (no tight whipsaw), ₹60K MIS
  {
    const tr = [];
    for (const d of d60) {
      const cands = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d), rs = rs60[sym]?.get(d);
        if (!bars || bars.length < 6 || !rs?.avgRng) continue;
        const b0 = bars[0];
        const relRng = ((b0.high - b0.low) / b0.open) / rs.avgRng;
        const body = (b0.close - b0.open) / b0.open;
        if (relRng >= 1.5 && Math.abs(body) >= 0.012) {
          cands.push({ sym, side: body > 0 ? 'BUY' : 'SELL', score: relRng * Math.abs(body), bars, sl: body > 0 ? b0.low : b0.high });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 1)) {
        const t = simTrade({ bars: c.bars, entryIdx: 1, side: c.side, stopPrice: c.sl, notional: 60000 });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    check('S8: 3Y Top-1 Opening Impulse Continuation (RelRng>=1.5x, |Body|>=1.2%, ₹60K MIS)', s60, tr);
  }

  db.close();
}

run();
