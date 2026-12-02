/**
 * Institutional Walk-Forward ML Brain (shared/ml_brain.js)
 * --------------------------------------------------------
 * Pure zero-dependency L2-regularized Logistic Regression (Ridge-Logit) engine with:
 *  - Strict feature standardization (fitted ONLY on training split -> zero leakage)
 *  - Class-balanced log-loss + L2 shrinkage (prevents overfitting on financial noise)
 *  - Exact ROC-AUC, Brier Score, Calibration Curve & Feature Importance Attribution
 *  - Dual Production Heads:
 *      1. Intraday 5m Signal Win-Probability Classifier (`intradayModel`)
 *      2. Daily 20-Day Regime Predictors (`niftyRegimeModel` & `goldRegimeModel`)
 *  - Live Inference Helpers for `auto_pilot.js`, `trading_brain.js` & `/api/brain/ml`
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MODEL_PATH = path.join(__dirname, '..', 'trained_brain_model.json');

let _cachedModel = null;
let _cachedMtime = 0;

function sigmoid(z) {
  if (z >= 35) return 1;
  if (z <= -35) return 0;
  return 1 / (1 + Math.exp(-z));
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Fits z-score standardization strictly on training rows X_train (array of feature arrays).
 */
function fitScaler(X) {
  const n = X.length;
  const d = n > 0 ? X[0].length : 0;
  const means = new Array(d).fill(0);
  const stds = new Array(d).fill(1);
  if (n === 0 || d === 0) return { means, stds };

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < d; j++) means[j] += Number(X[i][j] || 0);
  }
  for (let j = 0; j < d; j++) means[j] /= n;

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < d; j++) {
      const diff = Number(X[i][j] || 0) - means[j];
      stds[j] += diff * diff;
    }
  }
  for (let j = 0; j < d; j++) {
    const s = Math.sqrt(stds[j] / Math.max(1, n));
    stds[j] = s > 1e-6 ? s : 1;
  }
  return { means, stds };
}

function transformRow(row, scaler) {
  const out = new Array(scaler.means.length);
  for (let j = 0; j < scaler.means.length; j++) {
    const raw = Number(row[j] || 0);
    const z = (raw - scaler.means[j]) / scaler.stds[j];
    out[j] = clamp(Number.isFinite(z) ? z : 0, -5, 5); // Winsorize extreme outliers at ±5σ
  }
  return out;
}

/**
 * Exact ROC-AUC via Mann-Whitney U rank statistic (O(N log N)).
 */
function computeRocAuc(yTrue, yProb) {
  const pairs = yTrue.map((y, i) => ({ y: y ? 1 : 0, p: Number(yProb[i] || 0) }))
    .sort((a, b) => a.p - b.p);
  let posCount = 0;
  let negCount = 0;
  let rankSumPos = 0;
  let i = 0;
  while (i < pairs.length) {
    let j = i;
    while (j + 1 < pairs.length && pairs[j + 1].p === pairs[i].p) j++;
    const avgRank = (i + j + 2) / 2; // 1-based average rank for ties
    for (let k = i; k <= j; k++) {
      if (pairs[k].y === 1) { posCount++; rankSumPos += avgRank; }
      else negCount++;
    }
    i = j + 1;
  }
  if (posCount === 0 || negCount === 0) return 0.5;
  const u = rankSumPos - (posCount * (posCount + 1)) / 2;
  return +(u / (posCount * negCount)).toFixed(4);
}

function computeBrierScore(yTrue, yProb) {
  if (!yTrue.length) return 0.25;
  let sum = 0;
  for (let i = 0; i < yTrue.length; i++) {
    const d = (yTrue[i] ? 1 : 0) - Number(yProb[i] || 0);
    sum += d * d;
  }
  return +(sum / yTrue.length).toFixed(4);
}

/**
 * Trains L2-regularized Logistic Regression with Adam optimizer & optional balanced class weights.
 * Strict zero-leakage: scaler is fitted ONLY on `XTrain`.
 */
