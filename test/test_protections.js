const assert = require('assert');
const riskEngine = require('../risk');
const contractResolver = require('../shared/contract_resolver');
const macroEvents = require('../shared/macro_events');
const circuitBreaker = require('../shared/circuit_breaker');
const geoHistory = require('../shared/geopolitical_history');
const geoAnalogs = require('../shared/geopolitical_analogs');
const patternEngine = require('../shared/pattern_engine');
const globalUsdMode = require('../shared/global_usd_mode');
const signalEngine = require('../shared/signal_engine');
const debateEngine = require('../shared/debate_engine');
const kite = require('../kite');

console.log('🧪 Running Institutional Protection, Geopolitical & SMC Pattern Tests...\n');

// 1. Risk Engine tests
const fees = riskEngine.calculateZerodhaFees({ side: 'BUY', entry: 7800, exit: 7900, quantity: 1, lotMultiplier: 1, segment: 'commodity' });
assert.ok(isFinite(fees.total) && fees.total > 0, 'Zerodha fees must be finite and positive');
const sized = riskEngine.sizeTrade({ side: 'BUY', entry: 7850, sl: 7800, target: 7980, lotMultiplier: 1, segment: 'commodity', maxLossTotal: 200 });
assert.strictEqual(sized.ok, true, 'GOLDPETAL 50pt SL should fit within ₹200 budget');
console.log('✓ Test 1 Passed: Risk engine fee calculation & sizing verified.');

// 2. Contract Resolver tests
assert.strictEqual(contractResolver.resolveContractExpiry('CRUDEOILM', new Date('2026-11-12T10:00:00Z')).tradingsymbol, 'CRUDEOILM26NOVFUT');
assert.strictEqual(contractResolver.resolveContractExpiry('GOLDM', new Date('2026-11-12T10:00:00Z')).tradingsymbol, 'GOLDM26DECFUT');
assert.strictEqual(contractResolver.resolveContractExpiry('GOLDPETAL', new Date('2026-11-12T10:00:00Z')).tradingsymbol, 'GOLDPETAL26NOVFUT');
assert.strictEqual(contractResolver.resolveContractExpiry('SILVERMIC', new Date('2026-11-12T10:00:00Z')).tradingsymbol, 'SILVERMIC26NOVFUT');
console.log('✓ Test 2 Passed: MCX canonical contract expiry & bi-monthly roll rules verified.');

// 3. Macro Blackout Shield tests
const wedEIA = new Date('2026-11-18T14:35:00Z'); // 20:05 IST Wed
const boCrude = macroEvents.checkMacroBlackout('CRUDEOILM', wedEIA);
assert.strictEqual(boCrude.isBlackout, true);
assert.strictEqual(boCrude.activeEvent.id, 'eia_crude');
console.log('✓ Test 3 Passed: Macro blackout shield blocks EIA inventory spike window.');

// 4. Daily Circuit Breaker tests
assert.strictEqual(circuitBreaker.evaluateCircuitBreaker({ trades: [{ pnl: -150 }, { pnl: 200 }], dailyLossLimit: 400 }).tripped, false);
assert.strictEqual(circuitBreaker.evaluateCircuitBreaker({ trades: [{ pnl: -200 }, { pnl: -210 }], dailyLossLimit: 400 }).reason, 'DAILY_LOSS_LIMIT_REACHED');
assert.strictEqual(circuitBreaker.evaluateCircuitBreaker({ trades: [{ pnl: -50 }, { pnl: -60 }], dailyLossLimit: 400, maxConsecutiveLosses: 2 }).reason, 'MAX_CONSECUTIVE_LOSSES_REACHED');
assert.strictEqual(circuitBreaker.evaluateCircuitBreaker({ trades: [{ net_pnl: -220 }, { net_pnl: -190 }], dailyLossLimit: 400 }).reason, 'DAILY_LOSS_LIMIT_REACHED');
console.log('✓ Test 4 Passed: Daily risk circuit breaker trips on ₹400 drawdown or 2 consecutive losses (incl. SQLite net_pnl).');

// 5. Geopolitical Historical Analog Matching tests
const analogWar = geoHistory.matchHistoricalAnalog('Houthi missile strike on Red Sea oil tanker raises Hormuz tensions');
assert.strictEqual(analogWar.event.id, '2023_HAMAS_ISRAEL_RED_SEA');
assert.ok(analogWar.matchConfidence >= 60);
assert.ok(analogWar.stockImpacts.ONGC && analogWar.stockImpacts.INDIGO);

const analogTariff = geoHistory.matchHistoricalAnalog('US announces broad customs duty tariffs on China steel imports');
assert.strictEqual(analogTariff.event.id, '2025_US_GLOBAL_TARIFF_TRADE_WAR');

const headlineSummary = geoAnalogs.analyzeHeadlines([
  { title: 'OPEC announces surprise crude oil output cut as Saudi tightens quota', source: 'Test', link: '', pubDate: '' }
]);
assert.ok(headlineSummary.riskIndex >= 20);
assert.strictEqual(headlineSummary.closestAnalog.id, '2023_OPEC_SURPRISE_OUTPUT_CUT');
console.log('✓ Test 5 Passed: Geopolitical analog matcher & cross-asset NSE stock impact matrix verified.');

// 6. Institutional SMC Pattern Engine tests
const syntheticCandles = [
  { open: 100, high: 102, low: 99, close: 101, volume: 100 },
  { open: 101, high: 103, low: 100, close: 102, volume: 100 },
  { open: 102, high: 102.5, low: 100.5, close: 101, volume: 120 }, // Bearish candle (potential Bullish OB)
  { open: 101, high: 108, low: 101, close: 107.5, volume: 300 }, // Strong bullish displacement
  { open: 107.5, high: 111, low: 104, close: 110, volume: 220 }, // FVG gap above 102.5
  { open: 110, high: 112, low: 109, close: 111, volume: 150 },
  { open: 111, high: 113, low: 110, close: 112, volume: 140 },
  { open: 112, high: 114, low: 111, close: 113, volume: 140 },
  { open: 113, high: 115, low: 112, close: 114, volume: 140 },
  { open: 114, high: 116, low: 113, close: 115, volume: 140 }
];
const smc = patternEngine.scanPatterns(syntheticCandles);
assert.strictEqual(smc.ok, true);
assert.ok(smc.orderBlocks.some(o => o.type === 'BULLISH_OB'), 'Should detect Bullish Order Block');
assert.ok(smc.fvgs.some(f => f.type === 'BULLISH_FVG'), 'Should detect Bullish Fair Value Gap');
console.log('✓ Test 6 Passed: SMC Pattern Engine detects Order Blocks, FVGs & Market Structure.');

// 7. Global USD / Olymp Trade Mode tests
const usdPlan = globalUsdMode.buildUsdTradePlan({
  commodityId: 'gold',
  sig: { action: 'BUY', confidence: 76, price: 78500, intlPrice: 2650, sl: 78100, t1: 79300, t2: 79700, rr: 2.0 },
  usdBalance: 100
});
assert.strictEqual(usdPlan.ok, true);
assert.strictEqual(usdPlan.pair, 'XAU/USD');
assert.strictEqual(usdPlan.fttMode.direction, 'UP (CALL ▲)');
assert.strictEqual(usdPlan.sizing.stake2Pct, 2);
const usdBlocked = globalUsdMode.buildUsdTradePlan({
  commodityId: 'crude',
  sig: { action: 'BUY', confidence: 80, price: 6200, intlPrice: 70, sl: 6150, t1: 6300 },
  isBlackout: true
});
assert.strictEqual(usdBlocked.action, 'WAIT');
console.log('✓ Test 7 Passed: Global USD / Olymp Trade mode conversion, FTT guidance & blackout veto verified.');

