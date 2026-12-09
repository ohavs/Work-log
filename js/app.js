import { store, STORAGE_KEYS } from './store.js';
import { exportPDF } from './pdf.js';
import { exportCSV } from './csv.js';
import { initIcons, svg } from './icons.js';
import { initPickers, openTimePicker, openDatePicker, showConfirm, dismissTopOverlay, isOverlayOpen, setOverlayChangeHandler } from './pickers.js';
import {
  DEFAULT_PAYROLL, payrollOf, payslip, pensionForMonth, grossForMonth,
  yearlyByMonth, averages, vacationBalance, recreationAnnual, rateOf,
  entryPay, payFactor, grossFor, travelFor, sickFor, monthScope, rangeScope,
} from './finance.js';
import { uid } from './util.js';
import { storage, setStorageDriver, migrateStorage, localDriver } from './storage.js';
import {
  saveFile, notify, haptic, onAppPause, isNative, onBackButton, initNativeShell,
  setStatusBarTheme, nativeStorageDriver, notificationPermission,
  syncScheduledNotifications, cancelAllScheduled, cancelScheduled, launchUrl, onLaunchUrl,
} from './platform.js';
import { plan, dueNotes, idFor, shiftAlarmIds } from './reminders.js';
import {
  MONTHS, DOW, DOW_SHORT, TYPE_META, parseDate, toISO, todayISO,
  workedMinutes, fmtHours, decimalHours, fmtMoney,
  entryType, isWork, weekStartISO, weekLabel,
  rawShiftMinutes, suggestedBreakMinutes, DEFAULT_AUTO_BREAK_MIN,
  monthEndDayOf, monthRange, monthOf, inRange, daysInRange, dotDate,
} from './util.js';
import { isWorkday, dailyHourTargetOf, monthQuota, rangeQuota } from './workdays.js';

const $ = (id) => document.getElementById(id);
// Bumped alongside sw.js's CACHE constant on every deploy-affecting change —
// shown in Settings so it's possible to confirm exactly which build is
// actually running on a device instead of guessing whether an update landed.
const APP_VERSION = 'v98';
const ACTIVE_KEY = 'wl_active';
const AUTOCLOSE_KEY = 'wl_autoclose'; // id of an auto-closed shift awaiting user review
const MIN_SHIFT_MS = 60000;   // shifts under a minute are treated as an accidental double-tap
// After how many open hours a forgotten shift is capped + closed automatically.
// User-configurable (settings.shiftMaxHours); the 9h "forgot to clock out?"
// reminder is sent by the cron using settings.shiftRemindHours.
function autoCloseMs() { return (Number(store.settings.shiftMaxHours) || 12) * 3600000; }

const now = new Date();
let viewYear = now.getFullYear();
let viewMonth = now.getMonth();
// The reports page can show any stretch of dates instead of a month:
// { from, to } ISO, both included. null = the month (viewYear/viewMonth).
// Per session — opening the app starts on the current month again.
let viewRange = null;
let rangeDraft = { from: '', to: '' }; // the range sheet's working copy
let editingId = null;
let formType = 'work';
let moreOpen = false;
let jobFilter = null;       // null = all workplaces; else jobId
let editingJobId = null;
let tick = null;
let lastCreatedId = null;
let selectMode = false;           // entries list: multi-select mode for bulk deletion
let selectedIds = new Set();      // entry ids currently selected
let expandedEntryId = null;       // compact tile layout: which tile is expanded (one at a time)
let currentView = 'viewHome';     // for the back stack: back returns here before leaving
let reminderPick = '18:00';       // chosen time in the settings picker
let offDaysPick = [];             // chosen non-work weekdays (0=Sunday..6=Saturday) in the settings sheet
let reminderNotifiedFor = '';     // ISO date we already notified for
let reminderDismissedFor = '';    // ISO date the in-app banner was dismissed
let noteFilter = null;            // null = all categories; else category id (or '__none')
let noteQuery = '';               // search text
let editingNoteId = null;
let editingCatId = null;
let noteDraft = { fields: [], checklist: [], tags: [], remind: null }; // working copy while editing
let catPick = 'teal';             // chosen swatch in the category editor
let formSnapshot = '';
let breakManuallySet = false;     // entry form: true once the user picks a break chip this session — blocks the auto-break suggestion from overriding their choice

const TYPE_LABEL = { work: 'עבודה', vacation: 'חופשה', sick: 'מחלה' };

// palette id -> [primary, primary-2, accent, accent-2]
const PALETTES = {
  teal:    ['#0D9488', '#14B8A6', '#EA580C', '#F97316'],
  indigo:  ['#4F46E5', '#6366F1', '#F59E0B', '#FBBF24'],
  violet:  ['#7C3AED', '#8B5CF6', '#EC4899', '#F472B6'],
  blue:    ['#2563EB', '#3B82F6', '#F97316', '#FB923C'],
  rose:    ['#E11D48', '#F43F5E', '#0EA5E9', '#38BDF8'],
  emerald: ['#059669', '#10B981', '#F59E0B', '#FBBF24'],
  amber:   ['#D97706', '#F59E0B', '#7C3AED', '#8B5CF6'],
  slate:   ['#475569', '#64748B', '#0EA5E9', '#38BDF8'],
};

// ------------------------------------------------------------------ theme + palette
function applyPalette(id) {
  const p = PALETTES[id] || PALETTES.teal;
  const r = document.documentElement.style;
  r.setProperty('--brand-p', p[0]); r.setProperty('--brand-p2', p[1]);
  r.setProperty('--brand-a', p[2]); r.setProperty('--brand-a2', p[3]);
}
function applyTheme() {
  const dark = store.settings.theme === 'dark';
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  applyPalette(store.settings.palette);
  const meta = document.querySelector('meta[name="theme-color"]');
  const p = PALETTES[store.settings.palette] || PALETTES.teal;
  if (meta) meta.content = dark ? '#0f1620' : p[0];
  setStatusBarTheme(dark); // keep the Android system bars in step; no-op on web
  const tt = $('themeToggle');
  if (tt) { tt.innerHTML = svg(dark ? 'sun' : 'moon'); tt.setAttribute('aria-label', dark ? 'מעבר למצב בהיר' : 'מעבר למצב כהה'); }
}
function toggleTheme() {
  const dark = store.settings.theme !== 'dark';
  store.saveSettings({ theme: dark ? 'dark' : 'light' });
  applyTheme();
}

// ------------------------------------------------------------------ active session
// An open shift and the auto-close flag are mirrored in memory and written
// through to storage, rather than read from it on every call. Reads stay
// synchronous — they happen on every hero render and inside the auto-close
// guard — while the durable copy goes through the same adapter as everything
// else, so the Android build keeps it in native storage instead of a
// WebView's localStorage. Loaded once by loadLocalUiState() before first paint.
let activeShift = null;
let autoCloseId = null;

// How this device last left the screens: which report tab was showing and
// which settings groups were open. Per device rather than synced — it's
// about this screen, and a tap on a tab shouldn't be a cloud write.
const UI_KEY = 'wl_ui';
let uiPrefs = {};
function setUiPref(key, value) {
  uiPrefs = { ...uiPrefs, [key]: value };
  Promise.resolve(storage.setJSON(UI_KEY, uiPrefs)).catch(() => {});
}

async function loadLocalUiState() {
  activeShift = await storage.getJSON(ACTIVE_KEY, null);
  autoCloseId = await storage.get(AUTOCLOSE_KEY);
  try { const u = await storage.getJSON(UI_KEY, {}); uiPrefs = u && typeof u === 'object' ? u : {}; } catch { uiPrefs = {}; }
}

function getActive() { return activeShift; }
// Writes made outside store.js's own chain, tracked so they can be awaited
// before the app is backgrounded. An open shift that was cleared but not yet
// written is an open shift again on the next launch.
let pendingWrites = Promise.resolve();

function setActive(v) {
  const prev = activeShift;
  activeShift = v || null;
  pendingWrites = pendingWrites
    .then(() => (v ? storage.setJSON(ACTIVE_KEY, v) : storage.remove(ACTIVE_KEY)))
    .catch((e) => { console.warn('active shift write failed:', e); });
  // Mirror the open shift into synced settings so the reminder cron can watch
  // for a forgotten clock-out even when the app is fully closed.
  try { store.saveSettings({ activeShift: v ? { start: v.start, jobId: v.jobId || '' } : null }); } catch {}
  // Clocking out takes back that shift's alarms immediately and by id, rather
  // than leaving it to the next schedule rebuild. The system already holds
  // them and will fire them whether or not the app has caught up, and the
  // rebuild is debounced, can be skipped as unchanged, and can fail — three
  // ways to still be told at 20:00 to clock out of a shift that ended at 17:00.
  if (!v && prev && prev.start) cancelScheduled(shiftAlarmIds(prev.start));
  rescheduleNative({ immediate: true });
}
function setAutoCloseId(id) {
  autoCloseId = id || null;
  if (id) storage.set(AUTOCLOSE_KEY, id); else storage.remove(AUTOCLOSE_KEY);
}

// A shift left open for 12h is capped at 12h and closed automatically; the
// created entry is flagged for review and surfaced via a home-screen banner.
// Runs on launch (catches a shift the app slept through) and live while open.
//
// REENTRANCY GUARD: store.addEntry()/setActive() below both synchronously
// emit a store change, which re-renders the hero, which re-checks whether
// the active shift is still >=12h old — and since setActive(null) hasn't
// run yet at that point, without this guard it would call autoCloseActive()
// again from inside itself, forever, each call creating another duplicate
// entry. This is exactly what happened in production: one stuck shift
// produced 1000+ duplicate entries in seconds before the call stack
// overflowed. Never remove this guard.
let autoClosing = false;
function autoCloseActive(active) {
  if (autoClosing) return null;
  active = active || getActive();
  if (!active) return null;
  autoClosing = true;
  try {
    const startD = new Date(active.start);
    const endD = new Date(active.start + autoCloseMs());
    const breakMin = suggestedBreakMinutes(rawShiftMinutes(hhmm(startD), hhmm(endD)), store.settings);
    const entry = { type: 'work', date: toISO(startD), jobId: active.jobId || '', start: hhmm(startD), end: hhmm(endD), breakMin, rate: '', note: '', autoClosed: true, shiftStart: active.start };
    const created = store.addEntry(entry);
    if (!created) {
      // Daily cap already reached (2 work shifts today) — leave the active
      // shift untouched rather than silently discarding it; the user must
      // resolve the existing entries for today before it can be closed.
      toast('לא ניתן לסגור אוטומטית — כבר יש 2 משמרות רשומות היום. ערכו/מחקו רישום קיים כדי לפתור.');
      return null;
    }
    setActive(null);
    setAutoCloseId(created.id);
    focusDate(startD);
    showLocalNotification('המשמרת נסגרה אוטומטית', 'עברו 12 שעות — סגרנו את המשמרת. שכחת יציאה? הקש לתיקון', 'wl-autoclose');
    renderMonth(); renderAll(); renderMore(); renderHero();
    toast('משמרת ארוכה נסגרה אוטומטית אחרי 12 שעות · בדקו אותה');
    return created;
  } finally {
    autoClosing = false;
  }
}

