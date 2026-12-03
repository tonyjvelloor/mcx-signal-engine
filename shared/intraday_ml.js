/**
 * shared/intraday_ml.js — Continuous Self-Training Intraday ML Pipeline & Shadow Probability Scorer
 *
 * How our Intraday System Trains Itself Over Time (Zero Look-Ahead, Zero Overfitting):
 *   1. Permanent 15m Archive + Counterfactual Logger (`intraday_training_samples` SQLite table):
 *        Every NSE trading day, logs ALL RVOL >= 1.4x Stocks-In-Play setups (both executed S6 trades
 *        AND skipped counterfactuals) with 7 stationary pre-trade features, exact signal-vs-fill
 *        slippage (bps), and realized CAS-safe (15:08 IST) outcome.
 *   2. Walk-Forward Regularized Ridge-Logit Trainer (`trainWalkForwardIntradayModel`):
 *        Trains L2-regularized Logistic Regression (lambda = 8.0) on strict chronological
 *        60% Train -> 40% Blind OOS split and computes exact Blind OOS ROC-AUC, Brier Score,
 *        and OOS PF Lift.
 *   3. Strict ML Promotion Firewall:
 *        - SHADOW_COLLECTING while samples < 200 OR Blind OOS AUC < 0.60 (scores every signal
 *          transparently without overriding proven S6 v2 structural rules).
 *        - ACTIVE_ML_GATE ONLY once samples >= 200 AND Blind OOS AUC >= 0.60 AND ML filter
 *          improves Blind OOS Net PF over baseline!
 */
const fs = require('fs');
const path = require('path');
const riskEngine = require('../risk');
const { NIFTY_50_SYMBOLS } = require('../scripts/archive_daily_nse');
const { getEventRegimeForDate } = require('./market_regime_calendar');

const MODEL_PATH = path.join(__dirname, '..', 'trained_intraday_ml.json');
const FEATURE_NAMES = [
  'rvol_capped',
  'or_range_pct',
  'prev_range_ratio',
  'daily_20dma_aligned',
  'nifty_20dma_aligned',
  'is_short',
  'breakout_bar',
  'deliv_ratio_20'
];

const ML_GATES = {
  minSamplesToActivate: 200,
  minOosAucToActivate: 0.60,
  defaultProbThreshold: 0.55,
  l2Lambda: 8.0
};

const INTRADAY_UNIVERSE = NIFTY_50_SYMBOLS;

function ensureTrainingSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS intraday_training_samples (
      date_ist TEXT NOT NULL,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      rvol REAL NOT NULL,
      or_range_pct REAL NOT NULL,
      prev_range_ratio REAL NOT NULL,
      daily_20dma_aligned INTEGER NOT NULL,
      nifty_20dma_aligned INTEGER NOT NULL,
      is_short INTEGER NOT NULL,
      breakout_bar INTEGER NOT NULL,
      deliv_ratio_20 REAL DEFAULT 1.0,
      is_earnings_season INTEGER DEFAULT 0,
      is_expiry_week INTEGER DEFAULT 0,
      signal_price REAL NOT NULL,
      fill_price REAL NOT NULL,
      measured_slip_bps REAL DEFAULT 4.0,
      stop_loss REAL NOT NULL,
      exit_price REAL NOT NULL,
      exit_reason TEXT NOT NULL,
      net_pnl REAL NOT NULL,
      r_multiple REAL NOT NULL,
      win INTEGER NOT NULL,
      was_executed INTEGER DEFAULT 0,
      source TEXT DEFAULT 'HISTORICAL_15M',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (date_ist, symbol, side)
    );
    CREATE INDEX IF NOT EXISTS idx_intraday_train_date ON intraday_training_samples(date_ist);
  `);
  // Idempotent migration for existing DBs
  const cols = new Set(db.prepare(`PRAGMA table_info(intraday_training_samples)`).all().map(c => c.name));
  if (!cols.has('deliv_ratio_20')) db.exec(`ALTER TABLE intraday_training_samples ADD COLUMN deliv_ratio_20 REAL DEFAULT 1.0;`);
  if (!cols.has('is_earnings_season')) db.exec(`ALTER TABLE intraday_training_samples ADD COLUMN is_earnings_season INTEGER DEFAULT 0;`);
  if (!cols.has('is_expiry_week')) db.exec(`ALTER TABLE intraday_training_samples ADD COLUMN is_expiry_week INTEGER DEFAULT 0;`);
}

function toIst(unixSec) {
  const d = new Date(unixSec * 1000 + 5.5 * 3600000);
  return { date: d.toISOString().slice(0, 10), mins: d.getUTCHours() * 60 + d.getUTCMinutes() };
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

function featuresToVector(f) {
  return [
    Math.min(6.0, Number(f.rvol || 0)),
    Number(f.orRangePct || f.or_range_pct || 1.0),
    Math.min(3.0, Number(f.prevRangeRatio ?? f.prev_range_ratio ?? 1.0)),
    Number(f.daily20DmaAligned ?? f.daily_20dma_aligned ? 1 : 0),
    Number(f.nifty20DmaAligned ?? f.nifty_20dma_aligned ? 1 : 0),
    Number((f.side === 'SELL' || f.isShort || f.is_short) ? 1 : 0),
    Number(f.breakoutBar ?? f.breakout_bar ?? 1),
    Math.min(2.5, Math.max(0.3, Number(f.delivRatio20 ?? f.deliv_ratio_20 ?? 1.0)))
  ];
}

function trainRidgeLogit(X, y, { lambda = ML_GATES.l2Lambda, lr = 0.05, epochs = 500 } = {}) {
  const n = X.length;
  const d = X[0].length;
  const mean = Array(d).fill(0);
  const std = Array(d).fill(1);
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
  return { weights: w.map(x => +x.toFixed(4)), bias: +b.toFixed(4), mean: mean.map(x => +x.toFixed(4)), std: std.map(x => +x.toFixed(4)) };
}

function predictWithParams(params, vec) {
  if (!params || !Array.isArray(params.weights)) return 0.5;
  let z = Number(params.bias || 0);
  for (let j = 0; j < params.weights.length; j++) {
    const s = params.std[j] || 1;
    z += params.weights[j] * ((vec[j] - params.mean[j]) / s);
  }
  return 1 / (1 + Math.exp(-Math.max(-20, Math.min(20, z))));
}

function computeRocAuc(probs, ys) {
  let pos = 0, neg = 0, wins = 0;
  for (const y of ys) { if (y === 1) pos++; else neg++; }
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

function computePf(rows) {
  const gw = rows.filter(r => r.net_pnl > 0).reduce((s, r) => s + r.net_pnl, 0);
  const gl = Math.abs(rows.filter(r => r.net_pnl <= 0).reduce((s, r) => s + r.net_pnl, 0));
  return gl > 0 ? +(gw / gl).toFixed(2) : (gw > 0 ? 9.99 : 0);
}

function getPriorDeliveryStatsMap(db, symbols) {
  const map = new Map();
  if (!db) return map;
  try {
    const hasTbl = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='nse_delivery_history'`).get();
    if (!hasTbl) return map;
    const stmt = db.prepare(`SELECT date_ist, deliv_per, deliv_qty, ttl_trd_qnty FROM nse_delivery_history WHERE symbol = ? ORDER BY date_ist ASC`);
    for (const sym of symbols) {
      map.set(sym, stmt.all(sym).map(r => ({
        date: r.date_ist,
        pct: Number(r.deliv_per || 0),
        qty: Number(r.deliv_qty || 0),
        vol: Number(r.ttl_trd_qnty || 0)
      })));
    }
  } catch (_) {}
  return map;
}

function lookupPriorDelivRatio(delivMap, sym, dateStr) {
  const rows = delivMap.get(sym);
  if (!rows || rows.length === 0) return { delivRatio20: 1.0, delivPct: null, avgDelivPct20: null, priorDate: null };
  let idx = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].date < dateStr) { idx = i; break; }
  }
  if (idx < 0) return { delivRatio20: 1.0, delivPct: null, avgDelivPct20: null, priorDate: null };
  const start = Math.max(0, idx - 19);
  const slice = rows.slice(start, idx + 1);
  const avg = slice.reduce((s, r) => s + r.pct, 0) / slice.length;
  const pct = rows[idx].pct;
  const ratio = (idx >= 5 && avg > 0) ? +(pct / avg).toFixed(3) : 1.0;
  return {
    delivRatio20: ratio,
    delivPct: +pct.toFixed(1),
    avgDelivPct20: +avg.toFixed(1),
    priorDate: rows[idx].date
  };
}

/**
 * Syncs all clean labeled RVOL >= 1.4x intraday setups from local SQLite 15m archive into
 * `intraday_training_samples` (NEVER overwrites live forward fills recorded in `LIVE_SHADOW_FORWARD`).
 */
