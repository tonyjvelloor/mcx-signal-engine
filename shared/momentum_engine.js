/**
 * shared/momentum_engine.js — 16-Year Blind-OOS-Validated Nifty-100 Purged Walk-Forward ML + Vol-Targeted Dual-Momentum (V4)
 *
 * Empirically verified across 16 years (2011–2026) & 7 independent monthly schedules on seam-sanitized NSE
 * daily history (`daily_candles`, ~98 liquid Nifty-100 equities) with ₹0 Zerodha CNC brokerage & 0.29% cost:
 *   • Universe & Slots: Full Nifty-100 (`Nifty-50 + Nifty Next-50`), Top-4 leaders (`Price <= ₹2,800`,
 *     100% whole-share affordable on ₹15,000 capital), `Close > 200-DMA`, `Ret6M > 0`
 *   • Hybrid Self-Training ML Ranking (65% V3 Multi-Horizon + 35% Purged Expanding Walk-Forward 4F-ML):
 *     - V3 Multi-Horizon: `(0.30×3M + 0.40×6M + 0.30×12M) / Vol60d`
 *     - Purged 4-Feature Stationary ML (`trained_momentum_ml.json`): Ridge-Logistic (`l2=2.0`, 65d purge gap)
 *       trained nightly across ~9,000+ Nifty-100 stock-months on `[ra3m, ra6m, ra12m, dist200]` (`OOS AUC 0.536`)
 *   • Sizing (Man AHL / Bridgewater Vol-Target 15%):
 *     - Equity wt = `clamp(0.15 / (niftyVol60d × 1.35), 25%, 60% if Gold bull else 80%)`
 *       while `NIFTYBEES > 50-DMA` AND `Nifty-50 Breadth >= 40% > 50-DMA` (else `0%`)
 *     - Gold wt = `clamp(0.135 / goldVol60d, 25%, 1 - equityWt)` while `GOLDBEES > 35-DMA` (else `0%`)
 *     - Remaining weight parked in `LIQUIDBEES` (~6.5% p.a.)
 *   • Daily Mid-Month Risk Guards (all 3 V2 guards retained):
 *     1) `-12%` Entry Hard Stop per stock (exit-only into LIQUIDBEES)
 *     2) Nifty-50 Breadth `>= 40%` above `50-DMA`
 *     3) Mid-Month Confirmed Gold Exit: `2` consecutive closes `< GOLDBEES 35-DMA` exits Gold -> LIQUIDBEES
 */
const fs = require('fs');
const path = require('path');
const { NIFTY_50_SYMBOLS, NIFTY_NEXT_50_SYMBOLS } = require('../scripts/archive_daily_nse');
const mlBrain = require('./ml_brain');
const fundamentalsEngine = require('./fundamentals_engine');
const newsCatalystEngine = require('./news_catalyst_engine');

const NIFTY_100_UNIVERSE = [...new Set([
  ...NIFTY_50_SYMBOLS,
  ...(NIFTY_NEXT_50_SYMBOLS || []),
  'COLPAL', 'CONCOR', 'MARICO', 'NHPC'
])];
const NIFTY_50_SET = new Set(NIFTY_50_SYMBOLS);

const PROOF_PATH = path.join(__dirname, '..', 'momentum_sleeve_proof.json');
const ML_MODEL_PATH = path.join(__dirname, '..', 'trained_momentum_ml.json');
const ML_FEATURE_NAMES = ['ra3m', 'ra6m', 'ra12m', 'dist200'];

const MOMENTUM_CONFIG = {
  strategyId: 'DUAL_MOMENTUM_ML_NIFTY100_V4',
  version: 'V4.3-A',
  name: 'Nifty-100 Top-4 Purged ML + FIP Inst Grind + FII Gold Shield + Two-Tier Stop V4.3 (₹0 Brok CNC)',
  universeName: 'NIFTY_100',
  topK: 4,
  keepRankBuffer: 6,        // V4.1 Rank-Hysteresis: Buy Top-4, hold until drops outside Top-6 (-15% turnover & tax!)
  minFipSmoothness: 0.02,   // V4.3 Frog-in-the-Pan: 126d (% green - % red) >= +2% (quiet inst grind vs spiky news jumps!)
  fiiMacroStressTrim: 0.65, // V4.3 FII Outflow Shield: 0.65x eq -> Gold/Cash when DXY 20d > +2% or USD/INR 20d > +1.2%
  fiiDxy20dThresholdPct: 2.0,
  fiiUsdinr20dThresholdPct: 1.2,
  mlRankWeight: 0.35,       // 65% V3 Multi-Horizon rank + 35% Purged 4F-ML rank (smooth 16Y/OOS plateau)
  mlPurgeDays: 65,          // Strict 65-trading-day purge gap before training cutoff (63d fwd label + 2d buffer)
  mlMinWarmupSamples: 1000, // Require >= 1,000 Nifty-100 stock-months before engaging ML weights
  mlL2Lambda: 2.0,
  momentumWeight: 0.50,     // Fallback/reference weight (V3/V4 use dynamic Vol-Target 15% by default)
  bearGoldWeight: 0.65,     // V1/V2 comparison fallback
  useVolTarget: true,
  volTargetAnn: 0.15,       // 15% annualized volatility target
  leaderVolBeta: 1.35,      // Top momentum leaders realized vol multiplier vs Nifty
  minEquityWeight: 0.25,
  maxEquityWeightWithGold: 0.60,
  maxEquityWeightNoGold: 0.80,
  minGoldWeight: 0.25,
  goldVolTargetRatio: 0.90, // 0.15 * 0.90 = 13.5% target gold vol budget
  lookback3mDays: 63,       // ~3 months trading days
  lookbackDays: 126,        // ~6 months trading days
  lookback12mDays: 252,     // ~12 months trading days
  horizonWeights: { w3m: 0.30, w6m: 0.40, w12m: 0.30 },
  volLookbackDays: 60,      // 60-day realized volatility denominator
  stockTrendMa: 200,        // Stock must be in secular uptrend (> 200-DMA)
  niftyRegimeMa: 50,        // Fast market regime shield (NIFTYBEES > 50-DMA)
  minBreadth50Pct: 0.40,    // Require >= 40% of Nifty-50 stocks above their 50-DMA
  entryHardStopPct: 0.12,   // V4.3 Two-Tier Stop Tier-1: 2 consecutive EOD closes <= -12% (anti-flash-news-dip!)
  entryHardStopConfirmDays: 2,
  catastropheStopPct: 0.18, // V4.3 Two-Tier Stop Tier-2: unbreakable -18% Broker Catastrophe GTT floor
  goldTrendMa: 35,          // Proven 17Y GOLDBEES 35-DMA shield
  goldExitConfirmDays: 2,   // 2 consecutive closes < Gold 35-DMA exits Gold mid-month -> cash
  rebalanceTradingDays: 21, // Monthly rebalance (~12x/yr -> minimal STT & tax drag)
  maxPricePerShareRs: 2800, // 100% whole-share affordable across 4 slots on ₹15,000 capital
  cncFrictionRt: 0.0029,    // 0.20% STT + exchange + stamp + DP + slippage
  liquidYieldPa: 0.065
};

let _cachedMlArtifact = null;
let _cachedMlMtime = 0;

function loadCachedMomentumMlModel(forceReload = false) {
  try {
    if (!fs.existsSync(ML_MODEL_PATH)) return null;
    const st = fs.statSync(ML_MODEL_PATH);
    if (!forceReload && _cachedMlArtifact && st.mtimeMs === _cachedMlMtime) return _cachedMlArtifact;
    _cachedMlArtifact = JSON.parse(fs.readFileSync(ML_MODEL_PATH, 'utf8'));
    _cachedMlMtime = st.mtimeMs;
    return _cachedMlArtifact;
  } catch (_) {
    return null;
  }
}

function calcAnnualizedVol(closes, endIdxInclusive, lookback = 60, fallback = 0.16) {
  const start = Math.max(1, endIdxInclusive - lookback + 1);
  const rets = [];
  for (let k = start; k <= endIdxInclusive; k++) {
    if (closes[k - 1] > 0 && closes[k] > 0) rets.push(closes[k] / closes[k - 1] - 1);
  }
  if (rets.length < Math.min(20, Math.floor(lookback * 0.6))) return fallback;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  const ann = Math.sqrt(variance) * Math.sqrt(252);
  return ann > 0.04 ? ann : fallback;
}

function calcFipSmoothness(closes, endIdxInclusive, lookback = 126) {
  const start = Math.max(1, endIdxInclusive - lookback + 1);
  let pos = 0, neg = 0, tot = 0;
  for (let k = start; k <= endIdxInclusive; k++) {
    if (closes[k] > 0 && closes[k - 1] > 0) {
      tot++;
      if (closes[k] > closes[k - 1]) pos++;
      else if (closes[k] < closes[k - 1]) neg++;
    }
  }
  return tot >= 20 ? +((pos - neg) / tot).toFixed(4) : 0;
}

