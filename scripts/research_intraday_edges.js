#!/usr/bin/env node
/**
 * scripts/research_intraday_edges.js
 *
 * 3-YEAR INSTITUTIONAL INTRADAY EDGE DISCOVERY LAB (ZERO-ASSUMPTION, ZERO LOOK-AHEAD)
 *
 * Datasets (100% clean, bucket-aligned SQLite `candles` + `daily_candles`):
 *   - NSE 30 Liquid Nifty-50 Stocks + 3 ETFs: 3-Year `60m` (~730 trading days, 2023-12 -> 2026-12)
 *   - NSE 30 Liquid Nifty-50 Stocks: 60-Day `15m` (2026-09 -> 2026-12)
 *   - MCX 5 Commodities (GOLDM, SILVERMIC, CRUDEOILM, NATGASM, COPPER): 2.4-Year `60m` (~600 trading days)
 *
 * Execution & Friction Realism:
 *   - Strict Chronological 60% Train -> 40% Blind OOS split (never peeking OOS!).
 *   - Next-bar OPEN entry (zero same-bar look-ahead).
 *   - Exact Zerodha statutory fees via `risk.calculateZerodhaFees`:
 *       NSE_EQ_MIS: 0.025% sell STT + min(₹20, 0.03%) brokerage/leg + exchange + GST + stamp
 *       MCX commodity: 0.01% sell CTT + min(₹20, 0.03%) brokerage/leg + exchange + GST + stamp
 *   - Realistic 4 bps/side (0.08% round-trip) slippage.
 *   - Exact constant notional normalization (₹30,000 NSE MIS leg; ₹50,000 MCX Mini leg) -> zero unit-price distortion!
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const riskEngine = require('../risk');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');
const OUT_FILE = path.join(__dirname, '..', 'intraday_edge_research.json');

const NSE_30 = [
  'RELIANCE', 'SBIN', 'HDFCBANK', 'ICICIBANK', 'AXISBANK', 'KOTAKBANK',
  'INFY', 'TCS', 'HCLTECH', 'WIPRO', 'TECHM', 'LT', 'BHARTIARTL',
  'MARUTI', 'M&M', 'BAJFINANCE', 'BAJAJFINSV', 'SUNPHARMA', 'CIPLA',
  'TATASTEEL', 'HINDALCO', 'JSWSTEEL', 'NTPC', 'ONGC', 'POWERGRID',
  'ITC', 'TITAN', 'TRENT', 'ADANIENT', 'ADANIPORTS'
];
const NSE_ETFS = ['NIFTYBEES', 'BANKBEES', 'GOLDBEES'];
const MCX_5 = ['GOLDM', 'SILVERMIC', 'CRUDEOILM', 'NATGASM', 'COPPER'];
const SLIP_BPS = 4;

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
      let s20 = 0, atrSum = 0, vSum = 0;
      for (let k = i - 20; k < i; k++) {
        s20 += Number(rows[k].close);
        vSum += Number(rows[k].volume || 0);
        const pc = k > 0 ? Number(rows[k - 1].close) : Number(rows[k].open);
        atrSum += Math.max(Number(rows[k].high) - Number(rows[k].low), Math.abs(Number(rows[k].high) - pc), Math.abs(Number(rows[k].low) - pc));
      }
      const p = rows[i - 1];
      const pClose = Number(p.close);
      const atr20 = atrSum / 20;
      // Check NR7 (yesterday's range is smallest of last 7 days)
      const pRange = Number(p.high) - Number(p.low);
      let isNr7 = true;
      for (let k = Math.max(0, i - 7); k < i - 1; k++) {
        if ((Number(rows[k].high) - Number(rows[k].low)) <= pRange) { isNr7 = false; break; }
      }
      m.set(rows[i].date, {
        prevClose: pClose,
        prevHigh: Number(p.high),
        prevLow: Number(p.low),
        ma20: s20 / 20,
        bullTrend: pClose > s20 / 20,
        atrPct: atr20 / pClose,
        avgVol20: vSum / 20,
        isNr7
      });
    }
    ctx[sym] = m;
  }
  return ctx;
}

/**
 * Exact normalized intraday simulator.
 * Computes % return cleanly with SL/Target/Square-off, scales to exact `notional` INR,
 * and deducts exact Zerodha statutory fees + round-trip slippage!
 */
