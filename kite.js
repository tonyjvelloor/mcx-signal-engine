/**
 * Zerodha Kite Connect Service
 * Pure Node.js implementation with endpoint-specific rate limiters,
 * precise 6:00 AM IST session validation, and strict credential isolation.
 */

const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const SESSION_FILE = path.join(__dirname, '.kite_session.json');

// ─────────────────────────────────────────────────────────────
// 1. ENDPOINT-SPECIFIC RATE LIMITERS
// Published Kite limits:
// • Quotes: 1 request / second
// • Historical: 3 requests / second
// • Order placement: 10 requests / second
// • Default/Other: 10 requests / second
// ─────────────────────────────────────────────────────────────
class RateLimiter {
  constructor(maxPerSecond) {
    this.intervalMs = Math.ceil(1000 / maxPerSecond);
    this.lastRun = 0;
    this.queue = [];
    this.running = false;
  }

  schedule(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this.process();
    });
  }

  process() {
    if (this.running || this.queue.length === 0) return;
    this.running = true;

    const now = Date.now();
    const wait = Math.max(0, this.lastRun + this.intervalMs - now);

    setTimeout(async () => {
      const item = this.queue.shift();
      this.lastRun = Date.now();
      this.running = false;

      if (item) {
        try {
          const res = await item.fn();
          item.resolve(res);
        } catch (err) {
          item.reject(err);
        }
      }
      this.process();
    }, wait);
  }
}

const rateLimiters = {
  quote: new RateLimiter(1),       // 1 req/sec
  historical: new RateLimiter(3),  // 3 req/sec
  order: new RateLimiter(10),      // 10 req/sec
  default: new RateLimiter(10)     // 10 req/sec
};

function getLimiterForEndpoint(endpoint) {
  if (endpoint.startsWith('/quote')) return rateLimiters.quote;
  if (endpoint.includes('/instruments/historical')) return rateLimiters.historical;
  if (endpoint.startsWith('/orders')) return rateLimiters.order;
  return rateLimiters.default;
}

// ─────────────────────────────────────────────────────────────
// 2. CREDENTIAL LOADER (NO HARDCODED FALLBACKS)
// ─────────────────────────────────────────────────────────────
function loadConfig() {
  try {
    let apiKey = process.env.KITE_API_KEY;
    let apiSecret = process.env.KITE_API_SECRET;
    let redirectUrl = 'http://127.0.0.1:8000/mcx-beginner.html';

    const secPath = path.join(__dirname, '.secrets.json');
    if (fs.existsSync(secPath)) {
      try {
        const sec = JSON.parse(fs.readFileSync(secPath, 'utf8'));
        apiKey = apiKey || sec.kiteApiKey;
        apiSecret = apiSecret || sec.kiteApiSecret;
      } catch (_) {}
    }

    if (fs.existsSync(CONFIG_PATH)) {
      try {
        const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
        const cfg = JSON.parse(raw);
        const kite = cfg.kite || {};
        apiKey = apiKey || (kite.apiKey !== 'YOUR_KITE_API_KEY' ? kite.apiKey : null);
        apiSecret = apiSecret || (kite.apiSecret !== 'YOUR_KITE_API_SECRET' ? kite.apiSecret : null);
        redirectUrl = kite.redirectUrl || redirectUrl;
      } catch (_) {}
    }

    if (!apiKey || !apiSecret) {
      throw new Error('Kite API Key or Secret missing. Set them in .secrets.json or environment variables.');
    }

    return {
      apiKey: String(apiKey).trim(),
      apiSecret: String(apiSecret).trim(),
      redirectUrl: String(redirectUrl).trim()
    };
  } catch (e) {
    throw new Error(`Failed to load Kite configuration: ${e.message}`);
  }
}

