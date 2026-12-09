// Pure financial/insight calculations for the "עוד" page.
// All amounts are estimates (משוער). Israeli-style defaults, fully configurable.
import { workedMinutes, decimalHours, entryType, isWork, inRange, parseDate, MONTHS, monthRange, monthOf, monthEndDayOf } from './util.js';
import { dailyHourTargetOf, monthQuota } from './workdays.js';

export const DEFAULT_PAYROLL = {
  payMode: 'hourly',      // 'hourly' | 'global' — 'global' pays a fixed monthly salary regardless of hours actually worked
  globalSalary: 0,        // קבוע חודשי (₪), used when payMode === 'global'
  incomeTax: 0,          // מס הכנסה — אחוז אפקטיבי
  socialHealth: 3.5,     // ביטוח לאומי + בריאות (עובד)
  pensionEmployee: 6,    // הפרשת עובד לפנסיה
  pensionEmployer: 6.5,  // הפרשת מעסיק לפנסיה
  severance: 8.33,       // פיצויים (מעסיק)
  overtime: false,       // חישוב שעות נוספות לפי חוק
  otThreshold: 8,        // שעות רגילות ליום
  recreationDayRate: 418,// מחיר יום הבראה (₪)
  recreationDays: 5,     // ימי הבראה בשנה
  annualVacationDays: 12,// ימי חופשה שנתיים
  sickDayHours: 8.4,     // שעות מזוכות ליום מחלה (יום בתשלום) — 8:24
  travelMode: 'none',    // 'none' | 'perDay' | 'monthly' — only one travel calculation is ever active
  travelPerDay: 0,       // החזר נסיעות ליום עבודה (₪), used when travelMode === 'perDay'
  travelMonthly: 0,      // סכום נסיעות חודשי קבוע (₪), used when travelMode === 'monthly'
};

export function payrollOf(settings) {
  const p = { ...DEFAULT_PAYROLL, ...(settings.payroll || {}) };
  // Back-compat: users who set a per-day travel amount before travelMode
  // existed had no way to record a mode — infer 'perDay' so their existing
  // value keeps working exactly as before, without needing to re-select it.
  if (!settings.payroll || settings.payroll.travelMode == null) {
    p.travelMode = p.travelPerDay > 0 ? 'perDay' : 'none';
  }
  return p;
}

// A shift's pay percentage — 100 for an ordinary shift, 200 for one paid
// double (election day). Stored on the entry as payPct; anything missing or
// invalid is an ordinary shift, so every entry recorded before this existed
// keeps paying exactly what it did.
export const PAY_PCTS = [100, 200];
export function payFactor(e) {
  const p = Number(e && e.payPct);
  return p > 0 ? p / 100 : 1;
}

export function rateOf(e, settings) {
  if (e.rate != null && e.rate !== '') return Number(e.rate) || 0;
  if (e.jobId && Array.isArray(settings.jobs)) {
    const j = settings.jobs.find((x) => x.id === e.jobId);
    if (j && j.rate !== '' && j.rate != null) return Number(j.rate) || 0;
  }
  return Number(settings.rate) || 0;
}

// What one work entry pays on its own: hours × its hourly rate × its pay
// percentage. The single per-row figure the list, the tiles and both exports
// show, so a 200% shift reads the same everywhere.
export function entryPay(e, settings) {
  return decimalHours(workedMinutes(e)) * rateOf(e, settings) * payFactor(e);
}

// ---------------------------------------------------------------- scope
// The stretch of dates a sum is taken over. Either a pay month —
// { from, to, y, m, month: true }, with the dates the employer's month really
// covers (see monthRange) — or any range the user picked: { from, to, month: false }.
// A range is a month's sum only where it can honestly be one: a fixed monthly
// salary or a fixed monthly travel amount has no share for "the 3rd to the
// 17th", so those apply to whole pay months only.
export function monthScope(settings, y, m) {
  return { ...monthRange(y, m, monthEndDayOf(settings)), y, m, month: true };
}
export function rangeScope(settings, from, to) {
  if (from > to) [from, to] = [to, from];
  const endDay = monthEndDayOf(settings);
  const { y, m } = monthOf(parseDate(to), endDay);
  const r = monthRange(y, m, endDay);
  // A range that is exactly one pay month is that month, in full.
  if (r.from === from && r.to === to) return { from, to, y, m, month: true };
  return { from, to, month: false };
}