function simNormalizedTrade({ bars, entryIdx, side, stopPct = null, stopPrice = null, targetPct = null, targetPrice = null, squareOffMins, notional = 30000, segment = 'NSE_EQ_MIS', slipBps = SLIP_BPS }) {
  if (entryIdx >= bars.length) return null;
  const rawEntry = bars[entryIdx].open;
  if (!(rawEntry > 0)) return null;
  const slip = slipBps / 10000;
  const entry = side === 'BUY' ? rawEntry * (1 + slip) : rawEntry * (1 - slip);

  let sl = stopPrice;
  if (sl == null && stopPct != null) {
    sl = side === 'BUY' ? entry * (1 - stopPct) : entry * (1 + stopPct);
  }
  let tgt = targetPrice;
  if (tgt == null && targetPct != null) {
    tgt = side === 'BUY' ? entry * (1 + targetPct) : entry * (1 - targetPct);
  }

  let exitRaw = bars[bars.length - 1].close;
  let exitReason = 'EOD_SQOFF';

  for (let j = entryIdx; j < bars.length; j++) {
    const b = bars[j];
    if (b.mins >= squareOffMins) {
      exitRaw = b.open;
      exitReason = 'EOD_SQOFF';
      break;
    }
    if (side === 'BUY') {
      if (sl != null && b.open <= sl) { exitRaw = b.open; exitReason = 'SL_GAP'; break; }
      if (sl != null && b.low <= sl) { exitRaw = sl; exitReason = 'SL'; break; }
      if (tgt != null && b.high >= tgt) { exitRaw = tgt; exitReason = 'TARGET'; break; }
    } else {
      if (sl != null && b.open >= sl) { exitRaw = b.open; exitReason = 'SL_GAP'; break; }
      if (sl != null && b.high >= sl) { exitRaw = sl; exitReason = 'SL'; break; }
      if (tgt != null && b.low <= tgt) { exitRaw = tgt; exitReason = 'TARGET'; break; }
    }
  }

  const exit = side === 'BUY' ? exitRaw * (1 - slip) : exitRaw * (1 + slip);
  const rawPct = side === 'BUY' ? (exitRaw - rawEntry) / rawEntry : (rawEntry - exitRaw) / rawEntry;
  const netRetPct = side === 'BUY' ? (exit - entry) / entry : (entry - exit) / entry;
  const grossNoSlip = rawPct * notional;
  const grossAfterSlip = netRetPct * notional;

  // Compute exact Zerodha statutory fees on `notional` using unit price ₹1,000 & qty = notional/1000
  // (brokerage/STT/CTT/exchange/SEBI/stamp depend strictly on buy/sell turnover, identical for any price*qty = notional!)
  const buyNotional = side === 'BUY' ? notional : notional * (exit / entry);
  const sellNotional = side === 'BUY' ? notional * (exit / entry) : notional;
  const refQty = 100;
  const fees = riskEngine.calculateZerodhaFees({
    segment,
    buyPrice: buyNotional / refQty,
    sellPrice: sellNotional / refQty,
    qty: refQty,
    lotMultiplier: 1
  }).totalFees;

  return {
    date: bars[entryIdx].date,
    side,
    notional,
    rawPct: +(rawPct * 100).toFixed(3),
    grossNoSlip: +grossNoSlip.toFixed(2),
    grossAfterSlip: +grossAfterSlip.toFixed(2),
    fees: +fees.toFixed(2),
    netPnl: +(grossAfterSlip - fees).toFixed(2),
    exitReason
  };
}

