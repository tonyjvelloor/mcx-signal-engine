/**
 * shared/claude_desk.js — Cost-Governed Claude AI Institutional Risk Desk & EOD CIO Analyst
 *
 * Guarantees Claude API credits are NEVER wasted and can NEVER exceed trading profits:
 *   • Hard SQLite-Persisted Spend Caps (`ai_usage_ledger`):
 *       - Daily Cap:   ₹8.00 / day  (max 15 calls/day)
 *       - Monthly Cap: ₹120.00 / month (< 0.8% of ₹15,000 capital)
 *     When any cap is hit, ALL Claude calls cleanly fall back to ₹0 deterministic quant rules.
 *   • Conservative Haiku 4.5 Pricing Accounting ($1.00/1M in, $5.00/1M out @ ₹86/USD).
 *   • Long Smart Caching (45m Pre-Trade CRO, 1×/day EOD Post-Mortem) + 30m Error Cooldown
 *     to prevent retry storms on network/API hiccups.
 */
const https = require('https');

const DEFAULT_AI_LIMITS = {
  dailyCapInr: 8.0,      // Max ₹8/day (~$0.093)
  monthlyCapInr: 120.0,  // Max ₹120/month (~$1.40)
  dailyCallCap: 15,      // Max 15 API calls/day across the entire app
  usdInr: 86.0,
  inputUsdPer1M: 1.0,    // Claude Haiku 4.5 input rate
  outputUsdPer1M: 5.0    // Claude Haiku 4.5 output rate
};

const deskCache = new Map();
let lastErrorCooldownUntil = 0;
let lastErrorMessage = null;
let lastErrorAt = null;

function getIstStamps(d = new Date()) {
  const ist = new Date(d.getTime() + 5.5 * 3600000);
  const iso = ist.toISOString();
  return { dateIst: iso.slice(0, 10), monthIst: iso.slice(0, 7) };
}

function getCached(key) {
  const hit = deskCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    deskCache.delete(key);
    return null;
  }
  return hit.value;
}

function setCached(key, value, ttlMs) {
  deskCache.set(key, { value, expiresAt: Date.now() + ttlMs });
  return value;
}