// --- overtime: split a single day's hours into 100% / 125% / 150% tiers ---
export function splitOvertime(hours, threshold = 8) {
  const reg = Math.min(hours, threshold);
  const t125 = Math.min(Math.max(hours - threshold, 0), 2);
  const t150 = Math.max(hours - threshold - 2, 0);
  return { reg, t125, t150 };
}

// Total hours expected across month (y, m) — its real work days (no off
// weekdays, no holidays) × the daily rate. See workdays.js. 0 with no goal set
// (nothing to compare a shortfall against).
function expectedMonthlyHours(settings, y, m) { return monthQuota(settings, y, m).hours; }

// ---------------------------------------------------------------- sick pay
// חוק דמי מחלה: within one illness, the first day is unpaid, the second and
// third are paid at half, and from the fourth day on in full.
export const SICK_PAY_LADDER = [0, 0.5, 0.5];
export function sickPayFactor(dayInEpisode) {
  if (!(dayInEpisode >= 1)) return 0;
  return dayInEpisode <= SICK_PAY_LADDER.length ? SICK_PAY_LADDER[dayInEpisode - 1] : 1;
}

// True when nothing but non-working days separates two sick days. Being off
// sick on Thursday and again on Sunday, with Friday and Saturday not worked,
// is one illness — not two first days, each of them unpaid. Any other gap
// means recovering and falling ill again, which the ladder restarts for.
function onlyOffDaysBetween(aISO, bISO, off) {
  const a = parseDate(aISO), b = parseDate(bISO);
  const gap = Math.round((b - a) / 86400000);
  if (gap <= 0) return false;
  if (gap === 1) return true;
  // A long gap is a new illness however the days in it fall — without this,
  // someone whose whole week is off-days would have every sick day they ever
  // record treated as one unbroken illness.
  if (gap > 7) return false;
  for (let i = 1; i < gap; i++) {
    const d = new Date(a); d.setDate(a.getDate() + i);
    if (!off.includes(d.getDay())) return false;
  }
  return true;
}

// Which day of an illness each recorded sick day is.
//
// Deliberately takes ALL entries, not one month's: the ladder counts within
// an illness, so an illness running from the 30th to the 2nd has its fourth
// day in the following month, and a month looked at in isolation would pay
// that day as a first day — unpaid.
export function sickDayIndex(entries, settings) {
  const off = Array.isArray(settings && settings.offDays) ? settings.offDays : [];
  const dates = [...new Set(entries.filter((e) => entryType(e) === 'sick' && e.date).map((e) => e.date))].sort();
  const out = new Map();
  let idx = 0, prev = null;
  for (const d of dates) {
    idx = prev && onlyOffDaysBetween(prev, d, off) ? idx + 1 : 1;
    out.set(d, idx);
    prev = d;
  }
  return out;
}

// One scope's sick days, each with the day of the illness it is and what that
// pays — the detail the reports page shows, and the same numbers grossFor
// bills from.
export function sickMonth(entries, settings, y, m) { return sickFor(entries, settings, monthScope(settings, y, m)); }
export function sickFor(entries, settings, scope) {
  const p = payrollOf(settings);
  const idx = sickDayIndex(entries, settings);
  const perDay = Number(p.sickDayHours) || 0;
  const days = entries
    .filter((e) => entryType(e) === 'sick' && inRange(e, scope))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .map((e) => {
      const dayInEpisode = idx.get(e.date) || 1;
      const factor = sickPayFactor(dayInEpisode);
      const rate = p.payMode === 'global' ? 0 : rateOf(e, settings);
      return { date: e.date, dayInEpisode, factor, hours: perDay * factor, pay: perDay * factor * rate };
    });
  return {
    days,
    count: days.length,
    unpaid: days.filter((d) => d.factor === 0).length,
    half: days.filter((d) => d.factor === 0.5).length,
    full: days.filter((d) => d.factor === 1).length,
    paidHours: days.reduce((s, d) => s + d.hours, 0),
    fullHours: perDay * days.length,
    pay: days.reduce((s, d) => s + d.pay, 0),
  };
}