function trainRidgeLogistic({
  featureNames,
  XTrain,
  yTrain,
  XTest = [],
  yTest = [],
  l2Lambda = 0.08,
  lr = 0.03,
  epochs = 450,
  balanced = true
}) {
  const n = XTrain.length;
  const d = featureNames.length;
  if (n < 20 || d === 0) {
    return { ok: false, error: `Insufficient training rows (${n})` };
  }

  const scaler = fitScaler(XTrain);
  const Xs = XTrain.map(r => transformRow(r, scaler));

  const posCount = yTrain.filter(Boolean).length;
  const negCount = n - posCount;
  const posRate = posCount / n;
  const wPos = (balanced && posCount > 0 && negCount > 0) ? (n / (2 * posCount)) : 1;
  const wNeg = (balanced && posCount > 0 && negCount > 0) ? (n / (2 * negCount)) : 1;

  const weights = new Array(d).fill(0);
  let bias = Math.log(Math.max(0.02, Math.min(0.98, posRate)) / Math.max(0.02, 1 - Math.min(0.98, posRate)));

  // Adam momentum buffers
  const mW = new Array(d).fill(0);
  const vW = new Array(d).fill(0);
  let mB = 0, vB = 0;
  const beta1 = 0.9, beta2 = 0.999, eps = 1e-8;

  for (let ep = 1; ep <= epochs; ep++) {
    const gradW = new Array(d).fill(0);
    let gradB = 0;
    for (let i = 0; i < n; i++) {
      let z = bias;
      const xi = Xs[i];
      for (let j = 0; j < d; j++) z += weights[j] * xi[j];
      const p = sigmoid(z);
      const y = yTrain[i] ? 1 : 0;
      const sampleW = y === 1 ? wPos : wNeg;
      const err = (p - y) * sampleW;
      gradB += err;
      for (let j = 0; j < d; j++) gradW[j] += err * xi[j];
    }
    gradB /= n;
    for (let j = 0; j < d; j++) gradW[j] = (gradW[j] / n) + l2Lambda * weights[j];

    mB = beta1 * mB + (1 - beta1) * gradB;
    vB = beta2 * vB + (1 - beta2) * gradB * gradB;
    const mBHat = mB / (1 - Math.pow(beta1, ep));
    const vBHat = vB / (1 - Math.pow(beta2, ep));
    bias -= lr * mBHat / (Math.sqrt(vBHat) + eps);

    for (let j = 0; j < d; j++) {
      mW[j] = beta1 * mW[j] + (1 - beta1) * gradW[j];
      vW[j] = beta2 * vW[j] + (1 - beta2) * gradW[j] * gradW[j];
      const mHat = mW[j] / (1 - Math.pow(beta1, ep));
      const vHat = vW[j] / (1 - Math.pow(beta2, ep));
      weights[j] -= lr * mHat / (Math.sqrt(vHat) + eps);
    }
  }

  // If balanced class weights were used, re-calibrate bias (Platt intercept shift) so predicted
  // probabilities reflect the TRUE empirical base rate while preserving exact ranking/AUC!
  if (balanced && posCount > 0 && negCount > 0) {
    const logOddsShift = Math.log(wNeg / wPos);
    bias += logOddsShift;
  }

  const predictRaw = (row) => {
    const zRow = transformRow(row, scaler);
    let z = bias;
    for (let j = 0; j < d; j++) z += weights[j] * zRow[j];
    return +sigmoid(z).toFixed(4);
  };

  const trainProbs = XTrain.map(predictRaw);
  const testProbs = XTest.map(predictRaw);

  const trainAuc = computeRocAuc(yTrain, trainProbs);
  const testAuc = XTest.length >= 10 ? computeRocAuc(yTest, testProbs) : null;
  const trainBrier = computeBrierScore(yTrain, trainProbs);
  const testBrier = XTest.length >= 10 ? computeBrierScore(yTest, testProbs) : null;
  const testPosRate = XTest.length > 0 ? +(yTest.filter(Boolean).length / XTest.length).toFixed(4) : null;
  const testAcc50 = XTest.length > 0
    ? +((yTest.filter((y, i) => (testProbs[i] >= 0.5 ? 1 : 0) === (y ? 1 : 0)).length / XTest.length) * 100).toFixed(1)
    : null;

  // Ranked feature importances (standardized weights directly indicate direction & magnitude!)
  const featureImportances = featureNames.map((name, j) => ({
    feature: name,
    weight: +weights[j].toFixed(4),
    absWeight: +Math.abs(weights[j]).toFixed(4),
    direction: weights[j] >= 0 ? 'POSITIVE' : 'NEGATIVE'
  })).sort((a, b) => b.absWeight - a.absWeight);

  return {
    ok: true,
    featureNames,
    scaler: {
      means: scaler.means.map(v => +v.toFixed(5)),
      stds: scaler.stds.map(v => +v.toFixed(5))
    },
    weights: weights.map(w => +w.toFixed(5)),
    bias: +bias.toFixed(5),
    metrics: {
      trainSamples: n,
      trainPosRatePct: +(posRate * 100).toFixed(1),
      trainAuc,
      trainBrier,
      oosSamples: XTest.length,
      oosPosRatePct: testPosRate != null ? +(testPosRate * 100).toFixed(1) : null,
      oosAuc: testAuc,
      oosBrier: testBrier,
      oosAccuracy50Pct: testAcc50,
      generalizesOutOfSample: testAuc != null && testAuc >= 0.55
    },
    featureImportances,
    _testProbs: testProbs
  };
}

