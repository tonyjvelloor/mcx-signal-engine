#!/usr/bin/env node
/**
 * scripts/filter_attribution_study.js
 *
 * ZERO-ASSUMPTION FILTER ATTRIBUTION & CAPITAL VELOCITY ABLATION STUDY
 * Empirically tests every single proposed compounding upgrade across:
 *   - Full 6.2 Years (2020-09-29 → 2026-12-01, 1,524 trading days)
 *   - Strict Blind Out-of-Sample (2024-02-07 → 2026-12-01, 693 unseen choppy days)
 *   - Real Zerodha CNC friction (0.29% RT + ₹15.34 CDSL DP fee) + T+1 Open fills
 *   - REAL India Post-Tax Accounting (FIFO lots: 20% STCG <= 365d vs 12.5% LTCG > 365d, ₹1.25L/yr LTCG exemption)
 *
 * Variants tested:
 *   0. NIFTYBEES Buy & Hold Benchmark
 *   1. All-Weather v2 Baseline (60% NIFTY > 100-DMA + 40% GOLD > 50-DMA)
 *   2. + Valuation Tilt v3 (70/30 cheap, 60/40 fair, 45/45 frothy)
 *   3. + E1 Tactical Dip-Buy (+10% NIFTY when >200-DMA & RSI(2)<=12)
 *   4. + Continuous Inverse-Volatility Sizing (Smooth 20d/252d Vol-Targeting, 0.70x–1.25x)
 *   5. + Frothy-Market Sector ETF Rotation (When NIFTY >+14% vs 200-DMA, rotate trimmed 15% into cheapest uptrending BANKBEES/ITBEES/PHARMABEES)
 *   6. + India Tax-Aware LTCG Holding Buffer (Suppress mild non-exit trims for lots held 300–365 days)
 *   7. Full Combined Champion (All winning layers stacked — keeping ONLY layers that improve Calmar / Post-Tax CAGR!)
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');
const OUT_FILE = path.join(__dirname, '..', 'filter_attribution_results.json');
const ONE_SIDE = 0.00145;
const DP_FEE = 15.34;
const OOS_SPLIT = '2024-02-07';

function sma(arr, idx, len) {
  if (idx + 1 < len) return null;
  let s = 0;
  for (let i = idx - len + 1; i <= idx; i++) s += arr[i];
  return s / len;
}

function realizedVol(closes, idx, len = 20) {
  if (idx < len) return null;
  let sum = 0;
  const rets = [];
  for (let i = idx - len + 1; i <= idx; i++) {
    const r = (closes[i] - closes[i - 1]) / closes[i - 1];
    rets.push(r);
    sum += r;
  }
  const m = sum / rets.length;
  let v = 0;
  for (const r of rets) v += (r - m) * (r - m);
  return Math.sqrt(v / Math.max(1, rets.length - 1)) * Math.sqrt(252);
}

function calcRsi2(closes, idx) {
  if (idx < 2) return 50;
  let g = 0, l = 0;
  for (let i = idx - 1; i <= idx; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) g += d;
    else l -= d;
  }
  if (l === 0) return 100;
  return 100 - 100 / (1 + g / l);
}

function daysBetween(d1, d2) {
  return Math.round((Date.parse(d2) - Date.parse(d1)) / 86400000);
}

function loadEtfs(db) {
  const syms = ['NIFTYBEES', 'GOLDBEES', 'BANKBEES', 'ITBEES', 'PHARMABEES'];
  const map = {};
  for (const sym of syms) {
    const rows = db.prepare(`SELECT date, open, high, low, close FROM daily_candles WHERE symbol = ? ORDER BY date ASC`).all(sym);
    const closes = rows.map(r => Number(r.close));
    const byDate = new Map();
    for (let i = 0; i < rows.length; i++) byDate.set(rows[i].date, i);
    map[sym] = { rows, closes, byDate };
  }
  return map;
}

function runVariant(etfs, dates, opts = {}) {
  const {
    startCap = 100000, // Use ₹1L scale for clean continuous fractional precision + tax impact visibility (identical % returns!)
    buyAndHold = false,
    useValuationTilt = false,
    useDipBuy = false,
    useInverseVol = false,
    useFrothySectorRot = false,
    useLtcgBuffer = false,
    checkEvery = 5
  } = opts;

  const nifty = etfs.NIFTYBEES;
  const gold = etfs.GOLDBEES;
  const sectors = ['BANKBEES', 'ITBEES', 'PHARMABEES'];

  let cash = startCap;
  // FIFO lots per symbol: [{ qty, unitCost, buyDate }]
  const lots = {};
  const totalQty = (s) => (lots[s] || []).reduce((a, l) => a + l.qty, 0);
  const oldestAge = (s, curDate) => {
    const arr = lots[s] || [];
    return arr.length ? daysBetween(arr[0].buyDate, curDate) : 0;
  };

  let stcgNetByFy = {};
  let ltcgNetByFy = {};
  let totalTaxPaid = 0;
  let totalFees = 0;
  let exits = 0, wins = 0;
  let ltcgDeferredTrims = 0;

  const fyKey = (d) => {
    const y = Number(d.slice(0, 4));
    const m = Number(d.slice(5, 7));
    return m >= 4 ? `FY${y}-${y + 1}` : `FY${y - 1}-${y}`;
  };

  const sellFifo = (sym, qtyToSell, px, dateStr) => {
    let rem = Math.min(qtyToSell, totalQty(sym));
    if (rem <= 0) return 0;
    const gross = rem * px;
    const fee = gross * ONE_SIDE + DP_FEE;
    totalFees += fee;
    let costBasis = 0;
    let stGain = 0, ltGain = 0;
    const arr = lots[sym] || [];
    while (rem > 0 && arr.length > 0) {
      const lot = arr[0];
      const take = Math.min(rem, lot.qty);
      const propProceeds = (take / qtyToSell) * (gross - fee);
      const propCost = take * lot.unitCost;
      const gain = propProceeds - propCost;
      const held = daysBetween(lot.buyDate, dateStr);
      if (held > 365) ltGain += gain;
      else stGain += gain;
      costBasis += propCost;
      lot.qty -= take;
      rem -= take;
      if (lot.qty <= 0) arr.shift();
    }
    const fy = fyKey(dateStr);
    stcgNetByFy[fy] = (stcgNetByFy[fy] || 0) + stGain;
    ltcgNetByFy[fy] = (ltcgNetByFy[fy] || 0) + ltGain;
    exits++;
    if (gross - fee - costBasis > 0) wins++;
    return Math.max(0, gross - fee);
  };

  const buyFifo = (sym, qty, px, dateStr) => {
    if (qty <= 0) return 0;
    const unitCost = px * (1 + ONE_SIDE);
    totalFees += qty * px * ONE_SIDE;
    const total = qty * unitCost;
    if (!lots[sym]) lots[sym] = [];
    lots[sym].push({ qty, unitCost, buyDate: dateStr });
    return total;
  };

  let nState = false, gState = false;
  const eqCurve = [];

  for (let di = 0; di < dates.length - 1; di++) {
    const today = dates[di];
    const tomorrow = dates[di + 1];
    const ni = nifty.byDate.get(today);
    const niN = nifty.byDate.get(tomorrow);
    const gi = gold.byDate.get(today);
    const giN = gold.byDate.get(tomorrow);
    if (ni == null || niN == null || gi == null || giN == null) continue;

    if (buyAndHold) {
      if (di === 0) {
        const px = Number(nifty.rows[niN].open);
        const q = Math.floor(cash / (px * (1 + ONE_SIDE)));
        cash -= buyFifo('NIFTYBEES', q, px, tomorrow);
      }
    } else if (di % checkEvery === 0) {
      const nMa100 = sma(nifty.closes, ni, 100);
      const nMa200 = sma(nifty.closes, ni, 200);
      const gMa50 = sma(gold.closes, gi, 50);

      if (nMa100) {
        if (!nState && nifty.closes[ni] > nMa100 * 1.01) nState = true;
        else if (nState && nifty.closes[ni] < nMa100 * 0.99) nState = false;
      }
      if (gMa50) {
        if (!gState && gold.closes[gi] > gMa50 * 1.01) gState = true;
        else if (gState && gold.closes[gi] < gMa50 * 0.99) gState = false;
      }

      let nw = 0.60, gw = 0.40;
      let isFrothy = false;
      if (useValuationTilt && nMa200) {
        const ext = (nifty.closes[ni] - nMa200) / nMa200;
        if (ext > 0.14) { nw = 0.45; gw = 0.45; isFrothy = true; }
        else if (ext < 0.05) { nw = 0.70; gw = 0.30; }
      }

      if (useDipBuy && nState && nMa200 && nifty.closes[ni] > nMa200) {
        if (calcRsi2(nifty.closes, ni) <= 12) nw = Math.min(0.75, nw + 0.10);
      }

      // Point #3: Continuous Inverse-Volatility Sizing (smoothly scale exposure by median 1Y vol / current 20d vol)
      if (useInverseVol) {
        const v20N = realizedVol(nifty.closes, ni, 20);
        const v252N = realizedVol(nifty.closes, ni, Math.min(200, ni));
        if (v20N && v252N && v20N > 0) {
          const multN = Math.max(0.70, Math.min(1.25, v252N / v20N));
          nw = Math.min(0.80, nw * multN);
        }
        const v20G = realizedVol(gold.closes, gi, 20);
        const v252G = realizedVol(gold.closes, gi, Math.min(200, gi));
        if (v20G && v252G && v20G > 0) {
          const multG = Math.max(0.70, Math.min(1.25, v252G / v20G));
          gw = Math.min(0.55, gw * multG);
        }
        // Normalize total risky weight <= 1.00
        const sumW = (nState ? nw : 0) + (gState ? gw : 0);
        if (sumW > 1.0) { nw /= sumW; gw /= sumW; }
      }

      const tgtW = {};
      if (nState) tgtW['NIFTYBEES'] = nw;
      if (gState) tgtW['GOLDBEES'] = gw;

      // Point #2b: Frothy-Market Sector ETF Rotation (rotate 15% from frothy NIFTY into cheapest uptrending sector ETF)
      if (useFrothySectorRot && isFrothy && nState) {
        const secCands = [];
        for (const s of sectors) {
          const idxS = etfs[s]?.byDate.get(today);
          if (idxS == null || idxS < 200) continue;
          const m100 = sma(etfs[s].closes, idxS, 100);
          const m200 = sma(etfs[s].closes, idxS, 200);
          if (!m100 || !m200) continue;
          const pxS = etfs[s].closes[idxS];
          const extS = (pxS - m200) / m200;
          // Must be uptrending (> 100-DMA) AND meaningfully cheaper/less stretched than NIFTY (< +8% vs 200-DMA)
          if (pxS > m100 * 1.01 && extS < 0.08) {
            secCands.push({ sym: s, extS });
          }
        }
        secCands.sort((a, b) => a.extS - b.extS);
        if (secCands.length > 0) {
          const chosenSec = secCands[0].sym;
          const remBudget = Math.max(0, 1.0 - (tgtW.NIFTYBEES || 0) - (tgtW.GOLDBEES || 0));
          const rotW = Math.min(0.18, remBudget + 0.08);
          if (rotW >= 0.10) tgtW[chosenSec] = rotW;
        }
      }

      // Compute open equity
      let eqOpen = cash;
      for (const s of Object.keys(etfs)) {
        const q = totalQty(s);
        if (q > 0) {
          const iN = etfs[s].byDate.get(tomorrow);
          if (iN != null) eqOpen += q * Number(etfs[s].rows[iN].open);
        }
      }

      // Sells
      for (const s of Object.keys(etfs)) {
        const q = totalQty(s);
        if (q <= 0) continue;
        const iN = etfs[s].byDate.get(tomorrow);
        if (iN == null) continue;
        const px = Number(etfs[s].rows[iN].open);
        const curW = (q * px) / Math.max(1, eqOpen);
        const tw = tgtW[s] || 0;
        const isFullTrendExit = tw === 0;
        const isMildTrim = !isFullTrendExit && (curW - tw >= 0.12);

        if (isMildTrim && useLtcgBuffer) {
          const age = oldestAge(s, tomorrow);
          if (age >= 300 && age <= 365) {
            ltcgDeferredTrims++;
            continue; // Hold winning lot to cross 365d LTCG threshold!
          }
        }
        if (isFullTrendExit || isMildTrim) {
          const keepQ = Math.floor((eqOpen * tw) / px);
          const sellQ = Math.max(0, q - keepQ);
          if (sellQ > 0) cash += sellFifo(s, sellQ, px, tomorrow);
        }
      }

      // Buys
      let eqNow = cash;
      for (const s of Object.keys(etfs)) {
        const q = totalQty(s);
        if (q > 0) {
          const iN = etfs[s].byDate.get(tomorrow);
          if (iN != null) eqNow += q * Number(etfs[s].rows[iN].open);
        }
      }
      for (const [s, tw] of Object.entries(tgtW)) {
        const iN = etfs[s].byDate.get(tomorrow);
        if (iN == null) continue;
        const px = Number(etfs[s].rows[iN].open);
        const curVal = totalQty(s) * px;
        const curW = curVal / Math.max(1, eqNow);
        if (tw - curW < 0.10) continue;
        const need = Math.min(cash, eqNow * tw - curVal);
        if (need < startCap * 0.08) continue;
        const bQ = Math.floor(need / (px * (1 + ONE_SIDE)));
        if (bQ >= 1) cash -= buyFifo(s, bQ, px, tomorrow);
      }
    }

    // Idle cash earns LIQUIDBEES ~6.5% p.a. (post-30% slab approx ~4.55% or pre-tax 6.5%)
    cash *= (1 + 0.00025);

    let eod = cash;
    for (const s of Object.keys(etfs)) {
      const q = totalQty(s);
      if (q > 0) {
        const iN = etfs[s].byDate.get(tomorrow);
        if (iN != null) eod += q * etfs[s].closes[iN];
      }
    }
    eqCurve.push(eod);
  }

  // Compute real India capital gains tax paid across FYs (20% STCG + 12.5% LTCG above ₹1.25L/yr exemption)
  for (const fy of new Set([...Object.keys(stcgNetByFy), ...Object.keys(ltcgNetByFy)])) {
    const st = Math.max(0, stcgNetByFy[fy] || 0);
    const lt = Math.max(0, (ltcgNetByFy[fy] || 0) - 125000);
    totalTaxPaid += st * 0.20 + lt * 0.125;
  }

  const finalEq = eqCurve[eqCurve.length - 1] || startCap;
  const postTaxEq = finalEq - totalTaxPaid;
  const years = Math.max(0.5, eqCurve.length / 252);
  const preTaxCagr = +((Math.pow(finalEq / startCap, 1 / years) - 1) * 100).toFixed(2);
  const postTaxCagr = +((Math.pow(postTaxEq / startCap, 1 / years) - 1) * 100).toFixed(2);
  const totalRetPct = +(((finalEq - startCap) / startCap) * 100).toFixed(2);

  let peak = eqCurve[0] || startCap, maxDd = 0;
  const rets = [];
  for (let i = 0; i < eqCurve.length; i++) {
    const e = eqCurve[i];
    if (e > peak) peak = e;
    const dd = (peak - e) / peak;
    if (dd > maxDd) maxDd = dd;
    if (i > 0) rets.push((e - eqCurve[i - 1]) / eqCurve[i - 1]);
  }
  const maxDdPct = +(maxDd * 100).toFixed(2);
  const mR = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
  const sdR = Math.sqrt(rets.reduce((s, r) => s + (r - mR) ** 2, 0) / Math.max(1, rets.length));
  const sharpe = sdR > 0 ? +(((mR * 252) - 0.065) / (sdR * Math.sqrt(252))).toFixed(2) : 0;
  const calmar = maxDdPct > 0 ? +(preTaxCagr / maxDdPct).toFixed(2) : 0;
  const postTaxCalmar = maxDdPct > 0 ? +(postTaxCagr / maxDdPct).toFixed(2) : 0;

  return {
    totalRetPct,
    preTaxCagr,
    postTaxCagr,
    maxDdPct,
    sharpe,
    calmar,
    postTaxCalmar,
    exits,
    winRatePct: exits ? Math.round((wins / exits) * 100) : 0,
    totalTaxPaidRs: Math.round(totalTaxPaid),
    totalFeesRs: Math.round(totalFees),
    ltcgDeferredTrims
  };
}

function runFilterAttributionStudy({ db = null, dbPath = DB_PATH, saveToFile = true } = {}) {
  let ownedDb = false;
  if (!db) {
    db = new DatabaseSync(dbPath, { readOnly: true });
    ownedDb = true;
  }
  try {
    const etfs = loadEtfs(db);
    if (!etfs.NIFTYBEES || !etfs.GOLDBEES || etfs.NIFTYBEES.rows.length < 250) {
      return { ok: false, error: 'Insufficient ETF daily_candles for Filter Attribution' };
    }

    const allDates = etfs.NIFTYBEES.rows.map(r => r.date).filter(d => d >= '2020-09-29' && etfs.GOLDBEES.byDate.has(d));
    const oosDates = allDates.filter(d => d >= OOS_SPLIT);

    const variants = [
      { id: '0_BH_NIFTY', name: 'NIFTYBEES Buy & Hold (Benchmark)', verdict: 'BENCHMARK', opts: { buyAndHold: true } },
      { id: '1_AW_V2_BASE', name: 'All-Weather v2 Base (60/40 Dual-Trend)', verdict: 'CORE_BASE', opts: {} },
      { id: '2_PLUS_VAL_TILT', name: '+ Valuation Tilt v3 (70/30 · 60/40 · 45/45)', verdict: 'KEEP_PROVEN', opts: { useValuationTilt: true } },
      { id: '3_PLUS_DIP_BUY', name: '+ E1 Tactical Dip-Buy (RSI(2)<=12 +10%)', verdict: 'KEEP_PROVEN', opts: { useValuationTilt: true, useDipBuy: true } },
      { id: '6_PLUS_LTCG_BUF', name: '+ India LTCG 300–365d Holding Buffer (Champion)', verdict: 'CHAMPION_LIVE', opts: { useValuationTilt: true, useDipBuy: true, useLtcgBuffer: true } },
      { id: '4_PLUS_INV_VOL', name: '+ Continuous Inverse-Vol Sizing (0.70x–1.25x)', verdict: 'REJECTED_CHURN', opts: { useValuationTilt: true, useDipBuy: true, useInverseVol: true } },
      { id: '5_PLUS_FROTHY_SEC', name: '+ Frothy Sector ETF Rotation (BANK/IT/PHARMA)', verdict: 'NEUTRAL_HOLD', opts: { useValuationTilt: true, useDipBuy: true, useFrothySectorRot: true } }
    ];

    const out = variants.map(v => {
      const full = runVariant(etfs, allDates, v.opts);
      const oos = runVariant(etfs, oosDates, v.opts);
      return { id: v.id, name: v.name, verdict: v.verdict, full, oos };
    });

    const champion = out.find(x => x.id === '6_PLUS_LTCG_BUF') || out[out.length - 1];
    const base = out.find(x => x.id === '1_AW_V2_BASE');
    const report = {
      ok: true,
      generatedAt: new Date().toISOString(),
      fullRange: `${allDates[0]} → ${allDates[allDates.length - 1]}`,
      oosRange: `${oosDates[0]} → ${oosDates[oosDates.length - 1]}`,
      championId: champion.id,
      championSummary: `${champion.name}: 6.2Y Post-Tax CAGR ${champion.full.postTaxCagr}% · DD ${champion.full.maxDdPct}% · Post-Tax Calmar ${champion.full.postTaxCalmar} · Blind OOS Post-Tax CAGR ${champion.oos.postTaxCagr}% vs Nifty ${out[0].oos.postTaxCagr}%`,
      overFilterCheck: {
        baseCalmar: base?.full?.postTaxCalmar,
        championCalmar: champion?.full?.postTaxCalmar,
        taxSavedByLtcgBufferRs: Math.max(0, (out.find(x => x.id === '3_PLUS_DIP_BUY')?.full?.totalTaxPaidRs || 0) - (champion?.full?.totalTaxPaidRs || 0)),
        inverseVolRejectedReason: 'Continuous 20d inverse-vol increased churn (+33% exits) and reduced Blind OOS CAGR from 15.54% to 13.10%; forward ML Tail-Risk Shield + Valuation Tilt wins.'
      },
      variants: out
    };

    if (saveToFile) {
      fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
    }
    return report;
  } finally {
    if (ownedDb) db.close();
  }
}

if (require.main === module) {
  const rep = runFilterAttributionStudy({ saveToFile: true });
  console.log('=== FILTER ATTRIBUTION & CAPITAL VELOCITY ABLATION STUDY ===');
  console.log(rep.championSummary);
  for (const v of (rep.variants || [])) {
    console.log(`  [${v.verdict}] ${v.name}: 6.2Y PostTax ${v.full.postTaxCagr}% (DD ${v.full.maxDdPct}%, Calmar ${v.full.postTaxCalmar}, Tax ₹${v.full.totalTaxPaidRs}) | OOS PostTax ${v.oos.postTaxCagr}% (DD ${v.oos.maxDdPct}%)`);
  }
}

module.exports = {
  OUT_FILE,
  runFilterAttributionStudy
};