function renderAutoCloseBanner() {
  const b = $('autoCloseBanner');
  if (!b) return;
  const id = autoCloseId;
  const exists = id && store.entries.some((x) => x.id === id);
  if (!exists) { b.hidden = true; if (id) setAutoCloseId(null); return; }
  b.hidden = false;
}
function clearAutoCloseFlag(id) {
  if (id && autoCloseId === id) setAutoCloseId(null);
}
function hhmm(d) { return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
function longDate(d) { return `יום ${DOW[d.getDay()]} · ${d.getDate()} ב${MONTHS[d.getMonth()]} ${d.getFullYear()}`; }

// ------------------------------------------------------------------ HERO
function todayMinutes() { const t = todayISO(); return store.entries.filter((e) => e.date === t && isWork(e)).reduce((s, e) => s + workedMinutes(e), 0); }
function todayCount() { const t = todayISO(); return store.entries.filter((e) => e.date === t).length; }

function renderHero() {
  const hero = $('hero');
  const d = new Date();
  $('heroDate').textContent = `יום ${DOW[d.getDay()]}, ${d.getDate()} ב${MONTHS[d.getMonth()]}`;
  let active = getActive();
  // A shift the app slept through past the 12h cap: close it before rendering.
  if (active && Date.now() - active.start >= autoCloseMs()) { autoCloseActive(active); active = getActive(); }
  renderAutoCloseBanner();
  if (active) {
    hero.classList.add('running');
    $('timer').hidden = false; $('heroHint').hidden = true; $('heroToday').hidden = true;
    $('punchInner').textContent = 'יציאה';
    $('punchBtn').setAttribute('aria-label', 'יציאה');
    const startD = new Date(active.start);
    const update = () => {
      const diff = Math.max(0, Date.now() - active.start);
      if (diff >= autoCloseMs()) { clearInterval(tick); tick = null; autoCloseActive(active); return; }
      const h = Math.floor(diff / 3600000), m = Math.floor((diff % 3600000) / 60000), s = Math.floor((diff % 60000) / 1000);
      $('timerVal').textContent = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
      $('editStart').textContent = `התחלת ב־${hhmm(startD)} · הקש לשינוי`;
    };
    update(); clearInterval(tick); tick = setInterval(update, 1000);
  } else {
    hero.classList.remove('running');
    $('timer').hidden = true; $('punchInner').textContent = 'כניסה';
    $('punchBtn').setAttribute('aria-label', 'כניסה');
    clearInterval(tick); tick = null;
    const mins = todayMinutes();
    if (mins > 0) { $('heroHint').hidden = true; $('heroToday').hidden = false; $('heroToday').textContent = `היום נרשמו ${fmtHours(mins)} שעות · ${todayCount()} רישומים`; }
    else { $('heroToday').hidden = true; $('heroHint').hidden = false; }
  }
}

function punch() {
  const active = getActive();
  if (active) {
    const startD = new Date(active.start), endD = new Date();
    if (endD - startD < MIN_SHIFT_MS) { // accidental double-tap — discard instead of logging a 0-min shift
      setActive(null); renderHero();
      toast('המשמרת קצרה מדי ולא נשמרה · הקש “כניסה” כשמתחילים באמת');
      return;
    }
    const breakMin = suggestedBreakMinutes(rawShiftMinutes(hhmm(startD), hhmm(endD)), store.settings);
    // shiftStart records WHICH shift this entry closed. The reminder worker
    // watches settings.activeShift, which is only a mirror of the open shift
    // and can go stale; this lets it ask the entries — the authoritative
    // record — whether that shift was already clocked out, without having to
    // reconstruct the answer from a date and a timezone.
    const entry = { type: 'work', date: toISO(startD), jobId: active.jobId || filterJobId(), start: hhmm(startD), end: hhmm(endD), breakMin, rate: '', note: '', shiftStart: active.start };
    // Add the entry BEFORE clearing the active shift: clearing it fires a
    // synchronous change event that re-checks the daily reminder, and if the
    // entry didn't exist yet at that instant, it would look like "nothing
    // logged, not clocked in" and fire a false "you forgot to log hours" alert
    // right at clock-out.
    const created = store.addEntry(entry);
    if (!created) {
      // Daily cap reached (2 work shifts already logged today) — keep the
      // active shift running rather than discard the worked time; the user
      // must edit/delete an existing entry for today before clocking out.
      toast('כבר יש 2 משמרות רשומות היום — לא ניתן להוסיף עוד. ערכו/מחקו רישום קיים כדי לצאת.');
      return;
    }
    lastCreatedId = created.id;
    focusDate(startD);
    setActive(null);
    haptic('medium'); // clocking in and out should feel physical on a phone
    renderMonth(); renderHero();
    toast(`נשמר · ${fmtHours(workedMinutes(entry))} שעות · הקש על הרישום לעריכה`);
  } else {
    setActive({ start: Date.now(), jobId: filterJobId() });
    haptic('medium');
    renderHero();
  }
}

function openStartEdit() {
  const active = getActive();
  if (!active) return;
  openTimePicker({
    title: 'מתי התחלת?', value: hhmm(new Date(active.start)),
    onConfirm: (v) => {
      const [h, m] = v.split(':').map(Number);
      const d = new Date(active.start); d.setHours(h, m, 0, 0);
      setActive({ start: d.getTime(), jobId: active.jobId || '' }); renderHero();
    },
  });
}

// ------------------------------------------------------------------ month + stats
// What the reports page covers: one pay month — which, when the employer
// closes the month on the 25th, is the 26th to the 25th (settings.monthEndDay,
// see monthRange) — or a range of dates the user picked. The "עוד" page is
// always the month.
function endDay() { return monthEndDayOf(store.settings); }
function viewScope() { return viewRange ? rangeScope(store.settings, viewRange.from, viewRange.to) : monthScope(store.settings, viewYear, viewMonth); }
// Bring a date on screen: the month view moves to the pay month it's paid in,
// and a range that doesn't hold it gives way to that month.
function focusDate(date) {
  const iso = typeof date === 'string' ? date : toISO(date);
  if (viewRange && (iso < viewRange.from || iso > viewRange.to)) viewRange = null;
  ({ y: viewYear, m: viewMonth } = monthOf(parseDate(iso), endDay()));
}
// The month whose pay today's work goes into — on the 27th, with a close on
// the 25th, that's already next month.
function focusToday() { ({ y: viewYear, m: viewMonth } = monthOf(new Date(), endDay())); }
// The view follows the closing day: when it changes (here, or from another
// device), the page re-centres on the month today belongs to.
let knownEndDay = null;
function syncEndDay() {
  const d = endDay();
  if (d === knownEndDay) return;
  knownEndDay = d;
  focusToday();
  renderMonth();
}
const dayCount = (n) => (n === 1 ? 'יום אחד' : `${n} ימים`);
// "1.12 – 15.12" — the year only where it isn't this year's, or the range spans two.
function rangeTitle(r) {
  const cy = String(new Date().getFullYear());
  const yr = r.from.slice(0, 4) !== r.to.slice(0, 4) || r.from.slice(0, 4) !== cy;
  return r.from === r.to ? dotDate(r.from, yr) : `${dotDate(r.from, yr)} – ${dotDate(r.to, yr)}`;
}
// The month's dates under its name, when they aren't simply the 1st to the last.
function monthSubline() {
  if (!endDay()) return '';
  const r = monthRange(viewYear, viewMonth, endDay());
  return `${dotDate(r.from)} – ${dotDate(r.to)}`;
}
function renderMonth() {
  const t = `${MONTHS[viewMonth]} ${viewYear}`;
  const sub = monthSubline();
  const setSub = (el, text) => { if (el) { el.textContent = text; el.hidden = !text; } };
  if (viewRange) {
    $('monthName').textContent = rangeTitle(viewRange);
    setSub($('monthSub'), `טווח · ${dayCount(daysInRange(viewRange))}`);
  } else {
    $('monthName').textContent = t;
    setSub($('monthSub'), sub);
  }
  const rb = $('rangeBtn');
  if (rb) {
    rb.classList.toggle('on', !!viewRange);
    rb.innerHTML = svg(viewRange ? 'x' : 'calendar');
    rb.setAttribute('aria-label', viewRange ? 'חזרה לתצוגה חודשית' : 'טווח תאריכים');
  }
  $('prevMonth').setAttribute('aria-label', viewRange ? 'הטווח הקודם' : 'החודש הקודם');
  $('nextMonth').setAttribute('aria-label', viewRange ? 'הטווח הבא' : 'החודש הבא');
  const mo = $('moMonthName'); if (mo) mo.textContent = t;
  setSub($('moMonthSub'), sub);
}
function shiftMonth(delta) {
  if (selectMode) exitSelectMode(); // don't carry a stale selection across months
  viewMonth += delta;
  if (viewMonth < 0) { viewMonth = 11; viewYear--; }
  if (viewMonth > 11) { viewMonth = 0; viewYear++; }
  renderMonth(); renderAll(); renderMore();
}
// The arrows step a range by itself: whole calendar months by months (so
// "November" steps to "December", not 30 days on), anything else by its length.
function shiftRange(delta) {
  if (selectMode) exitSelectMode();
  const f = parseDate(viewRange.from), t = parseDate(viewRange.to);
  const lastOfTo = new Date(t.getFullYear(), t.getMonth() + 1, 0, 12).getDate();
  if (f.getDate() === 1 && t.getDate() === lastOfTo) {
    const months = (t.getFullYear() - f.getFullYear()) * 12 + t.getMonth() - f.getMonth() + 1;
    const nf = new Date(f.getFullYear(), f.getMonth() + delta * months, 1, 12);
    viewRange = { from: toISO(nf), to: toISO(new Date(nf.getFullYear(), nf.getMonth() + months, 0, 12)) };
  } else {
    const n = daysInRange(viewRange) * delta;
    const nf = new Date(f); nf.setDate(f.getDate() + n);
    const nt = new Date(t); nt.setDate(t.getDate() + n);
    viewRange = { from: toISO(nf), to: toISO(nt) };
  }
  renderMonth(); renderAll();
}
function shiftReports(delta) { if (viewRange) shiftRange(delta); else shiftMonth(delta); }
// Workplaces: the main one — every entry not assigned elsewhere, paid at
// settings.rate, named settings.mainJobName — and any additional ones
// (settings.jobs, each with its own rate). An entry whose additional
// workplace was deleted is back at the main one, as rateOf() already pays it.
const MAIN_JOB = '__main'; // jobFilter value for the main workplace
function mainJobName() { return String(store.settings.mainJobName || '').trim(); }
function mainJobShort() { return mainJobName() || 'ראשי'; }
function entryJob(e) { return e.jobId && jobsList().some((j) => j.id === e.jobId) ? e.jobId : ''; }
function jobFilteredEntries() {
  if (!jobFilter) return store.entries;
  if (jobFilter === MAIN_JOB) return store.entries.filter((e) => !entryJob(e));
  return store.entries.filter((e) => (e.jobId || '') === jobFilter);
}
// The workplace a new entry or shift goes to while a filter is on.
function filterJobId() { return jobFilter && jobFilter !== MAIN_JOB ? jobFilter : ''; }
// The reports page's entries: the month's, or the picked range's.
function scopeEntries() { const sc = viewScope(); return jobFilteredEntries().filter((e) => inRange(e, sc)).sort((a, b) => b.date.localeCompare(a.date) || (b.start || '').localeCompare(a.start || '')); }
// "בדצמבר" / "בטווח הזה" — for the report's sentences.
function scopeIn() { return viewRange ? 'בטווח הזה' : `ב${MONTHS[viewMonth]}`; }
function effRate(e) { return rateOf(e, store.settings); }
function jobsList() { return Array.isArray(store.settings.jobs) ? store.settings.jobs : []; }
function jobName(id) { const j = jobsList().find((x) => x.id === id); return j ? j.name : ''; }

function currentWeekMinutes() {
  const wk = weekStartISO(new Date());
  return jobFilteredEntries().reduce((s, e) => (isWork(e) && weekStartISO(parseDate(e.date)) === wk ? s + workedMinutes(e) : s), 0);
}
// "+2:15" / "−1:40" — a signed hour label for a goal comparison.
function fmtDiff(mins) { return `<bdi dir="ltr">${mins < 0 ? '−' : '+'}${fmtHours(Math.abs(mins))}</bdi>`; }

// Hours expected per *scheduled* workday, derived from the weekly goal and
// how many weekdays are actually worked (settings.offDays) — e.g. 44h/week
// over a Sun–Thu schedule (5 workdays, Fri/Sat off) is 8:48/day, not 44/7.
// This is the same "תקן שעות" math a real payslip uses, and — critically —
// it's what makes a week split across a month boundary compare fairly: a
// single weekday is judged against one real day's target, not an arbitrary
// slice of a 7-day week that includes days you never work anyway. Without
// this, a boundary week could show a false "surplus" for a single day that's
// actually a shortfall, just because the old math compared it to 1/7 of the
// full week instead of 1/5 (or however many days you actually work).
// The rate and the work-day test both live in workdays.js, shared with the
// payroll math, so the report and the payslip always agree on them.
function dailyHourTarget() { return dailyHourTargetOf(store.settings); }
function isScheduledWorkday(date) { return isWorkday(date, store.settings); }

// Groups `entries` (already scoped, via scopeEntries()) by
// ISO week and compares each week's actual hours to what was expected —
// counting only the week's *scheduled workdays* that fall inside the scope `sc`,
// each judged at the real daily rate (see dailyHourTarget). Summing every
// week's diffMins this way is mathematically identical to comparing the
// month's total hours against one combined monthly target — no separate
// monthly-only calculation needed, and no boundary-week distortion.
function weeklyGoalBreakdown(entries, sc) {
  // Under a monthly ceiling, every week's goal shrinks by the same share,
  // so the weeks still add up to the month's target.
  const daily = dailyHourTarget() * (sc.month ? monthQuota(store.settings, sc.y, sc.m).factor : 1);
  const weeks = new Map();
  const weekDays = new Map();
  const excused = new Map(); // week → vacation/sick dates on work days
  entries.forEach((e) => {
    if (!isWork(e)) {
      // Excused, not missing: a vacation or sick work day comes off that
      // week's goal — the same credit the monthly target and payroll give.
      if (!isScheduledWorkday(parseDate(e.date))) return;
      const wk = weekStartISO(parseDate(e.date));
      if (!excused.has(wk)) excused.set(wk, new Set());
      excused.get(wk).add(e.date);
      return;
    }
    const wk = weekStartISO(parseDate(e.date));
    weeks.set(wk, (weeks.get(wk) || 0) + workedMinutes(e));
    if (!weekDays.has(wk)) weekDays.set(wk, new Set());
    weekDays.get(wk).add(e.date);
  });
  return [...weeks.entries()].filter(([, mins]) => mins > 0).sort((a, b) => a[0].localeCompare(b[0])).map(([wk, mins]) => {
    let scheduledDaysInMonth = 0, outsideMonth = false;
    const start = parseDate(wk);
    for (let i = 0; i < 7; i++) {
      const d = new Date(start); d.setDate(start.getDate() + i);
      const iso = toISO(d);
      if (iso < sc.from || iso > sc.to) { outsideMonth = true; continue; }
      if (isScheduledWorkday(d)) scheduledDaysInMonth++;
    }
    const hasGoal = daily > 0;
    const exc = excused.has(wk) ? excused.get(wk).size : 0;
    const goalMins = hasGoal ? Math.round(daily * 60 * Math.max(0, scheduledDaysInMonth - exc)) : 0;
    const diffMins = hasGoal ? mins - goalMins : 0;
    const days = weekDays.get(wk) ? weekDays.get(wk).size : 0;
    // A week the month boundary cuts through is judged only on its days
    // inside this month — say so, or a short goal looks like a mistake. (A
    // holiday week is short too, but that's not "partial": the goal is whole.)
    const partial = outsideMonth;
    return { wk, mins, days, scheduledDaysInMonth, partial, hasGoal, goalMins, diffMins };
  });
}

// ------------------------------------------------------------------ month report
// Everything about the viewed month, in one card: three headline numbers,
// then one of three tabs — the month at a glance, week by week, and days off.
const REPORT_TABS = ['overview', 'weeks', 'absence'];
function reportTab() { return REPORT_TABS.includes(uiPrefs.reportTab) ? uiPrefs.reportTab : 'overview'; }
function setReportTab(t) { if (!REPORT_TABS.includes(t)) return; setUiPref('reportTab', t); renderReport(scopeEntries()); }

// The month's numbers, computed once for the headline and every tab. Pay
// comes from grossFor()/travelFor() — the same source as the
// payslip on the "עוד" page — so the two can never disagree.
function monthFacts(entries) {
  let totalMin = 0;
  const workDays = new Set(), vac = new Set(), sick = new Set();
  entries.forEach((e) => {
    const t = entryType(e);
    if (t === 'vacation') { vac.add(e.date); return; }
    if (t === 'sick') { sick.add(e.date); return; }
    totalMin += workedMinutes(e); workDays.add(e.date);
  });
  const s = store.settings;
  const sc = viewScope();
  const g = grossFor(entries, s, sc);
  const tr = travelFor(entries, s, sc);
  const travel = tr.total;
  const totalPay = g.gross + travel;
  // A fixed salary over part of a month has no honest sum (g.estimable) —
  // the hours still show, the pay doesn't.
  const anyRate = g.estimable && ((Number(s.rate) || 0) > 0 || entries.some((e) => e.rate) || travel > 0 || totalPay > 0);
  return { sc, totalMin, workDays: workDays.size, vacDays: vac.size, sickDays: sick.size, g, travel, travelLeftOut: !!tr.monthlyLeftOut, totalPay, anyRate };
}

function renderStats(f) {
  $('statHours').textContent = fmtHours(f.totalMin);
  $('statDays').textContent = f.workDays;
  $('statPayCard').hidden = !f.anyRate;
  if (f.anyRate) $('statPay').textContent = fmtMoney(f.totalPay, store.settings.currency);
}

// The card can fold down to just the headline numbers; remembered per device.
function reportCollapsed() { return uiPrefs.reportCollapsed === true; }
function applyReportCollapse() {
  const c = reportCollapsed();
  $('reportCard').classList.toggle('collapsed', c);
  $('reportMore').hidden = c;
  const t = $('reportToggle');
  t.setAttribute('aria-expanded', String(!c));
  t.setAttribute('aria-label', c ? 'הצגת הפירוט' : 'הסתרת הפירוט');
  t.innerHTML = `<span>${c ? 'פירוט' : 'הסתרה'}</span>${svg('chevDown')}`;
}

function renderReport(entries) {
  const f = monthFacts(entries);
  renderStats(f);
  applyReportCollapse();
  const tab = reportTab();
  $('reportTabs').querySelectorAll('button[data-tab]').forEach((b) => {
    const on = b.dataset.tab === tab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  const body = $('reportBody');
  body.dataset.tab = tab;
  body.innerHTML = tab === 'weeks' ? reportWeeks(entries) : tab === 'absence' ? reportAbsence(entries) : reportOverview(entries, f);
}

const rpRow = (k, v, cls = '') => `<div class="rp-row${cls ? ' ' + cls : ''}"><span class="rp-k">${k}</span><span class="rp-v">${v}</span></div>`;

// A goal as a labelled bar: what's done, out of what, and what's left.
function goalBlock(title, caption, doneMin, goalMin) {
  const pct = goalMin > 0 ? Math.round((doneMin / goalMin) * 100) : 100;
  const remain = Math.max(0, goalMin - doneMin);
  const done = pct >= 100;
  return `<div class="rp-goal${done ? ' done' : ''}">
    <div class="rp-goal-top"><span class="rp-goal-title">${title}</span><span class="rp-goal-val"><b>${fmtHours(doneMin)}</b> / ${fmtHours(goalMin)} ש׳</span></div>
    ${caption ? `<div class="rp-goal-cap">${caption}</div>` : ''}
    <div class="rp-bar"><span style="width:${Math.min(100, pct)}%"></span></div>
    <div class="rp-goal-sub">${done ? `<span class="pos">היעד הושלם ✓</span>` : `<span>נותרו ${fmtHours(remain)} ש׳</span>`}<span>${pct}%</span></div>
  </div>`;
}

function reportOverview(entries, f) {
  if (!entries.length) return `<p class="rp-empty">אין עדיין רישומים ${scopeIn()}.</p>`;
  const s = store.settings, cur = s.currency;
  const parts = [];
  const sc = f.sc;

  // goals
  const goalW = Number(s.goalWeekHours) || 0;
  const today = new Date();
  const tISO = toISO(today);
  const isCurrent = !viewRange && tISO >= sc.from && tISO <= sc.to;
  const goals = [];
  const q = sc.month ? monthQuota(s, sc.y, sc.m) : rangeQuota(s, sc);
  let holidayNote = '';
  if (q.daily > 0) {
    // Vacation and sick days are excused, not missing: each one on a work day
    // takes a day off the target, the same way the payroll counts them.
    const excused = new Set(entries.filter((e) => !isWork(e) && isScheduledWorkday(parseDate(e.date))).map((e) => e.date)).size;
    const goalMin = Math.max(0, Math.round((q.hours - excused * q.daily * q.factor) * 60));
    const cap = `${q.workdays} ימי עבודה${q.capped ? ` · תקרה ${q.ceiling}` : ''}${excused ? ` · ${excused} חופשה/מחלה` : ''}`;
    goals.push(goalBlock(sc.month ? 'יעד חודשי' : 'יעד לטווח', cap, f.totalMin, goalMin));
    if (q.holidays.length) holidayNote = `<p class="rp-note">לא נספרים ביעד: ${q.holidays.map((h) => `${h.name} (${fmtDateShort(h.date)})`).join(', ')}.</p>`;
  }
  if (goalW > 0 && isCurrent) {
    // This week's goal, less any holiday in it — a Sukkot week asks for less.
    const start = parseDate(weekStartISO(today));
    let days = 0;
    for (let i = 0; i < 7; i++) { const d = new Date(start); d.setDate(start.getDate() + i); if (isScheduledWorkday(d)) days++; }
    goals.push(goalBlock('השבוע', weekLabel(weekStartISO(today)), currentWeekMinutes(), Math.round(days * dailyHourTarget() * 60)));
  }
  if (goals.length) parts.push(`<div class="rp-sec">${goals.join('')}${holidayNote}</div>`);

  // days
  const pill = (n, label, cls) => `<div class="rp-day ${cls}${n ? '' : ' zero'}"><b>${n}</b><span>${label}</span></div>`;
  parts.push(`<div class="rp-days">${pill(f.workDays, 'עבודה', 'work')}${pill(f.vacDays, 'חופשה', 'vac')}${pill(f.sickDays, 'מחלה', 'sick')}</div>`);

  // hours breakdown — the lines to hold against the payslip
  const p = payrollOf(s);
  const hrs = [];
  const h = (dec) => `${hoursLbl(dec)} ש׳`;
  hrs.push(rpRow('שעות עבודה', `${fmtHours(f.totalMin)} ש׳`));
  if (f.g.premiumHours) hrs.push(rpRow('מתוכן ב‑200%', h(f.g.premiumHours)));
  if (p.overtime && p.payMode !== 'global') {
    if (f.g.ot125) hrs.push(rpRow('מתוכן נוספות 125%', h(f.g.ot125)));
    if (f.g.ot150) hrs.push(rpRow('מתוכן נוספות 150%', h(f.g.ot150)));
  }
  if (f.g.sick.count) hrs.push(rpRow(`שעות מחלה מזוכות (${dayCount(f.g.sick.count)})`, h(f.g.sick.fullHours)));
  if (f.workDays > 1) hrs.push(rpRow('ממוצע ליום עבודה', `${fmtHours(Math.round(f.totalMin / f.workDays))} ש׳`));
  parts.push(`<div class="rp-list"><div class="rp-list-title">פירוט שעות</div>${hrs.join('')}</div>`);

  // pay breakdown — where the month's money comes from
  if (f.anyRate) {
    const global = payrollOf(s).payMode === 'global';
    const sickPay = global ? 0 : f.g.sick.pay;
    const base = f.g.gross - f.g.premium - sickPay;
    const pay = [];
    pay.push(rpRow(global ? 'משכורת קבועה' : 'שכר עבודה', fmtMoney(base, cur)));
    if (f.g.premium) pay.push(rpRow('תוספת 200%', `<bdi dir="ltr">+${fmtMoney(f.g.premium, cur)}</bdi>`, 'plus'));
    if (sickPay) pay.push(rpRow('דמי מחלה', `<bdi dir="ltr">+${fmtMoney(sickPay, cur)}</bdi>`, 'plus'));
    if (f.travel) pay.push(rpRow('נסיעות', `<bdi dir="ltr">+${fmtMoney(f.travel, cur)}</bdi>`, 'plus'));
    pay.push(rpRow('סה״כ ברוטו', fmtMoney(f.totalPay, cur), 'total'));
    parts.push(`<div class="rp-list"><div class="rp-list-title">${sc.month ? 'שכר החודש' : 'שכר בטווח'}</div>${pay.join('')}</div>`);
    if (f.travelLeftOut) parts.push(`<p class="rp-note">נסיעות בסכום חודשי קבוע נכללות רק בחודש שכר שלם, ולכן לא בטווח הזה.</p>`);
  } else if (!f.g.estimable) {
    parts.push(`<p class="rp-note">משכורת גלובלית מחושבת לחודש שכר שלם — בטווח חלקי מוצגות השעות בלבד.</p>`);
  }
  return parts.join('');
}

function reportWeeks(entries) {
  const rows = weeklyGoalBreakdown(entries, viewScope());
  if (!rows.length) return `<p class="rp-empty">אין עדיין שעות עבודה ${scopeIn()}.</p>`;
  const hasGoal = rows.some((r) => r.hasGoal);
  const scale = Math.max(1, ...rows.map((r) => Math.max(r.mins, r.goalMins)));
  const html = rows.map((r) => {
    const pct = r.hasGoal ? Math.min(100, Math.round((r.mins / Math.max(1, r.goalMins)) * 100)) : Math.round((r.mins / scale) * 100);
    const diff = r.hasGoal
      ? `<span class="rw-diff ${r.diffMins >= 0 ? 'pos' : 'neg'}">${fmtDiff(r.diffMins)} ${r.diffMins >= 0 ? 'מעל היעד' : 'מתחת ליעד'}</span>`
      : '';
    return `<div class="rw${r.hasGoal && r.diffMins >= 0 ? ' done' : ''}">
      <div class="rw-top"><span class="rw-name">${weekLabel(r.wk)}${r.partial ? '<small>חלקי</small>' : ''}</span><span class="rw-val"><b>${fmtHours(r.mins)}</b>${r.hasGoal ? ` / ${fmtHours(r.goalMins)}` : ''}</span></div>
      <div class="rp-bar"><span style="width:${pct}%"></span></div>
      <div class="rw-sub"><span>${r.days === 1 ? 'יום עבודה אחד' : `${r.days} ימי עבודה`}</span>${diff}</div>
    </div>`;
  }).join('');
  let foot = '';
  if (hasGoal) {
    const total = rows.reduce((acc, r) => acc + r.diffMins, 0);
    foot = `<div class="rp-list">${rpRow('סה״כ מול היעד', `<span class="${total >= 0 ? 'pos' : 'neg'}">${fmtDiff(total)} ש׳</span>`, 'total')}</div>
      <p class="rp-note">שבוע ש"חלקי" — רק הימים שלו ש${viewRange ? 'בתוך הטווח' : `בתוך ${MONTHS[viewMonth]}`} נספרים ביעד.</p>`;
  } else {
    foot = `<p class="rp-note">הגדירו יעד שבועי בהגדרות כדי לראות לכל שבוע אם עמדתם ביעד.</p>`;
  }
  return `<div class="rw-list">${html}</div>${foot}`;
}

function reportAbsence(entries) {
  const s = store.settings;
  // sickFor needs every entry, not the month's: an illness that began last
  // month carries its day count into this one.
  const sc = viewScope();
  const sick = sickFor(store.entries, s, sc);
  const vacDays = entries.filter((e) => entryType(e) === 'vacation').length;
  const vb = vacationBalance(store.entries, s, viewRange ? Number(sc.to.slice(0, 4)) : viewYear);
  const inScope = viewRange ? 'ימים בטווח' : 'ימים החודש';
  const anyRate = (Number(s.rate) || 0) > 0 || sick.pay > 0;

  const vacTile = `<div class="ab-tile vac">
    <div class="ab-head">${svg('vacation')}<span>חופשה</span></div>
    <div class="ab-big"><b>${vacDays}</b><span>${inScope}</span></div>
    <div class="ab-line"><span>השנה</span><b>${vb.entitled ? `${vb.used} מתוך ${vb.entitled}` : vb.used}</b></div>
    ${vb.entitled ? `<div class="ab-line"><span>יתרה</span><b class="pos">${vb.remaining}</b></div>` : ''}
    <button type="button" class="ab-add" id="markVacBtn">+ סימון חופשה</button>
  </div>`;
  const sickTile = `<div class="ab-tile sick">
    <div class="ab-head">${svg('sick')}<span>מחלה</span></div>
    <div class="ab-big"><b>${sick.count}</b><span>${inScope}</span></div>
    <div class="ab-line"><span>השנה</span><b>${vb.sick}</b></div>
    ${sick.count && anyRate ? `<div class="ab-line"><span>דמי מחלה</span><b>${fmtMoney(sick.pay, s.currency)}</b></div>` : ''}
    <button type="button" class="ab-add" id="markSickBtn">+ סימון מחלה</button>
  </div>`;

  let list = '';
  if (sick.count) {
    list = `<div class="rp-list"><div class="rp-list-title">ימי המחלה ${scopeIn()}</div>${sick.days.map((d) => {
      const dt = parseDate(d.date);
      const pct = d.factor === 0 ? 'ללא תשלום' : `${d.factor * 100}%`;
      return `<div class="sick-day"><span class="sick-date">${dt.getDate()} ב${MONTHS[dt.getMonth()]}</span><span class="sick-nth">יום ${d.dayInEpisode} למחלה</span><span class="sick-pct" data-f="${d.factor}">${pct}</span></div>`;
    }).join('')}</div>
    <p class="rp-note">לפי חוק דמי מחלה: היום הראשון ללא תשלום, השני והשלישי בחצי שכר, ומהיום הרביעי שכר מלא. ימים רצופים (גם עם ימי מנוחה באמצע) נספרים כמחלה אחת.</p>`;
  }
  return `<div class="ab-tiles">${vacTile}${sickTile}</div>${list}`;
}

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

function entryLayout() { return store.settings.entryLayout === 'compact' ? 'compact' : 'detailed'; }
function toggleEntryLayout() {
  expandedEntryId = null;
  closeSwipe();
  // Persisted like any other setting, so it survives a reload and follows the
  // account across devices rather than being a per-device preference.
  store.saveSettings({ entryLayout: entryLayout() === 'detailed' ? 'compact' : 'detailed' });
  updateEntryLayoutToggle();
}
function updateEntryLayoutToggle() {
  const btn = $('entryLayoutToggle'); if (!btn) return;
  const compact = entryLayout() === 'compact';
  btn.innerHTML = svg(compact ? 'rows' : 'grid'); // show the layout you'll switch TO
  btn.setAttribute('aria-label', compact ? 'תצוגה מפורטת' : 'תצוגה קומפקטית');
}

function renderEntries(entries) {
  const wrap = $('entries'), empty = $('emptyState'); wrap.innerHTML = '';
  if (!entries.length) { empty.hidden = false; $('listCount').textContent = ''; return; }
  empty.hidden = true; $('listCount').textContent = String(entries.length);
  if (entryLayout() === 'compact') { renderEntriesCompact(entries, wrap); return; }

  const groups = new Map();
  entries.forEach((e) => { if (!groups.has(e.date)) groups.set(e.date, []); groups.get(e.date).push(e); });

  for (const [date, list] of groups) {
    const d = parseDate(date);
    const dayMin = list.reduce((s, e) => s + workedMinutes(e), 0);
    const group = document.createElement('div');
    group.className = 'day-group';
    const daySelected = selectMode && list.every((e) => selectedIds.has(e.id));
    const daySelHtml = selectMode ? `<span class="sel-check day-sel${daySelected ? ' on' : ''}" data-date="${date}" aria-label="בחירת כל היום">${daySelected ? svg('check') : ''}</span>` : '';
    group.innerHTML = `<div class="day-head">${daySelHtml}<span class="dow">יום ${DOW[d.getDay()]}</span><span>${d.getDate()} ב${MONTHS[d.getMonth()]}</span>${dayMin > 0 ? `<span class="dtotal">${fmtHours(dayMin)} שעות</span>` : ''}</div>`;
    list.forEach((e) => {
      const sw = document.createElement('div'); sw.className = 'swipe-wrap'; sw.dataset.id = e.id;
      if (selectMode) sw.classList.add('select-mode');
      const del = document.createElement('button'); del.className = 'swipe-del'; del.type = 'button'; del.setAttribute('aria-label', 'מחיקה'); del.innerHTML = svg('trash');
      const card = document.createElement('div'); card.dataset.id = e.id;
      const t = entryType(e);
      const jn = e.jobId ? jobName(e.jobId) : '';
      if (t !== 'work') {
        card.className = `entry ${t === 'vacation' ? 'vac' : 'sick'}`;
        const off = jn ? `<span class="entry-job">${escapeHtml(jn)}</span>` : (e.note ? `<span class="note">${escapeHtml(e.note)}</span>` : 'יום מלא');
        card.innerHTML = `<div class="entry-badge">${svg(t)}</div><div class="entry-main"><span class="entry-range">${TYPE_LABEL[t]}</span><span class="entry-meta">${off}</span></div><span class="entry-edit">${svg('pencil')}</span>`;
      } else {
        const mins = workedMinutes(e), r = effRate(e), pay = entryPay(e, store.settings);
        const meta = [];
        if (payFactor(e) !== 1) meta.push(`<span class="pct-badge">${Math.round(payFactor(e) * 100)}%</span>`);
        if (jn) meta.push(`<span class="entry-job">${escapeHtml(jn)}</span>`);
        if (e.breakMin) meta.push(`הפסקה ${e.breakMin} דק׳`);
        if (e.note) meta.push(`<span class="note">${escapeHtml(e.note)}</span>`);
        card.className = 'entry';
        card.innerHTML = `<div class="entry-time"><span class="big">${fmtHours(mins)}</span><span class="unit">שעות</span></div><div class="entry-main"><span class="entry-range">${e.start} – ${e.end}</span><span class="entry-meta">${meta.join(' · ') || '&nbsp;'}</span></div>${r ? `<span class="entry-pay">${fmtMoney(pay, store.settings.currency)}</span>` : `<span class="entry-edit">${svg('pencil')}</span>`}`;
      }
      if (selectMode) {
        const selected = selectedIds.has(e.id);
        card.classList.toggle('selected', selected);
        const chk = document.createElement('span'); chk.className = `sel-check entry-sel${selected ? ' on' : ''}`; chk.innerHTML = selected ? svg('check') : '';
        sw.appendChild(chk);
      } else {
        sw.appendChild(del);
      }
      sw.appendChild(card);
      group.appendChild(sw);
    });
    wrap.appendChild(group);
  }
  if (lastCreatedId) {
    const el = wrap.querySelector(`.entry[data-id="${lastCreatedId}"]`);
    if (el) { el.classList.add('flash'); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
    lastCreatedId = null;
  }
}

// The detail body of an expanded tile — rendered for every tile up front
// (CSS keeps it hidden until .open) so expanding is a pure class toggle and
// can animate, instead of re-rendering the grid on every tap.
function tileDetail(e) {
  const t = entryType(e);
  const d = parseDate(e.date);
  const rows = [];
  const row = (k, v, cls = '') => rows.push(`<div class="etile-row"><span class="k">${k}</span><span class="v${cls ? ' ' + cls : ''}">${v}</span></div>`);
  row('תאריך', `יום ${DOW[d.getDay()]}, ${d.getDate()} ב${MONTHS[d.getMonth()]}`);
  if (t === 'work') {
    row('שעות', `${e.start} – ${e.end}`);
    if (e.breakMin) row('הפסקה', `${e.breakMin} דק׳`);
    const mins = workedMinutes(e), r = effRate(e);
    row('סה״כ', `${fmtHours(mins)} שעות`);
    if (payFactor(e) !== 1) row('אחוז שכר', `${Math.round(payFactor(e) * 100)}%`);
    if (r) {
      row('תעריף', `${fmtMoney(r, store.settings.currency)} לשעה`);
      row('שכר', fmtMoney(entryPay(e, store.settings), store.settings.currency));
    }
  } else {
    row('סוג', TYPE_LABEL[t]);
    if (t === 'sick') {
      const r = effRate(e), h = Number(payrollOf(store.settings).sickDayHours) || 0;
      if (h) row('שעות מזוכות', `${fmtHours(h * 60)} שעות`);
      if (r && h) row('שכר', fmtMoney(h * r, store.settings.currency));
    }
  }
  if (e.jobId) { const jn = jobName(e.jobId); if (jn) row('מקום עבודה', escapeHtml(jn)); }
  if (e.note) row('הערה', escapeHtml(e.note), 'note');
  return `<div class="etile-detail">
    <div class="etile-rows">${rows.join('')}</div>
    <div class="etile-actions">
      <button type="button" class="etile-act" data-eact="edit">${svg('pencil')} עריכה</button>
      <button type="button" class="etile-act danger" data-eact="del">${svg('trash')} מחיקה</button>
    </div>
  </div>`;
}

// Compact layout: a flat grid of square tiles, each carrying its own date —
// so unlike the detailed layout there are no day-group headers to repeat.
function renderEntriesCompact(entries, wrap) {
  const grid = document.createElement('div');
  grid.className = 'entry-grid';
  entries.forEach((e) => {
    const t = entryType(e);
    const d = parseDate(e.date);
    const tile = document.createElement('div');
    tile.className = `etile${t === 'work' ? '' : t === 'vacation' ? ' vac' : ' sick'}`;
    tile.dataset.id = e.id;
    const dateLabel = `${d.getDate()}/${d.getMonth() + 1} · ${DOW_SHORT[d.getDay()]}׳`;
    let face;
    if (t === 'work') {
      const mins = workedMinutes(e), r = effRate(e);
      face = `${payFactor(e) !== 1 ? `<span class="pct-badge etile-pct">${Math.round(payFactor(e) * 100)}%</span>` : ''}<span class="etile-date">${dateLabel}</span>
        <span class="etile-hours">${fmtHours(mins)}</span>
        ${r ? `<span class="etile-pay">${fmtMoney(entryPay(e, store.settings), store.settings.currency)}</span>` : ''}`;
    } else {
      face = `<span class="etile-date">${dateLabel}</span>
        <span class="etile-ic">${svg(t)}</span>
        <span class="etile-label">${TYPE_LABEL[t]}</span>`;
    }
    tile.innerHTML = `<div class="etile-face">${face}</div>${tileDetail(e)}`;
    if (selectMode) {
      const selected = selectedIds.has(e.id);
      tile.classList.toggle('selected', selected);
      tile.insertAdjacentHTML('afterbegin', `<span class="sel-check${selected ? ' on' : ''}">${selected ? svg('check') : ''}</span>`);
    } else if (e.id === expandedEntryId) {
      tile.classList.add('open');
    }
    grid.appendChild(tile);
  });
  wrap.appendChild(grid);
  if (lastCreatedId) {
    const el = grid.querySelector(`.etile[data-id="${lastCreatedId}"]`);
    if (el) { el.classList.add('flash'); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
    lastCreatedId = null;
  }
}

// Expand one tile (collapsing any other) by class toggle only — see tileDetail.
function toggleEntryExpand(id) {
  const grid = $('entries').querySelector('.entry-grid');
  if (!grid) return;
  expandedEntryId = expandedEntryId === id ? null : id;
  grid.querySelectorAll('.etile.open').forEach((t) => { if (t.dataset.id !== expandedEntryId) t.classList.remove('open'); });
  if (expandedEntryId) {
    const tile = grid.querySelector(`.etile[data-id="${CSS.escape(expandedEntryId)}"]`);
    if (tile) tile.classList.add('open');
  }
}

function renderAll() { const e = scopeEntries(); renderReport(e); renderEntries(e); }

// ------------------------------------------------------------------ bulk selection / delete
function updateSelectBar() {
  $('selectBar').hidden = !selectMode;
  $('bottomNav').hidden = selectMode;
  $('selectCount').textContent = `${selectedIds.size} נבחרו`;
  $('selectDeleteBtn').disabled = selectedIds.size === 0;
  $('selectModeBtn').classList.toggle('on', selectMode);
  $('addBtn').hidden = selectMode;
}
function enterSelectMode() { selectMode = true; selectedIds.clear(); renderAll(); updateSelectBar(); syncBack(); }
function exitSelectMode() { selectMode = false; selectedIds.clear(); closeSwipe(); renderAll(); updateSelectBar(); syncBack(); }
function toggleEntrySelection(id) {
  if (selectedIds.has(id)) selectedIds.delete(id); else selectedIds.add(id);
  renderAll(); updateSelectBar();
}
function toggleDaySelection(date) {
  const ids = scopeEntries().filter((e) => e.date === date).map((e) => e.id);
  const allSelected = ids.length > 0 && ids.every((id) => selectedIds.has(id));
  ids.forEach((id) => { if (allSelected) selectedIds.delete(id); else selectedIds.add(id); });
  renderAll(); updateSelectBar();
}
async function deleteSelectedEntries() {
  const n = selectedIds.size;
  if (!n) return;
  const ok = await showConfirm({ title: `למחוק ${n} רישומים?`, message: 'לא ניתן לשחזר לאחר המחיקה.', confirmText: 'מחיקה', danger: true, icon: 'trash' });
  if (!ok) return;
  store.deleteEntries([...selectedIds]);
  if (autoCloseId && selectedIds.has(autoCloseId)) clearAutoCloseFlag(autoCloseId);
  toast(`${n} רישומים נמחקו`);
  exitSelectMode();
}

// ------------------------------------------------------------------ sheets
// ------------------------------------------------------------------ sheets & back stack
// Which sheets need an unsaved-changes prompt before closing, and how each
// one closes. Declared here rather than inside bind() so the backdrop tap,
// the drag-to-dismiss gesture and the back gesture all consult the same
// table — a sheet with unsaved changes then prompts identically however you
// try to leave it. (Function declarations hoist, so referring to handlers
// defined further down is fine.)
const SHEET_GUARDS = {
  entrySheet: { isDirty, tryClose: tryCloseEntry },
  settingsSheet: { isDirty: isSettingsDirty, tryClose: tryCloseSettings },
  payrollSheet: { isDirty: isPayrollDirty, tryClose: tryClosePayroll },
  jobSheet: { isDirty: isJobDirty, tryClose: tryCloseJob },
  noteSheet: { isDirty: isNoteDirty, tryClose: tryCloseNote },
  catSheet: { isDirty: isCatDirty, tryClose: tryCloseCat },
};
// Read-only / action sheets: nothing can be lost, so they close directly.
const DIRECT_CLOSE_SHEETS = ['exportSheet', 'noteViewSheet', 'catManageSheet', 'vacQuickSheet', 'rangeSheet'];

// Open sheets form a back stack so a back gesture closes the top one instead
// of leaving the app — the difference between a web page and an app, and the
// most jarring thing about a WebView that doesn't handle it. Rather than
// mapping each layer to its own history entry and unwinding them, we keep ONE
// sentinel entry in place while anything is open: a back press consumes it,
// we close one layer, and re-arm if more remain. Nothing open and not on Home
// goes Home first; from Home, back leaves as usual.
const backStack = [];
let backArmed = false;
let suppressPop = false; // set while we consume our own sentinel, see disarmBack

// Everything handleBack() can act on, so the sentinel is armed exactly when a
// back press has something to do — and absent when it doesn't, which is what
// makes back leave the app on the first press from Home.
function needsBack() {
  return backStack.length > 0 || isOverlayOpen() || selectMode || currentView !== 'viewHome';
}
function armBack() {
  if (backArmed) return;
  try { history.pushState({ wl: 1 }, ''); backArmed = true; } catch {}
}
// Give the sentinel back when the last layer closes through its own button,
// so a later back press leaves the app on the first press rather than being
// swallowed by a stale entry.
function disarmBack() {
  if (!backArmed) return;
  backArmed = false;
  suppressPop = true;
  try { history.back(); } catch { suppressPop = false; }
}
// The history sentinel is a browser mechanism; on Android the shell
// delivers a real back event, so none of this applies there.
function syncBack() { if (isNative()) return; if (needsBack()) armBack(); else disarmBack(); }
function pushLayer(id) { if (id && !backStack.includes(id)) backStack.push(id); syncBack(); }
function popLayer(id) { const i = backStack.lastIndexOf(id); if (i >= 0) backStack.splice(i, 1); syncBack(); }

function openSheet(s) { s.hidden = false; pushLayer(s.id); }
function closeSheet(s) { s.hidden = true; popLayer(s.id); }

// One back press. Returns false only when the app should actually exit.
function handleBack() {
  if (dismissTopOverlay()) return true;          // picker / confirm dialog first
  const id = backStack[backStack.length - 1];
  if (id) {
    const g = SHEET_GUARDS[id];
    // A guarded close may prompt and leave the sheet open — that's fine, the
    // sentinel is re-armed either way, so the next back press asks again.
    if (g) g.tryClose(); else if ($(id)) closeSheet($(id));
    return true;
  }
  if (selectMode) { exitSelectMode(); return true; }
  if (currentView !== 'viewHome') { switchView('viewHome'); return true; }
  return false;
}

function initBackHandling() {
  setOverlayChangeHandler(syncBack); // pickers/dialogs aren't in the stack; they still arm it
  // Android hands us the back press directly — no history juggling needed.
  if (onBackButton(handleBack)) return;
  window.addEventListener('popstate', () => {
    if (suppressPop) { suppressPop = false; return; } // our own disarm, not a user press
    backArmed = false;           // the entry we pushed was just consumed
    // If nothing was open the sentinel was never armed, so this is a real
    // navigation that has already happened — nothing to allow or prevent.
    // Re-arm only if a layer is still showing; re-arming when the last one
    // just closed would swallow the next back press.
    if (handleBack() && needsBack()) armBack();
  });
}

// ------------------------------------------------------------------ drag-to-dismiss
// Touch-drag a bottom sheet downward to close it. Activates only on a downward
// gesture that starts from the handle/header, or from the body when it's already
// scrolled to the top — so inner scrolling and the time wheels are never hijacked.
const SHEET_BG = 'rgba(4,32,29,.55)';
function enableSheetDrag(backdrop, cfg) {
  const sheet = backdrop.querySelector('.sheet');
  if (!sheet) return;
  let startY = 0, lastY = 0, lastT = 0, dy = 0, tracking = false, active = false, fromTop = false, startScroll = 0;
  const reset = () => { sheet.style.transition = ''; sheet.style.transform = ''; backdrop.style.transition = ''; backdrop.style.background = ''; };

  sheet.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { tracking = false; return; }
    const t = e.touches[0];
    startY = lastY = t.clientY; lastT = e.timeStamp; dy = 0; active = false;
    startScroll = sheet.scrollTop;
    fromTop = !!e.target.closest('.sheet-handle, .sheet-head');
    // never start a dismiss from a wheel, horizontal scroller or text field
    const blocked = !fromTop && !!e.target.closest('.wheels, .wheel, input, textarea, .job-filter, .chips');
    tracking = !blocked;
  }, { passive: true });

  sheet.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    const t = e.touches[0];
    dy = t.clientY - startY;
    if (!active) {
      if (dy > 6 && (fromTop || startScroll <= 0)) { active = true; sheet.style.transition = 'none'; }
      else if (dy < -2 || startScroll > 0) { tracking = false; return; }
      else return;
    }
    if (dy <= 0) { sheet.style.transform = ''; backdrop.style.background = SHEET_BG; }
    else {
      e.preventDefault();
      sheet.style.transform = `translateY(${dy}px)`;
      backdrop.style.background = `rgba(4,32,29,${Math.max(0, 0.55 - dy / 700).toFixed(3)})`;
    }
    lastY = t.clientY; lastT = e.timeStamp;
  }, { passive: false });

  const finish = (e) => {
    if (!tracking) return; tracking = false;
    if (!active) return; active = false;
    const ct = e.changedTouches && e.changedTouches[0];
    const endY = ct ? ct.clientY : lastY;
    const total = endY - startY;
    const vel = (endY - lastY) / Math.max(1, e.timeStamp - lastT); // px/ms, last segment
    const h = sheet.getBoundingClientRect().height || 400;
    if (total > Math.min(150, h * 0.28) || (vel > 0.5 && total > 40)) dismissSheet(backdrop, sheet, cfg, reset);
    else { sheet.style.transition = ''; sheet.style.transform = ''; backdrop.style.background = SHEET_BG; requestAnimationFrame(() => { backdrop.style.background = ''; }); }
  };
  sheet.addEventListener('touchend', finish);
  sheet.addEventListener('touchcancel', finish);
}
function dismissSheet(backdrop, sheet, cfg, reset) {
  if (cfg.guard && cfg.guard()) { reset(); cfg.guarded(); return; } // e.g. unsaved-changes prompt
  let done = false;
  const finishHide = () => { if (done) return; done = true; sheet.removeEventListener('transitionend', finishHide); cfg.hide(); reset(); };
  sheet.style.transition = 'transform .24s cubic-bezier(.32,.72,0,1)';
  sheet.style.transform = 'translateY(100%)';
  backdrop.style.transition = 'background .24s';
  backdrop.style.background = 'rgba(4,32,29,0)';
  sheet.addEventListener('transitionend', finishHide);
  setTimeout(finishHide, 320);
}

function setFormType(type) {
  formType = TYPE_LABEL[type] ? type : 'work';
  $('typeSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.type === formType));
  $('entryForm').classList.toggle('off-mode', formType !== 'work');
}

// field setters (hidden input + display text)
function setFDate(iso) { $('fDate').value = iso; $('fDateText').textContent = longDate(parseDate(iso)); }
function setFStart(v) { $('fStart').value = v; $('fStartText').textContent = v; }
function setFEnd(v) { $('fEnd').value = v; $('fEndText').textContent = v; }
function setFPayPct(pct) {
  const v = Number(pct) === 200 ? 200 : 100;
  $('fPayPct').value = String(v);
  $('payPctChips').querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.pct) === v));
  $('fPayPctNote').hidden = v === 100;
}
function setFBreak(min) {
  $('fBreak').value = String(min);
  $('breakChips').querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.min) === Number(min)));
}
// Re-suggest the break after a start/end time change, unless the user has
// already picked a break chip themselves this session (their choice wins).
function applyAutoBreak() {
  if (breakManuallySet) return;
  const raw = rawShiftMinutes($('fStart').value, $('fEnd').value);
  setFBreak(suggestedBreakMinutes(raw, store.settings));
}

