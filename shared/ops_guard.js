/**
 * shared/ops_guard.js — macOS Operational Reliability Guard (Market-Hours Keep-Awake & Native Alerts)
 *
 * Brings local Mac trading uptime close to managed cloud reliability at ₹0/month:
 *   1. Market-Hours Keep-Awake (`caffeinate -i`):
 *        Automatically spawns macOS `caffeinate -i -w <pid>` ONLY during active NSE market hours
 *        (09:05–15:40 IST, Mon–Fri) so the Mac NEVER sleeps mid-session before the 15:08 IST CAS
 *        square-off or 15:35 IST ML sync — while releasing cleanly at 15:40 IST so it sleeps normally at night!
 *   2. Native macOS Desktop Alerts (`osascript` notification + sound, strictly deduped & rate-limited):
 *        - 09:00–09:14 IST Kite OAuth morning login reminder (if Zerodha session expired!)
 *        - S6 v2 Breakout Trigger / Shadow Entry opened
 *        - Claude Catalyst Hard Veto fired on an objective block-deal/ex-date trap
 *        - 15:08 IST CAS Auto-Square-Off executed!
 */
const { spawn, execFile } = require('child_process');

const KEEP_AWAKE_WINDOW = {
  startMinsIst: 9 * 60 + 5,   // 09:05 IST
  endMinsIst: 15 * 60 + 40    // 15:40 IST (covers 15:08 CAS exit + 15:35 nightly ML sync!)
};

const KITE_REMINDER_WINDOW = {
  startMinsIst: 9 * 60,       // 09:00 IST
  endMinsIst: 9 * 60 + 14     // 09:14 IST
};

let caffeinateProc = null;
const sentAlerts = new Map(); // key -> timestampMs (for dedup/rate-limiting)
const alertHistory = [];

function getIstClock(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 3600000);
  const dow = ist.getUTCDay();
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const dateIst = ist.toISOString().slice(0, 10);
  const timeIst = ist.toISOString().slice(11, 19);
  const isWeekday = dow >= 1 && dow <= 5;
  return { dateIst, timeIst, dow, mins, isWeekday };
}

function shouldKeepAwake(now = new Date()) {
  const c = getIstClock(now);
  const active = c.isWeekday && c.mins >= KEEP_AWAKE_WINDOW.startMinsIst && c.mins <= KEEP_AWAKE_WINDOW.endMinsIst;
  return { active, ...c, window: '09:05–15:40 IST (Mon–Fri)' };
}

function shouldSendKiteMorningReminder({ kiteConnected = false, now = new Date() } = {}) {
  if (kiteConnected) return false;
  const c = getIstClock(now);
  return c.isWeekday && c.mins >= KITE_REMINDER_WINDOW.startMinsIst && c.mins <= KITE_REMINDER_WINDOW.endMinsIst;
}

/**
 * Starts or stops macOS `caffeinate -i` based on whether we are inside 09:05–15:40 IST weekdays.
 * Safe no-op on non-macOS platforms or when `dryRun=true`.
 */
function syncMarketHoursCaffeinate({ now = new Date(), dryRun = false } = {}) {
  const win = shouldKeepAwake(now);
  const isDarwin = process.platform === 'darwin';

  if (win.active) {
    if (!caffeinateProc && isDarwin && !dryRun) {
      try {
        // -i prevents idle system sleep; -w binds lifetime to our Node server PID (zero orphan processes!)
        caffeinateProc = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], {
          stdio: 'ignore',
          detached: false
        });
        caffeinateProc.on('exit', () => { caffeinateProc = null; });
        caffeinateProc.on('error', () => { caffeinateProc = null; });
      } catch (_) {
        caffeinateProc = null;
      }
    }
    return { active: true, pid: caffeinateProc?.pid || null, isDarwin, window: win.window, timeIst: win.timeIst };
  }

  // Outside market hours -> release caffeinate so Mac sleeps normally overnight
  if (caffeinateProc && !dryRun) {
    try { caffeinateProc.kill('SIGTERM'); } catch (_) {}
    caffeinateProc = null;
  }
  return { active: false, pid: null, isDarwin, window: win.window, timeIst: win.timeIst };
}

/**
 * Sends a native macOS desktop notification via `osascript` with strict dedupe/cooldown protection.
 */
function sendDesktopAlert({
  dedupeKey,
  title = 'MCX / NSE Trading Engine',
  subtitle = '',
  message = '',
  sound = 'Glass',
  cooldownMs = 15 * 60 * 1000,
  nowMs = Date.now(),
  dryRun = false
} = {}) {
  const key = String(dedupeKey || `${title}:${subtitle}:${message.slice(0, 40)}`);
  const lastMs = sentAlerts.get(key) || 0;
  if (nowMs - lastMs < cooldownMs) {
    return { sent: false, skipped: true, reason: 'COOLDOWN_DEDUPED', key };
  }
  sentAlerts.set(key, nowMs);

  const rec = {
    at: new Date(nowMs).toISOString(),
    key,
    title: String(title).slice(0, 80),
    subtitle: String(subtitle).slice(0, 80),
    message: String(message).slice(0, 220)
  };
  alertHistory.unshift(rec);
  if (alertHistory.length > 30) alertHistory.length = 30;

  if (process.platform === 'darwin' && !dryRun && process.env.DISABLE_DESKTOP_ALERTS !== 'true') {
    const esc = s => String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const script = `display notification "${esc(rec.message)}" with title "${esc(rec.title)}"${rec.subtitle ? ` subtitle "${esc(rec.subtitle)}"` : ''}${sound ? ` sound name "${esc(sound)}"` : ''}`;
    try {
      execFile('/usr/bin/osascript', ['-e', script], { timeout: 3000 }, () => {});
    } catch (_) {}
  }

  return { sent: true, skipped: false, ...rec };
}

function getOpsStatus(now = new Date()) {
  const win = shouldKeepAwake(now);
  return {
    ok: true,
    platform: process.platform,
    keepAwakeWindow: win.window,
    inMarketKeepAwakeWindow: win.active,
    caffeinateRunning: Boolean(caffeinateProc && !caffeinateProc.killed),
    caffeinatePid: caffeinateProc?.pid || null,
    istTime: `${win.dateIst} ${win.timeIst} IST`,
    recentAlerts: alertHistory.slice(0, 12)
  };
}

function cleanupOpsGuard() {
  if (caffeinateProc) {
    try { caffeinateProc.kill('SIGTERM'); } catch (_) {}
    caffeinateProc = null;
  }
}

module.exports = {
  KEEP_AWAKE_WINDOW,
  KITE_REMINDER_WINDOW,
  getIstClock,
  shouldKeepAwake,
  shouldSendKiteMorningReminder,
  syncMarketHoursCaffeinate,
  sendDesktopAlert,
  getOpsStatus,
  cleanupOpsGuard
};
