#!/usr/bin/env node
/**
 * scripts/backfill_nifty100_and_delivery.js
 *
 * Expands local SQLite institutional training memory at ₹0 API cost:
 *   1. Full Nifty Next-50 (`50` liquid NSE large/mid-cap leaders -> Full `100`-stock Nifty-100!)
 *      backfilled across 20 years (`2006–2026`) into `daily_candles` with canonical seam protection.
 *   2. 6 Full Years (`2021-01-01 → today`, ~1,450 trading days) of official NSE Institutional Delivery %
 *      (`sec_bhavdata_full_<DDMMYYYY>.csv` from `nsearchives.nseindia.com`) for all 100 Nifty-100
 *      equities + core ETFs into `nse_delivery_history`.
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { NIFTY_50_SYMBOLS } = require('./archive_daily_nse');
const { ensureDeliverySchema } = require('./backfill_realworld_data');
const { runRepair } = require('./repair_daily_seams');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');

// Official Nifty Next-50 liquid institutional constituents (zero overlap with NIFTY_50_SYMBOLS)
const NIFTY_NEXT_50_SYMBOLS = [
  'ABB', 'ADANIENSOL', 'ADANIGREEN', 'ADANIPOWER', 'AMBUJACEM',
  'BAJAJHLDNG', 'BANKBARODA', 'BPCL', 'BRITANNIA', 'BOSCHLTD',
  'CANBK', 'CGPOWER', 'CHOLAFIN', 'COLPAL', 'CONCOR',
  'DABUR', 'DIVISLAB', 'DLF', 'DMART', 'GAIL',
  'GODREJCP', 'HAL', 'HAVELLS', 'ICICIGI', 'ICICIPRULI',
  'INDHOTEL', 'IOC', 'IRFC', 'JINDALSTEL', 'JSWENERGY',
  'LICI', 'LODHA', 'LTIM', 'LUPIN', 'MARICO',
  'MOTHERSON', 'NAUKRI', 'NHPC', 'PFC', 'PIDILITIND',
  'PNB', 'RECLTD', 'SHREECEM', 'SIEMENS', 'SRF',
  'TATAPOWER', 'TORNTPHARM', 'TVSMOTOR', 'UNITDSPR', 'VEDL',
  'ZYDUSLIFE'
].filter(s => !NIFTY_50_SYMBOLS.includes(s)).slice(0, 50);

const NIFTY_100_SYMBOLS = [...NIFTY_50_SYMBOLS, ...NIFTY_NEXT_50_SYMBOLS];

const TRACKED_DELIVERY_SET = new Set([
  ...NIFTY_100_SYMBOLS,
  'NIFTYBEES', 'GOLDBEES', 'LIQUIDBEES', 'BANKBEES', 'ITBEES', 'PHARMABEES', 'AUTOBEES', 'SILVERBEES'
]);

async function fetchYahooDaily20Y(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=20y`;
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    signal: AbortSignal.timeout(20000)
  });
  if (!resp.ok) return [];
  const data = await resp.json();
  const res = data?.chart?.result?.[0];
  if (!res || !Array.isArray(res.timestamp)) return [];
  const q = res.indicators?.quote?.[0] || {};
  const adj = res.indicators?.adjclose?.[0]?.adjclose || [];
  const out = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const o = Number(q.open?.[i]), h = Number(q.high?.[i]), l = Number(q.low?.[i]), c = Number(q.close?.[i]);
    const ac = Number(adj[i] || c);
    if (!(c > 0 && o > 0 && h > 0 && l > 0 && ac > 0)) continue;
    const ist = new Date(res.timestamp[i] * 1000 + 5.5 * 3600000);
    const date = ist.toISOString().slice(0, 10);
    const ratio = ac / c;
    const okR = ratio > 0.05 && ratio < 10.0;
    out.push({
      date,
      open: +(okR ? o * ratio : o).toFixed(2),
      high: +(okR ? h * ratio : h).toFixed(2),
      low: +(okR ? l * ratio : l).toFixed(2),
      close: +(okR ? ac : c).toFixed(2),
      volume: Math.max(0, Math.round(Number(q.volume?.[i] || 0)))
    });
  }
  return out;
}

async function backfillNiftyNext50Daily(db) {
  const firstCanonMap = new Map(
    db.prepare(`
      SELECT symbol, MIN(date) AS min_d
      FROM daily_candles
      WHERE source IN ('NSE_BHAVCOPY_MCP', 'YAHOO_7Y_ETF')
      GROUP BY symbol
      HAVING COUNT(*) >= 100
    `).all().map(r => [r.symbol, r.min_d])
  );

  const insIgn = db.prepare(`
    INSERT OR IGNORE INTO daily_candles (symbol, date, open, high, low, close, volume, turnover, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'YAHOO_20Y_BACKFILL')
  `);

  let totalInserted = 0;
  let symsOk = 0;
  const failed = [];
  console.log(`📡 1/2 Backfilling 20Y daily history for ${NIFTY_NEXT_50_SYMBOLS.length} Nifty Next-50 stocks...`);

  for (let i = 0; i < NIFTY_NEXT_50_SYMBOLS.length; i += 8) {
    const batch = NIFTY_NEXT_50_SYMBOLS.slice(i, i + 8);
    const results = await Promise.all(batch.map(async sym => {
      try {
        const rows = await fetchYahooDaily20Y(`${sym}.NS`);
        return { sym, rows };
      } catch (_) {
        return { sym, rows: [] };
      }
    }));

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { sym, rows } of results) {
        if (!rows.length) { failed.push(sym); continue; }
        symsOk++;
        const cutoff = firstCanonMap.get(sym) || null;
        for (const r of rows) {
          // Never sandwich Yahoo rows inside existing NSE_BHAVCOPY_MCP post-2019 series!
          if (cutoff && r.date >= cutoff) continue;
          const chg = insIgn.run(sym, r.date, r.open, r.high, r.low, r.close, r.volume).changes;
          totalInserted += Number(chg || 0);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  console.log(`✅ Nifty Next-50 Daily Backfill: ${symsOk}/${NIFTY_NEXT_50_SYMBOLS.length} symbols ok, +${totalInserted.toLocaleString()} rows inserted.${failed.length ? ' Failed: ' + failed.join(',') : ''}`);
  return { symsOk, totalInserted, failed };
}

async function backfillMultiYearDelivery(db, startDateIso = '2021-01-01') {
  ensureDeliverySchema(db);

  // Use actual NIFTYBEES trading dates from daily_candles so we never waste requests on NSE holidays!
  const tradingDates = db.prepare(`
    SELECT DISTINCT date FROM daily_candles
    WHERE symbol = 'NIFTYBEES' AND date >= ?
    ORDER BY date ASC
  `).all(startDateIso).map(r => r.date);

  // Check which dates already have >= 80 symbols in nse_delivery_history
  const completeDates = new Set(
    db.prepare(`
      SELECT date_ist FROM nse_delivery_history
      WHERE date_ist >= ?
      GROUP BY date_ist
      HAVING COUNT(*) >= 80
    `).all(startDateIso).map(r => r.date_ist)
  );

  const todoDates = tradingDates.filter(d => !completeDates.has(d));
  console.log(`📡 2/2 Backfilling official NSE Delivery % (${startDateIso} → latest): ${todoDates.length} trading days to fetch (${completeDates.size} already complete)...`);

  const insDeliv = db.prepare(`
    INSERT OR REPLACE INTO nse_delivery_history
    (date_ist, symbol, ttl_trd_qnty, turnover_lacs, no_of_trades, deliv_qty, deliv_per, close_price)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let daysSynced = 0;
  let rowsInserted = 0;
  const CONCURRENCY = 16;

  for (let i = 0; i < todoDates.length; i += CONCURRENCY) {
    const batch = todoDates.slice(i, i + CONCURRENCY);
    const fetched = await Promise.all(batch.map(async iso => {
      const [yyyy, mm, dd] = iso.split('-');
      const url = `https://nsearchives.nseindia.com/products/content/sec_bhavdata_full_${dd}${mm}${yyyy}.csv`;
      try {
        const resp = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
          signal: AbortSignal.timeout(12000)
        });
        if (!resp.ok) return { iso, rows: [] };
        const text = await resp.text();
        if (!text || text.length < 200 || text.includes('<html')) return { iso, rows: [] };
        const lines = text.split(/\r?\n/);
        const parsed = [];
        for (let ln = 1; ln < lines.length; ln++) {
          const line = lines[ln];
          if (!line) continue;
          const cols = line.split(',');
          if (cols.length < 15) continue;
          const sym = cols[0].trim();
          const series = cols[1].trim();
          if (series !== 'EQ' || !TRACKED_DELIVERY_SET.has(sym)) continue;
          const closePx = Number(cols[8]) || 0;
          const ttlQty = Math.round(Number(cols[10]) || 0);
          const turnLacs = Number(cols[11]) || 0;
          const trades = Math.round(Number(cols[12]) || 0);
          const delivQty = Math.round(Number(cols[13]) || 0);
          const delivPer = Number(cols[14]) || 0;
          if (closePx > 0 && delivPer >= 0) {
            parsed.push([iso, sym, ttlQty, turnLacs, trades, delivQty, delivPer, closePx]);
          }
        }
        return { iso, rows: parsed };
      } catch (_) {
        return { iso, rows: [] };
      }
    }));

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of fetched) {
        if (!item.rows.length) continue;
        daysSynced++;
        for (const r of item.rows) {
          insDeliv.run(...r);
          rowsInserted++;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    if ((i + CONCURRENCY) % 240 === 0 || i + CONCURRENCY >= todoDates.length) {
      console.log(`   ... progress ${Math.min(i + CONCURRENCY, todoDates.length)}/${todoDates.length} days (synced=${daysSynced}, rows=${rowsInserted.toLocaleString()})`);
    }
  }

  console.log(`✅ Official NSE Delivery % Archive: synced ${daysSynced} trading days (+${rowsInserted.toLocaleString()} Nifty-100+ETF stock-day rows)!`);
  return { daysSynced, rowsInserted };
}

async function main() {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 15000;');
  const next50Res = await backfillNiftyNext50Daily(db);
  const delivRes = await backfillMultiYearDelivery(db, '2021-01-01');
  db.close();

  // Immediately run idempotent seam sanitizer so newly added pre-2019 Next-50 Yahoo blocks stitch seamlessly onto NSE_BHAVCOPY_MCP!
  console.log('🧹 Running idempotent seam sanitizer across expanded Nifty-100 DB...');
  const repairReport = runRepair(DB_PATH);
  console.log(`✅ Seam repair done: ${repairReport.yahooSeamsStitched.length} new Yahoo->NSE seams stitched, ${repairReport.sandwichedDeleted} sandwiched rows removed.`);
  return { next50Res, delivRes, repairReport };
}

if (require.main === module) {
  main().catch(err => { console.error(err); process.exit(1); });
}

module.exports = { NIFTY_NEXT_50_SYMBOLS, NIFTY_100_SYMBOLS, backfillNiftyNext50Daily, backfillMultiYearDelivery };