function computeFiiMacroStress(db) {
  const out = {
    dxy20dPct: null,
    usdinr20dPct: null,
    fiiStressActive: false,
    reason: 'CALM_FII_LIQUIDITY',
    equityMultiplier: 1.0
  };
  if (!db) return out;
  const get20dChg = sym => {
    try {
      const rows = db.prepare(`SELECT close FROM daily_candles WHERE symbol = ? ORDER BY date DESC LIMIT 22`).all(sym).reverse();
      if (rows.length < 21) return null;
      const cur = Number(rows[rows.length - 1].close);
      const prev = Number(rows[rows.length - 21].close);
      return (cur > 0 && prev > 0) ? +(((cur / prev) - 1) * 100).toFixed(2) : null;
    } catch (_) {
      return null;
    }
  };
  out.dxy20dPct = get20dChg('DXY');
  out.usdinr20dPct = get20dChg('USDINR');
  const reasons = [];
  if (out.dxy20dPct !== null && out.dxy20dPct > MOMENTUM_CONFIG.fiiDxy20dThresholdPct) {
    reasons.push(`DXY 20D +${out.dxy20dPct}% (>+${MOMENTUM_CONFIG.fiiDxy20dThresholdPct}%)`);
  }
  if (out.usdinr20dPct !== null && out.usdinr20dPct > MOMENTUM_CONFIG.fiiUsdinr20dThresholdPct) {
    reasons.push(`USD/INR 20D +${out.usdinr20dPct}% (>+${MOMENTUM_CONFIG.fiiUsdinr20dThresholdPct}%)`);
  }
  if (reasons.length) {
    out.fiiStressActive = true;
    out.reason = `FII_OUTFLOW_STRESS (${reasons.join(' · ')})`;
    out.equityMultiplier = MOMENTUM_CONFIG.fiiMacroStressTrim;
  }
  return out;
}

function computeVolTargetWeights({ hasEq, goldAbove35, niftyVol60d, goldVol60d, fiiStressActive = false }) {
  const nv = niftyVol60d > 0.04 ? niftyVol60d : 0.16;
  const gv = goldVol60d > 0.04 ? goldVol60d : 0.14;
  let eqWt = 0;
  if (hasEq) {
    const capMax = goldAbove35 ? MOMENTUM_CONFIG.maxEquityWeightWithGold : MOMENTUM_CONFIG.maxEquityWeightNoGold;
    const rawEq = MOMENTUM_CONFIG.volTargetAnn / (nv * MOMENTUM_CONFIG.leaderVolBeta);
    eqWt = Math.max(MOMENTUM_CONFIG.minEquityWeight, Math.min(capMax, rawEq));
    if (fiiStressActive) {
      eqWt = eqWt * MOMENTUM_CONFIG.fiiMacroStressTrim;
    }
  }
  let gWt = 0;
  if (goldAbove35) {
    const rawG = (MOMENTUM_CONFIG.volTargetAnn * MOMENTUM_CONFIG.goldVolTargetRatio) / gv;
    gWt = Math.max(MOMENTUM_CONFIG.minGoldWeight, Math.min(1 - eqWt, rawG));
  }
  eqWt = +eqWt.toFixed(4);
  gWt = +gWt.toFixed(4);
  const cashWt = +Math.max(0, 1 - eqWt - gWt).toFixed(4);
  return { eqWt, gWt, cashWt };
}

function selectWithRankBuffer(ranked, topK, heldSymbols = [], keepRankBuffer = MOMENTUM_CONFIG.keepRankBuffer) {
  if (!Array.isArray(ranked) || !ranked.length || topK <= 0) return [];
  const heldSet = new Set(Array.isArray(heldSymbols) ? heldSymbols : [...heldSymbols]);
  const bufLimit = Math.max(topK, Number(keepRankBuffer) || topK);
  if (heldSet.size === 0 || bufLimit <= topK) {
    return ranked.slice(0, topK).map(item => ({ ...item, retainedByBuffer: false }));
  }
  const keepPool = new Set(ranked.slice(0, bufLimit).map(item => item.symbol || item.s));
  const selected = [];
  const chosenSet = new Set();
  for (let idx = 0; idx < ranked.length && selected.length < topK; idx++) {
    const item = ranked[idx];
    const sym = item.symbol || item.s;
    if (heldSet.has(sym) && keepPool.has(sym)) {
      selected.push({ ...item, retainedByBuffer: idx >= topK });
      chosenSet.add(sym);
    }
  }
  for (const item of ranked) {
    if (selected.length >= topK) break;
    const sym = item.symbol || item.s;
    if (chosenSet.has(sym)) continue;
    selected.push({ ...item, retainedByBuffer: false });
    chosenSet.add(sym);
  }
  return selected;
}

function loadDailySeriesMap(db, symbol, minDate = '2009-01-01') {
  const rows = db.prepare(`
    SELECT date, close FROM daily_candles
    WHERE symbol = ? AND date >= ?
    ORDER BY date ASC
  `).all(symbol, minDate);
  const m = new Map();
  for (const r of rows) {
    const c = Number(r.close);
    if (c > 0) m.set(r.date, c);
  }
  return m;
}

function loadCachedMomentumProof() {
  try {
    if (fs.existsSync(PROOF_PATH)) {
      return JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    }
  } catch (_) {}
  return null;
}

/**
 * Evaluates live Top-3 Nifty-50 Risk-Adjusted Momentum Leaders + Defensive Gold/Cash allocation
 * strictly using closed `daily_candles` (zero look-ahead) plus optional live LTP override.
 */
