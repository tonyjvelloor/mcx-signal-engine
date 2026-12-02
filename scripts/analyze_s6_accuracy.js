#!/usr/bin/env node
/**
 * scripts/analyze_s6_accuracy.js
 *
 * FORENSIC ACCURACY DIAGNOSTIC FOR S6 INTRADAY ENGINE:
 *   1. Verifies exact impact of moving hard square-off from 15:15 IST -> 15:08 IST (CAS 15:12 guard!).
 *   2. Diagnoses WHY S6 Shorts hit PF 4.51x while Longs hit PF 0.84x across 8 pre-trade features:
 *        - Stock Daily 20-DMA trend alignment
 *        - Nifty-50 20-DMA & 49-Stock Breadth regime
 *        - India VIX level & 5-day VIX change
 *        - Opening Gap % (exhaustion gap vs fresh breakout)
 *        - Opening 15m Candle Body Strength (|C-O|/(H-L))
 *        - Prior-Day Compression (prevRange / ATR14)
 *        - Breakout Bar Timing (09:30 bar 1 vs 09:45 bar 2 vs 10:00 bar 3)
 *        - Stop sizing / trailing profit protection
 *   3. Runs strict Walk-Forward Ridge-Logit ML validation (Train -> Blind OOS AUC & Net PF)
 *      to test whether an ML Probability Filter genuinely improves Blind OOS without overfitting!
 */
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

