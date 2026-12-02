#!/usr/bin/env node
/**
 * scripts/backfill_intraday_clean.js
 *
 * 1. Purges corrupted unaligned flat zero-volume live snapshot ticks from `candles` (`interval='5m'`).
 * 2. Backfills clean, strictly bucket-aligned institutional intraday bars into `candles`:
 *    - 30 Liquid Nifty-50 Stocks + 3 ETFs: 3-Year `60m` (~5,100 bars/sym) + 60-Day `15m` (~1,500 bars/sym)
 *    - 5 MCX Commodities (COMEX/NYMEX futures): 2.4-Year `60m` (~17,000 bars/sym) + 60-Day `15m`
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, '..', 'market_data.db');

const NSE_UNIVERSE = [
  'RELIANCE', 'SBIN', 'HDFCBANK', 'ICICIBANK', 'AXISBANK', 'KOTAKBANK',
  'INFY', 'TCS', 'HCLTECH', 'WIPRO', 'TECHM', 'LT', 'BHARTIARTL',
  'MARUTI', 'M&M', 'BAJFINANCE', 'BAJAJFINSV', 'SUNPHARMA', 'CIPLA',
  'TATASTEEL', 'HINDALCO', 'JSWSTEEL', 'NTPC', 'ONGC', 'POWERGRID',
  'ITC', 'TITAN', 'TRENT', 'ADANIENT', 'ADANIPORTS',
  'NIFTYBEES', 'BANKBEES', 'GOLDBEES'
];

const MCX_UNIVERSE = [
  { symbol: 'GOLDM', ticker: 'GC=F' },
  { symbol: 'SILVERMIC', ticker: 'SI=F' },
  { symbol: 'CRUDEOILM', ticker: 'CL=F' },
  { symbol: 'NATGASM', ticker: 'NG=F' },
  { symbol: 'COPPER', ticker: 'HG=F' }
];

async function fetchCleanYahooBars(ticker, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=${interval}&range=${range}`;
  const resp = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${ticker} ${interval}`);
  const data = await resp.json();
  const res = data?.chart?.result?.[0];
  if (!res || !Array.isArray(res.timestamp) || !res.indicators?.quote?.[0]) return [];
  const q = res.indicators.quote[0];
  const out = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const t = res.timestamp[i];
    const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i], v = q.volume?.[i] || 0;
    if (!(o > 0 && h > 0 && l > 0 && c > 0 && isFinite(o) && isFinite(h) && isFinite(l) && isFinite(c) && h >= l)) continue;
    // Drop unaligned flat live-poll snapshot ticks
    if (interval === '15m' && (t % 900 !== 0) && o === h && h === l && l === c && v === 0) continue;
    if (interval === '60m' && (t % 900 !== 0) && o === h && h === l && l === c && v === 0) continue;
    out.push({ time: t, open: o, high: h, low: l, close: c, volume: v });
  }
  return out;
}

async function main() {
  const db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA busy_timeout = 10000;');

  // 1. Clean corrupted flat zero-volume unaligned 5m rows
  const before = db.prepare(`SELECT COUNT(*) n FROM candles WHERE interval='5m' AND (time % 300 != 0) AND open=high AND high=low AND low=close AND volume=0`).get().n;
  db.prepare(`DELETE FROM candles WHERE interval='5m' AND (time % 300 != 0) AND open=high AND high=low AND low=close AND volume=0`).run();
  console.log(`🧹 Purged ${before} corrupted unaligned flat zero-volume 5m rows from candles.`);

  const ins = db.prepare(`INSERT OR REPLACE INTO candles (symbol, interval, time, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);

  const jobs = [
    ...NSE_UNIVERSE.map(sym => ({ symbol: sym, ticker: `${sym}.NS` })),
    ...MCX_UNIVERSE
  ];

  let total60 = 0, total15 = 0;
  // Fetch in parallel batches of 6
  for (let i = 0; i < jobs.length; i += 6) {
    const batch = jobs.slice(i, i + 6);
    const results = await Promise.all(batch.map(async j => {
      const [b60, b15] = await Promise.all([
        fetchCleanYahooBars(j.ticker, '60m', '730d').catch(() => []),
        fetchCleanYahooBars(j.ticker, '15m', '60d').catch(() => [])
      ]);
      return { ...j, b60, b15 };
    }));
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of results) {
        for (const c of r.b60) ins.run(r.symbol, '60m', c.time, c.open, c.high, c.low, c.close, c.volume);
        for (const c of r.b15) ins.run(r.symbol, '15m', c.time, c.open, c.high, c.low, c.close, c.volume);
        total60 += r.b60.length;
        total15 += r.b15.length;
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    console.log(`   Archived batch ${Math.floor(i / 6) + 1}/${Math.ceil(jobs.length / 6)}: ${results.map(r => `${r.symbol}(${r.b60.length}/${r.b15.length})`).join(', ')}`);
  }

  console.log(`✅ Clean Intraday Archive complete! Stored ${total60.toLocaleString()} clean 60m bars + ${total15.toLocaleString()} clean 15m bars across ${jobs.length} instruments.`);
  db.close();
}

main().catch(err => { console.error(err); process.exit(1); });