function renderJobChips(sel) {
  const jobs = jobsList();
  $('jobField').hidden = jobs.length === 0;
  if (!jobs.length) { $('fJob').value = ''; return; }
  $('jobChips').innerHTML = `<button type="button" data-job="">${escapeHtml(mainJobShort())}</button>` +
    jobs.map((j) => `<button type="button" data-job="${j.id}">${escapeHtml(j.name)}</button>`).join('');
  setJobChip(sel || '');
}
function setJobChip(id) {
  $('fJob').value = id;
  $('jobChips').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.job === id));
}

function serializeForm() {
  return JSON.stringify([formType, $('fJob').value, $('fDate').value, $('fStart').value, $('fEnd').value, $('fBreak').value, $('fPayPct').value, $('fRate').value, $('fNote').value.trim()]);
}
function isDirty() { return serializeForm() !== formSnapshot; }

function openEntry(id = null) {
  editingId = id;
  breakManuallySet = false;
  const del = $('deleteEntry');
  if (id) {
    const e = store.entries.find((x) => x.id === id);
    if (!e) return;
    $('sheetTitle').textContent = 'עריכת רישום';
    setFDate(e.date); setFStart(e.start || '09:00'); setFEnd(e.end || '17:00'); setFBreak(e.breakMin || 0); setFPayPct(e.payPct || 100);
    $('fRate').value = e.rate ?? ''; $('fNote').value = e.note || '';
    renderJobChips(e.jobId || '');
    setFormType(entryType(e)); del.hidden = false;
  } else {
    $('sheetTitle').textContent = 'רישום חדש';
    setFDate(todayISO()); setFStart('09:00'); setFEnd('17:00');
    setFBreak(suggestedBreakMinutes(rawShiftMinutes('09:00', '17:00'), store.settings));
    setFPayPct(100);
    $('fRate').value = ''; $('fNote').value = '';
    renderJobChips(filterJobId());
    setFormType('work'); del.hidden = true;
  }
  setMore(false);
  updateCalc();
  formSnapshot = serializeForm();
  openSheet($('entrySheet'));
}