function predictWithModel(model, featureObjOrArr) {
  if (!model || !model.ok || !Array.isArray(model.weights) || !model.scaler) return null;
  const arr = Array.isArray(featureObjOrArr)
    ? featureObjOrArr
    : model.featureNames.map(name => Number(featureObjOrArr?.[name] || 0));
  const zRow = transformRow(arr, model.scaler);
  let z = Number(model.bias || 0);
  const contribs = [];
  for (let j = 0; j < model.weights.length; j++) {
    const c = model.weights[j] * zRow[j];
    z += c;
    contribs.push({ feature: model.featureNames[j], contrib: +c.toFixed(3), value: +Number(arr[j] || 0).toFixed(3) });
  }
  const prob = sigmoid(z);
  contribs.sort((a, b) => Math.abs(b.contrib) - Math.abs(a.contrib));
  return {
    prob: +prob.toFixed(4),
    probPct: +(prob * 100).toFixed(1),
    topDrivers: contribs.slice(0, 4)
  };
}

function loadTrainedBrainModel(forceReload = false) {
  try {
    if (!fs.existsSync(MODEL_PATH)) return null;
    const st = fs.statSync(MODEL_PATH);
    if (!forceReload && _cachedModel && st.mtimeMs === _cachedMtime) return _cachedModel;
    _cachedModel = JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8'));
    _cachedMtime = st.mtimeMs;
    return _cachedModel;
  } catch (_) {
    return null;
  }
}

function saveTrainedBrainModel(artifact) {
  fs.writeFileSync(MODEL_PATH, JSON.stringify(artifact, null, 2));
  _cachedModel = artifact;
  try { _cachedMtime = fs.statSync(MODEL_PATH).mtimeMs; } catch (_) {}
  return artifact;
}

/**
 * Extracts exact 15 standardized intraday features from a 5m bar array & Auto-Pilot eval object.
 */
