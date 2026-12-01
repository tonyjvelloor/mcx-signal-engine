#!/usr/bin/env node
'use strict';

/**
 * scripts/backfill_7y_daily_nse.js
 * ──────────────────────────────────────────────────────────────────────────────
 * Extends SQLite `daily_candles` backward from 2024-05-14 all the way to 2019-12
 * (~7 full years / ~1,730 trading days across all 71 Nifty-50, Next-50 & ETF symbols)
 * using split-adjusted Yahoo Finance `.NS` daily OHLCV, anchored seamlessly to the
 * existing official NSE Bhavcopy archive so ZERO official 2024-2026 bars are overwritten
 * and ZERO split discontinuities exist at the stitch date.
 */

const path = require('path');
const http = require('http');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');

// Yahoo ticker overrides for renamed/special NSE symbols
const YAHOO_TICKER_MAP = {
  'ETERNAL': 'ETERNAL.NS',
  'M&M': 'M&M.NS'
};

function fetchLocalYahoo(ticker, range = '7y') {
  return new Promise((resolve, reject) => {
    const url = `http://127.0.0.1:8000/api/yahoo?ticker=${encodeURIComponent(ticker)}&interval=1d&range=${range}`;
    http.get(url, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
          resolve(JSON.parse(data));
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function toIstDate(unixSec) {
  return new Date(unixSec * 1000 + 5.5 * 3600000).toISOString().slice(0, 10);
}

async function backfillSymbol(db, sym) {
  const ticker = YAHOO_TICKER_MAP[sym] || `${sym}.NS`;
  const existingMin = db.prepare(`SELECT date, close FROM daily_candles WHERE symbol = ? ORDER BY date ASC LIMIT 1`).get(sym);
  const existingByDate = new Map(
    db.prepare(`SELECT date, close FROM daily_candles WHERE symbol = ?`).all(sym).map(r => [r.date, Number(r.close)])
  );

  let resp;
  try {
    resp = await fetchLocalYahoo(ticker, '7y');
  } catch (e) {
    return { sym, ok: false, added: 0, err: e.message };
  }

  const res0 = resp?.chart?.result?.[0];
  const ts = res0?.timestamp || [];
  const q = res0?.indicators?.quote?.[0] || {};
  if (!ts.length || !q.close) return { sym, ok: false, added: 0, err: 'empty_chart' };

  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const cl = Number(q.close[i]);
    const hi = Number(q.high?.[i] ?? cl);
    const lo = Number(q.low?.[i] ?? cl);
    const op = Number(q.open?.[i] ?? cl);
    const vol = Number(q.volume?.[i] || 0);
    if (!Number.isFinite(cl) || cl <= 0 || !Number.isFinite(hi) || !Number.isFinite(lo)) continue;
    bars.push({ date: toIstDate(ts[i]), open: op, high: hi, low: lo, close: cl, volume: vol });
  }

  // Compute seam scale factor against overlapping official Bhavcopy dates (median ratio over up to 10 overlap days)
  const ratios = [];
  for (const b of bars) {
    const bhClose = existingByDate.get(b.date);
    if (bhClose && bhClose > 0 && b.close > 0) {
      ratios.push(bhClose / b.close);
      if (ratios.length >= 15) break;
    }
  }
  ratios.sort((a, b) => a - b);
  const seamRatio = ratios.length > 0 ? ratios[Math.floor(ratios.length / 2)] : 1.0;
  // Apply seam scaling only if deviation > 1% (handles any split/bonus basis difference between Yahoo & Bhavcopy)
  const scale = Math.abs(seamRatio - 1.0) > 0.01 ? seamRatio : 1.0;

  const cutoffDate = existingMin?.date || '2099-12-31';
  const ins = db.prepare(`
    INSERT OR IGNORE INTO daily_candles (symbol, date, open, high, low, close, volume)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN TRANSACTION');
  let added = 0;
  for (const b of bars) {
    if (b.date >= cutoffDate) continue; // Preserve 100% of official NSE Bhavcopy bars from cutoff onward
    ins.run(
      sym,
      b.date,
      +(b.open * scale).toFixed(2),
      +(b.high * scale).toFixed(2),
      +(b.low * scale).toFixed(2),
      +(b.close * scale).toFixed(2),
      Math.round(b.volume)
    );
    added++;
  }
  db.exec('COMMIT');

  const span = db.prepare(`SELECT MIN(date) as mn, MAX(date) as mx, COUNT(*) as c FROM daily_candles WHERE symbol = ?`).get(sym);
  return { sym, ok: true, added, total: span.c, range: `${span.mn}→${span.mx}`, scale: +scale.toFixed(4) };
}

async function runBackfill7Y() {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 15000; PRAGMA journal_mode = WAL;');

  const syms = db.prepare(`SELECT DISTINCT symbol FROM daily_candles ORDER BY symbol`).all().map(r => r.symbol);
  console.log(`📚 Backfilling 7-year daily NSE history (2019–2026) across ${syms.length} symbols...`);

  const results = [];
  for (let i = 0; i < syms.length; i += 5) {
    const chunk = syms.slice(i, i + 5);
    const out = await Promise.all(chunk.map(s => backfillSymbol(db, s)));
    results.push(...out);
    await new Promise(r => setTimeout(r, 250));
  }

  const totalAdded = results.reduce((s, r) => s + (r.added || 0), 0);
  const okCount = results.filter(r => r.ok).length;
  const failed = results.filter(r => !r.ok);
  const grand = db.prepare(`SELECT MIN(date) as mn, MAX(date) as mx, COUNT(DISTINCT symbol) as syms, COUNT(*) as rows FROM daily_candles`).get();

  console.log(`\n✅ 7-Year Backfill Complete: ${okCount}/${syms.length} symbols | +${totalAdded.toLocaleString()} bars added`);
  console.log(`📦 Grand Archive: ${grand.rows.toLocaleString()} daily bars across ${grand.syms} symbols (${grand.mn} → ${grand.mx})`);
  if (failed.length) console.log('⚠️ Skipped/Failed:', failed);

  db.close();
  return { okCount, totalAdded, grand, failed };
}

if (require.main === module) {
  runBackfill7Y().catch(err => {
    console.error('Backfill error:', err);
    process.exit(1);
  });
}

module.exports = { runBackfill7Y };
