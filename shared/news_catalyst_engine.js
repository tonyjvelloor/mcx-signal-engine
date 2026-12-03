/**
 * shared/news_catalyst_engine.js — Live India Market News, Macro & Corporate Catalyst Engine
 *
 * Fetches real, free, live RSS financial headlines from official Indian & global market feeds
 * (Economic Times Markets, Moneycontrol, LiveMint Markets, Google News India NSE/RBI/Gold),
 * deduplicates and persists them in SQLite (`market_news_catalysts`), scores macro & stock-level
 * sentiment + event risk, and blocks blind entries into adverse news traps.
 *
 * Zero assumptions: every sentiment score and stock catalyst tag is backed by exact headlines,
 * timestamps, and source links.
 */
const crypto = require('crypto');

const RSS_FEEDS = [
  { id: 'ET_MARKETS', source: 'Economic Times Markets', url: 'https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms' },
  { id: 'ET_STOCKS', source: 'Economic Times Stocks', url: 'https://economictimes.indiatimes.com/markets/stocks/rssfeeds/2146842.cms' },
  { id: 'LIVEMINT_MKTS', source: 'LiveMint Markets', url: 'https://www.livemint.com/rss/markets' },
  { id: 'GNEWS_INDIA_MKT', source: 'Google News India Markets', url: 'https://news.google.com/rss/search?q=(Nifty+OR+Sensex+OR+RBI+OR+FII+OR+Gold+India)+when:2d&hl=en-IN&gl=IN&ceid=IN:en' }
];

// Map common news aliases -> NSE trading symbols
const SYMBOL_ALIASES = {
  NIFTYBEES: ['nifty 50', 'nifty50', 'nifty', 'sensex', 'indian equities', 'dalal street', 'fii'],
  GOLDBEES: ['gold', 'bullion', 'mcx gold', 'gold etf', 'safe haven', 'precious metal'],
  BANKBEES: ['bank nifty', 'nifty bank', 'rbi', 'banking sector', 'psu banks', 'private banks'],
  ITBEES: ['nifty it', 'it stocks', 'it sector', 'software exporters'],
  RELIANCE: ['reliance industries', 'reliance', 'ril', 'jio'],
  HDFCBANK: ['hdfc bank', 'hdfcbank'],
  ICICIBANK: ['icici bank', 'icicibank'],
  SBIN: ['state bank of india', 'sbi ', 'sbin'],
  KOTAKBANK: ['kotak mahindra', 'kotak bank'],
  AXISBANK: ['axis bank'],
  INFY: ['infosys', 'infy'],
  TCS: ['tcs', 'tata consultancy'],
  HCLTECH: ['hcl tech', 'hcltech', 'hcl technologies'],
  WIPRO: ['wipro'],
  TECHM: ['tech mahindra'],
  BHARTIARTL: ['bharti airtel', 'airtel'],
  ITC: ['itc ltd', 'itc '],
  HINDUNILVR: ['hindustan unilever', 'hul '],
  LT: ['larsen & toubro', 'l&t', 'larsen and toubro'],
  SUNPHARMA: ['sun pharma', 'sun pharmaceutical'],
  CIPLA: ['cipla'],
  DRREDDY: ['dr reddy', 'drreddy'],
  MARUTI: ['maruti suzuki', 'maruti'],
  'M&M': ['mahindra & mahindra', 'm&m'],
  'BAJAJ-AUTO': ['bajaj auto'],
  EICHERMOT: ['eicher motors', 'royal enfield'],
  BAJFINANCE: ['bajaj finance'],
  BAJAJFINSV: ['bajaj finserv'],
  TITAN: ['titan company', 'titan '],
  ADANIPORTS: ['adani ports', 'adaniports'],
  ADANIENT: ['adani enterprises', 'adani group'],
  TATASTEEL: ['tata steel'],
  TMPV: ['tata motors', 'tmpv'],
  TATAMOTORS: ['tata motors'],
  TATACONSUM: ['tata consumer'],
  JSWSTEEL: ['jsw steel'],
  HINDALCO: ['hindalco'],
  NTPC: ['ntpc'],
  POWERGRID: ['power grid', 'powergrid'],
  ONGC: ['ongc'],
  COALINDIA: ['coal india'],
  BEL: ['bharat electronics', 'bel '],
  ASIANPAINT: ['asian paints'],
  ULTRACEMCO: ['ultratech cement', 'ultratech'],
  TRENT: ['trent ltd', 'trent '],
  ETERNAL: ['zomato', 'eternal ltd', 'blinkit'],
  SHRIRAMFIN: ['shriram finance'],
  INDUSINDBK: ['indusind bank'],
  JIOFIN: ['jio financial'],
  APOLLOHOSP: ['apollo hospitals'],
  NESTLEIND: ['nestle india'],
  GRASIM: ['grasim'],
  SBILIFE: ['sbi life'],
  HDFCLIFE: ['hdfc life']
};