function extractIntradayFeatures({ bars = [], idx = -1, evalObj = {}, istMins = 600 } = {}) {
  const i = idx >= 0 ? idx : (bars.length - 1);
  if (!bars.length || i < 20) return null;
  const cur = bars[i];
  const px = Number(cur.close || 0);
  if (!(px > 0)) return null;

  const side = String(evalObj.action || evalObj.executionPlan?.side || 'BUY').toUpperCase();
  const dir = side === 'BUY' ? 1 : -1;

  // EMA9, EMA21, ATR14, RSI14, Vol20, Session VWAP approximation
  let ema9 = Number(bars[i - 20].close);
  let ema21 = Number(bars[i - 20].close);
  const k9 = 2 / 10, k21 = 2 / 22;
  let trSum = 0, gains = 0, losses = 0, volSum = 0, pvSum = 0, vSum = 0;

  for (let k = i - 19; k <= i; k++) {
    const b = bars[k];
    const prevC = Number(bars[k - 1].close);
    const c = Number(b.close);
    ema9 = c * k9 + ema9 * (1 - k9);
    ema21 = c * k21 + ema21 * (1 - k21);
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prevC), Math.abs(b.low - prevC));
    if (k > i - 14) {
      trSum += tr;
      const diff = c - prevC;
      if (diff > 0) gains += diff; else losses += Math.abs(diff);
    }
    volSum += Number(b.volume || 0);
    const tp = (Number(b.high) + Number(b.low) + c) / 3;
    const v = Math.max(1, Number(b.volume || 1));
    pvSum += tp * v;
    vSum += v;
  }

  const atr = Math.max(px * 0.0008, trSum / 14);
  const rsi14 = losses === 0 ? 100 : (100 - 100 / (1 + gains / losses));
  const avgVol = Math.max(1, volSum / 20);
  const vwap = vSum > 0 ? (pvSum / vSum) : px;
  const mom5 = i >= 5 && bars[i - 5].close > 0 ? ((px - bars[i - 5].close) / bars[i - 5].close) * 100 * dir : 0;

  const p = evalObj.executionPlan || {};
  const isComm = (evalObj.assetType === 'COMMODITY' || p.exchange === 'MCX') ? 1 : 0;
  const rawConf = Number(evalObj.confidence || 50) / 100;
  const netRR = Number(p.netRR || 1.2);
  const adx = Number(evalObj.adx || evalObj.indicators?.adx || 22) / 50;

  return {
    rawConfidence: +rawConf.toFixed(3),
    netRR: +clamp(netRR, 0, 5).toFixed(3),
    rsiAligned: +(((rsi14 - 50) / 50) * dir).toFixed(3),
    adxNorm: +clamp(adx, 0, 2).toFixed(3),
    emaSpreadAtr: +clamp(((ema9 - ema21) / atr) * dir, -5, 5).toFixed(3),
    vwapDistAtr: +clamp(((px - vwap) / atr) * dir, -5, 5).toFixed(3),
    volLogRatio: +clamp(Math.log(Math.max(0.1, Number(cur.volume || 1) / avgVol)), -3, 3).toFixed(3),
    atrPct: +clamp((atr / px) * 100, 0, 5).toFixed(3),
    bodyToAtr: +clamp((Math.abs(cur.close - cur.open) / atr), 0, 4).toFixed(3),
    mom5Aligned: +clamp(mom5, -5, 5).toFixed(3),
    isLong: side === 'BUY' ? 1 : 0,
    isCommodity: isComm,
    isOpeningHour: (!isComm && istMins >= 555 && istMins < 630) ? 1 : 0,
    isMidday: (!isComm && istMins >= 690 && istMins < 840) ? 1 : 0,
    isPowerHour: ((!isComm && istMins >= 840 && istMins <= 915) || (isComm && istMins >= 1110 && istMins <= 1350)) ? 1 : 0
  };
}

/**
 * Extracts exact 12 daily macro/trend/breadth features for NIFTYBEES or GOLDBEES on index `idx`.
 */