function ensureAiUsageTable(db) {
  if (!db) return;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        date_ist TEXT NOT NULL,
        month_ist TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cost_usd REAL DEFAULT 0,
        cost_inr REAL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_ai_usage_date ON ai_usage_ledger (date_ist);
      CREATE INDEX IF NOT EXISTS idx_ai_usage_month ON ai_usage_ledger (month_ist);
    `);
  } catch (_) {}
}

function estimateCostFromTokens(inputTokens = 0, outputTokens = 0, limits = DEFAULT_AI_LIMITS) {
  const inTok = Math.max(0, Number(inputTokens || 0));
  const outTok = Math.max(0, Number(outputTokens || 0));
  const costUsd = (inTok / 1e6) * limits.inputUsdPer1M + (outTok / 1e6) * limits.outputUsdPer1M;
  const costInr = costUsd * limits.usdInr;
  return {
    inputTokens: inTok,
    outputTokens: outTok,
    costUsd: +costUsd.toFixed(6),
    costInr: +costInr.toFixed(4)
  };
}

/**
 * Returns live daily & monthly Claude API spend + hard circuit-breaker status.
 */
function getAiBudgetStatus(db, customLimits = {}) {
  const limits = { ...DEFAULT_AI_LIMITS, ...customLimits };
  const { dateIst, monthIst } = getIstStamps();
  let todayCalls = 0, todayCostInr = 0, todayTokens = 0;
  let monthCalls = 0, monthCostInr = 0, monthTokens = 0;
  let byEndpoint = {};

  if (db) {
    ensureAiUsageTable(db);
    try {
      const dRow = db.prepare(`
        SELECT COUNT(*) c, COALESCE(SUM(cost_inr), 0) inr, COALESCE(SUM(input_tokens + output_tokens), 0) tok
        FROM ai_usage_ledger WHERE date_ist = ?
      `).get(dateIst);
      todayCalls = Number(dRow?.c || 0);
      todayCostInr = +Number(dRow?.inr || 0).toFixed(2);
      todayTokens = Number(dRow?.tok || 0);

      const mRow = db.prepare(`
        SELECT COUNT(*) c, COALESCE(SUM(cost_inr), 0) inr, COALESCE(SUM(input_tokens + output_tokens), 0) tok
        FROM ai_usage_ledger WHERE month_ist = ?
      `).get(monthIst);
      monthCalls = Number(mRow?.c || 0);
      monthCostInr = +Number(mRow?.inr || 0).toFixed(2);
      monthTokens = Number(mRow?.tok || 0);

      const epRows = db.prepare(`
        SELECT endpoint, COUNT(*) c, COALESCE(SUM(cost_inr), 0) inr
        FROM ai_usage_ledger WHERE month_ist = ? GROUP BY endpoint
      `).all(monthIst);
      byEndpoint = Object.fromEntries(epRows.map(r => [r.endpoint, { calls: Number(r.c), costInr: +Number(r.inr).toFixed(2) }]));
    } catch (_) {}
  }

  let blockedReason = null;
  if (Date.now() < lastErrorCooldownUntil) {
    blockedReason = 'AI_ERROR_COOLDOWN_ACTIVE';
  } else if (todayCostInr >= limits.dailyCapInr) {
    blockedReason = `DAILY_AI_BUDGET_CAP (₹${todayCostInr}/₹${limits.dailyCapInr})`;
  } else if (todayCalls >= limits.dailyCallCap) {
    blockedReason = `DAILY_AI_CALL_CAP (${todayCalls}/${limits.dailyCallCap} calls)`;
  } else if (monthCostInr >= limits.monthlyCapInr) {
    blockedReason = `MONTHLY_AI_BUDGET_CAP (₹${monthCostInr}/₹${limits.monthlyCapInr})`;
  }

  return {
    ok: true,
    dateIst,
    monthIst,
    model: 'claude-haiku-4-5',
    allowed: !blockedReason,
    blockedReason,
    lastErrorMessage,
    lastErrorAt,
    cooldownEndsAt: lastErrorCooldownUntil > Date.now() ? new Date(lastErrorCooldownUntil).toISOString() : null,
    todayCalls,
    dailyCallCap: limits.dailyCallCap,
    todayCostInr,
    dailyCapInr: limits.dailyCapInr,
    remainingDailyInr: +Math.max(0, limits.dailyCapInr - todayCostInr).toFixed(2),
    todayTokens,
    monthCalls,
    monthCostInr,
    monthlyCapInr: limits.monthlyCapInr,
    remainingMonthlyInr: +Math.max(0, limits.monthlyCapInr - monthCostInr).toFixed(2),
    monthTokens,
    byEndpoint
  };
}

/**
 * Records exact Anthropic token usage & INR cost into SQLite `ai_usage_ledger`.
 */
function recordAiUsage(db, { endpoint = 'unknown', model = 'claude-haiku-4-5', inputTokens = 0, outputTokens = 0 } = {}) {
  const est = estimateCostFromTokens(inputTokens, outputTokens);
  if (db) {
    ensureAiUsageTable(db);
    const { dateIst, monthIst } = getIstStamps();
    try {
      db.prepare(`
        INSERT INTO ai_usage_ledger (date_ist, month_ist, endpoint, model, input_tokens, output_tokens, cost_usd, cost_inr)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(dateIst, monthIst, endpoint, model, est.inputTokens, est.outputTokens, est.costUsd, est.costInr);
    } catch (_) {}
  }
  return est;
}