// Gross for a month. With overtime on, tiers are paid 125%/150%.
// Sick days (יום מחלה) are paid days off — credited at a fixed hours/day
// (settings.payroll.sickDayHours, default 8.4h) and taxed like regular income, but
// excluded from the overtime split since no actual shift was worked.
//
// A "global" (משכורת גלובלית) employee is paid a fixed monthly salary that
// doesn't scale UP with extra hours — but a real shortfall below the
// expected monthly hours (daily rate × the month's real work days, holidays
// excluded — see workdays.js) typically DOES
// reduce pay proportionally, at an hourly-equivalent rate derived from the
// fixed salary itself. Vacation days count as fully "covered" (not a
// shortfall) at that same daily rate, since they're excused, not missed.
// With no hour goal configured there's nothing to measure a shortfall
// against, so the full fixed amount is paid regardless of hours.
//
// Over a range that isn't a whole pay month a fixed salary has no honest
// share, so `estimable` comes back false and gross 0 — the caller shows the
// hours without a sum rather than a number that isn't one.
export function grossForMonth(entries, settings, y, m) { return grossFor(entries, settings, monthScope(settings, y, m)); }
export function grossFor(entries, settings, scope) {
  const p = payrollOf(settings);
  // Sick days are billed from the ladder, not at a flat day's pay — see
  // sickFor(). Computed from ALL entries so an illness that started last
  // month keeps counting into this one.
  const sick = sickFor(entries, settings, scope);
  let hours = 0, vacationDays = 0;
  // The part of the pay that exists only because a shift was paid above
  // 100% (e.g. 200% on election day) — kept apart so the report can say
  // where the money came from instead of folding it into one number.
  let premium = 0, premiumHours = 0;
  const sickGross = p.payMode === 'global' ? 0 : sick.pay;
  const dayHours = new Map();
  const dayPayFlat = new Map();
  entries.forEach((e) => {
    if (!inRange(e, scope)) return;
    if (isWork(e)) {
      const h = decimalHours(workedMinutes(e));
      hours += h;
      dayHours.set(e.date, (dayHours.get(e.date) || 0) + h);
      const r = rateOf(e, settings);
      const f = payFactor(e);
      if (f !== 1) { premium += h * r * (f - 1); premiumHours += h; }
      if (p.payMode !== 'global') {
        dayPayFlat.set(e.date, (dayPayFlat.get(e.date) || 0) + h * r * f);
      }
    } else if (entryType(e) === 'sick') {
      // The hours a sick day credits are reported in full — it's a day off
      // that was taken, whatever share of it was paid. What the ladder scales
      // is the money, and (below) how much of the month a global salary
      // counts as covered.
      hours += Number(p.sickDayHours) || 0;
    } else if (entryType(e) === 'vacation') {
      vacationDays++;
    }
  });

  let ot125 = 0, ot150 = 0;
  if (p.overtime) {
    for (const h of dayHours.values()) {
      const { t125, t150 } = splitOvertime(h, p.otThreshold);
      ot125 += t125; ot150 += t150;
    }
  }
  if (p.payMode === 'global' && !scope.month) {
    return { gross: 0, hours, ot125, ot150, sick, premium, premiumHours, estimable: false };
  }
  if (p.payMode === 'global') {
    const { y, m } = scope;
    const base = Number(p.globalSalary) || 0; // the cap — gross never exceeds this, no bonus for extra hours
    const expected = expectedMonthlyHours(settings, y, m);
    // Scaled like the report's goals when a monthly ceiling trims the month.
    const dailyTarget = dailyHourTargetOf(settings) * monthQuota(settings, y, m).factor;
    // Worked + vacation (excused, not a shortfall) + the PAID share of the
    // sick days. A fixed salary is docked for a shortfall, so billing the
    // ladder here is the same thing as paying it: an unpaid first sick day
    // leaves a full day uncovered, a half-paid one leaves half.
    const coveredHours = hours - sick.fullHours + sick.paidHours + vacationDays * dailyTarget;
    const rate = Number(settings.rate) || 0; // the actual configured hourly rate — not a derived salary/hours ratio
    let gross = base;
    if (expected > 0 && coveredHours < expected && rate > 0) {
      gross = Math.max(0, base - (expected - coveredHours) * rate);
    }
    // A fixed salary already covers the hours themselves; what a 200% day
    // adds on top is the extra share, at the configured hourly rate.
    gross += premium;
    return { gross, hours, ot125, ot150, sick, premium, premiumHours, estimable: true };
  }

  let gross = sickGross;
  for (const [date, h] of dayHours) {
    const flatPay = dayPayFlat.get(date) || 0;
    const avgRate = h > 0 ? flatPay / h : 0;
    if (p.overtime) {
      const { reg, t125, t150 } = splitOvertime(h, p.otThreshold);
      gross += (reg + t125 * 1.25 + t150 * 1.5) * avgRate;
    } else {
      gross += flatPay;
    }
  }
  // With overtime on, the premium is folded into each day's average rate and
  // multiplied by the tiers above; report the flat extra share either way.
  return { gross, hours, ot125, ot150, sick, premium, premiumHours, estimable: true };
}