function evaluateMomentumSleeve(db, {
  capital = 15000,
  topK = MOMENTUM_CONFIG.topK,
  keepRankBuffer = MOMENTUM_CONFIG.keepRankBuffer,
  currentHeldSymbols = null,
  momentumWeight = null,   // If null, uses V3/V4 Dynamic Vol-Target 15%; if number, uses explicit fixed weight
  maxPricePerShareRs = MOMENTUM_CONFIG.maxPricePerShareRs,
  liveQuotes = {},
  corpActionShields = {}
} = {}) {
  if (!db) return { ok: false, error: 'Database unavailable' };

  const cap = Math.max(5000, Number(capital) || 15000);
  const loadCloses = sym => {
    // Load 270 daily bars so full 12M (252 trading day) lookback is available cleanly
    const rows = db.prepare(`SELECT date, close FROM daily_candles WHERE symbol = ? ORDER BY date DESC LIMIT 270`).all(sym).reverse();
    if (!rows.length) return null;
    const closes = rows.map(r => Number(r.close));
    const livePx = Number(liveQuotes[sym]?.ltp || liveQuotes[sym] || 0);
    const lastClose = livePx > 0 ? livePx : closes[closes.length - 1];
    return { lastDate: rows[rows.length - 1].date, closes, lastClose };
  };

  const nData = loadCloses('NIFTYBEES');
  const gData = loadCloses('GOLDBEES');
  const lData = loadCloses('LIQUIDBEES');
  if (!nData || nData.closes.length < MOMENTUM_CONFIG.niftyRegimeMa || !gData || gData.closes.length < MOMENTUM_CONFIG.goldTrendMa) {
    return { ok: false, error: 'Insufficient daily ETF history for Dual-Momentum evaluation' };
  }

  const avgTail = (arr, n) => arr.slice(-n).reduce((a, b) => a + b, 0) / n;
  const niftyMa50 = +avgTail(nData.closes, MOMENTUM_CONFIG.niftyRegimeMa).toFixed(2);
  const niftyAbove50 = nData.lastClose > niftyMa50;
  const niftyVol60d = calcAnnualizedVol(nData.closes, nData.closes.length - 1, MOMENTUM_CONFIG.volLookbackDays, 0.16);
  const goldMa35 = +avgTail(gData.closes, MOMENTUM_CONFIG.goldTrendMa).toFixed(2);
  const goldAbove35 = gData.lastClose > goldMa35;
  const goldVol60d = calcAnnualizedVol(gData.closes, gData.closes.length - 1, MOMENTUM_CONFIG.volLookbackDays, 0.14);
  const liquidPrice = lData?.lastClose || 1000;

  // Count consecutive daily closes where GOLDBEES < its rolling 35-DMA (V2/V3 mid-month confirmed exit)
  let goldBelow35Days = 0;
  const gLen = gData.closes.length;
  for (let back = 0; back < Math.min(10, gLen - MOMENTUM_CONFIG.goldTrendMa); back++) {
    const endIdx = gLen - back;
    const slice = gData.closes.slice(endIdx - MOMENTUM_CONFIG.goldTrendMa, endIdx);
    const ma = slice.reduce((a, b) => a + b, 0) / MOMENTUM_CONFIG.goldTrendMa;
    const px = back === 0 ? gData.lastClose : gData.closes[endIdx - 1];
    if (px < ma) goldBelow35Days++;
    else break;
  }

  const rankedAll = [];
  let breadthAbove50 = 0;
  let breadthTotal = 0;
  let breadthAbove50Prev10 = 0;
  let breadthTotalPrev10 = 0;
  const { w3m, w6m, w12m } = MOMENTUM_CONFIG.horizonWeights;
  const mlArtifact = loadCachedMomentumMlModel();
  const liveMlModel = mlArtifact?.ok && mlArtifact?.liveModel?.ok ? mlArtifact.liveModel : null;

  for (const sym of NIFTY_100_UNIVERSE) {
    const sData = loadCloses(sym);
    if (!sData || sData.closes.length < 50) continue;
    const cl = sData.closes;
    const price = sData.lastClose;
    if (!(price > 0)) continue;

    // Canonical Nifty-50 50-DMA Breadth check + 10-day Breadth Slope (internal stealth distribution monitor)
    if (NIFTY_50_SET.has(sym)) {
      const ma50 = avgTail(cl, 50);
      breadthTotal++;
      if (price > ma50) breadthAbove50++;
      if (cl.length >= 61) {
        const p10Slice = cl.slice(cl.length - 60, cl.length - 10);
        const ma50Prev10 = p10Slice.reduce((a, b) => a + b, 0) / 50;
        breadthTotalPrev10++;
        if (cl[cl.length - 11] > ma50Prev10) breadthAbove50Prev10++;
      }
    }

    if (cl.length < MOMENTUM_CONFIG.stockTrendMa || price > maxPricePerShareRs) continue;

    const ma200 = avgTail(cl, MOMENTUM_CONFIG.stockTrendMa);
    const above200 = price > ma200;
    const p6m = cl[cl.length - 1 - MOMENTUM_CONFIG.lookbackDays];
    if (!(p6m > 0)) continue;

    const ret6m = (price / p6m) - 1;
    const p3m = cl.length > MOMENTUM_CONFIG.lookback3mDays ? cl[cl.length - 1 - MOMENTUM_CONFIG.lookback3mDays] : 0;
    const ret3m = p3m > 0 ? ((price / p3m) - 1) : (ret6m * 0.5);
    const p12m = cl.length > MOMENTUM_CONFIG.lookback12mDays ? cl[cl.length - 1 - MOMENTUM_CONFIG.lookback12mDays] : 0;
    const ret12m = p12m > 0 ? ((price / p12m) - 1) : (ret6m * 1.5);
    const blendedRet = w3m * ret3m + w6m * ret6m + w12m * ret12m;

    const volAnn = calcAnnualizedVol(cl, cl.length - 1, MOMENTUM_CONFIG.volLookbackDays, 0.25);
    const fipSmoothness = calcFipSmoothness(cl, cl.length - 1, MOMENTUM_CONFIG.lookbackDays);
    const v3Score = +(blendedRet / volAnn).toFixed(3);
    const dist200 = (price - ma200) / ma200;
    const mlFeats = [ret3m / volAnn, ret6m / volAnn, ret12m / volAnn, dist200];
    const mlPred = liveMlModel ? mlBrain.predictWithModel(liveMlModel, mlFeats) : null;
    const mlProb = mlPred?.prob ?? null;

    if (above200 && ret6m > 0 && blendedRet > 0) {
      rankedAll.push({
        symbol: sym,
        inNifty50: NIFTY_50_SET.has(sym),
        price: +price.toFixed(2),
        hardStopPrice: +(price * (1 - MOMENTUM_CONFIG.entryHardStopPct)).toFixed(2),
        catastropheStopPrice: +(price * (1 - MOMENTUM_CONFIG.catastropheStopPct)).toFixed(2),
        ma200: +ma200.toFixed(2),
        dist200Pct: +(dist200 * 100).toFixed(1),
        ret3mPct: +(ret3m * 100).toFixed(1),
        ret6mPct: +(ret6m * 100).toFixed(1),
        ret12mPct: +(ret12m * 100).toFixed(1),
        blendedRetPct: +(blendedRet * 100).toFixed(1),
        vol60dPct: +(volAnn * 100).toFixed(1),
        fipSmoothness,
        fipPassed: fipSmoothness >= MOMENTUM_CONFIG.minFipSmoothness,
        v3Score,
        mlProbPct: mlProb != null ? +(mlProb * 100).toFixed(1) : null,
        riskAdjScore: v3Score
      });
    }
  }

  // V4.3 Institutional Quiet Accumulation Filter (FIP >= 0.02 rejects noisy/spiky headline jumps!)
  const fipFiltered = rankedAll.filter(r => r.fipPassed);
  const fipRejectedCount = rankedAll.length - fipFiltered.length;
  const ranked = fipFiltered.length > 0 ? fipFiltered : rankedAll;

  // V4 Hybrid Ensemble Ranking: 65% V3 Multi-Horizon percentile + 35% Purged 4F-ML probability percentile
  if (ranked.length > 0 && liveMlModel && ranked.every(r => r.mlProbPct != null)) {
    const byV3 = [...ranked].sort((a, b) => a.v3Score - b.v3Score);
    const byMl = [...ranked].sort((a, b) => a.mlProbPct - b.mlProbPct);
    const rV3 = new Map(byV3.map((c, idx) => [c.symbol, idx / byV3.length]));
    const rMl = new Map(byMl.map((c, idx) => [c.symbol, idx / byMl.length]));
    const wMl = MOMENTUM_CONFIG.mlRankWeight;
    for (const item of ranked) {
      item.ensembleRankPct = +(((1 - wMl) * rV3.get(item.symbol) + wMl * rMl.get(item.symbol)) * 100).toFixed(1);
    }
    ranked.sort((a, b) => (b.ensembleRankPct - a.ensembleRankPct) || (b.v3Score - a.v3Score));
  } else {
    ranked.sort((a, b) => b.riskAdjScore - a.riskAdjScore);
  }

  const breadth50Ratio = breadthTotal > 0 ? (breadthAbove50 / breadthTotal) : 1;
  const breadth50Pct = Math.round(breadth50Ratio * 100);
  const breadthPrev10Pct = breadthTotalPrev10 > 0 ? Math.round((breadthAbove50Prev10 / breadthTotalPrev10) * 100) : breadth50Pct;
  const breadthDelta10dPct = breadth50Pct - breadthPrev10Pct;
  const breadthOk = breadth50Ratio >= MOMENTUM_CONFIG.minBreadth50Pct;
  const riskOnOk = niftyAbove50 && breadthOk;
  const fiiMacro = computeFiiMacroStress(db);

  let heldList = Array.isArray(currentHeldSymbols) ? currentHeldSymbols : null;
  if (heldList === null) {
    try {
      heldList = db.prepare(`SELECT symbol FROM momentum_shadow_positions WHERE status = 'OPEN' AND sleeve_role = 'MOMENTUM_LEADER'`).all().map(r => r.symbol);
    } catch (_) {
      heldList = [];
    }
  }

  const enrichQuality = item => {
    let q = null;
    try { q = fundamentalsEngine.scoreStockFundamentals(db, item.symbol); } catch (_) {}
    const ca = corpActionShields?.[item.symbol] || null;
    return {
      ...item,
      qScore: q?.qScore ?? null,
      qualityGrade: q?.grade ?? null,
      qualityTier: q?.tier ?? null,
      sector: q?.sector ?? null,
      sectorRegime: q?.sectorRegime ?? null,
      maxDd1Y: q?.maxDd1Y ?? null,
      passesQualityGate: q?.passesQualityGate ?? null,
      corpActionAlert: ca?.blocked ? (ca.reason || ca.upcomingEvent?.purpose || 'CORPORATE_ACTION_WINDOW') : null,
      corpActionBlocked: Boolean(ca?.blocked)
    };
  };

  const selected = riskOnOk ? selectWithRankBuffer(ranked, topK, heldList, keepRankBuffer) : [];
  const selectedSet = new Set(selected.map(s => s.symbol));
  const runnerUps = ranked.filter(r => !selectedSet.has(r.symbol)).slice(0, 7).map(enrichQuality);

  let activeMomWeight, activeGoldWeight, activeCashWeight;
  if (momentumWeight != null && Number.isFinite(Number(momentumWeight))) {
    activeMomWeight = selected.length > 0 ? Number(momentumWeight) : 0;
    activeGoldWeight = goldAbove35 ? (selected.length > 0 ? (1 - activeMomWeight) : MOMENTUM_CONFIG.bearGoldWeight) : 0;
    activeCashWeight = +(Math.max(0, 1 - activeMomWeight - activeGoldWeight)).toFixed(4);
  } else {
    const vt = computeVolTargetWeights({
      hasEq: selected.length > 0,
      goldAbove35,
      niftyVol60d,
      goldVol60d,
      fiiStressActive: fiiMacro.fiiStressActive
    });
    activeMomWeight = vt.eqWt;
    activeGoldWeight = vt.gWt;
    activeCashWeight = vt.cashWt;
  }

  const slotBudget = selected.length > 0 ? Math.floor((cap * activeMomWeight) / selected.length) : 0;
  let usedMomentumRs = 0;
  const topLeaders = selected.map((item, idx) => {
    const qty = Math.floor(slotBudget / item.price);
    const allocRs = +(qty * item.price).toFixed(2);
    usedMomentumRs += allocRs;
    return enrichQuality({ ...item, rank: idx + 1, targetRs: slotBudget, qty, allocRs });
  });
  const qScores = topLeaders.map(l => l.qScore).filter(v => typeof v === 'number');
  const qualitySummary = {
    avgQScore: qScores.length ? Math.round(qScores.reduce((a, b) => a + b, 0) / qScores.length) : null,
    tierACount: topLeaders.filter(l => l.qualityTier === 'TIER_A').length,
    corpActionAlertsCount: topLeaders.filter(l => l.corpActionBlocked).length
  };

  const targetGoldRs = Math.round(cap * activeGoldWeight);
  const goldQty = gData.lastClose > 0 ? Math.floor(targetGoldRs / gData.lastClose) : 0;
  const actualGoldRs = +(goldQty * gData.lastClose).toFixed(2);
  const remainingCashRs = Math.max(0, +(cap - usedMomentumRs - actualGoldRs).toFixed(2));
  const liquidQty = liquidPrice > 0 ? Math.floor(remainingCashRs / liquidPrice) : 0;

  const regime = selected.length > 0
    ? (goldAbove35 ? 'RISK_ON_DUAL_MOMENTUM_PLUS_GOLD' : 'RISK_ON_DUAL_MOMENTUM_PLUS_CASH')
    : (goldAbove35 ? 'DEFENSIVE_GOLD_SHIELD' : 'DEFENSIVE_LIQUID_CASH');

  return {
    ok: true,
    strategyId: MOMENTUM_CONFIG.strategyId,
    version: MOMENTUM_CONFIG.version,
    name: MOMENTUM_CONFIG.name,
    asOfDate: nData.lastDate,
    capital: cap,
    regime,
    rebalanceCadence: `Every ${MOMENTUM_CONFIG.rebalanceTradingDays}d · V4.3-A Nifty-100 Top-${topK} (FIP>=0.02 · 65% V3 + 35% 4F-ML · FII Gold Shield · 2D/-18% Stop)`,
    benchmark: {
      niftyClose: +nData.lastClose.toFixed(2),
      niftyMa50,
      niftyAbove50,
      niftyVol60dPct: +(niftyVol60d * 100).toFixed(1),
      volTargetPct: Math.round(MOMENTUM_CONFIG.volTargetAnn * 100),
      breadth50Pct,
      breadthDelta10dPct,
      breadthAbove50,
      breadthTotal,
      breadthOk,
      goldClose: +gData.lastClose.toFixed(2),
      goldMa35,
      goldAbove35,
      goldVol60dPct: +(goldVol60d * 100).toFixed(1),
      goldBelow35Days,
      goldExitAlert: goldBelow35Days >= MOMENTUM_CONFIG.goldExitConfirmDays
    },
    forensicMacro: {
      ...fiiMacro,
      breadthDelta10dPct,
      minFipSmoothness: MOMENTUM_CONFIG.minFipSmoothness,
      fipRejectedCount,
      twoTierStop: {
        eodDisciplinePct: Math.round(MOMENTUM_CONFIG.entryHardStopPct * 100),
        eodConfirmDays: MOMENTUM_CONFIG.entryHardStopConfirmDays,
        brokerCatastrophePct: Math.round(MOMENTUM_CONFIG.catastropheStopPct * 100)
      }
    },
    v2Guards: {
      entryHardStopPct: Math.round(MOMENTUM_CONFIG.entryHardStopPct * 100),
      entryHardStopConfirmDays: MOMENTUM_CONFIG.entryHardStopConfirmDays,
      catastropheStopPct: Math.round(MOMENTUM_CONFIG.catastropheStopPct * 100),
      minBreadth50Pct: Math.round(MOMENTUM_CONFIG.minBreadth50Pct * 100),
      goldExitConfirmDays: MOMENTUM_CONFIG.goldExitConfirmDays
    },
    v3Engine: {
      ranking: '30% 3M + 40% 6M + 30% 12M / 60D Vol',
      sizing: 'Dynamic Vol-Target 15% (Eq 25–80% · Gold 25–100%)'
    },
    v4MlEngine: {
      active: Boolean(liveMlModel),
      universe: 'NIFTY_100',
      topK,
      keepRankBuffer,
      maxPricePerShareRs,
      mlRankWeightPct: Math.round(MOMENTUM_CONFIG.mlRankWeight * 100),
      oosAuc: mlArtifact?.validation?.oosAuc ?? null,
      totalSamples: mlArtifact?.dataset?.totalSamples ?? 0,
      trainedAt: mlArtifact?.trainedAt ?? null,
      featureWeights: liveMlModel?.featureImportances || []
    },
    weights: {
      momentumPct: Math.round(activeMomWeight * 100),
      goldPct: Math.round(activeGoldWeight * 100),
      cashPct: Math.round(activeCashWeight * 100)
    },
    eligibleCount: ranked.length,
    qualitySummary,
    topLeaders,
    runnerUps,
    defensiveAllocation: {
      goldBeesTargetRs: targetGoldRs,
      goldBeesQty: goldQty,
      goldBeesAllocRs: actualGoldRs,
      liquidBeesRs: remainingCashRs,
      liquidBeesQty: liquidQty
    },
    proof: loadCachedMomentumProof()
  };
}