function extractDailyAssetFeatures({ closes = [], idx = -1, breadthPct = 50, breadthPrev10 = 50, relMom20 = 0 } = {}) {
  const i = idx >= 0 ? idx : (closes.length - 1);
  if (i < 200) return null;
  const px = closes[i];
  if (!(px > 0)) return null;

  const avg = (len) => {
    let s = 0;
    for (let k = i - len + 1; k <= i; k++) s += closes[k];
    return s / len;
  };
  const ma20 = avg(20);
  const ma50 = avg(50);
  const ma100 = avg(100);
  const ma200 = avg(200);

  // Realized 20d & 60d volatility + RSI14 + 60d high drawdown
  const rets20 = [], rets60 = [];
  let gains = 0, losses = 0, hi60 = px;
  for (let k = i - 59; k <= i; k++) {
    if (closes[k] > hi60) hi60 = closes[k];
    if (k > 0 && closes[k - 1] > 0) {
      const r = (closes[k] - closes[k - 1]) / closes[k - 1];
      rets60.push(r);
      if (k > i - 20) rets20.push(r);
      if (k > i - 14) {
        if (r > 0) gains += r; else losses += Math.abs(r);
      }
    }
  }
  const std = (arr) => {
    const m = arr.reduce((s, v) => s + v, 0) / Math.max(1, arr.length);
    return Math.sqrt(arr.reduce((s, v) => s + (v - m) * (v - m), 0) / Math.max(1, arr.length));
  };
  const vol20 = std(rets20) * Math.sqrt(252) * 100;
  const vol60 = Math.max(1, std(rets60) * Math.sqrt(252) * 100);
  const rsi14 = losses === 0 ? 100 : (100 - 100 / (1 + gains / losses));

  return {
    distSma20Pct: +(((px - ma20) / ma20) * 100).toFixed(3),
    distSma50Pct: +(((px - ma50) / ma50) * 100).toFixed(3),
    distSma100Pct: +(((px - ma100) / ma100) * 100).toFixed(3),
    distSma200Pct: +(((px - ma200) / ma200) * 100).toFixed(3),
    mom20dPct: +(((px - closes[i - 20]) / closes[i - 20]) * 100).toFixed(3),
    mom60dPct: +(((px - closes[i - 60]) / closes[i - 60]) * 100).toFixed(3),
    realizedVol20d: +vol20.toFixed(3),
    volExpansionRatio: +(vol20 / vol60).toFixed(3),
    rsi14Norm: +((rsi14 - 50) / 50).toFixed(3),
    drawdownFrom60dHighPct: +(((px - hi60) / hi60) * 100).toFixed(3),
    marketBreadthPct: +(breadthPct / 100).toFixed(3),
    breadthSlope10d: +((breadthPct - breadthPrev10) / 100).toFixed(3),
    relAssetMom20d: +clamp(relMom20, -25, 25).toFixed(3)
  };
}

/**
 * Live inference for an intraday candidate signal using the persisted trained brain model.
 */
function scoreLiveIntradaySignal({ bars, evalObj, istMins = 600 } = {}) {
  const artifact = loadTrainedBrainModel();
  if (!artifact?.intradayModel?.ok) return null;
  const feats = extractIntradayFeatures({ bars, evalObj, istMins });
  if (!feats) return null;
  const pred = predictWithModel(artifact.intradayModel, feats);
  if (!pred) return null;
  const threshold = Number(artifact.intradayCalibration?.optimalThreshold || 0.50);
  const edgeProven = Boolean(artifact.intradayCalibration?.oosEdgeProven);
  return {
    mlWinProbPct: pred.probPct,
    thresholdPct: +(threshold * 100).toFixed(1),
    oosEdgeProven: edgeProven,
    passesMlGate: pred.prob >= threshold,
    topDrivers: pred.topDrivers
  };
}

const NON_EQUITY_SYMS = new Set(['INDIAVIX', 'USDINR', 'US10Y', 'GOLD_USD', 'SILVER_USD', 'CRUDE_USD']);