// Shared "discard unsaved changes?" prompt, reused by every editor sheet.
async function confirmDiscard() {
  return showConfirm({ title: 'לצאת בלי לשמור?', message: 'השינויים שביצעת לא יישמרו.', confirmText: 'צא בלי לשמור', danger: true, icon: 'alert' });
}
async function tryCloseEntry() {
  if (isDirty() && !(await confirmDiscard())) return;
  closeSheet($('entrySheet'));
}

function setMore(open) {
  moreOpen = open;
  $('moreBody').hidden = !open;
  $('moreToggle').setAttribute('aria-expanded', String(open));
}

function updateCalc() {
  const mins = workedMinutes({ start: $('fStart').value, end: $('fEnd').value, breakMin: Number($('fBreak').value) || 0 });
  $('calcHours').textContent = `${fmtHours(mins)} שעות`;
  const rate = rateOf({ rate: $('fRate').value === '' ? '' : Number($('fRate').value), jobId: $('fJob').value }, store.settings);
  const pct = Number($('fPayPct').value) || 100;
  $('calcPay').textContent = rate ? fmtMoney(decimalHours(mins) * rate * (pct / 100), store.settings.currency) + (pct !== 100 ? ` · ${pct}%` : '') : (pct !== 100 ? `${pct}%` : '');
  const note = $('fBreakNote');
  if (note) note.hidden = formType !== 'work' || rawShiftMinutes($('fStart').value, $('fEnd').value) < 360;
}

function submitEntry(ev) {
  ev.preventDefault();
  const date = $('fDate').value;
  if (!date) return;
  const jobId = $('fJob').value || '';
  let data;
  if (formType === 'work') {
    data = { type: 'work', date, jobId, start: $('fStart').value, end: $('fEnd').value, breakMin: Number($('fBreak').value) || 0, payPct: Number($('fPayPct').value) === 200 ? 200 : 100, rate: $('fRate').value === '' ? '' : Number($('fRate').value), note: $('fNote').value.trim() };
    if (!data.start || !data.end) { toast('נא לבחור שעת כניסה ויציאה'); return; }
    if (workedMinutes(data) === 0) { toast('משך המשמרת אפס · בדקו את שעות הכניסה והיציאה'); return; }
  } else {
    data = { type: formType, date, jobId, start: '', end: '', breakMin: 0, payPct: 100, rate: '', note: $('fNote').value.trim() };
  }
  if (editingId) {
    clearAutoCloseFlag(editingId); store.updateEntry(editingId, data); toast('הרישום עודכן');
  } else {
    const c = store.addEntry(data);
    if (!c) { toast('כבר יש 2 משמרות רשומות בתאריך זה — לא ניתן להוסיף עוד. ערכו/מחקו רישום קיים.'); return; }
    lastCreatedId = c.id; toast('הרישום נוסף');
  }
  focusDate(date);
  renderMonth(); renderAll(); renderMore();
  formSnapshot = serializeForm(); // mark clean so no unsaved prompt
  closeSheet($('entrySheet'));
}

async function deleteCurrentEntry() {
  if (!editingId) return;
  const ok = await showConfirm({ title: 'למחוק את הרישום?', message: 'לא ניתן לשחזר לאחר המחיקה.', confirmText: 'מחיקה', danger: true, icon: 'trash' });
  if (!ok) return;
  clearAutoCloseFlag(editingId);
  store.deleteEntry(editingId);
  formSnapshot = serializeForm();
  closeSheet($('entrySheet'));
  toast('הרישום נמחק');
}

async function deleteEntryById(id) {
  const ok = await showConfirm({ title: 'למחוק את הרישום?', message: 'לא ניתן לשחזר לאחר המחיקה.', confirmText: 'מחיקה', danger: true, icon: 'trash' });
  if (!ok) { closeSwipe(); return; }
  store.deleteEntry(id);
  toast('הרישום נמחק');
}

// ------------------------------------------------------------------ swipe-to-delete
// Slide a shift card sideways to reveal a red trash action on its left (RTL).
function closeSwipe(except) {
  document.querySelectorAll('.swipe-wrap.open').forEach((w) => { if (w !== except) { w.classList.remove('open'); const c = w.querySelector('.entry'); if (c) c.style.transform = ''; } });
}
const SWIPE_W = 76; // width of the revealed delete button
let swipe = null;   // active drag state
let swipeSuppressUntil = 0; // ignore the click that trails a real swipe
function onSwipeStart(ev) {
  if (selectMode) return; // selection mode replaces swipe-to-delete with tap-to-select
  const sw = ev.target.closest('.swipe-wrap');
  if (!sw || ev.target.closest('.swipe-del')) return;
  const t = ev.touches[0];
  swipe = { sw, card: sw.querySelector('.entry'), x0: t.clientX, y0: t.clientY, base: sw.classList.contains('open') ? SWIPE_W : 0, dx: 0, moved: false, axis: null };
}
function onSwipeMove(ev) {
  if (!swipe) return;
  const t = ev.touches[0];
  const dx = t.clientX - swipe.x0, dy = t.clientY - swipe.y0;
  if (!swipe.axis) { // lock the gesture axis on first meaningful movement
    if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
    swipe.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    if (swipe.axis === 'x') closeSwipe(swipe.sw);
  }
  if (swipe.axis !== 'x') return;
  ev.preventDefault(); // we own the horizontal gesture; stop vertical scroll
  swipe.moved = true;
  const t2 = Math.max(0, Math.min(SWIPE_W, swipe.base + dx)); // reveal only toward the left
  swipe.card.style.transition = 'none';
  swipe.card.style.transform = `translateX(${t2}px)`;
  swipe.dx = t2;
}
function onSwipeEnd() {
  if (!swipe) return;
  const s = swipe; swipe = null;
  if (!s.moved) return;
  s.card.style.transition = '';
  const open = s.dx > SWIPE_W / 2;
  s.card.style.transform = '';
  s.sw.classList.toggle('open', open);
  swipeSuppressUntil = Date.now() + 400;
}

// ------------------------------------------------------------------ settings
let settingsFormSnapshot = '';
// Only the fields deferred to the "שמירה" submit — theme/palette/reminder-toggle/
// reminder-time already save immediately on change, so closing the sheet never
// loses them.
function serializeSettingsForm() {
  return JSON.stringify({ n: $('sName').value, mj: $('sMainJob').value, r: $('sRate').value, g: $('sGoal').value, gw: $('sGoalWeek').value, sr: $('sShiftRemind').value, sm: $('sShiftMax').value, ab: $('sAutoBreak').value, od: [...offDaysPick].sort(), ho: $('sHolidaysOff').checked, me: monthEndFromForm() });
}
// Pay month: closes at the end of the calendar month, or on a fixed day
// (the stepper, 1–28). 25 is offered first — it's the common close.
let monthEndMode = 'cal'; // 'cal' | 'day'
function monthEndFromForm() { return monthEndMode === 'day' ? Number($('sMonthEnd').value) || 25 : 0; }
function renderMonthEnd() {
  $('sMonthMode').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === monthEndMode));
  $('sMonthEndRow').hidden = monthEndMode !== 'day';
  const d = monthEndFromForm();
  const { y, m } = monthOf(new Date(), d);
  const r = monthRange(y, m, d);
  $('sMonthNote').textContent = d
    ? `כך ${MONTHS[m]} הוא ${dotDate(r.from)} – ${dotDate(r.to)}: מה־${d + 1} השעות עוברות לחודש הבא, כמו בתלוש — בדוחות, בשכר, ביעד ובייצוא.`
    : 'כל חודש נספר מה־1 ועד סופו. אם במקום העבודה החודש נסגר ביום קבוע (למשל ב־25), בחרו "נסגר ביום קבוע".';
}
function isSettingsDirty() { return serializeSettingsForm() !== settingsFormSnapshot; }
// The "שכחתי לצאת" hours are edited with a −/+ stepper, backed by a hidden
// input (id) that holds the actual value; the visible number lives in #{id}Val.
function setStepper(id, val) { $(id).value = val; $(`${id}Val`).textContent = val; }
function renderOffDaysChips() {
  $('offDaysChips').querySelectorAll('button').forEach((b) => b.classList.toggle('on', offDaysPick.includes(Number(b.dataset.day))));
}
function openSettings() {
  const s = store.settings;
  $('sName').value = s.name || '';
  $('sMainJob').value = s.mainJobName || '';
  $('sRate').value = s.rate || 0;
  $('sGoal').value = s.goalHours || 0;
  $('sGoalWeek').value = s.goalWeekHours || 0;
  reminderPick = s.reminderTime || '18:00';
  $('sReminder').checked = !!s.reminder;
  $('sReminderTimeText').textContent = reminderPick;
  $('reminderTimeField').hidden = !s.reminder;
  setStepper('sShiftRemind', s.shiftRemindHours || 9);
  setStepper('sShiftMax', s.shiftMaxHours || 12);
  setStepper('sAutoBreak', s.autoBreakMin != null ? s.autoBreakMin : DEFAULT_AUTO_BREAK_MIN);
  offDaysPick = Array.isArray(s.offDays) ? [...s.offDays] : [];
  renderOffDaysChips();
  $('sHolidaysOff').checked = s.holidaysOff !== false;
  monthEndMode = monthEndDayOf(s) ? 'day' : 'cal';
  setStepper('sMonthEnd', monthEndDayOf(s) || 25);
  renderMonthEnd();
  renderPaletteRow();
  renderJobsList();
  renderSyncStatus();
  updateAccountUI();
  // Open exactly the groups that were open last time; first time round,
  // the one people come here for most — pay.
  const open = uiPrefs.settingsOpen && typeof uiPrefs.settingsOpen === 'object' ? uiPrefs.settingsOpen : { pay: true };
  $('settingsForm').querySelectorAll('details.set-group').forEach((d) => { d.open = !!open[d.dataset.group]; });
  settingsFormSnapshot = serializeSettingsForm();
  openSheet($('settingsSheet'));
  $('settingsSheet').querySelector('.sheet').scrollTop = 0;
}
async function tryCloseSettings() {
  if (isSettingsDirty() && !(await confirmDiscard())) return;
  closeSheet($('settingsSheet'));
}

// ------------------------------------------------------------------ workplaces / jobs
function renderJobFilter() {
  const jobs = jobsList();
  const html = jobs.length
    ? `<button class="${jobFilter === null ? 'on' : ''}" data-job="">הכל</button>` +
      `<button class="${jobFilter === MAIN_JOB ? 'on' : ''}" data-job="${MAIN_JOB}">${escapeHtml(mainJobShort())}</button>` +
      jobs.map((j) => `<button class="${jobFilter === j.id ? 'on' : ''}" data-job="${j.id}">${escapeHtml(j.name)}</button>`).join('')
    : '';
  ['jobFilterR', 'jobFilterM'].forEach((id) => { const el = $(id); if (el) { el.innerHTML = html; el.hidden = jobs.length === 0; } });
}
function setJobFilter(id) { if (selectMode) exitSelectMode(); jobFilter = id || null; renderJobFilter(); renderAll(); renderMore(); }

function renderJobsList() {
  const jobs = jobsList(), el = $('jobsList');
  el.innerHTML = jobs.length
    ? jobs.map((j) => `<div class="job-row" data-job="${j.id}"><span class="jn">${escapeHtml(j.name)}</span><span class="jr">₪${j.rate || 0}/שעה</span><span class="jedit">${svg('pencil')}</span></div>`).join('')
    : `<div class="jobs-empty">עובדים גם במקום נוסף? הוסיפו אותו עם שכר משלו, והרישומים והשכר יופרדו לפי מקום.</div>`;
}
let jobFormSnapshot = '';
function serializeJobForm() { return JSON.stringify({ n: $('jName').value, r: $('jRate').value }); }
function isJobDirty() { return serializeJobForm() !== jobFormSnapshot; }
function openJob(id) {
  editingJobId = id;
  const del = $('deleteJob');
  if (id) {
    const j = jobsList().find((x) => x.id === id);
    if (!j) return;
    $('jobSheetTitle').textContent = 'עריכת מקום';
    $('jName').value = j.name; $('jRate').value = j.rate ?? '';
    del.hidden = false;
  } else {
    $('jobSheetTitle').textContent = 'מקום עבודה נוסף';
    $('jobForm').reset();
    del.hidden = true;
  }
  jobFormSnapshot = serializeJobForm();
  openSheet($('jobSheet'));
}
async function tryCloseJob() {
  if (isJobDirty() && !(await confirmDiscard())) return;
  closeSheet($('jobSheet'));
}
function submitJob(ev) {
  ev.preventDefault();
  const name = $('jName').value.trim();
  if (!name) { toast('נא להזין שם'); return; }
  const rate = $('jRate').value === '' ? 0 : Number($('jRate').value) || 0;
  let jobs = jobsList().slice();
  if (editingJobId) jobs = jobs.map((j) => (j.id === editingJobId ? { ...j, name, rate } : j));
  else jobs.push({ id: uid(), name, rate });
  store.saveSettings({ jobs });
  jobFormSnapshot = serializeJobForm();
  closeSheet($('jobSheet'));
  renderJobsList(); renderJobFilter();
  toast('נשמר');
}
async function deleteCurrentJob() {
  if (!editingJobId) return;
  const ok = await showConfirm({ title: 'למחוק מקום עבודה?', message: `הרישומים שלו יישארו ויעברו ל${mainJobName() ? `־${mainJobName()}` : 'מקום העבודה הראשי'}.`, confirmText: 'מחיקה', danger: true, icon: 'trash' });
  if (!ok) return;
  const jobs = jobsList().filter((j) => j.id !== editingJobId);
  if (jobFilter === editingJobId) jobFilter = null;
  store.saveSettings({ jobs });
  jobFormSnapshot = serializeJobForm();
  closeSheet($('jobSheet'));
  renderJobsList(); renderJobFilter(); renderAll(); renderMore();
  toast('נמחק');
}
function renderPaletteRow() {
  const row = $('paletteRow');
  const cur = store.settings.palette || 'teal';
  row.innerHTML = Object.entries(PALETTES).map(([id, c]) =>
    `<button type="button" class="swatch ${id === cur ? 'on' : ''}" data-pal="${id}" aria-label="${id}" style="--sw-p:${c[0]};--sw-a:${c[2]}"></button>`
  ).join('');
}
function selectPalette(id) {
  store.saveSettings({ palette: id });
  applyTheme();
  renderPaletteRow();
}
let lastSyncState = null;
function renderSyncStatus() {
  const el = $('syncStatus'), btn = $('authBtn'), acc = $('settingsBtn');
  const setDot = (state) => { if (acc) { acc.classList.toggle('sync-pending', state === 'pending' || state === 'offline'); } };
  if (!store.cloudAvailable) { el.textContent = 'הנתונים נשמרים רק במכשיר הזה'; el.dataset.state = 'local'; btn.hidden = true; setDot('local'); return; }
  btn.hidden = false;
  $('deleteAcctField').hidden = !store.user;
  if (!store.user) { el.textContent = 'התחברו עם Google לסנכרון בין מכשירים'; el.dataset.state = 'local'; btn.textContent = 'התחברות'; btn.classList.remove('out'); setDot('local'); return; }
  btn.textContent = 'התנתקות';
  btn.classList.add('out');
  const who = store.user.email || store.user.name || 'מחובר';
  const state = store.syncState;
  el.dataset.state = state;
  el.textContent = {
    synced: `מסונכרן בענן · ${who}`,
    pending: 'מעלה שינויים לענן…',
    offline: 'אופליין — הנתונים שמורים במכשיר ויסונכרנו כשהחיבור יחזור',
  }[state] || `מסונכרן בענן · ${who}`;
  setDot(state);
  $('deleteAcctField').hidden = !store.user;
  // confirm only after genuinely reconnecting from offline — routine online
  // saves (pending→synced) stay silent.
  if (lastSyncState === 'offline' && state === 'synced') toast('הכל סונכרן לענן ✓');
  lastSyncState = state;
}

// signed-in indicator: show the user's avatar (with a synced ring) on the
// top-bar button, and toast once when a sign-in actually completes.
function updateAccountUI() {
  const btn = $('settingsBtn'), u = store.user;
  // The account card at the top of Settings — what the avatar button opens.
  const av = $('acctAvatar'), nm = $('acctName');
  if (av && nm) {
    if (u) {
      av.innerHTML = u.photo ? `<img src="${escapeHtml(u.photo)}" referrerpolicy="no-referrer" alt="">` : `<span>${escapeHtml((u.name || '?').trim().charAt(0) || '?')}</span>`;
      nm.textContent = u.name || u.email || 'מחובר';
    } else {
      av.innerHTML = svg('user');
      nm.textContent = store.cloudAvailable ? 'לא מחובר' : 'שמירה במכשיר';
    }
  }
  if (u) {
    btn.classList.add('synced');
    btn.setAttribute('aria-label', 'החשבון שלי — ' + (u.name || ''));
    btn.innerHTML = u.photo
      ? `<img class="avatar" src="${escapeHtml(u.photo)}" referrerpolicy="no-referrer" alt="">`
      : `<span class="avatar-initial">${escapeHtml((u.name || '?').trim().charAt(0) || '?')}</span>`;
    if (sessionStorage.getItem('wl_signin_pending')) {
      sessionStorage.removeItem('wl_signin_pending');
      toast(`מחובר כ${u.name} · הנתונים מסונכרנים ☁`);
    }
  } else {
    btn.classList.remove('synced');
    btn.setAttribute('aria-label', 'הגדרות');
    btn.innerHTML = svg('settings');
  }
}
// Read + sanitize the forgotten-clock-out hours: reminder in 1..23, auto-close
// in 2..24 and always strictly greater than the reminder.
function shiftHoursFromForm() {
  let remind = Math.round(Number($('sShiftRemind').value)) || 9;
  let max = Math.round(Number($('sShiftMax').value)) || 12;
  remind = Math.min(23, Math.max(1, remind));
  max = Math.min(24, Math.max(2, max));
  if (max <= remind) max = Math.min(24, remind + 1);
  return { shiftRemindHours: remind, shiftMaxHours: max };
}

function submitSettings(ev) {
  ev.preventDefault();
  store.saveSettings({
    name: $('sName').value.trim(), mainJobName: $('sMainJob').value.trim(), rate: Number($('sRate').value) || 0,
    goalHours: Number($('sGoal').value) || 0, goalWeekHours: Number($('sGoalWeek').value) || 0,
    reminder: $('sReminder').checked, reminderTime: reminderPick,
    offDays: [...offDaysPick].sort(), holidaysOff: $('sHolidaysOff').checked,
    monthEndDay: monthEndFromForm(),
    autoBreakMin: Math.min(120, Math.max(0, Math.round(Number($('sAutoBreak').value)) || 0)),
    ...shiftHoursFromForm(),
  });
  applyTheme();
  settingsFormSnapshot = serializeSettingsForm();
  closeSheet($('settingsSheet')); toast('ההגדרות נשמרו');
  renderJobFilter();
  reminderNotifiedFor = ''; refreshReminder();
}

// ------------------------------------------------------------------ daily reminder
// A local reminder: while the app is open, once the reminder time has passed and
// no hours were logged today, show an in-app banner (always) and a system
// notification (if permission was granted). No backend — works when the app is
// open in the foreground. On Android the same reminder is also held by the
// system as an alarm, so it arrives with the app closed; see rescheduleNative().
function reminderDue() {
  const s = store.settings;
  if (!s.reminder) return false;
  if (todayCount() > 0 || getActive()) return false; // already logged / clocked in
  const now = new Date();
  if (!isWorkday(now, s)) return false; // non-work weekday or a holiday
  const [h, m] = (s.reminderTime || '18:00').split(':').map(Number);
  return now.getHours() * 60 + now.getMinutes() >= (h || 0) * 60 + (m || 0);
}
// Notifications in an installed PWA must be shown by the service worker —
// `new Notification()` fails silently on mobile (and always on iOS).
function showLocalNotification(title, body, tag = 'wl-daily') {
  return notify({ title, body, tag });
}
function refreshReminder() {
  const banner = $('reminderBanner');
  if (!banner) return;
  const today = todayISO();
  const show = reminderDue() && reminderDismissedFor !== today;
  banner.hidden = !show;
  if (show && reminderNotifiedFor !== today) {
    reminderNotifiedFor = today;
    showLocalNotification('שעון עבודה', 'עוד לא רשמת שעות היום — הקש כדי להזין');
  }
}
// ---- note reminders on the web ----
// Android holds these as alarms; a browser can't, so while a tab is open the
// loop below checks each minute whether a note's reminder came due since the
// last check, and shows it then. Keys already shown are remembered so a
// re-check — or a second tick within the same minute — can't repeat one.
let lastNoteCheck = 0;
const notesNotified = new Set();
function refreshNoteReminders() {
  if (isNative()) return;
  const now = Date.now();
  const since = lastNoteCheck;
  lastNoteCheck = now;
  if (!since) return; // first tick only establishes the window
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  for (const n of dueNotes({ notes: store.notes, after: since, until: now })) {
    if (notesNotified.has(n.key)) continue;
    notesNotified.add(n.key);
    showLocalNotification(n.title, n.body, `wl-note-${n.id}`);
  }
}