const POSITIVE_KEYWORDS = [
  { re: /\b(rally|rallies|surges?|jumps?|soars?|record high|all-time high|breakout)\b/i, w: 2 },
  { re: /\b(beats? estimates|strong Q[1-4]|profit rises|net profit up|revenue jumps|margin expands|upgrade[ds]?|outperform|buy rating)\b/i, w: 2.5 },
  { re: /\b(rate cut|dovish|fii buying|fii inflows?|inflows?|gdp growth|cooling inflation|order win|contract win|dividend|buyback)\b/i, w: 2 },
  { re: /\b(rebound|recovers?|gains?|climbs?|bullish|optimism|easing tariff|trade deal)\b/i, w: 1.2 }
];

const NEGATIVE_KEYWORDS = [
  { re: /\b(crash|plunge[sd]?|slumps?|tumbles?|bloodbath|sell-?off|selloff|rout|panic|freefall)\b/i, w: 2.5 },
  { re: /\b(fraud|scam|sebi ban|sebi probe|ed raid|cbi|insolvency|default|whistleblower|accounting lapse|resigns abruptly)\b/i, w: 4.0, severe: true },
  { re: /\b(misses? estimates|profit falls|profit drops|net loss|guidance cut|downgrade[ds]?|underperform|sell rating|margin squeeze)\b/i, w: 2.5 },
  { re: /\b(rate hike|hawkish|tariff shock|trade war|geopolitical tension|war escalat|fii selling|fii outflows?|outflows?|inflation spikes?|crude surges?)\b/i, w: 2.0 },
  { re: /\b(falls?|drops?|slips?|declines?|weakness|bearish|drag|pressure|headwinds?|volatility spikes?|vix jumps?)\b/i, w: 1.2 }
];

const MACRO_EVENT_KEYWORDS = /\b(rbi|monetary policy|repo rate|us fed|fomc|cpi|inflation|gdp|budget|tariff|trump|geopolitic|fii|dii|crude oil|opec|rupee|vix|election|sebi)\b/i;

function ensureNewsSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_news_catalysts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      headline_hash TEXT UNIQUE NOT NULL,
      source TEXT NOT NULL,
      title TEXT NOT NULL,
      link TEXT,
      published_at TEXT,
      fetched_at TEXT NOT NULL,
      date_ist TEXT NOT NULL,
      sentiment_score REAL DEFAULT 0,
      sentiment_label TEXT DEFAULT 'NEUTRAL',
      severity TEXT DEFAULT 'NORMAL',
      is_macro INTEGER DEFAULT 0,
      matched_symbols TEXT DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS idx_news_date ON market_news_catalysts(date_ist, fetched_at DESC);
  `);
}

function getIstDateStr(d = new Date()) {
  const ist = new Date(d.getTime() + 5.5 * 3600000);
  return ist.toISOString().slice(0, 10);
}

function decodeXmlEntities(str = '') {
  return String(str)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssXml(xml, sourceName) {
  const items = [];
  const itemMatches = String(xml || '').match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of itemMatches.slice(0, 25)) {
    const titleM = block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const linkM = block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
    const pubM = block.match(/<pubDate\b[^>]*>([\s\S]*?)<\/pubDate>/i);
    const descM = block.match(/<description\b[^>]*>([\s\S]*?)<\/description>/i);
    const title = decodeXmlEntities(titleM?.[1] || '');
    if (!title || title.length < 12) continue;
    const desc = decodeXmlEntities(descM?.[1] || '').slice(0, 220);
    const link = decodeXmlEntities(linkM?.[1] || '');
    let pubIso = new Date().toISOString();
    if (pubM?.[1]) {
      const parsed = Date.parse(decodeXmlEntities(pubM[1]));
      if (!isNaN(parsed)) pubIso = new Date(parsed).toISOString();
    }
    items.push({ source: sourceName, title, desc, link, publishedAt: pubIso });
  }
  return items;
}

function analyzeHeadline(title, desc = '') {
  const text = `${title} ${desc}`.toLowerCase();
  let pos = 0;
  let neg = 0;
  let severeAdverse = false;

  for (const k of POSITIVE_KEYWORDS) {
    if (k.re.test(text)) pos += k.w;
  }
  for (const k of NEGATIVE_KEYWORDS) {
    if (k.re.test(text)) {
      neg += k.w;
      if (k.severe) severeAdverse = true;
    }
  }

  const rawScore = +(pos - neg).toFixed(2);
  const clamped = Math.max(-10, Math.min(10, rawScore));
  const sentimentLabel = severeAdverse
    ? 'SEVERE_NEGATIVE'
    : (clamped >= 1.5 ? 'BULLISH' : (clamped <= -1.5 ? 'BEARISH' : 'NEUTRAL'));
  const severity = severeAdverse ? 'HIGH' : (Math.abs(clamped) >= 3 ? 'MEDIUM' : 'NORMAL');
  const isMacro = MACRO_EVENT_KEYWORDS.test(text) ? 1 : 0;

  const matched = [];
  for (const [sym, aliases] of Object.entries(SYMBOL_ALIASES)) {
    if (aliases.some(a => text.includes(a))) matched.push(sym);
  }

  return {
    sentimentScore: clamped,
    sentimentLabel,
    severity,
    isMacro,
    matchedSymbols: matched
  };
}

async function fetchSingleFeed(feed, timeoutMs = 6000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(feed.url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0 Safari/537.36',
        'Accept': 'application/rss+xml, application/xml, text/xml, */*'
      }
    });
    if (!res.ok) return { ok: false, id: feed.id, error: `HTTP ${res.status}`, items: [] };
    const xml = await res.text();
    const items = parseRssXml(xml, feed.source);
    return { ok: true, id: feed.id, count: items.length, items };
  } catch (err) {
    return { ok: false, id: feed.id, error: err.message, items: [] };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches live India market RSS feeds, analyzes headlines, persists to SQLite,
 * and returns a complete Macro + Per-Symbol News Catalyst Digest.
 */
async function refreshNewsCatalysts(db, { feedFetcher = fetchSingleFeed, force = false } = {}) {
  ensureNewsSchema(db);
  const now = new Date();
  const dateIst = getIstDateStr(now);

  // Skip network refetch if refreshed within last 15 minutes (unless forced)
  if (db && !force) {
    try {
      const latest = db.prepare(`SELECT fetched_at FROM market_news_catalysts ORDER BY fetched_at DESC LIMIT 1`).get();
      if (latest?.fetched_at && (Date.now() - Date.parse(latest.fetched_at)) < 15 * 60 * 1000) {
        return getNewsCatalystSummary(db);
      }
    } catch (_) {}
  }

  const settled = await Promise.all(RSS_FEEDS.map(f => feedFetcher(f)));
  const feedStatus = settled.map(s => ({ id: s.id, ok: s.ok, count: s.items?.length || 0, error: s.error || null }));
  const allItems = settled.flatMap(s => s.items || []);

  let inserted = 0;
  if (db && allItems.length > 0) {
    const ins = db.prepare(`
      INSERT OR IGNORE INTO market_news_catalysts (
        headline_hash, source, title, link, published_at, fetched_at, date_ist,
        sentiment_score, sentiment_label, severity, is_macro, matched_symbols
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const nowIso = now.toISOString();
    for (const item of allItems) {
      const hash = crypto.createHash('sha1').update(item.title.toLowerCase().replace(/[^a-z0-9]/g, '')).digest('hex').slice(0, 20);
      const a = analyzeHeadline(item.title, item.desc);
      const r = ins.run(
        hash, item.source, item.title, item.link, item.publishedAt, nowIso, dateIst,
        a.sentimentScore, a.sentimentLabel, a.severity, a.isMacro, JSON.stringify(a.matchedSymbols)
      );
      if (r.changes > 0) inserted++;
    }
    // Keep table lean (retain last 7 days)
    try {
      const cutoff = getIstDateStr(new Date(Date.now() - 7 * 86400000));
      db.prepare(`DELETE FROM market_news_catalysts WHERE date_ist < ?`).run(cutoff);
    } catch (_) {}
  }

  const summary = getNewsCatalystSummary(db);
  summary.feedStatus = feedStatus;
  summary.newlyInserted = inserted;
  return summary;
}