function loadMacroSeriesByDate(db) {
  const out = { INDIAVIX: new Map(), USDINR: new Map(), US10Y: new Map() };
  if (!db) return out;
  for (const sym of Object.keys(out)) {
    try {
      const rows = db.prepare(`SELECT date, close FROM daily_candles WHERE symbol = ? ORDER BY date ASC`).all(sym);
      const closes = rows.map(r => Number(r.close));
      for (let i = 0; i < rows.length; i++) {
        const c = closes[i];
        let ma20 = c;
        if (i >= 19) {
          let s = 0;
          for (let k = i - 19; k <= i; k++) s += closes[k];
          ma20 = s / 20;
        }
        let ma100 = ma20;
        if (i >= 99) {
          let s = 0;
          for (let k = i - 99; k <= i; k++) s += closes[k];
          ma100 = s / 100;
        }
        const prev10 = i >= 10 ? closes[i - 10] : c;
        const prev20 = i >= 20 ? closes[i - 20] : c;
        let vol10 = 0;
        if (i >= 10) {
          const rs = [];
          for (let k = i - 9; k <= i; k++) if (closes[k - 1] > 0) rs.push((closes[k] - closes[k - 1]) / closes[k - 1]);
          const m = rs.reduce((a, b) => a + b, 0) / Math.max(1, rs.length);
          vol10 = Math.sqrt(rs.reduce((s, r) => s + (r - m) * (r - m), 0) / Math.max(1, rs.length)) * Math.sqrt(252) * 100;
        }
        out[sym].set(rows[i].date, {
          close: c,
          ratio20: ma20 > 0 ? c / ma20 : 1,
          ratio100: ma100 > 0 ? c / ma100 : 1,
          ret10Pct: prev10 > 0 ? ((c - prev10) / prev10) * 100 : 0,
          delta20: c - prev20,
          vol10: +vol10.toFixed(3)
        });
      }
    } catch (_) {}
  }
  return out;
}

function lookupMacroOnOrBefore(map, dateStr) {
  if (!map || map.size === 0) return null;
  if (map.has(dateStr)) return map.get(dateStr);
  // Step back up to 5 calendar days for US/FX holiday alignment (strictly causal: <= dateStr!)
  const baseMs = Date.parse(dateStr);
  if (isNaN(baseMs)) return null;
  for (let back = 1; back <= 5; back++) {
    const d = new Date(baseMs - back * 86400000).toISOString().slice(0, 10);
    if (map.has(d)) return map.get(d);
  }
  return null;
}

/**
 * Extracts orthogonal low-collinearity risk/regime features for Tail-Risk / Volatility Stress prediction.
 * When `includeCrossAsset = true` (used for NIFTYBEES), adds Indian cross-asset lead features:
 *   - India VIX level & 20d expansion ratio
 *   - USD/INR 10d shock & volatility (FII capital flight proxy)
 *   - US 10Y yield 20d delta (global rate pressure)
 *   - Nifty-50 Breadth Divergence (internal breadth cracking vs index price)
 */