function startReminderLoop() {
  const tick = () => { refreshReminder(); refreshNoteReminders(); };
  tick();
  setInterval(tick, 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
  if (isNative()) {
    // Nothing needs to be running for these to arrive: the system holds the
    // alarms, so they fire with the app closed and the phone offline.
    rescheduleNative();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) rescheduleNative(); });
  }
}

// ---- native scheduling ----
// The schedule is a function of the settings, the entries, the notes and the
// open shift, so it's rebuilt whenever any of those change. Debounced because
// store.onChange fires on every keystroke in a form, and rebuilding means
// cancelling and re-arming every pending alarm.
let rescheduleTimer = null;
let lastPlanKey = '';

async function doReschedule() {
  clearTimeout(rescheduleTimer);
  rescheduleTimer = null;
  try {
    const items = plan({
      settings: store.settings,
      entries: store.entries,
      notes: store.notes,
      activeShift: getActive(),
      now: Date.now(),
    });
    // Re-arming an identical schedule would cancel and recreate every alarm
    // for nothing — and a rebuild in the second a reminder is due could
    // cancel it just before it fires.
    const key = items.map((i) => `${i.id}@${i.at}`).join('|');
    if (key === lastPlanKey) return;
    const res = await syncScheduledNotifications(items);
    // Only now. Recording the plan before the device accepted it would turn
    // one failed sync into a permanent one: every later rebuild would compute
    // the same key, decide nothing had changed, and skip.
    if (res && !res.error) lastPlanKey = key;
  } catch (e) { console.warn('reschedule failed:', e); }
}

function rescheduleNative({ immediate = false } = {}) {
  if (!isNative()) return Promise.resolve();
  clearTimeout(rescheduleTimer);
  // Clocking in or out runs straight away rather than on the debounce: it's a
  // deliberate, infrequent action, and it's the one whose alarms matter most.
  if (immediate) return doReschedule();
  rescheduleTimer = setTimeout(doReschedule, 1200);
  return Promise.resolve();
}

// Anything still waiting on the debounce when the app goes away has to run
// now — a pending rebuild that never ran is a stale schedule left armed.
function flushReschedule() {
  return rescheduleTimer ? doReschedule() : Promise.resolve();
}
// Returns 'granted' | 'denied' | 'default' | 'unsupported'. Asks the right
// system for it — Android 13+ has its own notification permission, which the
// WebView's Notification API knows nothing about.
async function requestNotifyPermission() {
  return notificationPermission();
}
// Browsers that used the old push sender still hold a subscription to a key
// nothing signs with any more. Nothing would ever arrive through it, so it's
// handed back once, quietly, the first time such a browser opens the app.
async function dropStalePushSubscription() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) await sub.unsubscribe().catch(() => {});
  } catch (_) {}
}
// Shows a notification the user can see straight away, to confirm the
// permission really took. On Android it's scheduled a few seconds out so it
// can be watched with the app closed — that's the case worth proving there.
async function sendTestReminder() {
  const perm = await requestNotifyPermission();
  if (perm !== 'granted') { toast(perm === 'denied' ? 'ההתראות חסומות — יש לאפשר אותן בהגדרות המכשיר' : 'צריך לאשר התראות תחילה'); return; }
  if (isNative()) {
    // Nothing to register and no server run to wait for — the system holds
    // the alarm, so this can just be scheduled a few seconds out and watched
    // with the app closed.
    const at = Date.now() + 12000;
    await syncScheduledNotifications([
      ...plan({ settings: store.settings, entries: store.entries, notes: store.notes, activeShift: getActive(), now: Date.now() }),
      { id: idFor('test-' + at), key: 'test', at, title: 'בדיקת התראה ✓', body: 'ההתראות עובדות — גם כשהאפליקציה סגורה' },
    ]);
    lastPlanKey = ''; // the test isn't part of the plan, so force the next rebuild
    toast('סגור את האפליקציה — ההתראה תגיע בעוד כ-12 שניות');
    return;
  }
  const shown = await showLocalNotification('בדיקת התראה ✓', 'ההתראות עובדות כל עוד האפליקציה פתוחה או ברקע', 'wl-test');
  toast(shown ? 'נשלחה התראת בדיקה ✓' : 'לא ניתן להציג התראה במכשיר הזה');
}
async function enableReminderFlow() {
  const perm = await requestNotifyPermission();
  if (perm === 'granted' && isNative()) {
    // The reminders are alarms the system already holds, so they arrive with
    // the app closed and no network.
    rescheduleNative({ immediate: true });
    await showLocalNotification('התזכורות פעילות ✓', 'התזכורות יגיעו גם כשהאפליקציה סגורה', 'wl-test');
    toast('התזכורות הופעלו — שלחנו התראת בדיקה');
  } else if (perm === 'granted') {
    const shown = await showLocalNotification('התזכורות פעילות ✓', 'נשלח לך תזכורת יומית בשעה שבחרת', 'wl-test');
    toast(shown ? 'התזכורות הופעלו — שלחנו התראת בדיקה' : 'התזכורת הופעלה');
  } else if (perm === 'denied') {
    toast('ההתראות חסומות — יש לאפשר אותן בהגדרות הדפדפן/המכשיר');
  } else if (perm === 'unsupported') {
    toast('המכשיר לא תומך בהתראות מערכת');
  } else {
    toast('התזכורת הופעלה');
  }
}

async function handleAuth() {
  try {
    if (store.user) { await store.signOut(); toast('התנתקת'); return; }
    // The pending flag exists to survive the browser's sign-in redirect.
    // Android signs in without leaving the app, so it would only ever be
    // stale there.
    if (!isNative()) sessionStorage.setItem('wl_signin_pending', '1');
    await store.signIn();
    if (isNative() && store.user) toast('מחובר · מסנכרן…');
  } catch (e) {
    sessionStorage.removeItem('wl_signin_pending');
    console.warn(e);
    const msg = String((e && e.message) || e);
    // Tell the two failure modes apart: on Android the usual cause is that
    // the app isn't registered with Firebase yet, which no amount of
    // retrying will fix.
    if (isNative() && /unavailable|not configured|FirebaseApp/i.test(msg)) {
      toast('ההתחברות לא מוגדרת עדיין באפליקציה · אפשר לשחזר מגיבוי בינתיים');
      return;
    }
    if (!isNative()) { toast('ההתחברות נכשלה'); return; }
    // There's no console on a phone, so put the real error somewhere it can
    // be read and screenshotted — a toast is too short and disappears, and
    // "sign-in failed" on its own says nothing about which step broke.
    const detail = [msg, e && e.code ? `code: ${e.code}` : '', e && e.firstAttempt ? `first: ${e.firstAttempt}` : '']
      .filter(Boolean).join('\n');
    await showConfirm({
      title: 'ההתחברות נכשלה',
      message: detail,
      confirmText: 'סגירה',
      cancelText: 'המשך מקומית',
      icon: 'alert',
      raw: true,
    });
  }
}

// Two confirmations: the first says what goes and what stays, the second
// is the point of no return. Google asks the user to sign in once more
// before an account can be deleted.
async function deleteAccountFlow() {
  if (!store.user) return;
  const ok = await showConfirm({
    title: 'למחוק את החשבון?',
    message: 'כל הנתונים שבענן יימחקו לצמיתות, וגם החשבון באפליקציה. הנתונים במכשיר הזה נשארים. כדאי לייצא גיבוי לפני כן.',
    confirmText: 'המשך', danger: true, icon: 'alert',
  });
  if (!ok) return;
  const sure = await showConfirm({
    title: 'בטוח?',
    message: 'אי אפשר לבטל את המחיקה. Google יבקש להתחבר שוב כדי לאשר.',
    confirmText: 'מחיקה לצמיתות', danger: true, icon: 'trash',
  });
  if (!sure) return;
  try {
    await store.deleteAccount();
    toast('החשבון והנתונים בענן נמחקו');
  } catch (e) {
    console.warn(e);
    toast('המחיקה לא הושלמה · נסו שוב');
  }
}

// ------------------------------------------------------------------ export
function openExport() { if (!scopeEntries().length) { toast(viewRange ? 'אין רישומים לייצוא בטווח הזה' : 'אין רישומים לייצוא בחודש זה'); return; } openSheet($('exportSheet')); }
// What an export covers, in its title and file name, and its pay total —
// the same scope and calculation the reports page shows.
function exportArgs() {
  const entries = scopeEntries(), s = store.settings, sc = viewScope();
  const g = grossFor(entries, s, sc);
  const totalPay = g.estimable ? g.gross + travelFor(entries, s, sc).total : null;
  const label = viewRange ? `${dotDate(sc.from, true)} – ${dotDate(sc.to, true)}`
    : `${MONTHS[viewMonth]} ${viewYear}${endDay() ? ` · ${dotDate(sc.from)}–${dotDate(sc.to)}` : ''}`;
  const fileTag = viewRange ? `${sc.from}_${sc.to}` : `${MONTHS[viewMonth]}-${viewYear}`;
  const wp = jobFilter === MAIN_JOB ? mainJobName() : jobFilter ? jobName(jobFilter) : '';
  return { entries, settings: s, label: wp ? `${label} · ${wp}` : label, fileTag, totalPay };
}
async function runExportPdf() {
  closeSheet($('exportSheet'));
  toast('מכין PDF…');
  try {
    const res = await exportPDF(exportArgs());
    toast(res.method === 'file' ? 'קובץ ה‑PDF הורד' : 'בחרו "שמירה כ‑PDF" בחלון ההדפסה');
  } catch (e) { console.error(e); toast('שגיאה בייצוא ה‑PDF'); }
}
function runExportCsv() { closeSheet($('exportSheet')); try { exportCSV(exportArgs()); toast('קובץ ה‑CSV הורד'); } catch (e) { console.error(e); toast('שגיאה בייצוא ה‑CSV'); } }

// ------------------------------------------------------------------ full backup file
// A complete, human-readable snapshot of everything the app stores. Cloud sync
// already protects signed-in users, but a file you hold yourself also covers
// the cases sync can't: a wrong account, a bad restore, or moving to a build
// that stores its data somewhere else.
function downloadJson(obj, filename) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
  return saveFile({ blob, filename, title: 'גיבוי שעות עבודה' });
}

function runBackupExport() {
  try {
    const data = store.exportBackup();
    const d = new Date();
    const stamp = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    downloadJson(data, `work-log-backup-${stamp}.json`);
    toast(data.entries.length === 1 ? 'הגיבוי הורד · רישום אחד' : `הגיבוי הורד · ${data.entries.length} רישומים`);
  } catch (e) { console.error(e); toast('שגיאה בייצוא הגיבוי'); }
}

// A backup file is outside data: keep only records shaped like ours, so a
// hand-edited or foreign file can't put odd types (objects where text goes,
// ids that aren't strings) into the store and from there into the cloud.
function sanitizeBackup(data) {
  const obj = (x) => x && typeof x === 'object' && !Array.isArray(x);
  const recs = (a) => (Array.isArray(a) ? a.filter((x) => obj(x) && typeof x.id === 'string' && x.id) : []);
  const stamps = (m) => {
    const out = {};
    if (obj(m)) for (const k in m) if (Number.isFinite(Number(m[k]))) out[k] = Number(m[k]);
    return out;
  };
  const entries = recs(data.entries).filter((e) => typeof e.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date));
  const t = obj(data.tombstones) ? data.tombstones : {};
  return {
    ...data,
    entries,
    notes: recs(data.notes),
    noteCats: recs(data.noteCats),
    settings: obj(data.settings) ? data.settings : null,
    tombstones: { e: stamps(t.e), n: stamps(t.n), c: stamps(t.c) },
  };
}

async function runBackupImport(file) {
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { toast('הקובץ אינו קובץ JSON תקין'); return; }
  if (!data || data.app !== 'work-log' || !Array.isArray(data.entries)) { toast('זה לא קובץ גיבוי של האפליקציה'); return; }
  data = sanitizeBackup(data);
  const when = data.exportedAt ? new Date(data.exportedAt).toLocaleDateString('he-IL') : 'לא ידוע';
  const ok = await showConfirm({
    title: 'לשחזר מהגיבוי?',
    message: `הגיבוי מ‑${when} מכיל ${data.entries.length} רישומים ו‑${(data.notes || []).length} פתקים. הוא ימוזג עם הנתונים הקיימים — שום דבר לא יימחק.`,
    confirmText: 'שחזור',
    icon: 'shield',
  });
  if (!ok) return;
  try {
    const added = store.importBackup(data);
    // Hebrew needs a real singular, not "1 רישומים".
    const plural = (n, one, many) => (n === 1 ? one : `${n} ${many}`);
    const parts = [];
    if (added.entries) parts.push(plural(added.entries, 'רישום אחד', 'רישומים'));
    if (added.notes) parts.push(plural(added.notes, 'פתק אחד', 'פתקים'));
    if (added.noteCats) parts.push(plural(added.noteCats, 'קטגוריה אחת', 'קטגוריות'));
    toast(parts.length ? `שוחזרו ${parts.join(' · ')}` : 'הגיבוי מוזג — הכול כבר היה קיים');
  } catch (e) { console.error(e); toast('שגיאה בשחזור הגיבוי'); }
}

// ------------------------------------------------------------------ toast
let toastTimer = null;
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  requestAnimationFrame(() => t.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.classList.remove('show'); setTimeout(() => { t.hidden = true; }, 250); }, 2600);
}

// ------------------------------------------------------------------ "עוד" page
function hoursLbl(dec) { return fmtHours(Math.round(dec * 60)); }
function money(n) { return fmtMoney(n, '₪'); }

function renderMore() {
  const box = $('moreCards');
  if (!box) return;
  const entries = jobFilteredEntries(), s = store.settings;
  const p = payrollOf(s);
  const ps = payslip(entries, s, viewYear, viewMonth);
  const hasData = ps.gross > 0;

  // --- payslip card ---
  let html = `
  <div class="fcard">
    <div class="fcard-head"><span class="fic">${svg('csv')}</span><span class="fcard-title">תלוש נטו משוער</span><span class="fcard-sub">${MONTHS[viewMonth]}</span></div>
    ${hasData ? `
      <div class="fbig primary">${money(ps.net)}</div>
      <div class="fbig-label">נטו להערכה · ${hoursLbl(ps.hours)} שעות</div>
      <div class="frows">
        <div class="frow"><span class="fk">ברוטו</span><span class="fv">${money(ps.gross)}</span></div>
        ${ps.incomeTax ? `<div class="frow minus"><span class="fk">מס הכנסה (${p.incomeTax}%)</span><span class="fv">−${money(ps.incomeTax)}</span></div>` : ''}
        ${ps.socialHealth ? `<div class="frow minus"><span class="fk">ביטוח לאומי + בריאות (${p.socialHealth}%)</span><span class="fv">−${money(ps.socialHealth)}</span></div>` : ''}
        ${ps.pension ? `<div class="frow minus"><span class="fk">פנסיה עובד (${p.pensionEmployee}%)</span><span class="fv">−${money(ps.pension)}</span></div>` : ''}
        ${ps.travel ? `<div class="frow plus"><span class="fk">נסיעות</span><span class="fv">+${money(ps.travel)}</span></div>` : ''}
        <div class="frow total"><span class="fk">נטו</span><span class="fv">${money(ps.net)}</span></div>
      </div>` : `<div class="hint-row">אין שעות עבודה בחודש זה. הגדירו שכר לשעה כדי לראות הערכה.</div>`}
  </div>`;

  // --- pension card ---
  if (hasData) {
    const pen = pensionForMonth(entries, s, viewYear, viewMonth);
    html += `
    <div class="fcard">
      <div class="fcard-head"><span class="fic">${svg('chart')}</span><span class="fcard-title">פנסיה — נצבר החודש</span></div>
      <div class="fbig primary">${money(pen.total)}</div>
      <div class="frows">
        <div class="frow"><span class="fk">הפרשת עובד (${p.pensionEmployee}%)</span><span class="fv">${money(pen.employee)}</span></div>
        <div class="frow"><span class="fk">הפרשת מעסיק (${p.pensionEmployer}%)</span><span class="fv">${money(pen.employer)}</span></div>
        <div class="frow"><span class="fk">פיצויים (${p.severance}%)</span><span class="fv">${money(pen.severance)}</span></div>
      </div>
    </div>`;
  }

  // --- overtime card ---
  if (p.overtime && hasData) {
    const otg = grossForMonth(entries, s, viewYear, viewMonth);
    const flat = grossForMonth(entries, { ...s, payroll: { ...p, overtime: false } }, viewYear, viewMonth);
    const extra = otg.gross - flat.gross;
    html += `
    <div class="fcard">
      <div class="fcard-head accent"><span class="fic">${svg('clock')}</span><span class="fcard-title">שעות נוספות</span></div>
      <div class="fgrid">
        <div class="fg"><b>${hoursLbl(otg.ot125)}</b><span>ב‑125%</span></div>
        <div class="fg"><b>${hoursLbl(otg.ot150)}</b><span>ב‑150%</span></div>
        <div class="fg"><b class="">${money(extra)}</b><span>תוספת שכר</span></div>
      </div>
    </div>`;
  } else if (!p.overtime) {
    html += `<div class="fcard"><div class="fcard-head accent"><span class="fic">${svg('clock')}</span><span class="fcard-title">שעות נוספות</span></div><div class="hint-row">הפעילו חישוב שעות נוספות (125%/150%) ב‑⚙ הגדרות שכר.</div></div>`;
  }

  // --- yearly chart ---
  const yr = yearlyByMonth(entries, s, viewYear);
  const maxH = Math.max(1, ...yr.map((r) => r.hours));
  const totalH = yr.reduce((a, r) => a + r.hours, 0);
  const totalG = yr.reduce((a, r) => a + r.gross, 0);
  html += `
  <div class="fcard">
    <div class="fcard-head"><span class="fic">${svg('chart')}</span><span class="fcard-title">סיכום שנתי</span>
      <span class="year-switch fcard-sub" style="margin-inline-start:auto"><button data-yr="-1" aria-label="שנה קודמת">${svg('chevRight')}</button><b>${viewYear}</b><button data-yr="1" aria-label="שנה הבאה">${svg('chevLeft')}</button></span>
    </div>
    <svg class="ychart-svg" viewBox="0 0 120 100" preserveAspectRatio="none" aria-hidden="true">
      ${yr.map((r, i) => { const bh = Math.max(2, (r.hours / maxH) * 100); const cls = r.month === viewMonth ? 'sbar cur' : (r.hours === 0 ? 'sbar empty' : 'sbar'); return `<rect class="${cls}" x="${i * 10 + 2}" y="${(100 - bh).toFixed(1)}" width="6" height="${bh.toFixed(1)}" rx="1.4"><title>${r.label}: ${hoursLbl(r.hours)}</title></rect>`; }).join('')}
    </svg>
    <div class="ychart-labels">${yr.map((r) => `<span>${r.label.slice(0, 3)}</span>`).join('')}</div>
    <div class="ychart-foot"><span class="fbig-label">סה״כ ${hoursLbl(totalH)} שעות</span><span class="fbig-label">${money(totalG)}</span></div>
  </div>`;

  // --- averages ---
  const av = averages(entries, s, viewYear, viewMonth);
  html += `
  <div class="fcard">
    <div class="fcard-head"><span class="fic">${svg('chart')}</span><span class="fcard-title">ממוצעים</span><span class="fcard-sub">${MONTHS[viewMonth]}</span></div>
    <div class="fgrid">
      <div class="fg"><b>${hoursLbl(av.avgDay)}</b><span>ממוצע ליום</span></div>
      <div class="fg"><b>${hoursLbl(av.avgWeek)}</b><span>ממוצע לשבוע</span></div>
      <div class="fg"><b>${av.busiestDow >= 0 ? DOW[av.busiestDow] : '—'}</b><span>היום העמוס</span></div>
    </div>
  </div>`;

  // Vacation and sick days are on the reports page now (reportAbsence) —
  // beside the month they describe, one tap from home, instead of at the
  // bottom of this one.

  // --- recreation ---
  const rc = recreationAnnual(s);
  html += `
  <div class="fcard">
    <div class="fcard-head"><span class="fic">${svg('vacation')}</span><span class="fcard-title">דמי הבראה (שנתי)</span></div>
    <div class="fbig accent">${money(rc.total)}</div>
    <div class="fbig-label">${rc.days} ימים × ${money(rc.rate)}</div>
  </div>`;

  box.innerHTML = html;
}