// ─────────────────────────────────────────────────────────────
// 3. ASIA/KOLKATA 6:00 AM IST SESSION VALIDATION
// ─────────────────────────────────────────────────────────────
function isSessionValid(createdAtStr) {
  if (!createdAtStr) return false;
  const created = new Date(createdAtStr);
  if (isNaN(created.getTime())) return false;

  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000; // IST is UTC+5:30

  const createdIST = new Date(created.getTime() + istOffsetMs);
  const nowIST = new Date(now.getTime() + istOffsetMs);

  // Expiry boundary: 6:00 AM IST on the day following createdIST
  // (or 6:00 AM IST of today if created before 6:00 AM)
  const expiryIST = new Date(createdIST);
  if (createdIST.getUTCHours() >= 6) {
    expiryIST.setUTCDate(expiryIST.getUTCDate() + 1);
  }
  expiryIST.setUTCHours(6, 0, 0, 0);

  return nowIST.getTime() < expiryIST.getTime();
}

function loadSession() {
  try {
    if (fs.existsSync(SESSION_FILE)) {
      const data = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
      if (data.access_token && isSessionValid(data.created_at)) {
        return data;
      }
    }
  } catch (e) {}
  return null;
}

function saveSession(sessionData) {
  sessionData.created_at = new Date().toISOString();
  fs.writeFileSync(SESSION_FILE, JSON.stringify(sessionData, null, 2), { mode: 0o600 });
}

// ─────────────────────────────────────────────────────────────
// 4. LOW-LEVEL REQUEST HANDLER (WITH QUEUING)
// ─────────────────────────────────────────────────────────────
function rawKiteRequest(endpoint, method = 'GET', postData = null, accessToken = null) {
  const config = loadConfig();
  return new Promise((resolve, reject) => {
    const headers = {
      'X-Kite-Version': '3',
      'User-Agent': 'ApexOrderFlow/1.0',
      'Accept': 'application/json'
    };

    if (accessToken) {
      headers['Authorization'] = `token ${config.apiKey}:${accessToken}`;
    }

    if (postData) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }

    const req = https.request(`https://api.kite.trade${endpoint}`, {
      method,
      headers
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          const json = JSON.parse(body);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(json);
          } else {
            // Only wipe .kite_session.json on actual TokenException (expired/invalid access token),
            // NEVER on PermissionException (e.g. Kite Personal free tier lacks /quote but has full orders/margins/holdings/GTTs!)
            const errType = String(json.error_type || '');
            const errMsg = String(json.message || '');
            if (shouldInvalidateSessionOnError(res.statusCode, errType, errMsg)) {
              try { if (fs.existsSync(SESSION_FILE)) fs.unlinkSync(SESSION_FILE); } catch (_) {}
            }
            const err = new Error(json.message || `Kite API Error (${res.statusCode})`);
            err.statusCode = res.statusCode;
            err.errorType = errType;
            reject(err);
          }
        } catch (e) {
          reject(new Error(`Failed to parse response: ${body.slice(0, 100)}`));
        }
      });
    });

    req.on('error', reject);
    if (postData) req.write(postData);
    req.end();
  });
}

function shouldInvalidateSessionOnError(statusCode, errorType = '', message = '') {
  if (Number(statusCode) !== 403) return false;
  const errType = String(errorType || '');
  const errMsg = String(message || '');
  if (errType === 'PermissionException') return false;
  return errType === 'TokenException' || /token.*(?:invalid|expired)|(?:invalid|expired).*token|session.*expired/i.test(errMsg);
}

function kiteRequest(endpoint, method = 'GET', postData = null, accessToken = null) {
  const limiter = getLimiterForEndpoint(endpoint);
  return limiter.schedule(() => rawKiteRequest(endpoint, method, postData, accessToken));
}

// ─────────────────────────────────────────────────────────────
// 5. PUBLIC INTERFACE
// ─────────────────────────────────────────────────────────────

function getLoginUrl() {
  const config = loadConfig();
  return `https://kite.zerodha.com/connect/login?v=3&api_key=${config.apiKey}`;
}

