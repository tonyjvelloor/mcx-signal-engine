#!/usr/bin/env node
/**
 * scripts/backfill_realworld_data.js
 *
 * EXPANDS LOCAL SQLITE REAL-WORLD MEMORY AT ₹0 API COST:
 *   1. 18–20 Year Daily Macro & Crash Regimes (2006–2026) into `daily_candles`:
 *        - NIFTYBEES (since 2009), GOLDBEES (since 2009), NIFTY_INDEX (^NSEI 2007+), BANKNIFTY_INDEX (^NSEBANK 2007+)
 *        - INDIAVIX (2008+), USDINR (2006+), US10Y (2006+), GOLD_USD (2006+), SILVER_USD (2006+), CRUDE_USD (2006+), DXY (2006+)
 *        - Full Nifty-50 Equities (20y daily history -> multi-crisis 50-DMA Breadth since 2008!)
 *   2. Full 50-Stock Nifty-50 Clean 15m Archive + Aug 2026 `5m -> 15m` Resample:
 *        - Backfills the remaining 20 Nifty-50 stocks (60d 15m) + resamples clean Aug 2026 5m bars into `15m`.
 *   3. Official NSE Delivery % & Turnover Archive (`nse_delivery_history`):
 *        - Downloads last ~90 trading days of official `sec_bhavdata_full_<DDMMYYYY>.csv` from `nsearchives.nseindia.com`
 *          storing exact institutional `DELIV_QTY` and `DELIV_PER` for all Nifty-50 stocks & ETFs!
 */
const path = require('path');
const zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite');
const { NIFTY_50_SYMBOLS, NIFTY_NEXT_50_SYMBOLS } = require('./archive_daily_nse');
const nseHolidays = require('../shared/nse_holidays');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');

const EXTRA_DAILY_20Y = [
  { symbol: 'NIFTYBEES', ticker: 'NIFTYBEES.NS' },
  { symbol: 'GOLDBEES', ticker: 'GOLDBEES.NS' },
  { symbol: 'LIQUIDBEES', ticker: 'LIQUIDBEES.NS' },
  { symbol: 'BANKBEES', ticker: 'BANKBEES.NS' },
  { symbol: 'NIFTY_INDEX', ticker: '^NSEI' },
  { symbol: 'BANKNIFTY_INDEX', ticker: '^NSEBANK' },
  { symbol: 'INDIAVIX', ticker: '^INDIAVIX' },
  { symbol: 'USDINR', ticker: 'INR=X' },
  { symbol: 'US10Y', ticker: '^TNX' },
  { symbol: 'DXY', ticker: 'DX-Y.NYB' },
  { symbol: 'GOLD_USD', ticker: 'GC=F' },
  { symbol: 'SILVER_USD', ticker: 'SI=F' },
  { symbol: 'CRUDE_USD', ticker: 'CL=F' }
];

const NSE_TRACKED_SET = new Set([
  ...NIFTY_50_SYMBOLS, ...NIFTY_NEXT_50_SYMBOLS,
  'COLPAL', 'CONCOR', 'MARICO', 'NHPC',
  'NIFTYBEES', 'GOLDBEES', 'LIQUIDBEES', 'BANKBEES', 'ITBEES', 'PHARMABEES', 'AUTOBEES', 'SILVERBEES'
]);

function ensureDeliverySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS nse_delivery_history (
      date_ist TEXT NOT NULL,
      symbol TEXT NOT NULL,
      ttl_trd_qnty INTEGER DEFAULT 0,
      turnover_lacs REAL DEFAULT 0,
      no_of_trades INTEGER DEFAULT 0,
      deliv_qty INTEGER DEFAULT 0,
      deliv_per REAL DEFAULT 0,
      close_price REAL DEFAULT 0,
      PRIMARY KEY (date_ist, symbol)
    );
    CREATE INDEX IF NOT EXISTS idx_deliv_sym_date ON nse_delivery_history(symbol, date_ist);
    CREATE TABLE IF NOT EXISTS nse_fo_oi_history (
      date_ist TEXT NOT NULL,
      symbol TEXT NOT NULL,
      fut_oi INTEGER DEFAULT 0,
      fut_oi_chg INTEGER DEFAULT 0,
      fut_oi_chg_pct REAL DEFAULT 0,
      fut_vol INTEGER DEFAULT 0,
      call_oi INTEGER DEFAULT 0,
      put_oi INTEGER DEFAULT 0,
      pcr REAL DEFAULT 1.0,
      undrlyg_price REAL DEFAULT 0,
      PRIMARY KEY (date_ist, symbol)
    );
    CREATE INDEX IF NOT EXISTS idx_fo_oi_sym_date ON nse_fo_oi_history(symbol, date_ist);
  `);
}

function ensureFoOiSchema(db) {
  ensureDeliverySchema(db);
}

/**
 * Pure Node zero-dependency extraction for single-entry PKZIP archives
 * (reads Central Directory so streamed bit-3 ZIPs also inflate reliably).
 */
function extractFirstZipFileText(zipBuf) {
  if (!Buffer.isBuffer(zipBuf) || zipBuf.length < 30) return null;
  // Locate End of Central Directory signature 0x06054b50
  const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  const eocdOff = zipBuf.lastIndexOf(eocdSig);
  if (eocdOff >= 0 && eocdOff + 22 <= zipBuf.length) {
    const cdOffset = zipBuf.readUInt32LE(eocdOff + 16);
    if (cdOffset + 46 <= zipBuf.length && zipBuf.readUInt32LE(cdOffset) === 0x02014b50) {
      const compMethod = zipBuf.readUInt16LE(cdOffset + 10);
      const compSize = zipBuf.readUInt32LE(cdOffset + 20);
      const localHdrOff = zipBuf.readUInt32LE(cdOffset + 42);
      if (localHdrOff + 30 <= zipBuf.length && zipBuf.readUInt32LE(localHdrOff) === 0x04034b50) {
        const fnameLen = zipBuf.readUInt16LE(localHdrOff + 26);
        const extraLen = zipBuf.readUInt16LE(localHdrOff + 28);
        const dataStart = localHdrOff + 30 + fnameLen + extraLen;
        const slice = zipBuf.subarray(dataStart, dataStart + compSize);
        if (compMethod === 0) return slice.toString('utf8');
        if (compMethod === 8) return zlib.inflateRawSync(slice).toString('utf8');
      }
    }
  }
  return null;
}

async function syncNseFoBhavcopyDays(db, lookbackCalendarDays = 135) {
  ensureFoOiSchema(db);
  const haveDates = new Set(db.prepare(`SELECT DISTINCT date_ist FROM nse_fo_oi_history`).all().map(r => r.date_ist));
  const candidateDates = [];
  const now = new Date();
  const maxAllowedDate = getLastCompletedNseTradingDay(now);
  for (let back = 0; back <= lookbackCalendarDays; back++) {
    const d = new Date(now.getTime() - back * 86400000);
    const ist = new Date(d.getTime() + 5.5 * 3600000);
    const iso = ist.toISOString().slice(0, 10);
    if (iso > maxAllowedDate || !nseHolidays.isNseTradingDay(iso) || haveDates.has(iso)) continue;
    candidateDates.push({ iso, yyyymmdd: iso.replace(/-/g, '') });
  }

  const foTracked = new Set([...NSE_TRACKED_SET, 'NIFTY', 'BANKNIFTY', 'FINNIFTY']);
  const ins = db.prepare(`
    INSERT OR REPLACE INTO nse_fo_oi_history
    (date_ist, symbol, fut_oi, fut_oi_chg, fut_oi_chg_pct, fut_vol, call_oi, put_oi, pcr, undrlyg_price)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let daysSynced = 0, rowsInserted = 0;
  for (let i = 0; i < candidateDates.length; i += 4) {
    const batch = candidateDates.slice(i, i + 4);
    const results = await Promise.all(batch.map(async item => {
      try {
        const url = `https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_${item.yyyymmdd}_F_0000.csv.zip`;
        const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
        if (!resp.ok) return { iso: item.iso, rows: [] };
        const buf = Buffer.from(await resp.arrayBuffer());
        const csvText = extractFirstZipFileText(buf);
        if (!csvText) return { iso: item.iso, rows: [] };

        const lines = csvText.split(/\r?\n/);
        if (lines.length < 2) return { iso: item.iso, rows: [] };
        const hdr = lines[0].split(',').map(x => x.trim());
        const idxTp = hdr.indexOf('FinInstrmTp');
        const idxSym = hdr.indexOf('TckrSymb');
        const idxOpt = hdr.indexOf('OptnTp');
        const idxUnd = hdr.indexOf('UndrlygPric');
        const idxOi = hdr.indexOf('OpnIntrst');
        const idxChg = hdr.indexOf('ChngInOpnIntrst');
        const idxVol = hdr.indexOf('TtlTradgVol');
        if (idxTp < 0 || idxSym < 0 || idxOi < 0) return { iso: item.iso, rows: [] };

        const agg = new Map();
        for (let l = 1; l < lines.length; l++) {
          const line = lines[l];
          if (!line) continue;
          const cols = line.split(',');
          const tp = (cols[idxTp] || '').trim();
          if (tp !== 'STF' && tp !== 'STO' && tp !== 'IDF' && tp !== 'IDO') continue;
          const sym = (cols[idxSym] || '').trim().toUpperCase();
          if (!foTracked.has(sym)) continue;
          let rec = agg.get(sym);
          if (!rec) { rec = { futOi: 0, futChg: 0, futVol: 0, callOi: 0, putOi: 0, und: 0 }; agg.set(sym, rec); }
          const oi = Number(cols[idxOi] || 0);
          const chg = Number(cols[idxChg] || 0);
          const vol = Number(cols[idxVol] || 0);
          const und = Number(cols[idxUnd] || 0);
          if (und > 0) rec.und = und;
          if (tp === 'STF' || tp === 'IDF') {
            rec.futOi += oi;
            rec.futChg += chg;
            rec.futVol += vol;
          } else {
            const optTp = (cols[idxOpt] || '').trim();
            if (optTp === 'CE') rec.callOi += oi;
            else if (optTp === 'PE') rec.putOi += oi;
          }
        }
        const rows = [];
        for (const [sym, r] of agg.entries()) {
          if (r.futOi <= 0 && r.callOi <= 0 && r.putOi <= 0) continue;
          const prevOi = r.futOi - r.futChg;
          const chgPct = prevOi > 0 ? +((r.futChg / prevOi) * 100).toFixed(2) : 0;
          const pcr = r.callOi > 0 ? +(r.putOi / r.callOi).toFixed(3) : 1.0;
          rows.push([item.iso, sym, Math.round(r.futOi), Math.round(r.futChg), chgPct, Math.round(r.futVol), Math.round(r.callOi), Math.round(r.putOi), pcr, +r.und.toFixed(2)]);
        }
        return { iso: item.iso, rows };
      } catch (_) {
        return { iso: item.iso, rows: [] };
      }
    }));

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of results) {
        if (r.rows.length > 0) daysSynced++;
        for (const row of r.rows) {
          ins.run(...row);
          rowsInserted++;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return { daysSynced, rowsInserted };
}

async function fetchYahoo(ticker, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${interval}&range=${range}`;
  const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
  if (!resp.ok) return [];
  const data = await resp.json();
  const res = data?.chart?.result?.[0];
  const q = res?.indicators?.quote?.[0];
  const adj = res?.indicators?.adjclose?.[0]?.adjclose;
  if (!res?.timestamp || !q) return [];
  const out = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const t = res.timestamp[i];
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i], v = q.volume?.[i] || 0;
    if (!(o > 0 && h > 0 && l > 0 && c > 0 && isFinite(o) && isFinite(c) && h >= l)) continue;
    if (interval === '15m' && (t % 900 !== 0) && o === h && h === l && l === c && v === 0) continue;
    const ac = adj?.[i] && isFinite(adj[i]) && adj[i] > 0 ? adj[i] : c;
    const dateIst = new Date(t * 1000 + 5.5 * 3600000).toISOString().slice(0, 10);
    out.push({ time: t, date: dateIst, open: o, high: h, low: l, close: c, adjClose: ac, volume: Math.round(v) });
  }
  return out;
}

async function syncNseDeliveryDays(db, lookbackCalendarDays = 135) {
  ensureDeliverySchema(db);
  const haveDates = new Set(db.prepare(`SELECT DISTINCT date_ist FROM nse_delivery_history`).all().map(r => r.date_ist));
  const candidateDates = [];
  const now = new Date();
  const maxAllowedDate = getLastCompletedNseTradingDay(now);
  for (let back = 0; back <= lookbackCalendarDays; back++) {
    const d = new Date(now.getTime() - back * 86400000);
    const ist = new Date(d.getTime() + 5.5 * 3600000);
    const iso = ist.toISOString().slice(0, 10);
    if (iso > maxAllowedDate || !nseHolidays.isNseTradingDay(iso)) continue;
    if (haveDates.has(iso)) continue;
    const ddmmYYYY = `${iso.slice(8, 10)}${iso.slice(5, 7)}${iso.slice(0, 4)}`;
    candidateDates.push({ iso, ddmmYYYY });
  }

  const ins = db.prepare(`
    INSERT OR REPLACE INTO nse_delivery_history
    (date_ist, symbol, ttl_trd_qnty, turnover_lacs, no_of_trades, deliv_qty, deliv_per, close_price)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insDailyIgn = db.prepare(`
    INSERT OR IGNORE INTO daily_candles (symbol, date, open, high, low, close, volume, turnover, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'NSE_SEC_BHAVDATA')
  `);

  let daysSynced = 0, rowsInserted = 0;
  for (let i = 0; i < candidateDates.length; i += 6) {
    const batch = candidateDates.slice(i, i + 6);
    const results = await Promise.all(batch.map(async item => {
      try {
        const url = `https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${item.ddmmYYYY}.csv`;
        const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(5000) });
        if (!resp.ok) return { iso: item.iso, rows: [], candles: [] };
        const text = await resp.text();
        const lines = text.split(/\r?\n/);
        const parsed = [];
        const candles = [];
        for (let l = 1; l < lines.length; l++) {
          const line = lines[l];
          if (!line) continue;
          const cols = line.split(',').map(x => x.trim());
          if (cols.length < 15 || cols[1] !== 'EQ') continue;
          const sym = cols[0].toUpperCase();
          if (!NSE_TRACKED_SET.has(sym)) continue;
          const opn = Number(cols[4] || 0);
          const hi = Number(cols[5] || 0);
          const lo = Number(cols[6] || 0);
          const cls = Number(cols[8] || 0);
          const qty = Number(cols[10] || 0);
          const turn = Number(cols[11] || 0);
          const trd = Number(cols[12] || 0);
          const delQ = Number(cols[13] || 0);
          const delP = Number(cols[14] || 0);
          if (qty > 0 && isFinite(delP)) {
            parsed.push([item.iso, sym, qty, turn, trd, delQ, delP, cls]);
            if (opn > 0 && hi > 0 && lo > 0 && cls > 0) {
              candles.push([sym, item.iso, opn, hi, lo, cls, Math.round(qty), turn]);
            }
          }
        }
        return { iso: item.iso, rows: parsed, candles };
      } catch (_) {
        return { iso: item.iso, rows: [], candles: [] };
      }
    }));

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of results) {
        if (r.rows.length > 0) daysSynced++;
        for (const row of r.rows) {
          ins.run(...row);
          rowsInserted++;
        }
        for (const c of (r.candles || [])) {
          insDailyIgn.run(...c);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return { daysSynced, rowsInserted };
}

/**
 * Syncs recent daily closes for global macro & benchmark symbols (^INDIAVIX, INR=X, ^TNX, GC=F, SI=F, CL=F, DX-Y.NYB,
 * ^NSEI, ^NSEBANK, NIFTYBEES, GOLDBEES, LIQUIDBEES, BANKBEES) into `daily_candles` so the 17-Year Tail-Risk ML model
 * NEVER runs on stale VIX / USDINR / US10Y / Gold macro features.
 */
async function syncDailyMacroSeries(db, range = '15d') {
  if (!db) return { ok: false, updatedRows: 0 };
  const macroSyms = new Set(['INDIAVIX', 'USDINR', 'US10Y', 'DXY', 'GOLD_USD', 'SILVER_USD', 'CRUDE_USD', 'NIFTY_INDEX', 'BANKNIFTY_INDEX']);
  const indianMarketSyms = new Set(['NIFTYBEES', 'GOLDBEES', 'LIQUIDBEES', 'BANKBEES', 'NIFTY_INDEX', 'BANKNIFTY_INDEX', 'INDIAVIX']);
  const ktNow = nseHolidays.getKolkataTime();
  const indianMarketSettled = (ktNow.hour > 15) || (ktNow.hour === 15 && ktNow.minute >= 40);
  const insReplace = db.prepare(`
    INSERT OR REPLACE INTO daily_candles (symbol, date, open, high, low, close, volume, turnover, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'YAHOO_MACRO_DAILY')
  `);
  const insIgnore = db.prepare(`
    INSERT OR IGNORE INTO daily_candles (symbol, date, open, high, low, close, volume, turnover, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'YAHOO_ETF_FALLBACK')
  `);

  let updatedRows = 0;
  const results = await Promise.all(EXTRA_DAILY_20Y.map(async j => ({
    sym: j.symbol,
    isMacro: macroSyms.has(j.symbol),
    isIndian: indianMarketSyms.has(j.symbol),
    rows: await fetchYahoo(j.ticker, '1d', range).catch(() => [])
  })));

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of results) {
      const stmt = item.isMacro ? insReplace : insIgnore;
      for (const r of item.rows) {
        // Never write unsettled mid-day NSE candles into daily_candles before 15:40 IST!
        if (item.isIndian && r.date >= ktNow.dateStr && !indianMarketSettled) continue;
        const ratio = r.close > 0 ? r.adjClose / r.close : 1;
        const adjOk = ratio > 0.2 && ratio < 5.0;
        const o = adjOk ? +(r.open * ratio).toFixed(2) : +r.open.toFixed(2);
        const h = adjOk ? +(r.high * ratio).toFixed(2) : +r.high.toFixed(2);
        const l = adjOk ? +(r.low * ratio).toFixed(2) : +r.low.toFixed(2);
        const c = adjOk ? +r.adjClose.toFixed(2) : +r.close.toFixed(2);
        const info = stmt.run(item.sym, r.date, o, h, l, c, r.volume);
        updatedRows += Number(info.changes || 0);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { ok: true, updatedRows, symbolsChecked: EXTRA_DAILY_20Y.length };
}

/**
 * Returns the most recent completed NSE trading day (YYYY-MM-DD):
 * - After 16:30 IST on a trading day -> today
 * - Otherwise -> previous NSE trading day strictly < today
 */
function getLastCompletedNseTradingDay(nowDate = new Date()) {
  const kt = nseHolidays.getKolkataTime(nowDate);
  const startBack = (nseHolidays.isNseTradingDay(kt.dateStr) && (kt.hour > 16 || (kt.hour === 16 && kt.minute >= 30))) ? 0 : 1;
  for (let back = startBack; back <= 14; back++) {
    const d = new Date(nowDate.getTime() - back * 86400000);
    const iso = nseHolidays.getKolkataTime(d).dateStr;
    if (nseHolidays.isNseTradingDay(iso)) return iso;
  }
  return kt.dateStr;
}

/**
 * Sleep-proof incremental EOD Catch-Up (~5 seconds):
 * Checks whether `daily_candles` (Nifty-100), `nse_delivery_history`, and `nse_fo_oi_history`
 * are up to date through `getLastCompletedNseTradingDay()`. If the Mac slept past 16:30/08:30 IST,
 * catches up all missed trading days automatically at startup or wake-up.
 */
async function syncRecentEodCatchup(db, { lookbackDays = 7, force = false, nowDate = new Date() } = {}) {
  if (!db) return { ok: false, error: 'Database unavailable' };
  ensureDeliverySchema(db);
  const expectedDate = getLastCompletedNseTradingDay(nowDate);
  const maxDailyNifty = db.prepare(`SELECT MAX(date) mx FROM daily_candles WHERE symbol = 'NIFTYBEES'`).get()?.mx || '';
  const maxDailyNext50 = db.prepare(`SELECT MAX(date) mx FROM daily_candles WHERE symbol = 'INDHOTEL'`).get()?.mx || '';
  const maxDeliv = db.prepare(`SELECT MAX(date_ist) mx FROM nse_delivery_history`).get()?.mx || '';
  const maxFoOi = db.prepare(`SELECT MAX(date_ist) mx FROM nse_fo_oi_history`).get()?.mx || '';

  const needsCatchup = force
    || maxDailyNifty < expectedDate
    || maxDailyNext50 < expectedDate
    || maxDeliv < expectedDate
    || maxFoOi < expectedDate;

  if (!needsCatchup) {
    return {
      ok: true,
      skipped: true,
      expectedDate,
      freshness: { maxDailyNifty, maxDailyNext50, maxDeliv, maxFoOi }
    };
  }

  const del = await syncNseDeliveryDays(db, lookbackDays).catch(err => ({ error: err.message, daysSynced: 0, rowsInserted: 0 }));
  const fo = await syncNseFoBhavcopyDays(db, lookbackDays).catch(err => ({ error: err.message, daysSynced: 0, rowsInserted: 0 }));
  const mac = await syncDailyMacroSeries(db, '15d').catch(err => ({ error: err.message, updatedRows: 0 }));

  return {
    ok: true,
    skipped: false,
    expectedDate,
    del,
    fo,
    mac,
    freshness: {
      maxDailyNifty: db.prepare(`SELECT MAX(date) mx FROM daily_candles WHERE symbol = 'NIFTYBEES'`).get()?.mx || '',
      maxDailyNext50: db.prepare(`SELECT MAX(date) mx FROM daily_candles WHERE symbol = 'INDHOTEL'`).get()?.mx || '',
      maxDeliv: db.prepare(`SELECT MAX(date_ist) mx FROM nse_delivery_history`).get()?.mx || '',
      maxFoOi: db.prepare(`SELECT MAX(date_ist) mx FROM nse_fo_oi_history`).get()?.mx || ''
    }
  };
}

async function main() {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 15000;');
  ensureDeliverySchema(db);

  // 1. Backfill 20Y Daily History (`INSERT OR IGNORE` preserves existing Bhavcopy/adjusted rows, extends earlier years 2006–2019!)
  const insDailyIgn = db.prepare(`
    INSERT OR IGNORE INTO daily_candles (symbol, date, open, high, low, close, volume, turnover, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'YAHOO_20Y_BACKFILL')
  `);
  const dailyJobs = [
    ...EXTRA_DAILY_20Y,
    ...NIFTY_50_SYMBOLS.map(s => ({ symbol: s, ticker: `${s}.NS` }))
  ];
  let dailyAdded = 0;
  console.log(`📡 1/3 Fetching 20-year daily crash & macro history across ${dailyJobs.length} symbols...`);
  for (let i = 0; i < dailyJobs.length; i += 8) {
    const batch = dailyJobs.slice(i, i + 8);
    const res = await Promise.all(batch.map(async j => ({ sym: j.symbol, rows: await fetchYahoo(j.ticker, '1d', '20y').catch(() => []) })));
    const firstCanonMap = new Map(
      db.prepare(`
        SELECT symbol, MIN(date) AS min_d
        FROM daily_candles
        WHERE source IN ('NSE_BHAVCOPY_MCP', 'YAHOO_7Y_ETF')
        GROUP BY symbol
        HAVING COUNT(*) >= 100
      `).all().map(r => [r.symbol, r.min_d])
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of res) {
        const canonCutoff = item.sym === 'TMPV' ? null : (firstCanonMap.get(item.sym) || null);
        for (const r of item.rows) {
          // Never sandwich Yahoo adjClose rows inside NSE_BHAVCOPY_MCP / YAHOO_7Y_ETF dates
          if (canonCutoff && r.date >= canonCutoff) continue;
          // Adjust daily OHLC proportionally if dividend/split adjusted close differs slightly? Keep clean split-adjusted Yahoo OHLC!
          const ratio = r.close > 0 ? r.adjClose / r.close : 1;
          const adjOk = ratio > 0.2 && ratio < 5.0;
          const o = adjOk ? +(r.open * ratio).toFixed(2) : +r.open.toFixed(2);
          const h = adjOk ? +(r.high * ratio).toFixed(2) : +r.high.toFixed(2);
          const l = adjOk ? +(r.low * ratio).toFixed(2) : +r.low.toFixed(2);
          const c = adjOk ? +r.adjClose.toFixed(2) : +r.close.toFixed(2);
          const info = insDailyIgn.run(item.sym, r.date, o, h, l, c, r.volume);
          dailyAdded += Number(info.changes || 0);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  console.log(`✅ Added ${dailyAdded.toLocaleString()} pre-2019 / historical daily rows!`);

  // 2. Expand 15m Archive from 30 -> ALL 50 Nifty-50 stocks (+ resample existing Aug 2026 5m -> 15m!)
  console.log(`📡 2/3 Expanding clean 15m archive across all ${NIFTY_50_SYMBOLS.length} Nifty-50 constituents...`);
  const ins15 = db.prepare(`INSERT OR REPLACE INTO candles (symbol, interval, time, open, high, low, close, volume) VALUES (?, '15m', ?, ?, ?, ?, ?, ?)`);
  const ins15Ign = db.prepare(`INSERT OR IGNORE INTO candles (symbol, interval, time, open, high, low, close, volume) VALUES (?, '15m', ?, ?, ?, ?, ?, ?)`);
  let total15 = 0;
  for (let i = 0; i < NIFTY_50_SYMBOLS.length; i += 8) {
    const batch = NIFTY_50_SYMBOLS.slice(i, i + 8);
    const res = await Promise.all(batch.map(async sym => ({ sym, rows: await fetchYahoo(`${sym}.NS`, '15m', '60d').catch(() => []) })));
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of res) {
        for (const b of item.rows) {
          ins15.run(item.sym, Math.floor(b.time / 900) * 900, b.open, b.high, b.low, b.close, b.volume);
          total15++;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Also resample early Aug 2026 5m bars (< 2026-09-03) into clean 15m bars via INSERT OR IGNORE
  const augLimitSec = Math.floor(Date.UTC(2026, 8, 3, 0, 0, 0) / 1000);
  const fiveMinSyms = db.prepare(`SELECT DISTINCT symbol FROM candles WHERE interval='5m' AND time < ?`).all(augLimitSec).map(r => r.symbol);
  let resampledAug = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const sym of fiveMinSyms) {
      const rows = db.prepare(`SELECT time, open, high, low, close, volume FROM candles WHERE symbol=? AND interval='5m' AND time < ? ORDER BY time ASC`).all(sym, augLimitSec);
      const buckets = new Map();
      for (const r of rows) {
        if (r.open === r.high && r.high === r.low && r.low === r.close && r.volume === 0) continue;
        const bt = Math.floor(Number(r.time) / 900) * 900;
        const prev = buckets.get(bt);
        if (!prev) buckets.set(bt, { time: bt, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume });
        else { prev.high = Math.max(prev.high, r.high); prev.low = Math.min(prev.low, r.low); prev.close = r.close; prev.volume += r.volume; }
      }
      for (const b of buckets.values()) {
        const chg = ins15Ign.run(sym, b.time, b.open, b.high, b.low, b.close, b.volume).changes;
        resampledAug += Number(chg || 0);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  console.log(`✅ Archived ${total15.toLocaleString()} live 15m bars + ${resampledAug.toLocaleString()} Aug 2026 resampled 15m bars!`);

  // 3. Official NSE Delivery % & Turnover Archive (~90 trading days)
  console.log(`📡 3/4 Archiving official NSE Delivery % (sec_bhavdata_full) over past 135 calendar days...`);
  const delivRes = await syncNseDeliveryDays(db, 135);
  console.log(`✅ NSE Delivery Archive synced ${delivRes.daysSynced} trading days (${delivRes.rowsInserted.toLocaleString()} EQ stock-day records)!`);

  // 4. Official NSE F&O Bhavcopy (Futures OI, OI Change % & Stock Option PCR)
  console.log(`📡 4/4 Archiving official NSE F&O Bhavcopy Futures OI & PCR over past 135 calendar days...`);
  const foRes = await syncNseFoBhavcopyDays(db, 135);
  console.log(`✅ NSE F&O OI Archive synced ${foRes.daysSynced} trading days (${foRes.rowsInserted.toLocaleString()} stock/index FO records)!`);

  db.close();
}

if (require.main === module) {
  main().catch(err => { console.error(err); process.exit(1); });
}

module.exports = {
  ensureDeliverySchema,
  ensureFoOiSchema,
  extractFirstZipFileText,
  syncNseDeliveryDays,
  syncNseFoBhavcopyDays,
  syncDailyMacroSeries,
  getLastCompletedNseTradingDay,
  syncRecentEodCatchup
};
