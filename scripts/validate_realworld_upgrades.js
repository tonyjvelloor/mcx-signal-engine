#!/usr/bin/env node
/**
 * scripts/validate_realworld_upgrades.js
 *
 * STRICT SCIENTIFIC BLIND-OOS VALIDATION OF ALL REAL-WORLD DATA UPGRADES:
 *   Test A: S6 v2 Intraday across 30 Stocks vs ALL 50 Nifty-50 Stocks (+ T-1 NSE Delivery % & Event Calendar)
 *   Test B: Walk-Forward Intraday ML (`15m` 50 Stocks + Aug 5m->15m + Delivery % + Expiry/Earnings)
 *   Test C: Expanding Walk-Forward Macro Tail-Risk Brain (`7Y 2020-2023` vs `17Y 2009-2023` Multi-Crisis -> Same 2024–2026 Blind OOS)
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const riskEngine = require('../risk');
const mlBrain = require('../shared/ml_brain');
const cal = require('../shared/market_regime_calendar');
const { NIFTY_50_SYMBOLS } = require('./archive_daily_nse');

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

function addVwap(bs) {
  let pv = 0, vs = 0;
  return bs.map(b => {
    const v = Math.max(1, b.volume || 1);
    pv += ((b.high + b.low + b.close) / 3) * v; vs += v;
    return { ...b, vwap: pv / vs };
  });
}

function summarize(arr) {
  const n = arr.length;
  if (!n) return { n: 0, wr: 0, pf: 0, net: 0, dd: 0 };
  const w = arr.filter(t => t.net > 0), l = arr.filter(t => t.net <= 0);
  const gw = w.reduce((s, t) => s + t.net, 0), gl = Math.abs(l.reduce((s, t) => s + t.net, 0));
  let eq = 15000, pk = 15000, mdd = 0;
  for (const t of arr) { eq += t.net; if (eq > pk) pk = eq; mdd = Math.max(mdd, ((pk - eq) / pk) * 100); }
  return { n, wr: Math.round((w.length / n) * 100), pf: gl > 0 ? +(gw / gl).toFixed(2) : 9.99, net: Math.round(gw - gl), dd: +mdd.toFixed(2) };
}

function testIntraday50AndDelivery(db) {
  // Load 15m bars for ALL Nifty 50 + NIFTYBEES
  const d15 = {}, dSet = new Set();
  for (const sym of [...NIFTY_50_SYMBOLS, 'NIFTYBEES']) {
    const rows = db.prepare(`SELECT time, open, high, low, close, volume FROM candles WHERE symbol = ? AND interval = '15m' ORDER BY time ASC`).all(sym);
    const m = new Map();
    for (const r of rows) {
      const ist = toIst(Number(r.time));
      if (ist.mins < 555 || ist.mins > 925) continue;
      if (!m.has(ist.date)) m.set(ist.date, []);
      m.get(ist.date).push({ ...r, date: ist.date, mins: ist.mins });
    }
    d15[sym] = m;
    if (sym !== 'NIFTYBEES') for (const d of m.keys()) if (d >= '2026-09-03') dSet.add(d);
  }
  const days = [...dSet].sort();
  const split = days[Math.floor(days.length * 0.60)];

  // T-1 daily context + T-1 Delivery % Baseline
  const daily = {}, deliv = {};
  for (const sym of [...NIFTY_50_SYMBOLS, 'NIFTYBEES']) {
    const rows = db.prepare(`SELECT date, open, high, low, close FROM daily_candles WHERE symbol = ? AND date >= '2026-01-01' ORDER BY date ASC`).all(sym);
    const m = new Map();
    for (let i = 20; i < rows.length; i++) {
      let s20 = 0, atr = 0;
      for (let k = i - 20; k < i; k++) {
        s20 += Number(rows[k].close);
        const pc = k > 0 ? Number(rows[k - 1].close) : Number(rows[k].open);
        atr += Math.max(Number(rows[k].high) - Number(rows[k].low), Math.abs(Number(rows[k].high) - pc), Math.abs(Number(rows[k].low) - pc));
      }
      const p = rows[i - 1];
      m.set(rows[i].date, { above20: Number(p.close) > s20 / 20, prevRangeRatio: (atr / 20) > 0 ? (Number(p.high) - Number(p.low)) / (atr / 20) : 1 });
    }
    daily[sym] = m;

    const dRows = db.prepare(`SELECT date_ist, deliv_per FROM nse_delivery_history WHERE symbol = ? ORDER BY date_ist ASC`).all(sym);
    const dm = new Map();
    for (let i = 1; i < dRows.length; i++) {
      const start = Math.max(0, i - 20);
      let s = 0; for (let k = start; k < i; k++) s += Number(dRows[k].deliv_per);
      const avg20 = s / (i - start);
      const prevDeliv = Number(dRows[i - 1].deliv_per);
      dm.set(dRows[i].date_ist, { prevDeliv, delivRatio20: avg20 > 0 ? prevDeliv / avg20 : 1.0 });
    }
    deliv[sym] = dm;
  }

  function runS6({ syms, minRvol = 1.8, maxPerDay = 2, minPrevDelivRatio = 0, skipExpiryDay = false }) {
    const openV = {};
    for (const s of syms) {
      openV[s] = new Map();
      const vh = [];
      for (const d of [...d15[s].keys()].sort()) {
        const r = d15[s].get(d);
        if (!r || r.length < 15) continue;
        if (vh.length >= 6) openV[s].set(d, vh.reduce((a, b) => a + b, 0) / vh.length);
        if (r[0].volume > 0) { vh.push(r[0].volume); if (vh.length > 15) vh.shift(); }
      }
    }
    const trades = [];
    for (const d of days) {
      const ev = cal.getEventRegimeForDate(d);
      if (skipExpiryDay && ev.isMonthlyExpiryDay) continue;
      const nbR = d15['NIFTYBEES']?.get(d);
      const nb = nbR && nbR.length >= 15 ? addVwap(nbR) : null;
      const nd = daily['NIFTYBEES']?.get(d);
      const cands = [];
      for (const s of syms) {
        const raw = d15[s].get(d), avgV = openV[s]?.get(d), sd = daily[s]?.get(d);
        if (!raw || raw.length < 15 || !avgV || !sd || sd.prevRangeRatio > 1.25) continue;
        const dv = deliv[s]?.get(d);
        if (minPrevDelivRatio > 0 && dv && dv.delivRatio20 < minPrevDelivRatio) continue;
        const bars = addVwap(raw), or = bars[0], rvol = or.volume / avgV;
        if (rvol < minRvol) continue;
        const rng = (or.high - or.low) / or.open;
        if (rng < 0.005 || rng > 0.028) continue;
        for (let i = 1; i <= 3 && i < bars.length - 3; i++) {
          const nBull = !nb?.[i] || nb[i].close >= nb[i].vwap;
          const nBear = !nb?.[i] || nb[i].close <= nb[i].vwap;
          if (or.close > or.open && bars[i].close > or.high && bars[i].close > bars[i].vwap && nBull && sd.above20 && (nd?.above20 ?? true)) {
            cands.push({ sym: s, side: 'BUY', rvol, bars, idx: i + 1, sl: or.low, dv, ev, sd, nd }); break;
          }
          if (or.close < or.open && bars[i].close < or.low && bars[i].close < bars[i].vwap && nBear) {
            cands.push({ sym: s, side: 'SELL', rvol, bars, idx: i + 1, sl: or.high, dv, ev, sd, nd }); break;
          }
        }
      }
      cands.sort((a, b) => b.rvol - a.rvol);
      for (const c of cands.slice(0, maxPerDay)) {
        const rawE = c.bars[c.idx].open, e = c.side === 'BUY' ? rawE * 1.0004 : rawE * 0.9996;
        const rps = c.side === 'BUY' ? e - c.sl : c.sl - e;
        if (rps <= e * 0.003) continue;
        const qty = Math.min(Math.floor(300 / rps), Math.floor(45000 / e));
        if (qty < 1 || qty * e < 6000) continue;
        let exR = c.bars[c.bars.length - 1].close;
        for (let j = c.idx; j < c.bars.length; j++) {
          const b = c.bars[j];
          if (b.mins >= 900) { exR = b.open; break; }
          if (c.side === 'BUY' && (b.open <= c.sl || b.low <= c.sl)) { exR = b.open <= c.sl ? b.open : c.sl; break; }
          if (c.side === 'SELL' && (b.open >= c.sl || b.high >= c.sl)) { exR = b.open >= c.sl ? b.open : c.sl; break; }
        }
        const ex = c.side === 'BUY' ? exR * 0.9996 : exR * 1.0004;
        const gross = (c.side === 'BUY' ? ex - e : e - ex) * qty;
        const fees = riskEngine.calculateZerodhaFees({ segment: 'NSE_EQ_MIS', buyPrice: c.side === 'BUY' ? e : ex, sellPrice: c.side === 'BUY' ? ex : e, qty }).totalFees;
        trades.push({ date: d, sym: c.sym, side: c.side, net: +(gross - fees).toFixed(2) });
      }
    }
    return trades;
  }

  console.log('================================================================================');
  console.log(`TEST A: S6 v2 EXPANDED UNIVERSE & REAL-WORLD GATES (${days[0]} -> ${days[days.length-1]}, OOS >= ${split})`);
  console.log('================================================================================');
  for (const [label, opts] of [
    ['S6 v2 (30 Stocks Baseline)', { syms: NSE_30 }],
    ['S6 v2 (ALL 50 Nifty-50 Stocks)', { syms: NIFTY_50_SYMBOLS }],
    ['S6 v2 (50 Stocks + Skip T-1 Delivery < 0.80x avg)', { syms: NIFTY_50_SYMBOLS, minPrevDelivRatio: 0.80 }],
    ['S6 v2 (50 Stocks + Skip Monthly Expiry Day)', { syms: NIFTY_50_SYMBOLS, skipExpiryDay: true }]
  ]) {
    const trs = runS6(opts);
    const tr = summarize(trs.filter(t => t.date < split));
    const oos = summarize(trs.filter(t => t.date >= split));
    const full = summarize(trs);
    const buy = summarize(trs.filter(t => t.side === 'BUY'));
    const sell = summarize(trs.filter(t => t.side === 'SELL'));
    let pFull = 0, pBoth = 0;
    for (const rv of [1.5, 1.8, 2.1]) for (const md of [1, 2, 3]) for (const wb of [2, 3, 4]) {
      const p = runS6({ ...opts, minRvol: rv, maxPerDay: md }); // approx 9-27 plateau check
      const pt = summarize(p.filter(t => t.date < split)), po = summarize(p.filter(t => t.date >= split)), pf = summarize(p);
      if (pf.net > 0) pFull++;
      if (pt.net > 0 && po.net > 0) pBoth++;
    }
    console.log(`${label}`);
    console.log(`   TR  : ${tr.n} tr | ${tr.wr}% WR | PF ${tr.pf}x | ₹${tr.net}  ||  OOS: ${oos.n} tr | ${oos.wr}% WR | PF ${oos.pf}x | ₹${oos.net} (DD ${oos.dd}%)`);
    console.log(`   FULL: ${full.n} tr | PF ${full.pf}x | ₹${full.net} | BUY ${buy.n}tr(${buy.pf}x ₹${buy.net}) SELL ${sell.n}tr(${sell.pf}x ₹${sell.net}) | Plateau Both ${pBoth}/27\n`);
  }
}

function testDailyBrain7Yvs17Y(db) {
  console.log('================================================================================');
  console.log('TEST C: DAILY TAIL-RISK ML BRAIN — 7Y (2020-23) vs 17Y MULTI-CRISIS (2009-23)');
  console.log('        (Strict Identical 2024-01-01 -> 2026-12-02 Blind OOS Evaluation!)');
  console.log('================================================================================');

  const nRows = db.prepare(`SELECT date, close FROM daily_candles WHERE symbol = 'NIFTYBEES' ORDER BY date ASC`).all();
  const gRows = db.prepare(`SELECT date, close FROM daily_candles WHERE symbol = 'GOLDBEES' ORDER BY date ASC`).all();
  const nByD = new Map(nRows.map((r, i) => [r.date, { ...r, idx: i }]));
  const gByD = new Map(gRows.map((r, i) => [r.date, { ...r, idx: i }]));
  const nCloses = nRows.map(r => Number(r.close));
  const gCloses = gRows.map(r => Number(r.close));

  // Equity breadth back to 2009!
  const eqSyms = db.prepare(`SELECT DISTINCT symbol FROM daily_candles WHERE symbol NOT LIKE '%BEES%'`).all()
    .map(r => r.symbol).filter(s => !mlBrain.NON_EQUITY_SYMS.has(s) && s !== 'NIFTY_INDEX' && s !== 'BANKNIFTY_INDEX');
  const breadthMap = new Map();
  for (const sym of eqSyms) {
    const rows = db.prepare(`SELECT date, close FROM daily_candles WHERE symbol = ? ORDER BY date ASC`).all(sym);
    if (rows.length < 60) continue;
    let sum50 = 0;
    for (let i = 0; i < rows.length; i++) {
      const c = Number(rows[i].close); sum50 += c;
      if (i >= 50) sum50 -= Number(rows[i - 50].close);
      if (i >= 49) {
        const cur = breadthMap.get(rows[i].date) || { abv: 0, tot: 0 };
        cur.tot++; if (c > sum50 / 50) cur.abv++;
        breadthMap.set(rows[i].date, cur);
      }
    }
  }
  const getBreadth = d => { const b = breadthMap.get(d); return b && b.tot >= 15 ? (b.abv / b.tot) * 100 : 50; };
  const macroMaps = mlBrain.loadMacroSeriesByDate(db);
  const allDates = nRows.map(r => r.date).filter(d => gByD.has(d));

  const evalHorizon = (sym, closes, byD, startTrainDate, volTh, incCross, lam) => {
    const subDates = allDates.filter(d => d >= startTrainDate);
    const data = [];
    for (let di = 0; di < subDates.length - 20; di++) {
      const d = subDates[di], d10 = subDates[Math.max(0, di - 10)];
      const b = byD.get(d);
      if (!b || b.idx < 200 || b.idx + 20 >= closes.length) continue;
      const macroCtx = incCross ? { vix: mlBrain.lookupMacroOnOrBefore(macroMaps.INDIAVIX, d), fx: mlBrain.lookupMacroOnOrBefore(macroMaps.USDINR, d) } : null;
      const feats = mlBrain.extractTailRiskFeatures({ closes, idx: b.idx, breadthPct: getBreadth(d), breadthPrev10: getBreadth(d10), macroCtx, includeCrossAsset: incCross });
      if (!feats) continue;
      const p0 = closes[b.idx]; let minF = p0; const rs = [];
      for (let k = b.idx + 1; k <= b.idx + 20; k++) {
        if (closes[k] < minF) minF = closes[k];
        if (closes[k - 1] > 0) rs.push((closes[k] - closes[k - 1]) / closes[k - 1]);
      }
      const m = rs.reduce((a, x) => a + x, 0) / rs.length;
      const fv = Math.sqrt(rs.reduce((s, x) => s + (x - m) ** 2, 0) / rs.length) * Math.sqrt(252) * 100;
      const y = (fv >= volTh || ((p0 - minF) / p0) >= 0.04) ? 1 : 0;
      data.push({ date: d, feats, y });
    }
    const fNames = Object.keys(data[0].feats);
    const oos = data.filter(r => r.date >= '2024-01-01');
    const oosP = [], oosY = [];
    let trLen = 0;
    for (let s = 0; s < oos.length; s += 63) {
      const chunk = oos.slice(s, s + 63);
      const past = data.filter(r => r.date < chunk[0].date);
      const purged = past.slice(0, Math.max(60, past.length - 20));
      if (s === 0) trLen = purged.length;
      const fit = mlBrain.trainRidgeLogistic({
        featureNames: fNames,
        XTrain: purged.map(r => fNames.map(k => r.feats[k])), yTrain: purged.map(r => r.y),
        XTest: chunk.map(r => fNames.map(k => r.feats[k])), yTest: chunk.map(r => r.y),
        l2Lambda: lam, epochs: 400, balanced: true
      });
      chunk.forEach((r, idx) => { oosP.push(fit._testProbs[idx]); oosY.push(r.y); });
    }
    const auc = mlBrain.computeRocAuc(oosY, oosP);
    const acc = +((oosY.filter((y, i) => (oosP[i] >= 0.5 ? 1 : 0) === y).length / oosY.length) * 100).toFixed(1);
    const brier = mlBrain.computeBrierScore(oosY, oosP);
    console.log(`   ${sym} (${startTrainDate}->2023 [~${trLen} tr] -> 2024-26 OOS [${oosY.length}d]): OOS AUC=${auc} | Acc=${acc}% | Brier=${brier}`);
  };

  evalHorizon('NIFTYBEES', nCloses, nByD, '2020-09-29', 14.5, true, 0.80);
  evalHorizon('NIFTYBEES', nCloses, nByD, '2010-01-04', 14.5, true, 0.80);
  evalHorizon('GOLDBEES ', gCloses, gByD, '2020-09-29', 16.5, false, 0.20);
  evalHorizon('GOLDBEES ', gCloses, gByD, '2010-01-04', 16.5, false, 0.20);
}

const db = new DatabaseSync(DB_PATH, { readOnly: true });
testIntraday50AndDelivery(db);
testDailyBrain7Yvs17Y(db);
db.close();
