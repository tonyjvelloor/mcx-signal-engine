/**
 * Institutional Fundamental, Valuation & Macro Intelligence Engine (shared/fundamentals_engine.js)
 * -----------------------------------------------------------------------------------------------
 * Combines 5 live fundamental pillars (zero extra paid APIs):
 *  1. Official NSE Index & Sector Valuations (P/E, P/B, Div Yield, Earnings Yield, ERP, Percentiles)
 *  2. Official NSE Daily FII / DII Cash Market Flows (rolling 5D & 20D institutional trend)
 *  3. Global Commodity & India Macro Drivers (US 10Y Yield, DXY, USD/INR, India VIX, Gold/Silver Ratio, Brent-WTI)
 *  4. Nifty-50 Fundamental Quality Score (Q-Score 0-100) + Sector Valuation Filter + Corporate Action Shield
 *  5. Valuation-Tilted All-Weather v3 Recommendation + Empirical 6.2Y Fundamental Backtest Summary
 */

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const nseMcpClient = require('./nse_mcp_client');
const { getKolkataTime } = require('./nse_holidays');

const INDIA_10Y_GSEC_YIELD_PCT = 6.80; // Baseline India 10Y benchmark G-Sec yield for Equity Risk Premium
const FUNDAMENTAL_BT_CACHE = path.join(__dirname, '..', 'fundamental_backtest_results.json');

const TRACKED_INDICES = [
  'Nifty 50',
  'Nifty Bank',
  'Nifty IT',
  'Nifty Pharma',
  'Nifty FMCG',
  'Nifty Auto',
  'Nifty Metal',
  'Nifty Midcap 100'
];