// ------------------------------------------------------------------ payroll settings
let payrollFormSnapshot = '';
let payrollTravelMode = 'none'; // 'none' | 'perDay' | 'monthly' — chosen in the travel seg control
let payrollPayMode = 'hourly'; // 'hourly' | 'global' — chosen in the pay-type seg control
function serializePayrollForm() {
  const vals = ['pOvertime', 'pIncomeTax', 'pSocialHealth', 'pPensionEmp', 'pPensionEr', 'pSeverance', 'pVacDays', 'pRecDays', 'pRecRate', 'pSickHours', 'pGlobalSalary', 'pTravelDay', 'pTravelMonth']
    .map((id) => ($(id).type === 'checkbox' ? $(id).checked : $(id).value));
  return JSON.stringify([...vals, payrollTravelMode, payrollPayMode]);
}
function isPayrollDirty() { return serializePayrollForm() !== payrollFormSnapshot; }
function renderTravelMode() {
  $('pTravelMode').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === payrollTravelMode));
  $('pTravelPerDayField').hidden = payrollTravelMode !== 'perDay';
  $('pTravelMonthlyField').hidden = payrollTravelMode !== 'monthly';
}
// A "global" (fixed monthly salary) employee doesn't earn overtime tiers or
// per-entry pay the way an hourly employee does — hide the fields that only
// make sense for hourly pay so the form doesn't imply they still apply.
function renderPayMode() {
  const isGlobal = payrollPayMode === 'global';
  $('pPayMode').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === payrollPayMode));
  $('pGlobalSalaryField').hidden = !isGlobal;
  $('pPayModeNote').hidden = !isGlobal;
  $('pOvertimeField').hidden = isGlobal;
}
function openPayroll() {
  const p = payrollOf(store.settings);
  $('pOvertime').checked = !!p.overtime;
  $('pIncomeTax').value = p.incomeTax;
  $('pSocialHealth').value = p.socialHealth;
  $('pPensionEmp').value = p.pensionEmployee;
  $('pPensionEr').value = p.pensionEmployer;
  $('pSeverance').value = p.severance;
  $('pVacDays').value = p.annualVacationDays;
  $('pRecDays').value = p.recreationDays;
  $('pRecRate').value = p.recreationDayRate;
  $('pSickHours').value = p.sickDayHours;
  $('pGlobalSalary').value = p.globalSalary;
  $('pTravelDay').value = p.travelPerDay;
  $('pTravelMonth').value = p.travelMonthly;
  payrollTravelMode = p.travelMode;
  payrollPayMode = p.payMode;
  renderTravelMode();
  renderPayMode();
  payrollFormSnapshot = serializePayrollForm();
  openSheet($('payrollSheet'));
}
async function tryClosePayroll() {
  if (isPayrollDirty() && !(await confirmDiscard())) return;
  closeSheet($('payrollSheet'));
}
function submitPayroll(ev) {
  ev.preventDefault();
  const num = (id, def) => { const v = Number($(id).value); return Number.isFinite(v) ? v : def; };
  store.saveSettings({ payroll: {
    payMode: payrollPayMode,
    globalSalary: num('pGlobalSalary', 0),
    overtime: $('pOvertime').checked,
    otThreshold: DEFAULT_PAYROLL.otThreshold,
    incomeTax: num('pIncomeTax', 0),
    socialHealth: num('pSocialHealth', 0),
    pensionEmployee: num('pPensionEmp', 0),
    pensionEmployer: num('pPensionEr', 0),
    severance: num('pSeverance', 0),
    annualVacationDays: num('pVacDays', 0),
    recreationDays: num('pRecDays', 0),
    recreationDayRate: num('pRecRate', 0),
    sickDayHours: num('pSickHours', DEFAULT_PAYROLL.sickDayHours),
    travelMode: payrollTravelMode,
    travelPerDay: num('pTravelDay', 0),
    travelMonthly: num('pTravelMonth', 0),
  } });
  payrollFormSnapshot = serializePayrollForm();
  closeSheet($('payrollSheet'));
  renderMore();
  toast('הגדרות השכר נשמרו');
}

// ------------------------------------------------------------------ date range (reports)
// Any stretch of dates, summed like a month: hours, days, pay, weeks, days
// off, the entries themselves, and the exports. Ready-made ranges cover the
// usual questions — including the calendar month, to set beside a pay month
// that closes on the 25th.
function rangePresets() {
  const t = new Date(); t.setHours(12, 0, 0, 0);
  const add = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const wk = parseDate(weekStartISO(t));
  const calFrom = new Date(t.getFullYear(), t.getMonth(), 1, 12), calTo = new Date(t.getFullYear(), t.getMonth() + 1, 0, 12);
  const prevFrom = new Date(t.getFullYear(), t.getMonth() - 1, 1, 12), prevTo = new Date(t.getFullYear(), t.getMonth(), 0, 12);
  return [
    { label: 'השבוע', from: toISO(wk), to: toISO(add(wk, 6)) },
    { label: 'שבוע שעבר', from: toISO(add(wk, -7)), to: toISO(add(wk, -1)) },
    { label: `${MONTHS[calFrom.getMonth()]} (1–${calTo.getDate()})`, from: toISO(calFrom), to: toISO(calTo) },
    { label: `${MONTHS[prevFrom.getMonth()]} (1–${prevTo.getDate()})`, from: toISO(prevFrom), to: toISO(prevTo) },
    { label: '30 הימים האחרונים', from: toISO(add(t, -29)), to: toISO(t) },
    { label: `מתחילת ${t.getFullYear()}`, from: `${t.getFullYear()}-01-01`, to: toISO(t) },
  ];
}
function fmtDateLong(iso) { const d = parseDate(iso); return `${d.getDate()} ב${MONTHS[d.getMonth()]} ${d.getFullYear()}`; }
function renderRangeSheet() {
  const { from, to } = rangeDraft;
  $('rangePresets').innerHTML = rangePresets().map((p) =>
    `<button type="button" class="${p.from === from && p.to === to ? 'on' : ''}" data-from="${p.from}" data-to="${p.to}">${p.label}</button>`).join('');
  $('rangeFromText').textContent = fmtDateLong(from);
  $('rangeToText').textContent = fmtDateLong(to);
  // A live preview, so the range can be judged before it's opened.
  const r = { from, to };
  const list = jobFilteredEntries().filter((e) => inRange(e, r));
  const mins = list.reduce((acc, e) => acc + workedMinutes(e), 0);
  $('rangePrevHours').textContent = `${fmtHours(mins)} שעות`;
  $('rangePrevDays').textContent = `${dayCount(daysInRange(r))} · ${list.length === 1 ? 'רישום אחד' : `${list.length} רישומים`}`;
  $('rangeClear').hidden = !viewRange;
}
function openRangeSheet() {
  const sc = viewScope();
  rangeDraft = { from: sc.from, to: sc.to };
  renderRangeSheet();
  openSheet($('rangeSheet'));
}
function setRangeDraft(from, to) {
  if (from > to) [from, to] = [to, from];
  rangeDraft = { from, to };
  renderRangeSheet();
}
function submitRange(ev) {
  ev.preventDefault();
  if (selectMode) exitSelectMode();
  viewRange = { ...rangeDraft };
  closeSheet($('rangeSheet'));
  renderMonth(); renderAll();
}
function exitRange() {
  if (selectMode) exitSelectMode();
  viewRange = null;
  closeSheet($('rangeSheet'));
  renderMonth(); renderAll();
}

// ------------------------------------------------------------------ quick vacation-days entry
let vqDate = todayISO();
// The quick-add sheet serves both vacation and sick days — identical except
// for the words and the type recorded. 'vacation' | 'sick'.
let vqType = 'vacation';
const VQ_TEXT = {
  vacation: { title: 'סימון חופשה שנוצלה', noun: 'ימי חופשה' },
  sick: { title: 'סימון ימי מחלה', noun: 'ימי מחלה' },
};
function fmtDateShort(iso) { const d = parseDate(iso); return `${d.getDate()} ב${MONTHS[d.getMonth()]}`; }
// Walks forward from startISO collecting `days` calendar dates, optionally
// skipping days that aren't work days anyway (off weekdays, holidays) — a vacation day
// only "counts" on a day you'd otherwise have worked. Capped at a 90-day
// lookahead so an all-days-off configuration can't loop forever.
function computeVacDates(startISO, days, skipOff) {
  const dates = [];
  let d = parseDate(startISO), guard = 0;
  while (dates.length < days && guard < 90) {
    if (!(skipOff && !isScheduledWorkday(d))) dates.push(toISO(d));
    d = new Date(d); d.setDate(d.getDate() + 1);
    guard++;
  }
  return dates;
}
function renderVacQuickPreview() {
  const days = Number($('vqDays').value) || 1;
  const dates = computeVacDates(vqDate, days, $('vqSkipOff').checked);
  const noun = VQ_TEXT[vqType].noun;
  $('vqPreview').textContent = dates.length
    ? `יתווספו ${dates.length} ${noun}: ${fmtDateShort(dates[0])} – ${fmtDateShort(dates[dates.length - 1])}`
    : 'לא נמצאו ימים מתאימים';
}
function openVacQuick(type = 'vacation') {
  vqType = VQ_TEXT[type] ? type : 'vacation';
  $('vqTitle').textContent = VQ_TEXT[vqType].title;
  vqDate = todayISO();
  $('vqDateText').textContent = fmtDateShort(vqDate);
  setStepper('vqDays', 1);
  $('vqSkipOff').checked = true;
  renderVacQuickPreview();
  openSheet($('vacQuickSheet'));
}
function submitVacQuick(ev) {
  ev.preventDefault();
  const days = Number($('vqDays').value) || 1;
  const dates = computeVacDates(vqDate, days, $('vqSkipOff').checked);
  if (!dates.length) { toast('לא נמצאו ימים מתאימים'); return; }
  const noun = VQ_TEXT[vqType].noun;
  const alreadyTaken = new Set(store.entries.map((e) => e.date));
  const toAdd = dates.filter((iso) => !alreadyTaken.has(iso)).map((date) => ({ type: vqType, date, jobId: '', start: '', end: '', breakMin: 0, rate: '', note: '' }));
  if (!toAdd.length) { toast('כל הימים שנבחרו כבר קיימים ברישום'); return; }
  const created = store.addEntries(toAdd);
  const skipped = dates.length - toAdd.length;
  focusDate(dates[0]);
  closeSheet($('vacQuickSheet'));
  renderMonth(); renderAll(); renderMore();
  toast(skipped ? `נוספו ${created.length} ${noun} (${skipped} דולגו — כבר קיים רישום)` : `נוספו ${created.length} ${noun}`);
}

// ------------------------------------------------------------------ tabs
// ============================================================ פנקס / NOTES
const CAT_COLORS = {
  teal: '#0D9488', blue: '#2563EB', violet: '#7C3AED', rose: '#E11D48',
  amber: '#D97706', emerald: '#059669', orange: '#EA580C', slate: '#475569',
};
function noteCats() { return Array.isArray(store.noteCats) ? store.noteCats : []; }
function notesAll() { return Array.isArray(store.notes) ? store.notes : []; }
function catById(id) { return noteCats().find((c) => c.id === id) || null; }
function catColor(id) { const c = catById(id); return c ? (CAT_COLORS[c.color] || c.color || CAT_COLORS.teal) : 'var(--border)'; }
function catName(id) { const c = catById(id); return c ? c.name : ''; }
function relTime(ts) {
  if (!ts) return '';
  const d = new Date(ts), now = new Date();
  const days = Math.floor((now - d) / 86400000);
  if (days <= 0 && d.toDateString() === now.toDateString()) return 'היום';
  if (days <= 1) return 'אתמול';
  if (days < 7) return `לפני ${days} ימים`;
  return `${d.getDate()} ב${MONTHS[d.getMonth()]}`;
}

function noteMatches(n, q) {
  if (!q) return true;
  const hay = [n.title, n.body, ...(n.tags || []), ...(n.fields || []).flatMap((f) => [f.label, f.value]), ...(n.checklist || []).map((c) => c.text)].join(' ').toLowerCase();
  return hay.includes(q);
}
function filteredNotes() {
  const q = noteQuery.trim().toLowerCase();
  return notesAll().filter((n) => {
    if (noteFilter === '__none') { if (n.category) return false; }
    else if (noteFilter && n.category !== noteFilter) return false;
    return noteMatches(n, q);
  }).sort((a, b) => (b.pinned - a.pinned) || (b.updated || 0) - (a.updated || 0));
}

function renderNoteCatFilter() {
  const cats = noteCats();
  const el = $('noteCatFilter');
  const chip = (id, label, active, dot) => `<button class="${active ? 'on' : ''}" data-cat="${id}">${dot ? `<span class="cat-dot" style="background:${dot}"></span>` : ''}${escapeHtml(label)}</button>`;
  let html = chip('', 'הכל', noteFilter === null, '');
  html += cats.map((c) => chip(c.id, c.name, noteFilter === c.id, CAT_COLORS[c.color] || c.color)).join('');
  if (notesAll().some((n) => !n.category)) html += chip('__none', 'ללא קטגוריה', noteFilter === '__none', '');
  el.innerHTML = html;
  el.hidden = cats.length === 0;
}
function setNoteFilter(id) { noteFilter = id === '' ? null : id; renderNoteCatFilter(); renderNotes(); }

function noteLayout() { return store.settings.noteLayout === 'compact' ? 'compact' : 'detailed'; }
function toggleNoteLayout() {
  store.saveSettings({ noteLayout: noteLayout() === 'detailed' ? 'compact' : 'detailed' });
  updateLayoutToggle();
  renderNotes();
}
function updateLayoutToggle() {
  const btn = $('layoutToggle'); if (!btn) return;
  const compact = noteLayout() === 'compact';
  btn.innerHTML = svg(compact ? 'rows' : 'grid'); // show the layout you'll switch TO
  btn.setAttribute('aria-label', compact ? 'תצוגה מפורטת' : 'תצוגה קומפקטית');
}

function copyBtn(v) { return v ? `<button type="button" class="nf-copy" data-copy="${escapeHtml(v)}" aria-label="העתקה">${svg('copy')}</button>` : ''; }

function cardDetailed(n) {
  const col = catColor(n.category);
  const done = (n.checklist || []).filter((c) => c.done).length, total = (n.checklist || []).length;
  const fields = (n.fields || []).filter((f) => f.label || f.value).slice(0, 4).map((f) =>
    `<div class="nf-row"><span class="nf-label">${escapeHtml(f.label || '')}</span><span class="nf-val">${escapeHtml(f.value || '')}</span>${copyBtn(f.value)}</div>`).join('');
  const tags = (n.tags || []).slice(0, 6).map((t) => `<span class="ntag">#${escapeHtml(t)}</span>`).join('');
  const pct = total ? Math.round((done / total) * 100) : 0;
  return `<article class="note-card detailed" data-id="${n.id}" style="--cat:${col}">
    <div class="note-head">
      ${n.category ? `<span class="note-cat-pill" style="--cat:${col}">${escapeHtml(catName(n.category))}</span>` : '<span></span>'}
      ${n.pinned ? `<span class="note-pin">${svg('pin')}</span>` : ''}
    </div>
    <h4 class="note-title">${escapeHtml(n.title || 'ללא כותרת')}</h4>
    ${n.body ? `<p class="note-snippet">${escapeHtml(n.body)}</p>` : ''}
    ${fields ? `<div class="note-fields">${fields}</div>` : ''}
    ${total ? `<div class="note-progress"><div class="np-track"><div class="np-fill" style="width:${pct}%"></div></div><span class="np-label">${svg('check')} ${done}/${total}</span></div>` : ''}
    ${tags ? `<div class="note-tags">${tags}</div>` : ''}
    <div class="note-foot">${effectiveRemindAt(n) > Date.now() ? `<span class="note-remind">${svg('bell')}${fmtRemindRule(n)}</span>` : '<span></span>'}<span class="note-date">עודכן ${relTime(n.updated)}</span></div>
  </article>`;
}
function cardCompact(n) {
  const col = catColor(n.category);
  const done = (n.checklist || []).filter((c) => c.done).length, total = (n.checklist || []).length;
  const badges = [];
  if (effectiveRemindAt(n) > Date.now()) badges.push(`<span class="nb remind">${svg('bell')}</span>`);
  if ((n.fields || []).length) badges.push(`<span class="nb">${svg('copy')}${(n.fields || []).length}</span>`);
  if (total) badges.push(`<span class="nb">${svg('check')}${done}/${total}</span>`);
  const sub = escapeHtml(n.body || (n.fields || []).map((f) => f.value).filter(Boolean).join(' · '));
  return `<article class="note-card compact" data-id="${n.id}" style="--cat:${col}">
    <div class="note-head">
      <span class="cat-dot" style="background:${n.category ? col : 'var(--border)'}"></span>
      ${n.pinned ? `<span class="note-pin">${svg('pin')}</span>` : ''}
    </div>
    <h4 class="note-title">${escapeHtml(n.title || 'ללא כותרת')}</h4>
    ${sub ? `<p class="note-snippet">${sub}</p>` : ''}
    <div class="note-foot">${badges.length ? `<span class="note-badges">${badges.join('')}</span>` : '<span></span>'}<span class="note-date">${relTime(n.updated)}</span></div>
  </article>`;
}
function grid(notes) {
  const layout = noteLayout();
  const card = layout === 'compact' ? cardCompact : cardDetailed;
  return `<div class="notes-grid ${layout}">${notes.map(card).join('')}</div>`;
}

function renderNotes() {
  renderNoteCatFilter();
  updateLayoutToggle();
  const wrap = $('notesWrap'), empty = $('notesEmpty');
  const list = filteredNotes();
  if (!notesAll().length) { wrap.innerHTML = ''; empty.hidden = false; return; }
  empty.hidden = true;
  if (!list.length) { wrap.innerHTML = `<div class="notes-noresult">לא נמצאו פתקים${noteQuery ? ` עבור “${escapeHtml(noteQuery)}”` : ''}</div>`; return; }

  const pinned = list.filter((n) => n.pinned);
  const rest = list.filter((n) => !n.pinned);
  let html = '';

  // upcoming reminders overview (only in the default, unfiltered view)
  if (noteFilter === null && !noteQuery.trim()) {
    const upcoming = notesAll()
      .map((n) => ({ n, at: effectiveRemindAt(n) }))
      .filter((x) => x.at && x.at > Date.now())
      .sort((a, b) => a.at - b.at)
      .map((x) => x.n);
    if (upcoming.length) {
      html += `<div class="notes-section"><div class="notes-sec-head">${svg('bell')}<span>תזכורות קרובות</span></div><div class="upcoming-list">` +
        upcoming.map((n) => `<button type="button" class="upcoming-item" data-id="${n.id}">${svg('bell')}<span class="up-title">${escapeHtml(n.title || 'ללא כותרת')}</span><span class="up-time">${fmtRemindRule(n)}</span></button>`).join('') +
        `</div></div>`;
    }
  }
  if (pinned.length) html += `<div class="notes-section"><div class="notes-sec-head">${svg('pin')}<span>נעוצים</span></div>${grid(pinned)}</div>`;

  // detailed view catalogs by category; compact stays a dense flat grid
  const grouped = noteLayout() === 'detailed' && noteFilter === null && !noteQuery.trim();
  if (grouped) {
    noteCats().forEach((c) => {
      const items = rest.filter((n) => n.category === c.id);
      if (items.length) html += `<div class="notes-section"><div class="notes-sec-head"><span class="cat-dot" style="background:${CAT_COLORS[c.color] || c.color}"></span><span>${escapeHtml(c.name)}</span></div>${grid(items)}</div>`;
    });
    const uncat = rest.filter((n) => !n.category);
    if (uncat.length) html += `<div class="notes-section">${noteCats().length ? '<div class="notes-sec-head"><span>ללא קטגוריה</span></div>' : ''}${grid(uncat)}</div>`;
  } else if (rest.length) {
    html += grid(rest);
  }
  wrap.innerHTML = html;
}

// ---- note view (read) ----
let viewingNoteId = null;
function openNoteView(id) {
  const n = notesAll().find((x) => x.id === id);
  if (!n) return;
  viewingNoteId = id;
  const col = catColor(n.category);
  $('nvCat').innerHTML = n.category ? `<span class="nv-cat-pill" style="--cat:${col}">${escapeHtml(catName(n.category))}</span>` : '';
  const fields = (n.fields || []).filter((f) => f.label || f.value).map((f) => {
    return `<div class="nv-field"><span class="nv-flabel">${escapeHtml(f.label || '')}</span><div class="nv-fval-row"><span class="nv-fval">${escapeHtml(f.value || '')}</span>${copyBtn(f.value)}</div></div>`;
  }).join('');
  const checklist = (n.checklist || []).map((c, i) =>
    `<button type="button" class="nv-check ${c.done ? 'on' : ''}" data-vtoggle="${i}"><span class="nv-check-box">${c.done ? svg('check') : ''}</span><span class="nv-check-text">${escapeHtml(c.text || '')}</span></button>`).join('');
  const tags = (n.tags || []).map((t) => `<span class="ntag">#${escapeHtml(t)}</span>`).join('');
  $('noteViewBody').innerHTML = `
    <div class="nv-titlerow"><h2 class="nv-title">${escapeHtml(n.title || 'ללא כותרת')}</h2>${n.pinned ? `<span class="note-pin">${svg('pin')}</span>` : ''}</div>
    ${n.body ? `<p class="nv-body">${escapeHtml(n.body)}</p>` : ''}
    ${fields ? `<div class="nv-fields">${fields}</div>` : ''}
    ${checklist ? `<div class="nv-checklist">${checklist}</div>` : ''}
    ${tags ? `<div class="note-tags nv-tags">${tags}</div>` : ''}
    ${effectiveRemindAt(n) > Date.now() ? `<div class="nv-remind">${svg('bell')}<span>תזכורת: ${fmtRemindRule(n)}</span></div>` : ''}
    <div class="nv-meta">עודכן ${relTime(n.updated)}${n.created && n.created !== n.updated ? ` · נוצר ${relTime(n.created)}` : ''}</div>`;
  openSheet($('noteViewSheet'));
}

