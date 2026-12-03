/**
 * shared/market_regime_calendar.js — Deterministic Indian Real-World Event-Regime Calendar
 *
 * Encodes structural calendar catalysts (zero look-ahead, works for any date 2007–2030)
 * so both `ml_brain.js` and `intraday_ml.js` understand real-world market regimes:
 *   - Monthly NSE F&O Expiry (last Thursday through Aug 2025; last Tuesday Sep 2025+)
 *   - Quarterly Corporate Earnings Season (highest institutional RVOL catalyst window)
 *   - Bi-Monthly RBI MPC Policy Week (Feb, Apr, Jun, Aug, Oct, Dec early-month)
 *   - Union Budget / Macro Volatility Window (late Jan – early Feb)
 */
const nseHolidays = require('./nse_holidays');

function getLastWeekdayOfMonth(year, month0, targetDow) {
  const lastDay = new Date(Date.UTC(year, month0 + 1, 0));
  while (lastDay.getUTCDay() !== targetDow) {
    lastDay.setUTCDate(lastDay.getUTCDate() - 1);
  }
  // If NSE holiday falls on expiry, shift back to previous trading day
  let iso = lastDay.toISOString().slice(0, 10);
  for (let i = 0; i < 4 && !nseHolidays.isNseTradingDay(iso); i++) {
    lastDay.setUTCDate(lastDay.getUTCDate() - 1);
    iso = lastDay.toISOString().slice(0, 10);
  }
  return iso;
}

function getMonthlyExpiryDateIso(dateStr) {
  const y = Number(dateStr.slice(0, 4));
  const m0 = Number(dateStr.slice(5, 7)) - 1;
  // SEBI/NSE shifted monthly F&O expiry from Thursday (4) to Tuesday (2) starting Sep 2025
  const targetDow = (y > 2025 || (y === 2025 && m0 >= 8)) ? 2 : 4;
  return getLastWeekdayOfMonth(y, m0, targetDow);
}

function getEventRegimeForDate(dateStr) {
  const iso = String(dateStr || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    return {
      dateIst: iso,
      isMonthlyExpiryDay: false,
      isMonthlyExpiryWeek: false,
      daysToMonthlyExpiry: 10,
      isEarningsSeason: false,
      isRbiPolicyWeek: false,
      isBudgetWindow: false,
      eventRiskScore: 0,
      tags: []
    };
  }

  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  const ms = Date.parse(iso);

  let expIso = getMonthlyExpiryDateIso(iso);
  let expMs = Date.parse(expIso);
  if (expMs < ms) {
    // Advance to next month's expiry
    const next = new Date(Date.UTC(Number(iso.slice(0, 4)), m, 1));
    expIso = getMonthlyExpiryDateIso(next.toISOString().slice(0, 10));
    expMs = Date.parse(expIso);
  }
  const daysToMonthlyExpiry = Math.max(0, Math.round((expMs - ms) / 86400000));
  const isMonthlyExpiryDay = iso === expIso;
  const isMonthlyExpiryWeek = daysToMonthlyExpiry <= 3;

  // Peak NSE Nifty-50 quarterly earnings catalyst seasons
  const isEarningsSeason =
    (m === 1 && d >= 10) || (m === 2 && d <= 15) ||
    (m === 4 && d >= 10) || (m === 5 && d <= 20) ||
    (m === 7 && d >= 10) || (m === 8 && d <= 15) ||
    (m === 10 && d >= 10) || (m === 11 && d <= 15);

  // Bi-monthly RBI MPC windows (early Feb, Apr, Jun, Aug, Oct, Dec)
  const isRbiPolicyWeek = [2, 4, 6, 8, 10, 12].includes(m) && d >= 3 && d <= 10;

  // India Union Budget volatility window
  const isBudgetWindow = (m === 1 && d >= 28) || (m === 2 && d <= 5);

  const tags = [];
  if (isMonthlyExpiryDay) tags.push('FNO_EXPIRY_DAY');
  else if (isMonthlyExpiryWeek) tags.push('EXPIRY_WEEK');
  if (isEarningsSeason) tags.push('EARNINGS_SEASON');
  if (isRbiPolicyWeek) tags.push('RBI_MPC_WEEK');
  if (isBudgetWindow) tags.push('BUDGET_WINDOW');

  const eventRiskScore =
    (isMonthlyExpiryDay ? 2 : (isMonthlyExpiryWeek ? 1 : 0)) +
    (isRbiPolicyWeek ? 1 : 0) +
    (isBudgetWindow ? 2 : 0);

  return {
    dateIst: iso,
    monthlyExpiryDate: expIso,
    isMonthlyExpiryDay,
    isMonthlyExpiryWeek,
    daysToMonthlyExpiry,
    isEarningsSeason,
    isRbiPolicyWeek,
    isBudgetWindow,
    eventRiskScore,
    tags
  };
}

module.exports = {
  getMonthlyExpiryDateIso,
  getEventRegimeForDate
};
