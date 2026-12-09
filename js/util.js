// Hebrew names & date/time helpers

export const MONTHS = [
  'ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני',
  'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'
];

export const DOW = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
// Single-letter day names (the usual Hebrew calendar shorthand) — for the
// compact entry tiles, where a full day name wouldn't fit.
export const DOW_SHORT = ['א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ש'];

// Entry types
export const TYPE_META = {
  work:     { label: 'עבודה', emoji: '💼' },
  vacation: { label: 'חופשה', emoji: '🏖️' },
  sick:     { label: 'מחלה', emoji: '🤒' },
};
export function entryType(e) { return e.type && TYPE_META[e.type] ? e.type : 'work'; }
export function isWork(e) { return entryType(e) === 'work'; }

// "2026-07-02" -> local Date (noon, avoids TZ edge cases)
export function parseDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d, 12, 0, 0);
}

export function toISO(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function todayISO() {
  return toISO(new Date());
}

// "HH:MM" -> minutes since midnight
export function timeToMin(t) {
  if (!t) return null;
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

// minutes since midnight -> "HH:MM"
export function minToTime(mins) {
  const m = ((mins % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// Raw (pre-break) shift length in minutes, handling an overnight crossing.
export function rawShiftMinutes(start, end) {
  const s = timeToMin(start);
  let e = timeToMin(end);
  if (s == null || e == null) return 0;
  if (e < s) e += 1440; // overnight shift (equal times = 0, not 24h)
  return e - s;
}

// Worked minutes for an entry (handles crossing midnight + break)
export function workedMinutes(entry) {
  if (entry.type && entry.type !== 'work') return 0; // vacation / sick = no worked hours
  const raw = rawShiftMinutes(entry.start, entry.end);
  const net = raw - (Number(entry.breakMin) || 0);
  return Math.max(0, net);
}

// A shift of 6+ hours legally requires an unpaid break; suggest one
// automatically (default 24 min, user-configurable via settings.autoBreakMin)
// so the user isn't left to remember to deduct it by hand every time.
export const AUTO_BREAK_THRESHOLD_MIN = 360; // 6h
export const DEFAULT_AUTO_BREAK_MIN = 24;
export function suggestedBreakMinutes(rawMinutes, settings) {
  if (rawMinutes < AUTO_BREAK_THRESHOLD_MIN) return 0;
  const v = settings && settings.autoBreakMin != null ? Number(settings.autoBreakMin) : DEFAULT_AUTO_BREAK_MIN;
  return Number.isFinite(v) && v >= 0 ? v : DEFAULT_AUTO_BREAK_MIN;
}

// minutes -> "7:30" style hours label
export function fmtHours(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}:${String(m).padStart(2, '0')}`;
}

// minutes -> decimal hours (for pay), e.g. 90 -> 1.5
export function decimalHours(mins) {
  return mins / 60;
}

export function fmtMoney(amount, currency = '₪') {
  const rounded = Math.round(amount * 100) / 100;
  const str = Number.isInteger(rounded) ? rounded.toLocaleString('he-IL')
    : rounded.toLocaleString('he-IL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${currency}${str}`;
}

export function monthKey(year, month) {
  return `${year}-${String(month + 1).padStart(2, '0')}`;
}

// entry belongs to given year/month?
export function inMonth(entry, year, month) {
  return entry.date.startsWith(monthKey(year, month));
}

// ---------------------------------------------------------------- pay month
// Many employers close the month on a fixed day, not on the last one: with a
// close on the 25th, "December" on the payslip is 26 Nov – 25 Dec. Counting
// calendar months against such a payslip never adds up, so every monthly sum
// in the app (report, pay, target, exports) asks here which dates a month is.
//
// settings.monthEndDay holds the closing day, 1–28 (every month has one);
// 0 or missing is an ordinary calendar month. A pay month is named after the
// month it closes in — the 26th already belongs to the next one.
export function monthEndDayOf(settings) {
  const n = Math.round(Number(settings && settings.monthEndDay));
  return n >= 1 && n <= 28 ? n : 0;
}

// { from, to } ISO dates (inclusive) of month (y, m) when months close on endDay.
export function monthRange(y, m, endDay = 0) {
  if (!endDay) return { from: toISO(new Date(y, m, 1, 12)), to: toISO(new Date(y, m + 1, 0, 12)) };
  return { from: toISO(new Date(y, m - 1, endDay + 1, 12)), to: toISO(new Date(y, m, endDay, 12)) };
}

// The month (y, m) a date's work is paid in.
export function monthOf(date, endDay = 0) {
  let y = date.getFullYear(), m = date.getMonth();
  if (endDay && date.getDate() > endDay) { m++; if (m > 11) { m = 0; y++; } }
  return { y, m };
}

export function inRange(entry, r) { return entry.date >= r.from && entry.date <= r.to; }

// Calendar days from `from` to `to`, both included.
export function daysInRange(r) { return Math.round((parseDate(r.to) - parseDate(r.from)) / 86400000) + 1; }

// "26.11" — the short numeric date a payslip prints; the year only on request.
export function dotDate(iso, withYear = false) {
  const d = parseDate(iso);
  return `${d.getDate()}.${d.getMonth() + 1}${withYear ? '.' + String(d.getFullYear()).slice(2) : ''}`;
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ISO date of the Sunday that starts the week containing `date` (week: Sun–Sat)
export function weekStartISO(date) {
  const d = new Date(date);
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - d.getDay()); // back to Sunday
  return toISO(d);
}

// "6–12 ביולי" style label for a week starting at Sunday `iso`
export function weekLabel(iso) {
  const start = parseDate(iso);
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  if (start.getMonth() === end.getMonth()) {
    return `${start.getDate()}–${end.getDate()} ב${MONTHS[start.getMonth()]}`;
  }
  return `${start.getDate()} ב${MONTHS[start.getMonth()]} – ${end.getDate()} ב${MONTHS[end.getMonth()]}`;
}
