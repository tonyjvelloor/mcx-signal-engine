#!/usr/bin/env node
/**
 * scripts/repair_daily_seams.js
 *
 * IDEMPOTENT DATA-INTEGRITY SANITIZER FOR `daily_candles`:
 * Fixes all verified multi-source backfill seams & unadjusted corporate actions:
 *   A. Removes rogue sandwiched `YAHOO_20Y_BACKFILL` gap-fill rows (`>= 2019-12-02`)
 *      on symbols whose post-2019 canonical feed is `NSE_BHAVCOPY_MCP` / `YAHOO_7Y_ETF`
 *      (specifically `2019-12-19`, `2019-12-20` 10x/100x ETF split bugs on NIFTYBEES,
 *       GOLDBEES, BANKBEES, plus `2025-02-01` & `2026-01-15` scale-mismatched rows).
 *   B. Repairs 4 verified `NSE_BHAVCOPY_MCP` pre-date scale bugs (verified against Yahoo):
 *      - ADANIGREEN < 2024-08-28 (x 1886.80 / 504.60)
 *      - DIVISLAB   < 2024-11-06 (x 5811.25 / 3271.40)
 *      - HINDALCO   < 2025-09-09 (x 738.75  / 429.85)
 *      - TRENT      < 2024-08-21 (x 6793.90 / 5220.00)
 *   C. Back-adjusts 2 verified real corporate-action bonuses inside `NSE_BHAVCOPY_MCP`:
 *      - TRENT < 2026-06-04 (3:2 bonus -> x 2/3)
 *      - TECHM < 2026-08-31 (2:1 bonus -> x 0.5)
 *   D. Cleans verified pre-2019 Yahoo listing / demerger discontinuities:
 *      - NESTLEIND < 2010-01-08 dead volume=0 pre-listing flat rows (433.38)
 *      - ADANIENT  2015-06-03 demerger open/high glitch + pre-demerger continuity
 *      - TMPV      < 2025-10-14 Tata Motors CV demerger continuity
 *      - BAJAJFINSV < 2008-05-26 Bajaj demerger continuity
 *   E. Continuously stitches every symbol's pre-seam `YAHOO_20Y_BACKFILL` history
 *      onto its first `NSE_BHAVCOPY_MCP` / `YAHOO_7Y_ETF` anchor bar (`2019-12-02`)
 *      so dividend/split adjustment differences between Yahoo `adjClose` and NSE raw
 *      Bhavcopy produce ZERO fake return jumps while preserving every pre-2019 daily return.
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');
const BACKUP_DIR = path.join(__dirname, '..', 'data', 'backups');
const BACKUP_PATH = path.join(BACKUP_DIR, 'market_data_pre_seam_repair.db');

function round2(n) {
  return Math.round(n * 100) / 100;
}

function scaleRows(db, symbol, whereClause, params, mult) {
  const rows = db.prepare(`
    SELECT date, open, high, low, close, volume
    FROM daily_candles
    WHERE symbol = ? AND ${whereClause}
  `).all(symbol, ...params);

  const upd = db.prepare(`
    UPDATE daily_candles
    SET open = ?, high = ?, low = ?, close = ?, volume = ?
    WHERE symbol = ? AND date = ?
  `);

  for (const r of rows) {
    upd.run(
      r.open != null ? round2(r.open * mult) : null,
      r.high != null ? round2(r.high * mult) : null,
      r.low != null ? round2(r.low * mult) : null,
      r.close != null ? round2(r.close * mult) : null,
      r.volume != null ? Math.round(r.volume / mult) : 0,
      symbol,
      r.date
    );
  }
  return rows.length;
}

function runRepair(dbPath = DB_PATH) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 10000;');

  if (!fs.existsSync(BACKUP_PATH)) {
    console.log(`[SEAM-REPAIR] Creating online backup at ${BACKUP_PATH}...`);
    db.exec(`VACUUM INTO '${BACKUP_PATH.replace(/'/g, "''")}'`);
  } else {
    console.log(`[SEAM-REPAIR] Pre-repair backup already exists at ${BACKUP_PATH}`);
  }

  const report = {
    sandwichedDeleted: 0,
    nseScaleFixes: [],
    nseSplitFixes: [],
    demergerFixes: [],
    yahooSeamsStitched: []
  };

  db.exec('BEGIN IMMEDIATE');
  try {
    // ── STEP A: Delete rogue sandwiched YAHOO_20Y_BACKFILL rows (>= 2019-12-02) ──
    // Only for symbols whose canonical post-2019 series is NSE_BHAVCOPY_MCP or YAHOO_7Y_ETF
    // (excludes TMPV which legitimately uses YAHOO_20Y_BACKFILL through 2026-09-02).
    const canonicalSyms = db.prepare(`
      SELECT symbol FROM daily_candles
      WHERE source IN ('NSE_BHAVCOPY_MCP', 'YAHOO_7Y_ETF')
      GROUP BY symbol
      HAVING COUNT(*) >= 100
    `).all().map(r => r.symbol);

    const delStmt = db.prepare(`
      DELETE FROM daily_candles
      WHERE symbol = ? AND source = 'YAHOO_20Y_BACKFILL' AND date >= '2019-12-02'
    `);
    for (const sym of canonicalSyms) {
      if (sym === 'TMPV') continue;
      const res = delStmt.run(sym);
      if (res.changes > 0) report.sandwichedDeleted += res.changes;
    }

    // ── STEP B: Repair 4 verified NSE_BHAVCOPY_MCP pre-date scale bugs ──
    const scaleFixes = [
      { sym: 'ADANIGREEN', checkDate: '2024-08-27', maxBuggy: 1000, cutoff: '2024-08-28', mult: 1886.80 / 504.60 },
      { sym: 'DIVISLAB',   checkDate: '2024-11-05', maxBuggy: 4500, cutoff: '2024-11-06', mult: 5811.25 / 3271.40 },
      { sym: 'HINDALCO',   checkDate: '2025-09-08', maxBuggy: 550,  cutoff: '2025-09-09', mult: 738.75 / 429.85 },
      { sym: 'TRENT',      checkDate: '2024-08-20', maxBuggy: 5800, cutoff: '2024-08-21', mult: 6793.90 / 5220.00 }
    ];
    for (const fix of scaleFixes) {
      const probe = db.prepare(`SELECT close FROM daily_candles WHERE symbol = ? AND date = ? AND source = 'NSE_BHAVCOPY_MCP'`).get(fix.sym, fix.checkDate);
      // For TRENT, make sure it hasn't already been split-adjusted (if 2026-06-03 is already < 3500, TRENT was already processed)
      if (fix.sym === 'TRENT') {
        const splitProbe = db.prepare(`SELECT close FROM daily_candles WHERE symbol = 'TRENT' AND date = '2026-06-03'`).get();
        if (splitProbe && splitProbe.close < 3500) continue;
      }
      if (probe && probe.close < fix.maxBuggy) {
        const n = scaleRows(db, fix.sym, `source = 'NSE_BHAVCOPY_MCP' AND date < ?`, [fix.cutoff], fix.mult);
        report.nseScaleFixes.push({ sym: fix.sym, cutoff: fix.cutoff, mult: +fix.mult.toFixed(5), rowsUpdated: n });
      }
    }

    // ── STEP C: Back-adjust 2 verified corporate-action bonuses in NSE_BHAVCOPY_MCP ──
    const splitFixes = [
      { sym: 'TRENT', checkDate: '2026-06-03', minUnadj: 3500, cutoff: '2026-06-04', mult: 2 / 3 },
      { sym: 'TECHM', checkDate: '2026-08-28', minUnadj: 1200, cutoff: '2026-08-31', mult: 0.5 }
    ];
    for (const sf of splitFixes) {
      const probe = db.prepare(`SELECT close FROM daily_candles WHERE symbol = ? AND date = ? AND source = 'NSE_BHAVCOPY_MCP'`).get(sf.sym, sf.checkDate);
      if (probe && probe.close > sf.minUnadj) {
        const n = scaleRows(db, sf.sym, `source = 'NSE_BHAVCOPY_MCP' AND date < ?`, [sf.cutoff], sf.mult);
        report.nseSplitFixes.push({ sym: sf.sym, cutoff: sf.cutoff, mult: +sf.mult.toFixed(6), rowsUpdated: n });
      }
    }

    // ── STEP D: Pre-2019 Yahoo pre-listing dead rows & demerger continuity ──
    // D1. NESTLEIND dead pre-listing volume=0 flat rows before 2010-01-08
    const nestleDel = db.prepare(`
      DELETE FROM daily_candles
      WHERE symbol = 'NESTLEIND' AND date < '2010-01-08' AND volume = 0
    `).run();
    if (nestleDel.changes > 0) {
      report.demergerFixes.push({ sym: 'NESTLEIND', action: 'deleted dead pre-listing vol=0 rows < 2010-01-08', rows: nestleDel.changes });
    }

    // D2. ADANIENT 2015-06-03 demerger (Ports/Power/Trans) + open/high spike glitch (294.19 vs 56.32 close)
    const adaniPre = db.prepare(`SELECT close FROM daily_candles WHERE symbol = 'ADANIENT' AND date = '2015-06-02'`).get();
    const adaniPost = db.prepare(`SELECT open, high, low, close FROM daily_candles WHERE symbol = 'ADANIENT' AND date = '2015-06-03'`).get();
    if (adaniPre && adaniPost && adaniPre.close > 0 && adaniPost.close / adaniPre.close < 0.72) {
      const mult = adaniPost.close / adaniPre.close;
      const n = scaleRows(db, 'ADANIENT', `date < '2015-06-03'`, [], mult);
      if (adaniPost.open > adaniPost.close * 2) {
        db.prepare(`UPDATE daily_candles SET open = ?, high = ? WHERE symbol = 'ADANIENT' AND date = '2015-06-03'`)
          .run(adaniPost.close, Math.max(adaniPost.close, adaniPost.low));
      }
      report.demergerFixes.push({ sym: 'ADANIENT', cutoff: '2015-06-03', mult: +mult.toFixed(5), rows: n });
    }

    // D3. TMPV 2025-10-14 Tata Motors CV demerger continuity
    const tmpvPre = db.prepare(`SELECT close FROM daily_candles WHERE symbol = 'TMPV' AND date = '2025-10-13'`).get();
    const tmpvPost = db.prepare(`SELECT open, close FROM daily_candles WHERE symbol = 'TMPV' AND date = '2025-10-14'`).get();
    if (tmpvPre && tmpvPost && tmpvPre.close > 0 && tmpvPost.open / tmpvPre.close < 0.72) {
      const mult = tmpvPost.open / tmpvPre.close;
      const n = scaleRows(db, 'TMPV', `date < '2025-10-14'`, [], mult);
      report.demergerFixes.push({ sym: 'TMPV', cutoff: '2025-10-14', mult: +mult.toFixed(5), rows: n });
    }

    // D3b. VEDL 2026-04-30 Vedanta demerger continuity
    const vedlPre = db.prepare(`SELECT close FROM daily_candles WHERE symbol = 'VEDL' AND date = '2026-04-29'`).get();
    const vedlPost = db.prepare(`SELECT open, close FROM daily_candles WHERE symbol = 'VEDL' AND date = '2026-04-30'`).get();
    if (vedlPre && vedlPost && vedlPre.close > 0 && vedlPost.close / vedlPre.close < 0.65) {
      const mult = vedlPost.close / vedlPre.close;
      const n = scaleRows(db, 'VEDL', `date < '2026-04-30'`, [], mult);
      report.demergerFixes.push({ sym: 'VEDL', cutoff: '2026-04-30', mult: +mult.toFixed(5), rows: n });
    }

    // D4. BAJAJFINSV 2008-03-14 & 2008-05-26 Bajaj Auto demerger splits
    for (const [dPre, dPost] of [['2008-05-23', '2008-05-26'], ['2008-03-13', '2008-03-14']]) {
      const bPre = db.prepare(`SELECT close FROM daily_candles WHERE symbol = 'BAJAJFINSV' AND date = ?`).get(dPre);
      const bPost = db.prepare(`SELECT open, close FROM daily_candles WHERE symbol = 'BAJAJFINSV' AND date = ?`).get(dPost);
      if (bPre && bPost && bPre.close > 0 && bPost.open / bPre.close < 0.65) {
        const mult = bPost.open / bPre.close;
        const n = scaleRows(db, 'BAJAJFINSV', `date < ?`, [dPost], mult);
        report.demergerFixes.push({ sym: 'BAJAJFINSV', cutoff: dPost, mult: +mult.toFixed(5), rows: n });
      }
    }

    // ── STEP E: Continuously stitch pre-seam YAHOO_20Y_BACKFILL onto NSE_BHAVCOPY_MCP / YAHOO_7Y_ETF ──
    const allSyms = db.prepare(`SELECT DISTINCT symbol FROM daily_candles ORDER BY symbol`).all().map(r => r.symbol);
    for (const sym of allSyms) {
      const firstCanon = db.prepare(`
        SELECT date, open, close, source
        FROM daily_candles
        WHERE symbol = ? AND source IN ('NSE_BHAVCOPY_MCP', 'YAHOO_7Y_ETF')
        ORDER BY date ASC LIMIT 1
      `).get(sym);
      if (!firstCanon) continue;

      const lastYahoo = db.prepare(`
        SELECT date, close
        FROM daily_candles
        WHERE symbol = ? AND source = 'YAHOO_20Y_BACKFILL' AND date < ?
        ORDER BY date DESC LIMIT 1
      `).get(sym, firstCanon.date);
      if (!lastYahoo || !lastYahoo.close) continue;

      const anchor = firstCanon.open && firstCanon.open > 0 ? firstCanon.open : firstCanon.close;
      const ratio = anchor / lastYahoo.close;
      if (Math.abs(ratio - 1) > 0.015) {
        const n = scaleRows(db, sym, `source = 'YAHOO_20Y_BACKFILL' AND date < ?`, [firstCanon.date], ratio);
        report.yahooSeamsStitched.push({ sym, anchorDate: firstCanon.date, ratio: +ratio.toFixed(5), rows: n });
      }
    }

    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.close();
  }

  return report;
}

if (require.main === module) {
  const report = runRepair();
  console.log('\n=== SEAM REPAIR COMPLETE ===');
  console.log(`Sandwiched post-2019 YAHOO rows deleted: ${report.sandwichedDeleted}`);
  console.log(`NSE pre-date scale bugs fixed: ${report.nseScaleFixes.length}`, report.nseScaleFixes);
  console.log(`NSE unadjusted bonus/splits fixed: ${report.nseSplitFixes.length}`, report.nseSplitFixes);
  console.log(`Pre-2019 demerger/listing fixes: ${report.demergerFixes.length}`, report.demergerFixes);
  console.log(`Yahoo -> NSE 2019 seams continuously stitched: ${report.yahooSeamsStitched.length}`);
}

module.exports = { runRepair };