function summarize(trades) {
  const n = trades.length;
  if (!n) return { trades: 0, wr: 0, grossPf: 0, netPf: 0, payoff: 0, grossNoSlip: 0, netPnl: 0, fees: 0, maxDdPct: 0, sharpe: 0 };
  const gwRaw = trades.filter(t => t.grossNoSlip > 0).reduce((s, t) => s + t.grossNoSlip, 0);
  const glRaw = Math.abs(trades.filter(t => t.grossNoSlip <= 0).reduce((s, t) => s + t.grossNoSlip, 0));
  const wins = trades.filter(t => t.netPnl > 0);
  const losses = trades.filter(t => t.netPnl <= 0);
  const gw = wins.reduce((s, t) => s + t.netPnl, 0);
  const gl = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const net = trades.reduce((s, t) => s + t.netPnl, 0);
  const grossRaw = trades.reduce((s, t) => s + t.grossNoSlip, 0);
  const fees = trades.reduce((s, t) => s + t.fees, 0);

  // Daily equity curve for proper MaxDD and Sharpe
  const dailyMap = new Map();
  for (const t of trades) dailyMap.set(t.date, (dailyMap.get(t.date) || 0) + t.netPnl);
  const dailyPnls = [...dailyMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(e => e[1]);
  let eq = 15000, pk = 15000, mdd = 0;
  const rets = [];
  for (const p of dailyPnls) {
    rets.push(p / Math.max(5000, eq));
    eq += p;
    if (eq > pk) pk = eq;
    mdd = Math.max(mdd, ((pk - eq) / pk) * 100);
  }
  const meanR = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const varR = rets.length > 1 ? rets.reduce((s, r) => s + (r - meanR) ** 2, 0) / (rets.length - 1) : 0;
  const sharpe = varR > 0 ? +((meanR / Math.sqrt(varR)) * Math.sqrt(252)).toFixed(2) : 0;

  return {
    trades: n,
    daysTraded: dailyPnls.length,
    wr: Math.round((wins.length / n) * 100),
    grossPf: glRaw > 0 ? +(gwRaw / glRaw).toFixed(2) : (gwRaw > 0 ? 9.99 : 0),
    netPf: gl > 0 ? +(gw / gl).toFixed(2) : (gw > 0 ? 9.99 : 0),
    payoff: wins.length && losses.length ? +((gw / wins.length) / (gl / losses.length)).toFixed(2) : 0,
    grossNoSlip: Math.round(grossRaw),
    netPnl: Math.round(net),
    avgPnl: +(net / n).toFixed(2),
    fees: Math.round(fees),
    maxDdPct: +mdd.toFixed(2),
    sharpe
  };
}

function addVwap(dayBars) {
  let pv = 0, vSum = 0;
  return dayBars.map(b => {
    const tp = (b.high + b.low + b.close) / 3;
    const v = Math.max(1, b.volume || 1);
    pv += tp * v;
    vSum += v;
    return { ...b, vwap: pv / vSum };
  });
}

function run() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const dailyCtx = loadDailyContext(db, [...NSE_30, ...NSE_ETFS]);

  // 1. Load 3-Year NSE 60m bars
  const nse60 = {}, nse60DaysSet = new Set();
  for (const sym of [...NSE_30, ...NSE_ETFS]) {
    nse60[sym] = loadIntervalByDay(db, sym, '60m', 9 * 60 + 15, 15 * 60 + 25);
    if (NSE_30.includes(sym)) for (const d of nse60[sym].keys()) nse60DaysSet.add(d);
  }
  const nse60Days = [...nse60DaysSet].sort();
  const nse60Split = nse60Days[Math.floor(nse60Days.length * 0.60)];

  // 2. Load 60-Day NSE 15m bars (30 stocks)
  const nse15 = {}, nse15DaysSet = new Set();
  for (const sym of NSE_30) {
    nse15[sym] = loadIntervalByDay(db, sym, '15m', 9 * 60 + 15, 15 * 60 + 25);
    for (const d of nse15[sym].keys()) nse15DaysSet.add(d);
  }
  const nse15Days = [...nse15DaysSet].sort();
  const nse15Split = nse15Days[Math.floor(nse15Days.length * 0.60)];

  // 3. Load 2.4-Year MCX 60m bars (5 commodities, IST 09:00 -> 23:00)
  const mcx60 = {}, mcx60DaysSet = new Set();
  for (const sym of MCX_5) {
    mcx60[sym] = loadIntervalByDay(db, sym, '60m', 9 * 60, 23 * 60);
    for (const d of mcx60[sym].keys()) mcx60DaysSet.add(d);
  }
  const mcx60Days = [...mcx60DaysSet].sort();
  const mcx60Split = mcx60Days[Math.floor(mcx60Days.length * 0.60)];

  // Precompute rolling 20-day opening-bar range ratio & 10:15 volume baseline per NSE stock
  const rollingStats = {};
  for (const sym of NSE_30) {
    rollingStats[sym] = new Map();
    const rngHist = [];
    const vol10Hist = [];
    for (const d of nse60Days) {
      const bars = nse60[sym].get(d);
      if (!bars || bars.length < 6) continue;
      const avgRng = rngHist.length >= 10 ? rngHist.reduce((a, b) => a + b, 0) / rngHist.length : null;
      const avgVol10 = vol10Hist.length >= 10 ? vol10Hist.reduce((a, b) => a + b, 0) / vol10Hist.length : null;
      rollingStats[sym].set(d, { avgRng, avgVol10 });
      const b0 = bars[0];
      rngHist.push((b0.high - b0.low) / b0.open);
      if (rngHist.length > 20) rngHist.shift();
      if (bars[1] && bars[1].volume > 0) {
        vol10Hist.push(bars[1].volume);
        if (vol10Hist.length > 20) vol10Hist.shift();
      }
    }
  }

  const report = [];
  const evalStrat = (id, name, horizon, splitDate, trades) => {
    const tr = summarize(trades.filter(t => t.date < splitDate));
    const oos = summarize(trades.filter(t => t.date >= splitDate));
    const full = summarize(trades);
    const passes = oos.trades >= 25 && oos.netPf >= 1.25 && oos.netPnl > 0 && tr.netPf >= 1.15 && tr.netPnl > 0;
    report.push({ id, name, horizon, splitDate, passes, train: tr, oos, full });
  };

  // =========================================================================
  // PART A: 3-YEAR NSE MIS (30 NIFTY-50 STOCKS, ~730 TRADING DAYS, 60m BARS)
  // =========================================================================

  // I1: Academic First-Hour ORB Breakout on High-Impulse Stocks-In-Play (Zarattini/Aziz style)
  {
    const tr = [];
    for (const d of nse60Days) {
      const cands = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d);
        const dt = dailyCtx[sym]?.get(d);
        const rs = rollingStats[sym]?.get(d);
        if (!bars || bars.length < 6 || !dt || !rs?.avgRng) continue;
        const b0 = bars[0]; // 09:15–10:15
        const rng = (b0.high - b0.low) / b0.open;
        const relRng = rng / rs.avgRng;
        const body = (b0.close - b0.open) / b0.open;
        // Decisive 1st hour impulse (>1.4x normal opening range + closes near high/low)
        const closePos = (b0.high > b0.low) ? (b0.close - b0.low) / (b0.high - b0.low) : 0.5;
        if (relRng >= 1.4 && body >= 0.010 && closePos >= 0.72 && dt.bullTrend) {
          cands.push({ sym, side: 'BUY', score: relRng * Math.abs(body), bars, sl: b0.low });
        } else if (relRng >= 1.4 && body <= -0.010 && closePos <= 0.28 && !dt.bullTrend) {
          cands.push({ sym, side: 'SELL', score: relRng * Math.abs(body), bars, sl: b0.high });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 2)) {
        const t = simNormalizedTrade({ bars: c.bars, entryIdx: 1, side: c.side, stopPrice: c.sl, squareOffMins: 15 * 60 + 15, notional: 30000 });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    evalStrat('I1_SIP_ORB60_3Y', 'I1: 3Y Stocks-In-Play 1st-Hour Impulse Breakout (10:15 -> 15:15, Daily Trend)', '3Y 60m', nse60Split, tr);
  }

  // I2: 3Y Market-Neutral 10:15 Leader/Laggard Momentum Pair (Long Top-2 + Short Bottom-2 across 30 stocks)
  {
    const tr = [];
    for (const d of nse60Days) {
      const snap = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d);
        if (!bars || bars.length < 6) continue;
        const b0 = bars[0];
        snap.push({ sym, ret: (b0.close - b0.open) / b0.open, bars });
      }
      if (snap.length < 20) continue;
      snap.sort((a, b) => b.ret - a.ret);
      for (const top of snap.slice(0, 2)) {
        if (top.ret >= 0.008) {
          const t = simNormalizedTrade({ bars: top.bars, entryIdx: 1, side: 'BUY', stopPct: 0.025, squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) tr.push({ ...t, sym: top.sym });
        }
      }
      for (const bot of snap.slice(-2)) {
        if (bot.ret <= -0.008) {
          const t = simNormalizedTrade({ bars: bot.bars, entryIdx: 1, side: 'SELL', stopPct: 0.025, squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) tr.push({ ...t, sym: bot.sym });
        }
      }
    }
    evalStrat('I2_MN_MOM_3Y', 'I2: 3Y Market-Neutral 10:15 Leader/Laggard Momentum Pair (Top-2/Bot-2 -> 15:15)', '3Y 60m', nse60Split, tr);
  }

  // I3: 3Y Market-Neutral 10:15 Contrarian Fade Pair (Short Top-2 Overextended + Long Bot-2 Panic -> 15:15)
  {
    const tr = [];
    for (const d of nse60Days) {
      const snap = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d);
        if (!bars || bars.length < 6) continue;
        const b0 = bars[0];
        snap.push({ sym, ret: (b0.close - b0.open) / b0.open, bars });
      }
      if (snap.length < 20) continue;
      snap.sort((a, b) => b.ret - a.ret);
      for (const top of snap.slice(0, 2)) {
        if (top.ret >= 0.015) {
          const t = simNormalizedTrade({ bars: top.bars, entryIdx: 1, side: 'SELL', stopPct: 0.025, squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) tr.push({ ...t, sym: top.sym });
        }
      }
      for (const bot of snap.slice(-2)) {
        if (bot.ret <= -0.015) {
          const t = simNormalizedTrade({ bars: bot.bars, entryIdx: 1, side: 'BUY', stopPct: 0.025, squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) tr.push({ ...t, sym: bot.sym });
        }
      }
    }
    evalStrat('I3_MN_REV_3Y', 'I3: 3Y Market-Neutral 10:15 Opening Exhaustion Fade Pair (|1h| >= 1.5% -> 15:15)', '3Y 60m', nse60Split, tr);
  }

  // I4: 3Y Opening Gap + 1st-Hour Confirmation (True Catalyst Gap-and-Go: Gap >= 1.2% + 1st hour green -> 15:15)
  {
    const tr = [];
    for (const d of nse60Days) {
      const cands = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d);
        const dt = dailyCtx[sym]?.get(d);
        if (!bars || bars.length < 6 || !dt) continue;
        const b0 = bars[0];
        const gap = (b0.open - dt.prevClose) / dt.prevClose;
        const h1 = (b0.close - b0.open) / b0.open;
        if (gap >= 0.012 && gap <= 0.06 && h1 > 0.003) {
          cands.push({ sym, side: 'BUY', score: gap + h1, bars, sl: Math.min(b0.low, b0.open * 0.985) });
        } else if (gap <= -0.012 && gap >= -0.06 && h1 < -0.003) {
          cands.push({ sym, side: 'SELL', score: Math.abs(gap + h1), bars, sl: Math.max(b0.high, b0.open * 1.015) });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 2)) {
        const t = simNormalizedTrade({ bars: c.bars, entryIdx: 1, side: c.side, stopPrice: c.sl, squareOffMins: 15 * 60 + 15, notional: 30000 });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    evalStrat('I4_GAP_GO_3Y', 'I4: 3Y Catalyst Gap-and-Go (|Gap| 1.2–6% + 1st-Hour Confirmation -> 15:15)', '3Y 60m', nse60Split, tr);
  }

  // I5: 3Y NR7 Volatility-Compression Breakout (Narrowest 7-day range -> 1st hour breaks PDH/PDL -> 15:15)
  {
    const tr = [];
    for (const d of nse60Days) {
      let taken = 0;
      for (const sym of NSE_30) {
        if (taken >= 2) break;
        const bars = nse60[sym].get(d);
        const dt = dailyCtx[sym]?.get(d);
        if (!bars || bars.length < 6 || !dt || !dt.isNr7) continue;
        const b0 = bars[0];
        if (b0.close > dt.prevHigh && dt.bullTrend) {
          const t = simNormalizedTrade({ bars, entryIdx: 1, side: 'BUY', stopPrice: Math.min(b0.low, dt.prevHigh * 0.992), squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) { tr.push({ ...t, sym }); taken++; }
        } else if (b0.close < dt.prevLow && !dt.bullTrend) {
          const t = simNormalizedTrade({ bars, entryIdx: 1, side: 'SELL', stopPrice: Math.max(b0.high, dt.prevLow * 1.008), squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) { tr.push({ ...t, sym }); taken++; }
        }
      }
    }
    evalStrat('I5_NR7_BO_3Y', 'I5: 3Y Toby Crabel NR7 Volatility Compression Breakout (10:15 -> 15:15)', '3Y 60m', nse60Split, tr);
  }

  // I6: 3Y Gao-Han-Li-Zhou (JFE 2018) Afternoon Continuation (13:15 IST Top-2 Strongest & Bottom-2 Weakest -> 15:15)
  {
    const tr = [];
    for (const d of nse60Days) {
      const snap = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d);
        const dt = dailyCtx[sym]?.get(d);
        if (!bars || bars.length < 6 || !dt) continue;
        const idx = bars.findIndex(b => b.mins === 12 * 60 + 15); // closes 13:15
        if (idx < 0 || idx + 1 >= bars.length - 1) continue;
        const dayRet = (bars[idx].close - dt.prevClose) / dt.prevClose;
        snap.push({ sym, ret: dayRet, bars, entryIdx: idx + 1 });
      }
      if (snap.length < 20) continue;
      snap.sort((a, b) => b.ret - a.ret);
      for (const top of snap.slice(0, 2)) {
        if (top.ret >= 0.015) {
          const t = simNormalizedTrade({ bars: top.bars, entryIdx: top.entryIdx, side: 'BUY', stopPct: 0.018, squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) tr.push({ ...t, sym: top.sym });
        }
      }
      for (const bot of snap.slice(-2)) {
        if (bot.ret <= -0.015) {
          const t = simNormalizedTrade({ bars: bot.bars, entryIdx: bot.entryIdx, side: 'SELL', stopPct: 0.018, squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) tr.push({ ...t, sym: bot.sym });
        }
      }
    }
    evalStrat('I6_AFT_MOM_3Y', 'I6: 3Y Gao-Han-Li-Zhou Institutional Afternoon Momentum (13:15 -> 15:15)', '3Y 60m', nse60Split, tr);
  }

  // I7: 3Y Midday Over-Extension Fade (12:15 IST fade stocks down/up > 2.2% vs prev close -> 15:15)
  {
    const tr = [];
    for (const d of nse60Days) {
      const snap = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d);
        const dt = dailyCtx[sym]?.get(d);
        if (!bars || bars.length < 6 || !dt) continue;
        const idx = bars.findIndex(b => b.mins === 11 * 60 + 15); // closes 12:15
        if (idx < 0 || idx + 1 >= bars.length - 1) continue;
        const dayRet = (bars[idx].close - dt.prevClose) / dt.prevClose;
        snap.push({ sym, ret: dayRet, bars, entryIdx: idx + 1 });
      }
      if (snap.length < 20) continue;
      snap.sort((a, b) => b.ret - a.ret);
      for (const top of snap.slice(0, 2)) {
        if (top.ret >= 0.025) {
          const t = simNormalizedTrade({ bars: top.bars, entryIdx: top.entryIdx, side: 'SELL', stopPct: 0.02, squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) tr.push({ ...t, sym: top.sym });
        }
      }
      for (const bot of snap.slice(-2)) {
        if (bot.ret <= -0.025) {
          const t = simNormalizedTrade({ bars: bot.bars, entryIdx: bot.entryIdx, side: 'BUY', stopPct: 0.02, squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) tr.push({ ...t, sym: bot.sym });
        }
      }
    }
    evalStrat('I7_LUNCH_FADE_3Y', 'I7: 3Y Midday Extreme Exhaustion Fade (12:15 |Move| >= 2.5% -> 15:15)', '3Y 60m', nse60Split, tr);
  }

  // I8: 3Y Academic Market Intraday Momentum on NIFTYBEES & BANKBEES (09:15->13:15 predicts 13:15->15:15)
  {
    const tr = [];
    for (const sym of ['NIFTYBEES', 'BANKBEES']) {
      for (const d of nse60Days) {
        const bars = nse60[sym]?.get(d);
        const dt = dailyCtx[sym]?.get(d);
        if (!bars || bars.length < 6 || !dt) continue;
        const idx = bars.findIndex(b => b.mins === 12 * 60 + 15);
        if (idx < 0 || idx + 1 >= bars.length - 1) continue;
        const ret = (bars[idx].close - dt.prevClose) / dt.prevClose;
        if (ret >= 0.006) {
          const t = simNormalizedTrade({ bars, entryIdx: idx + 1, side: 'BUY', stopPct: 0.012, squareOffMins: 15 * 60 + 15, notional: 50000 });
          if (t) tr.push({ ...t, sym });
        } else if (ret <= -0.006) {
          const t = simNormalizedTrade({ bars, entryIdx: idx + 1, side: 'SELL', stopPct: 0.012, squareOffMins: 15 * 60 + 15, notional: 50000 });
          if (t) tr.push({ ...t, sym });
        }
      }
    }
    evalStrat('I8_ETF_MIM_3Y', 'I8: 3Y Index ETF Market Intraday Momentum (NIFTYBEES/BANKBEES 13:15 -> 15:15)', '3Y 60m', nse60Split, tr);
  }

  // I9: 3Y High-RVOL 11:15 Institutional Volume-Surge Continuation (10:15–11:15 RVOL >= 2.0x + trend -> 15:15)
  {
    const tr = [];
    for (const d of nse60Days) {
      const cands = [];
      for (const sym of NSE_30) {
        const bars = nse60[sym].get(d);
        const rs = rollingStats[sym]?.get(d);
        const dt = dailyCtx[sym]?.get(d);
        if (!bars || bars.length < 6 || !rs?.avgVol10 || !dt) continue;
        const b1 = bars[1]; // 10:15–11:15 real volume bar!
        const rvol = b1.volume / rs.avgVol10;
        const move = (b1.close - bars[0].open) / bars[0].open;
        if (rvol >= 2.0 && move >= 0.012 && b1.close > b1.open) {
          cands.push({ sym, side: 'BUY', score: rvol * move, bars, sl: Math.min(b1.low, b1.close * 0.985) });
        } else if (rvol >= 2.0 && move <= -0.012 && b1.close < b1.open) {
          cands.push({ sym, side: 'SELL', score: rvol * Math.abs(move), bars, sl: Math.max(b1.high, b1.close * 1.015) });
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 2)) {
        const t = simNormalizedTrade({ bars: c.bars, entryIdx: 2, side: c.side, stopPrice: c.sl, squareOffMins: 15 * 60 + 15, notional: 30000 });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    evalStrat('I9_RVOL_SURGE_3Y', 'I9: 3Y High-RVOL (>=2.0x) Institutional Volume-Surge Breakout (11:15 -> 15:15)', '3Y 60m', nse60Split, tr);
  }

  // =========================================================================
  // PART B: 60-DAY CLEAN 15m NSE (30 NIFTY-50 STOCKS)
  // =========================================================================

  // I10: 60d Clean 15m 30-Stock Market-Neutral 09:45 Leader/Laggard Pair -> 15:15
  {
    const tr = [];
    for (const d of nse15Days) {
      const snap = [];
      for (const sym of NSE_30) {
        const raw = nse15[sym].get(d);
        if (!raw || raw.length < 18) continue;
        const bars = addVwap(raw);
        const idx = bars.findIndex(b => b.mins >= 9 * 60 + 45);
        if (idx < 1 || idx + 1 >= bars.length - 3) continue;
        const ret = (bars[idx].close - bars[0].open) / bars[0].open;
        snap.push({ sym, ret, bars, idx });
      }
      if (snap.length < 20) continue;
      snap.sort((a, b) => b.ret - a.ret);
      for (const top of snap.slice(0, 2)) {
        if (top.ret >= 0.008 && top.bars[top.idx].close > top.bars[top.idx].vwap) {
          const t = simNormalizedTrade({ bars: top.bars, entryIdx: top.idx + 1, side: 'BUY', stopPct: 0.02, squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) tr.push({ ...t, sym: top.sym });
        }
      }
      for (const bot of snap.slice(-2)) {
        if (bot.ret <= -0.008 && bot.bars[bot.idx].close < bot.bars[bot.idx].vwap) {
          const t = simNormalizedTrade({ bars: bot.bars, entryIdx: bot.idx + 1, side: 'SELL', stopPct: 0.02, squareOffMins: 15 * 60 + 15, notional: 30000 });
          if (t) tr.push({ ...t, sym: bot.sym });
        }
      }
    }
    evalStrat('I10_15M_MN_PAIR', 'I10: 60d Clean 15m 30-Stock Market-Neutral 09:45 Pair (VWAP aligned -> 15:15)', '60d 15m', nse15Split, tr);
  }

  // I11: 60d Clean 15m High-RVOL ORB15 (09:15–09:30 Breakout on Top-2 Relative Volume Stocks -> 15:15)
  {
    const tr = [];
    // Compute 15-day average 09:15-09:30 volume per stock
    const openVolAvg = {};
    for (const sym of NSE_30) {
      openVolAvg[sym] = new Map();
      const vh = [];
      for (const d of nse15Days) {
        const raw = nse15[sym].get(d);
        if (!raw || raw.length < 18) continue;
        if (vh.length >= 8) openVolAvg[sym].set(d, vh.reduce((a, b) => a + b, 0) / vh.length);
        if (raw[0].volume > 0) { vh.push(raw[0].volume); if (vh.length > 15) vh.shift(); }
      }
    }
    for (const d of nse15Days) {
      const cands = [];
      for (const sym of NSE_30) {
        const raw = nse15[sym].get(d);
        const avgV = openVolAvg[sym]?.get(d);
        if (!raw || raw.length < 18 || !avgV) continue;
        const bars = addVwap(raw);
        const or = bars[0];
        const rvol = or.volume / avgV;
        if (rvol < 1.8) continue;
        const orRng = (or.high - or.low) / or.open;
        if (orRng < 0.005 || orRng > 0.028) continue;
        // Check 09:30 or 09:45 breakout
        for (let i = 1; i <= 3; i++) {
          if (bars[i].close > or.high && bars[i].close > bars[i].vwap) {
            cands.push({ sym, side: 'BUY', score: rvol, bars, entryIdx: i + 1, sl: or.low });
            break;
          } else if (bars[i].close < or.low && bars[i].close < bars[i].vwap) {
            cands.push({ sym, side: 'SELL', score: rvol, bars, entryIdx: i + 1, sl: or.high });
            break;
          }
        }
      }
      cands.sort((a, b) => b.score - a.score);
      for (const c of cands.slice(0, 2)) {
        const t = simNormalizedTrade({ bars: c.bars, entryIdx: c.entryIdx, side: c.side, stopPrice: c.sl, squareOffMins: 15 * 60 + 15, notional: 30000 });
        if (t) tr.push({ ...t, sym: c.sym });
      }
    }
    evalStrat('I11_15M_RVOL_ORB', 'I11: 60d Clean 15m High-RVOL (>=1.8x) Stocks-In-Play ORB -> 15:15', '60d 15m', nse15Split, tr);
  }

  // =========================================================================
  // PART C: 2.4-YEAR MCX COMMODITY INTRADAY (ZERO STT, 0.01% CTT, ₹50K NORM!)
  // =========================================================================

  // M1: 2.4Y MCX US-Session Momentum (18:30 IST follows London+US 13:30–18:30 move -> 22:30 IST)
  {
    const tr = [];
    for (const d of mcx60Days) {
      for (const sym of MCX_5) {
        const bars = mcx60[sym].get(d);
        if (!bars || bars.length < 12) continue;
        const sIdx = bars.findIndex(b => b.mins >= 13 * 60 + 30);
        const eIdx = bars.findIndex(b => b.mins >= 17 * 60 + 30); // closes 18:30
        if (sIdx < 0 || eIdx <= sIdx || eIdx + 1 >= bars.length - 1) continue;
        const ret = (bars[eIdx].close - bars[sIdx].open) / bars[sIdx].open;
        if (ret >= 0.008) {
          const t = simNormalizedTrade({ bars, entryIdx: eIdx + 1, side: 'BUY', stopPct: 0.015, squareOffMins: 22 * 60 + 30, notional: 50000, segment: 'commodity' });
          if (t) tr.push({ ...t, sym });
        } else if (ret <= -0.008) {
          const t = simNormalizedTrade({ bars, entryIdx: eIdx + 1, side: 'SELL', stopPct: 0.015, squareOffMins: 22 * 60 + 30, notional: 50000, segment: 'commodity' });
          if (t) tr.push({ ...t, sym });
        }
      }
    }
    evalStrat('M1_MCX_US_MOM_2Y', 'M1: 2.4Y MCX US-Session Momentum (18:30 follows London move -> 22:30, Zero STT)', '2.4Y 60m', mcx60Split, tr);
  }

  // M2: 2.4Y MCX London Open Asian-Range Breakout (13:30–16:30 breaks 09:30–13:30 Asia H/L -> 22:30 IST)
  {
    const tr = [];
    for (const d of mcx60Days) {
      for (const sym of MCX_5) {
        const bars = mcx60[sym].get(d);
        if (!bars || bars.length < 12) continue;
        const asia = bars.filter(b => b.mins >= 9 * 60 && b.mins < 13 * 60 + 30);
        if (asia.length < 3) continue;
        const asiaH = Math.max(...asia.map(b => b.high));
        const asiaL = Math.min(...asia.map(b => b.low));
        const asiaRng = (asiaH - asiaL) / asia[0].open;
        if (asiaRng < 0.003 || asiaRng > 0.022) continue;
        for (let i = asia.length; i < bars.length - 2; i++) {
          const b = bars[i];
          if (b.mins > 18 * 60 + 30) break;
          if (b.close > asiaH) {
            const t = simNormalizedTrade({ bars, entryIdx: i + 1, side: 'BUY', stopPrice: asiaL, squareOffMins: 22 * 60 + 30, notional: 50000, segment: 'commodity' });
            if (t) tr.push({ ...t, sym });
            break;
          } else if (b.close < asiaL) {
            const t = simNormalizedTrade({ bars, entryIdx: i + 1, side: 'SELL', stopPrice: asiaH, squareOffMins: 22 * 60 + 30, notional: 50000, segment: 'commodity' });
            if (t) tr.push({ ...t, sym });
            break;
          }
        }
      }
    }
    evalStrat('M2_MCX_LONDON_BO_2Y', 'M2: 2.4Y MCX London Breakout of Asian Session Range (13:30–22:30, Zero STT)', '2.4Y 60m', mcx60Split, tr);
  }

  // M3: 2.4Y MCX Cross-Commodity Relative-Strength Pair (17:30 IST Long Strongest + Short Weakest -> 22:30)
  {
    const tr = [];
    for (const d of mcx60Days) {
      const snap = [];
      for (const sym of MCX_5) {
        const bars = mcx60[sym].get(d);
        if (!bars || bars.length < 11) continue;
        const idx = bars.findIndex(b => b.mins >= 17 * 60 + 30);
        if (idx < 4 || idx + 1 >= bars.length - 1) continue;
        const ret = (bars[idx].close - bars[0].open) / bars[0].open;
        snap.push({ sym, ret, bars, idx });
      }
      if (snap.length < 4) continue;
      snap.sort((a, b) => b.ret - a.ret);
      const top = snap[0], bot = snap[snap.length - 1];
      if (top.ret - bot.ret >= 0.015) {
        const t1 = simNormalizedTrade({ bars: top.bars, entryIdx: top.idx + 1, side: 'BUY', stopPct: 0.018, squareOffMins: 22 * 60 + 30, notional: 50000, segment: 'commodity' });
        const t2 = simNormalizedTrade({ bars: bot.bars, entryIdx: bot.idx + 1, side: 'SELL', stopPct: 0.018, squareOffMins: 22 * 60 + 30, notional: 50000, segment: 'commodity' });
        if (t1) tr.push({ ...t1, sym: top.sym });
        if (t2) tr.push({ ...t2, sym: bot.sym });
      }
    }
    evalStrat('M3_MCX_PAIR_2Y', 'M3: 2.4Y MCX 5-Commodity Cross-Sectional Pair (17:30 -> 22:30, Zero STT)', '2.4Y 60m', mcx60Split, tr);
  }

  // M4: 2.4Y MCX US-Open Reversal Fade (18:30 IST fade over-extended London move >= 1.5% -> 22:30 IST)
  {
    const tr = [];
    for (const d of mcx60Days) {
      for (const sym of MCX_5) {
        const bars = mcx60[sym].get(d);
        if (!bars || bars.length < 12) continue;
        const eIdx = bars.findIndex(b => b.mins >= 17 * 60 + 30);
        if (eIdx < 5 || eIdx + 1 >= bars.length - 1) continue;
        const ret = (bars[eIdx].close - bars[0].open) / bars[0].open;
        if (ret >= 0.016) {
          const t = simNormalizedTrade({ bars, entryIdx: eIdx + 1, side: 'SELL', stopPct: 0.016, squareOffMins: 22 * 60 + 30, notional: 50000, segment: 'commodity' });
          if (t) tr.push({ ...t, sym });
        } else if (ret <= -0.016) {
          const t = simNormalizedTrade({ bars, entryIdx: eIdx + 1, side: 'BUY', stopPct: 0.016, squareOffMins: 22 * 60 + 30, notional: 50000, segment: 'commodity' });
          if (t) tr.push({ ...t, sym });
        }
      }
    }
    evalStrat('M4_MCX_US_FADE_2Y', 'M4: 2.4Y MCX US-Open Over-Extension Fade (18:30 |Move| >= 1.6% -> 22:30)', '2.4Y 60m', mcx60Split, tr);
  }

  // M5: 2.4Y MCX Gold/Silver Overnight-to-Asia Trend Continuation (09:30 enters w/ prior day close-to-close trend -> 22:30)
  {
    const tr = [];
    for (const sym of MCX_5) {
      let prevDayClose = null, prevDayOpen = null;
      for (const d of mcx60Days) {
        const bars = mcx60[sym].get(d);
        if (!bars || bars.length < 10) continue;
        if (prevDayClose && prevDayOpen) {
          const yRet = (prevDayClose - prevDayOpen) / prevDayOpen;
          if (yRet >= 0.010) {
            const t = simNormalizedTrade({ bars, entryIdx: 1, side: 'BUY', stopPct: 0.015, squareOffMins: 22 * 60 + 30, notional: 50000, segment: 'commodity' });
            if (t) tr.push({ ...t, sym });
          } else if (yRet <= -0.010) {
            const t = simNormalizedTrade({ bars, entryIdx: 1, side: 'SELL', stopPct: 0.015, squareOffMins: 22 * 60 + 30, notional: 50000, segment: 'commodity' });
            if (t) tr.push({ ...t, sym });
          }
        }
        prevDayOpen = bars[0].open;
        prevDayClose = bars[bars.length - 1].close;
      }
    }
    evalStrat('M5_MCX_DAY2_MOM_2Y', 'M5: 2.4Y MCX Prior-Day Trend Continuation Intraday (10:30 -> 22:30, Zero STT)', '2.4Y 60m', mcx60Split, tr);
  }

  console.log('========================================================================================');
  console.log('3-YEAR INSTITUTIONAL INTRADAY EDGE DISCOVERY LAB (EXACT ZERODHA COSTS + 4 BPS SLIPPAGE)');
  console.log(`NSE 30-Stock 3Y 60m: ${nse60Days.length}d (OOS >= ${nse60Split}) | 60d 15m: ${nse15Days.length}d (OOS >= ${nse15Split}) | MCX 2.4Y: ${mcx60Days.length}d (OOS >= ${mcx60Split})`);
  console.log('========================================================================================\n');

  for (const r of report) {
    const tag = r.passes ? '🏆 PASS BLIND OOS' : (r.oos.grossPf >= 1.15 && r.train.grossPf >= 1.15 ? '⚠️ GROSS ALPHA ONLY (FEES KILL)' : '❌ FAIL');
    console.log(`[${tag}] ${r.name}`);
    console.log(`   TRAIN: ${r.train.trades} tr | WR ${r.train.wr}% | GrossPF ${r.train.grossPf}x (₹${r.train.grossNoSlip}) | NetPF ${r.train.netPf}x | Net ₹${r.train.netPnl} (Fees ₹${r.train.fees}) | Sharpe ${r.train.sharpe}`);
    console.log(`   OOS:   ${r.oos.trades} tr | WR ${r.oos.wr}% | GrossPF ${r.oos.grossPf}x (₹${r.oos.grossNoSlip}) | NetPF ${r.oos.netPf}x | Net ₹${r.oos.netPnl} (Fees ₹${r.oos.fees}, DD ${r.oos.maxDdPct}%) | Sharpe ${r.oos.sharpe}\n`);
  }

  fs.writeFileSync(OUT_FILE, JSON.stringify({
    generatedAt: new Date().toISOString(),
    universe: { nse30: NSE_30.length, etfs: NSE_ETFS.length, mcx5: MCX_5.length },
    windows: {
      nse60: { days: nse60Days.length, first: nse60Days[0], split: nse60Split, last: nse60Days[nse60Days.length - 1] },
      nse15: { days: nse15Days.length, first: nse15Days[0], split: nse15Split, last: nse15Days[nse15Days.length - 1] },
      mcx60: { days: mcx60Days.length, first: mcx60Days[0], split: mcx60Split, last: mcx60Days[mcx60Days.length - 1] }
    },
    assumptions: { slipBpsPerSide: SLIP_BPS, nseNotional: 30000, mcxNotional: 50000, nseSttSellPct: 0.025, mcxCttSellPct: 0.01 },
    report
  }, null, 2));
  db.close();
}

run();