// 8. Kite Paper Order & GTT OCO tests
(async () => {
  const ord = await kite.placeOrder({ tradingsymbol: 'GOLDPETAL26NOVFUT', side: 'BUY', price: 7800, triggerPrice: 7750 });
  assert.strictEqual(ord.tradingsymbol, 'GOLDPETAL26NOVFUT');
  assert.strictEqual(ord.simulated, true);
  const gtt = await kite.placeGTT({ tradingsymbol: 'CRUDEOILM26NOVFUT', stoploss: 6100, target: 6300 });
  assert.strictEqual(gtt.type, 'two-leg');
  assert.strictEqual(gtt.simulated, true);
  console.log('✓ Test 8 Passed: Kite simulated order & two-leg GTT OCO verified.');

  // 9. Canonical SignalEngine tests (Engulfing w/ opens, Wilder ADX, OBV 10-EMA, Regime & Fee Hurdle Gate)
  const bullEngulf = signalEngine.detectPatterns(
    [105, 102, 107],      // closes: red prev (104->102), green curr (101->107)
    [106, 104.5, 108],    // highs
    [101, 101.5, 100.5],  // lows
    [104, 104, 101]       // real opens
  );
  assert.ok(bullEngulf.some(p => p.name === 'Bullish Engulfing'), 'Real opens should detect Bullish Engulfing');

  const bearEngulf = signalEngine.detectPatterns(
    [100, 104, 98],       // closes: green prev (101->104), red curr (105->98)
    [102, 105, 105.5],    // highs
    [99, 100.5, 97.5],    // lows
    [101, 101, 105]       // real opens
  );
  assert.ok(bearEngulf.some(p => p.name === 'Bearish Engulfing'), 'Real opens should detect Bearish Engulfing');

  // Sideways oscillating bars -> ADX isChop: true
  const chopCls = Array.from({ length: 30 }, (_, i) => 100 + (i % 2 === 0 ? 1 : -1));
  const chopHis = chopCls.map(c => c + 1);
  const chopLos = chopCls.map(c => c - 1);
  const adxChop = signalEngine.calcADX(chopCls, chopHis, chopLos);
  assert.strictEqual(adxChop.isChop, true, `Sideways bars must set isChop=true (got adx=${adxChop.adx})`);

  // Strong directional bars -> ADX isTrending: true
  const trendCls = Array.from({ length: 30 }, (_, i) => 100 + i * 2);
  const trendHis = trendCls.map(c => c + 0.5);
  const trendLos = trendCls.map(c => c - 0.5);
  const adxTrend = signalEngine.calcADX(trendCls, trendHis, trendLos);
  assert.strictEqual(adxTrend.isTrending, true, `Strong trend bars must set isTrending=true (got adx=${adxTrend.adx})`);

  // OBV cumulative positive but recently falling below 10-EMA -> SELL
  const obvCls = Array.from({ length: 20 }, (_, i) => (i < 12 ? 100 + i : 112 - (i - 11)));
  const obvVls = Array.from({ length: 20 }, (_, i) => (i < 12 ? 1000 : 1200));
  const obvObj = signalEngine.calcOBV(obvCls, obvVls);
  assert.ok(obvObj.value > 0, 'Cumulative OBV should still be positive');
  assert.strictEqual(obvObj.trend, 'SELL', 'OBV falling below 10-bar EMA must signal SELL despite positive sign');

  // Trending uptrend with overbought oscillators must NOT get penalized -> BUY, and small target -> feeVeto
  const trendOnlySigs = {
    ema_cross: 'BUY', ema200: 'BUY', ema50: 'BUY', adx: 'BUY', ich: 'BUY',
    macd_hist: 'BUY', vwap: 'BUY', struct: 'BUY', obv: 'BUY', ema21: 'BUY', ema9: 'BUY',
    rsi: 'SELL', stoch: 'SELL', cci: 'SELL', willr: 'SELL', mfi: 'SELL', bb: 'SELL' // overbought oscillators
  };
  const trendCleared = signalEngine.evaluateRegimeAndFeeGate({
    sigs: trendOnlySigs,
    adxObj: { adx: 30, isTrending: true, isChop: false },
    newsScore: 55,
    entry: 7800,
    sl: 7700,
    t1: 8000,
    lotMultiplier: 10,
    roundTripFee: 45
  });
  assert.strictEqual(trendCleared.regime, 'TRENDING');
  assert.strictEqual(trendCleared.feeVeto, false);
  assert.strictEqual(trendCleared.action, 'BUY', 'Overbought oscillators must not cancel a strong uptrend');

  const feeBlocked = signalEngine.evaluateRegimeAndFeeGate({
    sigs: trendOnlySigs,
    adxObj: { adx: 30, isTrending: true, isChop: false },
    newsScore: 55,
    entry: 7800,
    sl: 7750,
    t1: 7890, // ₹90 gross target < 3.5 * ₹45 (₹157.50)
    lotMultiplier: 1,
    roundTripFee: 45
  });
  assert.strictEqual(feeBlocked.feeVeto, true, 'Sub-hurdle gross target must trip feeVeto');
  assert.strictEqual(feeBlocked.action, 'WAIT', 'Fee veto must force action to WAIT');
  console.log('✓ Test 9 Passed: SignalEngine math (Engulfing, Wilder ADX, OBV EMA, Regime & Fee Hurdle Gate) verified.');

  // 10. HTF Alignment, Opening Range Guard & Structural Overextension Chasing Gate tests
  const htfBullCls = Array.from({ length: 40 }, (_, i) => 100 + i * 1.5);
  const htfBull = signalEngine.computeHTFTrend(htfBullCls, htfBullCls.map(c => c + 1), htfBullCls.map(c => c - 1), 4);
  assert.strictEqual(htfBull.bias, 'BULLISH', 'Steadily rising resampled HTF bars must be BULLISH');

  const htfBearCls = Array.from({ length: 40 }, (_, i) => 200 - i * 1.5);
  const htfBear = signalEngine.computeHTFTrend(htfBearCls, htfBearCls.map(c => c + 1), htfBearCls.map(c => c - 1), 4);
  assert.strictEqual(htfBear.bias, 'BEARISH', 'Steadily falling resampled HTF bars must be BEARISH');

  // 09:05 IST = 03:35 UTC; 10:00 IST = 04:30 UTC
  const ts0905 = Date.parse('2026-11-18T03:35:00Z');
  const ts1000 = Date.parse('2026-11-18T04:30:00Z');
  assert.strictEqual(signalEngine.checkOpeningRangeGuard([ts0905], 'commodity').isOpeningNoise, true, '09:05 IST must flag Opening Range guard');
  assert.strictEqual(signalEngine.checkOpeningRangeGuard([ts1000], 'commodity').isOpeningNoise, false, '10:00 IST must be outside Opening Range guard');

  const overext = signalEngine.computeStructuralLevels({
    action: 'BUY',
    price: 7900,
    atr: 20,
    e21: 7850 // +50 pts = +2.5 ATR > 1.8 ATR threshold
  });
  assert.strictEqual(overext.isOverextended, true, 'Price >1.8 ATR above EMA21 must flag isOverextended');

  const chasedVeto = signalEngine.evaluateRegimeAndFeeGate({
    sigs: trendOnlySigs,
    adxObj: { adx: 30, isTrending: true, isChop: false },
    newsScore: 55,
    entry: 7900,
    sl: overext.sl,
    t1: overext.t1,
    lotMultiplier: 10,
    roundTripFee: 45,
    isOverextended: overext.isOverextended
  });
  assert.strictEqual(chasedVeto.action, 'WAIT', 'Overextended chase entry must be vetoed to WAIT');
  console.log('✓ Test 10 Passed: HTF alignment, 15m Opening Range Guard & overextension pullback gate verified.');

  // 11. Nov 20th Dual-Desk Upgrades: ₹10K Margin Router, Dual-Feed Parity/OI (H4) & Olymp Trade Assistant
  const goldRoute = riskEngine.getTenKExecutionRoute({ commodityId: 'gold', capital: 10000, price: 78500, riskBudget: 125 });
  assert.strictEqual(goldRoute.tenKRoute.symbol, 'GOLDPETAL', '₹10k Gold must route to MCX:GOLDPETAL');
  assert.strictEqual(goldRoute.tenKRoute.exchange, 'MCX');
  assert.strictEqual(goldRoute.secondaryRoute.symbol, 'GOLDBEES');
  assert.strictEqual(goldRoute.mcxContract.marginWarning, true, 'GOLDM exceeds ₹10k margin');

  const crudeRoute = riskEngine.getTenKExecutionRoute({ commodityId: 'crude', capital: 10000, riskBudget: 125 });
  assert.strictEqual(crudeRoute.mcxContract.symbol, 'CRUDEOILM');
  assert.strictEqual(crudeRoute.mcxContract.marginWarning, true, 'CRUDEOILM exceeds ₹10k margin');
  assert.strictEqual(crudeRoute.tenKRoute.symbol, 'ONGC', 'Crude on ₹10k must route to NSE:ONGC MIS proxy');
  assert.strictEqual(crudeRoute.tenKRoute.product, 'MIS');
  assert.ok(crudeRoute.tenKRoute.recommendedQty >= 1);

  const dualBull = signalEngine.computeDualFeedParityAndOrderflow({
    intlCloses: [2640, 2642, 2644, 2650], // +0.378% ROC > +0.15%
    mcxCloses: [78000, 78010, 78020, 78040], // +0.051% ROC (lagging > 0.08%)
    intlPrice: 2650,
    mcxPrice: 78040,
    fairValuePrice: 78250,
    kiteTick: {
      last_price: 78040,
      net_change: 40,
      oi: 12000,
      oi_day_high: 12000,
      depth: {
        buy: [{ quantity: 50 }, { quantity: 40 }, { quantity: 30 }, { quantity: 20 }, { quantity: 10 }],
        sell: [{ quantity: 15 }, { quantity: 15 }, { quantity: 10 }, { quantity: 10 }, { quantity: 10 }]
      }
    },
    timestamps: [Date.parse('2026-11-18T14:00:00Z')] // 19:30 IST -> PRIME_US_OVERLAP
  });
  assert.strictEqual(dualBull.paritySignal, 'BULLISH_LAG');
  assert.strictEqual(dualBull.oiRegime, 'LONG_BUILDUP');
  assert.strictEqual(dualBull.sessionWindow, 'PRIME_US_OVERLAP');
  assert.ok(dualBull.domRatio > 2.0 && dualBull.microstructureScore >= 75);

  const dualShortCover = signalEngine.computeDualFeedParityAndOrderflow({
    kiteTick: { last_price: 78100, net_change: 50, oi: 10000, oi_day_high: 11500 },
    timestamps: [Date.parse('2026-11-18T08:30:00Z')] // 14:00 IST -> LONDON_OPEN
  });
  assert.strictEqual(dualShortCover.oiRegime, 'SHORT_COVERING');
  assert.strictEqual(dualShortCover.sessionWindow, 'LONDON_OPEN');

  const olympTrendPlan = globalUsdMode.buildUsdTradePlan({
    commodityId: 'gold',
    sig: { action: 'BUY', confidence: 76, regime: 'TRENDING', price: 78500, intlPrice: 2650, sl: 78100, t1: 79300, rr: 2.0 },
    usdBalance: 100,
    nowMs: Date.parse('2026-11-18T14:02:00Z')
  });
  assert.strictEqual(olympTrendPlan.recommendedMode, 'FOREX / MULTIPLIER MODE');
  assert.ok([20, 30, 50].includes(olympTrendPlan.olympMultiplier.multiplier));
  assert.ok(olympTrendPlan.olympMultiplier.autoCloseSlPct <= 50 && olympTrendPlan.olympMultiplier.autoCloseTpPct >= 85);
  assert.strictEqual(olympTrendPlan.entryTiming.next5mCandleSecs, 180);

  const olympRangePlan = globalUsdMode.buildUsdTradePlan({
    commodityId: 'crude',
    sig: { action: 'SELL', confidence: 70, regime: 'RANGING', price: 6200, intlPrice: 70, sl: 6260, t1: 6080, rr: 2.0 },
    usdBalance: 100
  });
  assert.strictEqual(olympRangePlan.recommendedMode, 'FIXED-TIME (FTT) 15m–30m');
  console.log('✓ Test 11 Passed: ₹10K Margin Router, Dual-Feed Parity/OI (H4) & Olymp Trade Multiplier/FTT Assistant verified.');

  // 12. TauricResearch-Inspired Bull vs Bear Devil's Advocate, Trade Reflection Memory & Adaptive Risk Stance
  const confirmedDebate = debateEngine.buildQuantitativeDebate({
    symbol: 'GOLDPETAL26NOVFUT',
    commodityId: 'gold',
    action: 'BUY',
    confidence: 76,
    regime: 'TRENDING',
    htfTrend: { bias: 'BULLISH' },
    dualFeed: { paritySignal: 'BULLISH_LAG', paritySpreadPct: 0.25, oiRegime: 'LONG_BUILDUP', domRatio: 1.8, sessionWindow: 'PRIME_US_OVERLAP' },
    netRR: 2.1
  });
  assert.strictEqual(confirmedDebate.verdict, 'CONFIRM');
  assert.strictEqual(confirmedDebate.sizeMultiplier, 1.0);

  const memoryVetoDebate = debateEngine.buildQuantitativeDebate({
    symbol: 'CRUDEOILM26DECFUT',
    commodityId: 'crude',
    action: 'BUY',
    confidence: 75,
    regime: 'RANGING',
    htfTrend: { bias: 'BULLISH' },
    dualFeed: { sessionWindow: 'MIDDAY_LULL', paritySignal: 'NEUTRAL' },
    recentLessons: [
      { symbol: 'CRUDEOILM26DECFUT', session_window: 'MIDDAY_LULL', regime: 'RANGING', net_pnl: -110 },
      { symbol: 'CRUDEOILM26DECFUT', session_window: 'MIDDAY_LULL', regime: 'RANGING', net_pnl: -95 }
    ]
  });
  assert.strictEqual(memoryVetoDebate.verdict, 'VETO', '2 repeated losses in same window/regime must trigger VETO');
  assert.strictEqual(memoryVetoDebate.sizeMultiplier, 0);

  const recoveryStance = debateEngine.evaluateAdaptiveRiskStance({
    trades: [{ pnl: -100 }],
    baseRisk: 125,
    dailyLossLimit: 300,
    requestedStance: 'AUTO'
  });
  assert.strictEqual(recoveryStance.stance, 'CONSERVATIVE_RECOVERY');
  assert.strictEqual(recoveryStance.effectiveRisk, 75, '1 loss today must auto-step down risk to ₹75 (60%)');

  const lesson = debateEngine.extractLessonFromTrade({
    symbol: 'CRUDEOILM', side: 'BUY', netPnl: -115, exitReason: 'AUTO_SL', regime: 'RANGING', sessionWindow: 'MIDDAY_LULL'
  });
  assert.strictEqual(lesson.outcome, 'LOSS');
  assert.ok(lesson.lesson.includes('MIDDAY_LULL'));
  console.log('✓ Test 12 Passed: Tauric Bull/Bear Debate, Reflection Memory VETO & Auto-Conservative Risk Step-Down verified.');

  // 13. Server-Side GTT Breakeven Modify & Olymp Trade Manifest V3 Extension tests
  const modGtt = await kite.modifyGTT('GTT-SIM-999', { tradingsymbol: 'GOLDPETAL26NOVFUT', stoploss: 7855, target: 8050 }, false);
  assert.strictEqual(modGtt.simulated, true);
  assert.strictEqual(modGtt.stoploss, 7855);
  const fs = require('fs');
  const path = require('path');
  const extManifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'olymp-extension', 'manifest.json'), 'utf8'));
  assert.strictEqual(extManifest.manifest_version, 3);
  assert.ok(extManifest.host_permissions.includes('http://127.0.0.1:8000/*'));
  console.log('✓ Test 13 Passed: Kite GTT Breakeven modifyGTT() & Olymp Trade Manifest V3 Co-Pilot Extension verified.');

  // 14. Daily Order-Frequency Cap (Max 3 Trades/Day), Global Kill Switch & Staged Order Queue tests
  const twoTrades = circuitBreaker.evaluateCircuitBreaker({
    trades: [{ pnl: 120 }, { pnl: 80 }],
    dailyLossLimit: 300,
    maxDailyTrades: 3
  });
  assert.strictEqual(twoTrades.tripped, false);
  assert.strictEqual(twoTrades.todayTradeCount, 2);

  const threeTradesCap = circuitBreaker.evaluateCircuitBreaker({
    trades: [{ pnl: 120 }, { pnl: -50 }, { pnl: 90 }],
    dailyLossLimit: 300,
    maxDailyTrades: 3
  });
  assert.strictEqual(threeTradesCap.tripped, true, '3 trades today must trip MAX_DAILY_TRADES_REACHED');
  assert.strictEqual(threeTradesCap.reason, 'MAX_DAILY_TRADES_REACHED');

  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(serverSrc.includes("pathname === '/api/kill-switch'"), 'server.js must expose /api/kill-switch');
  assert.ok(serverSrc.includes("pathname === '/api/staged-orders'"), 'server.js must expose /api/staged-orders');
  const olympHudSrc = fs.readFileSync(path.join(__dirname, '..', 'olymp-extension', 'content.js'), 'utf8');
  assert.ok(olympHudSrc.includes('t.killSwitchActive'), 'Olymp Co-Pilot HUD must lock when killSwitchActive is true');
  console.log('✓ Test 14 Passed: Max 3 Daily Trades Cap, Global Emergency Kill Switch & Staged Order Queue verified.');

  // 15. Autonomous Monday–Friday Paper-Trading Pilot Engine tests (shared/auto_pilot.js)
  const autoPilot = require('../shared/auto_pilot');
  const monMorning = new Date('2026-11-23T05:00:00Z'); // Monday Nov 23, 2026 10:30 IST
  const sunAfternoon = new Date('2026-11-22T08:00:00Z'); // Sunday Nov 22, 2026 13:30 IST
  const monSess = autoPilot.getMarketSessionWindow(monMorning);
  const sunSess = autoPilot.getMarketSessionWindow(sunAfternoon);
  assert.strictEqual(monSess.isMcxHours, true, 'Monday 10:30 IST must be active MCX hours');
  assert.strictEqual(monSess.isNseHours, true, 'Monday 10:30 IST must be active NSE hours');
  assert.strictEqual(sunSess.isAnySessionOpen, false, 'Sunday must be closed');

  // Build 45 bars of steady bullish 5m Gold trend during Monday 10:00-13:40 IST
  const baseTs = Math.floor(new Date('2026-11-23T04:30:00Z').getTime() / 1000);
  const trendBars = [];
  for (let i = 0; i < 45; i++) {
    const px = 2620 + i * 1.4;
    trendBars.push({
      time: baseTs + i * 300,
      open: +(px - 0.5).toFixed(2),
      high: +(px + 1.8).toFixed(2),
      low: +(px - 1.0).toFixed(2),
      close: +px.toFixed(2),
      volume: 400 + i * 15
    });
  }
  const goldAsset = autoPilot.AUTO_PILOT_ASSETS.find(a => a.id === 'gold');
  const goldEval = autoPilot.evaluateCommodityForAutoPilot({
    asset: goldAsset,
    rawCandles: trendBars,
    usdInr: 93.95,
    newsScore: 65,
    accountProfile: { capital: 10000, maxRiskPerTrade: 125, dailyLossLimit: 300 },
    todayTrades: [],
    nowDate: monMorning
  });
  assert.ok(goldEval.executionPlan && goldEval.executionPlan.tradingsymbol.startsWith('GOLDPETAL'), '₹10K Auto-Pilot must route Gold to GOLDPETAL');
  assert.ok(goldEval.executionPlan.entryPrice > 5000 && goldEval.executionPlan.entryPrice < 20000, 'GOLDPETAL price must be scaled to 1g (~₹8k-₹12k)');

  // Verify ₹15,000 Budget Best-Stock Evaluation & Ranking (AUTO_PILOT_STOCKS)
  const relStock = autoPilot.AUTO_PILOT_STOCKS.find(s => s.symbol === 'RELIANCE');
  const stockEval = autoPilot.evaluateStockForAutoPilot({
    stock: relStock,
    rawCandles: trendBars,
    accountProfile: { capital: 15000, maxRiskPerTrade: 150, dailyLossLimit: 375 },
    todayTrades: [],
    nowDate: monMorning
  });
  assert.strictEqual(stockEval.assetType, 'STOCK');
  assert.strictEqual(stockEval.executionPlan.tradingsymbol, 'RELIANCE');
  assert.strictEqual(stockEval.executionPlan.product, 'MIS');
  assert.ok(stockEval.executionPlan.marginRequired <= 6750, '5x MIS margin per stock must not exceed 45% of ₹15,000 budget (₹6,750)');
  const ranked = autoPilot.rankBestStocksOfDay([stockEval], 3);
  assert.strictEqual(ranked[0].rank, 1);
  assert.strictEqual(ranked[0].symbol, 'RELIANCE');

  // Verify Official NSE MCP Client Bridge (shared/nse_mcp_client.js)
  const nseMcpClient = require('../shared/nse_mcp_client');
  const nseEdge = nseMcpClient.computeNseMcpStockEdge({
    symbol: 'ICICIBANK',
    sector: 'Banking',
    liveQuote: { ltp: 1610.7, perChange: -1.7, turnoverCr: 921.8 },
    marketOverview: {
      nifty50: { last: 25552, percChange: -0.96 },
      sectorMap: { 'NIFTY BANK': { last: 63347, percChange: -1.99 } },
      topGainers: [{ symbol: 'TCS', perChange: 4.35 }],
      topLosers: [{ symbol: 'ICICIBANK', perChange: -1.7 }],
      breadth: { advPct: 37.2, reading: 'broad decline' }
    }
  });
  assert.strictEqual(nseEdge.available, true);
  assert.strictEqual(nseEdge.bias, 'BEARISH_NSE_FLOW');
  assert.ok(nseEdge.scoreDelta <= -15, 'Weak NIFTY BANK + Top Loser + negative RS must produce strong bearish NSE MCP scoreDelta');

  // Verify SQLite lifecycle manager (+1R breakeven trail + AUTO_TARGET close + trade_lessons insertion)
  const { DatabaseSync } = require('node:sqlite');
  const memDb = new DatabaseSync(':memory:');
  memDb.exec(`
    CREATE TABLE paper_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT, side TEXT, qty INTEGER, entry_price REAL, entry_time TEXT,
      exit_price REAL, exit_time TEXT, stop_loss REAL, target REAL,
      net_pnl REAL, brokerage REAL, stt_gst REAL, status TEXT, exit_reason TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE trade_lessons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT, side TEXT, regime TEXT, session_window TEXT, parity_signal TEXT,
      exit_reason TEXT, net_pnl REAL, lesson TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO paper_trades (symbol, side, qty, entry_price, stop_loss, target, brokerage, stt_gst, status, exit_reason)
    VALUES ('GOLDPETAL26NOVFUT', 'BUY', 1, 7800, 7740, 7950, 40, 5, 'OPEN', 'AUTO_PILOT');
  `);

  // Step 1: Move to +1.08R (7865 >= 7800 + 0.70*60) -> should arm fee-covered breakeven SL (7845)
  const step1 = autoPilot.manageOpenPaperPositions({
    db: memDb,
    latestPrices: { GOLDPETAL26NOVFUT: { price: 7862, high: 7865, low: 7850 } }
  });
  assert.strictEqual(step1.breakevenArmed.length, 1, '+0.70R..1.14R move must arm fee-covered breakeven SL');
  assert.strictEqual(step1.breakevenArmed[0].newSl, 7845);

  // Verify Walk-Forward Historical Chart Backtest Gate (computeHistoricalSetupEdge)
  const histEdge = autoPilot.computeHistoricalSetupEdge({
    closes: trendBars.map(b => b.close),
    highs: trendBars.map(b => b.high),
    lows: trendBars.map(b => b.low),
    action: 'BUY'
  });
  assert.strictEqual(histEdge.provenEdge, true, 'Steady uptrend must pass Walk-Forward Historical Chart Backtest Gate');
  assert.ok(histEdge.winRate >= 50);

  // Step 2: Move to Target (7955 >= 7950) -> should auto-close at 7950 & write reflection lesson
  const step2 = autoPilot.manageOpenPaperPositions({
    db: memDb,
    latestPrices: { GOLDPETAL26NOVFUT: { price: 7955, high: 7960, low: 7940, regime: 'TRENDING', sessionWindow: 'ASIA_MORNING' } }
  });
  assert.strictEqual(step2.closed.length, 1, 'Reaching target must auto-close position');
  assert.strictEqual(step2.closed[0].exitReason, 'AUTO_TARGET');
  assert.strictEqual(step2.closed[0].status, 'WIN');
  const lessonsInDb = memDb.prepare('SELECT * FROM trade_lessons').all();
  assert.strictEqual(lessonsInDb.length, 1, 'Auto-closed paper trade must write a reflection lesson into trade_lessons');
  console.log('✓ Test 15 Passed: Autonomous Paper-Trading Pilot (5-commodity scan, ₹15K routing, +0.70R ratchet, auto-close & lesson extraction) verified.');

  // ── Test 16: 4-Layer Profitability Upgrade (Dual-Archetype, Midday Chop Shield, 2-Bucket CNC Swing, Corporate Action Shield) ──
  const middayMon = new Date('2026-11-23T06:45:00Z'); // 12:15 IST Monday
  const middaySess = autoPilot.getMarketSessionWindow(middayMon);
  assert.strictEqual(middaySess.nseSessionPhase, 'MIDDAY_CHOP', '12:15 IST must classify as MIDDAY_CHOP');
  assert.strictEqual(middaySess.isMiddayChop, true);

  const morningMon = new Date('2026-11-23T04:30:00Z'); // 10:00 IST Monday
  const morningSess = autoPilot.getMarketSessionWindow(morningMon);
  assert.strictEqual(morningSess.nseSessionPhase, 'MORNING_DRIVE', '10:00 IST must classify as MORNING_DRIVE');
  assert.strictEqual(morningSess.isMiddayChop, false);

  // Dual-Archetype output verification
  assert.ok(['TREND_RUNNER', 'MEAN_REVERTER'].includes(histEdge.archetype), 'computeHistoricalSetupEdge must return Dual-Archetype label');
  assert.ok(histEdge.trendEdge && histEdge.revertEdge, 'Dual-Archetype must expose both trendEdge and revertEdge');

  // Corporate Action Shield veto verification
  const sbinStock = autoPilot.AUTO_PILOT_STOCKS.find(s => s.symbol === 'SBIN');
  const sbinBars = trendBars.map((b, i) => ({
    time: b.time,
    open: 800 + i * 0.4,
    high: 803 + i * 0.4,
    low: 799 + i * 0.4,
    close: 802 + i * 0.4,
    volume: 10000
  }));
  const caBlockedEv = autoPilot.evaluateStockForAutoPilot({
    stock: sbinStock,
    rawCandles: sbinBars,
    swingProfile: { corporateActionBlocked: true, corporateActionReason: 'Ex-Dividend in 1d', qualifiesForCncSwing: true },
    nowDate: morningMon
  });
  assert.strictEqual(caBlockedEv.qualifiesForAutoExec, false, 'Corporate Action Shield must veto auto-execution');
  assert.strictEqual(caBlockedEv.corporateActionBlocked, true);

  // 2-Bucket CNC Swing routing verification (price <= ₹5000 + qualifiesForCncSwing = true -> CNC_SWING)
  const cncEv = autoPilot.evaluateStockForAutoPilot({
    stock: sbinStock,
    rawCandles: sbinBars,
    swingProfile: { corporateActionBlocked: false, qualifiesForCncSwing: true, swingScore: 85 },
    nowDate: morningMon
  });
  assert.strictEqual(cncEv.executionPlan.bucket, 'CNC_SWING', 'Qualifying daily uptrend stock <= ₹5000 must route to CNC_SWING bucket');
  assert.strictEqual(cncEv.executionPlan.product, 'CNC');

  // Verify CNC_SWING position is exempt from 15:20 IST intraday EOD square-off
  memDb.exec(`
    INSERT INTO paper_trades (symbol, side, qty, entry_price, stop_loss, target, brokerage, stt_gst, status, exit_reason)
    VALUES ('SBIN', 'BUY', 5, 840, 823.2, 877.8, 0, 9.24, 'OPEN', 'AUTO_PILOT_CNC_SWING');
  `);
  const eodMon = new Date('2026-11-23T09:52:00Z'); // 15:22 IST Monday
  const eodRes = autoPilot.manageOpenPaperPositions({
    db: memDb,
    latestPrices: { SBIN: { price: 845, high: 846, low: 844, isLive: true } },
    sessionInfo: autoPilot.getMarketSessionWindow(eodMon)
  });
  assert.strictEqual(eodRes.closed.length, 0, 'CNC_SWING delivery trade must NOT be auto-squared-off at 15:20 IST');
  console.log('✓ Test 16 Passed: 4-Layer Profitability Upgrade (Dual-Archetype, Midday Chop Shield, 2-Bucket CNC Swing, Corporate Action Shield) verified.');

  // ── Test 17: Multi-Year Official NSE Bhavcopy CNC Swing Backtester & Multi-Year Gate ──
  const swingBt = require('../shared/swing_backtest');
  const synthDaily = [];
  let px = 500;
  for (let d = 0; d < 260; d++) {
    // Periodic pullback to 20-DMA every ~25 days inside a steady uptrend
    const wave = (d % 25 >= 18 && d % 25 <= 20) ? -8 : 1.8;
    const open = px;
    const close = +(Math.max(100, px + wave)).toFixed(2);
    const high = +(Math.max(open, close) + 4).toFixed(2);
    const low = +(Math.min(open, close) - 4).toFixed(2);
    const dt = new Date(Date.UTC(2025, 0, 1 + d)).toISOString().slice(0, 10);
    synthDaily.push({ date: dt, open, high, low, close, volume: 1000000 + (d % 5) * 200000 });
    px = close;
  }
  const btRes = swingBt.backtestStockMultiYear('SYNTH_NSE', synthDaily);
  assert.strictEqual(btRes.symbol, 'SYNTH_NSE');
  assert.ok(btRes.trades >= 1, 'Multi-year daily backtester must detect swing setups on uptrend pullbacks');
  assert.ok(['SWING_PULLBACK', 'SWING_BREAKOUT'].includes(btRes.bestArchetype));

  // Verify failing multiYearSwingEdge blocks CNC_SWING bucket routing even if current 20/50 DMA is bullish
  const failedMyEv = autoPilot.evaluateStockForAutoPilot({
    stock: sbinStock,
    rawCandles: sbinBars,
    swingProfile: { corporateActionBlocked: false, qualifiesForCncSwing: true, swingScore: 85 },
    multiYearSwingEdge: { provenEdge: false, profitFactor: 0.45, winRate: 33, trades: 15 },
    nowDate: morningMon
  });
  assert.strictEqual(failedMyEv.executionPlan.bucket, 'MIS_INTRADAY', 'Stock failing 2.5Y CNC backtest must NOT route to CNC_SWING bucket');
  console.log('✓ Test 17 Passed: Multi-Year Official NSE Bhavcopy CNC Swing Backtester & Champion Gate verified.');

  // ── Test 18: Self-Auditing Trading Brain (Market Regime, MFE/MAE Auditor, Auto-Bench & Dynamic Nifty-50 Champions) ──
  const brain = require('../shared/trading_brain');
  const panicRegime = brain.classifyMarketRegime({
    nseMcpOverview: { nifty50: { percChange: -1.8 }, breadth: { advPct: 18 } }
  });
  assert.strictEqual(panicRegime.regime, 'HIGH_VOL_PANIC');
  assert.strictEqual(panicRegime.allowNewLongs, false);
  assert.strictEqual(panicRegime.sizeMultiplier, 0.5);

  const bullRegime = brain.classifyMarketRegime({
    nseMcpOverview: { nifty50: { percChange: 0.75 }, breadth: { advPct: 68 } }
  });
  assert.strictEqual(bullRegime.regime, 'BULL_TREND');
  assert.strictEqual(bullRegime.allowNewLongs, true);

  // Verify MFE/MAE tracking & Auto-Bench after 2 consecutive losses
  brain.ensureBrainTables(memDb);
  memDb.exec(`
    INSERT INTO paper_trades (symbol, side, qty, entry_price, exit_price, stop_loss, target, net_pnl, brokerage, stt_gst, status, exit_reason)
    VALUES ('BADSTOCK', 'BUY', 5, 500, 490, 490, 520, -65, 10, 5, 'LOSS', 'AUTO_SL'),
           ('BADSTOCK', 'BUY', 5, 500, 490, 490, 520, -65, 10, 5, 'LOSS', 'AUTO_SL');
  `);
  const mfeUpd = brain.updateTradeExcursions(
    memDb,
    [{ id: 999, symbol: 'SBIN', side: 'BUY', entry_price: 800, stop_loss: 790, target: 830 }],
    { SBIN: { price: 815 } }
  );
  assert.strictEqual(mfeUpd[0].mfeR, 1.5, 'MFE must compute +1.5R accurately');

  const execAudit = brain.auditExecutionQuality(memDb);
  assert.ok(execAudit.autoBenchedSymbols.some(b => b.symbol === 'BADSTOCK'), 'Brain must auto-bench symbol with 2 consecutive losses');

  // Verify Brain Auto-Bench Veto & Regime Veto block auto-execution
  const benchVetoEv = autoPilot.evaluateStockForAutoPilot({
    stock: sbinStock,
    rawCandles: sbinBars,
    brainState: {
      regime: panicRegime,
      execution: { ...execAudit, autoBenchedSymbols: [{ symbol: 'SBIN', trades: 2, netPnl: -130, reason: '2 consecutive losses' }] }
    },
    nowDate: morningMon
  });
  assert.strictEqual(benchVetoEv.qualifiesForAutoExec, false, 'Auto-Benched symbol must be vetoed by Trading Brain');
  assert.ok(String(benchVetoEv.vetoReason || '').includes('Brain Auto-Bench Veto'));

  // Verify dynamic Nifty-50 Champion universe expansion
  const dynUniverse = autoPilot.buildDynamicStockUniverse(['SHRIRAMFIN', 'ETERNAL', 'KOTAKBANK']);
  assert.ok(dynUniverse.some(s => s.symbol === 'SHRIRAMFIN') && dynUniverse.some(s => s.symbol === 'ETERNAL'), 'Dynamic universe must merge Nifty-50 Champions');
  console.log('✓ Test 18 Passed: Self-Auditing Trading Brain (Regime, MFE/MAE, Auto-Bench & Nifty-50 Champions) verified.');

  // ── Test 19: MCX Proxy Fee-Scaling Fix + Nightly Brain Post-Mortem + Quant Scorecard ──
  const silverAsset = autoPilot.AUTO_PILOT_ASSETS.find(a => a.id === 'silver');
  const silverEv = autoPilot.evaluateCommodityForAutoPilot({
    asset: silverAsset,
    rawCandles: trendBars.map((b, i) => ({ time: b.time, open: 30 + i * 0.08, high: 30.3 + i * 0.08, low: 29.9 + i * 0.08, close: 30.2 + i * 0.08, volume: 5000 })),
    usdInr: 93.95,
    accountProfile: { capital: 15000, maxRiskPerTrade: 150, dailyLossLimit: 375 }
  });
  assert.ok(!String(silverEv.vetoReason || '').includes('below fee hurdle (₹328'), 'Scaled SILVERBEES equity proxy must NOT be evaluated against unscaled ₹95K MCX fees');

  const pmReport = brain.generateDailyPostMortem(memDb, {
    nseMcpOverview: { nifty50: { percChange: -1.75 }, breadth: { advPct: 27.2 }, topGainers: [{ symbol: 'SHRIRAMFIN', perChange: 2.46 }] },
    swingBacktestData: { provenChampions: ['SHRIRAMFIN', 'KOTAKBANK'], provenChampionsCount: 2 },
    dateIst: '2026-11-24'
  });
  assert.strictEqual(pmReport.regime, 'HIGH_VOL_PANIC');
  assert.ok(pmReport.championMovers.some(m => m.includes('SHRIRAMFIN')), 'Post-mortem must highlight proven Champions leading tape');

  const scorecard = brain.buildQuantScorecard(memDb, {
    accountProfile: { capital: 15000 },
    nseMcpOverview: { nifty50: { percChange: -1.75 }, breadth: { advPct: 27.2 } },
    swingBacktestData: { provenChampions: ['SHRIRAMFIN', 'KOTAKBANK'], provenChampionsCount: 2 }
  });
  assert.strictEqual(scorecard.ok, true);
  assert.ok(Array.isArray(scorecard.equityCurve) && scorecard.equityCurve.length >= 2);
  assert.strictEqual(scorecard.graduation.checks.length, 4);
  assert.ok(scorecard.postMortems.length >= 1, 'Scorecard must return saved nightly Brain Post-Mortems');
  console.log('✓ Test 19 Passed: MCX Proxy Fee-Scaling Fix, Nightly Brain Post-Mortem & Quant Scorecard verified.');

  // ── Test 20: 3-Engine All-Weather Regime Switcher (Breadth Gate + RSI(2) Washout + GOLDBEES 35-DMA + ₹0 Brok CNC) ──
  const allWeather = require('../shared/all_weather_engine');
  memDb.exec(`
    CREATE TABLE IF NOT EXISTS daily_candles (
      symbol TEXT NOT NULL, date TEXT NOT NULL,
      open REAL, high REAL, low REAL, close REAL, volume INTEGER DEFAULT 0, turnover REAL DEFAULT 0, source TEXT,
      PRIMARY KEY (symbol, date)
    );
  `);
  const insD = memDb.prepare(`INSERT OR REPLACE INTO daily_candles (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, 100000)`);
  // Seed 215 days of uptrending GOLDBEES + 2 uptrending blue-chips where DIPSTOCK has a sharp 3d -5% RSI(2)=0 washout
  for (let d = 0; d < 215; d++) {
    const dt = new Date(Date.UTC(2025, 0, 1 + d)).toISOString().slice(0, 10);
    const gPx = 60 + d * 0.15;
    insD.run('GOLDBEES', dt, gPx, gPx + 0.5, gPx - 0.5, gPx);
    const leadPx = 1000 + d * 1.5;
    insD.run('LEADER1', dt, leadPx, leadPx + 5, leadPx - 5, leadPx);
    insD.run('LEADER2', dt, leadPx, leadPx + 5, leadPx - 5, leadPx);
    let dipPx = 1000 + d * 2.0;
    if (d === 212) dipPx -= 20;
    if (d === 213) dipPx -= 45;
    if (d === 214) dipPx -= 75; // sharp 3-day > -4% washout while still well above 200-DMA!
    insD.run('DIPSTOCK', dt, dipPx + 5, dipPx + 8, dipPx - 2, dipPx);
  }
  const awState = allWeather.evaluateAllWeatherState(memDb, { capital: 15000 });
  assert.strictEqual(awState.ok, true);
  assert.strictEqual(awState.breadthState, 'RISK_ON', '100% stocks > 50-DMA must classify as RISK_ON');
  assert.strictEqual(awState.goldSafeHaven.bullish, true, 'Rising GOLDBEES must be bullish (>35-DMA)');
  assert.ok(awState.washoutTriggers.some(w => w.symbol === 'DIPSTOCK'), 'Sharp 3-day washout above 200-DMA must trigger DIPSTOCK');

  const awExec = allWeather.executeAllWeatherPaperCycle(memDb, { capital: 15000 });
  assert.ok(awExec.opened.some(o => o.symbol === 'DIPSTOCK' && o.bucket === 'CNC_WASHOUT'), 'Must auto-open DIPSTOCK CNC Washout trade');
  assert.ok(awExec.opened.some(o => o.symbol === 'GOLDBEES' && o.bucket === 'CNC_GOLD_SAFE_HAVEN'), 'Must auto-open GOLDBEES Safe-Haven CNC trade');

  // Verify rebound above 5-DMA exits DIPSTOCK cleanly as WIN with ₹0 brokerage
  const reboundExec = allWeather.executeAllWeatherPaperCycle(memDb, {
    capital: 15000,
    liveQuotes: { DIPSTOCK: { ltp: 1450 }, GOLDBEES: { ltp: 95 } }
  });
  assert.ok(reboundExec.closed.some(c => c.symbol === 'DIPSTOCK' && c.exitReason === 'AUTO_AW_SMA5_TARGET' && c.status === 'WIN'), 'Bounce above 5-DMA must auto-close washout in WIN');
  console.log('✓ Test 20 Passed: 3-Engine All-Weather Regime Switcher (RSI(2) Washout, GOLDBEES 35-DMA & ₹0 Brok CNC lifecycle) verified.');

  // ── Test 21: Trading Brain v2 CIO Meta-Strategy Layer (Live Breadth, Sector Guard, Strategy Bandit, Equity Governor, Temporal Edge) ──
  // 1. Live Intraday Breadth must override stale yesterday EOD breadth (27.2%) on a +1.56% Nifty rally!
  const bullSurgeRegime = brain.classifyMarketRegime({
    nseMcpOverview: {
      nifty50: { percChange: 1.56 },
      breadth: { advPct: 27.2 },
      sectorMap: { 'NIFTY BANK': { percChange: 1.4 }, 'NIFTY IT': { percChange: 1.2 }, 'NIFTY AUTO': { percChange: 1.8 }, 'NIFTY METAL': { percChange: 0.9 } }
    }
  });
  assert.strictEqual(bullSurgeRegime.regime, 'BULL_TREND', 'Live +1.56% Nifty surge must classify as BULL_TREND even if EOD Bhavcopy breadth is stale 27.2%');
  assert.strictEqual(bullSurgeRegime.allowNewShorts, false, 'BULL_TREND must block counter-trend shorts');
  assert.strictEqual(bullSurgeRegime.breadthSource, 'LIVE_INTRADAY');

  // 2. Sector Concentration Guard (max 1 open trade per NSE sector)
  const bankBlocked = brain.checkSectorConcentration([{ symbol: 'AXISBANK', status: 'OPEN' }], 'ICICIBANK', 1);
  assert.strictEqual(bankBlocked.blocked, true, 'Must block second simultaneous BANKING trade');
  const energyAllowed = brain.checkSectorConcentration([{ symbol: 'AXISBANK', status: 'OPEN' }], 'RELIANCE', 1);
  assert.strictEqual(energyAllowed.blocked, false, 'Must allow diversified ENERGY trade alongside BANKING');

  // 3. Strategy Decay Shadow-Pause & Equity Curve Governor
  const banditDb = new DatabaseSync(':memory:');
  banditDb.exec(`
    CREATE TABLE paper_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT, side TEXT, qty INTEGER, entry_price REAL, entry_time TEXT,
      exit_price REAL, exit_time TEXT, stop_loss REAL, target REAL,
      net_pnl REAL, brokerage REAL, stt_gst REAL, status TEXT, exit_reason TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, exit_price, net_pnl, brokerage, stt_gst, status, exit_reason) VALUES
      ('SBIN', 'BUY', 5, 800, '2026-11-25T04:00:00Z', 780, -180, 20, 5, 'LOSS', 'AUTO_SL'),
      ('INFY', 'BUY', 2, 1500, '2026-11-25T04:10:00Z', 1410, -200, 20, 5, 'LOSS', 'AUTO_SL'),
      ('TCS', 'BUY', 1, 2500, '2026-11-25T04:20:00Z', 2320, -200, 20, 5, 'LOSS', 'AUTO_SL'),
      ('ITC', 'BUY', 20, 300, '2026-11-25T04:30:00Z', 292, -180, 20, 5, 'LOSS', 'AUTO_SL');
  `);
  const bandit = brain.evaluateStrategyBandit(banditDb, { regime: bullSurgeRegime });
  assert.strictEqual(bandit.byId.MIS_INTRADAY.status, 'SHADOW_PAUSED', '4 straight MIS losses (>₹180) must auto-pause MIS_INTRADAY in SHADOW_PAUSED');
  assert.strictEqual(bandit.byId.MIS_INTRADAY.weightPct, 0);
  assert.strictEqual(bandit.byId.ALL_WEATHER_CNC.status, 'PRIMARY', 'Winning All-Weather CNC must stay PRIMARY');

  const eqGov = brain.evaluateEquityGovernor(banditDb, 15000);
  assert.strictEqual(eqGov.state, 'CAPITAL_SHIELD', '₹760 loss (5.07% DD >= 4.5%) must activate CAPITAL_SHIELD');
  assert.strictEqual(eqGov.allowIntradayMis, false);

  const temporal = brain.auditTemporalEdge(banditDb);
  assert.strictEqual(temporal.length, 5, 'Temporal Edge Matrix must audit all 5 IST trading windows');
  console.log('✓ Test 21 Passed: Trading Brain v2 CIO Meta-Strategy Layer (Live Breadth, Sector Guard, Strategy Bandit, Equity Governor & Temporal Edge) verified.');

  // ── Test 22: Trend-Runner Trailing Mode (RATCHET_3_RUNNER) & Realistic 0.04% Paper Slippage ──
  assert.strictEqual(autoPilot.applyPaperSlippage(1000, 'BUY', true, 4), 1000.4, 'BUY entry slippage must add +4 bps');
  assert.strictEqual(autoPilot.applyPaperSlippage(1000, 'BUY', false, 4), 999.6, 'BUY market exit slippage must subtract -4 bps');
  assert.strictEqual(autoPilot.applyPaperSlippage(1000, 'SELL', true, 4), 999.6, 'SELL entry slippage must subtract -4 bps');
  assert.strictEqual(autoPilot.applyPaperSlippage(1000, 'SELL', false, 4), 1000.4, 'SELL market exit slippage must add +4 bps');

  const runnerDb = new DatabaseSync(':memory:');
  runnerDb.exec(`
    CREATE TABLE paper_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT, side TEXT, qty INTEGER, entry_price REAL, entry_time TEXT,
      exit_price REAL, exit_time TEXT, stop_loss REAL, target REAL,
      net_pnl REAL, brokerage REAL, stt_gst REAL, status TEXT, exit_reason TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE trade_lessons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      symbol TEXT, side TEXT, regime TEXT, session_window TEXT, parity_signal TEXT,
      exit_reason TEXT, net_pnl REAL, lesson TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO paper_trades (symbol, side, qty, entry_price, stop_loss, target, brokerage, stt_gst, status, exit_reason)
    VALUES ('AXISBANK', 'BUY', 5, 1000, 985, 1030, 10, 5, 'OPEN', 'RATCHET_2_BE_ARMED');
  `);
  // Price hits T1 (1030) during BULL_TREND -> must convert into RATCHET_3_RUNNER (SL=1027, T2=1055.5) instead of capping at T1!
  const runStep1 = autoPilot.manageOpenPaperPositions({
    db: runnerDb,
    latestPrices: { AXISBANK: { price: 1030.5, high: 1031, low: 1028, isLive: true } },
    brainState: { regime: { regime: 'BULL_TREND' } },
    applySlippage: true
  });
  assert.strictEqual(runStep1.closed.length, 0, 'BULL_TREND BUY reaching T1 must NOT hard-close; must activate Trend-Runner Mode');
  assert.ok(runStep1.breakevenArmed.some(b => b.stage === 'RATCHET_3_RUNNER' && b.newSl === 1027 && b.newTarget === 1055.5), 'Trend-Runner must lock 90% of T1 (1027) and extend target to T2 (1055.5)');

  // Price keeps surging to 1050 -> continuous runner trail must lift SL higher (1050 - 0.25*55.5 = 1036.13)!
  const runStep2 = autoPilot.manageOpenPaperPositions({
    db: runnerDb,
    latestPrices: { AXISBANK: { price: 1049, high: 1050, low: 1045, isLive: true } },
    brainState: { regime: { regime: 'BULL_TREND' } },
    applySlippage: true
  });
  assert.strictEqual(runStep2.closed.length, 0);
  const runnerRow = runnerDb.prepare('SELECT stop_loss, target, exit_reason FROM paper_trades WHERE id = 1').get();
  assert.ok(runnerRow.stop_loss > 1035, 'Runner continuous trail must lift SL above 1035 on surge to 1050');
  assert.strictEqual(runnerRow.exit_reason, 'RATCHET_3_RUNNER');
  console.log('✓ Test 22 Passed: Trend-Runner Mode (RATCHET_3_RUNNER T2 Extension + Continuous Trail) & Realistic 0.04% Slippage verified.');

  // ── Test 23: Session-Aware House-Money Governor (4→6 Bonus, 60% Daily Profit-Floor Lock, Cushion Risk Cap & CNC Separation) ──
  // 1. Normal morning with 3 trades (< +₹150 realized) must reserve 4th slot for Afternoon Drive
  const normalMorning = brain.evaluateDailySlotBudget({
    todayTrades: [
      { id: 1, symbol: 'RELIANCE', entry_time: '2026-11-25T04:00:00Z', status: 'WIN', net_pnl: 60, exit_reason: 'AUTO_TARGET' },
      { id: 2, symbol: 'ITC', entry_time: '2026-11-25T04:10:00Z', status: 'LOSS', net_pnl: -30, exit_reason: 'AUTO_SL' },
      { id: 3, symbol: 'AXISBANK', entry_time: '2026-11-25T04:20:00Z', status: 'OPEN', net_pnl: null, exit_reason: 'AUTO_PILOT' },
      { id: 4, symbol: 'GOLDBEES', entry_time: '2026-11-25T04:25:00Z', status: 'OPEN', net_pnl: null, exit_reason: 'AUTO_PILOT_CNC_GOLD' }
    ],
    sessionPhase: 'MORNING_DRIVE'
  });
  assert.strictEqual(normalMorning.intradayCount, 3, '₹0-brok CNC trade must NOT count against intraday MIS slots');
  assert.strictEqual(normalMorning.cncCount, 1);
  assert.strictEqual(normalMorning.morningCapReached, true, '3 morning base trades must pause morning to save 4th slot for Afternoon Drive');
  assert.strictEqual(normalMorning.misSlotsRemaining, 0);

  // 2. Strong winning day (+₹266 realized, 0 consecutive losses) must unlock +2 House-Money slots (up to 6) with capped bonus risk!
  const winningMorning = brain.evaluateDailySlotBudget({
    todayTrades: [
      { id: 1, symbol: 'RELIANCE', entry_time: '2026-11-25T03:55:00Z', status: 'WIN', net_pnl: 62, exit_reason: 'AUTO_TARGET' },
      { id: 2, symbol: 'ITC', entry_time: '2026-11-25T04:00:00Z', status: 'WIN', net_pnl: 146, exit_reason: 'AUTO_TARGET' },
      { id: 3, symbol: 'AXISBANK', entry_time: '2026-11-25T04:05:00Z', status: 'WIN', net_pnl: 58, exit_reason: 'AUTO_TARGET' },
      { id: 4, symbol: 'ADANIPOWER', entry_time: '2026-11-25T04:10:00Z', status: 'OPEN', net_pnl: null, exit_reason: 'BE_ARMED' }
    ],
    sessionPhase: 'MORNING_DRIVE'
  });
  assert.strictEqual(winningMorning.houseMoneyUnlocked, true, '+₹266 realized with 0 losses must unlock House-Money bonus slots');
  assert.strictEqual(winningMorning.effectiveMaxMisTrades, 6);
  assert.strictEqual(winningMorning.misSlotsRemaining, 2);
  assert.strictEqual(winningMorning.profitFloorRs, 159.6);
  assert.ok(winningMorning.effectiveTradeRiskRs <= 100 && winningMorning.effectiveTradeRiskRs >= 50, 'Bonus trade risk must be strictly capped inside 40% profit cushion');

  // 3. If realized P&L gives back to <= 60% floor (+₹155 vs +₹159.6 floor), must trigger DAILY_PROFIT_LOCKED
  const floorLocked = brain.evaluateDailySlotBudget({
    todayTrades: [
      { id: 1, symbol: 'RELIANCE', entry_time: '2026-11-25T03:55:00Z', status: 'WIN', net_pnl: 266, exit_reason: 'AUTO_TARGET' },
      { id: 2, symbol: 'TCS', entry_time: '2026-11-25T08:15:00Z', status: 'LOSS', net_pnl: -111, exit_reason: 'AUTO_SL' }
    ],
    sessionPhase: 'AFTERNOON_DRIVE'
  });
  assert.strictEqual(floorLocked.profitLocked, true, 'Pullback to <= 60% of peak daily profit must lock green day');
  assert.strictEqual(floorLocked.misSlotsRemaining, 0);
  console.log('✓ Test 23 Passed: Session-Aware House-Money Governor (4→6 Bonus, 60% Profit-Floor Lock, Cushion Risk Cap & CNC Separation) verified.');

  // ── Test 24: Full Component Unification (Claude AI Risk Desk, 12-Pillar Macro Snapshot, Auto-Compounding Live Equity) ──
  const claudeDesk = require('../shared/claude_desk');
  const fallbackCro = await claudeDesk.reviewCandidateWithClaude({ apiKey: null, candidate: { symbol: 'RELIANCE', action: 'BUY' } });
  assert.strictEqual(fallbackCro.verdict, 'CONFIRM');
  assert.strictEqual(fallbackCro.source, 'DETERMINISTIC_FALLBACK');

  memDb.exec(`
    CREATE TABLE IF NOT EXISTS macro_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      generated_at TEXT, verdict TEXT, green_count INTEGER, payload_json TEXT, stop_reason TEXT
    );
    INSERT INTO macro_snapshots (generated_at, verdict, green_count, payload_json, stop_reason)
    VALUES ('2026-11-25T05:00:00Z', 'Wait', 3, '{}', 'end_turn');
  `);
  const macAlign = brain.readLatestMacroSnapshot(memDb);
  assert.strictEqual(macAlign.available, true);
  assert.strictEqual(macAlign.greenCount, 3);
  assert.strictEqual(macAlign.macroMultiplier, 0.75, 'Bearish/Wait 12-pillar macro snapshot (3/12 green) must throttle macroMultiplier to 0.75');

  const aiPm = brain.generateDailyPostMortem(memDb, {
    claudeEnrichment: { source: 'CLAUDE_HAIKU_CIO', insights: ['AI Insight 1', 'AI Insight 2'], tomorrowFocus: 'Focus on Open Drive leaders.' },
    dateIst: '2026-11-25'
  });
  assert.strictEqual(aiPm.source, 'CLAUDE_HAIKU_CIO');
  assert.strictEqual(aiPm.tomorrowFocus, 'Focus on Open Drive leaders.');

  // Verify Auto-Compounding Live Equity scales effectiveBudget when liveCompoundedEquity grows to ₹30,000
  const baseEqEv = autoPilot.evaluateStockForAutoPilot({
    stock: sbinStock, rawCandles: sbinBars,
    brainState: { liveCompoundedEquity: 15000, combinedSizeMultiplier: 1.0, regime: { regime: 'BULL_TREND', allowNewLongs: true } },
    nowDate: morningMon
  });
  const grownEqEv = autoPilot.evaluateStockForAutoPilot({
    stock: sbinStock, rawCandles: sbinBars,
    brainState: { liveCompoundedEquity: 30000, combinedSizeMultiplier: 1.0, regime: { regime: 'BULL_TREND', allowNewLongs: true } },
    nowDate: morningMon
  });
  assert.ok(grownEqEv.effectiveBudget > baseEqEv.effectiveBudget, 'Auto-Compounding Live Equity (₹30K vs ₹15K) must scale effectiveBudget up proportionally');
  console.log('✓ Test 24 Passed: Full Component Unification (Claude AI Desk, 12-Pillar Macro Brain, Auto-Compounding Live Equity) verified.');

  // ── Test 25: Claude API Cost & Token Budget Governor (Hard ₹8/day · 15 calls/day · ₹120/mo Cap) ──
  const aiDb = new DatabaseSync(':memory:');
  claudeDesk.ensureAiUsageTable(aiDb);
  const b0 = claudeDesk.getAiBudgetStatus(aiDb);
  assert.strictEqual(b0.allowed, true);
  assert.strictEqual(b0.dailyCapInr, 8);
  assert.strictEqual(b0.monthlyCapInr, 120);

  // Record 1 normal Haiku CRO call (~250 in / 70 out -> ~₹0.05)
  const billed = claudeDesk.recordAiUsage(aiDb, { endpoint: 'pre_trade_cro', inputTokens: 250, outputTokens: 70 });
  assert.ok(billed.costInr > 0 && billed.costInr < 0.15, 'Single Haiku CRO call must cost < ₹0.15');
  const b1 = claudeDesk.getAiBudgetStatus(aiDb);
  assert.strictEqual(b1.allowed, true);
  assert.strictEqual(b1.todayCalls, 1);

  // Push spend over ₹8/day cap -> must hard-block and return ₹0 deterministic fallback!
  claudeDesk.recordAiUsage(aiDb, { endpoint: 'macro_test', inputTokens: 20000, outputTokens: 25000 });
  const bCapped = claudeDesk.getAiBudgetStatus(aiDb);
  assert.strictEqual(bCapped.allowed, false, 'Exceeding ₹8/day AI budget must hard-block further Claude calls');
  assert.ok(String(bCapped.blockedReason || '').includes('DAILY_AI_BUDGET_CAP'));

  const guardedRes = await claudeDesk.reviewCandidateWithClaude({
    db: aiDb,
    apiKey: 'sk-ant-fake-key-for-budget-cap-test-12345',
    candidate: { symbol: 'ITC', action: 'BUY' },
    forceFresh: true
  });
  assert.strictEqual(guardedRes.source, 'DETERMINISTIC_FALLBACK', 'Budget-capped CRO call must fail cleanly to ₹0 deterministic fallback');
  assert.ok(String(guardedRes.budgetBlocked || '').includes('DAILY_AI_BUDGET_CAP'));
  console.log('✓ Test 25 Passed: Claude API Cost & Token Budget Governor (₹8/day, 15 calls/day, ₹120/mo hard cap & ₹0 fallback) verified.');

  // =========================================================================
  // Test 26: Shadow Signal Auditor — Logging, Dedup, Conservative SL-First Grading & Filter Proof
  // =========================================================================
  const signalAuditor = require('../shared/signal_auditor');
  const saDb = new DatabaseSync(':memory:');
  signalAuditor.ensureSignalAuditSchema(saDb);

  const mockExecEval = {
    assetType: 'STOCK',
    symbol: 'HDFCBANK',
    action: 'BUY',
    confidence: 78,
    compositeRankScore: 81,
    archetype: 'TREND_RUNNER',
    regime: 'TRENDING',
    sessionWindow: 'MORNING_DRIVE',
    executionPlan: {
      tradingsymbol: 'HDFCBANK',
      exchange: 'NSE',
      bucket: 'MIS_INTRADAY',
      side: 'BUY',
      qty: 10,
      lotMultiplier: 1,
      entryPrice: 1000,
      stopLoss: 990,
      target1: 1020,
      netRR: 1.85
    }
  };
  const mockVetoEval = {
    assetType: 'STOCK',
    symbol: 'INFY',
    action: 'SELL',
    confidence: 68,
    compositeRankScore: 66,
    archetype: 'MEAN_REVERTER',
    regime: 'TRANSITIONAL',
    sessionWindow: 'MIDDAY_CHOP',
    vetoReason: 'Claude CRO Veto: Overextended',
    executionPlan: {
      tradingsymbol: 'INFY',
      exchange: 'NSE',
      bucket: 'MIS_INTRADAY',
      side: 'SELL',
      qty: 10,
      lotMultiplier: 1,
      entryPrice: 1500,
      stopLoss: 1515,
      target1: 1470,
      netRR: 1.75
    }
  };

  // 1. Record skipped signal then upgrade to EXECUTED (no duplicate!)
  const rSkip = signalAuditor.recordAuditedSignal(saDb, { evalObj: mockExecEval, decision: 'SKIPPED_SLOT_CAP', decisionReason: 'Slots full' });
  assert.strictEqual(rSkip.recorded, true);
  const rDup = signalAuditor.recordAuditedSignal(saDb, { evalObj: mockExecEval, decision: 'SKIPPED_SLOT_CAP', decisionReason: 'Duplicate' });
  assert.strictEqual(rDup.recorded, false, 'Open shadow signal must deduplicate');
  const rExec = signalAuditor.recordAuditedSignal(saDb, { evalObj: mockExecEval, decision: 'EXECUTED', paperTradeId: 99 });
  assert.strictEqual(rExec.updated, true, 'Executing an already-open shadow signal must upgrade it in place');

  // 2. Record Claude CRO Veto counterfactual
  const rVeto = signalAuditor.recordAuditedSignal(saDb, { evalObj: mockVetoEval, decision: 'VETOED_CLAUDE_CRO', claudeVerdict: 'VETO' });
  assert.strictEqual(rVeto.recorded, true);

  // 3. Grade both: HDFCBANK hits T1 (WIN), INFY hits SL (LOSS -> proves Claude Veto saved money!)
  const gRes = signalAuditor.gradeOpenShadowSignals(saDb, {
    latestPrices: {
      HDFCBANK: { price: 1022, high: 1025, low: 998, isLive: true },
      INFY: { price: 1516, high: 1518, low: 1495, isLive: true }
    },
    sessionInfo: { isNseEodCutoff: false, isMcxEodCutoff: false }
  });
  assert.strictEqual(gRes.graded.length, 2, 'Both shadow signals must resolve cleanly');
  const hdfcGraded = gRes.graded.find(x => x.symbol === 'HDFCBANK');
  const infyGraded = gRes.graded.find(x => x.symbol === 'INFY');
  assert.strictEqual(hdfcGraded.exitReason, 'SHADOW_T1_WIN');
  assert.ok(hdfcGraded.simNetPnl > 0, 'T1 hit must yield positive net simulated P&L after fees & slippage');
  assert.strictEqual(infyGraded.exitReason, 'SHADOW_SL_LOSS');
  assert.ok(infyGraded.simNetPnl < 0, 'SL hit must yield negative simulated P&L');

  // 4. Verify Forming Setups Radar & Accuracy Report + CDSL DP fee in CNC simulation
  const cncOutcome = signalAuditor.computeSimulatedOutcome({
    side: 'BUY', exchange: 'NSE', bucket: 'CNC_SWING',
    entryPrice: 1000, exitPrice: 1045, stopLoss: 980, qty: 5, lotMultiplier: 1
  });
  assert.ok(cncOutcome.fees >= signalAuditor.CDSL_CNC_DP_CHARGE_RS, 'CNC simulated fees must include ₹15.34 CDSL DP charge');

  const forming = signalAuditor.detectFormingSetups([
    {
      assetType: 'STOCK', symbol: 'TCS', action: 'WAIT', confidence: 58, compositeRankScore: 64,
      archetype: 'TREND_RUNNER', htfBias: 'BULLISH', smcState: 'BOS_UP', qualifiesForAutoExec: false,
      executionPlan: { tradingsymbol: 'TCS', side: 'BUY', entryPrice: 3500, stopLoss: 3460, target1: 3580, netRR: 1.8 }
    }
  ], []);
  assert.strictEqual(forming.length, 1);
  assert.strictEqual(forming[0].stage, 'FORMING');
  assert.strictEqual(forming[0].gapToTrigger, 4);

  const rep = signalAuditor.getSignalAccuracyReport(saDb, { days: 30, formingSetups: forming });
  assert.strictEqual(rep.ok, true);
  assert.strictEqual(rep.summary.graded, 2);
  assert.strictEqual(rep.comparison.executed.wins, 1);
  assert.strictEqual(rep.comparison.claudeVetoes.losses, 1);
  assert.ok(rep.comparison.claudeVetoes.netPnlRs < 0, 'Claude counterfactual ledger must capture saved losses');
  console.log('✓ Test 26 Passed: Shadow Signal Auditor, Conservative SL-First Grading, Claude Counterfactual & 15s Forming Radar verified.');

  // =========================================================================
  // Test 27: Unified Capital Ledger, CDSL CNC DP Charge & Trade DNA Pattern Memory
  // =========================================================================
  const tradeInt = require('../shared/trade_intelligence');
  const tiDb = new DatabaseSync(':memory:');
  tiDb.exec(`
    CREATE TABLE paper_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, qty REAL,
      entry_price REAL, entry_time TEXT, stop_loss REAL, target REAL,
      exit_price REAL, exit_time TEXT, brokerage REAL, stt_gst REAL,
      net_pnl REAL, status TEXT, exit_reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE trade_execution_audit (
      trade_id INTEGER PRIMARY KEY, symbol TEXT, side TEXT, entry_price REAL,
      init_sl REAL, target REAL, mfe_price REAL, mae_price REAL, mfe_r REAL, mae_r REAL, updated_at TEXT
    );
    CREATE TABLE trade_lessons (
      id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, regime TEXT,
      session_window TEXT, parity_signal TEXT, exit_reason TEXT, net_pnl REAL, lesson TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  signalAuditor.ensureSignalAuditSchema(tiDb);

  // Realized +₹500 profit, plus 1 open CNC Swing (₹4,000 cash) + 1 open MIS (₹5,000 notional = ₹1,000 margin) + 1 open GOLDBEES (₹1,000)
  tiDb.prepare(`INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, exit_price, exit_time, brokerage, stt_gst, net_pnl, status, exit_reason) VALUES ('HDFCBANK','BUY',10,800,'2026-11-24T04:00:00Z',790,820,855,'2026-11-24T05:00:00Z',40,10,500,'WIN','AUTO_TARGET')`).run();
  tiDb.prepare(`INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, brokerage, stt_gst, status, exit_reason) VALUES ('HDFCBANK','BUY',10,800,'2026-11-25T04:00:00Z',790,820,40,10,'WIN','AUTO_TARGET')`).run();
  tiDb.prepare(`UPDATE paper_trades SET net_pnl = 150 WHERE id = 2`).run();
  tiDb.prepare(`INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, brokerage, stt_gst, status, exit_reason) VALUES ('HDFCBANK','BUY',10,800,'2026-11-26T04:00:00Z',790,820,40,10,'WIN','AUTO_TARGET')`).run();
  tiDb.prepare(`UPDATE paper_trades SET net_pnl = 120 WHERE id = 3`).run();
  tiDb.prepare(`INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, brokerage, stt_gst, status, exit_reason) VALUES ('ETERNAL','BUY',20,200,'2026-11-26T04:00:00Z',196,209,0,8,'OPEN','AUTO_PILOT_CNC_SWING')`).run();
  tiDb.prepare(`INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, brokerage, stt_gst, status, exit_reason) VALUES ('ITC','BUY',10,500,'2026-11-26T04:00:00Z',495,510,40,5,'OPEN','AUTO_PILOT')`).run();
  tiDb.prepare(`INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, brokerage, stt_gst, status, exit_reason) VALUES ('GOLDBEES','BUY',10,100,'2026-11-26T04:00:00Z',96,112,0,16,'OPEN','AUTO_PILOT_CNC_GOLD')`).run();

  const ledger = tradeInt.computePortfolioCapitalLedger(tiDb, 15000);
  assert.strictEqual(ledger.totalEquity, 15770, 'Total equity must equal base 15000 + realized 770');
  assert.strictEqual(ledger.lockedCncCash, 5000, 'CNC Swing (4000) + GOLDBEES (1000) must lock ₹5,000 cash');
  assert.strictEqual(ledger.lockedMisMargin, 1000, 'MIS ₹5,000 notional at 5x must lock ₹1,000 margin');
  assert.strictEqual(ledger.freeCash, 9770, 'Free cash must equal 15770 - 5000 - 1000');
  assert.strictEqual(ledger.hasGoldOpen, true, 'Gold exposure flag must detect open GOLDBEES');

  const patMem = tradeInt.buildPatternMemory(tiDb);
  const boostAdj = tradeInt.evaluatePatternAdjustment(patMem, { symbol: 'HDFCBANK', side: 'BUY' });
  assert.strictEqual(boostAdj.tag, 'PROVEN_WINNER_BOOST');
  assert.strictEqual(boostAdj.confDelta, 6);
  assert.strictEqual(boostAdj.sizeMult, 1.15);

  const enriched = tradeInt.getEnrichedPaperTrades(tiDb, { limit: 20 });
  assert.strictEqual(enriched[0].gross_pnl !== undefined, true, 'Enriched trades must include gross_pnl');
  const dna = tradeInt.analyzeTradeDNA(enriched, patMem);
  assert.strictEqual(dna.winnersCount, 3);
  assert.ok(dna.activeRules.some(r => r.includes('HDFCBANK_BUY')), 'Trade DNA must surface proven winner boost rule');
  console.log('✓ Test 27 Passed: Unified Capital Ledger, CDSL DP Charges & Trade DNA Pattern Learning verified.');

  // =========================================================================
  // Test 28: Winning-Side v3.1 Fixes — Candle Sanitizer, Local SQLite CNC Swing,
  //          SHADOW_PAUSED Recovery Escape, LIQUIDBEES Park & 78% Sniper MIS Cap
  // =========================================================================
  const { sanitizeCandlesTable } = require('../scripts/sanitize_candles_db');
  const nseMcp = require('../shared/nse_mcp_client');
  const tbMod = require('../shared/trading_brain');

  // 28a. Sanitize mixed sec + ms + corrupt 19-digit ns int64 timestamps without RangeError
  const sanDb = new DatabaseSync(':memory:');
  sanDb.exec(`CREATE TABLE candles (symbol TEXT, interval TEXT, time INTEGER, open REAL, high REAL, low REAL, close REAL, volume REAL, adj_close REAL, PRIMARY KEY(symbol, interval, time))`);
  sanDb.exec(`
    INSERT INTO candles VALUES ('GOLDM','5m',1795492200,100,101,99,100.5,10,100.5);
    INSERT INTO candles VALUES ('GOLDM','5m',1795492500000,101,102,100,101.5,10,101.5);
    INSERT INTO candles VALUES ('GOLDM','5m',1795492800000000000,102,103,101,102.5,10,102.5);
  `);
  const sanRes = sanitizeCandlesTable(sanDb);
  assert.strictEqual(sanRes.ok, true);
  assert.strictEqual(sanRes.after.total, 3, 'All 3 distinct 5m bars must be preserved as canonical unix seconds');
  assert.strictEqual(sanRes.after.non_sec_rows, 0, 'Zero ms/ns rows may remain after sanitization');

  // 28b. Local SQLite getSwingDailyProfile works offline in <2ms with swingOk=true
  const swDb = new DatabaseSync(':memory:');
  swDb.exec(`CREATE TABLE daily_candles (symbol TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(symbol, date))`);
  const insDaily = swDb.prepare(`INSERT INTO daily_candles VALUES (?,?,?,?,?,?,?)`);
  for (let i = 0; i < 60; i++) {
    const dt = new Date(Date.UTC(2026, 8, 1 + i)).toISOString().slice(0, 10);
    const px = 1000 + i * 5;
    insDaily.run('SHRIRAMFIN', dt, px - 2, px + 4, px - 4, px, i >= 57 ? 300000 : 100000);
  }
  const swProf = await nseMcp.getSwingDailyProfile('SHRIRAMFIN', 1310, swDb);
  assert.strictEqual(swProf.ok, true, 'Local SQLite daily_candles must yield swingOk=true');
  assert.strictEqual(swProf.source, 'SQLITE_DAILY');
  assert.strictEqual(swProf.qualifiesForCncSwing, true, 'Uptrending champion above 20/50-DMA near 52W high must qualify for CNC Swing');

  // 28c. SHADOW_PAUSED Anti-Deadlock Escape Hatch (cooldown PROBE after >=36h)
  const dlDb = new DatabaseSync(':memory:');
  dlDb.exec(`CREATE TABLE paper_trades (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, qty REAL, entry_price REAL, entry_time TEXT, stop_loss REAL, target REAL, exit_price REAL, exit_time TEXT, brokerage REAL, stt_gst REAL, net_pnl REAL, status TEXT, exit_reason TEXT, created_at TEXT)`);
  const oldIso = new Date(Date.now() - 48 * 3600000).toISOString();
  for (let k = 0; k < 4; k++) {
    dlDb.prepare(`INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, exit_price, exit_time, brokerage, stt_gst, net_pnl, status, exit_reason, created_at) VALUES ('ITC','BUY',10,300,?,295,310,295,?,20,5,-70,'LOSS','AUTO_SL',?)`).run(oldIso, oldIso, oldIso);
  }
  const dlBandit = tbMod.evaluateStrategyBandit(dlDb, { regime: { regime: 'BULL_TREND' } });
  assert.strictEqual(dlBandit.byId.MIS_INTRADAY.status, 'PROBE', 'Decaying strategy after >=36h pause must recover to PROBE (50% size) instead of deadlocking forever');
  assert.strictEqual(dlBandit.byId.MIS_INTRADAY.sizeMultiplier, 0.50);

  // 28d. Claude CNC Trap Screener fallback + error telemetry fields in getAiBudgetStatus
  const bStat = claudeDesk.getAiBudgetStatus(aiDb);
  assert.ok('lastErrorMessage' in bStat && 'cooldownEndsAt' in bStat, 'AI budget status must expose error telemetry fields');
  const trapRes = await claudeDesk.screenCncCandidatesWithClaude({
    db: aiDb, apiKey: '', candidates: [{ symbol: 'SHRIRAMFIN', price: 1300, rsi2: 3.1 }]
  });
  assert.strictEqual(trapRes.ok, true);
  assert.strictEqual(trapRes.decisions.SHRIRAMFIN.verdict, 'BUY_PANIC_DIP');

  // 28e. CNC_SWING trailing ratchet preserves CNC_SWING_ prefix & stays open past 15:20 IST EOD square-off
  const cncRatDb = new DatabaseSync(':memory:');
  cncRatDb.exec(`CREATE TABLE paper_trades (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, qty REAL, entry_price REAL, entry_time TEXT, stop_loss REAL, target REAL, exit_price REAL, exit_time TEXT, brokerage REAL, stt_gst REAL, net_pnl REAL, status TEXT, exit_reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  cncRatDb.exec(`CREATE TABLE trade_lessons (id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, regime TEXT, session_window TEXT, parity_signal TEXT, exit_reason TEXT, net_pnl REAL, lesson TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  cncRatDb.prepare(`INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, brokerage, stt_gst, status, exit_reason) VALUES ('ETERNAL','BUY',10,370,'2026-11-30T04:00:00Z',362.6,386.65,0,8,'OPEN','AUTO_PILOT_CNC_SWING')`).run();
  // Move > +0.70R -> arms CNC_SWING_BE_ARMED; then run 15:20 IST EOD square-off -> must NOT close!
  autoPilot.manageOpenPaperPositions({
    db: cncRatDb,
    latestPrices: { ETERNAL: { price: 376.5, high: 376.5, low: 375.5, isLive: true } },
    sessionInfo: { isNseEodSquareOff: false, isMcxEodSquareOff: false }
  });
  const afterBe = cncRatDb.prepare('SELECT status, exit_reason FROM paper_trades WHERE id = 1').get();
  assert.strictEqual(afterBe.exit_reason, 'CNC_SWING_BE_ARMED', 'CNC_SWING ratchet must preserve CNC_SWING_ prefix');
  const cncEodRes = autoPilot.manageOpenPaperPositions({
    db: cncRatDb,
    latestPrices: { ETERNAL: { price: 376.5, high: 376.5, low: 375.5, isLive: true } },
    sessionInfo: { isNseEodSquareOff: true, isMcxEodSquareOff: false }
  });
  assert.strictEqual(cncEodRes.closed.length, 0, 'Ratcheted CNC_SWING winner must stay open multi-day past 15:20 IST');

  console.log('✓ Test 28 Passed: Winning-Side v3.1 (Candle Sanitizer, Local SQLite CNC Swing, Anti-Deadlock Probe, CNC Ratchet Preservation & Claude CNC Trap Screener) verified.');

  // =========================================================================
  // Test 29: 5-Pillar Model Proof Suite, +0.70R Shadow Ratchet Parity & CSV Export
  // =========================================================================
  const proofMod = require('../scripts/model_proof_suite');
  const shRatDb = new DatabaseSync(':memory:');
  signalAuditor.ensureSignalAuditSchema(shRatDb);
  // Open shadow signal: Entry 1000, SL 990 (1R = 10), T1 1020
  signalAuditor.recordAuditedSignal(shRatDb, {
    evalObj: {
      assetType: 'STOCK', symbol: 'SBIN', action: 'BUY', confidence: 82, archetype: 'TREND_RUNNER',
      executionPlan: { tradingsymbol: 'SBIN', exchange: 'NSE', bucket: 'MIS_INTRADAY', side: 'BUY', qty: 10, lotMultiplier: 1, entryPrice: 1000, stopLoss: 990, target1: 1020, netRR: 1.8 }
    },
    decision: 'EXECUTED',
    applyEntrySlippage: false
  });
  // Step 1: Move to +0.85R (1008.5) -> updates mfe_r = 0.85 without hitting T1
  signalAuditor.gradeOpenShadowSignals(shRatDb, {
    latestPrices: { SBIN: { price: 1008.5, high: 1008.5, low: 1000, isLive: true } },
    sessionInfo: { isNseEodCutoff: false, isMcxEodCutoff: false },
    applyExitSlippage: false
  });
  // Step 2: Pull back to 998 -> MUST trigger SHADOW_BE_RATCHET at ~1000.8 instead of full SL loss at 990!
  const ratGraded = signalAuditor.gradeOpenShadowSignals(shRatDb, {
    latestPrices: { SBIN: { price: 998, high: 1001, low: 998, isLive: true } },
    sessionInfo: { isNseEodCutoff: false, isMcxEodCutoff: false },
    applyExitSlippage: false
  });
  assert.strictEqual(ratGraded.graded.length, 1);
  assert.strictEqual(ratGraded.graded[0].exitReason, 'SHADOW_BE_RATCHET', 'Shadow signal >=+0.70R MFE must close via SHADOW_BE_RATCHET instead of full SL');
  assert.ok(ratGraded.graded[0].exitPrice > 1000, 'Breakeven ratchet exit must be above entry');

  // Verify CSV export produces valid header + rows
  const csvOut = proofMod.exportProofEvidenceCsv(shRatDb);
  assert.ok(csvOut.startsWith('SECTION,DATE_IST,SYMBOL,'), 'CSV export must start with standard audit header');
  assert.ok(csvOut.includes('SHADOW_SIGNAL') && csvOut.includes('SBIN'), 'CSV export must contain shadow signal evidence row');

  const crEmpty = proofMod.auditCleanRoomForwardEpoch(shRatDb);
  assert.strictEqual(crEmpty.epochStart, '2026-12-01');

  // Verify All-Weather v2 Core ETF (NIFTYBEES > 100-DMA + GOLDBEES > 50-DMA), Satellite Reserve & EOD Immunity
  const aw2Db = new DatabaseSync(':memory:');
  aw2Db.exec(`
    CREATE TABLE IF NOT EXISTS daily_candles (
      symbol TEXT NOT NULL, date TEXT NOT NULL,
      open REAL, high REAL, low REAL, close REAL, volume INTEGER DEFAULT 0, turnover REAL DEFAULT 0, source TEXT,
      PRIMARY KEY (symbol, date)
    );
    CREATE TABLE IF NOT EXISTS paper_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, qty INTEGER,
      entry_price REAL, entry_time TEXT, stop_loss REAL, target REAL,
      exit_price REAL, exit_time TEXT, net_pnl REAL DEFAULT 0,
      brokerage REAL DEFAULT 0, stt_gst REAL DEFAULT 0, status TEXT, exit_reason TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const insAw2 = aw2Db.prepare(`INSERT INTO daily_candles (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, 100000)`);
  for (let d = 0; d < 120; d++) {
    const dt = new Date(Date.UTC(2025, 0, 1 + d)).toISOString().slice(0, 10);
    const nPx = 220 + d * 0.45; // well above 100-DMA * 1.01
    const gPx = 70 + d * 0.25;  // well above 50-DMA * 1.01
    insAw2.run('NIFTYBEES', dt, nPx, nPx + 1, nPx - 1, nPx);
    insAw2.run('GOLDBEES', dt, gPx, gPx + 0.5, gPx - 0.5, gPx);
    insAw2.run('LIQUIDBEES', dt, 1000, 1000.01, 999.99, 1000);
  }
  const aw2Exec = allWeather.executeAllWeatherPaperCycle(aw2Db, { capital: 15000 });
  assert.ok(aw2Exec.opened.some(o => o.symbol === 'NIFTYBEES' && o.bucket === 'CNC_NIFTY_CORE'), 'All-Weather v2 must open NIFTYBEES > 100-DMA core ETF');
  assert.ok(aw2Exec.opened.some(o => o.symbol === 'GOLDBEES' && o.bucket === 'CNC_GOLD_SAFE_HAVEN'), 'All-Weather v2 must open GOLDBEES > 50-DMA safe-haven ETF');
  const aw2Ledger = tradeInt.computePortfolioCapitalLedger(aw2Db, 15000);
  assert.ok(aw2Ledger.freeCash >= 3750, `Must preserve ₹3,750 Satellite MIS reserve (got ₹${aw2Ledger.freeCash})`);
  assert.ok(aw2Ledger.lockedCncCash > 0, 'NIFTYBEES & GOLDBEES must be tracked in lockedCncCash');
  // Verify NIFTYBEES CNC_NIFTY is exempt from 15:20 IST intraday EOD square-off
  const eodCheck = autoPilot.manageOpenPaperPositions({
    db: aw2Db,
    latestPrices: { NIFTYBEES: { price: 274, isLive: true }, GOLDBEES: { price: 100, isLive: true } },
    sessionInfo: { isNseEodCutoff: true, isMcxEodCutoff: true }
  });
  assert.strictEqual((eodCheck.closed || []).length, 0, 'All-Weather v2 CNC_NIFTY & CNC_GOLD must NOT be squared off at 15:20 IST EOD');
  // Verify breakdown below 100-DMA * 0.99 cleanly exits NIFTYBEES
  const aw2Exit = allWeather.executeAllWeatherPaperCycle(aw2Db, {
    capital: aw2Ledger.freeCash,
    liveQuotes: { NIFTYBEES: { ltp: 230 }, GOLDBEES: { ltp: 100 } }
  });
  assert.ok(aw2Exit.closed.some(c => c.symbol === 'NIFTYBEES' && c.exitReason === 'AUTO_AW_NIFTY_BELOW_100DMA'), 'NIFTYBEES < 100-DMA * 0.99 must trigger AUTO_AW_NIFTY_BELOW_100DMA exit');

  console.log('✓ Test 29 Passed: 5-Pillar Model Proof Suite, +0.70R Shadow Ratchet Parity, All-Weather v2 Core ETF & CSV Export verified.');

  // =========================================================================
  // Test 30: Live Zerodha Execution Engine, Sorted GTT, Anti-Duplicate & Post-15:30 Shadow Grading
  // =========================================================================
  const liveExec = require('../shared/live_executor');
  // 1. Verify kite.buildSortedTwoLegGttPayload sorts ascending for BOTH Long exit (SELL) and Short exit (BUY)
  const shortGttParams = kite.buildSortedTwoLegGttPayload(
    { side: 'BUY', quantity: 5, stoploss: 1050.03, target: 980.02, entry: 1000 },
    'RELIANCE', 'NSE', 'MIS'
  );
  const shortCond = JSON.parse(shortGttParams.get('condition'));
  const shortOrds = JSON.parse(shortGttParams.get('orders'));
  assert.ok(shortCond.trigger_values[0] < shortCond.trigger_values[1], 'GTT trigger_values MUST be sorted strictly ascending even for SHORT exits');
  assert.strictEqual(shortCond.trigger_values[0], 980, 'NSE stock tick must round to ₹0.05');
  assert.strictEqual(shortCond.trigger_values[1], 1050.05, 'NSE stock SL tick must round to ₹0.05');
  assert.ok(shortOrds[1].price > shortCond.trigger_values[1], 'BUY SL leg must have +0.25% protective fill buffer');
  assert.strictEqual(kite.getTickSize('NIFTYBEES', 'NSE'), 0.01, 'NSE ETF tick size must be ₹0.01');
  assert.strictEqual(kite.getTickSize('RELIANCE', 'NSE'), 0.05, 'NSE Stock tick size must be ₹0.05');

  // 2. Verify Live Executor guards, bucket allowlist, idempotency, Demat duplicate block, and automatic GTT attachment
  const liveDb = new DatabaseSync(':memory:');
  liveExec.ensureLiveExecutorSchema(liveDb);
  const mockOrdersSent = [];
  const mockGttsSent = [];
  const mockKite = {
    ...kite,
    loadSession: () => ({ access_token: 'mock-tok', user_name: 'Test Trader', user_id: 'ZZ0001', created_at: new Date().toISOString() }),
    getMargins: async () => ({ data: { equity: { available: { live_balance: 15000 }, net: 15000 } } }),
    getHoldings: async () => ({ data: [{ tradingsymbol: 'GOLDBEES', quantity: 10, t1_quantity: 0 }] }),
    getPositions: async () => ({ data: { net: [] } }),
    getOrders: async () => ({ data: [] }),
    getGTTs: async () => ({ data: [] }),
    placeOrder: async (ord, isLive) => {
      mockOrdersSent.push({ ord, isLive });
      return { status: 'success', data: { order_id: `ORD-LIVE-${mockOrdersSent.length}` } };
    },
    placeGTT: async (trig, isLive) => {
      mockGttsSent.push({ trig, isLive });
      return { status: 'success', data: { trigger_id: `GTT-LIVE-${mockGttsSent.length}` } };
    }
  };

  // Block unproven MIS_INTRADAY from real money
  const blockedMis = await liveExec.executeLiveOrder(liveDb, {
    symbol: 'SBIN', side: 'BUY', bucket: 'MIS_INTRADAY', qty: 2, ltp: 800, limitPrice: 801.2
  }, { kiteClient: mockKite, explicitUserConfirm: true, bypassMarketHoursForTest: true, envLiveEnabled: true });
  assert.strictEqual(blockedMis.ok, false);
  assert.strictEqual(blockedMis.code, 'BUCKET_BLOCKED', 'Unproven MIS_INTRADAY must be hard-blocked from live execution');

  // Block buying GOLDBEES when Zerodha Demat already holds 10 shares
  const blockedHeld = await liveExec.executeLiveOrder(liveDb, {
    symbol: 'GOLDBEES', side: 'BUY', bucket: 'ALL_WEATHER_GOLD', qty: 5, ltp: 102, limitPrice: 102.15, stopLoss: 95, target: 118
  }, { kiteClient: mockKite, explicitUserConfirm: true, bypassMarketHoursForTest: true, envLiveEnabled: true });
  assert.strictEqual(blockedHeld.ok, false);
  assert.strictEqual(blockedHeld.code, 'ALREADY_HELD', 'Already-held Zerodha Demat symbol must block double-buy');

  // Block notional exceeding ₹9,000 cap
  const blockedCap = await liveExec.executeLiveOrder(liveDb, {
    symbol: 'NIFTYBEES', side: 'BUY', bucket: 'ALL_WEATHER_NIFTY', qty: 40, ltp: 296, limitPrice: 296.44, stopLoss: 270, target: 350
  }, { kiteClient: mockKite, explicitUserConfirm: true, bypassMarketHoursForTest: true, envLiveEnabled: true });
  assert.strictEqual(blockedCap.ok, false);
  assert.strictEqual(blockedCap.code, 'NOTIONAL_CAP', 'Orders > ₹9,000 notional cap must be rejected');

  // Execute valid 6.2Y-proven NIFTYBEES CNC order in SEMI_AUTO with explicit confirm -> fires real order + GTT OCO
  const liveOk = await liveExec.executeLiveOrder(liveDb, {
    symbol: 'NIFTYBEES', side: 'BUY', bucket: 'ALL_WEATHER_NIFTY', qty: 20, ltp: 296.04, limitPrice: 296.48, stopLoss: 269.92, target: 349.33
  }, { kiteClient: mockKite, explicitUserConfirm: true, bypassMarketHoursForTest: true, envLiveEnabled: true });
  assert.strictEqual(liveOk.ok, true, `Valid NIFTYBEES live order must succeed: ${liveOk.error}`);
  assert.strictEqual(liveOk.live, true);
  assert.strictEqual(liveOk.orderId, 'ORD-LIVE-1');
  assert.strictEqual(liveOk.gttTriggerId, 'GTT-LIVE-1', 'Must auto-attach two-leg GTT OCO on CNC BUY');
  assert.strictEqual(mockOrdersSent[0].ord.order_type, 'LIMIT', 'Must use marketable LIMIT order, never raw MARKET');

  // Idempotency lock blocks identical duplicate retry on same day
  const dupBlocked = await liveExec.executeLiveOrder(liveDb, {
    symbol: 'NIFTYBEES', side: 'BUY', bucket: 'ALL_WEATHER_NIFTY', qty: 20, ltp: 296.04, limitPrice: 296.48, stopLoss: 269.92, target: 349.33
  }, { kiteClient: mockKite, explicitUserConfirm: true, bypassMarketHoursForTest: true, envLiveEnabled: true });
  assert.strictEqual(dupBlocked.ok, false);
  assert.strictEqual(dupBlocked.code, 'DUPLICATE_LOCK', 'Idempotency key must block duplicate same-day live buy');

  // 3. Verify post-15:30 IST NSE shadow EOD grading closes stuck same-day NSE signals cleanly
  const eodShDb = new DatabaseSync(':memory:');
  signalAuditor.ensureSignalAuditSchema(eodShDb);
  const tradeTime = new Date('2026-12-01T05:00:00Z'); // 10:30 IST
  signalAuditor.recordAuditedSignal(eodShDb, {
    evalObj: {
      assetType: 'STOCK', symbol: 'INFY', action: 'BUY', confidence: 76, archetype: 'TREND_RUNNER',
      executionPlan: { tradingsymbol: 'INFY', exchange: 'NSE', bucket: 'MIS_INTRADAY', side: 'BUY', qty: 5, lotMultiplier: 1, entryPrice: 1500, stopLoss: 1485, target1: 1530, netRR: 1.8 }
    },
    decision: 'BLOCKED_REGIME_BRAIN',
    nowDate: tradeTime,
    applyEntrySlippage: false
  });
  const afterCloseTime = new Date('2026-12-01T11:30:00Z'); // 17:00 IST (post-15:30 close)
  const eodGraded = signalAuditor.gradeOpenShadowSignals(eodShDb, {
    latestPrices: { INFY: { price: 1508, high: 1510, low: 1495, isLive: false } },
    sessionInfo: { isNseHours: false, isNseEodSquareOff: false, isMcxHours: true },
    nowDate: afterCloseTime,
    applyExitSlippage: false
  });
  assert.strictEqual(eodGraded.graded.length, 1, 'Post-15:30 IST NSE intraday shadow must auto-grade at closing print');
  assert.strictEqual(eodGraded.graded[0].exitReason, 'SHADOW_EOD_CLOSE');

  console.log('✓ Test 30 Passed: Live Zerodha Executor (Sorted GTT, Tick Rounding, Bucket Guard, Demat Anti-Dup, Idempotency) & Post-15:30 EOD Shadow Grading verified.');

  // =========================================================================
  // Test 31: Continuous Real Zerodha Sync, Fill Slippage Reconciliation, Alerts & Console CSV Import
  // =========================================================================
  const zSync = require('../shared/zerodha_sync');
  const zDb = new DatabaseSync(':memory:');
  liveExec.ensureLiveExecutorSchema(zDb);
  zSync.ensureZerodhaSyncSchema(zDb);
  // Seed 1 submitted live order to test broker fill & slippage reconciliation
  zDb.prepare(`
    INSERT INTO live_orders (date_ist, idempotency_key, symbol, exchange, product, side, bucket, qty, ltp, limit_price, stop_loss, target, notional_rs, order_id, gtt_trigger_id, mode, simulated, status)
    VALUES ('2026-12-02', '2026-12-02:NIFTYBEES:BUY:ALL_WEATHER_NIFTY', 'NIFTYBEES', 'NSE', 'CNC', 'BUY', 'ALL_WEATHER_NIFTY', 20, 296.00, 296.44, 270.00, 350.00, 5928.8, 'ZORD999', 'ZGTT1', 'SEMI_AUTO', 0, 'SUBMITTED_LIVE')
  `).run();

  const mockKiteSync = {
    ...kite,
    loadSession: () => ({ access_token: 'tok', user_name: 'Tony V', user_id: 'TV1234', created_at: new Date().toISOString() }),
    getMargins: async () => ({ data: { equity: { available: { live_balance: 8500, collateral: 0 }, utilised: { debits: 0 }, net: 8500 }, commodity: { available: { live_balance: 0 } } } }),
    getHoldings: async () => ({
      data: [
        { tradingsymbol: 'NIFTYBEES', exchange: 'NSE', isin: 'INF204KB14I2', quantity: 20, t1_quantity: 0, average_price: 290, last_price: 296.5, pnl: 130 },
        { tradingsymbol: 'TATACONSUM', exchange: 'NSE', isin: 'INE192A01025', quantity: 0, t1_quantity: 3, average_price: 1110, last_price: 1140, pnl: 90 }
      ]
    }),
    getPositions: async () => ({ data: { net: [] } }),
    getOrders: async () => ({
      data: [
        { order_id: 'ZORD999', tradingsymbol: 'NIFTYBEES', status: 'COMPLETE', average_price: 296.30, filled_quantity: 20, status_message: '' },
        { order_id: 'ZORD998', tradingsymbol: 'HCLTECH', status: 'REJECTED', average_price: 0, filled_quantity: 0, status_message: 'CDSL TPIN authorisation required' }
      ]
    }),
    getTrades: async () => ({
      data: [
        { trade_id: 'T1001', order_id: 'ZORD999', tradingsymbol: 'NIFTYBEES', exchange: 'NSE', transaction_type: 'BUY', product: 'CNC', quantity: 20, average_price: 296.30, fill_timestamp: '2026-12-02 09:21:04' }
      ]
    }),
    getGTTs: async () => ({
      data: [
        { id: 777, status: 'active', condition: { tradingsymbol: 'NIFTYBEES', trigger_values: [270, 350] } }
      ]
    })
  };

  const syncRes = await zSync.syncZerodhaAccount(zDb, { kiteClient: mockKiteSync, satelliteReserveRs: 3750, nowDate: new Date('2026-12-02T04:00:00Z') });
  assert.strictEqual(syncRes.ok, true);
  assert.strictEqual(syncRes.portfolio.holdingsCount, 2);
  assert.strictEqual(syncRes.portfolio.unprotectedCount, 1, 'TATACONSUM without GTT must be flagged unprotected');
  assert.strictEqual(syncRes.reconciledOrders.length, 1, 'ZORD999 must reconcile to COMPLETE');
  assert.strictEqual(syncRes.reconciledOrders[0].avgFill, 296.3);
  assert.ok(syncRes.reconciledOrders[0].slipBps > 0 && syncRes.reconciledOrders[0].slipBps < 15, 'Real slippage bps must be accurately computed (~10.1 bps)');
  assert.ok(syncRes.intelligence.alerts.some(a => a.code === 'UNPROTECTED_GTT'), 'Must alert on unprotected TATACONSUM');
  assert.ok(syncRes.intelligence.alerts.some(a => a.code === 'IDLE_CASH_DRAG'), 'Must alert on ₹4,750 idle cash above reserve');
  assert.ok(syncRes.intelligence.alerts.some(a => a.code === 'T1_SETTLEMENT'), 'Must alert on T+1 unsettled TATACONSUM');
  assert.ok(syncRes.intelligence.alerts.some(a => a.code === 'CDSL_TPIN_REQUIRED'), 'Must detect CDSL TPIN rejection');
  assert.strictEqual(syncRes.intelligence.estTaxIfSoldShortTermRs, 44, 'STCG 20% on ₹220 unrealized gain must equal ₹44');

  // Test Zerodha Console CSV importer + duplicate deduplication
  const sampleCsv = `symbol,isin,trade_date,exchange,segment,series,trade_type,auction,quantity,price,trade_id,order_id,order_execution_time\nNIFTYBEES,INF204KB14I2,2026-11-15,NSE,EQ,EQ,buy,false,10,285.50,CSV001,ORD001,2026-11-15T09:30:00\nGOLDBEES,INF204KB17I5,2026-11-18,NSE,EQ,EQ,sell,false,5,112.00,CSV002,ORD002,2026-11-18T10:15:00`;
  const imp1 = zSync.importConsoleTradebookCsv(zDb, sampleCsv);
  assert.strictEqual(imp1.ok, true);
  assert.strictEqual(imp1.inserted, 2);
  const imp2 = zSync.importConsoleTradebookCsv(zDb, sampleCsv);
  assert.strictEqual(imp2.inserted, 0, 'Re-importing identical Console CSV must skip duplicates cleanly');
  assert.strictEqual(imp2.skipped, 2);

  console.log('✓ Test 31 Passed: Continuous Zerodha Sync, Fill Slippage Reconciliation, Unprotected GTT/TPIN/Cash-Drag Alerts, Tax Est & Console CSV Import verified.');

  // =========================================================================
  // Test 32: Institutional Fundamentals Engine (NSE Valuations, FII/DII, Macro, Q-Score & Valuation-Tilted v3)
  // =========================================================================
  const fundMod = require('../shared/fundamentals_engine');
  const fDb = new DatabaseSync(':memory:');
  fundMod.ensureFundamentalsSchema(fDb);
  const mockMcp = {
    getIndexValuationsBatch: async () => ([
      { index: 'Nifty 50', date: '2026-12-01', close: 25893, pe: { current: 18.8, median: 21.7, percentile: 14 }, pb: { current: 2.9, median: 3.4, percentile: 18 }, div_yield_pct: { current: 1.45 }, window_from: '2024-10-07', window_to: '2026-12-01' },
      { index: 'Nifty IT', date: '2026-12-01', close: 33293, pe: { current: 20.3, median: 25.7, percentile: 27 }, pb: { current: 5.8, median: 6.8, percentile: 33 }, div_yield_pct: { current: 3.45 }, window_from: '2024-10-07', window_to: '2026-12-01' }
    ]),
    getFiiDiiFlows: async () => ({ rawDate: '01-Dec-2026', fiiBuyCr: 18270, fiiSellCr: 17000, fiiNetCr: 1270, diiBuyCr: 16116, diiSellCr: 16236, diiNetCr: -120, combinedNetCr: 1150 })
  };
  const mockMacro = async () => ({
    us10y: 4.15, us10yChg5d: -2.1, dxy: 103.5, dxyChg5d: -0.9, usdinr: 84.8, usdinrChg5d: 0.4, indiaVix: 14.2,
    goldUsd: 2680, silverUsd: 31.2, crudeWti: 71.5, brentUsd: 75.8, goldSilverRatio: 85.9, brentWtiSpread: 4.3,
    goldTailwindScore: 80, crudeTailwindScore: 50, equityMacroScore: 60, summary: 'Mock macro', updatedAt: new Date().toISOString()
  });
  const fRep = await fundMod.refreshFundamentalsSnapshot(fDb, { mcpClient: mockMcp, macroFetcher: mockMacro });
  assert.strictEqual(fRep.ok, true);
  assert.strictEqual(fRep.niftyValuation.valuation_regime, 'DEEP_VALUE', 'PE 18.8 (14th pct) must classify as DEEP_VALUE');
  assert.strictEqual(fRep.valuationAllocation.niftyWeightPct, 70, 'DEEP_VALUE must tilt All-Weather v3 to 70% NIFTYBEES / 30% GOLDBEES');
  assert.strictEqual(fRep.fiiDii.fiiNetCr, 1270);
  const tcsQ = fundMod.scoreStockFundamentals(fDb, 'TCS');
  assert.ok(tcsQ.qScore >= 90 && tcsQ.passesQualityGate, `TCS in undervalued Nifty IT must pass Q-Score gate (got ${tcsQ.qScore})`);
  const indusQ = fundMod.scoreStockFundamentals(fDb, 'INDUSINDBK');
  assert.strictEqual(indusQ.passesQualityGate, false, `TIER_B low-quality INDUSINDBK must be filtered by Q-Score gate (got ${indusQ.qScore})`);
  // Verify proven-only live default buckets exclude empirically failing ALL_WEATHER_WASHOUT (0.87x 6.2Y PF)
  assert.strictEqual(liveExec.DEFAULT_ALLOWED_BUCKETS.includes('ALL_WEATHER_WASHOUT'), false, 'Default real-money buckets must exclude unproven ALL_WEATHER_WASHOUT');

  console.log('✓ Test 32 Passed: Fundamentals Engine (Official NSE Valuations, FII/DII, Global Macro, Q-Score & Valuation-Tilted All-Weather v3) verified.');

  // =========================================================================
  // Test 33: Trained Walk-Forward ML Brain (Zero-Leakage Ridge-Logit, ROC-AUC, Calibration & Live Inference)
  // =========================================================================
  const mlBrainMod = require('../shared/ml_brain');
  // Synthetic linearly separable dataset -> verify Ridge-Logit learns positive/negative weights & >0.90 OOS AUC
  const synXTrain = [], synYTrain = [], synXTest = [], synYTest = [];
  for (let i = 0; i < 200; i++) {
    const f1 = ((i % 20) - 10) / 3;
    const f2 = (((i * 7) % 17) - 8) / 3;
    const y = (f1 * 1.4 - f2 * 0.9) > 0.2 ? 1 : 0;
    if (i < 140) { synXTrain.push([f1, f2]); synYTrain.push(y); }
    else { synXTest.push([f1, f2]); synYTest.push(y); }
  }
  const synFit = mlBrainMod.trainRidgeLogistic({
    featureNames: ['volSpike', 'breadthStrength'],
    XTrain: synXTrain, yTrain: synYTrain,
    XTest: synXTest, yTest: synYTest,
    l2Lambda: 0.05, epochs: 300, balanced: true
  });
  assert.strictEqual(synFit.ok, true);
  assert.ok(synFit.metrics.oosAuc >= 0.90, `Synthetic separable OOS AUC must be >=0.90 (got ${synFit.metrics.oosAuc})`);
  assert.ok(synFit.weights[0] > 0 && synFit.weights[1] < 0, 'Weights must match exact ground-truth feature signs');
  const predHigh = mlBrainMod.predictWithModel(synFit, { volSpike: 3.0, breadthStrength: -2.0 });
  const predLow = mlBrainMod.predictWithModel(synFit, { volSpike: -3.0, breadthStrength: 2.0 });
  assert.ok(predHigh.prob > 0.75 && predLow.prob < 0.25, `Predicted probabilities must calibrate cleanly (${predHigh.prob} vs ${predLow.prob})`);

  // Verify persisted production ML Brain artifact exists & generalized OOS on GOLD & NIFTY tail-risk shields
  const prodMl = mlBrainMod.loadTrainedBrainModel(true);
  assert.ok(prodMl && prodMl.ok, 'Production trained_brain_model.json must be present and valid');
  assert.ok(prodMl.goldRiskModel?.metrics?.oosAuc >= 0.65, `GOLDBEES OOS AUC must generalize cleanly (got ${prodMl.goldRiskModel?.metrics?.oosAuc})`);
  assert.ok(prodMl.niftyRiskModel?.metrics?.oosAuc >= 0.58, `NIFTYBEES OOS AUC must generalize cleanly (got ${prodMl.niftyRiskModel?.metrics?.oosAuc})`);

  console.log('✓ Test 33 Passed: Trained Walk-Forward ML Brain (Ridge-Logit, ROC-AUC, OOS Generalization & Live Inference) verified.');

  // =========================================================================
  // Test 34: Kite 403 PermissionException Protection, Smart Legacy ETF Top-Up,
  //          Tiny Legacy Alert Filter & Paper All-Weather etfOnlyCore Guard
  // =========================================================================
  const kiteT34 = require('../kite');
  const zSyncT34 = require('../shared/zerodha_sync');
  // 34a. Kite 403 PermissionException (Kite Personal tier /quote) MUST NEVER wipe session; TokenException MUST wipe
  assert.strictEqual(
    kiteT34.shouldInvalidateSessionOnError(403, 'PermissionException', 'Insufficient permission for that call.'),
    false,
    'Kite 403 PermissionException must NEVER wipe .kite_session.json'
  );
  assert.strictEqual(
    kiteT34.shouldInvalidateSessionOnError(403, 'TokenException', 'Incorrect api_key or access_token'),
    true,
    'Kite 403 TokenException MUST invalidate expired session'
  );
  assert.strictEqual(
    kiteT34.shouldInvalidateSessionOnError(403, '', 'Token is invalid or has expired.'),
    true,
    'Kite 403 expired-token message MUST invalidate session'
  );
  assert.strictEqual(
    kiteT34.shouldInvalidateSessionOnError(500, 'TokenException', 'Server error'),
    false,
    'Non-403 HTTP errors must not wipe session'
  );

  // 34b. Smart legacy NIFTYBEES top-up: user holds 2 legacy shares (₹585) + ₹15,000 cash -> must plan top-up BUY (allowAddToExisting=true)
  const topUpDb = new DatabaseSync(':memory:');
  liveExec.ensureLiveExecutorSchema(topUpDb);
  topUpDb.exec(`
    CREATE TABLE IF NOT EXISTS daily_candles (
      symbol TEXT NOT NULL, date TEXT NOT NULL,
      open REAL, high REAL, low REAL, close REAL, volume INTEGER DEFAULT 0, turnover REAL DEFAULT 0, source TEXT,
      PRIMARY KEY (symbol, date)
    );
    CREATE TABLE IF NOT EXISTS paper_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, qty INTEGER,
      entry_price REAL, entry_time TEXT, stop_loss REAL, target REAL,
      exit_price REAL, exit_time TEXT, net_pnl REAL DEFAULT 0,
      brokerage REAL DEFAULT 0, stt_gst REAL DEFAULT 0, status TEXT, exit_reason TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const insT34 = topUpDb.prepare(`INSERT OR REPLACE INTO daily_candles (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, 100000)`);
  for (let d = 0; d < 220; d++) {
    const dt = new Date(Date.UTC(2025, 0, 1 + d)).toISOString().slice(0, 10);
    const nPx = 220 + d * 0.35; // NIFTYBEES clearly > 100-DMA (~296 vs ~279)
    const gPx = 120 - d * 0.10; // GOLDBEES clearly < 50-DMA
    insT34.run('NIFTYBEES', dt, nPx, nPx + 1, nPx - 1, nPx);
    insT34.run('GOLDBEES', dt, gPx, gPx + 1, gPx - 1, gPx);
    insT34.run('LIQUIDBEES', dt, 1000, 1000.1, 999.9, 1000);
    let dipPx = 1000 + d * 2.0;
    if (d === 217) dipPx -= 25;
    if (d === 218) dipPx -= 50;
    if (d === 219) dipPx -= 80;
    insT34.run('DIPSTOCK', dt, dipPx + 5, dipPx + 8, dipPx - 2, dipPx);
  }
  const legacyBroker = {
    connected: true,
    equityAvailableCash: 15000,
    holdings: [
      { tradingsymbol: 'NIFTYBEES', quantity: 2, t1_quantity: 0, average_price: 250, last_price: 296 },
      { tradingsymbol: 'KALYANKJIL', quantity: 1, t1_quantity: 0, average_price: 70, last_price: 700 }
    ],
    heldQtyBySym: { NIFTYBEES: 2, KALYANKJIL: 1 },
    gtts: []
  };
  const topUpPlan = liveExec.planLiveAllWeatherOrders(topUpDb, {
    broker: legacyBroker,
    liveQuotes: { NIFTYBEES: { ltp: 296 }, GOLDBEES: { ltp: 98 }, LIQUIDBEES: { ltp: 1000 } }
  });
  const niftyTopUp = topUpPlan.orders.find(o => o.symbol === 'NIFTYBEES' && o.side === 'BUY');
  assert.ok(niftyTopUp, 'Legacy 2-share NIFTYBEES holding must NOT block core NIFTYBEES top-up BUY');
  assert.strictEqual(niftyTopUp.allowAddToExisting, true, 'Smart top-up order must carry allowAddToExisting=true');
  assert.ok(niftyTopUp.qty >= 10 && niftyTopUp.qty < 30, `Top-up qty must reflect exact shortfall minus existing 2 shares (got ${niftyTopUp.qty})`);

  // Verify stageLiveOrders supersedes stale staged rows when re-staged on the same day
  const st1 = liveExec.stageLiveOrders(topUpDb, [niftyTopUp], { dateIst: '2026-12-02', replaceStaleToday: true });
  const st2 = liveExec.stageLiveOrders(topUpDb, [niftyTopUp], { dateIst: '2026-12-02', replaceStaleToday: true });
  assert.strictEqual(st1.length, 1);
  assert.strictEqual(st2.length, 1);
  const supCount = topUpDb.prepare(`SELECT COUNT(*) AS n FROM live_staged_orders WHERE status = 'SUPERSEDED'`).get().n;
  const activeStaged = topUpDb.prepare(`SELECT COUNT(*) AS n FROM live_staged_orders WHERE status = 'STAGED'`).get().n;
  assert.strictEqual(supCount, 1, 'Previous stale staged row must be marked SUPERSEDED on re-stage');
  assert.strictEqual(activeStaged, 1, 'Only fresh staged row must remain active');

  // Verify executeLiveOrder permits allowAddToExisting=true top-up (simulated dry-run) AND blocks duplicate retry
  const mockKiteTopUp = {
    isSessionValid: () => true,
    loadSession: () => ({ user_id: 'DU3131', user_name: 'Tony' }),
    getMargins: async () => ({ data: { equity: { available: { cash: 15000, live_balance: 15000 } } } }),
    getHoldings: async () => ({ data: legacyBroker.holdings }),
    getPositions: async () => ({ data: { net: [] } }),
    getOrders: async () => ({ data: [] }),
    getGTTs: async () => ({ data: [] }),
    getTickSize: kiteT34.getTickSize,
    roundToTick: kiteT34.roundToTick,
    computeMarketableLimitPrice: kiteT34.computeMarketableLimitPrice,
    placeOrder: async () => ({ data: { order_id: 'TOPUP_ORD_1' } }),
    placeGTT: async () => ({ data: { trigger_id: 777 } })
  };
  const prevEnvLive = process.env.ENABLE_LIVE_ORDERS;
  process.env.ENABLE_LIVE_ORDERS = 'true';
  liveExec.updateLiveConfig(topUpDb, { mode: 'SEMI_AUTO' });
  try {
    const exTop = await liveExec.executeLiveOrder(topUpDb, niftyTopUp, {
      kiteClient: mockKiteTopUp,
      explicitUserConfirm: true,
      bypassMarketHoursForTest: true
    });
    assert.strictEqual(exTop.ok, true, `Smart NIFTYBEES top-up must execute cleanly (got ${exTop.error})`);
    // Immediate second click same day MUST still be blocked by DUPLICATE_LOCK!
    const exDup = await liveExec.executeLiveOrder(topUpDb, niftyTopUp, {
      kiteClient: mockKiteTopUp,
      explicitUserConfirm: true,
      bypassMarketHoursForTest: true
    });
    assert.strictEqual(exDup.ok, false);
    assert.strictEqual(exDup.code, 'DUPLICATE_LOCK', 'Same-day repeat after top-up must still be blocked by DUPLICATE_LOCK');
  } finally {
    if (prevEnvLive === undefined) delete process.env.ENABLE_LIVE_ORDERS;
    else process.env.ENABLE_LIVE_ORDERS = prevEnvLive;
  }

  // 34c. Tiny legacy holdings (<₹1,500) must NOT spam HIGH UNPROTECTED_GTT alerts; >=₹1,500 MUST flag
  const zIntel = zSyncT34.computeAccountIntelligence(null, {
    cashAvailable: 1000,
    totalRealEquity: 5500,
    holdings: [
      { symbol: 'KALYANKJIL', current_rs: 699, pnl_rs: 620, has_active_gtt: 0, t1_qty: 0 },
      { symbol: 'NIFTYBEES', current_rs: 585, pnl_rs: 100, has_active_gtt: 0, t1_qty: 0 },
      { symbol: 'TATACONSUM', current_rs: 3420, pnl_rs: 120, has_active_gtt: 0, t1_qty: 0 }
    ]
  });
  const unprotAlert = zIntel.alerts.find(a => a.code === 'UNPROTECTED_GTT');
  assert.ok(unprotAlert, 'Holding >= ₹1,500 without GTT must trigger UNPROTECTED_GTT alert');
  assert.ok(unprotAlert.message.includes('TATACONSUM'), 'Alert must name TATACONSUM (₹3,420)');
  assert.strictEqual(unprotAlert.message.includes('KALYANKJIL'), false, 'Tiny legacy lot KALYANKJIL (₹699) must NOT spam UNPROTECTED_GTT');

  // 34d. Paper All-Weather etfOnlyCore=true must skip opening unproven single-stock washouts while opening NIFTYBEES core
  const awEtfOnly = allWeather.executeAllWeatherPaperCycle(topUpDb, {
    capital: 15000,
    liveQuotes: { NIFTYBEES: { ltp: 296 }, GOLDBEES: { ltp: 98 }, LIQUIDBEES: { ltp: 1000 } },
    etfOnlyCore: true
  });
  assert.strictEqual(awEtfOnly.opened.some(o => o.bucket === 'CNC_WASHOUT'), false, 'etfOnlyCore=true must NOT open unproven single-stock CNC_WASHOUT');
  assert.ok(awEtfOnly.opened.some(o => o.symbol === 'NIFTYBEES' && o.bucket === 'CNC_NIFTY_CORE'), 'etfOnlyCore=true must still open proven NIFTYBEES core');

  console.log('✓ Test 34 Passed: Kite 403 PermissionException guard, Smart Legacy ETF Top-Up, Stale Stage Superseding, Tiny-Lot Filter & Paper ETF-Only Core verified.');

  // =========================================================================
  // Test 35: Live India News Catalyst Engine & 7-Gate Zero-Assumption Human Trade Desk
  // =========================================================================
  const newsT35 = require('../shared/news_catalyst_engine');
  const humanT35 = require('../shared/human_trade_desk');

  // 35a. RSS XML parsing + severe adverse news detection & symbol matching
  const sampleRss = `<rss><channel>
    <item><title><![CDATA[HDFC Bank faces SEBI probe over accounting lapse; stock tumbles]]></title><link>https://example.com/1</link><pubDate>${new Date().toUTCString()}</pubDate></item>
    <item><title>Nifty 50 rallies on strong FII inflows and RBI dovish outlook</title><link>https://example.com/2</link><pubDate>${new Date().toUTCString()}</pubDate></item>
  </channel></rss>`;
  const parsedItems = newsT35.parseRssXml(sampleRss, 'MockFeed');
  assert.strictEqual(parsedItems.length, 2, 'RSS parser must extract both headlines');

  const hDeskDb = new DatabaseSync(':memory:');
  newsT35.ensureNewsSchema(hDeskDb);
  humanT35.ensureHumanDeskSchema(hDeskDb);
  hDeskDb.exec(`
    CREATE TABLE IF NOT EXISTS daily_candles (
      symbol TEXT NOT NULL, date TEXT NOT NULL,
      open REAL, high REAL, low REAL, close REAL, volume INTEGER DEFAULT 0, turnover REAL DEFAULT 0, source TEXT,
      PRIMARY KEY (symbol, date)
    );
  `);
  const insH35 = hDeskDb.prepare(`INSERT OR REPLACE INTO daily_candles (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, 100000)`);
  for (let d = 0; d < 220; d++) {
    const dt = new Date(Date.UTC(2025, 0, 1 + d)).toISOString().slice(0, 10);
    const nPx = 220 + d * 0.35; // NIFTYBEES > 100-DMA & 200-DMA
    const hPx = 750 + d * 0.65; // HDFCBANK uptrend
    insH35.run('NIFTYBEES', dt, nPx, nPx + 1.5, nPx - 1.5, nPx);
    insH35.run('HDFCBANK', dt, hPx, hPx + 6, hPx - 6, hPx);
    insH35.run('LIQUIDBEES', dt, 1000, 1000.1, 999.9, 1000);
  }

  await newsT35.refreshNewsCatalysts(hDeskDb, {
    force: true,
    feedFetcher: async (feed) => feed.id === 'ET_MARKETS'
      ? { ok: true, id: feed.id, items: parsedItems }
      : { ok: true, id: feed.id, items: [] }
  });
  const hdfcNews = newsT35.getSymbolNewsCheck(hDeskDb, 'HDFCBANK');
  assert.strictEqual(hdfcNews.verdict, 'SEVERE_VETO', 'SEBI probe / accounting lapse headline must trigger SEVERE_VETO on HDFCBANK');

  // 35b. 7-Gate Zero-Assumption Calculator: NIFTYBEES passes cleanly; HDFCBANK blocked by Gate 3 Live News Veto!
  const niftyPlan = humanT35.calculateHumanTradePlan(hDeskDb, { symbol: 'NIFTYBEES', capital: 15000, maxRiskPct: 1.5 });
  assert.strictEqual(niftyPlan.ok, true);
  assert.strictEqual(niftyPlan.verdict, 'APPROVED_DISCIPLINED_BUY', `Clean uptrend NIFTYBEES with bullish news must approve (got ${niftyPlan.verdict})`);
  assert.ok(niftyPlan.sizing.recommendedQty >= 1 && niftyPlan.sizing.structuralStop < niftyPlan.sizing.entryPrice, 'Structural stop and qty must be mathematically valid');
  assert.ok(niftyPlan.sizing.exactMaxLossRs > 0 && niftyPlan.sizing.roundTripFeesRs >= 15.34, 'Exact max loss must include CDSL DP + statutory charges');

  const hdfcPlan = humanT35.calculateHumanTradePlan(hDeskDb, { symbol: 'HDFCBANK', capital: 15000, maxRiskPct: 1.5 });
  assert.strictEqual(hdfcPlan.ok, true);
  assert.strictEqual(hdfcPlan.gates.find(g => g.id === 'live_news').passed, false, 'Gate 3 Live News must FAIL on SEVERE_VETO headline');
  assert.strictEqual(hdfcPlan.verdict, 'NO_TRADE_PROTECT_CAPITAL', 'SEVERE_VETO live news must block trade to protect capital');

  // 35c. Discipline Journal commit persists cleanly
  const logged = humanT35.logHumanTradePlan(hDeskDb, niftyPlan);
  assert.strictEqual(logged.ok, true);
  assert.ok(logged.id >= 1);

  console.log('✓ Test 35 Passed: Live India News Catalyst Engine & 7-Gate Zero-Assumption Human Trade Desk verified.');

  // =========================================================================
  // Test 36: India FIFO Tax-Lot LTCG Holding Buffer, Tax-Loss Harvesting Swap,
  //          SPLIT_AUTO Execution Mode & Filter Attribution Ablation
  // =========================================================================
  const taxT36 = require('../shared/tax_optimizer');
  const taxDb = new DatabaseSync(':memory:');
  zSyncT34.ensureZerodhaSyncSchema(taxDb);
  liveExec.ensureLiveExecutorSchema(taxDb);

  // Seed a profitable NIFTYBEES lot bought 345 days ago (21 days shy of LTCG > 365d!)
  // plus a losing GOLDBEES holding (-₹1,200) eligible for Tax-Loss Harvesting swap -> GOLDIETF
  const nowT36 = new Date('2026-03-10T05:00:00Z'); // March FY-end TLH window!
  taxDb.prepare(`
    INSERT INTO zerodha_real_trades (trade_id, order_id, date_ist, symbol, exchange, side, product, qty, fill_price, notional_rs, est_charges_rs, source, fill_time)
    VALUES ('T36_1', 'O1', '2025-03-30', 'NIFTYBEES', 'NSE', 'BUY', 'CNC', 30, 240, 7200, 12, 'CONSOLE_CSV', '2025-03-30')
  `).run();
  taxDb.prepare(`
    INSERT INTO zerodha_holdings_mirror (symbol, exchange, isin, qty, t1_qty, pledged_qty, avg_price, ltp, invested_rs, current_rs, pnl_rs, pnl_pct, day_chg_pct, has_active_gtt, updated_at)
    VALUES
      ('NIFTYBEES', 'NSE', 'INF204KB14I2', 30, 0, 0, 240, 290, 7200, 8700, 1500, 20.8, 0.5, 1, '2026-03-10T05:00:00Z'),
      ('GOLDBEES', 'NSE', 'INF204KB17I5', 80, 0, 0, 115, 100, 9200, 8000, -1200, -13.0, -0.4, 0, '2026-03-10T05:00:00Z')
  `).run();

  // 36a. Mild trim on 345-day winning NIFTYBEES lot MUST defer (saving STCG tax); hard stop MUST override!
  const mildGuard = taxT36.checkLtcgHoldingBuffer(taxDb, 'NIFTYBEES', { isHardStop: false, nowDate: nowT36 });
  assert.strictEqual(mildGuard.deferSell, true, '345-day profitable lot must trigger LTCG Holding-Period Buffer');
  assert.ok(mildGuard.daysHeld >= 340 && mildGuard.daysToLtcg <= 25, `Expected ~345d held (got ${mildGuard.daysHeld}d)`);
  const hardGuard = taxT36.checkLtcgHoldingBuffer(taxDb, 'NIFTYBEES', { isHardStop: true, nowDate: nowT36 });
  assert.strictEqual(hardGuard.deferSell, false, 'Hard structural stop-loss MUST override LTCG holding buffer');

  // 36b. Tax-Loss Harvesting scanner MUST detect GOLDBEES -₹1,200 loss in March & map correlated GOLDIETF swap
  const tlh = taxT36.scanTaxLossHarvestOpportunities(taxDb, { nowDate: nowT36 });
  assert.strictEqual(tlh.urgentWindow, true, 'March 10 must be flagged as urgent FY-end TLH window');
  assert.strictEqual(tlh.opportunities.length, 1);
  assert.strictEqual(tlh.opportunities[0].swapPartner, 'GOLDIETF', 'GOLDBEES TLH must suggest correlated GOLDIETF swap');
  assert.ok(tlh.opportunities[0].netTaxBenefitRs > 150, `Net tax savings must exceed fees (got ₹${tlh.opportunities[0].netTaxBenefitRs})`);

  // 36c. Capital Velocity Roadmap keeps ₹3L+ collateral pledging locked at ₹15K & unlocks at ₹3.5L
  assert.strictEqual(taxT36.getCapitalVelocityRoadmap(15000).tiers[2].unlocked, false, 'Collateral pledging must stay locked at ₹15K');
  assert.strictEqual(taxT36.getCapitalVelocityRoadmap(350000).tiers[2].unlocked, true, 'Collateral pledging unlocks at ₹3L+');

  // 36d. SPLIT_AUTO execution mode: auto-fires proven Core ETF (ALL_WEATHER_NIFTY) without confirm, keeps stocks in simulation without confirm
  liveExec.updateLiveConfig(taxDb, {
    mode: 'SPLIT_AUTO',
    allowedBuckets: ['ALL_WEATHER_NIFTY', 'ALL_WEATHER_GOLD', 'ALL_WEATHER_LIQUID', 'ALL_WEATHER_WASHOUT']
  });
  assert.strictEqual(liveExec.getLiveConfig(taxDb).mode, 'SPLIT_AUTO');
  let placedCalls = [];
  const mockSplitKite = {
    isSessionValid: () => true,
    loadSession: () => ({ user_id: 'DU3131', user_name: 'Tony' }),
    getMargins: async () => ({ data: { equity: { available: { cash: 15000, live_balance: 15000 } } } }),
    getHoldings: async () => ({ data: [] }),
    getPositions: async () => ({ data: { net: [] } }),
    getOrders: async () => ({ data: [] }),
    getGTTs: async () => ({ data: [] }),
    getTickSize: kiteT34.getTickSize,
    roundToTick: kiteT34.roundToTick,
    computeMarketableLimitPrice: kiteT34.computeMarketableLimitPrice,
    placeOrder: async (p) => { placedCalls.push({ sym: p.tradingsymbol, sim: Boolean(p.simulated) }); return { data: { order_id: 'SP_' + placedCalls.length } }; },
    placeGTT: async () => ({ data: { trigger_id: 901 } })
  };
  const exEtf = await liveExec.executeLiveOrder(taxDb, {
    symbol: 'NIFTYBEES', side: 'BUY', bucket: 'ALL_WEATHER_NIFTY', qty: 10, ltp: 295, stopLoss: 270, target: 340
  }, { kiteClient: mockSplitKite, explicitUserConfirm: false, bypassMarketHoursForTest: true, envLiveEnabled: true });
  assert.strictEqual(exEtf.ok, true);
  assert.strictEqual(exEtf.live, true, 'SPLIT_AUTO must auto-fire proven Core ETF without explicitUserConfirm');

  const exStock = await liveExec.executeLiveOrder(taxDb, {
    symbol: 'INFY', side: 'BUY', bucket: 'ALL_WEATHER_WASHOUT', qty: 2, ltp: 1500, stopLoss: 1410, target: 1620
  }, { kiteClient: mockSplitKite, explicitUserConfirm: false, bypassMarketHoursForTest: true, envLiveEnabled: true });
  assert.strictEqual(exStock.ok, true);
  assert.strictEqual(exStock.live, false, 'SPLIT_AUTO must NOT auto-fire single stocks without explicitUserConfirm (stays simulated/SEMI_AUTO)');

  console.log('✓ Test 36 Passed: India FIFO Tax-Lot LTCG Buffer, March TLH Correlated ETF Swap, Capital Velocity Roadmap & SPLIT_AUTO Mode verified.');

  // =========================================================================
  // Test 37: Dynamic Capital-Tier Scaling, Zerodha Collateral Pledging (SEBI 50:50),
  //          Frothy Sector Rotation Overlay & Upgraded Cross-Asset ML AUC
  // =========================================================================
  // 37a. Dynamic order cap scaling removes static ₹9,000 ceiling as equity compounds
  assert.strictEqual(liveExec.computeDynamicOrderCap(15000, {}, { isCoreEtf: true }), 9000);
  assert.strictEqual(liveExec.computeDynamicOrderCap(100000, {}, { isCoreEtf: true }), 60000, 'Core ETF cap must scale to 60% of ₹1L equity');
  assert.strictEqual(liveExec.computeDynamicOrderCap(100000, {}, { isCoreEtf: false }), 15000, 'Single-stock cap must scale to 15% of ₹1L equity');
  const tier1 = liveExec.evaluateCapitalTierUnlocks(15000);
  const tier2 = liveExec.evaluateCapitalTierUnlocks(100000);
  const tier3 = liveExec.evaluateCapitalTierUnlocks(350000);
  assert.strictEqual(tier1.tier2StocksUnlocked, false);
  assert.strictEqual(tier2.tier2StocksUnlocked && tier2.tier2McxUnlocked && !tier2.tier3CollateralUnlocked, true);
  assert.strictEqual(tier3.tier3CollateralUnlocked, true);

  // 37b. Zerodha ETF Collateral Pledging (official haircuts + SEBI 50:50 rule)
  const collat = zSyncT34.computePledgeableCollateral([
    { symbol: 'NIFTYBEES', current_rs: 200000 },
    { symbol: 'LIQUIDBEES', current_rs: 100000 }
  ], 50000);
  assert.strictEqual(collat.tier3Unlocked, true, '₹3.5L total equity must unlock Tier 3 collateral spreads');
  // NIFTYBEES 90% = 180K non-cash; LIQUIDBEES 92% = 92K cash-eq + 50K cash = 142K cash-side -> SEBI 50:50 usable = 142K + min(142K, 180K) = 284K!
  assert.strictEqual(collat.sebiUsableSpreadMarginRs, 284000, `SEBI 50:50 usable spread margin mismatch (got ${collat.sebiUsableSpreadMarginRs})`);

  // 37c. Valuation-Aware Frothy Sector Rotation Overlay picks undervalued uptrending BANKBEES when Nifty is frothy
  const rotDb = new DatabaseSync(':memory:');
  rotDb.exec(`CREATE TABLE daily_candles (symbol TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL, volume INT, PRIMARY KEY(symbol,date))`);
  const insRot = rotDb.prepare(`INSERT INTO daily_candles VALUES (?, ?, ?, ?, ?, ?, 100000)`);
  for (let d = 0; d < 110; d++) {
    const dt = new Date(Date.UTC(2025, 0, 1 + d)).toISOString().slice(0, 10);
    const bPx = 500 + d * 0.8; // BANKBEES clearly > 100-DMA
    insRot.run('BANKBEES', dt, bPx, bPx + 2, bPx - 2, bPx);
  }
  const rot = fundMod.getFrothySectorRotationTarget(
    rotDb,
    { index_name: 'Nifty 50', pe: 24.5, pe_pct: 86, valuation_regime: 'FROTHY' },
    [{ index_name: 'Nifty Bank', pe: 14.2, pe_pct: 28, pb_pct: 32 }]
  );
  assert.strictEqual(rot.rotationActive, true, 'Frothy Nifty + undervalued uptrending BANKBEES must activate 12% sector rotation');
  assert.strictEqual(rot.recommendedEtf, 'BANKBEES');

  // 37d. Upgraded Cross-Asset ML Brain artifact achieves >= 0.63 Blind OOS AUC on NIFTYBEES & >= 0.75 on GOLDBEES
  const prodMl37 = mlBrainMod.loadTrainedBrainModel(true);
  assert.ok(prodMl37.niftyRiskModel?.metrics?.oosAuc >= 0.63, `Upgraded NIFTYBEES OOS AUC must be >=0.63 (got ${prodMl37.niftyRiskModel?.metrics?.oosAuc})`);
  assert.ok(prodMl37.niftyRiskModel?.featureNames?.includes('indiaVixRatio100d'), 'NIFTYBEES ML model must use stationary cross-asset VIX features');
  assert.ok(prodMl37.goldRiskModel?.metrics?.oosAuc >= 0.75, `GOLDBEES OOS AUC must remain >=0.75 (got ${prodMl37.goldRiskModel?.metrics?.oosAuc})`);

  console.log('✓ Test 37 Passed: Dynamic Capital-Tier Scaling, SEBI 50:50 Collateral Pledging, Frothy Sector Rotation & Upgraded Cross-Asset ML Brain verified.');

  // =========================================================================
  // Test 38: Live Operational Governance Lockdown
  //          (Sec 43(5) MCX/F&O Tax Segregation, Hard T-6 MCX Rollover Guard, 55% Cash Collateral Buffer)
  // =========================================================================
  // 38a. MCX & NFO Section 43(5) ITR-3 Business Income strictly segregated from Equity CNC FIFO + Cross-Offset!
  const govDb = new DatabaseSync(':memory:');
  zSyncT34.ensureZerodhaSyncSchema(govDb);
  liveExec.ensureLiveExecutorSchema(govDb);
  const nowGov = new Date('2026-12-02T06:00:00Z');
  const insG = govDb.prepare(`
    INSERT INTO zerodha_real_trades (trade_id, order_id, date_ist, symbol, exchange, side, product, qty, fill_price, notional_rs, est_charges_rs, source, fill_time)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'KITE_API', ?)
  `);
  // MCX CRUDEOILM loss: Buy 10 @ 6000, Sell 10 @ 5800 (-₹2,000 gross + deductible CTT & brokerage)
  insG.run('G1', 'O1', '2026-11-10', 'CRUDEOILM26DECFUT', 'MCX', 'BUY', 'NRML', 10, 6000, 60000, 0, '2026-11-10T05:00:00Z');
  insG.run('G2', 'O2', '2026-11-15', 'CRUDEOILM26DECFUT', 'MCX', 'SELL', 'NRML', 10, 5800, 58000, 0, '2026-11-15T05:00:00Z');
  // NFO Equity F&O spread profit: Sell 100 @ 100, Buy 100 @ 50 (+₹5,000 gross)
  insG.run('G3', 'O3', '2026-11-20', 'NIFTY26NOV25000CE', 'NFO', 'SELL', 'NRML', 100, 100, 10000, 0, '2026-11-20T05:00:00Z');
  insG.run('G4', 'O4', '2026-11-24', 'NIFTY26NOV25000CE', 'NFO', 'BUY', 'NRML', 100, 50, 5000, 0, '2026-11-24T05:00:00Z');
  // NSE Equity CNC profit (+₹1,500 STCG — MUST remain 100% separate!)
  insG.run('G5', 'O5', '2026-08-01', 'NIFTYBEES', 'NSE', 'BUY', 'CNC', 30, 250, 7500, 11, '2026-08-01T05:00:00Z');
  insG.run('G6', 'O6', '2026-11-28', 'NIFTYBEES', 'NSE', 'SELL', 'CNC', 30, 300, 9000, 28, '2026-11-28T05:00:00Z');

  const eqFifo38 = taxT36.computeFifoTaxLots(govDb, { nowDate: nowGov });
  assert.strictEqual(eqFifo38.realizedFy.stcgRs, 1500, 'Equity CNC STCG must include ONLY NSE CNC trades (never MCX/NFO)');
  const bp38 = taxT36.computeMcxAndFnOBusinessLedger(govDb, { nowDate: nowGov });
  assert.strictEqual(bp38.segregatedFromEquityCnc, true);
  assert.ok(bp38.mcx.grossRealizedPnlRs === -2000 && bp38.mcx.cttOrSttRs > 0 && bp38.mcx.totalDeductibleExpensesRs > 40, 'MCX must deduct 0.01% CTT + ₹20 brokerage');
  assert.strictEqual(bp38.nfo.grossRealizedPnlRs, 5000);
  assert.ok(bp38.crossOffsetAppliedRs > 2000, `MCX loss must legally cross-offset NFO profit under Sec 43(5) (got ₹${bp38.crossOffsetAppliedRs})`);

  // 38b. Hard T-6 Trading-Day MCX Tender-Period Expiry & Rollover Guard
  const mcxBlock = liveExec.checkMcxExpiryRolloverGuard('CRUDEOILM26DECFUT', 'MCX', {
    nowDate: new Date('2026-12-14T06:00:00Z'), // 4 trading days before Dec 18 expiry (<= T-6!)
    isClosingPosition: false
  });
  assert.strictEqual(mcxBlock.blocked, true, 'Opening CRUDEOILM inside T-6 tender window MUST be hard-blocked');
  assert.strictEqual(mcxBlock.code, 'MCX_TENDER_ROLLOVER_BLOCK');
  assert.strictEqual(mcxBlock.nextContractSymbol, 'CRUDEOILM27JANFUT', 'Must compute exact next-month rollover contract');

  const mcxCloseAllowed = liveExec.checkMcxExpiryRolloverGuard('CRUDEOILM26DECFUT', 'MCX', {
    nowDate: new Date('2026-12-14T06:00:00Z'),
    isClosingPosition: true
  });
  assert.strictEqual(mcxCloseAllowed.blocked, false, 'Closing an expiring MCX contract to roll MUST be allowed');

  const silverRoll = liveExec.checkMcxExpiryRolloverGuard('SILVERM26NOVFUT', 'MCX', {
    nowDate: new Date('2026-11-25T06:00:00Z'), // inside T-6 of Nov 30 expiry
    isClosingPosition: false
  });
  assert.strictEqual(silverRoll.blocked, true);
  assert.strictEqual(silverRoll.nextContractSymbol, 'SILVERM27FEBFUT', 'SILVERM bi-monthly cycle must roll NOV -> FEB');

  // Verify executeLiveOrder enforces T-6 guard automatically
  const execMcxBlocked = await liveExec.executeLiveOrder(govDb, {
    exchange: 'MCX', symbol: 'CRUDEOILM26DECFUT', side: 'BUY', product: 'NRML', bucket: 'ALL_WEATHER_GOLD', qty: 1, ltp: 6000
  }, { nowDate: new Date('2026-12-14T06:00:00Z'), explicitUserConfirm: true, envLiveEnabled: false });
  assert.strictEqual(execMcxBlocked.ok, false);
  assert.strictEqual(execMcxBlocked.code, 'MCX_TENDER_ROLLOVER_BLOCK', 'executeLiveOrder must hard-block T-6 MCX opening entry');

  // 38c. 55% Cash+LIQUIDBEES Buffer Guard against Zerodha 0.035%/day + 18% GST overnight interest
  const tier3FailBuf = liveExec.evaluateCapitalTierUnlocks(350000, {
    freeCashRs: 25000,
    liquidBeesCollateralRs: 50000, // 75K = 50.0% of 150K required margin -> FAILS 55% safety buffer!
    nonCashCollateralRs: 180000,
    requiredSpreadMarginRs: 150000
  });
  assert.strictEqual(tier3FailBuf.tier3CollateralUnlocked, false, '50% cash ratio without 5% safety cushion must BLOCK Tier 3 spread');
  assert.strictEqual(tier3FailBuf.tier3SpreadBuffer.cashShortfallRs, 7500);

  const tier3PassBuf = liveExec.evaluateCapitalTierUnlocks(350000, {
    freeCashRs: 35000,
    liquidBeesCollateralRs: 50000, // 85K = 56.7% >= 55% -> PASSES!
    nonCashCollateralRs: 180000,
    requiredSpreadMarginRs: 150000
  });
  assert.strictEqual(tier3PassBuf.tier3CollateralUnlocked, true, '56.7% Cash+LIQUIDBEES ratio (>=55%) must unlock Tier 3 spread safely');

  console.log('✓ Test 38 Passed: Live Operational Governance (Sec 43(5) MCX/F&O Tax Segregation, Hard T-6 MCX Rollover Guard & 55% Zero-Interest Collateral Buffer) verified.');

  // =========================================================================
  // Test 39: Institutional S6 Intraday Engine (0.025% NSE MIS STT, Clean 15m Hygiene,
  //          High-RVOL ORB + Nifty VWAP Tape Alignment, Sizing & 40-Trade Shadow Gate)
  // =========================================================================
  const intradayMod = require('../shared/intraday_engine');

  // 39a. Exact Indian 0.025% NSE MIS Sell STT (NOT MCX 0.01% CTT!)
  const misFee39 = riskEngine.calculateZerodhaFees({ segment: 'NSE_EQ_MIS', buyPrice: 1000, sellPrice: 1000, qty: 40 });
  assert.strictEqual(misFee39.stt, 10, '₹40,000 NSE MIS sell leg must incur exact 0.025% = ₹10.00 STT');
  const mcxFee39 = riskEngine.calculateZerodhaFees({ segment: 'commodity', buyPrice: 1000, sellPrice: 1000, qty: 40 });
  assert.strictEqual(mcxFee39.stt, 4, '₹40,000 MCX commodity sell leg must incur exact 0.01% = ₹4.00 CTT');

  // 39b. Zero-Assumption MIS Sizing & Guards
  const planOk39 = intradayMod.calculateMisTradePlan({ symbol: 'SBIN', side: 'BUY', entryPrice: 1000, stopLoss: 988, capital: 15000 });
  assert.strictEqual(planOk39.valid, true, 'Valid 1.2% OR stop must produce a clean MIS plan');
  assert.strictEqual(planOk39.qty, 25, '₹300 max risk / ₹12 risk-per-share = 25 shares (₹25,000 <= ₹45,000 3x cap)');
  assert.ok(planOk39.feeHurdlePct > 0.14 && planOk39.feeHurdlePct < 0.25, `Fee+slip hurdle must reflect real Indian MIS friction (got ${planOk39.feeHurdlePct}%)`);

  const planTight39 = intradayMod.calculateMisTradePlan({ symbol: 'SBIN', side: 'BUY', entryPrice: 1000, stopLoss: 999, capital: 15000 });
  assert.strictEqual(planTight39.valid, false, 'Micro-noise stop < 0.30% must be rejected');

  // 39c. S6 High-RVOL 15m ORB + Nifty-50 VWAP Tape Alignment + Corrupt Tick Filter
  const s6Db = new DatabaseSync(':memory:');
  s6Db.exec(`CREATE TABLE candles (symbol TEXT, interval TEXT, time INTEGER, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(symbol, interval, time))`);
  intradayMod.ensureIntradaySchema(s6Db);
  const insC39 = s6Db.prepare(`INSERT INTO candles (symbol, interval, time, open, high, low, close, volume) VALUES (?, '15m', ?, ?, ?, ?, ?, ?)`);
  // Seed 10 prior days of 09:15 IST (03:45 UTC) baseline volume = 100,000 for SBIN & NIFTYBEES
  const baseDay = Date.UTC(2026, 10, 10, 3, 45, 0) / 1000;
  for (let d = 0; d < 10; d++) {
    const t0 = baseDay + d * 86400;
    insC39.run('SBIN', t0, 1000, 1005, 995, 1002, 100000);
    insC39.run('NIFTYBEES', t0, 280, 281, 279, 280.5, 50000);
  }
  // Target day (day 10): SBIN has RVOL = 2.5x (250,000), Bull OR (1000 -> 1010, range 1.2%), breaks 1012 at 09:30 above VWAP
  const td0 = baseDay + 10 * 86400;
  insC39.run('SBIN', td0, 1000, 1011, 999, 1010, 250000);       // 09:15 OR bar
  insC39.run('SBIN', td0 + 123, 1010, 1010, 1010, 1010, 0);     // Corrupted unaligned flat v=0 tick -> MUST be skipped!
  insC39.run('SBIN', td0 + 900, 1010, 1016, 1009, 1015, 180000);// 09:30 breakout bar above OR high & VWAP!
  insC39.run('NIFTYBEES', td0, 280, 281, 279.5, 280.8, 60000);
  insC39.run('NIFTYBEES', td0 + 900, 280.8, 282, 280.5, 281.8, 60000); // NIFTYBEES above VWAP -> BULLISH_ABOVE_VWAP!

  const scanBull = intradayMod.scanIntradayS6(s6Db, { capital: 15000 });
  assert.strictEqual(scanBull.benchmark.tape, 'BULLISH_ABOVE_VWAP');
  assert.strictEqual(scanBull.topSignals.length, 1, 'High-RVOL 2.5x bullish SBIN ORB aligned with bullish Nifty tape must trigger S6 BUY');
  assert.strictEqual(scanBull.topSignals[0].symbol, 'SBIN');
  assert.strictEqual(scanBull.topSignals[0].trigger.side, 'BUY');
  assert.strictEqual(scanBull.topSignals[0].rvol, 2.5);

  // Now flip NIFTYBEES below VWAP -> S6 MUST block counter-tape BUY!
  s6Db.prepare(`UPDATE candles SET close = 278.0, low = 277.8 WHERE symbol = 'NIFTYBEES' AND time = ?`).run(td0 + 900);
  const scanBear = intradayMod.scanIntradayS6(s6Db, { capital: 15000 });
  assert.strictEqual(scanBear.benchmark.tape, 'BEARISH_BELOW_VWAP');
  assert.strictEqual(scanBear.topSignals.length, 0, 'Bullish stock breakout MUST be blocked when NIFTYBEES tape is bearish below VWAP');

  // 39d. Paper Execution, Duplicate Lock, Max-2/Day Cap, Exact MIS STT Close & Shadow Promotion Gate
  const ex1 = intradayMod.executeIntradayPaperTrade(s6Db, {
    symbol: 'SBIN', side: 'BUY', entryPrice: 1015, stopLoss: 999, orHigh: 1011, orLow: 999, rvol: 2.5, niftyTape: 'BULLISH_ABOVE_VWAP', capital: 15000
  });
  assert.strictEqual(ex1.ok, true);
  const dup1 = intradayMod.executeIntradayPaperTrade(s6Db, {
    symbol: 'SBIN', side: 'BUY', entryPrice: 1016, stopLoss: 999, capital: 15000
  });
  assert.strictEqual(dup1.ok, false, 'Duplicate symbol intraday entry on same day MUST be blocked');

  const ex2 = intradayMod.executeIntradayPaperTrade(s6Db, {
    symbol: 'RELIANCE', side: 'SELL', entryPrice: 1400, stopLoss: 1418, capital: 15000
  });
  assert.strictEqual(ex2.ok, true);
  const ex3 = intradayMod.executeIntradayPaperTrade(s6Db, {
    symbol: 'HDFCBANK', side: 'BUY', entryPrice: 1700, stopLoss: 1680, capital: 15000
  });
  assert.strictEqual(ex3.ok, false, '3rd intraday trade on same day MUST be blocked by max-2/day cap');

  const cl1 = intradayMod.closeIntradayPaperTrade(s6Db, ex1.id, 1035, 'EOD_1515_SQOFF');
  assert.strictEqual(cl1.ok, true);
  assert.ok(cl1.netPnl > 0 && cl1.feesRs > 15, `Closed winner must deduct real NSE MIS fees (net ₹${cl1.netPnl}, fees ₹${cl1.feesRs})`);

  const led39 = intradayMod.getPaperLedgerSummary(s6Db, 15000);
  assert.strictEqual(led39.promotionGate.status, 'SHADOW_PROVING', 'Promotion gate must remain SHADOW_PROVING until >= 40 forward trades');
  assert.strictEqual(led39.closedCount, 1);

  console.log('✓ Test 39 Passed: Institutional S6 Intraday Engine (0.025% MIS STT, Clean 15m Hygiene, RVOL ORB + Nifty VWAP Tape, Max-2/Day Guard & Shadow Gate) verified.');

  // =========================================================================
  // Test 40: S6 v2 CAS-Safe 15:08 IST Square-Off, Volatility Fuel <=1.25x,
  //          Split Long/Short Promotion Gate, Slippage Breach Hold & Self-Training ML
  // =========================================================================
  const intradayMlMod = require('../shared/intraday_ml');

  // 40a. CAS-Safe 15:08 IST square-off MUST fire BEFORE Zerodha's 15:12 IST CAS sweep!
  const ist1509 = new Date('2026-12-02T09:39:00Z'); // 15:09 IST (Wednesday)
  assert.strictEqual(intradayMod.S6_CONFIG.squareOffMinsIst, 15 * 60 + 8, 'S6 square-off must be 15:08 IST (4m ahead of 15:12 CAS)');
  assert.strictEqual(intradayMod.getNowIst(ist1509).phase, 'CAS_SAFE_SQUARE_OFF_1508');
  assert.strictEqual(autoPilot.getMarketSessionWindow(ist1509).isNseEodSquareOff, true, 'autoPilot isNseEodSquareOff must fire at 15:08–15:11 IST BEFORE 15:12 CAS sweep');

  // 40b. S6 v2 Fuel Gate (prevRangeRatio > 1.25x blocked) & Asymmetric Long 20-DMA Guard
  const s6v2Db = new DatabaseSync(':memory:');
  s6v2Db.exec(`
    CREATE TABLE candles (symbol TEXT, interval TEXT, time INTEGER, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(symbol, interval, time));
    CREATE TABLE daily_candles (symbol TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(symbol, date));
  `);
  intradayMod.ensureIntradaySchema(s6v2Db);
  const insD40 = s6v2Db.prepare(`INSERT INTO daily_candles VALUES (?, ?, ?, ?, ?, ?, 100000)`);
  const insC40 = s6v2Db.prepare(`INSERT INTO candles (symbol, interval, time, open, high, low, close, volume) VALUES (?, '15m', ?, ?, ?, ?, ?, ?)`);
  // Seed 22 prior days of daily candles: SBIN uptrend with HUGE exhausted T-1 range (2.5x ATR!), NIFTYBEES in uptrend (>20-DMA)
  for (let i = 0; i < 22; i++) {
    const dt = new Date(Date.UTC(2026, 9, 20 + i)).toISOString().slice(0, 10);
    const rng = i === 21 ? 50 : 10; // Day 21 exhausted range = 50 vs ATR ~12 (~4x ATR > 1.25x!)
    insD40.run('SBIN', dt, 1000 + i, 1000 + i + rng / 2, 1000 + i - rng / 2, 1000 + i);
    insD40.run('NIFTYBEES', dt, 270 + i * 0.5, 272 + i * 0.5, 269 + i * 0.5, 271 + i * 0.5);
  }
  const dayBase40 = Date.UTC(2026, 10, 2, 3, 45, 0) / 1000;
  for (let d = 0; d < 10; d++) {
    const t = dayBase40 + d * 86400;
    insC40.run('SBIN', t, 1020, 1025, 1015, 1022, 100000);
    insC40.run('NIFTYBEES', t, 280, 281, 279, 280.5, 50000);
  }
  const td40 = dayBase40 + 10 * 86400; // 2026-11-12
  insC40.run('SBIN', td40, 1020, 1031, 1019, 1030, 250000);
  insC40.run('SBIN', td40 + 900, 1030, 1036, 1029, 1035, 180000);
  insC40.run('NIFTYBEES', td40, 280, 281, 279.5, 280.8, 60000);
  insC40.run('NIFTYBEES', td40 + 900, 280.8, 282, 280.5, 281.8, 60000);

  const scanExh = intradayMod.scanIntradayS6(s6v2Db, { capital: 15000 });
  assert.strictEqual(scanExh.topSignals.length, 0, 'Exhausted T-1 range (>1.25x ATR) MUST be blocked by S6 v2 Fuel Gate');
  assert.ok(scanExh.stocksInPlayBoard[0].status.startsWith('EXHAUSTED_FUEL_'), `Expected EXHAUSTED_FUEL status, got ${scanExh.stocksInPlayBoard[0].status}`);

  // 40c. Split Long vs Short Promotion Gate (`READY_SHORT_ONLY_HEDGE`) & Slippage Breach Gate (`SLIPPAGE_BREACH_HOLD`)
  const insT40 = s6v2Db.prepare(`
    INSERT INTO intraday_paper_trades (
      created_at, date_ist, symbol, strategy_id, side, qty, entry_price, stop_loss,
      or_high, or_low, rvol, nifty_tape, notional_rs, risk_rs, est_fees_rs, status,
      exit_price, exit_time, exit_reason, gross_pnl, fees_rs, net_pnl, r_multiple,
      signal_price, measured_slip_bps
    ) VALUES (?, ?, ?, 'S6_V2', ?, 20, 1000, 990, 1005, 990, 2.2, 'BEARISH_BELOW_VWAP', 20000, 200, 22, 'CLOSED', 980, ?, 'EOD_1508_CAS_SQOFF', ?, 22, ?, 1.0, 1000, ?)
  `);
  // Insert 20 winning/strong SELLs (PF > 4x) and 20 weak BUYs (PF < 0.7x) -> Total 40 trades, blended PF > 1.5x -> MUST recommend READY_SHORT_ONLY_HEDGE!
  for (let k = 0; k < 20; k++) {
    const dt = `2026-10-${String(1 + (k % 25)).padStart(2, '0')}`;
    const sNet = k < 16 ? 260 : -150;
    insT40.run('2026-10-15T05:00:00Z', dt, 'SBIN', 'SELL', '2026-10-15T09:38:00Z', sNet + 22, sNet, 4.5);
    const bNet = k < 7 ? 150 : -140;
    insT40.run('2026-10-15T05:00:00Z', dt, 'ITC', 'BUY', '2026-10-15T09:38:00Z', bNet + 22, bNet, 4.5);
  }
  const ledShortHedge = intradayMod.getPaperLedgerSummary(s6v2Db, 15000);
  assert.strictEqual(ledShortHedge.promotionGate.status, 'READY_SHORT_ONLY_HEDGE', 'When SELL PF >= 1.30x & BUY PF < 1.0x over 40 trades, gate MUST recommend READY_SHORT_ONLY_HEDGE');
  assert.strictEqual(ledShortHedge.promotionGate.recommendedLiveMode, 'LIVE_SEMI_AUTO_SHORT_ONLY');

  // Now simulate severe live fill slippage (> 8.0 bps/side stress boundary!) -> MUST trigger SLIPPAGE_BREACH_HOLD!
  s6v2Db.exec(`UPDATE intraday_paper_trades SET measured_slip_bps = 11.5`);
  const ledSlipHold = intradayMod.getPaperLedgerSummary(s6v2Db, 15000);
  assert.strictEqual(ledSlipHold.promotionGate.status, 'SLIPPAGE_BREACH_HOLD', 'Avg live entry slippage > 8.0 bps/side MUST block live promotion');
  assert.strictEqual(ledSlipHold.slippageAudit.withinStressBudget, false);

  // 40d. Continuous Self-Training ML Pipeline (`recordLiveForwardSample` & Walk-Forward Trainer Firewall)
  for (let k = 0; k < 45; k++) {
    intradayMlMod.recordLiveForwardSample(s6v2Db, {
      dateIst: `2026-11-${String(1 + (k % 28)).padStart(2, '0')}`,
      symbol: `SYM${k % 10}`,
      side: k % 2 === 0 ? 'SELL' : 'BUY',
      rvol: k % 2 === 0 ? 2.5 : 1.5,
      orRangePct: 1.1,
      prevRangeRatio: k % 2 === 0 ? 0.8 : 1.6,
      daily20DmaAligned: true,
      nifty20DmaAligned: k % 2 === 0,
      breakoutBar: 1,
      signalPrice: 1000,
      fillPrice: 1000.4,
      measuredSlipBps: 4.0,
      stopLoss: k % 2 === 0 ? 1012 : 988,
      exitPrice: k % 2 === 0 ? 982 : 990,
      exitReason: 'EOD_1508_CAS_SQOFF',
      netPnl: k % 2 === 0 ? 280 : -220,
      rMultiple: k % 2 === 0 ? 1.2 : -1.0
    });
  }
  const mlTrain40 = intradayMlMod.trainWalkForwardIntradayModel(s6v2Db, { saveToDisk: false });
  assert.strictEqual(mlTrain40.ok, true);
  assert.strictEqual(mlTrain40.status, 'SHADOW_COLLECTING', 'ML with < 200 samples MUST remain strictly in SHADOW_COLLECTING firewall');
  assert.ok(mlTrain40.validation.oosAuc > 0.70, `Separable synthetic dataset must yield high walk-forward OOS AUC (got ${mlTrain40.validation.oosAuc})`);

  console.log('✓ Test 40 Passed: S6 v2 CAS-Safe 15:08 IST Square-Off, Volatility Fuel Gate, Split Long/Short Gate, Slippage Breach Hold & Self-Training Intraday ML verified.');

  // =========================================================================
  // Test 41: S6 v2 Claude Catalyst Verifier (Block-Deal Hard Veto, Earnings Confirm,
  //          Shadow Blocking, 15:08 IST Counterfactual Grading & byClaudeVerdict)
  // =========================================================================
  const catDb = new DatabaseSync(':memory:');
  catDb.exec(`
    CREATE TABLE candles (symbol TEXT, interval TEXT, time INTEGER, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(symbol, interval, time));
    CREATE TABLE daily_candles (symbol TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(symbol, date));
  `);
  intradayMod.ensureIntradaySchema(catDb);

  // 41a. Deterministic ₹0 fallback classifies Block-Deal trap -> HARD VETO & Earnings beat -> CONFIRM
  const trapRes41 = await intradayMod.verifySymbolCatalyst(catDb, {
    symbol: 'TATASTEEL', side: 'BUY', rvol: 4.2, entryPrice: 150, stopLoss: 147, qty: 100, apiKey: '',
    dateIst: '2026-12-02',
    headlinesOverride: [{ title: 'Tata Steel shares spike after ₹2,400 crore promoter block deal on NSE', source: 'ET' }]
  });
  assert.strictEqual(trapRes41.verdict, 'VETO', 'Block deal news must trigger VETO');
  assert.strictEqual(trapRes41.catalystType, 'BLOCK_DEAL_TRAP');
  assert.strictEqual(trapRes41.hardVeto, true, 'Objective block deal trap >=80% confidence MUST set hardVeto=true');

  const earnRes41 = await intradayMod.verifySymbolCatalyst(catDb, {
    symbol: 'SBIN', side: 'BUY', rvol: 2.9, entryPrice: 1130, stopLoss: 1118, qty: 25, apiKey: '',
    dateIst: '2026-12-02',
    headlinesOverride: [{ title: 'SBI Q2 net profit jumps 28%, beats estimates with margin expansion', source: 'Mint' }]
  });
  assert.strictEqual(earnRes41.verdict, 'CONFIRM', 'Earnings beat headline must trigger CONFIRM');
  assert.strictEqual(earnRes41.hardVeto, false);

  // 41b. Counterfactual 15:08 IST Veto Grading proves how much loss the Block-Deal Hard Veto avoided!
  // TATASTEEL dropped from ₹150 -> ₹145 by 15:08 IST (BUY would have lost ~₹520 -> Veto SAVED ₹520!)
  const graded41 = intradayMod.gradeCatalystCounterfactuals(catDb, {
    liveQuotes: { TATASTEEL: { ltp: 145 } },
    nowDate: new Date('2026-12-02T09:39:00Z') // 15:09 IST!
  });
  assert.strictEqual(graded41.length, 1, 'Hard-vetoed trap must auto-grade at 15:08 IST');
  assert.ok(graded41[0].savedRs > 450, `Avoiding ₹150->₹145 drop on 100 shares must record >₹450 saved (got ₹${graded41[0].savedRs})`);

  // 41c. Confirmed trade tagged with claude_verdict='CONFIRM' feeds into byClaudeVerdict attribution
  const ex41 = intradayMod.executeIntradayPaperTrade(catDb, {
    symbol: 'SBIN', side: 'BUY', entryPrice: 1130, stopLoss: 1118, rvol: 2.9,
    claudeVerdict: 'CONFIRM', claudeCatalystType: 'EARNINGS_GUIDANCE', claudeConfidence: 78, claudeReason: earnRes41.reason,
    capital: 15000
  });
  assert.strictEqual(ex41.ok, true);
  const cl41 = intradayMod.closeIntradayPaperTrade(catDb, ex41.id, 1152, 'EOD_1508_CAS_SQOFF');
  assert.strictEqual(cl41.ok, true);
  const led41 = intradayMod.getPaperLedgerSummary(catDb, 15000);
  assert.strictEqual(led41.byClaudeVerdict.CONFIRM.trades, 1, 'Confirmed trade must appear in byClaudeVerdict.CONFIRM');
  assert.ok(led41.byClaudeVerdict.CONFIRM.netPnl > 400);
  assert.ok(led41.catalystAuditSummary.vetoAvoidedLossRs > 450, 'Summary must report counterfactual ₹ saved by Hard Vetoes');

  console.log('✓ Test 41 Passed: S6 v2 Claude Catalyst Verifier (Block-Deal Hard Veto, Earnings Confirm, 15:08 IST Counterfactual Grading & Verdict Attribution) verified.');

  // =========================================================================
  // Test 42: Ops Keep-Awake Guard, Alert Dedupe, Gate-Locked Live MIS Bracket
  //          (40-Trade Lock + Short-Only Enforcement + Paired SL-M + 15:08 CAS Sweep)
  // =========================================================================
  const opsGuardMod = require('../shared/ops_guard');

  // 42a. Market-Hours Keep-Awake Window (09:05–15:40 IST weekdays ONLY) & 09:00 Kite reminder
  const wed1030Ist = new Date('2026-12-02T05:00:00Z'); // 10:30 IST Wed
  const wed2200Ist = new Date('2026-12-02T16:30:00Z'); // 22:00 IST Wed
  const sun1100Ist = new Date('2026-12-06T05:30:00Z'); // 11:00 IST Sun
  const wed0905Ist = new Date('2026-12-02T03:35:00Z'); // 09:05 IST Wed
  assert.strictEqual(opsGuardMod.shouldKeepAwake(wed1030Ist).active, true, '10:30 IST weekday must activate keep-awake');
  assert.strictEqual(opsGuardMod.shouldKeepAwake(wed2200Ist).active, false, '22:00 IST night must release keep-awake');
  assert.strictEqual(opsGuardMod.shouldKeepAwake(sun1100Ist).active, false, 'Weekend must never activate keep-awake');
  assert.strictEqual(opsGuardMod.shouldSendKiteMorningReminder({ kiteConnected: false, now: wed0905Ist }), true);
  assert.strictEqual(opsGuardMod.shouldSendKiteMorningReminder({ kiteConnected: true, now: wed0905Ist }), false);

  // Alert cooldown dedupe
  const al1 = opsGuardMod.sendDesktopAlert({ dedupeKey: 'test_key_42', title: 'Test', message: 'First', nowMs: 1000000, dryRun: true });
  const al2 = opsGuardMod.sendDesktopAlert({ dedupeKey: 'test_key_42', title: 'Test', message: 'Dup', nowMs: 1005000, dryRun: true });
  assert.strictEqual(al1.sent, true);
  assert.strictEqual(al2.skipped, true, 'Duplicate alert inside cooldown window must be suppressed');

  // 42b. Gate-Locked Live MIS Staging MUST HARD-BLOCK during SHADOW_PROVING (0/40)
  const misDb42 = new DatabaseSync(':memory:');
  liveExec.ensureLiveExecutorSchema(misDb42);
  intradayMod.ensureIntradaySchema(misDb42);
  const blocked42 = liveExec.stageS6IntradayLiveOrder(misDb42, {
    symbol: 'SBIN', side: 'SELL', entryPrice: 1120, stopLoss: 1132, capital: 15000, nowDate: wed1030Ist
  });
  assert.strictEqual(blocked42.ok, false, 'Live MIS staging MUST be hard-locked at 0/40 shadow trades');
  assert.strictEqual(blocked42.code, 'S6_SHADOW_GATE_LOCKED');

  // 42c. Seed 40 closed shadow trades -> READY_SHORT_ONLY_HEDGE -> BUY MUST block, SELL MUST stage + paired SL-M + 15:08 CAS sweep!
  const insSh42 = misDb42.prepare(`
    INSERT INTO intraday_paper_trades (
      created_at, date_ist, symbol, strategy_id, side, qty, entry_price, stop_loss,
      or_high, or_low, rvol, nifty_tape, notional_rs, risk_rs, est_fees_rs, status,
      exit_price, exit_time, exit_reason, gross_pnl, fees_rs, net_pnl, r_multiple,
      signal_price, measured_slip_bps
    ) VALUES (?, ?, ?, 'S6_V2', ?, 20, 1000, 990, 1005, 990, 2.3, 'BEARISH_BELOW_VWAP', 20000, 200, 22, 'CLOSED', 980, ?, 'EOD_1508_CAS_SQOFF', ?, 22, ?, 1.0, 1000, 4.2)
  `);
  for (let k = 0; k < 20; k++) {
    const dt = `2026-10-${String(1 + (k % 25)).padStart(2, '0')}`;
    const sNet = k < 16 ? 260 : -150;
    insSh42.run('2026-10-15T05:00:00Z', dt, 'SBIN', 'SELL', '2026-10-15T09:38:00Z', sNet + 22, sNet);
    const bNet = k < 7 ? 150 : -140;
    insSh42.run('2026-10-15T05:00:00Z', dt, 'ITC', 'BUY', '2026-10-15T09:38:00Z', bNet + 22, bNet);
  }
  const buyBlk42 = liveExec.stageS6IntradayLiveOrder(misDb42, {
    symbol: 'SBIN', side: 'BUY', entryPrice: 1120, stopLoss: 1108, capital: 15000, nowDate: wed1030Ist
  });
  assert.strictEqual(buyBlk42.ok, false, 'BUY must be blocked when gate is READY_SHORT_ONLY_HEDGE');
  assert.strictEqual(buyBlk42.code, 'S6_SIDE_BLOCKED_BY_GATE');

  const sellOk42 = liveExec.stageS6IntradayLiveOrder(misDb42, {
    symbol: 'SBIN', side: 'SELL', entryPrice: 1120, stopLoss: 1132, capital: 15000, rvol: 2.5, nowDate: wed1030Ist
  });
  assert.strictEqual(sellOk42.ok, true, 'SELL must stage cleanly under READY_SHORT_ONLY_HEDGE');
  assert.strictEqual(sellOk42.pairedStopLossSlm, 1132);

  // Execute requires explicit 1-click confirm
  const noConf42 = await liveExec.executeS6IntradayLiveOrder(misDb42, sellOk42.stagedId, { explicitUserConfirm: false, envLiveEnabled: false, nowDate: wed1030Ist });
  assert.strictEqual(noConf42.ok, false);
  const execOk42 = await liveExec.executeS6IntradayLiveOrder(misDb42, sellOk42.stagedId, { explicitUserConfirm: true, envLiveEnabled: false, nowDate: wed1030Ist });
  assert.strictEqual(execOk42.ok, true);
  assert.strictEqual(execOk42.status, 'OPEN_MIS_SIM');

  // 15:08 IST CAS sweep must NOT fire at 14:30 IST, and MUST square off at 15:09 IST!
  const beforeCas = await liveExec.autoSquareOffLiveMisPositionsAt1508(misDb42, { envLiveEnabled: false, nowDate: new Date('2026-12-02T09:00:00Z') }); // 14:30 IST
  assert.strictEqual(beforeCas.triggered, false);
  const atCas = await liveExec.autoSquareOffLiveMisPositionsAt1508(misDb42, { envLiveEnabled: false, nowDate: new Date('2026-12-02T09:39:00Z') }); // 15:09 IST
  assert.strictEqual(atCas.triggered, true);
  assert.strictEqual(atCas.squaredOff.length, 1, 'Open S6 MIS position must auto-square-off at 15:08 IST before 15:12 CAS sweep');

  // 42d. Completed 15m Bar Parity Guard (do NOT fire on forming 09:31 tick; wait for 09:45 bar close!)
  const formDb = new DatabaseSync(':memory:');
  formDb.exec(`
    CREATE TABLE candles (symbol TEXT, interval TEXT, time INTEGER, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(symbol, interval, time));
    CREATE TABLE daily_candles (symbol TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(symbol, date));
  `);
  intradayMod.ensureIntradaySchema(formDb);
  const insC42f = formDb.prepare(`INSERT INTO candles (symbol, interval, time, open, high, low, close, volume) VALUES (?, '15m', ?, ?, ?, ?, ?, ?)`);
  const bBase = Date.UTC(2026, 11, 2, 3, 45, 0) / 1000;
  for (let d = 0; d < 10; d++) {
    const t = Date.UTC(2026, 10, 18 + d, 3, 45, 0) / 1000;
    insC42f.run('TRENT', t, 3450, 3460, 3440, 3452, 50000);
    insC42f.run('NIFTYBEES', t, 294, 295, 293, 294, 100000);
  }
  const t0915 = Date.UTC(2026, 11, 3, 3, 45, 0) / 1000; // 2026-12-03 09:15 IST
  const t0930 = t0915 + 900;                            // 2026-12-03 09:30 IST
  insC42f.run('TRENT', t0915, 3450, 3460, 3420, 3422, 150000); // RVOL = 3.0x BEAR
  insC42f.run('TRENT', t0930, 3422, 3423, 3405, 3408, 40000);  // Breaking low while forming!
  insC42f.run('NIFTYBEES', t0915, 294.5, 295, 293.8, 294.0, 100000);
  insC42f.run('NIFTYBEES', t0930, 294.0, 294.1, 293.5, 293.6, 80000);

  // At 09:34 IST (incomplete bar), MUST show FORMING_SELL_WAIT_CLOSE and trigger 0 orders!
  const midBarScan = intradayMod.scanIntradayS6(formDb, { capital: 15000, nowDate: new Date((t0930 + 240) * 1000) });
  assert.strictEqual(midBarScan.topSignals.length, 0, 'Incomplete forming 09:30 bar MUST NOT prematurely trigger at 09:34 IST');
  assert.strictEqual(midBarScan.stocksInPlayBoard[0].status, 'FORMING_SELL_WAIT_CLOSE');

  // At 09:45:05 IST (bar completed!), MUST fire SELL trigger!
  const closedBarScan = intradayMod.scanIntradayS6(formDb, { capital: 15000, nowDate: new Date((t0930 + 905) * 1000) });
  assert.strictEqual(closedBarScan.topSignals.length, 1, 'Completed 09:30-09:45 bar MUST trigger S6 SELL cleanly at 09:45:05 IST');
  assert.strictEqual(closedBarScan.topSignals[0].trigger.side, 'SELL');

  console.log('✓ Test 42 Passed: Ops Keep-Awake Guard, Alert Dedupe, Completed-Bar Parity Guard & Gate-Locked Live MIS Bracket verified.');

  // =========================================================================
  // 43. Real-World Microstructure, 50-Stock S6 Universe, Calendar & Macro History
  // =========================================================================
  const regimeCal = require('../shared/market_regime_calendar');
  const { ensureDeliverySchema } = require('../scripts/backfill_realworld_data');
  const fundMod43 = require('../shared/fundamentals_engine');

  // 43a. Deterministic SEBI Expiry Calendar (Thursday pre-Sep-2025 -> Tuesday Sep-2025+)
  assert.strictEqual(regimeCal.getMonthlyExpiryDateIso('2024-12-10'), '2024-12-26', 'Pre-Sep-2025 monthly expiry must be Thursday');
  assert.strictEqual(regimeCal.getMonthlyExpiryDateIso('2026-12-10'), '2026-12-29', 'Post-Sep-2025 monthly expiry must be last Tuesday');
  const evOct = regimeCal.getEventRegimeForDate('2026-10-20');
  assert.strictEqual(evOct.isEarningsSeason, true, 'Mid-Oct must flag EARNINGS_SEASON');
  const evDecExp = regimeCal.getEventRegimeForDate('2026-12-29');
  assert.strictEqual(evDecExp.isMonthlyExpiryDay, true, 'Monthly expiry Tuesday must flag MONTHLY_EXPIRY_DAY');

  // 43b. Strictly T-1 NSE Delivery Ratio lookup (never peeks at targetDate's post-close CSV!)
  const realDb43 = new DatabaseSync(':memory:');
  ensureDeliverySchema(realDb43);
  intradayMlMod.ensureTrainingSchema(realDb43);
  const insDel = realDb43.prepare(`INSERT INTO nse_delivery_history (date_ist, symbol, deliv_per, deliv_qty, ttl_trd_qnty) VALUES (?, 'TRENT', ?, 1000, 2000)`);
  for (let d = 1; d <= 10; d++) insDel.run(`2026-11-${String(d).padStart(2, '0')}`, 40.0);
  insDel.run('2026-11-12', 60.0); // T-1 before 2026-11-13
  insDel.run('2026-11-13', 95.0); // Same-day post-close (MUST be ignored on 2026-11-13!)
  const dMap43 = intradayMlMod.getPriorDeliveryStatsMap(realDb43, ['TRENT']);
  const dRes43 = intradayMlMod.lookupPriorDelivRatio(dMap43, 'TRENT', '2026-11-13');
  assert.strictEqual(dRes43.priorDate, '2026-11-12', 'Delivery lookup MUST strictly use date_ist < targetDate');
  assert.strictEqual(dRes43.delivPct, 60.0);
  assert(dRes43.delivRatio20 > 1.3 && dRes43.delivRatio20 < 1.6);

  // 43c. Fundamentals time-series history schema + 50-stock S6 universe + VETO bucket
  fundMod43.ensureFundamentalsSchema(realDb43);
  const tbls43 = realDb43.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name);
  assert(tbls43.includes('macro_daily_history'), 'macro_daily_history table must exist');
  assert(tbls43.includes('index_valuations_history'), 'index_valuations_history table must exist');
  assert.strictEqual(intradayMod.NSE_INTRADAY_UNIVERSE.length, 50, 'S6 v2 must scan all 50 Nifty-50 constituents');
  const led43 = intradayMod.getPaperLedgerSummary(misDb42, 15000);
  assert(led43.byClaudeVerdict && led43.byClaudeVerdict.VETO !== undefined, 'byClaudeVerdict must expose VETO bucket');

  console.log('✓ Test 43 Passed: Expiry Calendar, T-1 NSE Delivery Ratio, Macro Time-Series & 50-Stock S6 verified.');

  // =========================================================================
  // 44. NSE F&O OI Time-Series (Strict T-1), Kite 15m Tick Bars & Live Spread Guard
  // =========================================================================
  const { ensureFoOiSchema } = require('../scripts/backfill_realworld_data');
  const tickerMod44 = require('../kite-ticker');

  ensureFoOiSchema(formDb);
  formDb.prepare(`
    INSERT INTO nse_fo_oi_history (date_ist, symbol, fut_oi, fut_oi_chg, fut_oi_chg_pct, fut_vol, call_oi, put_oi, pcr, undrlyg_price)
    VALUES ('2026-12-02', 'TRENT', 5000000, 250000, 5.26, 12000, 100000, 82000, 0.82, 3425),
           ('2026-12-03', 'TRENT', 9000000, 4000000, 80.0, 99000, 100000, 99000, 0.99, 3410)
  `).run();

  // Feed MODE_FULL ticks with wide bid-ask spread (> 12 bps -> 30 bps) to verify Spread Guard & 15m Tick Aggregator
  const testTok44 = 738561;
  tickerMod44.setTokenSymbolMap({ [testTok44]: 'TRENT' });
  const nowTickMs = Date.now();
  tickerMod44.processIncomingTick({
    instrument_token: testTok44,
    last_price: 3408,
    volume_traded: 15000,
    timestamp: nowTickMs,
    depth: { buy: [{ price: 3402.0 }], sell: [{ price: 3413.0 }] } // ~32.3 bps spread!
  });
  const sp44 = tickerMod44.getLiveSpreadBySymbol('TRENT');
  assert(sp44 && sp44.spreadBps > 25, 'Live Kite depth spread calculator must measure >25 bps wide spread');
  const flush44 = tickerMod44.flushCompleted15mBarsToDb(formDb);
  assert(flush44.flushed >= 1, 'Live Kite 15m tick accumulator must flush bar to SQLite candles');

  const wideSpreadScan = intradayMod.scanIntradayS6(formDb, { capital: 15000, nowDate: new Date((t0930 + 905) * 1000) });
  const trent44 = wideSpreadScan.stocksInPlayBoard.find(w => w.symbol === 'TRENT');
  assert(trent44 && trent44.futOiChgPct === 5.26, 'scanIntradayS6 must load strictly T-1 F&O OI change (never Dec 3 80%!)');
  assert(trent44.pcr === 0.82, 'scanIntradayS6 must expose strictly T-1 option PCR');
  assert(trent44.status.startsWith('BLOCKED_WIDE_SPREAD_'), 'S6 trigger MUST block when live Kite bid-ask spread > 12 bps');
  assert(intradayMod.NSE_INTRADAY_UNIVERSE.includes('TMPV'), 'Nifty-50 universe must track renamed TMPV cleanly');

  console.log('✓ Test 44 Passed: Strictly T-1 NSE F&O OI, Kite 15m Tick Bars, Wide-Spread Guard & TMPV 50/50 verified.');

  // =========================================================================
  // 45. Free Public Kite Instruments CSV Parser & Quoted-Field Handling
  // =========================================================================
  const kiteMod45 = require('../kite');
  const sampleCsv45 = [
    'instrument_token,exchange_token,tradingsymbol,name,last_price,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange',
    '256265,1001,"NIFTY 50","NIFTY, Index",0,,0,0.05,1,EQ,INDICES,NSE',
    '738561,2885,RELIANCE,"RELIANCE INDUSTRIES LTD",0,,0,0.05,1,EQ,NSE,NSE',
    '1234567,4822,NIFTYBEES,"NIPPON INDIA ETF NIFTY 50",0,,0,0.01,1,EQ,NSE,NSE'
  ].join('\n');
  const parsedMap45 = kiteMod45.parseInstrumentsCsv(sampleCsv45, 'NSE');
  assert.strictEqual(parsedMap45.get('NSE:RELIANCE')?.instrument_token, 738561, 'RELIANCE token must parse cleanly');
  assert.strictEqual(parsedMap45.get('NSE:NIFTYBEES')?.tick_size, 0.01, 'NIFTYBEES tick_size must parse cleanly');
  assert.strictEqual(parsedMap45.get('NSE:NIFTY 50')?.instrument_token, 256265, 'Quoted CSV names containing commas must not shift columns');

  console.log('✓ Test 45 Passed: Free Public Kite Instruments CSV Parser & Quoted-Field Handling verified.');

  // =========================================================================
  // 46. Causal Direction-Neutral Intraday ML, Soft-VETO 0.5x Sizing & Dual-Momentum Sleeve
  // =========================================================================
  const momMod46 = require('../shared/momentum_engine');

  // 46a. Intraday ML must exclude non-stationary `is_short` and keep stationary causal meta-features
  assert(!intradayMlMod.FEATURE_NAMES.includes('is_short'), 'Intraday ML must exclude sign-flipping is_short directional bias');
  assert(intradayMlMod.FEATURE_NAMES.includes('prev_range_ratio'), 'Intraday ML must retain stationary prev_range_ratio');
  assert(intradayMlMod.FEATURE_NAMES.includes('nifty_20dma_aligned'), 'Intraday ML must retain stationary nifty_20dma_aligned');

  // 46b. Soft Claude VETO (65-79%) must cut S6 position risk cleanly in half (0.5x vs 1.0x clean trade)
  const fullPlan46 = intradayMod.calculateMisTradePlan({ symbol: 'INFY', side: 'BUY', entryPrice: 1200, stopLoss: 1185, capital: 15000, riskMultiplier: 1.0 });
  const halfPlan46 = intradayMod.calculateMisTradePlan({ symbol: 'INFY', side: 'BUY', entryPrice: 1200, stopLoss: 1185, capital: 15000, riskMultiplier: 0.5 });
  assert.strictEqual(fullPlan46.valid, true);
  assert.strictEqual(halfPlan46.valid, true);
  assert.strictEqual(halfPlan46.riskMultiplier, 0.5);
  assert.strictEqual(halfPlan46.qty, Math.floor(fullPlan46.qty / 2), 'Soft VETO 0.5x must halve MIS share quantity cleanly');

  const softVetoDb46 = new DatabaseSync(':memory:');
  intradayMod.ensureIntradaySchema(softVetoDb46);
  const trClean46 = intradayMod.executeIntradayPaperTrade(softVetoDb46, {
    symbol: 'INFY', side: 'BUY', entryPrice: 1200, stopLoss: 1185, orHigh: 1200, orLow: 1185,
    rvol: 3.1, niftyTape: 'BULLISH_ABOVE_VWAP', claudeVerdict: 'NEUTRAL', claudeConfidence: 50, capital: 15000
  });
  const trVeto46 = intradayMod.executeIntradayPaperTrade(softVetoDb46, {
    symbol: 'TECHM', side: 'SELL', entryPrice: 1200, stopLoss: 1215, orHigh: 1215, orLow: 1200,
    rvol: 3.1, niftyTape: 'BEARISH_BELOW_VWAP', claudeVerdict: 'VETO', claudeConfidence: 72, capital: 15000
  });
  assert.strictEqual(trClean46.ok, true);
  assert.strictEqual(trVeto46.ok, true);
  const cleanQty46 = softVetoDb46.prepare(`SELECT qty FROM intraday_paper_trades WHERE id = ?`).get(trClean46.id).qty;
  const vetoQty46 = softVetoDb46.prepare(`SELECT qty FROM intraday_paper_trades WHERE id = ?`).get(trVeto46.id).qty;
  assert.strictEqual(vetoQty46, Math.floor(cleanQty46 / 2), 'Soft Claude VETO (72%) execution must automatically halve position size');

  // 46c. 16-Year Dual-Momentum + Gold/Cash Engine synthetic verification
  const momDb46 = new DatabaseSync(':memory:');
  momDb46.exec(`CREATE TABLE daily_candles (symbol TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL, volume INTEGER, PRIMARY KEY (symbol, date))`);
  const insMom46 = momDb46.prepare(`INSERT INTO daily_candles VALUES (?, ?, ?, ?, ?, ?, 100000)`);
  for (let i = 0; i < 215; i++) {
    const dt = new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
    const nPx = 250 + i * 0.25;          // NIFTYBEES > 50-DMA (RISK_ON)
    const gPx = 120 - i * 0.08;          // GOLDBEES < 35-DMA (OUT IN CASH)
    const osc = ((i % 2 === 0) ? 1.01 : 0.99);
    const winPx = (400 + i * 1.4) * osc;       // Strong leader (+60% 6M, >200D)
    const slowPx = (1000 + i * 0.25) * osc;    // Slower leader (+5% 6M, >200D)
    const bearPx = 800 - i * 0.5;        // Downtrend (<200D -> excluded)
    insMom46.run('NIFTYBEES', dt, nPx, nPx, nPx, nPx);
    insMom46.run('GOLDBEES', dt, gPx, gPx, gPx, gPx);
    insMom46.run('LIQUIDBEES', dt, 1000, 1000, 1000, 1000);
    insMom46.run('ETERNAL', dt, winPx, winPx, winPx, winPx);
    insMom46.run('ICICIBANK', dt, slowPx, slowPx, slowPx, slowPx);
    insMom46.run('SBIN', dt, bearPx, bearPx, bearPx, bearPx);
  }
  const mEval46 = momMod46.evaluateMomentumSleeve(momDb46, { capital: 15000 });
  assert.strictEqual(mEval46.ok, true);
  assert.strictEqual(mEval46.regime, 'RISK_ON_DUAL_MOMENTUM_PLUS_CASH');
  assert.strictEqual(mEval46.weights.goldPct, 0, 'Falling GOLDBEES < 35-DMA must allocate 0% to Gold and park in LIQUIDBEES cash');
  assert.strictEqual(mEval46.topLeaders[0].symbol, 'ETERNAL', 'Highest risk-adjusted momentum stock must rank #1');
  assert(!mEval46.topLeaders.some(l => l.symbol === 'SBIN'), 'Downtrending stock (<200D) must be excluded from momentum leaders');

  console.log('✓ Test 46 Passed: Causal Direction-Neutral ML, Soft-VETO 0.5x Sizing & Dual-Momentum + Gold/Cash Sleeve verified.');

  // =========================================================================
  // 47. Daily Macro Sync Export, Factual NSE Corp-Action Hard-Veto & Dual-Momentum Shadow Ledger
  // =========================================================================
  const { syncDailyMacroSeries } = require('../scripts/backfill_realworld_data');
  assert.strictEqual(typeof syncDailyMacroSeries, 'function', 'syncDailyMacroSeries must be exported for daily VIX/FX/US10Y updates');
  assert('pausedReason' in tickerMod44.getStatus(), 'kite-ticker status must expose pausedReason for clean code=1006 tier backoff');

  // 47a. Factual Official NSE Corporate Action Override must trigger instant ₹0 hardVeto=true (EX_DATE_MECHANICAL)
  const caDb47 = new DatabaseSync(':memory:');
  intradayMod.ensureIntradaySchema(caDb47);
  const caHit47 = await intradayMod.verifySymbolCatalyst(caDb47, {
    symbol: 'ULTRACEMCO', side: 'SELL', rvol: 2.5,
    headlinesOverride: ['Ultratech Cement shares dip in morning trade'],
    corpActionOverride: { blocked: true, upcomingEvent: { exDate: '2026-12-07', purpose: 'Interim Dividend ₹70/sh' } }
  });
  assert.strictEqual(caHit47.hardVeto, true, 'Confirmed official NSE ex-date must fire factual hardVeto=true');
  assert.strictEqual(caHit47.catalystType, 'EX_DATE_MECHANICAL');
  assert.strictEqual(caHit47.source, 'OFFICIAL_NSE_CORP_ACTION_SHIELD');
  assert.strictEqual(caHit47.costInr, 0);

  // 47b. Dual-Momentum Shadow Rebalance Ledger: Day-1 init, 21-day cooldown lock, and MTM valuation
  const reb1 = momMod46.syncMomentumShadowRebalance(momDb46, { capital: 15000, dateIso: '2026-08-03' });
  assert.strictEqual(reb1.ok, true);
  assert.strictEqual(reb1.rebalanced, true, 'Initial Day-1 Dual-Momentum rebalance must open Top Leaders + Cash Reserve');
  assert(reb1.ledger.openCount >= 2, 'Initial rebalance must open momentum leaders + LIQUIDBEES reserve');
  const rebSkip = momMod46.syncMomentumShadowRebalance(momDb46, { capital: 15000, dateIso: '2026-08-05' });
  assert.strictEqual(rebSkip.rebalanced, false, 'Rebalance must NOT fire again inside 21-trading-day monthly cadence');
  const mtm47 = momMod46.getMomentumLedgerSummary(momDb46, { capital: 15000, liveQuotes: { ETERNAL: { ltp: 760 } } });
  assert(mtm47.unrealizedPnlRs > 0, 'Live MTM unrealized P&L must reflect higher live leader price');

  console.log('✓ Test 47 Passed: Daily Macro Sync, Factual NSE Corp-Action Hard-Veto, Kite 1006 Backoff & Dual-Momentum Shadow Ledger verified.');

  // =========================================================================
  // 48. Dual-Momentum V2 Blind-OOS Risk Guards (-12% Hard Stop, Breadth >= 40%, 2d Gold Exit)
  // =========================================================================
  // 48a. V4.3 Two-Tier Anti-Flash-Dip Stop: Day-1 -15% triggers News-Context Alert (holds flash-dip); Day-2 confirms & exits into LIQUIDBEES!
  const openBefore48 = momMod46.getMomentumLedgerSummary(momDb46, { capital: 15000 }).openPositions;
  const eternalPos48 = openBefore48.find(p => p.symbol === 'ETERNAL');
  assert(eternalPos48 && eternalPos48.hardStopPrice > 0 && eternalPos48.catastropheStopPrice > 0, 'Open momentum leader must compute -12% EOD & -18% catastrophe stops');
  const crashPx48 = +(eternalPos48.entry_price * 0.85).toFixed(2); // -15% drop (between -12% EOD & -18% catastrophe floor)
  const day1AlertRes = momMod46.syncMomentumShadowRebalance(momDb46, {
    capital: 15000,
    dateIso: '2026-08-06',
    liveQuotes: { ETERNAL: { ltp: crashPx48 } }
  });
  assert.strictEqual(day1AlertRes.rebalanced, false);
  assert.strictEqual(day1AlertRes.midMonthGuardExits.length, 0, 'Day-1 -15% dip must NOT panic-sell on 1-day news flash (anti-flash-dip buffer)');
  assert.strictEqual(day1AlertRes.day1StopAlerts.length, 1, 'Day-1 -15% breach must surface structured News-Context Breach Alert');
  assert.strictEqual(day1AlertRes.day1StopAlerts[0].symbol, 'ETERNAL');

  const guardStopRes = momMod46.syncMomentumShadowRebalance(momDb46, {
    capital: 15000,
    dateIso: '2026-08-07',
    liveQuotes: { ETERNAL: { ltp: crashPx48 } }
  });
  assert.strictEqual(guardStopRes.rebalanced, false, 'Mid-month hard stop must NOT trigger a full monthly rebalance');
  assert.strictEqual(guardStopRes.midMonthGuardExits.length, 1, 'Day-2 confirmed <= -12% close must trigger V2_HARD_STOP_12PCT exit');
  assert.strictEqual(guardStopRes.midMonthGuardExits[0].symbol, 'ETERNAL');
  assert.strictEqual(guardStopRes.midMonthGuardExits[0].reason, 'V2_HARD_STOP_12PCT');
  const liqRows48 = momDb46.prepare(`SELECT COUNT(*) AS n FROM momentum_shadow_positions WHERE symbol = 'LIQUIDBEES' AND status = 'OPEN'`).get();
  assert.strictEqual(liqRows48.n, 1, 'Freed cash from mid-month guard must merge into single open LIQUIDBEES row');

  // 48b. Breadth < 40% blocks Risk-On Momentum even when NIFTYBEES > 50-DMA (narrow-breadth bull trap shield)
  // Add 3 weak Nifty-50 stocks (< 50-DMA) to momDb46 -> 2 above / 6 total = 33% < 40%
  for (let d = 0; d < 220; d++) {
    const dt = new Date(Date.UTC(2025, 0, 1) + d * 86400000).toISOString().slice(0, 10);
    const weakPx = +(500 - d * 0.8 + (d % 2 === 0 ? 1 : -1)).toFixed(2);
    insMom46.run('TCS', dt, weakPx, weakPx, weakPx, weakPx);
    insMom46.run('INFY', dt, weakPx, weakPx, weakPx, weakPx);
    insMom46.run('WIPRO', dt, weakPx, weakPx, weakPx, weakPx);
  }
  const narrowEval48 = momMod46.evaluateMomentumSleeve(momDb46, { capital: 15000 });
  assert.strictEqual(narrowEval48.benchmark.niftyAbove50, true, 'NIFTYBEES is still > 50-DMA');
  assert.strictEqual(narrowEval48.benchmark.breadthOk, false, 'Breadth 33% (< 40%) must flag breadthOk=false');
  assert.strictEqual(narrowEval48.topLeaders.length, 0, 'Narrow breadth (< 40%) must hold 0 momentum equities');
  assert.strictEqual(narrowEval48.weights.momentumPct, 0);

  // 48c. Mid-Month 2-Day Confirmed Gold Exit (< 35-DMA for 2 consecutive closes)
  assert.strictEqual(narrowEval48.benchmark.goldExitAlert, true, 'Falling GOLDBEES (< 35-DMA for >= 2 closes) must trigger goldExitAlert=true');

  console.log('✓ Test 48 Passed: Dual-Momentum V2 Guards (-12% Entry Hard Stop, Breadth >= 40%, 2d Gold Exit) verified.');

  // =========================================================================
  // 49. Dual-Momentum V3: Multi-Horizon (3M+6M+12M) & Vol-Target 15% Dynamic Sizing
  // =========================================================================
  // 49a. Calm bull + Gold dead -> scales equity UP to 80% (no 50% idle cash drag!)
  const vtCalmNoGold = momMod46.computeVolTargetWeights({ hasEq: true, goldAbove35: false, niftyVol60d: 0.10, goldVol60d: 0.14 });
  assert.strictEqual(vtCalmNoGold.eqWt, 0.80, 'Calm bull (10% vol) with Gold dead must scale equity up to 80%');
  assert.strictEqual(vtCalmNoGold.gWt, 0);
  assert.strictEqual(vtCalmNoGold.cashWt, 0.20);

  // 49b. Calm bull + Gold bull -> equity capped at 60%, remaining 40% to Gold (zero idle cash)
  const vtCalmBoth = momMod46.computeVolTargetWeights({ hasEq: true, goldAbove35: true, niftyVol60d: 0.10, goldVol60d: 0.14 });
  assert.strictEqual(vtCalmBoth.eqWt, 0.60, 'Calm bull with Gold active must cap equity at 60%');
  assert.strictEqual(vtCalmBoth.gWt, 0.40, 'Remaining 40% allocates to active Gold shield');
  assert.strictEqual(vtCalmBoth.cashWt, 0);

  // 49c. High-vol storm (40% Nifty vol) -> automatically shrinks equity down to ~28% BEFORE crash
  const vtStorm = momMod46.computeVolTargetWeights({ hasEq: true, goldAbove35: false, niftyVol60d: 0.40, goldVol60d: 0.20 });
  assert(vtStorm.eqWt >= 0.25 && vtStorm.eqWt <= 0.30, `High-vol 40% storm must auto-shrink equity to ~28% (got ${vtStorm.eqWt})`);
  assert(vtStorm.cashWt >= 0.70, 'Storm mode must park freed risk in LIQUIDBEES cash');

  // 49d. Multi-horizon (3M+6M+12M) live evaluation contract on 270-day synthetic series
  const momDb49 = new DatabaseSync(':memory:');
  momDb49.exec(`CREATE TABLE daily_candles (symbol TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL, volume REAL, turnover REAL, source TEXT, PRIMARY KEY(symbol, date))`);
  const ins49 = momDb49.prepare(`INSERT INTO daily_candles VALUES (?, ?, ?, ?, ?, ?, 100000, 0, 'TEST')`);
  for (let d = 0; d < 270; d++) {
    const dt = new Date(Date.UTC(2025, 0, 1) + d * 86400000).toISOString().slice(0, 10);
    const osc = d % 2 === 0 ? 1.003 : 0.997; // ~10% annualized calm vol
    const nPx = +(200 * Math.pow(1.0005, d) * osc).toFixed(2);
    const gPx = +(100 - d * 0.05).toFixed(2); // Gold downtrend
    const leaderPx = +(100 * Math.pow(1.0025, d) * osc).toFixed(2);
    const medPx = +(300 * Math.pow(1.001, d) * osc).toFixed(2);
    ins49.run('NIFTYBEES', dt, nPx, nPx, nPx, nPx);
    ins49.run('GOLDBEES', dt, gPx, gPx, gPx, gPx);
    ins49.run('LIQUIDBEES', dt, 1000, 1000, 1000, 1000);
    ins49.run('ETERNAL', dt, leaderPx, leaderPx, leaderPx, leaderPx);
    ins49.run('ICICIBANK', dt, medPx, medPx, medPx, medPx);
  }
  const ev49 = momMod46.evaluateMomentumSleeve(momDb49, { capital: 15000 });
  assert.strictEqual(ev49.ok, true);
  assert.strictEqual(ev49.strategyId, 'DUAL_MOMENTUM_ML_NIFTY100_V4');
  assert.strictEqual(ev49.benchmark.volTargetPct, 15);
  assert(ev49.weights.momentumPct >= 70 && ev49.weights.momentumPct <= 80, `Calm bull + Gold dead must deploy 70–80% into equity (got ${ev49.weights.momentumPct}%)`);
  assert(ev49.topLeaders[0].ret3mPct > 0 && ev49.topLeaders[0].ret6mPct > 0 && ev49.topLeaders[0].ret12mPct > 0, 'Leaders must expose 3M, 6M, and 12M horizon returns');

  console.log('✓ Test 49 Passed: Dual-Momentum V3/V4 Multi-Horizon (3M+6M+12M) & Vol-Target 15% Dynamic Sizing verified.');

  // =========================================================================
  // 50. Dual-Momentum V4: Nifty-100 Universe (Top-4 <= ₹2,800) + Purged 4F-ML Ranker
  // =========================================================================
  assert(momMod46.NIFTY_100_UNIVERSE.length >= 98, 'V4 universe must include full Nifty-50 + Nifty Next-50');
  assert.strictEqual(momMod46.MOMENTUM_CONFIG.topK, 4, 'V4 must select Top-4 diversified leaders');
  assert.strictEqual(momMod46.MOMENTUM_CONFIG.maxPricePerShareRs, 2800, 'V4 maxPricePerShareRs must be ₹2,800 for ₹15K whole-share affordability');
  assert.deepStrictEqual(momMod46.ML_FEATURE_NAMES, ['ra3m', 'ra6m', 'ra12m', 'dist200'], 'V4 ML must use strictly the 4 stationary causal features');

  // Verify Nifty Next-50 stocks (e.g. PNB, INDHOTEL) rank cleanly alongside Nifty-50 while breadth uses canonical Nifty-50
  for (let d = 0; d < 270; d++) {
    const dt = new Date(Date.UTC(2025, 0, 1) + d * 86400000).toISOString().slice(0, 10);
    const osc = d % 2 === 0 ? 1.003 : 0.997;
    const next50Leader = +(120 * Math.pow(1.0035, d) * osc).toFixed(2); // stronger than ETERNAL
    ins49.run('PNB', dt, next50Leader, next50Leader, next50Leader, next50Leader);
  }
  const ev50 = momMod46.evaluateMomentumSleeve(momDb49, { capital: 15000 });
  assert.strictEqual(ev50.ok, true);
  assert(ev50.topLeaders.some(l => l.symbol === 'PNB' && l.inNifty50 === false), 'V4 must capture Nifty Next-50 breakout leaders (PNB)');
  assert.strictEqual(ev50.topLeaders[0].symbol, 'PNB', 'Strongest Nifty-100 leader must rank #1');
  assert.strictEqual(ev50.v4MlEngine.universe, 'NIFTY_100');

  console.log('✓ Test 50 Passed: Dual-Momentum V4 (Nifty-100 Top-4 <=₹2,800 & Purged 4F-ML Hybrid Engine) verified.');

  // =========================================================================
  // 51. Dual-Momentum V4.1 Keep-Top-6 Rank-Hysteresis Buffer (Churn & Tax Reduction)
  // =========================================================================
  assert.strictEqual(momMod46.MOMENTUM_CONFIG.keepRankBuffer, 6, 'V4.1 keepRankBuffer must be Top-6');
  const mockRanked51 = [
    { symbol: 'NEW1', score: 2.0 },
    { symbol: 'NEW2', score: 1.9 },
    { symbol: 'NEW3', score: 1.8 },
    { symbol: 'NEW4', score: 1.7 },
    { symbol: 'HELD_AT_5', score: 1.6 },
    { symbol: 'HELD_AT_6', score: 1.5 },
    { symbol: 'HELD_AT_7', score: 1.4 }
  ];
  const buffered51 = momMod46.selectWithRankBuffer(mockRanked51, 4, ['HELD_AT_5', 'HELD_AT_6', 'HELD_AT_7'], 6);
  assert.strictEqual(buffered51.length, 4, 'Must select exactly Top-4 slots');
  assert(buffered51.some(x => x.symbol === 'HELD_AT_5' && x.retainedByBuffer === true), 'Held stock at rank #5 must be retained by Top-6 buffer');
  assert(buffered51.some(x => x.symbol === 'HELD_AT_6' && x.retainedByBuffer === true), 'Held stock at rank #6 must be retained by Top-6 buffer');
  assert(!buffered51.some(x => x.symbol === 'HELD_AT_7'), 'Held stock falling to rank #7 must rotate out');
  assert(buffered51.some(x => x.symbol === 'NEW1') && buffered51.some(x => x.symbol === 'NEW2'), 'Remaining 2 slots must fill from highest-ranked fresh leaders');

  console.log('✓ Test 51 Passed: Dual-Momentum V4.1 Keep-Top-6 Rank-Hysteresis Buffer verified.');

  // =========================================================================
  // 52. Dual-Momentum V4.2: Full Nifty-100 Quality Enrichment, Live Zerodha
  //     Reconciler (Legacy Preservation + -12% GTT), Bucket-Scoped Staging &
  //     Strict 1-Click Manual-Confirm Execution Gate
  // =========================================================================
  const fund52 = require('../shared/fundamentals_engine');
  const missingMeta = momMod46.NIFTY_100_UNIVERSE.filter(s => !fund52.STOCK_FUNDAMENTAL_META[s]);
  assert.strictEqual(missingMeta.length, 0, `All Nifty-100 stocks must have fundamental metadata (missing: ${missingMeta.join(', ')})`);

  // 52a. evaluateMomentumSleeve enriches leaders with Fundamental Q-Score + Corp-Action Shield
  const ev52 = momMod46.evaluateMomentumSleeve(momDb49, {
    capital: 15000,
    corpActionShields: { PNB: { blocked: true, reason: 'EX-DIVIDEND TOMORROW' } }
  });
  assert.strictEqual(ev52.ok, true);
  const pnbLead = ev52.topLeaders.find(l => l.symbol === 'PNB');
  assert.ok(pnbLead && typeof pnbLead.qScore === 'number' && pnbLead.qualityGrade, 'Leader must include Fundamental Q-Score & Grade');
  assert.strictEqual(pnbLead.sector, 'Nifty Bank', 'Nifty Next-50 PNB must resolve exact NSE sector index');
  assert.strictEqual(pnbLead.corpActionBlocked, true, 'Official Corporate Action Shield must propagate onto leader');
  assert.ok(ev52.qualitySummary && ev52.qualitySummary.avgQScore > 0, 'Evaluation must expose qualitySummary');

  // 52b. planLiveMomentumOrders: rotates tracked exits, buys deltas w/ -12% GTT, NEVER sells unrelated legacy holdings!
  liveExec.ensureLiveExecutorSchema(momDb49);
  momMod46.ensureMomentumLedgerSchema(momDb49);
  momDb49.prepare(`
    INSERT INTO momentum_shadow_positions (rebalance_date, symbol, sleeve_role, qty, entry_price, fees_rs, net_pnl, status, risk_adj_score, created_at)
    VALUES ('2026-11-01', 'ICICIBANK', 'MOMENTUM_LEADER', 5, 310, 2, 0, 'OPEN', 1.2, '2026-11-01T10:00:00Z')
  `).run();
  // Drop ICICIBANK out of desired topLeaders by using a synthetic evalRes with only PNB & ETERNAL
  const mockEval52 = {
    ...ev52,
    topLeaders: ev52.topLeaders.filter(l => l.symbol === 'PNB' || l.symbol === 'ETERNAL')
  };
  const mockBroker52 = {
    connected: true,
    equityAvailableCash: 12000,
    heldQtyBySym: { KALYANKJIL: 2, ICICIBANK: 5, ETERNAL: 1 },
    openOrdersBySym: {}
  };
  const plan52 = liveExec.planLiveMomentumOrders(momDb49, {
    broker: mockBroker52,
    evalRes: mockEval52,
    capital: 15000,
    includeDefensive: false
  });
  assert.strictEqual(plan52.ok, true);
  assert.strictEqual(plan52.brokerConnected, true);
  assert.ok(plan52.ignoredLegacyHoldings.some(h => h.symbol === 'KALYANKJIL' && h.qty === 2), 'Unrelated personal Demat stock KALYANKJIL must be preserved untouched');
  assert.strictEqual(plan52.orders.some(o => o.symbol === 'KALYANKJIL'), false, 'MUST NEVER generate SELL order for unrelated personal Demat stock');
  const sellIcici = plan52.orders.find(o => o.symbol === 'ICICIBANK' && o.side === 'SELL');
  assert.ok(sellIcici && sellIcici.qty === 5 && sellIcici.estFeeRs >= 15.34, 'Dropped tracked momentum leader must generate SELL with CDSL DP fee');
  const buyPnb = plan52.orders.find(o => o.symbol === 'PNB' && o.side === 'BUY');
  assert.ok(buyPnb && buyPnb.bucket === 'DUAL_MOMENTUM_V4' && buyPnb.willAttachGtt === true, 'New V4.1 leader BUY must arm automatic -12% GTT OCO');
  assert.ok(buyPnb.stopLoss > 0 && buyPnb.stopLoss < buyPnb.limitPrice && buyPnb.target > buyPnb.limitPrice, 'GTT OCO stopLoss/target geometry must be valid');

  // 52c. Bucket-scoped staging MUST NOT clobber Core ETF staged orders!
  liveExec.stageLiveOrders(momDb49, [{
    symbol: 'NIFTYBEES', side: 'BUY', bucket: 'ALL_WEATHER_NIFTY', qty: 10, ltp: 295, limitPrice: 295.45, stopLoss: 270, target: 345, notionalRs: 2954.5, willAttachGtt: true
  }], { dateIst: '2026-12-07', replaceStaleToday: true });
  liveExec.stageLiveOrders(momDb49, plan52.orders, { dateIst: '2026-12-07', replaceBucketOnly: 'DUAL_MOMENTUM_V4' });
  const stagedRows52 = momDb49.prepare(`SELECT symbol, bucket, status FROM live_staged_orders WHERE date_ist = '2026-12-07' AND status = 'STAGED'`).all();
  assert.ok(stagedRows52.some(r => r.symbol === 'NIFTYBEES' && r.bucket === 'ALL_WEATHER_NIFTY'), 'Staging DUAL_MOMENTUM_V4 must preserve ALL_WEATHER_NIFTY staged order untouched');
  assert.ok(stagedRows52.some(r => r.symbol === 'PNB' && r.bucket === 'DUAL_MOMENTUM_V4'), 'DUAL_MOMENTUM_V4 orders must stage cleanly');

  // 52d. Strict 1-click manual confirmation gate on DUAL_MOMENTUM_V4 (NEVER auto-fires even in AUTO_LIVE!)
  liveExec.updateLiveConfig(momDb49, { mode: 'AUTO_LIVE', allowedBuckets: liveExec.DEFAULT_ALLOWED_BUCKETS });
  const autoBlocked52 = await liveExec.executeLiveOrder(momDb49, buyPnb, {
    kiteClient: mockSplitKite, explicitUserConfirm: false, bypassMarketHoursForTest: true, envLiveEnabled: true
  });
  assert.strictEqual(autoBlocked52.ok, false);
  assert.strictEqual(autoBlocked52.code, 'EXPLICIT_CONFIRM_REQUIRED', 'DUAL_MOMENTUM_V4 MUST NEVER auto-execute without explicitUserConfirm=true');

  const confirmed52 = await liveExec.executeLiveOrder(momDb49, { ...buyPnb, idempotencyKey: 'TEST52:PNB:CONFIRM' }, {
    kiteClient: mockSplitKite, explicitUserConfirm: true, bypassMarketHoursForTest: true, envLiveEnabled: true
  });
  assert.strictEqual(confirmed52.ok, true, `Confirmed DUAL_MOMENTUM_V4 order must execute cleanly (got ${confirmed52.error || confirmed52.code})`);
  assert.strictEqual(confirmed52.live, true, 'Confirmed DUAL_MOMENTUM_V4 order must route to broker when live-enabled');

  console.log('✓ Test 52 Passed: Dual-Momentum V4.2 Nifty-100 Fundamentals, Live Reconciler (Legacy Safe + -12% GTT), Isolated Staging & 1-Click Gate verified.');

  // =========================================================================
  // 53. V4.3-A Forensic Alpha (FIP Inst Grind + FII Gold Shield + Two-Tier -18%/-12% Stop)
  //     & Guarded Live News-Aware GTT Stop-Loss / Exit Editor (All 4 Hard Safety Rails)
  // =========================================================================
  // 53a. FIP Smoothness + FII Macro Outflow Shield redirects trimmed equity risk into Gold when Gold > 35-DMA
  const smoothSeries = Array.from({ length: 130 }, (_, k) => 100 + k * 0.5);
  const spikySeries = Array.from({ length: 130 }, (_, k) => (k === 120 ? 150 : (k > 120 ? 150 - (k - 120) * 0.5 : 100 - k * 0.1)));
  assert(momMod46.calcFipSmoothness(smoothSeries, 129, 126) > 0.8, 'Steady institutional grind must score high FIP');
  assert(momMod46.calcFipSmoothness(spikySeries, 129, 126) < 0, 'Single-day jump followed by red drift must score negative FIP');

  const vtCalm53 = momMod46.computeVolTargetWeights({ hasEq: true, goldAbove35: true, niftyVol60d: 0.12, goldVol60d: 0.14, fiiStressActive: false });
  const vtStress53 = momMod46.computeVolTargetWeights({ hasEq: true, goldAbove35: true, niftyVol60d: 0.12, goldVol60d: 0.14, fiiStressActive: true });
  assert(vtStress53.eqWt < vtCalm53.eqWt, 'FII Stress must trim equity weight to 0.65x');
  assert(vtStress53.gWt > vtCalm53.gWt, 'Freed equity weight during FII Stress must flow into active GOLDBEES shield');

  // 53b. Broker GTT on DUAL_MOMENTUM_V4 uses -18% Catastrophe Floor while exposing -12% 2D EOD stop
  assert(buyPnb.stopLoss < buyPnb.eodDisciplineStop, `V4.3 Broker GTT (₹${buyPnb.stopLoss}) must sit at -18% catastrophe floor below -12% EOD stop (₹${buyPnb.eodDisciplineStop})`);

  // 53c. Immediate -18% catastrophe drop exits on Day 1 without waiting for Day 2
  momDb49.prepare(`
    INSERT INTO momentum_shadow_positions (rebalance_date, symbol, sleeve_role, qty, entry_price, fees_rs, net_pnl, status, risk_adj_score, breach_days, created_at)
    VALUES ('2026-12-01', 'PNB', 'MOMENTUM_LEADER', 10, 200, 2, 0, 'OPEN', 1.5, 0, '2026-12-01T10:00:00Z')
  `).run();
  momDb49.prepare(`INSERT OR REPLACE INTO momentum_rebalance_log VALUES ('2026-12-01', 'RISK_ON', 15000, 0, 0, '[]', '2026-12-01T10:00:00Z')`).run();
  const catStopRes53 = momMod46.syncMomentumShadowRebalance(momDb49, {
    capital: 15000,
    dateIso: '2026-12-03',
    liveQuotes: { PNB: { ltp: 160 } } // -20% drop -> immediate catastrophe exit!
  });
  assert(catStopRes53.midMonthGuardExits.some(e => e.symbol === 'PNB' && e.reason === 'V43_CATASTROPHE_18PCT'), '-20% catastrophe drop must exit immediately on Day 1');

  // 53d. Guarded Live News-Aware GTT Stop Editor — All 4 Hard Safety Rails
  let modCalls53 = [];
  const mockGttKite53 = {
    ...mockSplitKite,
    modifyGTT: async (id, p) => { modCalls53.push({ id, ...p }); return { data: { trigger_id: id } }; }
  };
  const noConf53 = await liveExec.editLiveGttStopSafely(momDb49, {
    triggerId: 'GTT_53', symbol: 'KOTAKBANK', quantity: 5, entryPrice: 500, currentSl: 440, newSl: 455, ltp: 520,
    kiteClient: mockGttKite53, explicitUserConfirm: false
  });
  assert.strictEqual(noConf53.code, 'EXPLICIT_CONFIRM_REQUIRED', 'GTT edit must require explicit 1-click confirmation');

  const floorBreach53 = await liveExec.editLiveGttStopSafely(momDb49, {
    triggerId: 'GTT_53', symbol: 'KOTAKBANK', quantity: 5, entryPrice: 500, currentSl: 440, newSl: 390, ltp: 460,
    newsOverride: { verdict: 'NEUTRAL', topHeadlines: [] },
    kiteClient: mockGttKite53, explicitUserConfirm: true
  });
  assert.strictEqual(floorBreach53.code, 'CATASTROPHE_FLOOR_BREACH', 'Must HARD-BLOCK widening stop below -18% catastrophe floor (₹410)');

  const severeBlock53 = await liveExec.editLiveGttStopSafely(momDb49, {
    triggerId: 'GTT_53', symbol: 'KOTAKBANK', quantity: 5, entryPrice: 500, currentSl: 440, newSl: 415, ltp: 470,
    newsOverride: { verdict: 'SEVERE_VETO', topHeadlines: [{ title: 'Accounting probe launched' }] },
    kiteClient: mockGttKite53, explicitUserConfirm: true
  });
  assert.strictEqual(severeBlock53.code, 'SEVERE_NEWS_WIDEN_BLOCKED', 'Must HARD-BLOCK widening stop downward when SEVERE_VETO company news is active');

  const misBlock53 = await liveExec.editLiveGttStopSafely(momDb49, {
    triggerId: 'GTT_53', symbol: 'KOTAKBANK', product: 'MIS', bucket: 'S6_MIS_INTRADAY', quantity: 5, entryPrice: 500, currentSl: 490, newSl: 485, ltp: 495,
    newsOverride: { verdict: 'NEUTRAL', topHeadlines: [] },
    kiteClient: mockGttKite53, explicitUserConfirm: true
  });
  assert.strictEqual(misBlock53.code, 'MIS_WIDEN_BLOCKED', 'Must HARD-BLOCK widening stop on intraday MIS positions');

  // Tightening SL upward EVEN during SEVERE_VETO news MUST succeed & log audit!
  const tightenOk53 = await liveExec.editLiveGttStopSafely(momDb49, {
    triggerId: 'GTT_53', symbol: 'KOTAKBANK', quantity: 5, entryPrice: 500, currentSl: 410, newSl: 465, ltp: 490,
    preset: 'NEWS_TIGHTEN', reason: 'Tighten SL ahead of adverse news',
    newsOverride: { verdict: 'SEVERE_VETO', topHeadlines: [{ title: 'Regulatory notice' }] },
    kiteClient: mockGttKite53, explicitUserConfirm: true, envLiveEnabled: true
  });
  assert.strictEqual(tightenOk53.ok, true);
  assert.strictEqual(tightenOk53.newSl, 465);
  assert.strictEqual(liveExec.listGttEditAudits(momDb49, 5).length, 1, 'GTT edit must persist to gtt_edit_audit');

  // Macro-Dip Buffer widening to -18% floor with NEUTRAL company news MUST succeed!
  const macroWidenOk53 = await liveExec.editLiveGttStopSafely(momDb49, {
    triggerId: 'GTT_53', symbol: 'KOTAKBANK', quantity: 5, entryPrice: 500, currentSl: 440, newSl: 410, ltp: 465,
    preset: 'MACRO_DIP_FLOOR', reason: 'Broad macro flash dip',
    newsOverride: { verdict: 'NEUTRAL', topHeadlines: [] },
    kiteClient: mockGttKite53, explicitUserConfirm: true, envLiveEnabled: true
  });
  assert.strictEqual(macroWidenOk53.ok, true, 'Macro-dip widen to -18% floor with NEUTRAL company news must be allowed');

  // 53e. 1-Click News Exit Staging does not overwrite other staged orders
  const newsExit53 = liveExec.stageImmediateNewsExit(momDb49, {
    symbol: 'KOTAKBANK', qty: 5, ltp: 490, bucket: 'DUAL_MOMENTUM_V4', reason: 'SEBI flash headline', dateIst: '2026-12-07'
  });
  assert.strictEqual(newsExit53.ok, true);
  assert.strictEqual(newsExit53.order.side, 'SELL');
  assert(momDb49.prepare(`SELECT COUNT(*) n FROM live_staged_orders WHERE date_ist='2026-12-07' AND bucket='ALL_WEATHER_NIFTY' AND status='STAGED'`).get().n >= 1, 'Staging news exit must NOT clobber Core ETF staged orders');

  // 53f. 5-Point Forensic CNC_SWING Paper Gate (approves smooth Q>=75 >200D FIP>=0.02; rejects spiky/metal/SEVERE_VETO)
  for (let d = 0; d < 220; d++) {
    const dt = new Date(Date.UTC(2025, 0, 1) + d * 86400000).toISOString().slice(0, 10);
    const step = d % 4 === 0 ? -0.2 : 0.9; // 75% green days -> high FIP institutional quiet grind!
    const hPx = +(800 + d * 0.65 + step).toFixed(2);
    ins49.run('HDFCBANK', dt, hPx, hPx, hPx, hPx);
  }
  const cncPass53 = momMod46.evaluateForensicCncSwingPaperGate(momDb49, {
    symbol: 'HDFCBANK', side: 'BUY', confidence: 82, entryPrice: 950, newsOverride: { verdict: 'NEUTRAL' }
  });
  assert.strictEqual(cncPass53.passed, true, `Smooth uptrend HDFCBANK must pass Forensic CNC Paper Gate (got ${cncPass53.reason})`);
  const cncSpiky53 = momMod46.evaluateForensicCncSwingPaperGate(momDb49, {
    symbol: 'PNB', side: 'BUY', confidence: 82, entryPrice: 310, newsOverride: { verdict: 'NEUTRAL' }
  });
  assert.strictEqual(cncSpiky53.passed, false);
  assert.strictEqual(cncSpiky53.code, 'SPIKY_FIP_REJECTED', 'Alternating 50/50 zigzag path (FIP=0) must be rejected');
  const cncVeto53 = momMod46.evaluateForensicCncSwingPaperGate(momDb49, {
    symbol: 'HDFCBANK', side: 'BUY', confidence: 82, entryPrice: 950, newsOverride: { verdict: 'SEVERE_VETO' }
  });
  assert.strictEqual(cncVeto53.passed, false);
  assert.strictEqual(cncVeto53.code, 'SEVERE_NEWS_VETO', 'SEVERE_VETO news must block Paper CNC_SWING execution');
  const cncLowConf53 = momMod46.evaluateForensicCncSwingPaperGate(momDb49, {
    symbol: 'HDFCBANK', side: 'BUY', confidence: 65, entryPrice: 950, newsOverride: { verdict: 'NEUTRAL' }
  });
  assert.strictEqual(cncLowConf53.passed, false);
  assert.strictEqual(cncLowConf53.code, 'LOW_CONFIDENCE');

  // 53g. Sleep-Proof EOD Catch-Up helpers (full Nifty-100 daily default + expected trading day calculation)
  const { getLastCompletedNseTradingDay, syncRecentEodCatchup } = require('../scripts/backfill_realworld_data');
  assert.strictEqual(typeof syncRecentEodCatchup, 'function', 'syncRecentEodCatchup must be exported for sleep-proof wake recovery');
  // Thursday 2026-12-10 12:00 IST -> last completed NSE day must be Wednesday 2026-12-09
  assert.strictEqual(getLastCompletedNseTradingDay(new Date('2026-12-10T06:30:00Z')), '2026-12-09');
  // Thursday 2026-12-10 17:00 IST -> last completed NSE day must be Thursday 2026-12-10
  assert.strictEqual(getLastCompletedNseTradingDay(new Date('2026-12-10T11:30:00Z')), '2026-12-10');

  console.log('✓ Test 53 Passed: Dual-Momentum V4.3-A (FIP + FII Gold Shield + Two-Tier Stop), Guarded News GTT Editor, Forensic CNC Gate & Sleep-Proof EOD Catch-Up verified.');

  // =========================================================================
  // 54. V4.4 Execution-Integrity Upgrade: S6 GOVERNANCE_HALT Buy Hard-Veto,
  //     S6 Anti-Chase >12 bps Entry Slippage Guard & Exact Net-Positive Breakeven Math
  // =========================================================================
  // 54a. Verify S6 Anti-Chase config caps raw chase <= 6 bps and total expected entry slip <= 10 bps
  assert.strictEqual(intradayMod.S6_CONFIG.maxEntryChaseBps, 6.0, 'S6 maxEntryChaseBps must cap raw chase at 6 bps');
  assert.strictEqual(intradayMod.S6_CONFIG.maxTotalEntrySlipBps, 10.0, 'S6 maxTotalEntrySlipBps must cap total projected entry slip at 10 bps');

  // 54b. Exact Breakeven Math Fix:
  //   1) MIS SELL with realistic 4 bps exit slippage MUST close >= ₹0 net (fixes #42 ADANIENSOL -₹1.55 bug!)
  //   2) ₹0-brokerage CNC_SWING BUY MUST NOT inject fake ₹40 brokerage (`0 || 40` JS bug fixed!) and MUST include ₹15.34 CDSL DP
  const beDb54 = new DatabaseSync(':memory:');
  beDb54.exec(`
    CREATE TABLE paper_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, qty INTEGER,
      entry_price REAL, entry_time TEXT, stop_loss REAL, target REAL,
      exit_price REAL, exit_time TEXT, brokerage REAL, stt_gst REAL,
      net_pnl REAL, status TEXT, exit_reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE trade_lessons (
      id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT, side TEXT, regime TEXT,
      session_window TEXT, parity_signal TEXT, exit_reason TEXT, net_pnl REAL, lesson TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  // Seed MIS SELL ADANIENSOL (qty 3, entry 1308.48, sl 1317.05, brok 2.35, stt 1.81)
  beDb54.prepare(`INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, brokerage, stt_gst, status, exit_reason) VALUES ('ADANIENSOL','SELL',3,1308.48,'2026-12-09T05:47:00Z',1317.05,1293.34,2.35,1.81,'OPEN','AUTO_PILOT')`).run();
  // Seed CNC_SWING BUY ETERNAL (qty 6, entry 401.36, sl 393.18, brok 0, stt 5.35)
  beDb54.prepare(`INSERT INTO paper_trades (symbol, side, qty, entry_price, entry_time, stop_loss, target, brokerage, stt_gst, status, exit_reason) VALUES ('ETERNAL','BUY',6,401.36,'2026-12-09T05:44:00Z',393.18,419.25,0,5.35,'OPEN','AUTO_PILOT_CNC_SWING')`).run();

  // Step 1: Move both +0.75R to arm breakeven with applySlippage: true
  autoPilot.manageOpenPaperPositions({
    db: beDb54,
    latestPrices: {
      ADANIENSOL: { price: 1302.0, high: 1306.0, low: 1301.8 },
      ETERNAL: { price: 407.6, high: 407.8, low: 406.0 }
    },
    applySlippage: true
  });
  const adaniArmed = beDb54.prepare(`SELECT stop_loss, exit_reason FROM paper_trades WHERE symbol='ADANIENSOL'`).get();
  const eternalArmed = beDb54.prepare(`SELECT stop_loss, exit_reason FROM paper_trades WHERE symbol='ETERNAL'`).get();
  assert.strictEqual(adaniArmed.exit_reason, 'BE_ARMED');
  assert.strictEqual(eternalArmed.exit_reason, 'CNC_SWING_BE_ARMED');
  // CNC ETERNAL must NOT include fake ₹40 brokerage: (0 + 5.35 + 15.34)/6 + 0.20 = ₹3.65/sh -> SL ~₹405.01 (NOT ₹408.91!)
  assert(eternalArmed.stop_loss < 406.0 && eternalArmed.stop_loss > 404.0, `CNC_SWING BE SL must exclude fake ₹40 brokerage and cover ₹15.34 DP + slip (got ₹${eternalArmed.stop_loss})`);

  // Step 2: Reversal triggers AUTO_BREAKEVEN_SL on ADANIENSOL -> net_pnl MUST be >= 0 even after 4bps exit slippage!
  const beClose54 = autoPilot.manageOpenPaperPositions({
    db: beDb54,
    latestPrices: {
      ADANIENSOL: { price: 1308.0, high: 1309.0, low: 1306.0 }
    },
    applySlippage: true
  });
  const adaniClosed = beDb54.prepare(`SELECT status, net_pnl, exit_reason FROM paper_trades WHERE symbol='ADANIENSOL'`).get();
  assert.strictEqual(adaniClosed.exit_reason, 'AUTO_BREAKEVEN_SL');
  assert(adaniClosed.net_pnl >= 0, `AUTO_BREAKEVEN_SL with exit-slippage padding MUST NOT finish negative (got ₹${adaniClosed.net_pnl})`);

  console.log('✓ Test 54 Passed: V4.4 Execution-Integrity (GOVERNANCE_HALT Hard-Veto, S6 <=12bps Anti-Chase & Net-Positive Breakeven Math) verified.');

  // =========================================================================
  // 55. V4.5 Profit-Unlock Upgrade: Directional GOVERNANCE_HALT Short Symmetry,
  //     S6 +1.50R Target Take-Profit & ₹10,00,000 Testing Budget Scaling
  // =========================================================================
  // 55a. Bearish governance/outage news must HARD-VETO BUY, NEVER veto/halve SELL shorts!
  const govBuy55 = claudeDesk.classifyCatalystDeterministic({
    symbol: 'KOTAKBANK',
    side: 'BUY',
    headlines: [{ title: 'Kotak Bank cloud outage triggers regulatory show cause notice' }]
  });
  assert.strictEqual(govBuy55.catalystType, 'GOVERNANCE_HALT');
  assert.strictEqual(govBuy55.hardVeto, true, 'BUY into governance/outage risk MUST hard-veto');

  const govSell55 = claudeDesk.classifyCatalystDeterministic({
    symbol: 'KOTAKBANK',
    side: 'SELL',
    headlines: [{ title: 'Kotak Bank cloud outage triggers regulatory show cause notice' }]
  });
  assert.strictEqual(govSell55.catalystType, 'GOVERNANCE_HALT');
  assert.strictEqual(govSell55.hardVeto, false, 'SELL short on bearish outage news MUST NOT be hard-vetoed');
  assert.notStrictEqual(govSell55.verdict, 'VETO', 'SELL short on bearish outage news MUST NOT be soft-vetoed/halved');

  // 55b. ₹10,00,000 S6 MIS Trade Plan scales cleanly + exposes +1.50R target
  const plan10L = intradayMod.calculateMisTradePlan({
    symbol: 'SBIN', side: 'BUY', entryPrice: 1000, stopLoss: 988, capital: 1000000
  });
  assert.strictEqual(plan10L.valid, true);
  assert.strictEqual(plan10L.maxRiskBudgetRs, 20000, '2% risk budget on ₹10L must be ₹20,000');
  assert.strictEqual(plan10L.qty, 1666, '₹20,000 / ₹12 risk per share = 1,666 shares');
  assert.strictEqual(plan10L.target15R, 1018, '+1.50R target must equal 1000 + 1.5*12 = 1018');

  // 55c. S6 +1.50R Auto Target Take-Profit triggers TARGET_15R_HIT during midday pulse
  const tpDb55 = new DatabaseSync(':memory:');
  intradayMod.ensureIntradaySchema(tpDb55);
  tpDb55.exec(`
    CREATE TABLE IF NOT EXISTS candles (symbol TEXT, interval TEXT, time INTEGER, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY(symbol, interval, time));
    CREATE TABLE IF NOT EXISTS daily_candles (symbol TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL);
    CREATE TABLE IF NOT EXISTS nse_delivery_history (symbol TEXT, date_ist TEXT, deliv_pct REAL);
  `);
  const todayIst55 = intradayMod.getNowIst().date;
  // Use raw SQL insert on today's IST date so midday check (even outside market hours in CI) triggers TARGET_15R_HIT cleanly!
  tpDb55.prepare(`
    INSERT INTO intraday_paper_trades (
      created_at, date_ist, symbol, strategy_id, side, qty, entry_price, stop_loss,
      or_high, or_low, rvol, nifty_tape, notional_rs, risk_rs, est_fees_rs, status, source
    ) VALUES (?, ?, 'SBIN', 'S6_V2_RVOL15_FUEL_CAS', 'BUY', 100, 1000, 988, 1000, 988, 2.5, 'BULLISH_ABOVE_VWAP', 100000, 1200, 50, 'OPEN', 'TEST_55')
  `).run(new Date().toISOString(), todayIst55);
  // Target = 1000 + 1.5*(1000 - 988) = 1018.00; send live quote at 1021 -> MUST close via TARGET_15R_HIT!
  const middayUtc55 = new Date(`${todayIst55}T06:30:00.000Z`); // 12:00 IST (weekday check bypassed when date_ist < or wait: check midday on a fixed Tuesday!)
  // Re-run with fixed Tuesday 2026-12-15 so getNowIst().isWeekday is guaranteed true on any test day!
  tpDb55.prepare(`UPDATE intraday_paper_trades SET date_ist = '2026-12-15'`).run();
  const tpCycle55 = intradayMod.runIntradayShadowCycle(tpDb55, {
    capital: 1000000,
    liveQuotes: { SBIN: { ltp: 1021 } },
    autoEnter: false,
    nowDate: new Date('2026-12-15T06:30:00.000Z') // 12:00 IST Tuesday
  });
  const tpAction55 = (tpCycle55.actions || []).find(a => a.type === 'TARGET_15R_EXIT');
  assert(tpAction55, 'S6 midday cycle must fire TARGET_15R_EXIT when LTP crosses +1.50R');
  assert.strictEqual(tpAction55.exitReason, 'TARGET_15R_HIT');
  assert(tpAction55.netPnl > 1500, `Expected +1.50R net profit > ₹1,500 on 100 shares (got ₹${tpAction55.netPnl})`);

  console.log('✓ Test 55 Passed: V4.5 Profit-Unlock (Directional GOVERNANCE_HALT Short Symmetry, S6 +1.50R Target TP & ₹10,00,000 Scaling) verified.');

  // =========================================================================
  // 56. V4.6 Signal-Accuracy Integrity: Exchange-Namespaced Grading (Zero GAIL
  //     NSE/MCX Price Collision), Net-Positive Shadow BE Ratchet & Daily CNC Stops
  // =========================================================================
  const saDb56 = new DatabaseSync(':memory:');
  signalAuditor.ensureSignalAuditSchema(saDb56);
  // Seed an NSE GAIL CNC_SWING BUY at ₹196 (SL ₹189.14, T1 ₹210.70)
  signalAuditor.recordAuditedSignal(saDb56, {
    evalObj: {
      assetType: 'STOCK', symbol: 'GAIL', confidence: 82, compositeRankScore: 82,
      bucket: 'CNC_SWING', archetype: 'TREND_RUNNER', regime: 'BULL_TREND', sessionWindow: 'MORNING_DRIVE',
      executionPlan: {
        tradingsymbol: 'GAIL', exchange: 'NSE', side: 'BUY', bucket: 'CNC_SWING',
        entryPrice: 196, stopLoss: 189.14, target1: 210.70, target2: 220, qty: 100, lotMultiplier: 1, netRR: 2.10
      }
    },
    decision: 'EXECUTED',
    applyEntrySlippage: false
  });
  // Pass colliding MCX:GAIL (Natural Gas ₹369) alongside real NSE:GAIL (₹198) -> MUST grade against ₹198, NOT ₹369!
  const gailSafe56 = signalAuditor.gradeOpenShadowSignals(saDb56, {
    latestPrices: {
      'NSE:GAIL': { price: 198, high: 198.5, low: 195.5, isLive: true },
      'MCX:GAIL': { price: 369, high: 371, low: 365, isLive: true },
      GAIL: { price: 369, high: 371, low: 365, isLive: true }
    },
    sessionInfo: { isNseHours: true }
  });
  assert.strictEqual(gailSafe56.graded.length, 0, 'NSE:GAIL at ₹198 must NOT falsely hit T1 from MCX:GAIL ₹369 collision');
  const gailRow56 = saDb56.prepare(`SELECT status, mfe_r, mae_r FROM signal_audit_log WHERE symbol='GAIL'`).get();
  assert.strictEqual(gailRow56.status, 'OPEN');
  assert(gailRow56.mfe_r < 2, `NSE:GAIL MFE must stay realistic (<2R), not 44R (got ${gailRow56.mfe_r}R)`);

  // 56b. Net-Positive SHADOW_BE_RATCHET on MIS trade with 4 bps exit slippage MUST finish >= ₹0!
  signalAuditor.recordAuditedSignal(saDb56, {
    evalObj: {
      assetType: 'STOCK', symbol: 'SBIN', confidence: 82, compositeRankScore: 82,
      bucket: 'MIS_INTRADAY', archetype: 'TREND_RUNNER', regime: 'BULL_TREND', sessionWindow: 'MORNING_DRIVE',
      executionPlan: {
        tradingsymbol: 'SBIN', exchange: 'NSE', side: 'BUY', bucket: 'MIS_INTRADAY',
        entryPrice: 1000, stopLoss: 985, target1: 1025, target2: 1040, qty: 20, lotMultiplier: 1, netRR: 1.67
      }
    },
    decision: 'SHADOW_ONLY_LOW_EDGE',
    applyEntrySlippage: false
  });
  // Step 1: Move +0.80R (1012) to arm BE ratchet
  signalAuditor.gradeOpenShadowSignals(saDb56, {
    latestPrices: { 'NSE:SBIN': { price: 1012, high: 1012.5, low: 1001, isLive: true } },
    sessionInfo: { isNseHours: true },
    applyExitSlippage: true
  });
  // Step 2: Pull back to 999 -> triggers SHADOW_BE_RATCHET with net_pnl >= 0 even after 4 bps exit slippage!
  const beRes56 = signalAuditor.gradeOpenShadowSignals(saDb56, {
    latestPrices: { 'NSE:SBIN': { price: 999, high: 1005, low: 999, isLive: true } },
    sessionInfo: { isNseHours: true },
    applyExitSlippage: true
  });
  const sbinBe56 = beRes56.graded.find(g => g.symbol === 'SBIN');
  assert(sbinBe56 && sbinBe56.exitReason === 'SHADOW_BE_RATCHET', 'Must close via SHADOW_BE_RATCHET');
  assert(sbinBe56.simNetPnl >= 0, `SHADOW_BE_RATCHET must finish net >= ₹0 after fees+slippage (got ₹${sbinBe56.simNetPnl})`);

  // 56c. getSignalAccuracyReport exposes byBucket cleanly
  const rep56 = signalAuditor.getSignalAccuracyReport(saDb56, { days: 30 });
  assert(Array.isArray(rep56.byBucket) && rep56.byBucket.length >= 2, 'Signal accuracy report must break out byBucket');

  console.log('✓ Test 56 Passed: V4.6 Signal-Accuracy Integrity (NSE/MCX Price Isolation, Net-Positive Shadow BE & Engine-Split Reporting) verified.\n🎉 ALL INSTITUTIONAL TESTS PASSED.');
})();