// Travel/commute reimbursement for a month — either a fixed ₪ amount per day
// actually worked, or one fixed ₪ amount for the whole month (mutually
// exclusive, per travelMode). Kept separate from gross — untaxed, not
// pensionable — and added straight to net, matching how travel reimbursement
// works in Israeli payroll. A fixed monthly amount belongs to whole pay
// months only; over a partial range it's left out and flagged (monthlyLeftOut).
export function travelForMonth(entries, settings, y, m) { return travelFor(entries, settings, monthScope(settings, y, m)); }
export function travelFor(entries, settings, scope) {
  const p = payrollOf(settings);
  const days = new Set();
  entries.forEach((e) => { if (inRange(e, scope) && isWork(e)) days.add(e.date); });
  if (p.travelMode === 'monthly') {
    const amount = Number(p.travelMonthly) || 0;
    if (!scope.month) return { days: days.size, perDay: 0, total: 0, monthlyLeftOut: amount > 0 };
    return { days: days.size, perDay: 0, total: amount };
  }
  if (p.travelMode === 'perDay') {
    const perDay = Number(p.travelPerDay) || 0;
    return { days: days.size, perDay, total: days.size * perDay };
  }
  return { days: days.size, perDay: 0, total: 0 };
}

// Estimated payslip: gross → deductions → net (+ untaxed travel reimbursement).
export function payslip(entries, settings, y, m) {
  const p = payrollOf(settings);
  const { gross, hours, ot125, ot150, sick } = grossForMonth(entries, settings, y, m);
  const incomeTax = gross * (p.incomeTax / 100);
  const socialHealth = gross * (p.socialHealth / 100);
  const pension = gross * (p.pensionEmployee / 100);
  const deductions = incomeTax + socialHealth + pension;
  const travel = travelForMonth(entries, settings, y, m).total;
  const net = Math.max(0, gross - deductions) + travel;
  return { gross, hours, ot125, ot150, sick, incomeTax, socialHealth, pension, deductions, travel, net };
}

// Pension accrual for a month (employee + employer + severance).
export function pensionForMonth(entries, settings, y, m) {
  const p = payrollOf(settings);
  const { gross } = grossForMonth(entries, settings, y, m);
  const employee = gross * (p.pensionEmployee / 100);
  const employer = gross * (p.pensionEmployer / 100);
  const severance = gross * (p.severance / 100);
  return { employee, employer, severance, total: employee + employer + severance };
}

// Per-month hours & gross for a whole year → for the yearly chart.
export function yearlyByMonth(entries, settings, y) {
  const rows = [];
  for (let m = 0; m < 12; m++) {
    const { gross, hours } = grossForMonth(entries, settings, y, m);
    rows.push({ month: m, label: MONTHS[m], hours, gross });
  }
  return rows;
}

// Averages for a month (work days only).
export function averages(entries, settings, y, m) {
  const scope = monthScope(settings, y, m);
  const dayHours = new Map();
  entries.forEach((e) => {
    if (!inRange(e, scope) || !isWork(e)) return;
    dayHours.set(e.date, (dayHours.get(e.date) || 0) + decimalHours(workedMinutes(e)));
  });
  const days = dayHours.size;
  const totalH = [...dayHours.values()].reduce((s, h) => s + h, 0);
  const avgDay = days ? totalH / days : 0;
  // busiest weekday (0=Sun)
  const byDow = new Array(7).fill(0);
  for (const [date, h] of dayHours) byDow[parseDate(date).getDay()] += h;
  let busiest = -1, max = 0;
  byDow.forEach((h, i) => { if (h > max) { max = h; busiest = i; } });
  const weeks = days ? totalH / Math.max(1, Math.ceil(days / 5)) : 0; // rough weekly avg
  return { days, totalH, avgDay, avgWeek: weeks, busiestDow: busiest };
}

// Vacation balance for a year: entitlement vs used (from vacation entries).
export function vacationBalance(entries, settings, y) {
  const p = payrollOf(settings);
  let used = 0, sick = 0;
  entries.forEach((e) => {
    if (parseDate(e.date).getFullYear() !== y) return;
    const t = entryType(e);
    if (t === 'vacation') used++;
    else if (t === 'sick') sick++;
  });
  const entitled = Number(p.annualVacationDays) || 0;
  return { entitled, used, sick, remaining: Math.max(0, entitled - used) };
}

// Annual recreation pay (דמי הבראה).
export function recreationAnnual(settings) {
  const p = payrollOf(settings);
  const days = Number(p.recreationDays) || 0;
  const rate = Number(p.recreationDayRate) || 0;
  return { days, rate, total: days * rate };
}