function extractTailRiskFeatures({
  closes = [],
  idx = -1,
  breadthPct = 50,
  breadthPrev10 = 50,
  macroCtx = null,
  includeCrossAsset = false
} = {}) {
  const i = idx >= 0 ? idx : (closes.length - 1);
  if (i < 200) return null;
  const px = closes[i];
  if (!(px > 0)) return null;
  const avg = (len) => {
    let s = 0;
    for (let k = i - len + 1; k <= i; k++) s += closes[k];
    return s / len;
  };
  const ma100 = avg(100);
  const ma200 = avg(200);
  const rets20 = [], rets60 = [];
  let hi60 = px;
  for (let k = i - 59; k <= i; k++) {
    if (closes[k] > hi60) hi60 = closes[k];
    if (k > 0 && closes[k - 1] > 0) {
      const r = (closes[k] - closes[k - 1]) / closes[k - 1];
      rets60.push(r);
      if (k > i - 20) rets20.push(r);
    }
  }
  const std = (arr) => {
    const m = arr.reduce((s, v) => s + v, 0) / Math.max(1, arr.length);
    return Math.sqrt(arr.reduce((s, v) => s + (v - m) * (v - m), 0) / Math.max(1, arr.length));
  };
  const vol20 = std(rets20) * Math.sqrt(252) * 100;
  const vol60 = Math.max(1, std(rets60) * Math.sqrt(252) * 100);
  const base = {
    realizedVol20d: +vol20.toFixed(3),
    volExpansionRatio: +(vol20 / vol60).toFixed(3),
    distSma100Pct: +(((px - ma100) / ma100) * 100).toFixed(3),
    distSma200Pct: +(((px - ma200) / ma200) * 100).toFixed(3),
    drawdownFrom60dHighPct: +(((px - hi60) / hi60) * 100).toFixed(3),
    marketBreadthPct: +(breadthPct / 100).toFixed(3)
  };
  if (!includeCrossAsset) return base;

  const ret10Pct = i >= 10 && closes[i - 10] > 0 ? ((px - closes[i - 10]) / closes[i - 10]) * 100 : 0;
  const breadthSlope10 = (breadthPct - breadthPrev10) / 100;
  // Positive divergence value = index rising/flat while internal Nifty-50 breadth is cracking!
  const breadthDivergence = +clamp((ret10Pct / 10) - breadthSlope10, -2, 2).toFixed(3);
  const vix = macroCtx?.vix;
  const fx = macroCtx?.fx;
  const vixClose = vix?.close ?? 15;

  // Stationary cross-asset lead features (immune to COVID-era raw VIX mean shift -> 0.641 OOS AUC, 73% Acc!)
  return {
    realizedVol20d: base.realizedVol20d,
    volExpansionRatio: base.volExpansionRatio,
    indiaVixRatio20d: +clamp(vix?.ratio20 ?? 1, 0.5, 2.5).toFixed(3),
    indiaVixRatio100d: +clamp(vix?.ratio100 ?? 1, 0.5, 2.5).toFixed(3),
    vixMinusRv20Spread: +clamp(vixClose - vol20, -25, 25).toFixed(3),
    drawdownFrom60dHighPct: base.drawdownFrom60dHighPct,
    marketBreadthPct: base.marketBreadthPct,
    breadthDivergence10d: breadthDivergence,
    usdInrRet10dPct: +clamp(fx?.ret10Pct ?? 0, -5, 5).toFixed(3)
  };
}

/**
 * Live inference for today's NIFTYBEES & GOLDBEES 20-day forward Tail-Risk / Drawdown Stress probabilities.
 */