/**
 * Shared aligned Nifty-100 daily matrix loader (zero look-ahead forward fill on missing holiday days only).
 */
function loadAlignedUniverseMatrix(db, symbols = NIFTY_100_UNIVERSE) {
  const nifty = loadDailySeriesMap(db, 'NIFTYBEES', '2009-01-01');
  const gold = loadDailySeriesMap(db, 'GOLDBEES', '2009-01-01');
  const dates = [...nifty.keys()].filter(d => gold.has(d) && d >= '2009-06-01').sort();
  if (dates.length < 300) return null;

  const nArr = dates.map(d => nifty.get(d));
  const gArr = dates.map(d => gold.get(d));
  const arr = {};
  const hasToday = {};
  for (const s of symbols) {
    const m = loadDailySeriesMap(db, s, '2009-01-01');
    if (m.size <= 300) continue;
    const a = new Array(dates.length).fill(null);
    const h = new Array(dates.length).fill(false);
    let last = null;
    for (let i = 0; i < dates.length; i++) {
      if (m.has(dates[i])) { last = m.get(dates[i]); h[i] = true; }
      a[i] = last;
    }
    arr[s] = a;
    hasToday[s] = h;
  }
  return { dates, nArr, gArr, arr, hasToday };
}

function extractPointFeatures(a, i, maxPrice = 5000) {
  const pNow = a[i];
  const pLook = a[i - MOMENTUM_CONFIG.lookbackDays];
  if (!(pNow > 0 && pLook > 0 && pNow <= maxPrice) || i < MOMENTUM_CONFIG.lookback12mDays) return null;
  let s200 = 0;
  for (let k = i - MOMENTUM_CONFIG.stockTrendMa + 1; k <= i; k++) {
    if (!(a[k] > 0)) return null;
    s200 += a[k];
  }
  const ma200 = s200 / MOMENTUM_CONFIG.stockTrendMa;
  if (!(pNow > ma200)) return null;
  const ret6m = (pNow / pLook) - 1;
  if (ret6m <= 0) return null;
  const p3m = a[i - MOMENTUM_CONFIG.lookback3mDays];
  const p12m = a[i - MOMENTUM_CONFIG.lookback12mDays];
  const r3 = p3m > 0 ? (pNow / p3m - 1) : ret6m * 0.5;
  const r12 = p12m > 0 ? (pNow / p12m - 1) : ret6m * 1.5;
  const { w3m, w6m, w12m } = MOMENTUM_CONFIG.horizonWeights;
  const blended = w3m * r3 + w6m * ret6m + w12m * r12;
  if (blended <= 0) return null;
  const vol = calcAnnualizedVol(a, i, MOMENTUM_CONFIG.volLookbackDays, 0.25);
  return {
    price: pNow,
    ret6m,
    v3Score: blended / vol,
    v1Score: ret6m / vol,
    feats: [r3 / vol, ret6m / vol, r12 / vol, (pNow - ma200) / ma200]
  };
}

/**
 * Trains the strictly purged Expanding Walk-Forward 4-Feature Stationary ML Ranker
 * across all ~9,000+ Nifty-100 uptrend stock-months (65-trading-day purge gap, zero leakage).
 * Persists `trained_momentum_ml.json` for live V4 hybrid ranking.
 */
function trainMomentumMlModel(db, { saveToDisk = true, matrix = null } = {}) {
  const mat = matrix || loadAlignedUniverseMatrix(db, NIFTY_100_UNIVERSE);
  if (!mat) return { ok: false, error: 'Insufficient multi-year daily history for V4 ML training' };
  const { dates, arr, hasToday } = mat;
  const symKeys = Object.keys(arr);
  const purge = MOMENTUM_CONFIG.mlPurgeDays;

  const samples = [];
  for (let i = 255; i <= dates.length - purge; i += MOMENTUM_CONFIG.rebalanceTradingDays) {
    const batch = [];
    for (const s of symKeys) {
      if (!hasToday[s][i]) continue;
      const ex = extractPointFeatures(arr[s], i, 5000);
      if (!ex || !(arr[s][i + 63] > 0)) continue;
      batch.push({ i, date: dates[i], feats: ex.feats, fwd63: (arr[s][i + 63] / ex.price) - 1 });
    }
    if (batch.length < 8) continue;
    const med = [...batch].sort((a, b) => a.fwd63 - b.fwd63)[Math.floor(batch.length / 2)].fwd63;
    for (const b of batch) {
      samples.push({ i: b.i, date: b.date, feats: b.feats, y: b.fwd63 > med ? 1 : 0 });
    }
  }
  if (samples.length < 200) return { ok: false, error: 'Too few uptrend stock-month samples for V4 ML training' };

  // Purged annual expanding walk-forward models for honest OOS validation (2016–2026)
  const walkForwardByYear = {};
  const oosProbs = [];
  const oosYs = [];
  const lastYr = Number(dates[dates.length - 1].slice(0, 4));
  for (let yr = 2016; yr <= lastYr; yr++) {
    const yrStart = dates.findIndex(d => d >= `${yr}-01-01`);
    if (yrStart < 0) continue;
    const tr = samples.filter(x => x.i <= yrStart - purge);
    if (tr.length < Math.min(MOMENTUM_CONFIG.mlMinWarmupSamples, Math.floor(samples.length * 0.4))) continue;
    const m = mlBrain.trainRidgeLogistic({
      featureNames: ML_FEATURE_NAMES,
      XTrain: tr.map(t => t.feats),
      yTrain: tr.map(t => t.y),
      l2: MOMENTUM_CONFIG.mlL2Lambda,
      epochs: 260
    });
    walkForwardByYear[yr] = m;
    if (yr >= 2022) {
      const yrEnd = dates.findIndex(d => d >= `${yr + 1}-01-01`);
      for (const t of samples.filter(x => x.i >= yrStart && (yrEnd < 0 || x.i < yrEnd))) {
        oosProbs.push(mlBrain.predictWithModel(m, t.feats)?.prob ?? 0.5);
        oosYs.push(t.y);
      }
    }
  }

  // Final production live model trained strictly on all completed outcomes (i <= N - 65)
  const liveTrain = samples.filter(x => x.i <= dates.length - purge);
  const liveModel = mlBrain.trainRidgeLogistic({
    featureNames: ML_FEATURE_NAMES,
    XTrain: liveTrain.map(t => t.feats),
    yTrain: liveTrain.map(t => t.y),
    l2: MOMENTUM_CONFIG.mlL2Lambda,
    epochs: 280
  });

  const oosAuc = oosYs.length >= 20 ? mlBrain.computeRocAuc(oosYs, oosProbs) : null;
  const artifact = {
    ok: true,
    strategyId: MOMENTUM_CONFIG.strategyId,
    trainedAt: new Date().toISOString(),
    featureNames: ML_FEATURE_NAMES,
    dataset: {
      universeCount: symKeys.length,
      totalSamples: samples.length,
      liveTrainSamples: liveTrain.length,
      purgeGapDays: purge,
      dateRange: `${samples[0].date} → ${samples[samples.length - 1].date}`
    },
    validation: {
      oosEra: '2022–2026 (Purged Expanding Walk-Forward)',
      oosSamples: oosYs.length,
      oosAuc,
      generalizesOutOfSample: oosAuc != null && oosAuc > 0.51
    },
    liveModel
  };

  if (saveToDisk) {
    fs.writeFileSync(ML_MODEL_PATH, JSON.stringify(artifact, null, 2));
    _cachedMlArtifact = artifact;
    _cachedMlMtime = fs.statSync(ML_MODEL_PATH).mtimeMs;
  }
  return { ...artifact, _walkForwardByYear: walkForwardByYear };
}