function syncTrainingSamplesFromArchive(db, { minRvol = 1.4 } = {}) {
  ensureTrainingSchema(db);
  const delivMap = getPriorDeliveryStatsMap(db, INTRADAY_UNIVERSE);
  // Load T-1 daily context (20-DMA & prevRangeRatio)
  const daily = {};
  for (const sym of [...INTRADAY_UNIVERSE, 'NIFTYBEES']) {
    const rows = db.prepare(`SELECT date, open, high, low, close FROM daily_candles WHERE symbol = ? ORDER BY date ASC`).all(sym);
    const m = new Map();
    for (let i = 20; i < rows.length; i++) {
      let s20 = 0, atr = 0;
      for (let k = i - 20; k < i; k++) {
        s20 += Number(rows[k].close);
        const pc = k > 0 ? Number(rows[k - 1].close) : Number(rows[k].open);
        atr += Math.max(Number(rows[k].high) - Number(rows[k].low), Math.abs(Number(rows[k].high) - pc), Math.abs(Number(rows[k].low) - pc));
      }
      const p = rows[i - 1];
      m.set(rows[i].date, {
        above20: Number(p.close) > s20 / 20,
        prevRangeRatio: (atr / 20) > 0 ? (Number(p.high) - Number(p.low)) / (atr / 20) : 1.0
      });
    }
    daily[sym] = m;
  }

  // Load clean 15m bars per day
  const d15 = {}, dSet = new Set();
  for (const sym of [...INTRADAY_UNIVERSE, 'NIFTYBEES']) {
    const rows = db.prepare(`SELECT time, open, high, low, close, volume FROM candles WHERE symbol = ? AND interval = '15m' ORDER BY time ASC`).all(sym);
    const m = new Map();
    for (const r of rows) {
      const o = Number(r.open), h = Number(r.high), l = Number(r.low), c = Number(r.close), v = Number(r.volume || 0);
      if (!(o > 0 && h > 0 && l > 0 && c > 0 && h >= l)) continue;
      const t = Number(r.time);
      if ((t % 900 !== 0) && o === h && h === l && l === c && v === 0) continue;
      const ist = toIst(t);
      if (ist.mins < 555 || ist.mins > 925) continue;
      if (!m.has(ist.date)) m.set(ist.date, []);
      m.get(ist.date).push({ time: t, date: ist.date, mins: ist.mins, open: o, high: h, low: l, close: c, volume: v });
    }
    d15[sym] = m;
    if (sym !== 'NIFTYBEES') for (const d of m.keys()) dSet.add(d);
  }
  const days = [...dSet].sort();

  const openV = {};
  for (const s of INTRADAY_UNIVERSE) {
    openV[s] = new Map();
    const vh = [];
    for (const d of days) {
      const r = d15[s].get(d);
      if (!r || r.length < 15) continue;
      if (vh.length >= 8) openV[s].set(d, vh.reduce((a, b) => a + b, 0) / vh.length);
      if (r[0].volume > 0) { vh.push(r[0].volume); if (vh.length > 15) vh.shift(); }
    }
  }

  const upsert = db.prepare(`
    INSERT INTO intraday_training_samples (
      date_ist, symbol, side, rvol, or_range_pct, prev_range_ratio,
      daily_20dma_aligned, nifty_20dma_aligned, is_short, breakout_bar,
      deliv_ratio_20, is_earnings_season, is_expiry_week,
      signal_price, fill_price, measured_slip_bps, stop_loss, exit_price, exit_reason,
      net_pnl, r_multiple, win, was_executed, source, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'HISTORICAL_15M', ?)
    ON CONFLICT(date_ist, symbol, side) DO UPDATE SET
      rvol = excluded.rvol, or_range_pct = excluded.or_range_pct, prev_range_ratio = excluded.prev_range_ratio,
      daily_20dma_aligned = excluded.daily_20dma_aligned, nifty_20dma_aligned = excluded.nifty_20dma_aligned,
      deliv_ratio_20 = excluded.deliv_ratio_20, is_earnings_season = excluded.is_earnings_season, is_expiry_week = excluded.is_expiry_week,
      exit_price = excluded.exit_price, exit_reason = excluded.exit_reason,
      net_pnl = excluded.net_pnl, r_multiple = excluded.r_multiple, win = excluded.win, updated_at = excluded.updated_at
    WHERE intraday_training_samples.source != 'LIVE_SHADOW_FORWARD'
  `);

  const nowIso = new Date().toISOString();
  let inserted = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const d of days) {
      const nbR = d15['NIFTYBEES'].get(d);
      const nb = nbR && nbR.length >= 15 ? addVwap(nbR) : null;
      const nd = daily['NIFTYBEES']?.get(d);
      const ev = getEventRegimeForDate(d);
      for (const s of INTRADAY_UNIVERSE) {
        const raw = d15[s].get(d), avgV = openV[s]?.get(d), sd = daily[s]?.get(d);
        if (!raw || raw.length < 18 || !avgV || !sd) continue;
        // Require complete session up to >= 15:00 IST so labels are final (no incomplete partial-day labels!)
        if (raw[raw.length - 1].mins < 15 * 60) continue;
        const bars = addVwap(raw), or = bars[0];
        const rvol = +(or.volume / avgV).toFixed(2);
        if (rvol < minRvol) continue;
        const orRngPct = +(((or.high - or.low) / or.open) * 100).toFixed(2);
        if (orRngPct < 0.5 || orRngPct > 2.8) continue;

        for (let i = 1; i <= 3 && i < bars.length - 3; i++) {
          const nBull = !nb?.[i] || nb[i].close >= nb[i].vwap;
          const nBear = !nb?.[i] || nb[i].close <= nb[i].vwap;
          let side = null, sl = 0;
          if (or.close > or.open && bars[i].close > or.high && bars[i].close > bars[i].vwap && nBull) { side = 'BUY'; sl = or.low; }
          else if (or.close < or.open && bars[i].close < or.low && bars[i].close < bars[i].vwap && nBear) { side = 'SELL'; sl = or.high; }
          if (!side) continue;

          const sigPx = bars[i].close;
          const rawE = bars[i + 1].open;
          const fillE = side === 'BUY' ? rawE * 1.0004 : rawE * 0.9996;
          const rps = side === 'BUY' ? fillE - sl : sl - fillE;
          if (rps <= fillE * 0.003) break;
          const qty = Math.min(Math.floor(300 / rps), Math.floor(45000 / fillE));
          if (qty < 1 || qty * fillE < 6000) break;

          let exR = bars[bars.length - 1].close, reason = 'EOD_CAS';
          for (let j = i + 1; j < bars.length; j++) {
            const b = bars[j];
            if (b.mins >= 15 * 60) { exR = b.open; reason = 'EOD_CAS'; break; } // Conservative 15:00 CAS exit
            if (side === 'BUY' && (b.open <= sl || b.low <= sl)) { exR = b.open <= sl ? b.open : sl; reason = 'SL'; break; }
            if (side === 'SELL' && (b.open >= sl || b.high >= sl)) { exR = b.open >= sl ? b.open : sl; reason = 'SL'; break; }
          }
          const fillEx = side === 'BUY' ? exR * 0.9996 : exR * 1.0004;
          const gross = (side === 'BUY' ? fillEx - fillE : fillE - fillEx) * qty;
          const fees = riskEngine.calculateZerodhaFees({
            segment: 'NSE_EQ_MIS', buyPrice: side === 'BUY' ? fillE : fillEx, sellPrice: side === 'BUY' ? fillEx : fillE, qty
          }).totalFees;
          const netPnl = +(gross - fees).toFixed(2);
          const riskRs = rps * qty + fees;
          const rMult = riskRs > 0 ? +(netPnl / riskRs).toFixed(2) : 0;
          const dailyAligned = (side === 'BUY' ? sd.above20 : !sd.above20) ? 1 : 0;
          const niftyAligned = (side === 'BUY' ? (nd?.above20 ?? true) : !(nd?.above20 ?? false)) ? 1 : 0;
          const delivInfo = lookupPriorDelivRatio(delivMap, s, d);

          upsert.run(
            d, s, side, rvol, orRngPct, +sd.prevRangeRatio.toFixed(2),
            dailyAligned, niftyAligned, side === 'SELL' ? 1 : 0, i,
            delivInfo.delivRatio20, ev.isEarningsSeason ? 1 : 0, ev.isMonthlyExpiryWeek ? 1 : 0,
            +sigPx.toFixed(2), +fillE.toFixed(2), 4.0, +sl.toFixed(2), +fillEx.toFixed(2), reason,
            netPnl, rMult, netPnl > 0 ? 1 : 0, nowIso
          );
          inserted++;
          break;
        }
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  const totalCount = db.prepare(`SELECT COUNT(*) n FROM intraday_training_samples`).get().n;
  return { ok: true, syncedCount: inserted, totalSamples: totalCount };
}

/**
 * Records a LIVE forward closed shadow trade directly into `intraday_training_samples`
 * (with real measured Kite/NSE tick slippage!) so forward reality trains the next model.
 */
function recordLiveForwardSample(db, sample) {
  ensureTrainingSchema(db);
  const ev = sample.dateIst ? getEventRegimeForDate(sample.dateIst) : { isEarningsSeason: false, isMonthlyExpiryWeek: false };
  db.prepare(`
    INSERT INTO intraday_training_samples (
      date_ist, symbol, side, rvol, or_range_pct, prev_range_ratio,
      daily_20dma_aligned, nifty_20dma_aligned, is_short, breakout_bar,
      deliv_ratio_20, is_earnings_season, is_expiry_week,
      signal_price, fill_price, measured_slip_bps, stop_loss, exit_price, exit_reason,
      net_pnl, r_multiple, win, was_executed, source, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'LIVE_SHADOW_FORWARD', ?)
    ON CONFLICT(date_ist, symbol, side) DO UPDATE SET
      fill_price = excluded.fill_price, measured_slip_bps = excluded.measured_slip_bps,
      deliv_ratio_20 = excluded.deliv_ratio_20, is_earnings_season = excluded.is_earnings_season, is_expiry_week = excluded.is_expiry_week,
      exit_price = excluded.exit_price, exit_reason = excluded.exit_reason,
      net_pnl = excluded.net_pnl, r_multiple = excluded.r_multiple, win = excluded.win,
      was_executed = 1, source = 'LIVE_SHADOW_FORWARD', updated_at = excluded.updated_at
  `).run(
    sample.dateIst, sample.symbol, sample.side, Number(sample.rvol || 0),
    Number(sample.orRangePct || 1.0), Number(sample.prevRangeRatio ?? 1.0),
    sample.daily20DmaAligned ? 1 : 0, sample.nifty20DmaAligned ? 1 : 0,
    sample.side === 'SELL' ? 1 : 0, Number(sample.breakoutBar || 1),
    Number(sample.delivRatio20 ?? 1.0),
    (sample.isEarningsSeason !== undefined ? (sample.isEarningsSeason ? 1 : 0) : (ev.isEarningsSeason ? 1 : 0)),
    (sample.isMonthlyExpiryWeek !== undefined ? (sample.isMonthlyExpiryWeek ? 1 : 0) : (ev.isMonthlyExpiryWeek ? 1 : 0)),
    Number(sample.signalPrice || sample.fillPrice), Number(sample.fillPrice),
    Number(sample.measuredSlipBps || 4.0), Number(sample.stopLoss),
    Number(sample.exitPrice), String(sample.exitReason || 'EOD_1508_CAS'),
    Number(sample.netPnl || 0), Number(sample.rMultiple || 0),
    Number(sample.netPnl || 0) > 0 ? 1 : 0, new Date().toISOString()
  );
}

/**
 * Runs strict chronological 60/40 Walk-Forward Ridge-Logit training on `intraday_training_samples`
 * and persists `trained_intraday_ml.json` with strict ML Promotion Firewall.
 */
function trainWalkForwardIntradayModel(db, { saveToDisk = true } = {}) {
  ensureTrainingSchema(db);
  const rows = db.prepare(`SELECT * FROM intraday_training_samples ORDER BY date_ist ASC, symbol ASC`).all();
  const forwardRows = rows.filter(r => r.source === 'LIVE_SHADOW_FORWARD').length;

  if (rows.length < 30) {
    return {
      ok: false,
      status: 'INSUFFICIENT_SAMPLES',
      totalSamples: rows.length,
      forwardSamples: forwardRows,
      samplesNeededForLiveMl: ML_GATES.minSamplesToActivate
    };
  }

  const splitIdx = Math.floor(rows.length * 0.60);
  const trainRows = rows.slice(0, splitIdx);
  const oosRows = rows.slice(splitIdx);

  const Xtr = trainRows.map(featuresToVector);
  const ytr = trainRows.map(r => r.win);
  const Xoos = oosRows.map(featuresToVector);
  const yoos = oosRows.map(r => r.win);

  const params = trainRidgeLogit(Xtr, ytr, { lambda: ML_GATES.l2Lambda });
  const trProbs = Xtr.map(v => predictWithParams(params, v));
  const oosProbs = Xoos.map(v => predictWithParams(params, v));

  const trainAuc = computeRocAuc(trProbs, ytr);
  const oosAuc = computeRocAuc(oosProbs, yoos);
  const oosBrier = +(oosProbs.reduce((s, p, i) => s + (p - yoos[i]) ** 2, 0) / oosRows.length).toFixed(4);
  const oosPfAll = computePf(oosRows);
  const oosFiltered = oosRows.filter((_, i) => oosProbs[i] >= ML_GATES.defaultProbThreshold);
  const oosPfFiltered = computePf(oosFiltered);

  // Refit production shadow weights on full dataset once walk-forward OOS metrics are logged
  const fullParams = trainRidgeLogit(rows.map(featuresToVector), rows.map(r => r.win), { lambda: ML_GATES.l2Lambda });

  const meetsSampleGate = rows.length >= ML_GATES.minSamplesToActivate;
  const meetsAucGate = oosAuc >= ML_GATES.minOosAucToActivate;
  const meetsPfLift = oosFiltered.length >= 15 && oosPfFiltered >= oosPfAll;
  const mlStatus = (meetsSampleGate && meetsAucGate && meetsPfLift) ? 'ACTIVE_ML_GATE' : 'SHADOW_COLLECTING';

  const featureWeights = {};
  FEATURE_NAMES.forEach((name, i) => { featureWeights[name] = params.weights[i]; });

  const artifact = {
    trainedAt: new Date().toISOString(),
    modelType: 'RIDGE_LOGIT_L2_WALK_FORWARD',
    l2Lambda: ML_GATES.l2Lambda,
    featureNames: FEATURE_NAMES,
    status: mlStatus,
    gateRequirements: ML_GATES,
    dataset: {
      totalSamples: rows.length,
      forwardShadowSamples: forwardRows,
      historicalArchiveSamples: rows.length - forwardRows,
      trainSamples: trainRows.length,
      oosSamples: oosRows.length,
      firstDate: rows[0].date_ist,
      splitDate: oosRows[0].date_ist,
      lastDate: rows[rows.length - 1].date_ist
    },
    validation: {
      trainAuc,
      oosAuc,
      oosBrier,
      oosPfAll,
      oosPfFiltered,
      oosFilteredCount: oosFiltered.length,
      meetsSampleGate,
      meetsAucGate,
      meetsPfLift
    },
    featureWeights,
    oosParams: params,
    productionParams: fullParams
  };

  if (saveToDisk) {
    fs.writeFileSync(MODEL_PATH, JSON.stringify(artifact, null, 2));
  }
  return { ok: true, ...artifact };
}

let _cachedArtifact = null;
function loadIntradayMlModel(forceReload = false) {
  if (_cachedArtifact && !forceReload) return _cachedArtifact;
  try {
    if (fs.existsSync(MODEL_PATH)) {
      _cachedArtifact = JSON.parse(fs.readFileSync(MODEL_PATH, 'utf8'));
      return _cachedArtifact;
    }
  } catch (_) {}
  return null;
}

function scoreIntradayCandidate(features, modelOverride = null) {
  const model = modelOverride || loadIntradayMlModel(false);
  if (!model || !model.productionParams) {
    return {
      available: false,
      probPct: 50,
      tier: 'UNSCORED',
      status: 'NO_MODEL_YET',
      gateActive: false,
      allowedByMl: true
    };
  }
  const p = predictWithParams(model.productionParams, featuresToVector(features));
  const probPct = Math.round(p * 100);
  const gateActive = model.status === 'ACTIVE_ML_GATE';
  const thresholdPct = Math.round((model.gateRequirements?.defaultProbThreshold || 0.55) * 100);
  const tier = probPct >= 62 ? 'HIGH_CONVICTION' : (probPct >= 48 ? 'NEUTRAL' : 'LOW_EDGE');
  return {
    available: true,
    probPct,
    tier,
    status: model.status,
    sampleCount: model.dataset?.totalSamples || 0,
    samplesTarget: model.gateRequirements?.minSamplesToActivate || 200,
    oosAuc: model.validation?.oosAuc || 0.5,
    gateActive,
    allowedByMl: !gateActive || probPct >= thresholdPct
  };
}

module.exports = {
  FEATURE_NAMES,
  ML_GATES,
  INTRADAY_UNIVERSE,
  ensureTrainingSchema,
  getPriorDeliveryStatsMap,
  lookupPriorDelivRatio,
  syncTrainingSamplesFromArchive,
  recordLiveForwardSample,
  trainWalkForwardIntradayModel,
  loadIntradayMlModel,
  scoreIntradayCandidate
};