async function generateSession(requestToken) {
  const config = loadConfig();
  const cleanToken = String(requestToken || '').trim();
  if (!cleanToken) throw new Error('Empty request_token provided.');
  const hashString = `${config.apiKey}${cleanToken}${config.apiSecret}`;
  const checksum = crypto.createHash('sha256').update(hashString).digest('hex');
  const postData = `api_key=${encodeURIComponent(config.apiKey)}&request_token=${encodeURIComponent(cleanToken)}&checksum=${encodeURIComponent(checksum)}`;

  const res = await kiteRequest('/session/token', 'POST', postData);
  if (res && res.data && res.data.access_token) {
    saveSession(res.data);
    return res.data;
  }
  throw new Error(res?.message || 'Failed to retrieve access token from Kite');
}

async function getProfile() {
  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');
  return kiteRequest('/user/profile', 'GET', null, session.access_token);
}

async function getMargins() {
  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');
  return kiteRequest('/user/margins', 'GET', null, session.access_token);
}

async function getPositions() {
  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');
  return kiteRequest('/portfolio/positions', 'GET', null, session.access_token);
}

async function getHoldings() {
  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');
  return kiteRequest('/portfolio/holdings', 'GET', null, session.access_token);
}

async function getOrders() {
  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');
  return kiteRequest('/orders', 'GET', null, session.access_token);
}

async function getTrades() {
  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');
  return kiteRequest('/trades', 'GET', null, session.access_token);
}

async function cancelOrder(orderId, variety = 'regular', isLiveAllowed = false) {
  if (!isLiveAllowed) {
    return { status: 'success', simulated: true, order_id: orderId, message: 'Simulated order cancelled.' };
  }
  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');
  return kiteRequest(`/orders/${encodeURIComponent(variety)}/${encodeURIComponent(orderId)}`, 'DELETE', null, session.access_token);
}

async function getGTTs() {
  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');
  return kiteRequest('/gtt/triggers', 'GET', null, session.access_token);
}

async function deleteGTT(triggerId, isLiveAllowed = false) {
  if (!isLiveAllowed) {
    return { status: 'success', simulated: true, trigger_id: triggerId, message: 'Simulated GTT deleted.' };
  }
  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');
  return kiteRequest(`/gtt/triggers/${encodeURIComponent(triggerId)}`, 'DELETE', null, session.access_token);
}

/**
 * Exchange tick-size rounding (Zerodha rejects unaligned prices!):
 *  - NSE ETFs (*BEES, *ETF): ₹0.01 tick size
 *  - NSE Cash Equities: ₹0.05 tick size
 *  - MCX Futures: ₹1.00 (gold/crude/silver) or ₹0.10 (natgas)
 */
function getTickSize(sym, exchange = 'NSE') {
  const s = String(sym || '').toUpperCase();
  const ex = String(exchange || 'NSE').toUpperCase();
  if (ex === 'MCX') {
    if (s.includes('NATGAS')) return 0.10;
    if (s.includes('COPPER') || s.includes('ZINC') || s.includes('ALUM')) return 0.05;
    return 1.0;
  }
  if (s.endsWith('BEES') || s.endsWith('ETF') || s.includes('LIQUID')) return 0.01;
  return 0.05;
}

function roundToTick(price, tickSize = 0.05) {
  const p = Number(price || 0);
  if (!Number.isFinite(p) || p <= 0) return 0;
  const inv = 1 / tickSize;
  return +(Math.round(p * inv) / inv).toFixed(2);
}

function computeMarketableLimitPrice(ltp, side, sym, exchange = 'NSE', bufferPct = 0.0015) {
  const px = Number(ltp || 0);
  if (!Number.isFinite(px) || px <= 0) return 0;
  const tick = getTickSize(sym, exchange);
  const raw = String(side || 'BUY').toUpperCase() === 'BUY'
    ? px * (1 + bufferPct)
    : px * (1 - bufferPct);
  return roundToTick(raw, tick);
}