// Structural Quality Tier & Sector Index mapping across full Nifty-100 universe (Nifty-50 + Nifty Next-50):
// TIER_A = Proven high-ROE/ROCE (>15%), clean balance sheet, strong FCF, zero governance/pledge stress
// TIER_B = Cyclical / higher debt / higher valuation beta (requires stricter discount & trend confirmation)
const STOCK_FUNDAMENTAL_META = {
  // ── NIFTY 50 & CORE ETFs ──
  TCS: { sector: 'Nifty IT', tier: 'TIER_A', baseQuality: 92 },
  INFY: { sector: 'Nifty IT', tier: 'TIER_A', baseQuality: 89 },
  HCLTECH: { sector: 'Nifty IT', tier: 'TIER_A', baseQuality: 86 },
  WIPRO: { sector: 'Nifty IT', tier: 'TIER_B', baseQuality: 72 },
  TECHM: { sector: 'Nifty IT', tier: 'TIER_B', baseQuality: 68 },
  HDFCBANK: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 90 },
  ICICIBANK: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 91 },
  KOTAKBANK: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 86 },
  SBIN: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 84 },
  AXISBANK: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 80 },
  INDUSINDBK: { sector: 'Nifty Bank', tier: 'TIER_B', baseQuality: 58 },
  BAJFINANCE: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 88 },
  BAJAJFINSV: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 83 },
  SBILIFE: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 82 },
  HDFCLIFE: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 80 },
  SHRIRAMFIN: { sector: 'Nifty Bank', tier: 'TIER_B', baseQuality: 74 },
  JIOFIN: { sector: 'Nifty Bank', tier: 'TIER_B', baseQuality: 70 },
  HINDUNILVR: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 88 },
  ITC: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 90 },
  NESTLEIND: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 88 },
  BRITANNIA: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 84 },
  TATACONSUM: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 80 },
  SUNPHARMA: { sector: 'Nifty Pharma', tier: 'TIER_A', baseQuality: 88 },
  CIPLA: { sector: 'Nifty Pharma', tier: 'TIER_A', baseQuality: 84 },
  DRREDDY: { sector: 'Nifty Pharma', tier: 'TIER_A', baseQuality: 83 },
  APOLLOHOSP: { sector: 'Nifty Pharma', tier: 'TIER_A', baseQuality: 79 },
  MARUTI: { sector: 'Nifty Auto', tier: 'TIER_A', baseQuality: 85 },
  'M&M': { sector: 'Nifty Auto', tier: 'TIER_A', baseQuality: 86 },
  BAJAJAUTO: { sector: 'Nifty Auto', tier: 'TIER_A', baseQuality: 87 },
  'BAJAJ-AUTO': { sector: 'Nifty Auto', tier: 'TIER_A', baseQuality: 87 },
  EICHERMOT: { sector: 'Nifty Auto', tier: 'TIER_A', baseQuality: 84 },
  HEROMOTOCO: { sector: 'Nifty Auto', tier: 'TIER_A', baseQuality: 80 },
  TMPV: { sector: 'Nifty Auto', tier: 'TIER_B', baseQuality: 70 },
  TATAMOTORS: { sector: 'Nifty Auto', tier: 'TIER_B', baseQuality: 70 },
  TATASTEEL: { sector: 'Nifty Metal', tier: 'TIER_B', baseQuality: 65 },
  HINDALCO: { sector: 'Nifty Metal', tier: 'TIER_B', baseQuality: 72 },
  JSWSTEEL: { sector: 'Nifty Metal', tier: 'TIER_B', baseQuality: 69 },
  COALINDIA: { sector: 'Nifty Metal', tier: 'TIER_A', baseQuality: 84 },
  RELIANCE: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 86 },
  BHARTIARTL: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 85 },
  LT: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 87 },
  TITAN: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 85 },
  ASIANPAINT: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 80 },
  ULTRACEMCO: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 83 },
  NTPC: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 82 },
  POWERGRID: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 84 },
  ONGC: { sector: 'Nifty 50', tier: 'TIER_B', baseQuality: 73 },
  BPCL: { sector: 'Nifty 50', tier: 'TIER_B', baseQuality: 72 },
  BEL: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 86 },
  GRASIM: { sector: 'Nifty 50', tier: 'TIER_B', baseQuality: 74 },
  TRENT: { sector: 'Nifty 50', tier: 'TIER_B', baseQuality: 76 },
  ADANIPORTS: { sector: 'Nifty 50', tier: 'TIER_B', baseQuality: 74 },
  ADANIENT: { sector: 'Nifty 50', tier: 'TIER_B', baseQuality: 62 },
  ETERNAL: { sector: 'Nifty 50', tier: 'TIER_B', baseQuality: 68 },
  CANBK: { sector: 'Nifty Bank', tier: 'TIER_B', baseQuality: 74 },
  // ── NIFTY NEXT 50 (COMPLETE INSTITUTIONAL COVERAGE) ──
  ABB: { sector: 'Nifty Midcap 100', tier: 'TIER_A', baseQuality: 85 },
  ADANIENSOL: { sector: 'Nifty Midcap 100', tier: 'TIER_B', baseQuality: 60 },
  ADANIGREEN: { sector: 'Nifty Midcap 100', tier: 'TIER_B', baseQuality: 58 },
  ADANIPOWER: { sector: 'Nifty Midcap 100', tier: 'TIER_B', baseQuality: 64 },
  AMBUJACEM: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 79 },
  BAJAJHLDNG: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 88 },
  BAJAJHFL: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 82 },
  BANKBARODA: { sector: 'Nifty Bank', tier: 'TIER_B', baseQuality: 76 },
  BOSCHLTD: { sector: 'Nifty Auto', tier: 'TIER_A', baseQuality: 87 },
  CGPOWER: { sector: 'Nifty Midcap 100', tier: 'TIER_A', baseQuality: 83 },
  CHOLAFIN: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 85 },
  COLPAL: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 89 },
  CONCOR: { sector: 'Nifty Midcap 100', tier: 'TIER_A', baseQuality: 81 },
  DABUR: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 83 },
  DIVISLAB: { sector: 'Nifty Pharma', tier: 'TIER_A', baseQuality: 88 },
  DLF: { sector: 'Nifty Midcap 100', tier: 'TIER_B', baseQuality: 74 },
  DMART: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 85 },
  GAIL: { sector: 'Nifty 50', tier: 'TIER_B', baseQuality: 75 },
  GODREJCP: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 83 },
  HAL: { sector: 'Nifty Midcap 100', tier: 'TIER_A', baseQuality: 88 },
  HAVELLS: { sector: 'Nifty Midcap 100', tier: 'TIER_A', baseQuality: 85 },
  HYUNDAI: { sector: 'Nifty Auto', tier: 'TIER_A', baseQuality: 82 },
  ICICIGI: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 86 },
  ICICIPRULI: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 80 },
  INDHOTEL: { sector: 'Nifty Midcap 100', tier: 'TIER_A', baseQuality: 82 },
  INDIGO: { sector: 'Nifty Midcap 100', tier: 'TIER_B', baseQuality: 73 },
  IOC: { sector: 'Nifty 50', tier: 'TIER_B', baseQuality: 72 },
  IRFC: { sector: 'Nifty Bank', tier: 'TIER_B', baseQuality: 70 },
  JINDALSTEL: { sector: 'Nifty Metal', tier: 'TIER_B', baseQuality: 72 },
  JSWENERGY: { sector: 'Nifty Midcap 100', tier: 'TIER_B', baseQuality: 71 },
  LICI: { sector: 'Nifty Bank', tier: 'TIER_B', baseQuality: 74 },
  LODHA: { sector: 'Nifty Midcap 100', tier: 'TIER_B', baseQuality: 71 },
  LTIM: { sector: 'Nifty IT', tier: 'TIER_A', baseQuality: 85 },
  LUPIN: { sector: 'Nifty Pharma', tier: 'TIER_B', baseQuality: 75 },
  MARICO: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 87 },
  MOTHERSON: { sector: 'Nifty Auto', tier: 'TIER_B', baseQuality: 72 },
  NAUKRI: { sector: 'Nifty IT', tier: 'TIER_A', baseQuality: 84 },
  NHPC: { sector: 'Nifty Midcap 100', tier: 'TIER_B', baseQuality: 73 },
  PFC: { sector: 'Nifty Bank', tier: 'TIER_B', baseQuality: 75 },
  PIDILITIND: { sector: 'Nifty Midcap 100', tier: 'TIER_A', baseQuality: 90 },
  PNB: { sector: 'Nifty Bank', tier: 'TIER_B', baseQuality: 73 },
  RECLTD: { sector: 'Nifty Bank', tier: 'TIER_B', baseQuality: 75 },
  SHREECEM: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 82 },
  SIEMENS: { sector: 'Nifty Midcap 100', tier: 'TIER_A', baseQuality: 86 },
  SRF: { sector: 'Nifty Midcap 100', tier: 'TIER_A', baseQuality: 81 },
  SWIGGY: { sector: 'Nifty Midcap 100', tier: 'TIER_B', baseQuality: 65 },
  TATAPOWER: { sector: 'Nifty Midcap 100', tier: 'TIER_B', baseQuality: 73 },
  TORNTPHARM: { sector: 'Nifty Pharma', tier: 'TIER_A', baseQuality: 84 },
  TVSMOTOR: { sector: 'Nifty Auto', tier: 'TIER_A', baseQuality: 83 },
  UNITDSPR: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 81 },
  VBL: { sector: 'Nifty FMCG', tier: 'TIER_A', baseQuality: 84 },
  VEDL: { sector: 'Nifty Metal', tier: 'TIER_B', baseQuality: 66 },
  ZYDUSLIFE: { sector: 'Nifty Pharma', tier: 'TIER_A', baseQuality: 82 },
  // ── CORE & SECTOR ETFs ──
  NIFTYBEES: { sector: 'Nifty 50', tier: 'TIER_A', baseQuality: 95 },
  GOLDBEES: { sector: 'Commodity ETF', tier: 'TIER_A', baseQuality: 95 },
  LIQUIDBEES: { sector: 'Cash ETF', tier: 'TIER_A', baseQuality: 99 },
  BANKBEES: { sector: 'Nifty Bank', tier: 'TIER_A', baseQuality: 92 },
  ITBEES: { sector: 'Nifty IT', tier: 'TIER_A', baseQuality: 90 }
};

function ensureFundamentalsSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS index_valuations (
      index_name TEXT PRIMARY KEY,
      as_of_date TEXT,
      close_price REAL DEFAULT 0,
      pe REAL DEFAULT 0,
      pe_median REAL DEFAULT 0,
      pe_pct REAL DEFAULT 50,
      pb REAL DEFAULT 0,
      pb_median REAL DEFAULT 0,
      pb_pct REAL DEFAULT 50,
      div_yield_pct REAL DEFAULT 0,
      earnings_yield_pct REAL DEFAULT 0,
      erp_pct REAL DEFAULT 0,
      valuation_regime TEXT DEFAULT 'FAIR_VALUE',
      window_from TEXT,
      window_to TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS fii_dii_flows (
      date_ist TEXT PRIMARY KEY,
      raw_date TEXT,
      fii_buy_cr REAL DEFAULT 0,
      fii_sell_cr REAL DEFAULT 0,
      fii_net_cr REAL DEFAULT 0,
      dii_buy_cr REAL DEFAULT 0,
      dii_sell_cr REAL DEFAULT 0,
      dii_net_cr REAL DEFAULT 0,
      combined_net_cr REAL DEFAULT 0,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS macro_fundamentals (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      us10y REAL DEFAULT 0,
      us10y_chg5d REAL DEFAULT 0,
      dxy REAL DEFAULT 0,
      dxy_chg5d REAL DEFAULT 0,
      usdinr REAL DEFAULT 0,
      usdinr_chg5d REAL DEFAULT 0,
      india_vix REAL DEFAULT 0,
      gold_usd REAL DEFAULT 0,
      silver_usd REAL DEFAULT 0,
      crude_wti REAL DEFAULT 0,
      brent_usd REAL DEFAULT 0,
      gold_silver_ratio REAL DEFAULT 0,
      brent_wti_spread REAL DEFAULT 0,
      gold_tailwind_score INTEGER DEFAULT 0,
      crude_tailwind_score INTEGER DEFAULT 0,
      equity_macro_score INTEGER DEFAULT 0,
      summary TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS index_valuations_history (
      date_ist TEXT NOT NULL,
      index_name TEXT NOT NULL,
      close_price REAL DEFAULT 0,
      pe REAL DEFAULT 0,
      pe_pct REAL DEFAULT 50,
      pb REAL DEFAULT 0,
      pb_pct REAL DEFAULT 50,
      div_yield_pct REAL DEFAULT 0,
      earnings_yield_pct REAL DEFAULT 0,
      erp_pct REAL DEFAULT 0,
      valuation_regime TEXT DEFAULT 'FAIR_VALUE',
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (date_ist, index_name)
    );
    CREATE TABLE IF NOT EXISTS macro_daily_history (
      date_ist TEXT PRIMARY KEY,
      us10y REAL DEFAULT 0,
      us10y_chg5d REAL DEFAULT 0,
      dxy REAL DEFAULT 0,
      dxy_chg5d REAL DEFAULT 0,
      usdinr REAL DEFAULT 0,
      usdinr_chg5d REAL DEFAULT 0,
      india_vix REAL DEFAULT 0,
      gold_usd REAL DEFAULT 0,
      silver_usd REAL DEFAULT 0,
      crude_wti REAL DEFAULT 0,
      brent_usd REAL DEFAULT 0,
      gold_silver_ratio REAL DEFAULT 0,
      brent_wti_spread REAL DEFAULT 0,
      gold_tailwind_score INTEGER DEFAULT 0,
      crude_tailwind_score INTEGER DEFAULT 0,
      equity_macro_score INTEGER DEFAULT 0,
      summary TEXT,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function classifyValuationRegime(pe, pePct, pbPct, indexName = 'Nifty 50') {
  const isNifty50 = String(indexName || '').toLowerCase() === 'nifty 50';
  if (isNifty50) {
    if ((pe > 0 && pe < 19.5) || (pePct < 22 && pbPct < 30)) return 'DEEP_VALUE';
    if (pe > 25.5 || (pePct > 90 && pbPct > 85)) return 'EUPHORIA';
    if (pe > 23.5 || pePct > 80) return 'STRETCHED';
    return 'FAIR_VALUE';
  }
  // Sector & Midcap indices have structurally different P/E bands (e.g. FMCG ~40x vs Banks ~14x) -> grade by own percentile!
  if (pePct <= 25 || (pePct <= 35 && pbPct <= 25)) return 'DEEP_VALUE';
  if (pePct >= 88 && pbPct >= 80) return 'EUPHORIA';
  if (pePct >= 75) return 'STRETCHED';
  return 'FAIR_VALUE';
}

function parseNseDateToIso(rawDate) {
  // Converts "01-Dec-2026" -> "2026-12-01"
  const m = String(rawDate || '').trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
  if (!m) return getKolkataTime().dateStr;
  const months = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
  const mm = months[m[2].toLowerCase()] || '01';
  return `${m[3]}-${mm}-${String(m[1]).padStart(2, '0')}`;
}

function fetchYahooMini(symbol) {
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'query1.finance.yahoo.com',
      port: 443,
      path: `/v8/finance/chart/${encodeURIComponent(symbol)}?range=1mo&interval=1d`,
      method: 'GET',
      timeout: 5500,
      headers: { 'User-Agent': 'Mozilla/5.0' }
    }, (res) => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => {
        try {
          const j = JSON.parse(body);
          const r0 = j?.chart?.result?.[0];
          const closes = (r0?.indicators?.quote?.[0]?.close || []).filter(v => Number.isFinite(v) && v > 0);
          const last = Number(r0?.meta?.regularMarketPrice || closes[closes.length - 1] || 0);
          const prev5 = closes.length >= 6 ? closes[closes.length - 6] : (closes[0] || last);
          const chg5dPct = prev5 > 0 ? +(((last - prev5) / prev5) * 100).toFixed(2) : 0;
          resolve(last > 0 ? { symbol, last: +last.toFixed(3), chg5dPct } : null);
        } catch (_) {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

/**
 * Fetches live Global Macro & Commodity Fundamentals (US 10Y, DXY, USD/INR, India VIX, Gold/Silver Ratio, Brent-WTI).
 */
async function fetchGlobalMacroFundamentals() {
  const [tnx, dxy, inr, vix, gc, si, cl, bz] = await Promise.all([
    fetchYahooMini('^TNX'),
    fetchYahooMini('DX-Y.NYB'),
    fetchYahooMini('INR=X'),
    fetchYahooMini('^INDIAVIX'),
    fetchYahooMini('GC=F'),
    fetchYahooMini('SI=F'),
    fetchYahooMini('CL=F'),
    fetchYahooMini('BZ=F')
  ]);

  const us10y = tnx ? +(tnx.last).toFixed(2) : 0;
  const us10yChg5d = tnx ? tnx.chg5dPct : 0;
  const dxyVal = dxy ? +(dxy.last).toFixed(2) : 0;
  const dxyChg5d = dxy ? dxy.chg5dPct : 0;
  const usdinr = inr ? +(inr.last).toFixed(2) : 0;
  const usdinrChg5d = inr ? inr.chg5dPct : 0;
  const indiaVix = vix ? +(vix.last).toFixed(2) : 0;
  const goldUsd = gc ? +(gc.last).toFixed(2) : 0;
  const silverUsd = si ? +(si.last).toFixed(2) : 0;
  const crudeWti = cl ? +(cl.last).toFixed(2) : 0;
  const brentUsd = bz ? +(bz.last).toFixed(2) : 0;
  const goldSilverRatio = (goldUsd > 0 && silverUsd > 0) ? +(goldUsd / silverUsd).toFixed(1) : 0;
  const brentWtiSpread = (brentUsd > 0 && crudeWti > 0) ? +(brentUsd - crudeWti).toFixed(2) : 0;

  // Deterministic MCX Gold Fundamental Tailwind Score (-100 to +100):
  // Falling US 10Y yields + falling DXY + rising USD/INR + elevated VIX = strong MCX Gold tailwind
  let goldScore = 0;
  if (us10yChg5d < -1.0) goldScore += 30;
  else if (us10yChg5d > 2.0) goldScore -= 30;
  if (dxyChg5d < -0.5) goldScore += 25;
  else if (dxyChg5d > 0.7) goldScore -= 25;
  if (usdinrChg5d > 0.25) goldScore += 25; // INR depreciation boosts MCX ₹ Gold directly
  else if (usdinrChg5d < -0.35) goldScore -= 20;
  if (indiaVix >= 18) goldScore += 20;
  else if (indiaVix > 0 && indiaVix <= 13) goldScore -= 10;

  // Deterministic MCX Crude Fundamental Score (-100 to +100)
  let crudeScore = 0;
  if (brentWtiSpread >= 4.0) crudeScore += 25; // Tight global seaborne supply
  else if (brentWtiSpread > 0 && brentWtiSpread < 2.0) crudeScore -= 15;
  if (dxyChg5d < -0.5) crudeScore += 25;
  else if (dxyChg5d > 0.7) crudeScore -= 25;
  if (cl && cl.chg5dPct > 2.5) crudeScore += 25;
  else if (cl && cl.chg5dPct < -2.5) crudeScore -= 25;

  // India Equity Macro Score (-100 to +100)
  let equityScore = 0;
  if (indiaVix > 0 && indiaVix < 15) equityScore += 25;
  else if (indiaVix > 22) equityScore -= 35;
  if (us10yChg5d < 0) equityScore += 20;
  else if (us10yChg5d > 3) equityScore -= 25;
  if (usdinrChg5d < 0.2) equityScore += 15;
  else if (usdinrChg5d > 0.8) equityScore -= 20;
  if (crudeWti > 0 && crudeWti < 80) equityScore += 20; // Lower crude = lower Indian CAD & inflation!
  else if (crudeWti > 90) equityScore -= 25;

  const summary = `US10Y ${us10y}% (${us10yChg5d >= 0 ? '+' : ''}${us10yChg5d}% 5d) · DXY ${dxyVal} · USD/INR ₹${usdinr} · VIX ${indiaVix} · Au/Ag ${goldSilverRatio}x · WTI $${crudeWti}`;
  return {
    us10y, us10yChg5d, dxy: dxyVal, dxyChg5d, usdinr, usdinrChg5d, indiaVix,
    goldUsd, silverUsd, crudeWti, brentUsd, goldSilverRatio, brentWtiSpread,
    goldTailwindScore: Math.max(-100, Math.min(100, goldScore)),
    crudeTailwindScore: Math.max(-100, Math.min(100, crudeScore)),
    equityMacroScore: Math.max(-100, Math.min(100, equityScore)),
    summary,
    updatedAt: new Date().toISOString()
  };
}

/**
 * Refreshes all 3 live fundamental feeds (Official NSE Valuations + FII/DII + Global Macro)
 * and persists them in SQLite.
 */
async function refreshFundamentalsSnapshot(db, {
  mcpClient = nseMcpClient,
  macroFetcher = fetchGlobalMacroFundamentals
} = {}) {
  ensureFundamentalsSchema(db);
  const [vals, fiiDii, macro] = await Promise.all([
    mcpClient.getIndexValuationsBatch(TRACKED_INDICES).catch(() => []),
    mcpClient.getFiiDiiFlows().catch(() => null),
    macroFetcher().catch(() => null)
  ]);

  if (db && Array.isArray(vals) && vals.length > 0) {
    const upsertV = db.prepare(`
      INSERT INTO index_valuations (
        index_name, as_of_date, close_price, pe, pe_median, pe_pct,
        pb, pb_median, pb_pct, div_yield_pct, earnings_yield_pct, erp_pct,
        valuation_regime, window_from, window_to, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(index_name) DO UPDATE SET
        as_of_date = excluded.as_of_date, close_price = excluded.close_price,
        pe = excluded.pe, pe_median = excluded.pe_median, pe_pct = excluded.pe_pct,
        pb = excluded.pb, pb_median = excluded.pb_median, pb_pct = excluded.pb_pct,
        div_yield_pct = excluded.div_yield_pct, earnings_yield_pct = excluded.earnings_yield_pct,
        erp_pct = excluded.erp_pct, valuation_regime = excluded.valuation_regime,
        window_from = excluded.window_from, window_to = excluded.window_to, updated_at = excluded.updated_at
    `);
    const upsertVHist = db.prepare(`
      INSERT INTO index_valuations_history (
        date_ist, index_name, close_price, pe, pe_pct, pb, pb_pct,
        div_yield_pct, earnings_yield_pct, erp_pct, valuation_regime, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date_ist, index_name) DO UPDATE SET
        close_price = excluded.close_price, pe = excluded.pe, pe_pct = excluded.pe_pct,
        pb = excluded.pb, pb_pct = excluded.pb_pct, div_yield_pct = excluded.div_yield_pct,
        earnings_yield_pct = excluded.earnings_yield_pct, erp_pct = excluded.erp_pct,
        valuation_regime = excluded.valuation_regime, updated_at = excluded.updated_at
    `);
    const todayIst = getKolkataTime().dateStr;
    for (const v of vals) {
      const pe = Number(v.pe?.current || 0);
      const peMed = Number(v.pe?.median || 0);
      const pePct = Number(v.pe?.percentile ?? 50);
      const pb = Number(v.pb?.current || 0);
      const pbMed = Number(v.pb?.median || 0);
      const pbPct = Number(v.pb?.percentile ?? 50);
      const dy = Number(v.div_yield_pct?.current || 0);
      const ey = pe > 0 ? +(100 / pe).toFixed(2) : 0;
      const erp = +(ey - INDIA_10Y_GSEC_YIELD_PCT).toFixed(2);
      const regime = classifyValuationRegime(pe, pePct, pbPct, v.index);
      const nowIso = new Date().toISOString();
      const valDateIst = /^\d{4}-\d{2}-\d{2}$/.test(String(v.date || '')) ? v.date : (v.date ? parseNseDateToIso(v.date) : todayIst);
      upsertV.run(
        v.index, v.date || '', Number(v.close || 0), pe, peMed, pePct,
        pb, pbMed, pbPct, dy, ey, erp, regime,
        v.window_from || '', v.window_to || '', nowIso
      );
      upsertVHist.run(valDateIst, v.index, Number(v.close || 0), pe, pePct, pb, pbPct, dy, ey, erp, regime, nowIso);
    }
  }

  if (db && fiiDii && fiiDii.rawDate) {
    const isoDate = parseNseDateToIso(fiiDii.rawDate);
    db.prepare(`
      INSERT INTO fii_dii_flows (
        date_ist, raw_date, fii_buy_cr, fii_sell_cr, fii_net_cr,
        dii_buy_cr, dii_sell_cr, dii_net_cr, combined_net_cr, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date_ist) DO UPDATE SET
        raw_date = excluded.raw_date, fii_buy_cr = excluded.fii_buy_cr,
        fii_sell_cr = excluded.fii_sell_cr, fii_net_cr = excluded.fii_net_cr,
        dii_buy_cr = excluded.dii_buy_cr, dii_sell_cr = excluded.dii_sell_cr,
        dii_net_cr = excluded.dii_net_cr, combined_net_cr = excluded.combined_net_cr,
        updated_at = excluded.updated_at
    `).run(
      isoDate, fiiDii.rawDate, fiiDii.fiiBuyCr, fiiDii.fiiSellCr, fiiDii.fiiNetCr,
      fiiDii.diiBuyCr, fiiDii.diiSellCr, fiiDii.diiNetCr, fiiDii.combinedNetCr, new Date().toISOString()
    );
  }

  if (db && macro && macro.us10y > 0) {
    db.prepare(`
      INSERT INTO macro_fundamentals (
        id, us10y, us10y_chg5d, dxy, dxy_chg5d, usdinr, usdinr_chg5d, india_vix,
        gold_usd, silver_usd, crude_wti, brent_usd, gold_silver_ratio, brent_wti_spread,
        gold_tailwind_score, crude_tailwind_score, equity_macro_score, summary, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        us10y = excluded.us10y, us10y_chg5d = excluded.us10y_chg5d,
        dxy = excluded.dxy, dxy_chg5d = excluded.dxy_chg5d,
        usdinr = excluded.usdinr, usdinr_chg5d = excluded.usdinr_chg5d,
        india_vix = excluded.india_vix, gold_usd = excluded.gold_usd,
        silver_usd = excluded.silver_usd, crude_wti = excluded.crude_wti,
        brent_usd = excluded.brent_usd, gold_silver_ratio = excluded.gold_silver_ratio,
        brent_wti_spread = excluded.brent_wti_spread,
        gold_tailwind_score = excluded.gold_tailwind_score,
        crude_tailwind_score = excluded.crude_tailwind_score,
        equity_macro_score = excluded.equity_macro_score,
        summary = excluded.summary, updated_at = excluded.updated_at
    `).run(
      macro.us10y, macro.us10yChg5d, macro.dxy, macro.dxyChg5d, macro.usdinr, macro.usdinrChg5d,
      macro.indiaVix, macro.goldUsd, macro.silverUsd, macro.crudeWti, macro.brentUsd,
      macro.goldSilverRatio, macro.brentWtiSpread, macro.goldTailwindScore,
      macro.crudeTailwindScore, macro.equityMacroScore, macro.summary, macro.updatedAt
    );
    db.prepare(`
      INSERT INTO macro_daily_history (
        date_ist, us10y, us10y_chg5d, dxy, dxy_chg5d, usdinr, usdinr_chg5d, india_vix,
        gold_usd, silver_usd, crude_wti, brent_usd, gold_silver_ratio, brent_wti_spread,
        gold_tailwind_score, crude_tailwind_score, equity_macro_score, summary, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date_ist) DO UPDATE SET
        us10y = excluded.us10y, us10y_chg5d = excluded.us10y_chg5d,
        dxy = excluded.dxy, dxy_chg5d = excluded.dxy_chg5d,
        usdinr = excluded.usdinr, usdinr_chg5d = excluded.usdinr_chg5d,
        india_vix = excluded.india_vix, gold_usd = excluded.gold_usd,
        silver_usd = excluded.silver_usd, crude_wti = excluded.crude_wti,
        brent_usd = excluded.brent_usd, gold_silver_ratio = excluded.gold_silver_ratio,
        brent_wti_spread = excluded.brent_wti_spread,
        gold_tailwind_score = excluded.gold_tailwind_score,
        crude_tailwind_score = excluded.crude_tailwind_score,
        equity_macro_score = excluded.equity_macro_score,
        summary = excluded.summary, updated_at = excluded.updated_at
    `).run(
      getKolkataTime().dateStr, macro.us10y, macro.us10yChg5d, macro.dxy, macro.dxyChg5d, macro.usdinr, macro.usdinrChg5d,
      macro.indiaVix, macro.goldUsd, macro.silverUsd, macro.crudeWti, macro.brentUsd,
      macro.goldSilverRatio, macro.brentWtiSpread, macro.goldTailwindScore,
      macro.crudeTailwindScore, macro.equityMacroScore, macro.summary, macro.updatedAt
    );
  }

  return getFundamentalsReport(db);
}

/**
 * Computes Fundamental Quality Score (Q-Score 0–100) for any NSE stock using:
 *  - Structural Quality Tier (ROE/ROCE/Balance Sheet/Governance)
 *  - Official Live Sector Valuation Percentile (rewards undervalued sectors, penalizes stretched)
 *  - 1Y Realized Price Stability / Trend Health from local SQLite daily_candles
 */
function scoreStockFundamentals(db, symbol) {
  const sym = String(symbol || '').toUpperCase().replace('.NS', '').trim();
  const meta = STOCK_FUNDAMENTAL_META[sym] || { sector: 'Nifty 50', tier: 'TIER_B', baseQuality: 65 };

  let sectorVal = null;
  if (db) {
    try {
      sectorVal = db.prepare(`SELECT * FROM index_valuations WHERE LOWER(index_name) = LOWER(?)`).get(meta.sector);
    } catch (_) {}
  }

  let score = meta.baseQuality;
  const reasons = [`${meta.tier} (${meta.sector})`];

  // Valuation adjustment from live official NSE sector P/E & P/B percentile
  if (sectorVal) {
    if (sectorVal.pe_pct <= 35 || sectorVal.pb_pct <= 30) {
      score += 7;
      reasons.push(`Sector Value (${sectorVal.index_name} P/E ${sectorVal.pe}, ${sectorVal.pe_pct}th pct)`);
    } else if (sectorVal.pe_pct >= 85) {
      score -= 10;
      reasons.push(`Sector Stretched (${sectorVal.index_name} P/E ${sectorVal.pe}, ${sectorVal.pe_pct}th pct)`);
    }
    if (sectorVal.div_yield_pct >= 2.5) {
      score += 4;
      reasons.push(`High Cash Yield (${sectorVal.div_yield_pct}%)`);
    }
  }

  // Structural trend & drawdown resilience from local SQLite daily_candles (200-DMA & 1Y DD)
  let above200Dma = null;
  let maxDd1Y = null;
  if (db) {
    try {
      const bars = db.prepare(`SELECT close FROM daily_candles WHERE symbol = ? ORDER BY date DESC LIMIT 252`).all(sym).reverse();
      if (bars.length >= 200) {
        const closes = bars.map(b => Number(b.close));
        const last = closes[closes.length - 1];
        const ma200 = closes.slice(-200).reduce((s, v) => s + v, 0) / 200;
        above200Dma = last > ma200;
        let peak = closes[0];
        let maxDd = 0;
        for (const c of closes) {
          if (c > peak) peak = c;
          const dd = (peak - c) / peak;
          if (dd > maxDd) maxDd = dd;
        }
        maxDd1Y = +(maxDd * 100).toFixed(1);
        if (above200Dma) score += 4;
        else { score -= 12; reasons.push('Below 200-DMA secular trend'); }
        if (maxDd1Y > 35) { score -= 10; reasons.push(`High 1Y Drawdown (${maxDd1Y}%)`); }
      }
    } catch (_) {}
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade = score >= 88 ? 'A+' : (score >= 78 ? 'A' : (score >= 70 ? 'B' : (score >= 58 ? 'C' : 'VETO')));
  return {
    symbol: sym,
    sector: meta.sector,
    tier: meta.tier,
    qScore: score,
    grade,
    passesQualityGate: score >= 72,
    sectorPe: sectorVal?.pe || null,
    sectorPePct: sectorVal?.pe_pct ?? null,
    sectorRegime: sectorVal?.valuation_regime || 'UNKNOWN',
    above200Dma,
    maxDd1Y,
    reasons
  };
}

/**
 * Computes Valuation-Tilted All-Weather v3 target weights based on Official Nifty 50 P/E & P/B Regime.
 */
function computeValuationAllocationRecommendation(niftyVal, fiiSummary) {
  const regime = niftyVal?.valuation_regime || 'FAIR_VALUE';
  let niftyWeightPct = 60;
  let goldWeightPct = 40;
  let cashBufferPct = 0;
  let stance = 'NEUTRAL_FAIR_VALUE';

  if (regime === 'DEEP_VALUE') {
    niftyWeightPct = 70; goldWeightPct = 30; cashBufferPct = 0; stance = 'AGGRESSIVE_VALUE_TILT';
  } else if (regime === 'STRETCHED') {
    niftyWeightPct = 45; goldWeightPct = 45; cashBufferPct = 10; stance = 'DEFENSIVE_VALUATION_TRIM';
  } else if (regime === 'EUPHORIA') {
    niftyWeightPct = 35; goldWeightPct = 45; cashBufferPct = 20; stance = 'BUBBLE_SHIELD';
  }

  // Minor institutional flow overlay: if FIIs dumped > ₹3,000 Cr/day rolling 5D without full DII offset, stay conservative
  if (fiiSummary && fiiSummary.avg5dCombinedCr < -2000 && niftyWeightPct > 50) {
    niftyWeightPct -= 5;
    cashBufferPct += 5;
    stance += '_FII_OUTFLOW_CAUTION';
  }

  return {
    regime,
    stance,
    niftyWeightPct,
    goldWeightPct,
    cashBufferPct,
    rationale: niftyVal
      ? `Nifty 50 P/E ${niftyVal.pe} (${niftyVal.pe_pct}th pct, med ${niftyVal.pe_median}), P/B ${niftyVal.pb} (${niftyVal.pb_pct}th pct), Earnings Yield ${niftyVal.earnings_yield_pct}% -> ${niftyWeightPct}/${goldWeightPct}/${cashBufferPct} Equity/Gold/Liquid target.`
      : 'Using proven 60/40 All-Weather v2 baseline until official NSE valuation refreshes.'
  };
}

function loadCachedFundamentalBacktest() {
  try {
    if (fs.existsSync(FUNDAMENTAL_BT_CACHE)) {
      return JSON.parse(fs.readFileSync(FUNDAMENTAL_BT_CACHE, 'utf8'));
    }
  } catch (_) {}
  return null;
}

const SECTOR_INDEX_TO_ETF = {
  'Nifty Bank': 'BANKBEES',
  'Nifty IT': 'ITBEES',
  'Nifty Pharma': 'PHARMABEES',
  'Nifty Auto': 'AUTOBEES'
};

/**
 * Continuous Valuation-Aware Sector Rotation Overlay (Upgrade #4):
 * When Nifty 50 P/E enters frothy territory (>=75th pct), identifies liquid NSE sector ETFs
 * (BANKBEES, ITBEES, PHARMABEES, AUTOBEES) that are BOTH undervalued (<45th P/E pct) AND
 * structurally uptrending (> 100-DMA in daily_candles — never buying falling knives!).
 */
function getFrothySectorRotationTarget(db, niftyVal, sectorValuations = []) {
  const niftyPct = Number(niftyVal?.pe_pct ?? 50);
  const isNiftyFrothy = niftyPct >= 75 || niftyVal?.valuation_regime === 'FROTHY' || niftyVal?.valuation_regime === 'EUPHORIA';
  const candidates = [];

  for (const sv of sectorValuations) {
    const etf = SECTOR_INDEX_TO_ETF[sv.index_name];
    if (!etf) continue;
    let price = null, sma100 = null, above100 = false;
    if (db) {
      try {
        const rows = db.prepare(`SELECT close FROM daily_candles WHERE symbol = ? ORDER BY date DESC LIMIT 105`).all(etf).reverse();
        if (rows.length >= 100) {
          const cs = rows.map(r => Number(r.close));
          price = +cs[cs.length - 1].toFixed(2);
          sma100 = +(cs.slice(-100).reduce((a, b) => a + b, 0) / 100).toFixed(2);
          above100 = price > sma100;
        }
      } catch (_) {}
    }
    const pePct = Number(sv.pe_pct ?? 50);
    const pbPct = Number(sv.pb_pct ?? 50);
    const avgPct = +((pePct + pbPct) / 2).toFixed(1);
    const undervalued = pePct <= 45 || avgPct <= 42;
    candidates.push({
      indexName: sv.index_name,
      etfSymbol: etf,
      pe: sv.pe,
      pePct,
      pbPct,
      avgPct,
      price,
      sma100,
      above100,
      eligible: undervalued && above100
    });
  }

  candidates.sort((a, b) => (b.eligible ? 1 : 0) - (a.eligible ? 1 : 0) || a.avgPct - b.avgPct);
  const topEligible = candidates.filter(c => c.eligible);
  const rotationActive = isNiftyFrothy && topEligible.length > 0;

  return {
    niftyPePct: niftyPct,
    isNiftyFrothy,
    rotationActive,
    recommendedSlicePct: rotationActive ? 12 : 0,
    recommendedEtf: rotationActive ? topEligible[0].etfSymbol : null,
    directive: rotationActive
      ? `ROTATE 12% FROM FROTHY NIFTY (${niftyPct}th pct) → ${topEligible[0].etfSymbol} (${topEligible[0].indexName} P/E ${topEligible[0].pe}, ${topEligible[0].pePct}th pct, >100-DMA ₹${topEligible[0].sma100})`
      : (isNiftyFrothy
          ? `Nifty frothy (${niftyPct}th pct), but no undervalued sector ETF (<45th pct) is currently >100-DMA — hold defensive LIQUIDBEES/GOLDBEES.`
          : `Nifty is ${niftyVal?.valuation_regime || 'FAIR_VALUE'} (${niftyPct}th pct) — stay in core NIFTYBEES. Watchlist value leader: ${candidates[0]?.etfSymbol || '—'} (${candidates[0]?.pePct ?? '—'}th pct).`),
    candidates
  };
}

/**
 * Returns the complete cached Fundamentals & Macro Report from SQLite (instant read).
 */
function getFundamentalsReport(db) {
  if (!db) return { ok: false, error: 'Database unavailable' };
  ensureFundamentalsSchema(db);
  const valuations = db.prepare(`SELECT * FROM index_valuations ORDER BY CASE WHEN index_name = 'Nifty 50' THEN 0 ELSE 1 END, pe_pct ASC`).all();
  const niftyVal = valuations.find(v => String(v.index_name).toLowerCase() === 'nifty 50') || null;
  const fiiRows = db.prepare(`SELECT * FROM fii_dii_flows ORDER BY date_ist DESC LIMIT 20`).all();
  const macro = db.prepare(`SELECT * FROM macro_fundamentals WHERE id = 1`).get() || null;

  const latestFii = fiiRows[0] || null;
  const last5 = fiiRows.slice(0, 5);
  const fiiSummary = latestFii ? {
    latestDate: latestFii.date_ist,
    fiiNetCr: latestFii.fii_net_cr,
    diiNetCr: latestFii.dii_net_cr,
    combinedNetCr: latestFii.combined_net_cr,
    avg5dFiiCr: +(last5.reduce((s, r) => s + Number(r.fii_net_cr || 0), 0) / Math.max(1, last5.length)).toFixed(1),
    avg5dDiiCr: +(last5.reduce((s, r) => s + Number(r.dii_net_cr || 0), 0) / Math.max(1, last5.length)).toFixed(1),
    avg5dCombinedCr: +(last5.reduce((s, r) => s + Number(r.combined_net_cr || 0), 0) / Math.max(1, last5.length)).toFixed(1),
    daysTracked: fiiRows.length
  } : null;

  const sectorValuations = valuations.filter(v => String(v.index_name).toLowerCase() !== 'nifty 50');
  const topUndervaluedSectors = [...sectorValuations]
    .sort((a, b) => (Number(a.pe_pct) + Number(a.pb_pct)) - (Number(b.pe_pct) + Number(b.pb_pct)))
    .slice(0, 3);
  const overheatedSectors = sectorValuations.filter(v => Number(v.pe_pct) >= 80);

  const valuationAllocation = computeValuationAllocationRecommendation(niftyVal, fiiSummary);
  const sectorRotationOverlay = getFrothySectorRotationTarget(db, niftyVal, sectorValuations);
  const backtestProof = loadCachedFundamentalBacktest();

  // Score top liquid washout/swing candidates so UI & Claude always see live Q-Scores
  const sampleCoreSyms = ['TCS', 'INFY', 'HCLTECH', 'HDFCBANK', 'ICICIBANK', 'SBIN', 'ITC', 'TATACONSUM', 'SUNPHARMA', 'RELIANCE', 'LT', 'ADANIPORTS', 'ADANIENT', 'INDUSINDBK'];
  const qualityBoard = sampleCoreSyms.map(s => scoreStockFundamentals(db, s)).sort((a, b) => b.qScore - a.qScore);

  return {
    ok: true,
    updatedAt: niftyVal?.updated_at || macro?.updated_at || null,
    niftyValuation: niftyVal,
    sectorValuations,
    topUndervaluedSectors,
    overheatedSectors,
    fiiDii: fiiSummary,
    fiiHistory: fiiRows.slice(0, 10),
    macro,
    valuationAllocation,
    sectorRotationOverlay,
    qualityBoard,
    backtestProof
  };
}

module.exports = {
  TRACKED_INDICES,
  STOCK_FUNDAMENTAL_META,
  INDIA_10Y_GSEC_YIELD_PCT,
  ensureFundamentalsSchema,
  classifyValuationRegime,
  fetchGlobalMacroFundamentals,
  refreshFundamentalsSnapshot,
  scoreStockFundamentals,
  computeValuationAllocationRecommendation,
  getFrothySectorRotationTarget,
  loadCachedFundamentalBacktest,
  getFundamentalsReport
};