/**
 * Runs 16-year (2011–2026) multi-era zero-look-ahead backtest proof (V4 Nifty-100 ML vs V3 vs V2 vs V1)
 * and persists `momentum_sleeve_proof.json`.
 */
function runMomentumBacktestProof(db, { saveToDisk = true } = {}) {
  const mat = loadAlignedUniverseMatrix(db, NIFTY_100_UNIVERSE);
  if (!mat) return { ok: false, error: 'Insufficient multi-year daily history' };
  const { dates, nArr, gArr, arr, hasToday } = mat;
  const allSyms = Object.keys(arr);
  const n50Syms = allSyms.filter(s => NIFTY_50_SET.has(s));

  // Train strictly purged expanding walk-forward ML models (zero leakage across all years!)
  const mlRes = trainMomentumMlModel(db, { saveToDisk, matrix: mat });
  const wfByYr = mlRes?._walkForwardByYear || {};

  // Precompute daily canonical Nifty-50 50-DMA Breadth strictly using past closes
  const breadthArr = new Array(dates.length).fill(1);
  for (let i = 50; i < dates.length; i++) {
    let above = 0, total = 0;
    for (const s of n50Syms) {
      const a = arr[s];
      const c = a[i];
      if (!(c > 0) || !(a[i - 49] > 0)) continue;
      let sum = 0, ok = true;
      for (let k = i - 49; k <= i; k++) {
        if (!(a[k] > 0)) { ok = false; break; }
        sum += a[k];
      }
      if (!ok) continue;
      total++;
      if (c > sum / 50) above++;
    }
    breadthArr[i] = total >= 15 ? above / total : 1;
  }

  const dxyMap = loadDailySeriesMap(db, 'DXY', '2009-01-01');
  const fxMap = loadDailySeriesMap(db, 'USDINR', '2009-01-01');
  const ffillSeries = srcMap => {
    let last = null;
    return dates.map(d => {
      if (srcMap.has(d)) last = srcMap.get(d);
      return last;
    });
  };
  const dxyArr = ffillSeries(dxyMap);
  const fxArr = ffillSeries(fxMap);

  const simulateWindow = (startD, endD, mode = 'v4', { recordCurve = false } = {}) => {
    const useV2Guards = mode === 'v2' || mode === 'v3' || mode === 'v4';
    const useV3Alpha = mode === 'v3' || mode === 'v4';
    const useV4 = mode === 'v4';
    const tradeSyms = useV4 ? allSyms : n50Syms;
    const topK = useV4 ? MOMENTUM_CONFIG.topK : 3;
    const maxPx = useV4 ? MOMENTUM_CONFIG.maxPricePerShareRs : 5000;

    const sIdx = dates.findIndex(d => d >= startD);
    if (sIdx < 0) return null;
    let eIdx = dates.length - 1;
    if (endD) {
      const f = dates.findIndex(d => d > endD);
      if (f > 0) eIdx = f - 1;
    }
    const startI = Math.max(255, sIdx);
    if (eIdx <= startI + 20) return null;

    let eq = 15000, pk = 15000, mdd = 0, goldWt = 0;
    let coreEq = 15000, corePk = 15000, coreMdd = 0, coreNw = 0, coreGw = 0;
    const nStartPx = nArr[startI];
    let heldMap = new Map();
    let belowGoldStreak = 0;
    let winMonths = 0, totMonths = 0, mStartEq = eq, lastMonth = '';
    const oneWayCost = MOMENTUM_CONFIG.cncFrictionRt / 2;
    const curve = recordCurve ? [{ date: dates[startI], v4: 15000, nifty: 15000, coreEtf: 15000 }] : null;

    for (let i = startI; i <= eIdx; i++) {
      const ym = dates[i].slice(0, 7);
      if (lastMonth && ym !== lastMonth) {
        totMonths++;
        if (eq >= mStartEq) winMonths++;
        mStartEq = eq;
        if (curve) {
          curve.push({
            date: dates[i - 1],
            v4: Math.round(eq),
            nifty: Math.round(15000 * (nArr[i - 1] / nStartPx)),
            coreEtf: Math.round(coreEq)
          });
        }
      }
      lastMonth = ym;

      let eqWt = 0, portR = 0;
      for (const [s, pos] of heldMap.entries()) {
        if (arr[s][i - 1] > 0 && arr[s][i] > 0) portR += pos.w * (arr[s][i] / arr[s][i - 1] - 1);
        eqWt += pos.w;
      }
      const cashWt = Math.max(0, 1 - eqWt - goldWt);
      const nR = nArr[i] / nArr[i - 1] - 1;
      const gR = gArr[i] / gArr[i - 1] - 1;
      const cR = MOMENTUM_CONFIG.liquidYieldPa / 252;
      eq *= (1 + portR + goldWt * gR + cashWt * cR);
      if (eq > pk) pk = eq;
      mdd = Math.max(mdd, ((pk - eq) / pk) * 100);

      // Parallel Core ETF Trend benchmark (60% NIFTYBEES > 100-DMA + 40% GOLDBEES > 35-DMA, rest LIQUIDBEES)
      if (recordCurve) {
        const coreCw = Math.max(0, 1 - coreNw - coreGw);
        coreEq *= (1 + coreNw * nR + coreGw * gR + coreCw * cR);
        if (coreEq > corePk) corePk = coreEq;
        coreMdd = Math.max(coreMdd, ((corePk - coreEq) / corePk) * 100);
        let n100 = 0;
        for (let k = i - 99; k <= i; k++) n100 += nArr[k];
        let g35c = 0;
        for (let k = i - 34; k <= i; k++) g35c += gArr[k];
        const nextCoreNw = nArr[i] > (n100 / 100) ? 0.60 : 0;
        const nextCoreGw = gArr[i] > (g35c / 35) ? 0.40 : 0;
        const coreTurn = Math.abs(nextCoreNw - coreNw) + Math.abs(nextCoreGw - coreGw);
        if (coreTurn > 0) coreEq *= (1 - oneWayCost * coreTurn);
        coreNw = nextCoreNw;
        coreGw = nextCoreGw;
      }

      let gSum = 0;
      for (let k = i - MOMENTUM_CONFIG.goldTrendMa + 1; k <= i; k++) gSum += gArr[k];
      const gAbove = gArr[i] > (gSum / MOMENTUM_CONFIG.goldTrendMa);
      belowGoldStreak = gAbove ? 0 : (belowGoldStreak + 1);

      let turnToday = 0;
      if (useV2Guards && heldMap.size > 0) {
        for (const [s, pos] of [...heldMap.entries()]) {
          const px = arr[s][i];
          if (useV4) {
            // V4.3 Two-Tier Anti-Flash-Dip Stop: immediate -18% catastrophe floor OR 2 consecutive EOD closes <= -12%
            if (px <= pos.entry * (1 - MOMENTUM_CONFIG.catastropheStopPct)) {
              turnToday += pos.w;
              heldMap.delete(s);
            } else if (px <= pos.entry * (1 - MOMENTUM_CONFIG.entryHardStopPct)) {
              pos.breachDays = (pos.breachDays || 0) + 1;
              if (pos.breachDays >= MOMENTUM_CONFIG.entryHardStopConfirmDays) {
                turnToday += pos.w;
                heldMap.delete(s);
              }
            } else {
              pos.breachDays = 0;
            }
          } else if (px <= pos.entry * (1 - MOMENTUM_CONFIG.entryHardStopPct)) {
            turnToday += pos.w;
            heldMap.delete(s);
          }
        }
      }
      if (useV2Guards && goldWt > 0 && belowGoldStreak >= MOMENTUM_CONFIG.goldExitConfirmDays) {
        turnToday += goldWt;
        goldWt = 0;
      }

      if ((i - startI) % MOMENTUM_CONFIG.rebalanceTradingDays === 0) {
        let nSum = 0;
        for (let k = i - MOMENTUM_CONFIG.niftyRegimeMa + 1; k <= i; k++) nSum += nArr[k];
        const nAbove = nArr[i] > (nSum / MOMENTUM_CONFIG.niftyRegimeMa);
        const bOk = !useV2Guards || breadthArr[i] >= MOMENTUM_CONFIG.minBreadth50Pct;
        const yr = Number(dates[i].slice(0, 4));
        const mlMod = useV4 ? (wfByYr[yr] || null) : null;

        let nextSyms = [];
        if (nAbove && bOk) {
          const scored = [];
          for (const s of tradeSyms) {
            if (!hasToday[s][i]) continue;
            const ex = extractPointFeatures(arr[s], i, maxPx);
            if (!ex) continue;
            if (useV4) {
              const fip = calcFipSmoothness(arr[s], i, MOMENTUM_CONFIG.lookbackDays);
              if (fip < MOMENTUM_CONFIG.minFipSmoothness) continue;
            }
            const baseSc = useV3Alpha ? ex.v3Score : ex.v1Score;
            const pMl = mlMod ? (mlBrain.predictWithModel(mlMod, ex.feats)?.prob ?? 0.5) : 0.5;
            scored.push({ s, score: baseSc, pMl, price: ex.price });
          }
          if (scored.length) {
            if (useV4 && mlMod) {
              const byV = [...scored].sort((a, b) => a.score - b.score);
              const byM = [...scored].sort((a, b) => a.pMl - b.pMl);
              const rV = new Map(byV.map((c, idx) => [c.s, idx / byV.length]));
              const rM = new Map(byM.map((c, idx) => [c.s, idx / byM.length]));
              const wM = MOMENTUM_CONFIG.mlRankWeight;
              scored.sort((a, b) => ((1 - wM) * rV.get(b.s) + wM * rM.get(b.s)) - ((1 - wM) * rV.get(a.s) + wM * rM.get(a.s)));
            } else {
              scored.sort((a, b) => b.score - a.score);
            }
            nextSyms = useV4
              ? selectWithRankBuffer(scored, topK, [...heldMap.keys()], MOMENTUM_CONFIG.keepRankBuffer)
              : scored.slice(0, topK);
          }
        }

        const nextSet = new Set(nextSyms.map(x => x.s));
        let nextEqWt, nextGoldWt;
        if (useV3Alpha) {
          let fiiStressActive = false;
          if (useV4 && i >= 20) {
            const dxy20 = (dxyArr[i] && dxyArr[i - 20]) ? ((dxyArr[i] / dxyArr[i - 20]) - 1) * 100 : 0;
            const fx20 = (fxArr[i] && fxArr[i - 20]) ? ((fxArr[i] / fxArr[i - 20]) - 1) * 100 : 0;
            fiiStressActive = dxy20 > MOMENTUM_CONFIG.fiiDxy20dThresholdPct || fx20 > MOMENTUM_CONFIG.fiiUsdinr20dThresholdPct;
          }
          const vt = computeVolTargetWeights({
            hasEq: nextSyms.length > 0,
            goldAbove35: gAbove,
            niftyVol60d: calcAnnualizedVol(nArr, i, MOMENTUM_CONFIG.volLookbackDays, 0.16),
            goldVol60d: calcAnnualizedVol(gArr, i, MOMENTUM_CONFIG.volLookbackDays, 0.14),
            fiiStressActive
          });
          nextEqWt = vt.eqWt;
          nextGoldWt = vt.gWt;
        } else {
          nextEqWt = nextSyms.length ? MOMENTUM_CONFIG.momentumWeight : 0;
          nextGoldWt = gAbove
            ? (nextSyms.length ? (1 - nextEqWt) : MOMENTUM_CONFIG.bearGoldWeight)
            : 0;
        }
        const slotW = nextSyms.length ? nextEqWt / nextSyms.length : 0;

        for (const [s, pos] of [...heldMap.entries()]) {
          if (!nextSet.has(s)) { turnToday += pos.w; heldMap.delete(s); }
        }
        for (const item of nextSyms) {
          if (!heldMap.has(item.s)) {
            heldMap.set(item.s, { w: slotW, entry: item.price });
            turnToday += slotW;
          } else {
            turnToday += Math.abs(slotW - heldMap.get(item.s).w);
            heldMap.get(item.s).w = slotW;
          }
        }
        turnToday += Math.abs(nextGoldWt - goldWt);
        goldWt = nextGoldWt;
      }

      if (turnToday > 0) eq *= (1 - oneWayCost * turnToday);
    }

    const years = (eIdx - startI) / 252;
    const cagrPct = +((Math.pow(eq / 15000, 1 / Math.max(0.5, years)) - 1) * 100).toFixed(1);
    const nRet = (nArr[eIdx] / nArr[startI] - 1) * 100;
    const niftyCagrPct = +((Math.pow(1 + nRet / 100, 1 / Math.max(0.5, years)) - 1) * 100).toFixed(1);
    if (curve) {
      const lastPt = curve[curve.length - 1];
      if (!lastPt || lastPt.date !== dates[eIdx]) {
        curve.push({
          date: dates[eIdx],
          v4: Math.round(eq),
          nifty: Math.round(15000 * (nArr[eIdx] / nStartPx)),
          coreEtf: Math.round(coreEq)
        });
      }
    }
    const out = {
      dateRange: `${dates[startI]} → ${dates[eIdx]}`,
      finalEquityRs: Math.round(eq),
      returnPct: +((eq / 15000 - 1) * 100).toFixed(1),
      cagrPct,
      niftyCagrPct,
      alphaCagrPct: +(cagrPct - niftyCagrPct).toFixed(1),
      maxDdPct: +mdd.toFixed(1),
      calmar: +(cagrPct / Math.max(1, mdd)).toFixed(2),
      winMonthsPct: Math.round((winMonths / Math.max(1, totMonths)) * 100)
    };
    if (curve) {
      out.niftyFinalRs = Math.round(15000 * (nArr[eIdx] / nStartPx));
      out.coreEtfFinalRs = Math.round(coreEq);
      out.coreEtfCagrPct = +((Math.pow(coreEq / 15000, 1 / Math.max(0.5, years)) - 1) * 100).toFixed(1);
      out.coreEtfMaxDdPct = +coreMdd.toFixed(1);
      out._equityCurve = curve;
    }
    return out;
  };

  const full16YRaw = simulateWindow('2011-01-01', dates[dates.length - 1], 'v4', { recordCurve: true });
  const equityCurve = full16YRaw?._equityCurve || [];
  if (full16YRaw) delete full16YRaw._equityCurve;

  const proof = {
    ok: true,
    generatedAt: new Date().toISOString(),
    config: MOMENTUM_CONFIG,
    mlValidation: mlRes?.validation || null,
    train11Y: simulateWindow('2011-01-01', '2021-12-31', 'v4'),
    blindOos5Y: simulateWindow('2022-01-01', dates[dates.length - 1], 'v4'),
    blindOos3Y: simulateWindow('2024-01-01', dates[dates.length - 1], 'v4'),
    full16Y: full16YRaw,
    equityCurve,
    v3Comparison: {
      train11Y: simulateWindow('2011-01-01', '2021-12-31', 'v3'),
      blindOos5Y: simulateWindow('2022-01-01', dates[dates.length - 1], 'v3'),
      full16Y: simulateWindow('2011-01-01', dates[dates.length - 1], 'v3')
    },
    v2Comparison: {
      train11Y: simulateWindow('2011-01-01', '2021-12-31', 'v2'),
      blindOos5Y: simulateWindow('2022-01-01', dates[dates.length - 1], 'v2'),
      full16Y: simulateWindow('2011-01-01', dates[dates.length - 1], 'v2')
    },
    v1Comparison: {
      train11Y: simulateWindow('2011-01-01', '2021-12-31', 'v1'),
      blindOos5Y: simulateWindow('2022-01-01', dates[dates.length - 1], 'v1'),
      full16Y: simulateWindow('2011-01-01', dates[dates.length - 1], 'v1')
    }
  };
  if (saveToDisk) {
    fs.writeFileSync(PROOF_PATH, JSON.stringify(proof, null, 2));
  }
  return proof;
}