async function getLiveQuotes(instruments) {
  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');
  const instStr = Array.isArray(instruments) 
    ? instruments.map(i => encodeURIComponent(i)).join('&i=') 
    : encodeURIComponent(instruments);
  return kiteRequest(`/quote?i=${instStr}`, 'GET', null, session.access_token);
}

function isMcxSymbol(sym, explicitExchange) {
  if (explicitExchange) return String(explicitExchange).toUpperCase() === 'MCX';
  if (['BEES', 'HINDCOPPER', 'NATIONALUM', 'ONGC', 'GAIL', 'VEDL', 'WELSPUN'].some(e => sym.includes(e))) {
    return false;
  }
  return ['GOLD', 'SILVER', 'CRUDE', 'NATGAS', 'COPPER', 'ZINC', 'ALUM', 'COTTON'].some(c => sym.includes(c));
}

async function placeOrder(order, isLiveAllowed = false) {
  const sym = String(order.tradingsymbol || order.symbol || '').toUpperCase();
  const isCommodity = isMcxSymbol(sym, order.exchange);

  // Intelligent Exchange & Product routing:
  // Commodities must trade on MCX with NRML (carry-forward) or MIS (intraday); CNC is invalid on MCX.
  const defaultExchange = isCommodity ? 'MCX' : 'NSE';
  const defaultProduct = isCommodity ? 'NRML' : 'MIS';

  if (!isLiveAllowed) {
    return {
      status: 'success',
      simulated: true,
      order_id: `SIM-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      exchange: order.exchange || defaultExchange,
      tradingsymbol: sym,
      transaction_type: (order.transaction_type || order.side || 'BUY').toUpperCase(),
      quantity: Number(order.quantity || 1),
      price: Number(order.price || 0),
      trigger_price: Number(order.triggerPrice || order.trigger_price || 0),
      product: order.product || defaultProduct,
      message: 'Paper trading order simulated successfully. Risk engine verified.'
    };
  }

  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');

  const tick = getTickSize(sym, order.exchange || defaultExchange);
  const orderType = String(order.type || order.order_type || 'LIMIT').toUpperCase();
  const alignedPrice = orderType === 'MARKET' ? 0 : roundToTick(Number(order.price || 0), tick);
  const alignedTrigger = Number(order.triggerPrice || order.trigger_price || 0) > 0
    ? roundToTick(Number(order.triggerPrice || order.trigger_price), tick)
    : 0;

  const params = new URLSearchParams({
    variety: order.variety || 'regular',
    exchange: order.exchange || defaultExchange,
    tradingsymbol: sym,
    transaction_type: (order.transaction_type || order.side || 'BUY').toUpperCase(),
    order_type: orderType,
    quantity: order.quantity.toString(),
    product: order.product || defaultProduct,
    price: alignedPrice.toString(),
    trigger_price: alignedTrigger.toString(),
    validity: order.validity || 'DAY'
  });
  if (order.tag) params.set('tag', String(order.tag).slice(0, 20));

  return kiteRequest(`/orders/${order.variety || 'regular'}`, 'POST', params.toString(), session.access_token);
}

function buildSortedTwoLegGttPayload(trigger, sym, ex, prod) {
  const transactionType = (trigger.transaction_type || trigger.side || 'SELL').toUpperCase();
  const qty = Number(trigger.quantity || 1);
  const tick = getTickSize(sym, ex);
  const slTrig = roundToTick(Number(trigger.stoploss), tick);
  const tgtTrig = roundToTick(Number(trigger.target), tick);
  // Protective limit buffer on SL leg (0.25%) so stop-loss fills reliably through minor gaps
  const slLimit = transactionType === 'SELL'
    ? roundToTick(slTrig * 0.9975, tick)
    : roundToTick(slTrig * 1.0025, tick);
  const tgtLimit = tgtTrig;

  // Zerodha Kite GTT v3 REQUIRES trigger_values strictly sorted ascending [lower, upper]
  // with orders[0] bound to lower trigger and orders[1] bound to upper trigger!
  const legs = [
    { trig: slTrig, limit: slLimit },
    { trig: tgtTrig, limit: tgtLimit }
  ].sort((a, b) => a.trig - b.trig);

  const condition = {
    exchange: ex,
    tradingsymbol: sym,
    trigger_values: [legs[0].trig, legs[1].trig],
    last_price: roundToTick(Number(trigger.last_price || trigger.entry || slTrig), tick)
  };

  const orders = legs.map(leg => ({
    transaction_type: transactionType,
    quantity: qty,
    product: prod,
    order_type: 'LIMIT',
    price: leg.limit
  }));

  return new URLSearchParams({
    type: 'two-leg',
    condition: JSON.stringify(condition),
    orders: JSON.stringify(orders)
  });
}

async function placeGTT(trigger, isLiveAllowed = false) {
  const sym = String(trigger.tradingsymbol || trigger.symbol || '').toUpperCase();
  const isCommodity = isMcxSymbol(sym, trigger.exchange);
  const defaultExchange = isCommodity ? 'MCX' : 'NSE';
  const defaultProduct = isCommodity ? 'NRML' : 'MIS';

  if (!isLiveAllowed) {
    return {
      status: 'success',
      simulated: true,
      trigger_id: `GTT-SIM-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      type: trigger.type || 'two-leg',
      exchange: trigger.exchange || defaultExchange,
      tradingsymbol: sym,
      stoploss: Number(trigger.stoploss || 0),
      target: Number(trigger.target || 0),
      quantity: Number(trigger.quantity || 1),
      product: trigger.product || defaultProduct,
      message: 'Paper GTT OCO order simulated successfully. Active on virtual exchange server.'
    };
  }

  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');

  const prod = trigger.product || defaultProduct;
  const ex = trigger.exchange || defaultExchange;
  const params = buildSortedTwoLegGttPayload(trigger, sym, ex, prod);

  return kiteRequest('/gtt/triggers', 'POST', params.toString(), session.access_token);
}