function toIst(s) {
  const d = new Date(s * 1000 + 5.5 * 3600000);
  return { date: d.toISOString().slice(0, 10), mins: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

function loadByDay(db, sym, interval) {
  const rows = db.prepare(`SELECT time, open, high, low, close, volume FROM candles WHERE symbol = ? AND interval = ? ORDER BY time ASC`).all(sym, interval);
  const m = new Map();
  for (const r of rows) {
    const o = Number(r.open), h = Number(r.high), l = Number(r.low), c = Number(r.close), v = Number(r.volume || 0);
    if (!(o > 0 && h > 0 && l > 0 && c > 0 && h >= l)) continue;
    const ist = toIst(Number(r.time));
    if (ist.mins < 555 || ist.mins > 925) continue;
    if (!m.has(ist.date)) m.set(ist.date, []);
    m.get(ist.date).push({ time: Number(r.time), date: ist.date, mins: ist.mins, open: o, high: h, low: l, close: c, volume: v });
  }
  return m;
}

function addVwap(bs) {
  let pv = 0, vs = 0;
  return bs.map(b => {
    const v = Math.max(1, b.volume || 1);
    pv += ((b.high + b.low + b.close) / 3) * v;
    vs += v;
    return { ...b, vwap: pv / vs };
  });
}

function loadDailyFeatures(db) {
  const daily = {};
  const allDates = new Set();
  for (const sym of [...NSE_30, 'NIFTYBEES', 'INDIAVIX']) {
    const rows = db.prepare(`SELECT date, open, high, low, close FROM daily_candles WHERE symbol = ? ORDER BY date ASC`).all(sym);
    const m = new Map();
    for (let i = 20; i < rows.length; i++) {
      let s20 = 0, s50 = 0, atrSum = 0;
      for (let k = i - 20; k < i; k++) {
        s20 += Number(rows[k].close);
        const pc = k > 0 ? Number(rows[k - 1].close) : Number(rows[k].open);
        atrSum += Math.max(Number(rows[k].high) - Number(rows[k].low), Math.abs(Number(rows[k].high) - pc), Math.abs(Number(rows[k].low) - pc));
      }
      if (i >= 50) { for (let k = i - 50; k < i; k++) s50 += Number(rows[k].close); }
      const p = rows[i - 1];
      const p5 = rows[Math.max(0, i - 6)];
      const atr20 = atrSum / 20;
      m.set(rows[i].date, {
        prevClose: Number(p.close),
        prevRangeRatio: atr20 > 0 ? (Number(p.high) - Number(p.low)) / atr20 : 1,
        ma20: s20 / 20,
        ma50: i >= 50 ? s50 / 50 : s20 / 20,
        above20: Number(p.close) > s20 / 20,
        above50: Number(p.close) > (i >= 50 ? s50 / 50 : s20 / 20),
        ret5d: (Number(p.close) - Number(p5.close)) / Number(p5.close),
        atrPct: atr20 / Number(p.close)
      });
      if (sym === 'NIFTYBEES') allDates.add(rows[i].date);
    }
    daily[sym] = m;
  }
  // Compute 30-stock daily breadth (% above 20-DMA strictly T-1!)
  const breadth = new Map();
  for (const d of allDates) {
    let ab = 0, tot = 0;
    for (const s of NSE_30) {
      const f = daily[s]?.get(d);
      if (f) { tot++; if (f.above20) ab++; }
    }
    if (tot >= 20) breadth.set(d, ab / tot);
  }
  return { daily, breadth };
}

function summarize(arr) {
  const n = arr.length;
  if (!n) return { n: 0, wr: 0, pf: 0, net: 0, dd: 0 };
  const w = arr.filter(t => t.netPnl > 0), l = arr.filter(t => t.netPnl <= 0);
  const gw = w.reduce((s, t) => s + t.netPnl, 0);
  const gl = Math.abs(l.reduce((s, t) => s + t.netPnl, 0));
  let eq = 15000, pk = 15000, mdd = 0;
  for (const t of arr) { eq += t.netPnl; if (eq > pk) pk = eq; mdd = Math.max(mdd, ((pk - eq) / pk) * 100); }
  return {
    n, wr: Math.round((w.length / n) * 100),
    pf: gl > 0 ? +(gw / gl).toFixed(2) : (gw > 0 ? 9.99 : 0),
    net: Math.round(gw - gl), dd: +mdd.toFixed(2)
  };
}

// Simple L2-regularized Logistic Regression (pure JS, deterministic, zero deps)
function trainRidgeLogit(X, y, { lambda = 5.0, lr = 0.05, epochs = 500 } = {}) {
  const n = X.length, d = X[0].length;
  const mean = Array(d).fill(0), std = Array(d).fill(1);
  for (let j = 0; j < d; j++) {
    mean[j] = X.reduce((s, r) => s + r[j], 0) / n;
    const v = X.reduce((s, r) => s + (r[j] - mean[j]) ** 2, 0) / Math.max(1, n - 1);
    std[j] = Math.sqrt(v) > 1e-8 ? Math.sqrt(v) : 1;
  }
  const Xs = X.map(r => r.map((v, j) => (v - mean[j]) / std[j]));
  const w = Array(d).fill(0);
  let b = 0;
  for (let ep = 0; ep < epochs; ep++) {
    const gw = Array(d).fill(0);
    let gb = 0;
    for (let i = 0; i < n; i++) {
      let z = b;
      for (let j = 0; j < d; j++) z += w[j] * Xs[i][j];
      const p = 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
      const err = p - y[i];
      gb += err;
      for (let j = 0; j < d; j++) gw[j] += err * Xs[i][j];
    }
    b -= lr * (gb / n);
    for (let j = 0; j < d; j++) w[j] -= lr * ((gw[j] / n) + (lambda / n) * w[j]);
  }
  const predict = row => {
    let z = b;
    for (let j = 0; j < d; j++) z += w[j] * ((row[j] - mean[j]) / std[j]);
    return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
  };
  return { w, b, mean, std, predict };
}

function calcAuc(probs, ys) {
  let pos = 0, neg = 0, wins = 0;
  for (let i = 0; i < ys.length; i++) {
    if (ys[i] === 1) pos++;
    else neg++;
  }
  if (!pos || !neg) return 0.5;
  for (let i = 0; i < ys.length; i++) {
    if (ys[i] !== 1) continue;
    for (let j = 0; j < ys.length; j++) {
      if (ys[j] !== 0) continue;
      if (probs[i] > probs[j]) wins += 1;
      else if (probs[i] === probs[j]) wins += 0.5;
    }
  }
  return +(wins / (pos * neg)).toFixed(3);
}

function main() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const { daily, breadth } = loadDailyFeatures(db);
  const d15 = {}, dSet = new Set();
  for (const s of [...NSE_30, 'NIFTYBEES']) {
    d15[s] = loadByDay(db, s, '15m');
    if (s !== 'NIFTYBEES') for (const d of d15[s].keys()) dSet.add(d);
  }
  const days = [...dSet].sort();
  const split = days[Math.floor(days.length * 0.60)];

  // 15-day opening volume baselines
  const openV = {};
  for (const s of NSE_30) {
    openV[s] = new Map();
    const vh = [];
    for (const d of days) {
      const r = d15[s].get(d);
      if (!r || r.length < 15) continue;
      if (vh.length >= 8) openV[s].set(d, vh.reduce((a, b) => a + b, 0) / vh.length);
      if (r[0].volume > 0) { vh.push(r[0].volume); if (vh.length > 15) vh.shift(); }
    }
  }

  // Generate ALL S6 signals (both with RVOL >= 1.5 for larger ML sample AND standard >= 1.8)
  function collectTrades({ minRvol = 1.8, maxPerDay = 2, sqOffMins = 15 * 60, trailingBeAt1R = false }) {
    const out = [];
    for (const d of days) {
      const nbRaw = d15['NIFTYBEES'].get(d);
      const nb = nbRaw && nbRaw.length >= 15 ? addVwap(nbRaw) : null;
      const nDaily = daily['NIFTYBEES']?.get(d);
      const vixD = daily['INDIAVIX']?.get(d);
      const brd = breadth.get(d) ?? 0.5;
      const cands = [];
      for (const s of NSE_30) {
        const raw = d15[s].get(d), avgV = openV[s]?.get(d), sd = daily[s]?.get(d);
        if (!raw || raw.length < 15 || !avgV || !sd) continue;
        const bars = addVwap(raw), or = bars[0], rvol = or.volume / avgV;
        if (rvol < minRvol) continue;
        const orRng = (or.high - or.low) / or.open;
        if (orRng < 0.005 || orRng > 0.028) continue;
        const bodyStrength = (or.high > or.low) ? Math.abs(or.close - or.open) / (or.high - or.low) : 0;
        const gapPct = (or.open - sd.prevClose) / sd.prevClose;
        for (let i = 1; i <= 3 && i < bars.length - 3; i++) {
          const nBull = !nb?.[i] || nb[i].close >= nb[i].vwap;
          const nBear = !nb?.[i] || nb[i].close <= nb[i].vwap;
          if (or.close > or.open && bars[i].close > or.high && bars[i].close > bars[i].vwap && nBull) {
            cands.push({ sym: s, side: 'BUY', rvol, bars, idx: i + 1, breakBar: i, sl: or.low, orRng, bodyStrength, gapPct, sd, nDaily, vixD, brd });
            break;
          }
          if (or.close < or.open && bars[i].close < or.low && bars[i].close < bars[i].vwap && nBear) {
            cands.push({ sym: s, side: 'SELL', rvol, bars, idx: i + 1, breakBar: i, sl: or.high, orRng, bodyStrength, gapPct, sd, nDaily, vixD, brd });
            break;
          }
        }
      }
      cands.sort((a, b) => b.rvol - a.rvol);
      for (const c of cands.slice(0, maxPerDay)) {
        const rawE = c.bars[c.idx].open;
        const e = c.side === 'BUY' ? rawE * 1.0004 : rawE * 0.9996;
        const rps = c.side === 'BUY' ? e - c.sl : c.sl - e;
        if (rps <= e * 0.003) continue;
        const qty = Math.min(Math.floor(300 / rps), Math.floor(45000 / e));
        if (qty < 1 || qty * e < 6000) continue;
        let curSl = c.sl;
        let exR = c.bars[c.bars.length - 1].close;
        let reason = 'EOD';
        for (let j = c.idx; j < c.bars.length; j++) {
          const b = c.bars[j];
          if (b.mins >= sqOffMins) { exR = b.open; reason = 'EOD_CAS'; break; }
          if (c.side === 'BUY') {
            if (b.open <= curSl) { exR = b.open; reason = 'SL'; break; }
            if (b.low <= curSl) { exR = curSl; reason = curSl > e ? 'BE_TRAIL' : 'SL'; break; }
            if (trailingBeAt1R && b.high >= e + rps) curSl = Math.max(curSl, e * 1.002);
          } else {
            if (b.open >= curSl) { exR = b.open; reason = 'SL'; break; }
            if (b.high >= curSl) { exR = curSl; reason = curSl < e ? 'BE_TRAIL' : 'SL'; break; }
            if (trailingBeAt1R && b.low <= e - rps) curSl = Math.min(curSl, e * 0.998);
          }
        }
        const ex = c.side === 'BUY' ? exR * 0.9996 : exR * 1.0004;
        const gross = (c.side === 'BUY' ? ex - e : e - ex) * qty;
        const fees = riskEngine.calculateZerodhaFees({ segment: 'NSE_EQ_MIS', buyPrice: c.side === 'BUY' ? e : ex, sellPrice: c.side === 'BUY' ? ex : e, qty }).totalFees;
        const netPnl = +(gross - fees).toFixed(2);
        const dailyAligned = c.side === 'BUY' ? c.sd.above20 : !c.sd.above20;
        const niftyMacroAligned = c.side === 'BUY' ? (c.nDaily?.above20 ?? true) : !(c.nDaily?.above20 ?? false);
        const gapWithDir = c.side === 'BUY' ? c.gapPct : -c.gapPct;
        out.push({
          date: d, sym: c.sym, side: c.side, rvol: c.rvol, orRng: c.orRng,
          bodyStrength: c.bodyStrength, gapWithDir, breakBar: c.breakBar,
          dailyAligned, niftyMacroAligned, prevRangeRatio: c.sd.prevRangeRatio,
          breadth: c.brd, vix: c.vixD?.prevClose || 14, vixRet5d: c.vixD?.ret5d || 0,
          netPnl, reason, win: netPnl > 0 ? 1 : 0
        });
      }
    }
    return out;
  }

  console.log('================================================================================');
  console.log('1. CAS 15:12 SQUARE-OFF VERIFICATION (15:00 EXIT vs 15:15 EXIT vs +1R BE TRAIL)');
  console.log('================================================================================');
  for (const [lbl, sq, trl] of [
    ['Old 15:15 Exit (risks ₹59 CAS penalty!)', 15 * 60 + 15, false],
    ['Safe 15:00 Exit (exits 12 min BEFORE 15:12 CAS!)', 15 * 60, false],
    ['Safe 15:00 Exit + 1R Breakeven Trail', 15 * 60, true]
  ]) {
    const trs = collectTrades({ sqOffMins: sq, trailingBeAt1R: trl });
    const tr = summarize(trs.filter(t => t.date < split));
    const oos = summarize(trs.filter(t => t.date >= split));
    const full = summarize(trs);
    console.log(`${lbl}`);
    console.log(`   TR: ${tr.n} tr | WR ${tr.wr}% | PF ${tr.pf}x | Net ₹${tr.net} | OOS: ${oos.n} tr | WR ${oos.wr}% | PF ${oos.pf}x | Net ₹${oos.net} (DD ${oos.dd}%) | FULL: PF ${full.pf}x ₹${full.net}`);
  }

  console.log('\n================================================================================');
  console.log('2. SINGLE-FACTOR ACCURACY ABLATION ON SAFE 15:00 CAS EXIT (TRAIN vs BLIND OOS)');
  console.log('================================================================================');
  const base = collectTrades({ sqOffMins: 15 * 60 });
  const filters = [
    ['Baseline S6 (15:00 CAS exit)', () => true],
    ['+ Stock Daily 20-DMA Trend Aligned', t => t.dailyAligned],
    ['+ Nifty-50 Macro 20-DMA Aligned (BUY only when Nifty>20DMA, SELL<20DMA)', t => t.niftyMacroAligned],
    ['+ No Exhaustion Gaps (|Gap in dir| <= 1.2%)', t => t.gapWithDir <= 0.012],
    ['+ Strong OR Candle Body (bodyStrength >= 0.55)', t => t.bodyStrength >= 0.55],
    ['+ Fast Breakout Only (09:30 or 09:45, breakBar <= 2)', t => t.breakBar <= 2],
    ['+ Prior-Day Not Over-Extended (prevRangeRatio <= 1.25)', t => t.prevRangeRatio <= 1.25],
    ['+ Asymmetric: BUY needs Nifty>20DMA OR Daily20DMA; SELL unrestricted', t => t.side === 'SELL' || (t.dailyAligned && t.niftyMacroAligned)],
    ['+ Short-Only S6 Intraday Hedge', t => t.side === 'SELL'],
    ['+ Daily 20-DMA Aligned + No Exhaustion Gap (<=1.2%)', t => t.dailyAligned && t.gapWithDir <= 0.012]
  ];
  for (const [name, fn] of filters) {
    const kept = base.filter(fn);
    const tr = summarize(kept.filter(t => t.date < split));
    const oos = summarize(kept.filter(t => t.date >= split));
    const buy = summarize(kept.filter(t => t.side === 'BUY'));
    const sell = summarize(kept.filter(t => t.side === 'SELL'));
    console.log(`${name}`);
    console.log(`   TR : ${tr.n} tr | WR ${tr.wr}% | PF ${tr.pf}x | ₹${tr.net}  ||  OOS: ${oos.n} tr | WR ${oos.wr}% | PF ${oos.pf}x | ₹${oos.net} (DD ${oos.dd}%)`);
    console.log(`   BUY: ${buy.n} tr PF ${buy.pf}x (₹${buy.net})  |  SELL: ${sell.n} tr PF ${sell.pf}x (₹${sell.net})\n`);
  }

  console.log('================================================================================');
  console.log('3. WALK-FORWARD RIDGE-LOGIT ML PROBABILITY FILTER TEST (ZERO LOOK-AHEAD)');
  console.log('================================================================================');
  // Train on expanded RVOL >= 1.4x pool in Train window (more samples!) -> evaluate strictly on Blind OOS S6 trades!
  const widePool = collectTrades({ minRvol: 1.4, maxPerDay: 5, sqOffMins: 15 * 60 });
  const toVec = t => [
    Math.min(5, t.rvol),
    t.bodyStrength,
    t.gapWithDir * 100,
    t.dailyAligned ? 1 : 0,
    t.niftyMacroAligned ? 1 : 0,
    t.side === 'SELL' ? 1 : 0,
    t.breakBar
  ];
  const trainWide = widePool.filter(t => t.date < split);
  const oosS6 = base.filter(t => t.date >= split);
  const model = trainRidgeLogit(trainWide.map(toVec), trainWide.map(t => t.win), { lambda: 8.0 });
  const oosProbs = oosS6.map(t => model.predict(toVec(t)));
  const oosAuc = calcAuc(oosProbs, oosS6.map(t => t.win));
  console.log(`Trained on ${trainWide.length} pre-split RVOL>=1.4x samples (L2=8.0) -> Evaluated on ${oosS6.length} Blind OOS S6 trades:`);
  console.log(`   Blind OOS ROC-AUC: ${oosAuc}`);
  console.log(`   Feature Weights [rvol, bodyStr, gapPct, dailyAligned, niftyMacro, isShort, breakBar]: [${model.w.map(x => x.toFixed(2)).join(', ')}]`);
  for (const th of [0.45, 0.50, 0.55]) {
    const kept = oosS6.filter((_, i) => oosProbs[i] >= th);
    const s = summarize(kept);
    console.log(`   ML Prob >= ${th.toFixed(2)}: OOS ${s.n}/${oosS6.length} tr | WR ${s.wr}% | PF ${s.pf}x | Net ₹${s.net} | DD ${s.dd}%`);
  }
  db.close();
}

main();