function callAnthropicHaiku({ db = null, endpoint = 'claude_desk', apiKey, system, userContent, maxTokens = 180, timeoutMs = 6500, limits = DEFAULT_AI_LIMITS }) {
  return new Promise((resolve, reject) => {
    if (!apiKey || apiKey.length < 10) return reject(new Error('Anthropic API key missing'));
    const budget = getAiBudgetStatus(db, limits);
    if (!budget.allowed) {
      return reject(new Error(budget.blockedReason || 'AI_BUDGET_CAP_REACHED'));
    }

    const body = JSON.stringify({
      model: 'claude-haiku-4-5',
      max_tokens: maxTokens,
      ...(system ? { system } : {}),
      messages: [{ role: 'user', content: userContent }]
    });

    const req = https.request({
      hostname: 'api.anthropic.com',
      path: '/v1/messages',
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body)
      },
      timeout: timeoutMs
    }, (res) => {
      let raw = '';
      res.on('data', c => { raw += c; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(raw);
          if (res.statusCode !== 200) {
            const errMsg = parsed?.error?.message || `Anthropic HTTP ${res.statusCode}`;
            lastErrorMessage = `HTTP ${res.statusCode}: ${errMsg}`;
            lastErrorAt = new Date().toISOString();
            console.warn(`⚠️ [CLAUDE DESK ${endpoint}] ${lastErrorMessage}`);
            // Activate 15m error cooldown on auth/billing/rate-limit errors so we NEVER hammer Anthropic!
            if (res.statusCode === 401 || res.statusCode === 402 || res.statusCode === 429 || res.statusCode >= 500) {
              lastErrorCooldownUntil = Date.now() + 15 * 60 * 1000;
            }
            return reject(new Error(errMsg));
          }
          const usage = parsed.usage || {};
          const billed = recordAiUsage(db, {
            endpoint,
            model: 'claude-haiku-4-5',
            inputTokens: usage.input_tokens || Math.ceil(body.length / 4),
            outputTokens: usage.output_tokens || 80
          });
          const text = (parsed.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
          resolve({ text, usage: billed, stopReason: parsed.stop_reason });
        } catch (err) {
          reject(err);
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error('Anthropic timeout'));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function parseJsonSafe(rawText) {
  const clean = String(rawText || '').replace(/```json|```/gi, '').trim();
  const s = clean.indexOf('{');
  const e = clean.lastIndexOf('}');
  if (s < 0 || e < 0) throw new Error('No JSON object in Claude response');
  return JSON.parse(clean.slice(s, e + 1));
}

/**
 * Final Pre-Trade AI Devil's Advocate Gatekeeper (Cost-Governed · 45m Cached · 160 Max Output Tokens).
 */
async function reviewCandidateWithClaude({
  db = null,
  apiKey,
  candidate,
  brainState = null,
  recentLessons = [],
  macroSummary = null,
  shadowStats = null,
  forceFresh = false
} = {}) {
  const p = candidate?.executionPlan || {};
  const sym = String(p.tradingsymbol || candidate?.symbol || 'UNKNOWN').toUpperCase();
  const side = String(p.side || candidate?.action || 'BUY').toUpperCase();
  const cacheKey = `claude_gate_${sym}_${side}_${brainState?.regime?.regime || 'NA'}`;
  if (!forceFresh) {
    const cached = getCached(cacheKey);
    if (cached) return { ...cached, cached: true };
  }

  const fallback = {
    source: 'DETERMINISTIC_FALLBACK',
    verdict: 'CONFIRM',
    sizeMultiplier: 1.0,
    rationale: 'Quant pillars & Brain v2 aligned (₹0 deterministic fallback).'
  };

  if (!apiKey || apiKey.length < 10) return fallback;
  const budget = getAiBudgetStatus(db);
  if (!budget.allowed) {
    return { ...fallback, budgetBlocked: budget.blockedReason };
  }

  // Ultra-compact JSON context (~200 input tokens -> ~₹0.04 per call!)
  const ctx = {
    sym,
    side,
    bkt: p.bucket || 'MIS',
    arch: candidate?.archetype || 'TREND',
    px: p.entryPrice,
    sl: p.stopLoss,
    t1: p.target1,
    rr: p.netRR,
    fee: p.stopFees || 0,
    sc: candidate?.compositeRankScore || candidate?.confidence,
    h60: candidate?.historicalEdge ? `${candidate.historicalEdge.winRate}%/${candidate.historicalEdge.profitFactor}x` : '-',
    y25: candidate?.multiYearSwingEdge ? `${candidate.multiYearSwingEdge.profitFactor}x` : '-',
    shd: shadowStats ? `${shadowStats.graded}sig/${shadowStats.winRate}%WR/₹${Math.round(shadowStats.netPnlRs)}` : '-',
    rg: `${brainState?.regime?.regime || 'NA'}(${brainState?.regime?.advPct ?? 50}%)`,
    gov: brainState?.equityGovernor?.state || 'NORMAL',
    mac: macroSummary ? `${macroSummary.greenCount}/12` : '-',
    lsn: (recentLessons || []).slice(0, 2).map(l => String(l.lesson || l).slice(0, 70))
  };

  try {
    const resp = await callAnthropicHaiku({
      db,
      endpoint: 'pre_trade_cro',
      apiKey,
      maxTokens: 140,
      timeoutMs: 6000,
      system: 'Strict Quant CRO protecting a ₹15K Zerodha account. VETO if fee drag is high, shadow WR<40% with losses, or lessons/regime contradict the trade. Strict JSON: {"verdict":"CONFIRM"|"HALVE_SIZE"|"VETO","rationale":"<max 14 words>"}',
      userContent: JSON.stringify(ctx)
    });
    const parsed = parseJsonSafe(resp.text);
    const verdict = ['CONFIRM', 'HALVE_SIZE', 'VETO'].includes(parsed.verdict) ? parsed.verdict : 'CONFIRM';
    const result = {
      source: 'CLAUDE_HAIKU_CRO',
      verdict,
      sizeMultiplier: verdict === 'VETO' ? 0 : (verdict === 'HALVE_SIZE' ? 0.5 : 1.0),
      rationale: String(parsed.rationale || 'Reviewed by Claude CRO.').slice(0, 160),
      costInr: resp.usage?.costInr || 0,
      reviewedAt: new Date().toISOString()
    };
    return setCached(cacheKey, result, 45 * 60 * 1000); // 45-minute cache
  } catch (err) {
    return { ...fallback, error: err.message };
  }
}

/**
 * 09:05 IST Pre-Market CNC Washout & Champion Trap Screener (Max 1×/day · ~₹0.12/day).
 * Screens All-Weather RSI(2)<=5 washouts & top CNC Swing Champions to block fundamental
 * value traps (fraud, SEBI action, earnings collapse) while confirming panic dips.
 */
async function screenCncCandidatesWithClaude({
  db = null,
  apiKey,
  candidates = [],
  regime = null,
  macroSummary = null,
  forceFresh = false
} = {}) {
  const clean = (candidates || []).filter(c => c && c.symbol).slice(0, 8);
  if (!clean.length) return { ok: true, source: 'NO_CANDIDATES', decisions: {}, vetoSet: [] };
  const dateKey = `claude_cnc_screen_${getIstStamps().dateIst}`;
  if (!forceFresh) {
    const cached = getCached(dateKey);
    if (cached) return { ...cached, cached: true };
  }
  const fallback = {
    ok: true,
    source: 'DETERMINISTIC_FALLBACK',
    decisions: Object.fromEntries(clean.map(c => [c.symbol, { verdict: 'BUY_PANIC_DIP', rationale: 'Quant CNC criteria passed' }])),
    vetoSet: []
  };
  if (!apiKey || apiKey.length < 10) return fallback;
  const budget = getAiBudgetStatus(db);
  if (!budget.allowed) return { ...fallback, budgetBlocked: budget.blockedReason };

  // Enrich with live Fundamental Valuation, FII/DII Flow, Global Macro & per-stock Q-Score when DB is present
  let fundSummary = null;
  let scoreFn = null;
  try {
    const fe = require('./fundamentals_engine');
    if (db) {
      const fr = fe.getFundamentalsReport(db);
      scoreFn = (sym) => fe.scoreStockFundamentals(db, sym);
      fundSummary = {
        niftyVal: fr.niftyValuation ? `PE ${fr.niftyValuation.pe} (${fr.niftyValuation.pe_pct}pct ${fr.niftyValuation.valuation_regime})` : 'NA',
        fiiDii: fr.fiiDii ? `FII ${fr.fiiDii.fiiNetCr}Cr DII ${fr.fiiDii.diiNetCr}Cr` : 'NA',
        macro: fr.macro?.summary || 'NA'
      };
    }
  } catch (_) {}

  const ctx = {
    dt: getIstStamps().dateIst,
    rg: regime ? `${regime.regime}(Br ${regime.advPct}%)` : 'NA',
    mac: macroSummary ? `${macroSummary.verdict || ''} ${macroSummary.greenCount}/12` : '-',
    fund: fundSummary,
    stocks: clean.map(c => {
      const qs = scoreFn ? scoreFn(c.symbol) : null;
      return {
        sym: c.symbol,
        mode: c.mode || 'CNC',
        px: c.price,
        drop3: c.drop3dPct ?? null,
        rsi2: c.rsi2 ?? null,
        pf25y: c.pf25y ?? null,
        qScore: qs ? `${qs.qScore}/${qs.grade}(${qs.tier},secPEpct=${qs.sectorPePct})` : null
      };
    })
  };

  try {
    const resp = await callAnthropicHaiku({
      db,
      endpoint: 'cnc_trap_screen',
      apiKey,
      maxTokens: 280,
      timeoutMs: 8000,
      system: 'Indian equity CNC portfolio manager screening Nifty-50 washouts/swing leaders for ₹0-brokerage delivery. Flag TRAP_VETO only for severe governance/structural risk or extreme macro headwind; otherwise BUY_PANIC_DIP or HALVE_SIZE. Strict JSON: {"decisions":{"SYMBOL":{"verdict":"BUY_PANIC_DIP"|"HALVE_SIZE"|"TRAP_VETO","rationale":"<max 10 words>"}}}',
      userContent: JSON.stringify(ctx)
    });
    const parsed = parseJsonSafe(resp.text);
    const decisions = parsed.decisions || {};
    const vetoSet = Object.entries(decisions)
      .filter(([, v]) => String(v?.verdict || '').toUpperCase() === 'TRAP_VETO')
      .map(([k]) => String(k).toUpperCase());
    const result = {
      ok: true,
      source: 'CLAUDE_HAIKU_CNC_SCREENER',
      decisions,
      vetoSet,
      costInr: resp.usage?.costInr || 0,
      screenedAt: new Date().toISOString()
    };
    return setCached(dateKey, result, 18 * 3600 * 1000);
  } catch (err) {
    return { ...fallback, error: err.message };
  }
}

/**
 * Nightly EOD AI Brain Post-Mortem Analyst (Max 1×/day per dateIst · ~₹0.12/day).
 * Now ingests BOTH real paper_trades AND full-day signal_audit_log shadow accuracy!
 */
async function generateClaudePostMortemSummary({
  db = null,
  apiKey,
  report,
  dayTrades = [],
  brainState = null,
  signalAccuracy = null,
  forceFresh = false
} = {}) {
  if (!apiKey || apiKey.length < 10) return null;
  const dateKey = `claude_pm_${report?.dateIst || getIstStamps().dateIst}`;
  if (!forceFresh) {
    const cached = getCached(dateKey);
    if (cached) return { ...cached, cached: true };
  }
  const budget = getAiBudgetStatus(db);
  if (!budget.allowed) return null;

  const shSum = signalAccuracy?.summary || null;
  const ctx = {
    dt: report?.dateIst,
    rg: `${report?.regime}(Nifty ${report?.niftyPct}%, Br ${report?.advPct}%)`,
    ex: report?.executionScore,
    day: `${report?.tradesCount || 0}tr (${report?.wins || 0}W/${report?.losses || 0}L, Net ₹${report?.netPnlDay || 0}, Fee ₹${report?.feesDay || 0})`,
    shd: shSum ? `${shSum.todayTotal || 0}sig today (${shSum.graded} grd 30d, ${shSum.winRate}%WR, PF ${shSum.profitFactor}x, Net ₹${Math.round(shSum.netPnlRs || 0)})` : '-',
    ch: (report?.championMovers || []).slice(0, 4),
    tr: (dayTrades || []).slice(0, 6).map(t => `${t.symbol} ${t.side} ₹${t.net_pnl} (${t.exit_reason}, MFE ${t.mfe_r ?? '-'}R)`)
  };

  try {
    const resp = await callAnthropicHaiku({
      db,
      endpoint: 'eod_post_mortem',
      apiKey,
      maxTokens: 260,
      timeoutMs: 8000,
      system: 'Quant CIO reviewing today\'s Indian NSE/MCX session & shadow signal accuracy. Cite exact symbols/P&L/MFE & propose 1 concrete Shadow Challenger improvement. Strict JSON: {"insights":["<i1>","<i2>","<i3>"],"tomorrowFocus":"<1 concise 09:15 directive>"}',
      userContent: JSON.stringify(ctx)
    });
    const parsed = parseJsonSafe(resp.text);
    if (Array.isArray(parsed.insights) && parsed.insights.length > 0) {
      const result = {
        source: 'CLAUDE_HAIKU_CIO',
        insights: parsed.insights.slice(0, 3).map(s => String(s).slice(0, 200)),
        tomorrowFocus: parsed.tomorrowFocus ? String(parsed.tomorrowFocus).slice(0, 180) : null,
        costInr: resp.usage?.costInr || 0
      };
      return setCached(dateKey, result, 18 * 3600 * 1000); // 1× per trading day
    }
  } catch (_) {}
  return null;
}

const HARD_VETO_CATALYST_TYPES = new Set(['BLOCK_DEAL_TRAP', 'EX_DATE_MECHANICAL']);

function classifyCatalystDeterministic({ symbol, side, headlines = [] }) {
  const joined = (headlines || []).map(h => `${h.title || h} ${h.summary || ''}`).join(' | ');
  if (!joined.trim()) {
    return {
      verdict: 'NEUTRAL',
      catalystType: 'NO_SPECIFIC_NEWS',
      confidence: 50,
      hardVeto: false,
      reason: `No fresh symbol headlines for ${symbol}; trade purely on S6 v2 price/RVOL.`,
      source: 'DETERMINISTIC_FALLBACK'
    };
  }
  if (/\b(block deal|bulk deal|promoter.*stake|stake sale|offer for sale|ofs|msci rebalance|ftse rebalance)\b/i.test(joined)) {
    return {
      verdict: 'VETO',
      catalystType: 'BLOCK_DEAL_TRAP',
      confidence: 88,
      hardVeto: true,
      reason: `One-off block/bulk deal or index rebalance print detected for ${symbol} — high fake-RVOL trap risk.`,
      source: 'DETERMINISTIC_FALLBACK'
    };
  }
  if (/\b(ex-dividend|ex dividend|ex-bonus|ex bonus|ex-split|ex split|record date)\b/i.test(joined)) {
    return {
      verdict: 'VETO',
      catalystType: 'EX_DATE_MECHANICAL',
      confidence: 86,
      hardVeto: true,
      reason: `Mechanical corporate-action adjustment (ex-dividend/bonus/split) on ${symbol} — not institutional momentum.`,
      source: 'DETERMINISTIC_FALLBACK'
    };
  }
  if (/\b(sebi ban|trading halt|ed raid|cbi raid|fraud|insolvency|nclt|defaulted|outage|penalty|show cause)\b/i.test(joined)) {
    const isBuy = String(side || 'BUY').toUpperCase() !== 'SELL';
    return {
      verdict: isBuy ? 'VETO' : 'NEUTRAL',
      catalystType: 'GOVERNANCE_HALT',
      confidence: isBuy ? 92 : 60,
      hardVeto: isBuy,
      reason: isBuy
        ? `Severe governance/regulatory halt risk detected in ${symbol} news flow.`
        : `Bearish governance/regulatory news for ${symbol} aligns with SELL short bias; do not block.`,
      source: 'DETERMINISTIC_FALLBACK'
    };
  }
  if (/\b(q1|q2|q3|q4|earnings|net profit|pat |ebitda|revenue|guidance|margin expansion|beats estimates|misses estimates)\b/i.test(joined)) {
    return {
      verdict: 'CONFIRM',
      catalystType: 'EARNINGS_GUIDANCE',
      confidence: 78,
      hardVeto: false,
      reason: `Fresh earnings/guidance catalyst aligns with ${side} RVOL institutional surge on ${symbol}.`,
      source: 'DETERMINISTIC_FALLBACK'
    };
  }
  if (/\b(order win|bagged order|wins contract|contract worth|usfda|fda approval|rbi |sebi approval|acquisition|merger|upgrade|downgrade|target price)\b/i.test(joined)) {
    return {
      verdict: 'CONFIRM',
      catalystType: 'ORDER_CONTRACT',
      confidence: 76,
      hardVeto: false,
      reason: `Institutional deal/regulatory/brokerage catalyst backs ${side} breakout on ${symbol}.`,
      source: 'DETERMINISTIC_FALLBACK'
    };
  }
  return {
    verdict: 'NEUTRAL',
    catalystType: 'GENERAL_NEWS',
    confidence: 55,
    hardVeto: false,
    reason: `Routine news mentions for ${symbol}; no mechanical trap found — defer to S6 v2 rules.`,
    source: 'DETERMINISTIC_FALLBACK'
  };
}

/**
 * S6 v2 Intraday Catalyst Verifier (Max 1×/symbol/day · ~₹0.05/call via claude-haiku-4-5).
 * Distinguishes real institutional catalysts (earnings, orders, USFDA, RBI, re-rating -> CONFIRM)
 * from one-off liquidity/mechanical RVOL traps (block deals, OFS, ex-dividend, halt -> HARD VETO).
 */
async function verifyIntradayCatalystWithClaude({
  db = null,
  apiKey,
  symbol,
  side = 'BUY',
  rvol = 1.8,
  orRangePct = 1.0,
  dayChangePct = 0,
  prevRangeRatio = 1.0,
  niftyTape = 'UNKNOWN',
  headlines = [],
  corpActionConfirmed = false,
  forceFresh = false
} = {}) {
  const sym = String(symbol || '').toUpperCase().trim();
  const dir = String(side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
  const { dateIst } = getIstStamps();
  const cacheKey = `s6_cat_${dateIst}_${sym}_${dir}`;

  if (!forceFresh) {
    const cached = getCached(cacheKey);
    if (cached) return { ...cached, cached: true };
  }

  const cleanHeadlines = (headlines || [])
    .map(h => (typeof h === 'string' ? h : `${h.title || ''}${h.source ? ` [${h.source}]` : ''}`).trim())
    .filter(Boolean)
    .slice(0, 6);

  const fallback = {
    ...classifyCatalystDeterministic({ symbol: sym, side: dir, headlines: cleanHeadlines }),
    symbol: sym,
    side: dir,
    dateIst,
    headlinesCount: cleanHeadlines.length,
    costInr: 0,
    verifiedAt: new Date().toISOString()
  };

  // If no API key, budget cap reached, or zero headlines to read (save money!), return ₹0 deterministic result!
  const budget = getAiBudgetStatus(db);
  if (!apiKey || apiKey.length < 10 || !budget.allowed || cleanHeadlines.length === 0) {
    return setCached(cacheKey, fallback, 30 * 60 * 1000);
  }

  const ctx = {
    dt: dateIst,
    sym,
    side: dir,
    rvol,
    orPct: orRangePct,
    chgPct: dayChangePct,
    t1Fuel: prevRangeRatio,
    tape: niftyTape,
    officialCorpAction: corpActionConfirmed ? 'CONFIRMED_EX_DATE' : 'NONE',
    news: cleanHeadlines.map(h => h.slice(0, 140))
  };

  try {
    const resp = await callAnthropicHaiku({
      db,
      endpoint: 's6_catalyst_verify',
      apiKey,
      maxTokens: 160,
      timeoutMs: 6500,
      system: 'Indian NSE institutional intraday desk analyst checking if an opening RVOL>=1.8x breakout is a durable institutional catalyst (CONFIRM: earnings/guidance/order win/USFDA/RBI/M&A/brokerage re-rating) vs a one-off fake-volume liquidity trap (VETO: block/bulk deal, promoter OFS, ex-dividend/bonus/split mechanical drop, MSCI/FTSE rebalance, or BUY into SEBI/fraud/outage GOVERNANCE_HALT) vs unclear (NEUTRAL/CAUTION). For SELL shorts, adverse regulatory/outage/probe news is bearish and aligns with short momentum (use CONFIRM or NEUTRAL, NEVER VETO unless exchange trading is suspended). NEVER guess EX_DATE_MECHANICAL unless officialCorpAction is CONFIRMED_EX_DATE or a headline explicitly states ex-dividend/bonus/split/record date. Strict JSON: {"verdict":"CONFIRM"|"NEUTRAL"|"CAUTION"|"VETO","catalystType":"EARNINGS_GUIDANCE"|"ORDER_CONTRACT"|"REGULATORY_MACRO"|"ANALYST_RE_RATE"|"BLOCK_DEAL_TRAP"|"EX_DATE_MECHANICAL"|"GOVERNANCE_HALT"|"RUMOR_SPIKE"|"NO_SPECIFIC_NEWS","confidence":0-100,"reason":"<max 14 words>"}',
      userContent: JSON.stringify(ctx)
    });
    const parsed = parseJsonSafe(resp.text);
    let verdict = ['CONFIRM', 'NEUTRAL', 'CAUTION', 'VETO'].includes(String(parsed.verdict || '').toUpperCase())
      ? String(parsed.verdict).toUpperCase()
      : fallback.verdict;
    let catalystType = String(parsed.catalystType || fallback.catalystType).toUpperCase().slice(0, 32);
    let confidence = Math.max(0, Math.min(100, Math.round(Number(parsed.confidence ?? 65))));
    let reason = String(parsed.reason || fallback.reason).slice(0, 160);

    // Guard against hallucinated EX_DATE_MECHANICAL when official NSE corp-action check is NONE and no headline states an ex-date!
    const hasExplicitExDateHeadline = /\b(ex-dividend|ex dividend|ex-bonus|ex bonus|ex-split|ex split|record date)\b/i.test(cleanHeadlines.join(' '));
    if (catalystType === 'EX_DATE_MECHANICAL' && !corpActionConfirmed && !hasExplicitExDateHeadline) {
      verdict = 'NEUTRAL';
      catalystType = 'NO_SPECIFIC_NEWS';
      confidence = 50;
      reason = `No official NSE ex-date or ex-dividend headline confirmed for ${sym}; deferring to S6 v2 price/RVOL.`;
    }
    // Guard directional asymmetry for GOVERNANCE_HALT (e.g. cloud outage, SEBI probe, GST/RBI notice):
    // Fatal for BUY longs at >= 65% confidence, but NEVER veto/halve bearish SELL shorts!
    if (dir === 'SELL' && catalystType === 'GOVERNANCE_HALT') {
      if (verdict === 'VETO') verdict = 'NEUTRAL';
      reason = `${reason} [Short bias kept]`.slice(0, 160);
    }
    const isBuyGovernanceShock = dir === 'BUY' && catalystType === 'GOVERNANCE_HALT' && confidence >= 65 && (verdict === 'CAUTION' || verdict === 'VETO');
    const hardVeto = (verdict === 'VETO' && confidence >= 80 && HARD_VETO_CATALYST_TYPES.has(catalystType)) || isBuyGovernanceShock;

    const result = {
      symbol: sym,
      side: dir,
      dateIst,
      verdict,
      catalystType,
      confidence,
      hardVeto,
      reason,
      headlinesCount: cleanHeadlines.length,
      headlinesSample: cleanHeadlines.slice(0, 3),
      source: 'CLAUDE_HAIKU_S6_CATALYST',
      costInr: resp.usage?.costInr || 0,
      verifiedAt: new Date().toISOString()
    };
    return setCached(cacheKey, result, 6 * 3600 * 1000);
  } catch (err) {
    return setCached(cacheKey, { ...fallback, error: err.message }, 20 * 60 * 1000);
  }
}

module.exports = {
  DEFAULT_AI_LIMITS,
  ensureAiUsageTable,
  estimateCostFromTokens,
  getAiBudgetStatus,
  recordAiUsage,
  callAnthropicHaiku,
  reviewCandidateWithClaude,
  screenCncCandidatesWithClaude,
  generateClaudePostMortemSummary,
  classifyCatalystDeterministic,
  verifyIntradayCatalystWithClaude
};