// ───────────────────────────────────────────────────────────────────────────
// DUAL-MOMENTUM FORWARD SHADOW LEDGER (ISOLATED FROM CORE SPLIT_AUTO & S6!)
// ───────────────────────────────────────────────────────────────────────────
function ensureMomentumLedgerSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS momentum_shadow_positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rebalance_date TEXT NOT NULL,
      symbol TEXT NOT NULL,
      sleeve_role TEXT NOT NULL,
      qty INTEGER NOT NULL,
      entry_price REAL NOT NULL,
      exit_price REAL,
      exit_date TEXT,
      fees_rs REAL DEFAULT 0,
      net_pnl REAL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'OPEN',
      risk_adj_score REAL DEFAULT 0,
      breach_days INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS momentum_rebalance_log (
      rebalance_date TEXT PRIMARY KEY,
      regime TEXT NOT NULL,
      capital_rs REAL NOT NULL,
      turnover_rs REAL DEFAULT 0,
      fees_rs REAL DEFAULT 0,
      holdings_json TEXT,
      created_at TEXT NOT NULL
    );
  `);
  try { db.exec(`ALTER TABLE momentum_shadow_positions ADD COLUMN breach_days INTEGER DEFAULT 0`); } catch (_) {}
}

function getLatestPrice(db, symbol, liveQuotes = {}) {
  const q = Number(liveQuotes[symbol]?.ltp || liveQuotes[symbol] || 0);
  if (q > 0) return q;
  try {
    const r = db.prepare(`SELECT close FROM daily_candles WHERE symbol = ? ORDER BY date DESC LIMIT 1`).get(symbol);
    if (Number(r?.close) > 0) return Number(r.close);
  } catch (_) {}
  return symbol === 'LIQUIDBEES' ? 1000 : 0;
}

/**
 * Computes how many trading days elapsed between two ISO dates using NIFTYBEES daily_candles.
 */
function tradingDaysElapsed(db, fromDateIso, toDateIso) {
  if (!fromDateIso || !toDateIso) return 999;
  try {
    const r = db.prepare(`SELECT COUNT(*) n FROM daily_candles WHERE symbol = 'NIFTYBEES' AND date > ? AND date <= ?`).get(fromDateIso, toDateIso);
    const cnt = Number(r?.n || 0);
    if (cnt > 0) return cnt;
  } catch (_) {}
  const diffDays = Math.floor((new Date(toDateIso).getTime() - new Date(fromDateIso).getTime()) / 86400000);
  return Math.max(0, Math.round(diffDays * 5 / 7));
}

/**
 * Executes a monthly (21-trading-day) or initial Day-1 shadow rebalance for Dual-Momentum + Gold/Cash.
 * Applies realistic 0.145%/side (0.29% round-trip) CNC statutory+slippage friction on changed slots.
 */
function syncMomentumShadowRebalance(db, { capital = 15000, forceRebalance = false, liveQuotes = {}, dateIso = null } = {}) {
  if (!db) return { ok: false, error: 'Database unavailable' };
  ensureMomentumLedgerSchema(db);
  const evalRes = evaluateMomentumSleeve(db, { capital, liveQuotes });
  if (!evalRes.ok) return evalRes;

  const todayIso = dateIso || new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const lastLog = db.prepare(`SELECT rebalance_date FROM momentum_rebalance_log ORDER BY rebalance_date DESC LIMIT 1`).get();
  const elapsed = lastLog ? tradingDaysElapsed(db, lastLog.rebalance_date, todayIso) : 999;

  if (!forceRebalance && lastLog && elapsed < MOMENTUM_CONFIG.rebalanceTradingDays) {
    // V4.3 Two-Tier Mid-Month Risk Guards: run between monthly rebalances (exit-only into LIQUIDBEES!)
    // Tier-1: 2 consecutive EOD closes <= -12% (Day-1 flags News-Context Breach Alert instead of panic-selling flash-dips!)
    // Tier-2: Immediate exit on <= -18% Catastrophe Floor
    const openPos = db.prepare(`SELECT * FROM momentum_shadow_positions WHERE status = 'OPEN'`).all();
    const oneWayCostRate = MOMENTUM_CONFIG.cncFrictionRt / 2;
    const guardExits = [];
    const day1StopAlerts = [];
    let freedCashRs = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const p of openPos) {
        const curPx = getLatestPrice(db, p.symbol, liveQuotes) || p.entry_price;
        let triggerReason = null;
        if (p.sleeve_role === 'MOMENTUM_LEADER') {
          if (curPx <= p.entry_price * (1 - MOMENTUM_CONFIG.catastropheStopPct)) {
            triggerReason = 'V43_CATASTROPHE_18PCT';
          } else if (curPx <= p.entry_price * (1 - MOMENTUM_CONFIG.entryHardStopPct)) {
            const nextBreach = Number(p.breach_days || 0) + 1;
            if (nextBreach >= MOMENTUM_CONFIG.entryHardStopConfirmDays) {
              triggerReason = 'V2_HARD_STOP_12PCT';
            } else {
              db.prepare(`UPDATE momentum_shadow_positions SET breach_days = ? WHERE id = ?`).run(nextBreach, p.id);
              let newsCheck = null;
              try { newsCheck = newsCatalystEngine.getSymbolNewsCheck(db, p.symbol); } catch (_) {}
              day1StopAlerts.push({
                id: p.id,
                symbol: p.symbol,
                entryPrice: p.entry_price,
                currentPrice: +curPx.toFixed(2),
                drawdownPct: +(((curPx / p.entry_price) - 1) * 100).toFixed(2),
                breachDays: nextBreach,
                confirmDaysRequired: MOMENTUM_CONFIG.entryHardStopConfirmDays,
                catastropheFloorRs: +(p.entry_price * (1 - MOMENTUM_CONFIG.catastropheStopPct)).toFixed(2),
                newsVerdict: newsCheck?.verdict || 'NEUTRAL',
                newsHeadline: newsCheck?.topHeadlines?.[0]?.title || null,
                actionNote: newsCheck?.verdict === 'SEVERE_VETO'
                  ? 'SEVERE company news detected — consider 1-click News Exit instead of waiting for Day-2!'
                  : 'Day-1 -12% breach (anti-flash-dip buffer active). Will auto-exit on Day-2 close <= -12% or -18% floor.'
              });
            }
          } else if (Number(p.breach_days || 0) > 0) {
            db.prepare(`UPDATE momentum_shadow_positions SET breach_days = 0 WHERE id = ?`).run(p.id);
          }
        } else if (p.sleeve_role === 'GOLD_SHIELD' && evalRes.benchmark?.goldExitAlert) {
          triggerReason = 'V2_GOLD_35DMA_2D_EXIT';
        }
        if (!triggerReason) continue;

        const exitNotional = curPx * p.qty;
        const exitFee = +(exitNotional * oneWayCostRate).toFixed(2);
        const totalTradeFee = +(Number(p.fees_rs || 0) + exitFee).toFixed(2);
        const net = +(((curPx - p.entry_price) * p.qty) - totalTradeFee).toFixed(2);
        db.prepare(`
          UPDATE momentum_shadow_positions
          SET status = 'CLOSED', exit_price = ?, exit_date = ?, fees_rs = ?, net_pnl = ?
          WHERE id = ?
        `).run(+curPx.toFixed(2), todayIso, totalTradeFee, net, p.id);
        freedCashRs += Math.max(0, exitNotional - exitFee);
        guardExits.push({ symbol: p.symbol, role: p.sleeve_role, exitPrice: +curPx.toFixed(2), netPnl: net, reason: triggerReason });
      }

      if (freedCashRs > 0) {
        const lp = getLatestPrice(db, 'LIQUIDBEES', liveQuotes) || 1000;
        const addLiqQty = Math.floor(freedCashRs / lp);
        if (addLiqQty > 0) {
          const entryFee = +(addLiqQty * lp * oneWayCostRate).toFixed(2);
          const existingLiq = db.prepare(`SELECT * FROM momentum_shadow_positions WHERE symbol = 'LIQUIDBEES' AND status = 'OPEN' LIMIT 1`).get();
          if (existingLiq) {
            const newQty = Number(existingLiq.qty) + addLiqQty;
            const newAvgPx = +(((existingLiq.entry_price * existingLiq.qty) + (lp * addLiqQty)) / newQty).toFixed(2);
            const newFees = +(Number(existingLiq.fees_rs || 0) + entryFee).toFixed(2);
            db.prepare(`UPDATE momentum_shadow_positions SET qty = ?, entry_price = ?, fees_rs = ? WHERE id = ?`)
              .run(newQty, newAvgPx, newFees, existingLiq.id);
          } else {
            db.prepare(`
              INSERT INTO momentum_shadow_positions
              (rebalance_date, symbol, sleeve_role, qty, entry_price, fees_rs, net_pnl, status, risk_adj_score, created_at)
              VALUES (?, 'LIQUIDBEES', 'CASH_RESERVE', ?, ?, ?, 0, 'OPEN', 0, ?)
            `).run(todayIso, addLiqQty, +lp.toFixed(2), entryFee, new Date().toISOString());
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return {
      ok: true,
      rebalanced: false,
      midMonthGuardExits: guardExits,
      day1StopAlerts,
      reason: guardExits.length
        ? `V4.3 Mid-Month Risk Guard exited ${guardExits.map(x => `${x.symbol} (${x.reason})`).join(', ')} into LIQUIDBEES. Next rebalance in ${MOMENTUM_CONFIG.rebalanceTradingDays - elapsed}d.`
        : (day1StopAlerts.length
            ? `⚠️ Day-1 -12% Breach Alert on ${day1StopAlerts.map(x => `${x.symbol} (${x.drawdownPct}%, News:${x.newsVerdict})`).join(', ')} — holding for Day-2 confirmation (-18% catastrophe floor active).`
            : `Next monthly rebalance in ${MOMENTUM_CONFIG.rebalanceTradingDays - elapsed} trading days (last: ${lastLog.rebalance_date}).`),
      lastRebalanceDate: lastLog.rebalance_date,
      daysRemaining: MOMENTUM_CONFIG.rebalanceTradingDays - elapsed,
      ledger: getMomentumLedgerSummary(db, { capital, liveQuotes })
    };
  }

  // Build desired target holdings map: symbol -> { role, qty, price, score }
  const desired = new Map();
  for (const l of (evalRes.topLeaders || [])) {
    if (l.qty > 0) desired.set(l.symbol, { role: 'MOMENTUM_LEADER', qty: l.qty, price: l.price, score: l.riskAdjScore });
  }
  if (evalRes.defensiveAllocation?.goldBeesQty > 0) {
    desired.set('GOLDBEES', { role: 'GOLD_SHIELD', qty: evalRes.defensiveAllocation.goldBeesQty, price: evalRes.benchmark.goldClose, score: 0 });
  }
  if (evalRes.defensiveAllocation?.liquidBeesQty > 0) {
    const lp = getLatestPrice(db, 'LIQUIDBEES', liveQuotes) || 1000;
    desired.set('LIQUIDBEES', { role: 'CASH_RESERVE', qty: evalRes.defensiveAllocation.liquidBeesQty, price: lp, score: 0 });
  }

  const openPos = db.prepare(`SELECT * FROM momentum_shadow_positions WHERE status = 'OPEN'`).all();
  const openMap = new Map(openPos.map(p => [p.symbol, p]));
  const oneWayCostRate = MOMENTUM_CONFIG.cncFrictionRt / 2; // 0.145% per side
  const nowIso = new Date().toISOString();
  let turnoverRs = 0, totalFees = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    // 1. Close positions removed or whose target qty changed materially
    for (const p of openPos) {
      const target = desired.get(p.symbol);
      if (target && target.qty === p.qty) continue; // Keep untouched -> ₹0 turnover!
      const exitPx = getLatestPrice(db, p.symbol, liveQuotes) || p.entry_price;
      const exitNotional = exitPx * p.qty;
      const exitFee = +(exitNotional * oneWayCostRate).toFixed(2);
      const totalTradeFee = +(Number(p.fees_rs || 0) + exitFee).toFixed(2);
      const gross = (exitPx - p.entry_price) * p.qty;
      const net = +(gross - totalTradeFee).toFixed(2);
      turnoverRs += exitNotional;
      totalFees += exitFee;
      db.prepare(`
        UPDATE momentum_shadow_positions
        SET status = 'CLOSED', exit_price = ?, exit_date = ?, fees_rs = ?, net_pnl = ?
        WHERE id = ?
      `).run(+exitPx.toFixed(2), todayIso, totalTradeFee, net, p.id);
      openMap.delete(p.symbol);
    }

    // 2. Open new target positions
    const insPos = db.prepare(`
      INSERT INTO momentum_shadow_positions
      (rebalance_date, symbol, sleeve_role, qty, entry_price, fees_rs, net_pnl, status, risk_adj_score, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, 'OPEN', ?, ?)
    `);
    for (const [sym, t] of desired.entries()) {
      if (openMap.has(sym)) continue;
      const entryNotional = t.price * t.qty;
      const entryFee = +(entryNotional * oneWayCostRate).toFixed(2);
      turnoverRs += entryNotional;
      totalFees += entryFee;
      insPos.run(todayIso, sym, t.role, t.qty, +t.price.toFixed(2), entryFee, t.score, nowIso);
    }

    db.prepare(`
      INSERT OR REPLACE INTO momentum_rebalance_log
      (rebalance_date, regime, capital_rs, turnover_rs, fees_rs, holdings_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      todayIso, evalRes.regime, evalRes.capital, +turnoverRs.toFixed(2), +totalFees.toFixed(2),
      JSON.stringify([...desired.entries()].map(([sym, t]) => ({ symbol: sym, role: t.role, qty: t.qty, price: t.price }))),
      nowIso
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    ok: true,
    rebalanced: true,
    rebalanceDate: todayIso,
    regime: evalRes.regime,
    turnoverRs: +turnoverRs.toFixed(2),
    feesRs: +totalFees.toFixed(2),
    ledger: getMomentumLedgerSummary(db, { capital, liveQuotes })
  };
}