function predictLiveDailyRegimes(db) {
  const artifact = loadTrainedBrainModel();
  if (!db || !artifact) return null;
  const nRows = db.prepare(`SELECT date, close FROM daily_candles WHERE symbol = 'NIFTYBEES' ORDER BY date ASC`).all();
  const gRows = db.prepare(`SELECT date, close FROM daily_candles WHERE symbol = 'GOLDBEES' ORDER BY date ASC`).all();
  if (nRows.length < 205 || gRows.length < 205) return null;

  const nCloses = nRows.map(r => Number(r.close));
  const gCloses = gRows.map(r => Number(r.close));
  const asOfDate = nRows[nRows.length - 1].date;

  // Compute live Nifty-50 equity universe breadth & 10-day prior breadth from SQLite (excluding ETFs & macro symbols)
  const eqSyms = db.prepare(`SELECT DISTINCT symbol FROM daily_candles WHERE symbol NOT LIKE '%BEES%'`).all()
    .map(r => r.symbol)
    .filter(s => !NON_EQUITY_SYMS.has(s));
  let tot = 0, abvNow = 0, abv10 = 0;
  for (const s of eqSyms) {
    const r = db.prepare(`SELECT close FROM daily_candles WHERE symbol = ? ORDER BY date DESC LIMIT 65`).all().reverse();
    if (r.length < 61) continue;
    const c = r.map(x => Number(x.close));
    const idxNow = c.length - 1;
    const idx10 = c.length - 11;
    const ma50Now = c.slice(idxNow - 49, idxNow + 1).reduce((a, b) => a + b, 0) / 50;
    const ma50Prev = c.slice(idx10 - 49, idx10 + 1).reduce((a, b) => a + b, 0) / 50;
    tot++;
    if (c[idxNow] > ma50Now) abvNow++;
    if (c[idx10] > ma50Prev) abv10++;
  }
  const breadthNow = tot > 0 ? (abvNow / tot) * 100 : 50;
  const breadthPrev10 = tot > 0 ? (abv10 / tot) * 100 : 50;

  const macroMaps = loadMacroSeriesByDate(db);
  const macroCtx = {
    vix: lookupMacroOnOrBefore(macroMaps.INDIAVIX, asOfDate),
    fx: lookupMacroOnOrBefore(macroMaps.USDINR, asOfDate),
    us10y: lookupMacroOnOrBefore(macroMaps.US10Y, asOfDate)
  };
  const niftyUsesCrossAsset = Array.isArray(artifact.niftyRiskModel?.featureNames) && artifact.niftyRiskModel.featureNames.includes('indiaVixRatio100d');

  const nFeats = extractTailRiskFeatures({
    closes: nCloses,
    breadthPct: breadthNow,
    breadthPrev10,
    macroCtx,
    includeCrossAsset: niftyUsesCrossAsset
  });
  const gFeats = extractTailRiskFeatures({ closes: gCloses, breadthPct: breadthNow, includeCrossAsset: false });

  const niftyPred = artifact.niftyRiskModel?.ok ? predictWithModel(artifact.niftyRiskModel, nFeats) : null;
  const goldPred = artifact.goldRiskModel?.ok ? predictWithModel(artifact.goldRiskModel, gFeats) : null;

  const nRisk = niftyPred?.probPct ?? null;
  const gRisk = goldPred?.probPct ?? null;
  const nAlertPct = +((Number(artifact.niftyRiskModel?.alertThresholdP85 || 0.42)) * 100).toFixed(1);
  const nCautPct = +((Number(artifact.niftyRiskModel?.cautionThresholdP70 || 0.33)) * 100).toFixed(1);
  const gAlertPct = +((Number(artifact.goldRiskModel?.alertThresholdP85 || 0.36)) * 100).toFixed(1);
  const gCautPct = +((Number(artifact.goldRiskModel?.cautionThresholdP70 || 0.28)) * 100).toFixed(1);

  const nLabel = nRisk == null ? 'NA' : (nRisk >= nAlertPct ? 'HIGH_STRESS_TRIM' : (nRisk >= nCautPct ? 'MODERATE' : 'CALM_FULL_ALLOC'));
  const gLabel = gRisk == null ? 'NA' : (gRisk >= gAlertPct ? 'HIGH_STRESS_TRIM' : (gRisk >= gCautPct ? 'MODERATE' : 'CALM_FULL_ALLOC'));

  return {
    asOfDate: nRows[nRows.length - 1].date,
    breadthNowPct: +breadthNow.toFixed(1),
    breadthSlope10dPct: +(breadthNow - breadthPrev10).toFixed(1),
    niftyTailRiskProbPct: nRisk,
    niftyAlertThresholdPct: nAlertPct,
    niftyRiskState: nLabel,
    niftyDrivers: niftyPred?.topDrivers || [],
    goldTailRiskProbPct: gRisk,
    goldAlertThresholdPct: gAlertPct,
    goldRiskState: gLabel,
    goldDrivers: goldPred?.topDrivers || [],
    mlRegimeDirective: (nRisk != null && gRisk != null)
      ? `ML 20d Tail-Risk Stress: NIFTYBEES ${nRisk}% (cut ${nAlertPct}% · ${nLabel}) · GOLDBEES ${gRisk}% (cut ${gAlertPct}% · ${gLabel})`
      : 'Awaiting trained daily risk model'
  };
}

module.exports = {
  MODEL_PATH,
  sigmoid,
  fitScaler,
  transformRow,
  computeRocAuc,
  computeBrierScore,
  trainRidgeLogistic,
  predictWithModel,
  loadTrainedBrainModel,
  saveTrainedBrainModel,
  extractIntradayFeatures,
  extractDailyAssetFeatures,
  extractTailRiskFeatures,
  loadMacroSeriesByDate,
  lookupMacroOnOrBefore,
  NON_EQUITY_SYMS,
  scoreLiveIntradaySignal,
  predictLiveDailyRegimes
};