// ---- note editor ----
function renderNoteCatChips(sel) {
  const cats = noteCats();
  $('nCatChips').innerHTML =
    `<button type="button" data-cat="" class="${!sel ? 'on' : ''}">ללא</button>` +
    cats.map((c) => `<button type="button" data-cat="${c.id}" class="${sel === c.id ? 'on' : ''}" style="--cat:${CAT_COLORS[c.color] || c.color}"><span class="cat-dot" style="background:${CAT_COLORS[c.color] || c.color}"></span>${escapeHtml(c.name)}</button>`).join('') +
    `<button type="button" class="chip-add" id="newCatChip">+ קטגוריה</button>`;
}
function setNoteCat(id) { $('nCatChips').dataset.sel = id || ''; renderNoteCatChips(id || ''); }
function currentNoteCat() { return $('nCatChips').dataset.sel || ''; }

function renderNoteFields() {
  // Label on a slim line of its own with the row's actions; the value gets
  // the whole width under it, so a password or a code is never cut off.
  // dir="auto" keeps a Latin value (a password, an email) reading left to
  // right instead of having its punctuation flipped to the wrong end.
  $('nFields').innerHTML = noteDraft.fields.map((f, i) =>
    `<div class="nfield-row" data-i="${i}">
      <div class="nfield-top">
        <input type="text" class="nfield-label" data-i="${i}" placeholder="תווית (למשל: מספר עובד)" value="${escapeHtml(f.label || '')}" />
        <button type="button" class="row-del" data-del-field="${i}" aria-label="הסרה">${svg('trash')}</button>
      </div>
      <input type="text" class="nfield-value" data-i="${i}" dir="auto" placeholder="ערך" value="${escapeHtml(f.value || '')}" autocapitalize="off" autocorrect="off" spellcheck="false" />
    </div>`).join('');
}
function renderNoteChecklist() {
  $('nChecklist').innerHTML = noteDraft.checklist.map((c, i) =>
    `<div class="ncheck-row" data-i="${i}">
      <button type="button" class="ncheck-box ${c.done ? 'on' : ''}" data-toggle="${i}" aria-label="סימון">${c.done ? svg('check') : ''}</button>
      <input type="text" class="ncheck-text ${c.done ? 'done' : ''}" data-i="${i}" placeholder="משימה" value="${escapeHtml(c.text || '')}" />
      <button type="button" class="row-del" data-del-check="${i}" aria-label="הסרה">${svg('trash')}</button>
    </div>`).join('');
}
function renderNoteTags() {
  const wrap = $('nTagsWrap');
  wrap.querySelectorAll('.ntag-chip').forEach((x) => x.remove());
  const input = $('nTagInput');
  noteDraft.tags.forEach((t, i) => {
    const chip = document.createElement('span');
    chip.className = 'ntag-chip';
    chip.innerHTML = `#${escapeHtml(t)}<button type="button" data-del-tag="${i}" aria-label="הסרה">×</button>`;
    wrap.insertBefore(chip, input);
  });
}

let noteFormSnapshot = '';
function serializeNoteForm() { return JSON.stringify({ t: $('nTitle').value, b: $('nBody').value, p: $('nPin').checked, c: currentNoteCat(), d: noteDraft }); }
function isNoteDirty() { return serializeNoteForm() !== noteFormSnapshot; }
function openNote(id = null) {
  editingNoteId = id;
  const del = $('deleteNote');
  if (id) {
    const n = notesAll().find((x) => x.id === id);
    if (!n) return;
    $('noteSheetTitle').textContent = 'עריכת פתק';
    $('nTitle').value = n.title || '';
    $('nBody').value = n.body || '';
    $('nPin').checked = !!n.pinned;
    // remind: { mode:'once', at } | { mode:'weekly', days:[0-6], time:'HH:MM' } | null.
    // Older notes only have a plain remindAt timestamp — treat that as a one-time rule.
    const remind = n.remind || (n.remindAt ? { mode: 'once', at: n.remindAt } : null);
    noteDraft = { fields: (n.fields || []).map((f) => ({ ...f })), checklist: (n.checklist || []).map((c) => ({ ...c })), tags: [...(n.tags || [])], remind: remind ? { ...remind, days: remind.days ? [...remind.days] : undefined } : null };
    setNoteCat(n.category || '');
    del.hidden = false;
  } else {
    $('noteSheetTitle').textContent = 'פתק חדש';
    $('nTitle').value = ''; $('nBody').value = ''; $('nPin').checked = false;
    noteDraft = { fields: [], checklist: [], tags: [], remind: null };
    setNoteCat(noteFilter && noteFilter !== '__none' ? noteFilter : '');
    del.hidden = true;
  }
  renderNoteFields(); renderNoteChecklist(); renderNoteTags(); renderNoteRemind();
  autoGrow($('nBody'));
  noteFormSnapshot = serializeNoteForm();
  openSheet($('noteSheet'));
}
async function tryCloseNote() {
  if (isNoteDirty() && !(await confirmDiscard())) return;
  closeSheet($('noteSheet'));
}
// "3 ביולי, 14:30" — or "היום 14:30" / "מחר 14:30"
function fmtRemind(ts) {
  const d = new Date(ts), now = new Date();
  const t = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  const tom = new Date(now); tom.setDate(now.getDate() + 1);
  if (sameDay(d, now)) return `היום ${t}`;
  if (sameDay(d, tom)) return `מחר ${t}`;
  return `${d.getDate()} ב${MONTHS[d.getMonth()]}, ${t}`;
}
// Next future Date a weekly rule (days 0-6 + "HH:MM") fires, or null if no days chosen.
function nextRecurrence(days, time) {
  if (!Array.isArray(days) || !days.length || !time) return null;
  const [h, m] = time.split(':').map(Number);
  const now = new Date();
  for (let i = 0; i < 8; i++) {
    const d = new Date(now); d.setDate(now.getDate() + i); d.setHours(h, m, 0, 0);
    if (days.includes(d.getDay()) && d.getTime() > now.getTime()) return d;
  }
  return null;
}
// A note's reminder rule, normalized — reads either the new `remind` object
// or falls back to a legacy plain `remindAt` timestamp as a one-time rule.
function remindRuleOf(n) { return n.remind || (n.remindAt ? { mode: 'once', at: n.remindAt } : null); }
// The single timestamp used for display/sorting/badges: the note's own time
// for a one-time reminder, or its next upcoming occurrence for a weekly one.
function effectiveRemindAt(n) {
  const r = remindRuleOf(n);
  if (!r) return null;
  if (r.mode === 'once') return r.at || null;
  if (r.mode === 'weekly') { const d = nextRecurrence(r.days, r.time); return d ? d.getTime() : null; }
  return null;
}
function dayShort(d) { return ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'][d]; }
// Display text for a note's reminder, wherever it's shown (card/badge/view/upcoming list).
function fmtRemindRule(n) {
  const r = remindRuleOf(n);
  if (!r) return '';
  if (r.mode === 'once') return r.at ? fmtRemind(r.at) : '';
  if (r.mode === 'weekly' && Array.isArray(r.days) && r.days.length) return `${[...r.days].sort().map(dayShort).join(',')} · ${r.time}`;
  return '';
}
function renderNoteRemind() {
  const r = noteDraft.remind;
  const mode = r ? r.mode : 'none';
  $('nRemindMode').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  $('nRemindOnce').hidden = mode !== 'once';
  $('nRemindWeekly').hidden = mode !== 'weekly';
  if (mode === 'once') {
    $('nRemindText').textContent = r.at ? fmtRemind(r.at) : 'בחירת תאריך ושעה';
  } else if (mode === 'weekly') {
    $('nRemindDays').querySelectorAll('button').forEach((b) => b.classList.toggle('on', (r.days || []).includes(Number(b.dataset.day))));
    $('nRemindWeeklyTimeText').textContent = r.time || '18:00';
    const next = nextRecurrence(r.days, r.time);
    $('nRemindWeeklyNext').textContent = next ? `התזכורת הבאה: ${fmtRemind(next.getTime())}` : 'בחרו לפחות יום אחד';
  }
}
async function setNoteRemindMode(mode) {
  if (noteDraft.remind && noteDraft.remind.mode === mode) return;
  if (mode === 'none') { noteDraft.remind = null; renderNoteRemind(); return; }
  const perm = await requestNotifyPermission();
  if (perm !== 'granted') { toast(perm === 'denied' ? 'ההתראות חסומות — יש לאפשר אותן בהגדרות המכשיר' : 'צריך לאשר התראות תחילה'); return; }
  noteDraft.remind = mode === 'once' ? { mode: 'once', at: null } : { mode: 'weekly', days: [], time: '18:00' };
  renderNoteRemind();
}
function toggleNoteRemindDay(day) {
  if (!noteDraft.remind || noteDraft.remind.mode !== 'weekly') return;
  const days = noteDraft.remind.days || [];
  noteDraft.remind.days = days.includes(day) ? days.filter((d) => d !== day) : [...days, day];
  renderNoteRemind();
}
function pickNoteReminderWeeklyTime() {
  openTimePicker({
    title: 'שעת התזכורת',
    value: (noteDraft.remind && noteDraft.remind.time) || '18:00',
    onConfirm: (v) => { noteDraft.remind.time = v; renderNoteRemind(); },
  });
}
function collectNote() {
  const r = noteDraft.remind;
  const valid = r && ((r.mode === 'once' && r.at) || (r.mode === 'weekly' && r.days && r.days.length));
  return {
    title: $('nTitle').value.trim(),
    category: currentNoteCat(),
    body: $('nBody').value.trim(),
    pinned: $('nPin').checked,
    fields: noteDraft.fields.filter((f) => (f.label || '').trim() || (f.value || '').trim()),
    checklist: noteDraft.checklist.filter((c) => (c.text || '').trim()),
    tags: noteDraft.tags,
    remind: valid ? r : null,
    // Kept in sync for one-time reminders so the existing display/Worker code
    // that reads a plain remindAt timestamp keeps working unchanged.
    remindAt: valid && r.mode === 'once' ? r.at : null,
  };
}
function pickNoteReminder() {
  const p2 = (n) => String(n).padStart(2, '0');
  const base = (noteDraft.remind && noteDraft.remind.at) ? new Date(noteDraft.remind.at) : new Date(Date.now() + 3600000);
  openDatePicker({
    title: 'תאריך התזכורת',
    valueISO: `${base.getFullYear()}-${p2(base.getMonth() + 1)}-${p2(base.getDate())}`,
    onConfirm: (iso) => openTimePicker({
      title: 'שעת התזכורת',
      value: `${p2(base.getHours())}:${p2(base.getMinutes())}`,
      onConfirm: (v) => {
        const [h, m] = v.split(':').map(Number);
        const d = parseDate(iso); d.setHours(h, m, 0, 0);
        if (d.getTime() <= Date.now()) { toast('הזמן שנבחר כבר עבר'); return; }
        noteDraft.remind = { mode: 'once', at: d.getTime() };
        renderNoteRemind();
      },
    }),
  });
}
function submitNote(ev) {
  ev.preventDefault();
  const data = collectNote();
  if (!data.title && !data.body && !data.fields.length && !data.checklist.length) { toast('הפתק ריק — הוסיפו כותרת או תוכן'); return; }
  if (editingNoteId) { store.updateNote(editingNoteId, data); toast('הפתק נשמר'); }
  else { store.addNote(data); toast('פתק נוסף'); }
  noteFormSnapshot = serializeNoteForm();
  closeSheet($('noteSheet'));
  renderNotes();
}
async function deleteCurrentNote() {
  if (!editingNoteId) return;
  const ok = await showConfirm({ title: 'למחוק את הפתק?', message: 'לא ניתן לשחזר לאחר המחיקה.', confirmText: 'מחיקה', danger: true, icon: 'trash' });
  if (!ok) return;
  store.deleteNote(editingNoteId);
  noteFormSnapshot = serializeNoteForm();
  closeSheet($('noteSheet'));
  renderNotes();
  toast('הפתק נמחק');
}

// ---- categories management ----
function renderCatManageList() {
  const cats = noteCats(), el = $('catManageList');
  el.innerHTML = cats.length
    ? cats.map((c) => `<div class="cat-row" data-cat="${c.id}"><span class="cat-dot" style="background:${CAT_COLORS[c.color] || c.color}"></span><span class="cat-row-name">${escapeHtml(c.name)}</span><span class="cat-count">${notesAll().filter((n) => n.category === c.id).length}</span><span class="jedit">${svg('pencil')}</span></div>`).join('')
    : `<div class="jobs-empty">אין קטגוריות עדיין. הוסיפו כדי לקטלג פתקים.</div>`;
}
function openCatManage() { renderCatManageList(); openSheet($('catManageSheet')); }
function renderSwatches(sel) {
  $('cSwatches').innerHTML = Object.entries(CAT_COLORS).map(([k, v]) =>
    `<button type="button" class="cat-swatch ${sel === k ? 'on' : ''}" data-swatch="${k}" style="background:${v}" aria-label="${k}"></button>`).join('');
}
let catFormSnapshot = '';
function serializeCatForm() { return JSON.stringify({ n: $('cName').value, c: catPick }); }
function isCatDirty() { return serializeCatForm() !== catFormSnapshot; }
function openCat(id = null) {
  editingCatId = id;
  const del = $('deleteCat');
  if (id) {
    const c = catById(id); if (!c) return;
    $('catSheetTitle').textContent = 'עריכת קטגוריה';
    $('cName').value = c.name || ''; catPick = c.color || 'teal';
    del.hidden = false;
  } else {
    $('catSheetTitle').textContent = 'קטגוריה חדשה';
    $('cName').value = '';
    const used = new Set(noteCats().map((c) => c.color));
    catPick = Object.keys(CAT_COLORS).find((k) => !used.has(k)) || 'teal';
    del.hidden = true;
  }
  renderSwatches(catPick);
  catFormSnapshot = serializeCatForm();
  openSheet($('catSheet'));
}
async function tryCloseCat() {
  if (isCatDirty() && !(await confirmDiscard())) return;
  closeSheet($('catSheet'));
}
function submitCat(ev) {
  ev.preventDefault();
  const name = $('cName').value.trim();
  if (!name) { toast('נא להזין שם קטגוריה'); return; }
  if (editingCatId) store.updateNoteCat(editingCatId, { name, color: catPick });
  else { const c = store.addNoteCat({ name, color: catPick }); if (!editingNoteId && $('noteSheet').hidden === false) {} }
  catFormSnapshot = serializeCatForm();
  closeSheet($('catSheet'));
  renderCatManageList();
  if ($('noteSheet').hidden === false) renderNoteCatChips(currentNoteCat());
  renderNotes();
  toast('הקטגוריה נשמרה');
}
async function deleteCurrentCat() {
  if (!editingCatId) return;
  const cnt = notesAll().filter((n) => n.category === editingCatId).length;
  const ok = await showConfirm({ title: 'למחוק את הקטגוריה?', message: cnt ? `${cnt} פתקים יעברו ל"ללא קטגוריה".` : 'הקטגוריה תוסר.', confirmText: 'מחיקה', danger: true, icon: 'trash' });
  if (!ok) return;
  store.deleteNoteCat(editingCatId);
  if (noteFilter === editingCatId) noteFilter = null;
  catFormSnapshot = serializeCatForm();
  closeSheet($('catSheet'));
  renderCatManageList(); renderNotes();
  if ($('noteSheet').hidden === false) renderNoteCatChips(currentNoteCat());
  toast('הקטגוריה נמחקה');
}

function autoGrow(ta) { ta.style.height = 'auto'; ta.style.height = Math.min(300, ta.scrollHeight) + 'px'; }

async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
    else { const t = document.createElement('textarea'); t.value = text; t.style.position = 'fixed'; t.style.opacity = '0'; document.body.appendChild(t); t.select(); document.execCommand('copy'); t.remove(); }
    toast('הועתק');
  } catch { toast('ההעתקה נכשלה'); }
}

function switchView(id) {
  currentView = id;
  syncBack(); // leaving Home arms back; returning disarms it
  ['viewHome', 'viewReports', 'viewMore', 'viewNotes'].forEach((v) => { $(v).hidden = v !== id; });
  document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('on', b.dataset.view === id));
  if (id === 'viewMore') renderMore();
  if (id === 'viewNotes') renderNotes();
  window.scrollTo(0, 0);
}