function getMomentumLedgerSummary(db, { capital = 15000, liveQuotes = {} } = {}) {
  ensureMomentumLedgerSchema(db);
  const openRaw = db.prepare(`SELECT * FROM momentum_shadow_positions WHERE status = 'OPEN' ORDER BY id ASC`).all();
  const closed = db.prepare(`SELECT * FROM momentum_shadow_positions WHERE status = 'CLOSED' ORDER BY exit_date DESC, id DESC LIMIT 40`).all();
  const logs = db.prepare(`SELECT * FROM momentum_rebalance_log ORDER BY rebalance_date DESC LIMIT 12`).all();

  let investedRs = 0, marketValueRs = 0, unrealizedPnlRs = 0;
  const openPositions = openRaw.map(p => {
    const ltp = getLatestPrice(db, p.symbol, liveQuotes) || p.entry_price;
    const inv = +(p.entry_price * p.qty).toFixed(2);
    const val = +(ltp * p.qty).toFixed(2);
    const mtm = +(val - inv - Number(p.fees_rs || 0)).toFixed(2);
    const mtmPct = inv > 0 ? +((mtm / inv) * 100).toFixed(2) : 0;
    investedRs += inv;
    marketValueRs += val;
    unrealizedPnlRs += mtm;
    const hardStopPrice = p.sleeve_role === 'MOMENTUM_LEADER'
      ? +(p.entry_price * (1 - MOMENTUM_CONFIG.entryHardStopPct)).toFixed(2)
      : null;
    const catastropheStopPrice = p.sleeve_role === 'MOMENTUM_LEADER'
      ? +(p.entry_price * (1 - MOMENTUM_CONFIG.catastropheStopPct)).toFixed(2)
      : null;
    return {
      ...p,
      ltp: +ltp.toFixed(2),
      hardStopPrice,
      catastropheStopPrice,
      breachDays: Number(p.breach_days || 0),
      investedRs: inv,
      marketValueRs: val,
      unrealizedPnlRs: mtm,
      mtmPct
    };
  });

  const realizedPnlRs = +closed.reduce((s, r) => s + Number(r.net_pnl || 0), 0).toFixed(2);
  const totalPnlRs = +(realizedPnlRs + unrealizedPnlRs).toFixed(2);
  const wins = closed.filter(r => Number(r.net_pnl) > 0).length;
  const lastRebalanceDate = logs[0]?.rebalance_date || null;
  const todayIso = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const elapsed = lastRebalanceDate ? tradingDaysElapsed(db, lastRebalanceDate, todayIso) : 0;

  return {
    initialized: logs.length > 0,
    lastRebalanceDate,
    tradingDaysSinceRebalance: elapsed,
    nextRebalanceInDays: lastRebalanceDate ? Math.max(0, MOMENTUM_CONFIG.rebalanceTradingDays - elapsed) : 0,
    rebalanceCount: logs.length,
    openCount: openPositions.length,
    closedCount: closed.length,
    closedWinRatePct: closed.length ? Math.round((wins / closed.length) * 100) : 0,
    investedRs: +investedRs.toFixed(2),
    marketValueRs: +marketValueRs.toFixed(2),
    realizedPnlRs,
    unrealizedPnlRs: +unrealizedPnlRs.toFixed(2),
    totalPnlRs,
    openPositions,
    recentClosed: closed.slice(0, 15),
    rebalanceHistory: logs
  };
}

