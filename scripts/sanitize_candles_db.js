#!/usr/bin/env node
'use strict';

/**
 * scripts/sanitize_candles_db.js
 * Safely normalizes all millisecond (13-digit) & corrupt nanosecond (19-digit int64)
 * timestamps in `candles` back to canonical 10-digit Unix seconds, deduplicating
 * cleanly and removing corrupt future-dated rows (e.g. year 58873).
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function sanitizeCandlesTable(db) {
  db.exec('PRAGMA busy_timeout = 15000; PRAGMA journal_mode = WAL;');

  const before = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN time < 100000000000 THEN 1 ELSE 0 END) AS sec_rows,
      SUM(CASE WHEN time >= 100000000000 AND time < 100000000000000 THEN 1 ELSE 0 END) AS ms_rows,
      SUM(CASE WHEN time >= 100000000000000 THEN 1 ELSE 0 END) AS ns_corrupt_rows
    FROM candles
  `).get();

  if (before.ms_rows === 0 && before.ns_corrupt_rows === 0) {
    return { ok: true, changed: 0, before, after: before };
  }

  // Read non-second rows casting `time` to TEXT so node:sqlite never throws RangeError on int64!
  const badRows = db.prepare(`
    SELECT symbol, interval, CAST(time AS TEXT) AS time_str, open, high, low, close, volume, adj_close
    FROM candles
    WHERE time >= 100000000000 OR time <= 0
  `).all();

  const upsert = db.prepare(`
    INSERT OR IGNORE INTO candles (symbol, interval, time, open, high, low, close, volume, adj_close)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN TRANSACTION');
  let migrated = 0;
  let dropped = 0;
  for (const r of badRows) {
    // Strip trailing 3-digit groups until <= 10 digits (unix seconds)
    let ts = BigInt(r.time_str);
    while (ts >= 100000000000n) ts = ts / 1000n;
    const sec = Number(ts);
    if (sec >= 1500000000 && sec <= 2100000000 && Number(r.close) > 0) {
      upsert.run(r.symbol, r.interval, sec, r.open, r.high, r.low, r.close, r.volume || 0, r.adj_close ?? r.close);
      migrated++;
    } else {
      dropped++;
    }
  }
  // Delete all non-canonical rows now that valid ones are migrated
  const del = db.prepare(`DELETE FROM candles WHERE time >= 100000000000 OR time <= 0`).run();
  db.exec('COMMIT');

  const after = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN time < 100000000000 THEN 1 ELSE 0 END) AS sec_rows,
      SUM(CASE WHEN time >= 100000000000 THEN 1 ELSE 0 END) AS non_sec_rows,
      datetime(MIN(time), 'unixepoch', '+5 hours', '+30 minutes') AS min_ist,
      datetime(MAX(time), 'unixepoch', '+5 hours', '+30 minutes') AS max_ist
    FROM candles
  `).get();

  return { ok: true, migrated, dropped, deleted: del.changes, before, after };
}

if (require.main === module) {
  const dbPath = path.join(__dirname, '..', 'market_data.db');
  const db = new DatabaseSync(dbPath);
  const res = sanitizeCandlesTable(db);
  console.log('=== CANDLES DB SANITIZATION COMPLETE ===');
  console.log(JSON.stringify(res, null, 2));
  db.close();
}

module.exports = { sanitizeCandlesTable };