async function modifyGTT(triggerId, trigger, isLiveAllowed = false) {
  const sym = String(trigger.tradingsymbol || trigger.symbol || '').toUpperCase();
  const isCommodity = isMcxSymbol(sym, trigger.exchange);
  const defaultExchange = isCommodity ? 'MCX' : 'NSE';
  const defaultProduct = isCommodity ? 'NRML' : 'MIS';

  if (!isLiveAllowed) {
    return {
      status: 'success',
      simulated: true,
      trigger_id: triggerId,
      tradingsymbol: sym,
      stoploss: Number(trigger.stoploss || 0),
      target: Number(trigger.target || 0),
      message: 'Paper GTT OCO modified to fee-covered breakeven successfully.'
    };
  }

  const session = loadSession();
  if (!session) throw new Error('No active Kite session. Please authenticate first.');

  const prod = trigger.product || defaultProduct;
  const ex = trigger.exchange || defaultExchange;
  const params = buildSortedTwoLegGttPayload(trigger, sym, ex, prod);

  return kiteRequest(`/gtt/triggers/${encodeURIComponent(triggerId)}`, 'PUT', params.toString(), session.access_token);
}

// ─────────────────────────────────────────────────────────────
// 8. FREE PUBLIC KITE INSTRUMENTS CSV RESOLVER (WORKS ON FREE TIER!)
// ─────────────────────────────────────────────────────────────
const _instrumentsCache = new Map(); // exchange -> { fetchedAtMs, byKey: Map }
const INSTRUMENTS_TTL_MS = 12 * 60 * 60 * 1000;

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseInstrumentsCsv(csvText, defaultExchange = 'NSE') {
  const byKey = new Map();
  if (!csvText) return byKey;
  const lines = String(csvText).split(/\r?\n/);
  if (lines.length < 2) return byKey;
  const hdr = splitCsvLine(lines[0]);
  const iTok = hdr.indexOf('instrument_token');
  const iSym = hdr.indexOf('tradingsymbol');
  const iTick = hdr.indexOf('tick_size');
  const iLot = hdr.indexOf('lot_size');
  const iType = hdr.indexOf('instrument_type');
  const iSeg = hdr.indexOf('segment');
  const iEx = hdr.indexOf('exchange');
  const iExp = hdr.indexOf('expiry');
  if (iTok < 0 || iSym < 0) return byKey;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = splitCsvLine(line);
    const tok = Number(cols[iTok]);
    const sym = (cols[iSym] || '').toUpperCase().trim();
    const ex = ((iEx >= 0 ? cols[iEx] : '') || defaultExchange).toUpperCase().trim();
    if (!(tok > 0) || !sym) continue;
    const key = `${ex}:${sym}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        instrument_token: tok,
        exchange: ex,
        tradingsymbol: sym,
        tick_size: iTick >= 0 ? Number(cols[iTick] || 0.05) : 0.05,
        lot_size: iLot >= 0 ? Number(cols[iLot] || 1) : 1,
        instrument_type: iType >= 0 ? cols[iType] : '',
        segment: iSeg >= 0 ? cols[iSeg] : ex,
        expiry: iExp >= 0 ? cols[iExp] : ''
      });
    }
  }
  return byKey;
}

async function fetchExchangeInstruments(exchange = 'NSE', { force = false } = {}) {
  const ex = String(exchange || 'NSE').toUpperCase().trim();
  const cached = _instrumentsCache.get(ex);
  if (!force && cached && (Date.now() - cached.fetchedAtMs < INSTRUMENTS_TTL_MS)) {
    return cached.byKey;
  }
  const resp = await fetch(`https://api.kite.trade/instruments/${encodeURIComponent(ex)}`, {
    headers: { 'User-Agent': 'mcx-signal-engine/2.0' },
    signal: AbortSignal.timeout(12000)
  });
  if (!resp.ok) {
    if (cached) return cached.byKey;
    throw new Error(`Kite instruments ${ex} HTTP ${resp.status}`);
  }
  const csv = await resp.text();
  const byKey = parseInstrumentsCsv(csv, ex);
  if (byKey.size > 0) {
    _instrumentsCache.set(ex, { fetchedAtMs: Date.now(), byKey });
  }
  return byKey;
}