// ------------------------------------------------------------------ wire up
function bind() {
  $('punchBtn').onclick = punch;
  $('editStart').onclick = openStartEdit;

  $('prevMonth').onclick = () => shiftReports(-1);
  $('nextMonth').onclick = () => shiftReports(1);
  // tapping the month name opens the calendar to jump to any month; on a
  // range, it opens the range to change it
  $('monthLabel').onclick = () => (viewRange ? openRangeSheet() : openDatePicker({
    title: 'מעבר לחודש',
    valueISO: `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}-01`,
    onConfirm: (iso) => { const d = parseDate(iso); viewYear = d.getFullYear(); viewMonth = d.getMonth(); renderMonth(); renderAll(); },
  }));
  // date range: the calendar chip opens it; on a range, the same chip (now ✕) closes it
  $('rangeBtn').onclick = () => (viewRange ? exitRange() : openRangeSheet());
  $('closeRange').onclick = () => closeSheet($('rangeSheet'));
  $('rangeForm').onsubmit = submitRange;
  $('rangeClear').onclick = exitRange;
  $('rangePresets').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-from]'); if (b) setRangeDraft(b.dataset.from, b.dataset.to);
  });
  $('rangeFromBtn').onclick = () => openDatePicker({
    title: 'מתאריך', valueISO: rangeDraft.from,
    onConfirm: (iso) => setRangeDraft(iso, iso > rangeDraft.to ? iso : rangeDraft.to),
  });
  $('rangeToBtn').onclick = () => openDatePicker({
    title: 'עד תאריך', valueISO: rangeDraft.to,
    onConfirm: (iso) => setRangeDraft(iso < rangeDraft.from ? iso : rangeDraft.from, iso),
  });

  // bottom-nav tabs
  document.getElementById('bottomNav').addEventListener('click', (e) => {
    const b = e.target.closest('.nav-item[data-view]'); if (b) switchView(b.dataset.view);
  });

  // "עוד" page: month nav, payroll settings, year switch
  $('moPrev').onclick = () => shiftMonth(-1);
  $('moNext').onclick = () => shiftMonth(1);
  $('moLabel').onclick = () => openDatePicker({
    title: 'מעבר לחודש',
    valueISO: `${viewYear}-${String(viewMonth + 1).padStart(2, '0')}-01`,
    onConfirm: (iso) => { const d = parseDate(iso); viewYear = d.getFullYear(); viewMonth = d.getMonth(); renderMonth(); renderAll(); renderMore(); },
  });
  $('payrollBtn').onclick = openPayroll;
  $('closePayroll').onclick = tryClosePayroll;
  $('payrollForm').onsubmit = submitPayroll;
  $('pTravelMode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]'); if (!b) return;
    payrollTravelMode = b.dataset.mode;
    renderTravelMode();
  });
  $('pPayMode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]'); if (!b) return;
    payrollPayMode = b.dataset.mode;
    renderPayMode();
  });
  $('moreCards').addEventListener('click', (e) => {
    const y = e.target.closest('button[data-yr]');
    if (y) { viewYear += Number(y.dataset.yr); renderMonth(); renderAll(); renderMore(); return; }
  });
  $('reportToggle').addEventListener('click', () => { setUiPref('reportCollapsed', !reportCollapsed()); applyReportCollapse(); });
  $('reportTabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) setReportTab(b.dataset.tab); });
  $('reportBody').addEventListener('click', (e) => {
    if (e.target.closest('#markVacBtn')) openVacQuick('vacation');
    else if (e.target.closest('#markSickBtn')) openVacQuick('sick');
  });
  $('closeVacQuick').onclick = () => closeSheet($('vacQuickSheet'));
  $('vacQuickForm').onsubmit = submitVacQuick;
  $('vqDateBtn').onclick = () => openDatePicker({
    title: 'תאריך התחלה',
    valueISO: vqDate,
    onConfirm: (iso) => { vqDate = iso; $('vqDateText').textContent = fmtDateShort(iso); renderVacQuickPreview(); },
  });
  $('vqSkipOff').addEventListener('change', renderVacQuickPreview);
  $('vacQuickForm').addEventListener('click', (e) => {
    const btn = e.target.closest('.stepper-btn'); if (!btn) return;
    const wrap = btn.closest('.stepper');
    const id = wrap.dataset.target;
    const min = Number(wrap.dataset.min), max = Number(wrap.dataset.max);
    const v = Math.min(max, Math.max(min, Number($(id).value) + Number(btn.dataset.step)));
    setStepper(id, v);
    renderVacQuickPreview();
  });

  $('addBtn').onclick = () => openEntry(null);
  $('closeSheet').onclick = tryCloseEntry;
  $('entryForm').onsubmit = submitEntry;
  $('deleteEntry').onclick = deleteCurrentEntry;

  // custom picker fields
  $('fDateBtn').onclick = () => openDatePicker({ valueISO: $('fDate').value, onConfirm: (iso) => setFDate(iso) });
  $('fStartBtn').onclick = () => openTimePicker({ title: 'שעת כניסה', value: $('fStart').value, onConfirm: (v) => { setFStart(v); applyAutoBreak(); updateCalc(); } });
  $('fEndBtn').onclick = () => openTimePicker({ title: 'שעת יציאה', value: $('fEnd').value, onConfirm: (v) => { setFEnd(v); applyAutoBreak(); updateCalc(); } });

  $('fRate').addEventListener('input', updateCalc);
  $('payPctChips').addEventListener('click', (e) => { const b = e.target.closest('button[data-pct]'); if (b) { setFPayPct(b.dataset.pct); updateCalc(); } });
  $('breakChips').addEventListener('click', (e) => { const b = e.target.closest('button[data-min]'); if (!b) return; breakManuallySet = true; setFBreak(b.dataset.min); updateCalc(); });
  $('typeSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-type]'); if (b) setFormType(b.dataset.type); });
  $('jobChips').addEventListener('click', (e) => { const b = e.target.closest('button[data-job]'); if (b) { setJobChip(b.dataset.job); updateCalc(); } });
  $('moreToggle').onclick = () => setMore(!moreOpen);

  // job filters (Reports + עוד) and management
  ['jobFilterR', 'jobFilterM'].forEach((id) => $(id).addEventListener('click', (e) => { const b = e.target.closest('button[data-job]'); if (b) setJobFilter(b.dataset.job); }));
  $('addJobBtn').onclick = () => openJob(null);
  $('jobsList').addEventListener('click', (e) => { const r = e.target.closest('.job-row[data-job]'); if (r) openJob(r.dataset.job); });
  $('closeJob').onclick = tryCloseJob;
  $('jobForm').onsubmit = submitJob;
  $('deleteJob').onclick = deleteCurrentJob;

  // ---- פנקס / notes ----
  $('addNoteBtn').onclick = () => openNote(null);
  $('layoutToggle').onclick = toggleNoteLayout;
  $('noteSearch').addEventListener('input', (e) => { noteQuery = e.target.value; renderNotes(); });
  $('noteCatFilter').addEventListener('click', (e) => { const b = e.target.closest('button[data-cat]'); if (b) setNoteFilter(b.dataset.cat); });
  $('notesWrap').addEventListener('click', (e) => {
    const cp = e.target.closest('.nf-copy');
    if (cp) { e.stopPropagation(); copyText(cp.dataset.copy); return; }
    const up = e.target.closest('.upcoming-item[data-id]');
    if (up) { openNoteView(up.dataset.id); return; }
    const card = e.target.closest('.note-card[data-id]');
    if (card) openNoteView(card.dataset.id);
  });
  // note view (read) sheet
  $('nvClose').onclick = () => closeSheet($('noteViewSheet'));
  $('nvEdit').onclick = () => { const id = viewingNoteId; closeSheet($('noteViewSheet')); openNote(id); };
  $('noteViewBody').addEventListener('click', (e) => {
    const cp = e.target.closest('.nf-copy');
    if (cp) { copyText(cp.dataset.copy); return; }
    const tog = e.target.closest('[data-vtoggle]');
    if (tog && viewingNoteId) {
      const n = notesAll().find((x) => x.id === viewingNoteId); if (!n) return;
      const cl = (n.checklist || []).map((c) => ({ ...c }));
      const i = Number(tog.dataset.vtoggle); cl[i].done = !cl[i].done;
      store.updateNote(viewingNoteId, { checklist: cl });
      openNoteView(viewingNoteId); // re-render the view in place
    }
  });
  $('manageCatsLink').onclick = openCatManage;
  $('closeNote').onclick = tryCloseNote;
  $('noteForm').onsubmit = submitNote;
  $('deleteNote').onclick = deleteCurrentNote;
  $('nBody').addEventListener('input', (e) => autoGrow(e.target));
  $('nRemindBtn').onclick = pickNoteReminder;
  $('nRemindWeeklyTime').onclick = pickNoteReminderWeeklyTime;
  $('nRemindDays').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-day]'); if (b) toggleNoteRemindDay(Number(b.dataset.day));
  });
  $('nRemindMode').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-mode]'); if (!b) return;
    const mode = b.dataset.mode;
    const r = noteDraft.remind;
    if (mode === 'none' && r) {
      const hasContent = (r.mode === 'once' && r.at) || (r.mode === 'weekly' && r.days && r.days.length);
      if (hasContent) {
        const ok = await showConfirm({ title: 'להסיר את התזכורת?', message: 'התזכורת שנקבעה לפתק זה תבוטל.', confirmText: 'הסרה', danger: true, icon: 'trash' });
        if (!ok) return;
      }
    }
    setNoteRemindMode(mode);
  });
  $('nCatChips').addEventListener('click', (e) => {
    if (e.target.closest('#newCatChip')) { openCat(null); return; }
    const b = e.target.closest('button[data-cat]'); if (b) setNoteCat(b.dataset.cat);
  });
  // custom fields
  $('addField').onclick = () => { noteDraft.fields.push({ label: '', value: '' }); renderNoteFields(); };
  $('nFields').addEventListener('input', (e) => {
    const i = Number(e.target.dataset.i);
    if (e.target.classList.contains('nfield-label')) noteDraft.fields[i].label = e.target.value;
    else if (e.target.classList.contains('nfield-value')) noteDraft.fields[i].value = e.target.value;
  });
  $('nFields').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-del-field]');
    if (b) {
      const i = Number(b.dataset.delField);
      const f = noteDraft.fields[i];
      if ((f.label || '').trim() || (f.value || '').trim()) {
        const ok = await showConfirm({ title: 'להסיר את השדה?', message: 'השדה והערך שלו יימחקו.', confirmText: 'הסרה', danger: true, icon: 'trash' });
        if (!ok) return;
      }
      noteDraft.fields.splice(i, 1); renderNoteFields();
    }
  });
  // checklist
  $('addCheck').onclick = () => { noteDraft.checklist.push({ text: '', done: false }); renderNoteChecklist(); };
  $('nChecklist').addEventListener('input', (e) => { if (e.target.classList.contains('ncheck-text')) noteDraft.checklist[Number(e.target.dataset.i)].text = e.target.value; });
  $('nChecklist').addEventListener('click', async (e) => {
    const tog = e.target.closest('[data-toggle]');
    if (tog) { const i = Number(tog.dataset.toggle); noteDraft.checklist[i].done = !noteDraft.checklist[i].done; renderNoteChecklist(); return; }
    const del = e.target.closest('[data-del-check]');
    if (del) {
      const i = Number(del.dataset.delCheck);
      if ((noteDraft.checklist[i].text || '').trim()) {
        const ok = await showConfirm({ title: 'למחוק את הפריט?', message: 'הפריט ברשימה יימחק.', confirmText: 'מחיקה', danger: true, icon: 'trash' });
        if (!ok) return;
      }
      noteDraft.checklist.splice(i, 1); renderNoteChecklist();
    }
  });
  // tags
  $('nTagInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      const v = e.target.value.trim().replace(/^#/, '');
      if (v && !noteDraft.tags.includes(v)) { noteDraft.tags.push(v); renderNoteTags(); }
      e.target.value = '';
    } else if (e.key === 'Backspace' && !e.target.value && noteDraft.tags.length) {
      noteDraft.tags.pop(); renderNoteTags();
    }
  });
  $('nTagsWrap').addEventListener('click', (e) => { const b = e.target.closest('[data-del-tag]'); if (b) { noteDraft.tags.splice(Number(b.dataset.delTag), 1); renderNoteTags(); } });
  // category management (opened from the note editor's "ניהול" link)
  $('closeCatManage').onclick = () => closeSheet($('catManageSheet'));
  $('addCatBtn').onclick = () => openCat(null);
  $('catManageList').addEventListener('click', (e) => { const r = e.target.closest('.cat-row[data-cat]'); if (r) openCat(r.dataset.cat); });
  $('closeCat').onclick = tryCloseCat;
  $('catForm').onsubmit = submitCat;
  $('deleteCat').onclick = deleteCurrentCat;
  $('cSwatches').addEventListener('click', (e) => { const b = e.target.closest('[data-swatch]'); if (b) { catPick = b.dataset.swatch; renderSwatches(catPick); } });


  $('settingsBtn').onclick = openSettings;
  $('themeToggle').onclick = toggleTheme;
  $('closeSettings').onclick = tryCloseSettings;
  $('settingsForm').onsubmit = submitSettings;
  $('paletteRow').addEventListener('click', (e) => { const b = e.target.closest('button[data-pal]'); if (b) selectPalette(b.dataset.pal); });
  $('authBtn').onclick = handleAuth;
  $('deleteAcctBtn').onclick = deleteAccountFlow;
  // Remember which settings groups are open, per device.
  $('settingsForm').querySelectorAll('details.set-group').forEach((d) => d.addEventListener('toggle', () => {
    const cur = uiPrefs.settingsOpen && typeof uiPrefs.settingsOpen === 'object' ? uiPrefs.settingsOpen : { pay: true };
    setUiPref('settingsOpen', { ...cur, [d.dataset.group]: d.open });
  }));
  $('sReminder').addEventListener('change', () => {
    const on = $('sReminder').checked;
    $('reminderTimeField').hidden = !on;
    if (on) { enableReminderFlow(); return; }
    // Turning them off has to take back what the system is already holding;
    // an alarm doesn't consult the app before firing. On the web nothing is
    // held anywhere — the loop simply stops finding the reminder due.
    if (isNative()) cancelAllScheduled().then(() => { lastPlanKey = ''; });
  });
  // כפתור בדיקת התראה מוסתר מה-UI (הקוד נשמר); מקשרים רק אם הוא קיים.
  { const b = $('testReminderBtn'); if (b) b.onclick = sendTestReminder; }
  // Saves immediately on confirm (like the theme/reminder toggles beside it) —
  // no need to also press "שמירה" below for this field, so there's no
  // ambiguity about whether the picked time was kept.
  $('sReminderTime').onclick = () => openTimePicker({
    title: 'שעת התזכורת', value: reminderPick,
    onConfirm: (v) => {
      reminderPick = v; $('sReminderTimeText').textContent = v;
      store.saveSettings({ reminderTime: v });
      settingsFormSnapshot = serializeSettingsForm();
      toast('שעת התזכורת עודכנה ✓');
    },
  });
  $('offDaysChips').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-day]'); if (!b) return;
    const d = Number(b.dataset.day);
    offDaysPick = offDaysPick.includes(d) ? offDaysPick.filter((x) => x !== d) : [...offDaysPick, d];
    renderOffDaysChips();
  });
  // "שכחתי לצאת" −/+ steppers: each keeps its own min/max, and the pair stays
  // consistent (close-after always ends up strictly greater than remind-after).
  $('settingsForm').addEventListener('click', (e) => {
    const btn = e.target.closest('.stepper-btn'); if (!btn) return;
    const wrap = btn.closest('.stepper');
    const id = wrap.dataset.target;
    const min = Number(wrap.dataset.min), max = Number(wrap.dataset.max);
    const v = Math.min(max, Math.max(min, Number($(id).value) + Number(btn.dataset.step)));
    setStepper(id, v);
    if (id === 'sShiftRemind' && v >= Number($('sShiftMax').value)) setStepper('sShiftMax', Math.min(24, v + 1));
    if (id === 'sShiftMax' && v <= Number($('sShiftRemind').value)) setStepper('sShiftRemind', Math.max(1, v - 1));
    if (id === 'sMonthEnd') renderMonthEnd();
  });
  $('sMonthMode').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]'); if (!b) return;
    monthEndMode = b.dataset.mode;
    renderMonthEnd();
  });
  $('reminderDismiss').onclick = () => { reminderDismissedFor = todayISO(); $('reminderBanner').hidden = true; };
  $('reminderBanner').addEventListener('click', (e) => { if (e.target.id !== 'reminderDismiss') openEntry(null); });
  $('autoCloseDismiss').onclick = (e) => { e.stopPropagation(); setAutoCloseId(null); $('autoCloseBanner').hidden = true; };
  $('autoCloseBanner').addEventListener('click', (e) => { if (e.target.id === 'autoCloseDismiss') return; if (autoCloseId) openEntry(autoCloseId); });

  $('exportBtn').onclick = openExport;  $('closeExport').onclick = () => closeSheet($('exportSheet'));
  $('doExportPdf').onclick = runExportPdf;
  $('doExportCsv').onclick = runExportCsv;

  $('backupExport').onclick = runBackupExport;
  $('backupImport').onclick = () => $('backupFile').click();
  $('backupFile').onchange = (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = ''; // let the same file be picked again after a failed import
    if (f) runBackupImport(f);
  };

  const entriesEl = $('entries');
  entriesEl.addEventListener('click', (e) => {
    if (selectMode) {
      const daySel = e.target.closest('.day-sel');
      if (daySel) { toggleDaySelection(daySel.dataset.date); return; }
      const tile = e.target.closest('.etile');
      if (tile) { toggleEntrySelection(tile.dataset.id); return; }
      const wrap = e.target.closest('.swipe-wrap');
      if (wrap) toggleEntrySelection(wrap.dataset.id);
      return;
    }
    // compact layout: actions inside an expanded tile, else expand/collapse it
    const act = e.target.closest('[data-eact]');
    if (act) {
      const id = act.closest('.etile').dataset.id;
      if (act.dataset.eact === 'edit') openEntry(id); else deleteEntryById(id);
      return;
    }
    const tile = e.target.closest('.etile');
    if (tile) { toggleEntryExpand(tile.dataset.id); return; }
    const delBtn = e.target.closest('.swipe-del');
    if (delBtn) { const sw = delBtn.closest('.swipe-wrap'); if (sw) deleteEntryById(sw.dataset.id); return; }
    if (Date.now() < swipeSuppressUntil) return;      // trailing click after a swipe
    const openWrap = e.target.closest('.swipe-wrap.open');
    if (openWrap) { closeSwipe(); return; }           // first tap just closes the revealed action
    const card = e.target.closest('.entry');
    if (card) openEntry(card.dataset.id);
  });
  $('entryLayoutToggle').onclick = toggleEntryLayout;
  $('selectModeBtn').onclick = () => { selectMode ? exitSelectMode() : enterSelectMode(); };
  $('selectCancel').onclick = exitSelectMode;
  $('selectDeleteBtn').onclick = deleteSelectedEntries;
  entriesEl.addEventListener('touchstart', onSwipeStart, { passive: true });
  entriesEl.addEventListener('touchmove', onSwipeMove, { passive: false });
  entriesEl.addEventListener('touchend', onSwipeEnd);
  entriesEl.addEventListener('touchcancel', onSwipeEnd);

  // backdrop taps: editor sheets with deferred fields use the unsaved-changes
  // guard; read-only / action sheets (export, note view, category list) close
  // directly since they hold nothing that can be lost.
  Object.entries(SHEET_GUARDS).forEach(([id, g]) => $(id).addEventListener('click', (e) => { if (e.target.id === id) g.tryClose(); }));
  DIRECT_CLOSE_SHEETS.forEach((id) => $(id).addEventListener('click', (e) => { if (e.target.id === id) closeSheet($(id)); }));

  // A pinned sheet header gets a soft shadow once content scrolls under it.
  document.querySelectorAll('.sheet').forEach((sh) => {
    const head = sh.querySelector(':scope > .sheet-head');
    if (head) sh.addEventListener('scroll', () => head.classList.toggle('scrolled', sh.scrollTop > 24), { passive: true });
  });

  // drag-down-to-dismiss on every bottom sheet
  Object.entries(SHEET_GUARDS).forEach(([id, g]) => enableSheetDrag($(id), { guard: g.isDirty, guarded: g.tryClose, hide: () => closeSheet($(id)) }));
  [...DIRECT_CLOSE_SHEETS, 'timePicker', 'datePicker'].forEach((id) => enableSheetDrag($(id), { hide: () => { $(id).hidden = true; } }));

  document.addEventListener('visibilitychange', () => { if (!document.hidden) renderHero(); });
}

// Point every read and write at native storage, carrying across whatever the
// WebView's localStorage already holds. Has to happen before the first read:
// once store.init() has run, the app is showing whatever the driver in force
// at that moment returned.
//
// A failure here is not fatal — it leaves the localStorage driver in place,
// which is exactly where the app was before this existed. Losing durability
// is worth surviving; refusing to start is not.
async function initStorage() {
  const native = nativeStorageDriver();
  if (!native) return;
  try {
    const res = await migrateStorage({
      from: localDriver, to: native, keys: STORAGE_KEYS, flagKey: 'wl_migrated_native',
    });
    if (res.migrated) console.log(`storage: moved ${res.keys.length} keys into native storage`);
    setStorageDriver(native);
  } catch (e) {
    console.warn('native storage unavailable, staying on localStorage:', e);
  }
}

// --------------------------------------------------------- launcher shortcuts
// Long-pressing the app icon offers the two things worth doing without first
// finding your way around: start or end a shift, and add an entry by hand.
// The web build gets the same two from the installed PWA's manifest, which is
// why the action is read from a query string as well as a worklog:// URI.
export function actionFromUrl(u) {
  if (!u) return '';
  try {
    const url = new URL(u, 'http://localhost/');
    const q = url.searchParams.get('do');
    if (q) return q;
    if (url.protocol === 'worklog:') return url.hostname || url.pathname.replace(/[^a-z]/gi, '');
    return '';
  } catch { return ''; }
}

function runLaunchAction(action) {
  if (action === 'punch') { punch(); return true; }
  if (action === 'add') { openEntry(null); return true; }
  // An action this build doesn't know is not an error: an older app opened by
  // a newer shortcut should just open, not complain.
  return false;
}

async function initLaunchActions() {
  // The web case: ?do=… on the URL. Cleared immediately so reloading the page
  // doesn't clock you in a second time.
  const fromQuery = actionFromUrl(location.search);
  if (fromQuery) {
    try { history.replaceState(history.state, '', location.pathname); } catch {}
    runLaunchAction(fromQuery);
  }
  if (!isNative()) return;
  onLaunchUrl((url) => runLaunchAction(actionFromUrl(url)));
  const url = await launchUrl();
  if (url) runLaunchAction(actionFromUrl(url));
}

async function main() {
  initIcons();
  initPickers();
  bind();
  await initStorage();
  const av = $('appVersion'); if (av) av.textContent = `גרסה ${APP_VERSION}`;
  store.onChange(() => { syncEndDay(); applyTheme(); renderHero(); renderJobFilter(); updateEntryLayoutToggle(); renderAll(); renderMore(); renderNotes(); renderSyncStatus(); updateAccountUI(); refreshReminder(); rescheduleNative(); });
  // Both reads must finish before the first paint: the hero renders from the
  // open shift, and the auto-close banner from its flag.
  await Promise.all([loadLocalUiState(), store.init()]);
  syncEndDay(); applyTheme(); renderMonth(); renderHero(); renderJobFilter(); updateEntryLayoutToggle(); renderAll(); updateAccountUI();
  startReminderLoop();
  initBackHandling();
  // No service worker in the native shell — the assets ship inside the APK,
  // so a network-first cache in front of them can only get in the way.
  if (!isNative() && 'serviceWorker' in navigator) { initUpdateChecking(); dropStalePushSubscription(); }
  initNativeShell({ dark: store.settings.theme === 'dark' });
  // After the first render and after the data is loaded: a shortcut that
  // clocks in has to act on the real open-shift state, not an empty one.
  initLaunchActions();
  // Storage writes are async now, so make sure a change made a moment before
  // the app is backgrounded or closed is actually on disk — and that any
  // schedule change waiting on the debounce reaches the system.
  onAppPause(() => Promise.all([store.flush(), pendingWrites, flushReschedule()]));
}
main();

// A new SW installs and activates itself automatically in the background
// (sw.js calls skipWaiting()+clients.claim() unconditionally) — but the
// already-loaded page's HTML/JS stay exactly as they were until reloaded,
// so there was previously no way to tell whether you were actually on the
// latest version. navigator.serviceWorker.oncontrollerchange fires the
// moment a new worker takes over an open tab; the only wrinkle is that it
// ALSO fires once on a page's very first-ever load (uncontrolled → controlled),
// which isn't a real "update" — guarded against below by only reacting once
// this tab already had a controller.
function initUpdateChecking() {
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((reg) => {
    // Re-check for a newer sw.js whenever the app is brought back to the
    // foreground, not just on the browser's own (less predictable) schedule
    // — this is exactly the "reopened the app, is it current?" moment.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch(() => {});

  const hadController = !!navigator.serviceWorker.controller;
  let shown = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || shown) return;
    shown = true;
    $('updateBanner').hidden = false;
  });
  $('updateBannerBtn').onclick = () => location.reload();
}