/**
 * Reads recent cached headlines from SQLite (last 48h) and computes:
 *  - Macro News Sentiment Score (-100 to +100) & Event Risk Level
 *  - Per-Symbol Catalyst Status (`POSITIVE_TAILWIND`, `NEUTRAL`, `CAUTION_NEGATIVE`, `SEVERE_VETO`)
 *  - Top Macro & High-Impact Headlines
 */
function getNewsCatalystSummary(db, { lookbackHours = 48 } = {}) {
  const empty = {
    ok: true,
    updatedAt: null,
    totalHeadlines: 0,
    macroNewsScore: 0,
    macroNewsLabel: 'NEUTRAL',
    eventRiskLevel: 'NORMAL',
    bullishCount: 0,
    bearishCount: 0,
    severeAlerts: [],
    bySymbol: {},
    topHeadlines: []
  };
  if (!db) return empty;
  ensureNewsSchema(db);

  try {
    const cutoffIso = new Date(Date.now() - lookbackHours * 3600000).toISOString();
    const rows = db.prepare(`
      SELECT * FROM market_news_catalysts
      WHERE fetched_at >= ? OR published_at >= ?
      ORDER BY published_at DESC, fetched_at DESC
      LIMIT 150
    `).all(cutoffIso, cutoffIso);

    if (!rows.length) return empty;

    let macroSum = 0;
    let macroN = 0;
    let bullishCount = 0;
    let bearishCount = 0;
    const severeAlerts = [];
    const bySymbol = {};

    for (const r of rows) {
      const sc = Number(r.sentiment_score || 0);
      if (r.sentiment_label === 'BULLISH') bullishCount++;
      if (r.sentiment_label === 'BEARISH' || r.sentiment_label === 'SEVERE_NEGATIVE') bearishCount++;
      if (r.is_macro) {
        macroSum += sc;
        macroN++;
      }
      let syms = [];
      try { syms = JSON.parse(r.matched_symbols || '[]'); } catch (_) {}

      const item = {
        source: r.source,
        title: r.title,
        link: r.link,
        publishedAt: r.published_at,
        score: sc,
        label: r.sentiment_label,
        severity: r.severity,
        isMacro: Boolean(r.is_macro),
        symbols: syms
      };

      if (r.severity === 'HIGH' || r.sentiment_label === 'SEVERE_NEGATIVE') {
        severeAlerts.push(item);
      }

      for (const s of syms) {
        if (!bySymbol[s]) bySymbol[s] = { symbol: s, scoreSum: 0, count: 0, severeCount: 0, headlines: [] };
        bySymbol[s].scoreSum += sc;
        bySymbol[s].count++;
        if (r.sentiment_label === 'SEVERE_NEGATIVE') bySymbol[s].severeCount++;
        if (bySymbol[s].headlines.length < 4) bySymbol[s].headlines.push(item);
      }
    }

    // Finalize per-symbol verdict
    for (const s of Object.keys(bySymbol)) {
      const b = bySymbol[s];
      const avg = b.count > 0 ? +(b.scoreSum / b.count).toFixed(2) : 0;
      const verdict = b.severeCount > 0
        ? 'SEVERE_VETO'
        : (avg <= -1.2 ? 'CAUTION_NEGATIVE' : (avg >= 1.2 ? 'POSITIVE_TAILWIND' : 'NEUTRAL'));
      bySymbol[s] = {
        symbol: s,
        avgScore: avg,
        count: b.count,
        severeCount: b.severeCount,
        verdict,
        headlines: b.headlines
      };
    }

    const avgMacro = macroN > 0 ? macroSum / macroN : 0;
    const macroNewsScore = Math.max(-100, Math.min(100, Math.round(avgMacro * 25)));
    const macroNewsLabel = macroNewsScore >= 20 ? 'RISK_ON_NEWS' : (macroNewsScore <= -20 ? 'RISK_OFF_NEWS' : 'MIXED_NEUTRAL');
    const eventRiskLevel = (severeAlerts.length >= 2 || macroNewsScore <= -45)
      ? 'HIGH_EVENT_SHOCK'
      : (macroNewsScore <= -18 || bearishCount > bullishCount * 1.8 ? 'ELEVATED_HEADLINE_RISK' : 'NORMAL');

    return {
      ok: true,
      updatedAt: rows[0]?.fetched_at || null,
      totalHeadlines: rows.length,
      macroNewsScore,
      macroNewsLabel,
      eventRiskLevel,
      bullishCount,
      bearishCount,
      severeAlerts: severeAlerts.slice(0, 6),
      bySymbol,
      topHeadlines: rows.slice(0, 12).map(r => {
        let syms = [];
        try { syms = JSON.parse(r.matched_symbols || '[]'); } catch (_) {}
        return {
          source: r.source,
          title: r.title,
          link: r.link,
          publishedAt: r.published_at,
          score: Number(r.sentiment_score || 0),
          label: r.sentiment_label,
          severity: r.severity,
          isMacro: Boolean(r.is_macro),
          symbols: syms
        };
      })
    };
  } catch (err) {
    return { ...empty, ok: false, error: err.message };
  }
}

function getSymbolNewsCheck(db, symbol) {
  const sym = String(symbol || '').toUpperCase().replace(/^NSE:/, '');
  const summary = getNewsCatalystSummary(db);
  const symData = summary.bySymbol[sym] || null;
  if (!symData) {
    return {
      symbol: sym,
      verdict: summary.eventRiskLevel === 'HIGH_EVENT_SHOCK' ? 'CAUTION_MACRO_SHOCK' : 'CLEAR_NO_ADVERSE_NEWS',
      avgScore: 0,
      count: 0,
      headlines: [],
      macroEventRisk: summary.eventRiskLevel,
      macroNewsScore: summary.macroNewsScore
    };
  }
  return {
    ...symData,
    macroEventRisk: summary.eventRiskLevel,
    macroNewsScore: summary.macroNewsScore
  };
}

module.exports = {
  RSS_FEEDS,
  SYMBOL_ALIASES,
  ensureNewsSchema,
  parseRssXml,
  analyzeHeadline,
  refreshNewsCatalysts,
  getNewsCatalystSummary,
  getSymbolNewsCheck
};