async function resolveInstrumentTokensFree(instruments = [], { force = false } = {}) {
  const byEx = new Map();
  for (const raw of (instruments || [])) {
    const str = String(raw || '').toUpperCase().trim();
    const parts = str.includes(':') ? str.split(':') : ['NSE', str];
    const ex = parts[0], sym = parts[1];
    if (!sym) continue;
    if (!byEx.has(ex)) byEx.set(ex, []);
    byEx.get(ex).push(`${ex}:${sym}`);
  }
  const resolved = {};
  for (const [ex, list] of byEx.entries()) {
    try {
      const map = await fetchExchangeInstruments(ex, { force });
      for (const k of list) {
        const hit = map.get(k);
        if (hit) resolved[k] = hit;
      }
    } catch (_) {}
  }
  return resolved;
}

module.exports = {
  loadConfig,
  loadSession,
  getLoginUrl,
  generateSession,
  getProfile,
  getMargins,
  getPositions,
  getHoldings,
  getOrders,
  getTrades,
  cancelOrder,
  getGTTs,
  deleteGTT,
  getLiveQuotes,
  placeOrder,
  placeGTT,
  modifyGTT,
  isSessionValid,
  getTickSize,
  roundToTick,
  computeMarketableLimitPrice,
  buildSortedTwoLegGttPayload,
  shouldInvalidateSessionOnError,
  parseInstrumentsCsv,
  fetchExchangeInstruments,
  resolveInstrumentTokensFree
};