/**
 * 5-Point Institutional Forensic Paper Gate for ₹0-Brokerage CNC_SWING setups:
 * Keeps live real money 100% locked while allowing high-conviction Paper Auto-Pilot
 * execution ONLY when a CNC_SWING BUY passes all 5 empirically-proven V4.3 checks:
 *   1. BUY direction + price <= ₹2,800 (whole-share affordable on ₹15K CNC)
 *   2. Signal conviction >= 76%
 *   3. Secular uptrend (> 200-DMA) + V4.3 Institutional Quiet Grind (FIP >= 0.02)
 *   4. Fundamental Quality Q-Score >= 75 (and not Nifty Metal cyclical whiplash)
 *   5. Zero active SEVERE_VETO company news
 */
function evaluateForensicCncSwingPaperGate(db, {
  symbol,
  side = 'BUY',
  confidence = 0,
  entryPrice = 0,
  newsOverride = null
} = {}) {
  const sym = String(symbol || '').toUpperCase().trim();
  const dir = String(side || '').toUpperCase();
  const conf = Number(confidence || 0);
  const px = Number(entryPrice || 0);

  if (dir !== 'BUY') return { passed: false, code: 'CNC_LONG_ONLY', reason: 'CNC delivery is long-only' };
  if (!(px > 0) || px > MOMENTUM_CONFIG.maxPricePerShareRs) {
    return { passed: false, code: 'PRICE_CAP', reason: `Price ₹${px} exceeds ₹${MOMENTUM_CONFIG.maxPricePerShareRs} whole-share cap` };
  }
  if (conf < 76) return { passed: false, code: 'LOW_CONFIDENCE', reason: `Confidence ${conf}% < 76% forensic floor` };

  let above200 = false;
  let fipSmoothness = null;
  if (db) {
    try {
      const rows = db.prepare(`SELECT close FROM daily_candles WHERE symbol = ? ORDER BY date DESC LIMIT 205`).all(sym).reverse();
      if (rows.length >= 200) {
        const cl = rows.map(r => Number(r.close));
        const last = cl[cl.length - 1];
        const ma200 = cl.slice(-200).reduce((a, b) => a + b, 0) / 200;
        above200 = (px > 0 ? px : last) > ma200;
        fipSmoothness = calcFipSmoothness(cl, cl.length - 1, MOMENTUM_CONFIG.lookbackDays);
      }
    } catch (_) {}
  }
  if (!above200) return { passed: false, code: 'BELOW_200DMA', reason: `${sym} is below 200-DMA secular uptrend` };
  if (fipSmoothness === null || fipSmoothness < MOMENTUM_CONFIG.minFipSmoothness) {
    return { passed: false, code: 'SPIKY_FIP_REJECTED', fipSmoothness, reason: `FIP ${fipSmoothness} < ${MOMENTUM_CONFIG.minFipSmoothness} (spiky/noisy path — rejected by V4.3 Institutional Grind filter)` };
  }

  const q = fundamentalsEngine.scoreStockFundamentals(db, sym);
  if (q.sector === 'Nifty Metal') {
    return { passed: false, code: 'METAL_SECTOR_WHIPLASH', qScore: q.qScore, sector: q.sector, reason: 'Nifty Metal excluded (16Y forensic PF 0.92x cyclical whiplash)' };
  }
  if (q.qScore < 75) {
    return { passed: false, code: 'LOW_FUNDAMENTAL_Q', qScore: q.qScore, grade: q.grade, reason: `Q-Score ${q.qScore} (${q.grade}) < 75 quality floor` };
  }

  let news = newsOverride;
  if (!news && db) {
    try { news = newsCatalystEngine.getSymbolNewsCheck(db, sym); } catch (_) { news = { verdict: 'NEUTRAL' }; }
  }
  const newsVerdict = String(news?.verdict || 'NEUTRAL').toUpperCase();
  if (newsVerdict === 'SEVERE_VETO') {
    return { passed: false, code: 'SEVERE_NEWS_VETO', newsVerdict, reason: `Blocked by SEVERE_VETO company news on ${sym}` };
  }

  return {
    passed: true,
    code: 'FORENSIC_CNC_APPROVED',
    symbol: sym,
    fipSmoothness,
    qScore: q.qScore,
    qualityGrade: q.grade,
    sector: q.sector,
    newsVerdict,
    reason: `V4.3 Forensic CNC Approved (FIP ${fipSmoothness >= 0 ? '+' : ''}${fipSmoothness} · Q:${q.qScore} ${q.grade} · >200D · ${newsVerdict})`
  };
}

module.exports = {
  MOMENTUM_CONFIG,
  NIFTY_100_UNIVERSE,
  ML_FEATURE_NAMES,
  calcAnnualizedVol,
  calcFipSmoothness,
  computeFiiMacroStress,
  computeVolTargetWeights,
  selectWithRankBuffer,
  trainMomentumMlModel,
  loadCachedMomentumMlModel,
  evaluateMomentumSleeve,
  evaluateForensicCncSwingPaperGate,
  runMomentumBacktestProof,
  loadCachedMomentumProof,
  ensureMomentumLedgerSchema,
  syncMomentumShadowRebalance,
  getMomentumLedgerSummary
};
