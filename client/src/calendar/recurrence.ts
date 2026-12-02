import type { CalendarEvent, Contact, EventParticipant, NewCalendarEvent, ParticipationStatus, Repeat } from '../types';
import { ianaZone, instantOf, wallClock, wallMinutes, wallMinutesAt } from './zone';

/**
 * Events as JSCalendar (RFC 8984) keeps them: a start in wall-clock time, a zone, a duration,
 * and for a repeating one, its rules and the occurrences changed or removed. The calendar is
 * shown from occurrences, computed here for the period shown: the server hands repeating events
 * whole, from their first date only.
 */

/** RFC 8984 §4.3.3; those the form cannot say make the rule "custom", kept as it is. */
export interface RecurrenceRule {
  '@type'?: 'RecurrenceRule';
  frequency: 'yearly' | 'monthly' | 'weekly' | 'daily' | 'hourly' | 'minutely' | 'secondly';
  interval?: number;
  firstDayOfWeek?: Weekday;
  byDay?: { '@type'?: 'NDay'; day: Weekday; nthOfPeriod?: number }[];
  byMonthDay?: number[];
  byMonth?: string[];
  byYearDay?: number[];
  byWeekNo?: number[];
  byHour?: number[];
  byMinute?: number[];
  bySecond?: number[];
  bySetPosition?: number[];
  count?: number;
  /** Wall-clock time in the event's zone. */
  until?: string;
  [other: string]: unknown;
}

type Weekday = 'mo' | 'tu' | 'we' | 'th' | 'fr' | 'sa' | 'su';
const WEEKDAYS: Weekday[] = ['su', 'mo', 'tu', 'we', 'th', 'fr', 'sa'];

/** What an occurrence may change of its series (RFC 8984 §4.3.5), the parts the app shows. */
export interface Override {
  excluded?: boolean;
  start?: string;
  duration?: string;
  title?: string;
  description?: string;
  locations?: Record<string, { name?: string | null }> | null;
  alerts?: Record<string, Alert> | null;
  [other: string]: unknown;
}

/** RFC 8984 §4.5.2: the app writes offsets from the start, and reads those. */
export interface Alert {
  '@type'?: 'Alert';
  trigger: { '@type'?: string; offset?: string; relativeTo?: 'start' | 'end'; [other: string]: unknown };
  action?: string;
  [other: string]: unknown;
}

/** RFC 8984 §4.4.6, the parts the app reads and writes. */
export interface Participant {
  '@type'?: 'Participant';
  name?: string | null;
  email?: string | null;
  calendarAddress?: string | null;
  sendTo?: { imip?: string; [method: string]: string | undefined } | null;
  roles?: Record<string, boolean> | null;
  participationStatus?: ParticipationStatus;
  expectReply?: boolean;
  [other: string]: unknown;
}

export interface EventSeries {
  id: string;
  accountId: string;
  calendarId: string;
  title: string;
  locations: Record<string, { name?: string | null }> | null;
  description: string;
  allDay: boolean;
  /** Wall-clock time, YYYY-MM-DDTHH:mm:ss. */
  start: string;
  /** null: floating, the same wall-clock time wherever it is seen. */
  timeZone: string | null;
  /** ISO 8601 duration: P1D, PT1H30M… */
  duration: string;
  rules: RecurrenceRule[];
  overrides: Record<string, Override>;
  alerts: Record<string, Alert>;
  participants: Record<string, Participant> | null;
  /** Address of who organizes it; null when it has no participants. */
  organizer: string | null;
  /** Key of the person's participant, when someone else organizes it. */
  me: string | null;
  /** Someone else organizes it: only they change it, the person at most answers. */
  organizedElsewhere: boolean;
  cancelled: boolean;
  /** Its version (iCalendar's SEQUENCE): a message of an earlier one is out of date. */
  sequence?: number;
}

/** Past this many occurrences, a rule stops being expanded: a guard against endless ones. */
const MAX_OCCURRENCES = 5000;

// Wall-clock times as Date objects read in UTC: plain calendar arithmetic, no zone in it.
const wall = (local: string) => new Date(`${local.length === 10 ? `${local}T00:00:00` : local}Z`);
const local = (d: Date) => d.toISOString().slice(0, 19);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 864e5);
const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

/** Minutes and days of an ISO 8601 duration (weeks as 7 days). */
export function parseDuration(duration: string): { days: number; minutes: number } {
  const match = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(duration);
  if (!match) return { days: 0, minutes: 0 };
  const [, w, d, h, m] = match.map((n) => Number(n ?? 0));
  return { days: w * 7 + d, minutes: h * 60 + m };
}

/** Minutes of a signed ISO 8601 duration, "-PT15M" is -15; null when it is not one. */
function signedMinutes(duration: string): number | null {
  const match = /^([+-]?)(P.*)$/.exec(duration);
  if (!match || !/^P(?:\d+W)?(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+S)?)?$/.test(match[2])) return null;
  const { days, minutes } = parseDuration(match[2]);
  return (match[1] === '-' ? -1 : 1) * (days * 1440 + minutes);
}

/** Of an alert, the reminder it is in minutes before the start: one shown, offset from the start; null for others. */
function reminderOf({ trigger, action }: Alert): number | null {
  if ((action ?? 'display') !== 'display') return null;
  if (trigger['@type'] !== 'OffsetTrigger' || (trigger.relativeTo ?? 'start') !== 'start' || !trigger.offset)
    return null;
  const offset = signedMinutes(trigger.offset);
  return offset === null ? null : -offset;
}

/**
 * Reminders in minutes before the start, from JSCalendar alerts: shown, offset from the start.
 * Others (at a fixed time, from the end, by email) are not the app's, and left out.
 */
export function remindersOf(alerts: Record<string, Alert> | null | undefined): number[] {
  const minutes = Object.values(alerts ?? {}).flatMap((alert) => {
    const before = reminderOf(alert);
    return before === null ? [] : [before];
  });
  return [...new Set(minutes)].sort((a, b) => a - b);
}

/**
 * The alerts of an event whose reminders the form set, over those it had: the alerts the form
 * cannot show (at a fixed time, by email…) are kept as they are, and so are those of a reminder
 * kept (their key, what another app put on them); new reminders are added.
 */
export function alertsFor(
  reminders: number[],
  previous: Record<string, Alert> | null | undefined,
): Record<string, Alert> | null {
  const out: Record<string, Alert> = {};
  const left = [...new Set(reminders)];
  for (const [key, alert] of Object.entries(previous ?? {})) {
    const before = reminderOf(alert);
    if (before === null) out[key] = alert;
    else if (left.includes(before)) {
      out[key] = alert;
      left.splice(left.indexOf(before), 1);
    }
  }
  let n = 0;
  for (const alert of Object.values(alertsOf(left) ?? {})) {
    let key = `r${++n}`;
    while (key in out || (previous && key in previous)) key = `r${++n}`;
    out[key] = alert;
  }
  return Object.keys(out).length ? out : null;
}

/** JSCalendar alerts from reminders in minutes before the start; null for none. */
export function alertsOf(reminders: number[]): Record<string, Alert> | null {
  if (reminders.length === 0) return null;
  // Whole days as days (RFC 8984: a day is a calendar day, 23 or 25 hours across a clock change), the rest in time.
  const offset = (before: number) => {
    const minutes = Math.abs(before);
    const days = Math.floor(minutes / 1440);
    const rest = minutes % 1440;
    const time = rest || !days ? durationOf(rest, false).slice(1) : '';
    return `${before > 0 ? '-' : ''}P${days ? `${days}D` : ''}${time}`;
  };
  return Object.fromEntries(
    reminders.map((before, i) => [
      `r${i + 1}`,
      {
        '@type': 'Alert',
        trigger: { '@type': 'OffsetTrigger', offset: offset(before), relativeTo: 'start' },
        action: 'display',
      },
    ]),
  );
}

/**
 * A property of a series as an override changes it (RFC 8984 §1.4.9, PatchObject): replaced
 * whole ("alerts"), or in part by paths ("alerts/r1/trigger"), as servers store it.
 */
export function patched<T extends Record<string, unknown>>(
  base: T | null | undefined,
  override: Override,
  property: string,
): T | null {
  let value: Record<string, unknown> | null = (property in override ? override[property] : base) as T | null;
  value = value ? structuredClone(value) : null;
  for (const [path, change] of Object.entries(override)) {
    if (!path.startsWith(`${property}/`)) continue;
    const keys = path
      .slice(property.length + 1)
      .split('/')
      .map((k) => k.replaceAll('~1', '/').replaceAll('~0', '~'));
    // A path from someone else's server: never one that reaches the objects' shared prototype.
    if (keys.some((key) => key === '__proto__' || key === 'constructor' || key === 'prototype')) continue;
    value ??= {};
    let target = value;
    for (const key of keys.slice(0, -1)) {
      if (typeof target[key] !== 'object' || target[key] === null) target[key] = {};
      target = target[key] as Record<string, unknown>;
    }
    const last = keys[keys.length - 1];
    if (change === null) delete target[last];
    else target[last] = change;
  }
  return value as T | null;
}

function addDuration(start: Date, duration: string): Date {
  const { days, minutes } = parseDuration(duration);
  return new Date(addDays(start, days).getTime() + minutes * 60_000);
}

const isLeap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const daysInYear = (year: number) => (isLeap(year) ? 366 : 365);
/** 1 for 1 January. */
const dayOfYear = (d: Date) => Math.round((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 864e5) + 1;
/** A day's midnight. */
const dayOf = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** RFC 5545 §3.3.10: week 1 is the first with at least four days of the year, weeks starting on `weekStart`. */
function firstWeek(year: number, weekStart: number): Date {
  const january1 = new Date(Date.UTC(year, 0, 1));
  const into = (january1.getUTCDay() - weekStart + 7) % 7;
  return addDays(january1, into <= 3 ? -into : 7 - into);
}

/** A day's week number, and how many weeks its year has. */
function weekOfYear(day: Date, weekStart: number): { week: number; weeks: number } {
  let year = day.getUTCFullYear();
  if (day < firstWeek(year, weekStart)) year--;
  else if (day >= firstWeek(year + 1, weekStart)) year++;
  const start = firstWeek(year, weekStart);
  const weeks = Math.round((firstWeek(year + 1, weekStart).getTime() - start.getTime()) / (7 * 864e5));
  return { week: Math.floor((day.getTime() - start.getTime()) / (7 * 864e5)) + 1, weeks };
}

/** Whether `n` (from the start when positive, from the end when negative) names `index` (1-based) of `size`. */
const names = (n: number, index: number, size: number) => (n > 0 ? n === index : size + 1 + n === index);

/** A rule's periods (RFC 5545 §3.3.10, FREQ): a year, a month, a week… and how long each is, at most. */
const SPAN: Record<RecurrenceRule['frequency'], number> = {
  yearly: 366 * 864e5,
  monthly: 31 * 864e5,
  weekly: 7 * 864e5,
  daily: 864e5,
  hourly: 3600_000,
  minutely: 60_000,
  secondly: 1000,
};

/**
 * The first period worth going through for occurrences from `from` on: a rule without a count
 * needs none of its earlier ones, so a daily series begun years ago is not cut short by
 * MAX_OCCURRENCES before reaching the days shown. A year early, for events that last long (two
 * days for a rule of hours or minutes, whose occurrences are short).
 */
function firstPeriod(rule: RecurrenceRule, base: Date, from: Date | undefined, interval: number): number {
  if (!from || rule.count !== undefined) return 0;
  const finer = SPAN[rule.frequency] < 864e5;
  const since = addDays(from, finer ? -2 : -400);
  if (since <= base) return 0;
  const elapsed = since.getTime() - base.getTime();
  const days = Math.floor(elapsed / 864e5);
  const months = (since.getUTCFullYear() - base.getUTCFullYear()) * 12 + since.getUTCMonth() - base.getUTCMonth() - 1;
  const periods = {
    yearly: Math.floor(months / 12),
    monthly: months,
    weekly: Math.floor(days / 7) - 1,
    daily: days,
    hourly: Math.floor(elapsed / 3600_000) - 1,
    minutely: Math.floor(elapsed / 60_000) - 1,
    secondly: Math.floor(elapsed / 1000) - 1,
  }[rule.frequency];
  return periods > 0 ? Math.floor(periods / interval) * interval : 0;
}

/**
 * The wall-clock starts a rule gives, from the series' start (or about `from`), until `end`
 * (exclusive): RFC 5545 §3.3.10, as RFC 8984 §4.3.3 takes it. The series' start is always the first
 * occurrence, counted in `count`, even when the rule would not give it.
 *
 * Each period of the frequency gives its candidates: the BY parts finer than the frequency expand
 * it (the days of a month, the hours of a day), those as coarse or coarser limit it (the months of a
 * year); bySetPosition then picks among a period's candidates.
 */
function* starts(rule: RecurrenceRule, base: Date, end: Date, from?: Date): Generator<Date> {
  const { frequency } = rule;
  const interval = Math.max(1, rule.interval ?? 1);
  const until = rule.until ? wall(rule.until) : null;
  const weekStart = WEEKDAYS.indexOf(rule.firstDayOfWeek ?? 'mo');
  const list = <T>(values: T[] | undefined) => (values?.length ? values : undefined);
  const byYearDay = list(rule.byYearDay);
  const byWeekNo = frequency === 'yearly' ? list(rule.byWeekNo) : undefined;
  let months = list(rule.byMonth)?.map((m) => Number.parseInt(m, 10));
  let monthDays = list(rule.byMonthDay);
  // An nth weekday (the 2nd Tuesday) only means one in a month or a year; elsewhere, every one.
  const nths = frequency === 'monthly' || frequency === 'yearly';
  let weekdays = rule.byDay?.filter((d) => !(nths && d.nthOfPeriod)).map((d) => d.day) ?? [];
  const nthDays = nths ? (rule.byDay?.filter((d) => d.nthOfPeriod) ?? []) : [];
  // Without a day named, the series' own: its date (of its month), its weekday.
  if (!rule.byDay?.length && !monthDays && !byYearDay && !byWeekNo) {
    if (frequency === 'yearly') {
      months ??= [base.getUTCMonth() + 1];
      monthDays = [base.getUTCDate()];
    } else if (frequency === 'monthly') monthDays = [base.getUTCDate()];
    else if (frequency === 'weekly') weekdays = [WEEKDAYS[base.getUTCDay()]];
  }
  // The nth weekday of the month when months are named, of the year otherwise.
  const ofMonth = frequency === 'monthly' || !!months;

  const dayPicked = (d: Date) => {
    const date = d.getUTCDate();
    const month = d.getUTCMonth();
    const year = d.getUTCFullYear();
    if (months && !months.includes(month + 1)) return false;
    if (byWeekNo) {
      const { week, weeks } = weekOfYear(d, weekStart);
      if (!byWeekNo.some((n) => names(n, week, weeks))) return false;
    }
    if (byYearDay && !byYearDay.some((n) => names(n, dayOfYear(d), daysInYear(year)))) return false;
    if (monthDays && !monthDays.some((n) => names(n, date, daysInMonth(year, month)))) return false;
    if (weekdays.length || nthDays.length) {
      const weekday = WEEKDAYS[d.getUTCDay()];
      if (weekdays.includes(weekday)) return true;
      const [index, size] = ofMonth ? [date - 1, daysInMonth(year, month)] : [dayOfYear(d) - 1, daysInYear(year)];
      const first = Math.floor(index / 7) + 1;
      const last = -(Math.floor((size - 1 - index) / 7) + 1);
      return nthDays.some((n) => n.day === weekday && (n.nthOfPeriod === first || n.nthOfPeriod === last));
    }
    return true;
  };

  const hours = list(rule.byHour);
  const minutes = list(rule.byMinute);
  const seconds = list(rule.bySecond);
  const product = (h: number[], m: number[], s: number[]) =>
    h.flatMap((hour) => m.flatMap((minute) => s.map((second) => ((hour * 60 + minute) * 60 + second) * 1000)));
  const [bh, bm, bs] = [base.getUTCHours(), base.getUTCMinutes(), base.getUTCSeconds()];
  // The times of a day, for a period of a day or longer.
  const times = product(hours ?? [bh], minutes ?? [bm], seconds ?? [bs]).sort((a, b) => a - b);

  const day0 = dayOf(base);
  const periodStart = (period: number): Date => {
    const [y, m] = [base.getUTCFullYear(), base.getUTCMonth()];
    switch (frequency) {
      case 'yearly':
        return new Date(Date.UTC(y + period, 0, 1));
      case 'monthly':
        return new Date(Date.UTC(y, m + period, 1));
      case 'weekly':
        return addDays(day0, -((base.getUTCDay() - weekStart + 7) % 7) + 7 * period);
      case 'daily':
        return addDays(day0, period);
      case 'hourly':
        return new Date(Date.UTC(y, m, base.getUTCDate(), bh) + period * 3600_000);
      case 'minutely':
        return new Date(Date.UTC(y, m, base.getUTCDate(), bh, bm) + period * 60_000);
      default:
        return new Date(Date.UTC(y, m, base.getUTCDate(), bh, bm, bs) + period * 1000);
    }
  };

  /** A period's candidates, in order. */
  const candidates = (start: Date): Date[] => {
    if (SPAN[frequency] < 864e5) {
      if (!dayPicked(dayOf(start))) return [];
      const hour = start.getUTCHours();
      const minute = start.getUTCMinutes();
      if (hours && !hours.includes(hour)) return [];
      if (frequency === 'hourly')
        return product([0], minutes ?? [bm], seconds ?? [bs])
          .sort((a, b) => a - b)
          .map((t) => new Date(start.getTime() + t));
      if (minutes && !minutes.includes(minute)) return [];
      if (frequency === 'minutely')
        return (seconds ?? [bs])
          .slice()
          .sort((a, b) => a - b)
          .map((s) => new Date(start.getTime() + s * 1000));
      return seconds && !seconds.includes(start.getUTCSeconds()) ? [] : [start];
    }
    let days: Date[];
    if (frequency === 'daily') days = [start];
    else if (frequency === 'weekly') days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
    else {
      const year = start.getUTCFullYear();
      // The months a year is limited to, unless days are numbered in the year or by week.
      const spanned =
        frequency === 'monthly'
          ? [start.getUTCMonth()]
          : months && !byYearDay && !byWeekNo
            ? months.map((m) => m - 1).filter((m) => m >= 0 && m < 12)
            : Array.from({ length: 12 }, (_, i) => i);
      days = spanned.flatMap((month) =>
        Array.from({ length: daysInMonth(year, month) }, (_, i) => new Date(Date.UTC(year, month, i + 1))),
      );
    }
    return days.filter(dayPicked).flatMap((day) => times.map((t) => new Date(day.getTime() + t)));
  };

  /** RFC 5545 BYSETPOS: of a period's candidates, those at these positions (from the end when negative). */
  const positions = list(rule.bySetPosition);
  const picked = (all: Date[]) =>
    positions
      ? [...new Set(positions.map((p) => all[p > 0 ? p - 1 : all.length + p]).filter((d): d is Date => !!d))].sort(
          (a, b) => a.getTime() - b.getTime(),
        )
      : all;

  if (base >= end) return;
  yield base;
  let count = 1;
  for (let period = firstPeriod(rule, base, from, interval); count < MAX_OCCURRENCES; period += interval) {
    const start = periodStart(period);
    // A rule that gives nothing for a while (30 February…) still ends with the periods.
    if (start >= end || (until && start > until)) return;
    for (const occurrence of picked(candidates(start))) {
      if (occurrence <= base) continue;
      if ((until && occurrence > until) || (rule.count !== undefined && count >= rule.count)) return;
      if (occurrence >= end) return;
      count++;
      yield occurrence;
    }
  }
}

/**
 * An occurrence added to a series, as iCalendar's RDATE becomes in JSCalendar: an override saying
 * at most when, and for how long. One the app changed says more (its title…): that of a rule date.
 */
const added = (override: Override) =>
  !override.excluded && Object.keys(override).every((key) => key === 'start' || key === 'duration');

/** Whether one of the rules gives this wall-clock start (the series' own start always counts). */
function isRuleDate(rules: RecurrenceRule[], base: Date, id: string): boolean {
  const at = wall(id);
  if (at.getTime() === base.getTime()) return true;
  const end = new Date(at.getTime() + 1000);
  return rules.some((rule) => {
    for (const start of starts(rule, base, end, at)) if (start.getTime() === at.getTime()) return true;
    return false;
  });
}

/** When a series is and how it repeats: what its overrides are keyed by. */
export interface SeriesTiming {
  start: string;
  duration: string;
  rules: RecurrenceRule[];
}

/** A rule as compared: without the values a server may add or drop that change nothing (RFC 8984 defaults). */
function ruleKey(rule: RecurrenceRule): string {
  const defaults: Record<string, unknown> = { interval: 1, rscale: 'gregorian', skip: 'omit', firstDayOfWeek: 'mo' };
  const kept = Object.entries(rule)
    .filter(([key, value]) => key !== '@type' && value !== undefined && defaults[key] !== value)
    .map(([key, value]) =>
      key === 'byDay' && Array.isArray(value)
        ? [key, value.map(({ day, nthOfPeriod }: { day: string; nthOfPeriod?: number }) => ({ day, nthOfPeriod }))]
        : [key, value],
    )
    .sort(([a], [b]) => String(a).localeCompare(String(b)));
  return JSON.stringify(kept);
}

const sameRules = (a: RecurrenceRule[], b: RecurrenceRule[]) =>
  a.length === b.length && a.every((rule, i) => ruleKey(rule) === ruleKey(b[i]));

const minutesOf = (duration: string) => {
  const { days, minutes } = parseDuration(duration);
  return days * 1440 + minutes;
};

/**
 * Whether a change moves an event (its start, length, zone or rules): those invited are asked
 * again, as a new time needs a new answer (RFC 5546 §2.1.4).
 */
export function rescheduled(
  before: SeriesTiming & { timeZone?: string | null },
  after: SeriesTiming & { timeZone?: string | null },
): boolean {
  const zone = (name: string | null | undefined) => (name ? (ianaZone(name) ?? name) : null);
  return (
    wall(before.start).getTime() !== wall(after.start).getTime() ||
    minutesOf(before.duration) !== minutesOf(after.duration) ||
    zone(before.timeZone) !== zone(after.timeZone) ||
    !sameRules(before.rules, after.rules)
  );
}

/**
 * A series' overrides once its timing changed. Moved, they move along (the 10:00 meeting moved to
 * 11:00: an occurrence renamed or removed is the 11:00 one); those of dates the rules no longer give
 * are dropped, never left to show beside the occurrences that replace them.
 */
export function overridesAfter(
  overrides: Record<string, Override>,
  before: SeriesTiming,
  after: SeriesTiming,
): Record<string, Override> {
  if (after.rules.length === 0) return {};
  const shift = wall(after.start).getTime() - wall(before.start).getTime();
  if (shift === 0 && sameRules(before.rules, after.rules) && before.duration === after.duration) return overrides;
  const base = wall(after.start);
  const moved = (at: string) => local(new Date(wall(at).getTime() + shift));
  const kept: Record<string, Override> = {};
  for (const [id, override] of Object.entries(overrides)) {
    const key = moved(id);
    const next: Override = { ...override };
    if (override.start) next.start = moved(override.start);
    // The length the series had is the series' own: it follows the new one.
    if (override.duration === before.duration) delete next.duration;
    if (added(next) || isRuleDate(after.rules, base, key)) kept[key] = next;
  }
  return kept;
}

/**
 * The occurrences of an event overlapping [from, to) (instants). A floating event is placed in
 * `floatingZone`; whole days are kept as dates.
 */
export function occurrences(series: EventSeries, from: Date, to: Date, floatingZone: string): CalendarEvent[] {
  // A zone no browser knows (an app's own name for it) is shown in the calendar's.
  const zone = (series.timeZone && ianaZone(series.timeZone)) || floatingZone;
  const base = wall(series.start);
  // The period in the event's wall-clock time, a day wider: zones and whole days sort themselves out below.
  const end = addDays(new Date(to.getTime() + 14 * 3600_000), 1);

  const ids = new Set<string>();
  if (series.rules.length === 0) ids.add(local(base));
  const since = new Date(wallMinutesAt(from, zone) * 60_000);
  for (const rule of series.rules) for (const start of starts(rule, base, end, since)) ids.add(local(start));
  const ruleDates = new Set(ids);
  // Those moved, by where they are now; and those added (RFC 8984 §4.3.5: an override of no rule's
  // date). An override left behind by a change of the series is neither: it is not shown twice.
  for (const [id, override] of Object.entries(series.overrides)) {
    if (ruleDates.has(id) || !(wall(id) < end || (override.start && wall(override.start) < end))) continue;
    if (added(override) || isRuleDate(series.rules, base, id)) ids.add(id);
  }

  const repeat = repeatOf(series.rules, base);
  /** Start and end as the app keeps them: dates for whole days, instants otherwise. */
  const times = (start: Date, duration: string) => {
    const finish = addDuration(start, duration);
    return series.allDay
      ? { start: local(start).slice(0, 10), end: local(finish).slice(0, 10) }
      : {
          start: instantOf(local(start).slice(0, 16), zone).toISOString(),
          end: instantOf(local(finish).slice(0, 16), zone).toISOString(),
        };
  };
  const first =
    series.rules.length > 0
      ? {
          ...times(base, series.duration),
          title: series.title,
          location: locationOf(series.locations),
          description: series.description,
          reminders: remindersOf(series.alerts),
          participants: participantList(series.participants, series.organizer),
        }
      : null;

  const list: CalendarEvent[] = [];
  for (const id of ids) {
    const override = series.rules.length > 0 ? series.overrides[id] : undefined;
    if (override?.excluded) continue;
    const common = {
      id: series.id,
      accountId: series.accountId,
      calendarId: series.calendarId,
      occurrence: series.rules.length > 0 ? id : null,
      title: override?.title ?? series.title,
      location: locationOf(override ? patched(series.locations, override, 'locations') : series.locations),
      description: override?.description ?? series.description,
      participants: participantList(
        override ? patched(series.participants, override, 'participants') : series.participants,
        series.organizer,
      ),
      me: series.me,
      organizedElsewhere: series.organizedElsewhere,
      cancelled: series.cancelled || override?.status === 'cancelled',
      reminders: remindersOf(override ? patched(series.alerts, override, 'alerts') : series.alerts),
      repeat,
      rule: series.rules.length > 0 ? customOf(series.rules, base) : null,
      seriesZone: series.timeZone && zone,
      series: first,
      ...times(wall(override?.start ?? id), override?.duration ?? series.duration),
    };
    const event: CalendarEvent = series.allDay ? { ...common, allDay: true } : { ...common, allDay: false };
    const startAt = event.allDay ? new Date(`${event.start}T00:00:00Z`).getTime() - 864e5 : Date.parse(event.start);
    const endAt = event.allDay ? new Date(`${event.end}T00:00:00Z`).getTime() + 864e5 : Date.parse(event.end);
    if (startAt < to.getTime() && endAt > from.getTime()) list.push(event);
  }
  return list;
}

/**
 * The occurrences of several events overlapping [from, to): one that cannot be read (a rule or a
 * date no app could make sense of) is left out, never the others with it.
 */
export function occurrencesOfAll(list: EventSeries[], from: Date, to: Date, floatingZone: string): CalendarEvent[] {
  return list.flatMap((series) => {
    try {
      return occurrences(series, from, to, floatingZone);
    } catch (error) {
      console.warn('Event left out', series.id, error);
      return [];
    }
  });
}

/** The app's repeat choices, as rules; null for none. */
export function rulesOf(repeat: Repeat): RecurrenceRule[] {
  const rule = (frequency: RecurrenceRule['frequency'], extra: Partial<RecurrenceRule> = {}): RecurrenceRule[] => [
    { '@type': 'RecurrenceRule', frequency, ...extra },
  ];
  switch (repeat) {
    case 'daily':
      return rule('daily');
    case 'weekdays':
      return rule('weekly', {
        byDay: (['mo', 'tu', 'we', 'th', 'fr'] as const).map((day) => ({ '@type': 'NDay', day })),
      });
    case 'weekly':
      return rule('weekly');
    case 'monthly':
      return rule('monthly');
    case 'yearly':
      return rule('yearly');
    default:
      return [];
  }
}

/** Which of the app's choices rules are, "custom" when none (kept as they are when the event changes). */
export function repeatOf(rules: RecurrenceRule[], base: Date): Repeat {
  if (rules.length === 0) return 'none';
  if (rules.length > 1) return 'custom';
  const [{ frequency, byDay, ...rest }] = rules;
  delete rest['@type'];
  if (Object.keys(rest).some((k) => k !== 'interval' && k !== 'firstDayOfWeek' && k !== 'rscale' && k !== 'skip'))
    return 'custom';
  if ((rest.interval ?? 1) !== 1) return 'custom';
  const days = byDay
    ?.map((d) => (d.nthOfPeriod ? '' : d.day))
    .sort()
    .join(',');
  if (frequency === 'weekly' && days === 'fr,mo,th,tu,we') return 'weekdays';
  if (byDay?.length && !(frequency === 'weekly' && days === WEEKDAYS[base.getUTCDay()])) return 'custom';
  return (['daily', 'weekly', 'monthly', 'yearly'] as const).find((f) => f === frequency) ?? 'custom';
}

/** "PT1H30M", "P3D": the JSCalendar duration of whole minutes, or of whole days. */
export function durationOf(minutes: number, days: boolean): string {
  if (days) return `P${Math.round(minutes / 1440)}D`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `PT${h ? `${h}H` : ''}${m || !h ? `${m}M` : ''}`;
}

/** An event's timing as JSCalendar keeps it, from the form (times typed in the zone shown). */
export function timingOf({ allDay, start, end, timeZone, floating }: NewCalendarEvent) {
  const minutes = wallMinutes(end) - wallMinutes(start);
  return allDay
    ? { allDay, start: `${start}T00:00:00`, duration: durationOf(minutes, true), timeZone: null }
    : { allDay, start: `${start}:00`, duration: durationOf(minutes, false), timeZone: floating ? null : timeZone };
}

/** The rules an event made or changed gets; undefined keeps those it has (a custom rule the form cannot say). */
export function rulesFor(next: NewCalendarEvent): RecurrenceRule[] | undefined {
  if (next.repeat !== 'custom') return rulesOf(next.repeat);
  return next.rule ? [ruleOf(next.rule, wall(timingOf(next).start))] : undefined;
}

/** JSCalendar locations from the one the form names. */
export const locationsOf = (location: string) => (location ? { l: { '@type': 'Location', name: location } } : null);

/** The names of JSCalendar locations, as one line. */
export const locationOf = (locations: Record<string, { name?: string | null }> | null | undefined) =>
  Object.values(locations ?? {})
    .map((l) => l.name)
    .filter(Boolean)
    .join(', ');

/**
 * One occurrence changed: an override of its series. Its start is the series' wall-clock time,
 * so a time typed in another zone is moved to the series' first.
 */
export function overrideOf(next: NewCalendarEvent, seriesZone: string | null): Override {
  const timing = timingOf(next);
  let start = timing.start;
  if (!next.allDay && seriesZone && seriesZone !== next.timeZone) {
    const there = wallClock(instantOf(next.start, next.timeZone), seriesZone);
    const pad = (n: number) => String(n).padStart(2, '0');
    start = `${there.getFullYear()}-${pad(there.getMonth() + 1)}-${pad(there.getDate())}T${pad(there.getHours())}:${pad(there.getMinutes())}:00`;
  }
  return {
    start,
    duration: timing.duration,
    title: next.title,
    description: next.description,
    locations: locationsOf(next.location),
    alerts: alertsOf(next.reminders),
  };
}

/**
 * An occurrence's override once the person answered for it alone: their answer on top of what it
 * changes already (its own participants whole, or by paths).
 */
export function answered(override: Override, me: string, status: ParticipationStatus): Override {
  const next = structuredClone(override);
  delete next.excluded;
  const whole = next.participants as Record<string, Participant> | null | undefined;
  if (whole?.[me]) whole[me] = { ...whole[me], participationStatus: status };
  else next[`participants/${me}/participationStatus`] = status;
  return next;
}

/**
 * An occurrence changed from the form, over what its override says already: what the form shows
 * is replaced (whole, its paths with it), the rest kept (answers given for it, its being called off).
 */
export function occurrenceChanged(
  existing: Override | undefined,
  next: NewCalendarEvent,
  seriesZone: string | null,
  /** The series' alerts: those of the occurrence the form cannot show are kept. */
  seriesAlerts: Record<string, Alert> | null | undefined,
): Override {
  const changed = overrideOf(next, seriesZone);
  changed.alerts = alertsFor(next.reminders, patched(seriesAlerts, existing ?? {}, 'alerts'));
  const replaced = (key: string) => key in changed || Object.keys(changed).some((p) => key.startsWith(`${p}/`));
  const kept = Object.entries(existing ?? {}).filter(([key]) => key !== 'excluded' && !replaced(key));
  return { ...Object.fromEntries(kept), ...changed };
}

/** A rule the form edits: every N days, weeks (on some days), months (on a date or a weekday), or years; until when. */
export interface CustomRule {
  frequency: 'daily' | 'weekly' | 'monthly' | 'yearly';
  interval: number;
  /** Of a weekly rule, Monday first. */
  weekdays: Weekday[];
  /** Of a monthly rule: the same date, the same nth weekday (the 2nd Tuesday), or the last one. */
  monthly: 'date' | 'nth' | 'last';
  end: { kind: 'never' } | { kind: 'until'; date: string } | { kind: 'count'; count: number };
}

export type { Weekday };
/** Monday first, as the week is shown. */
export const WEEK: Weekday[] = ['mo', 'tu', 'we', 'th', 'fr', 'sa', 'su'];

/** Which week of its month a day is in (1–5), and whether it is that weekday's last. */
export function nthOf(day: Date): { nth: number; last: boolean } {
  const date = day.getUTCDate();
  return { nth: Math.ceil(date / 7), last: date + 7 > daysInMonth(day.getUTCFullYear(), day.getUTCMonth()) };
}

/** A new custom rule, from the first occurrence's day: every week on its weekday. */
export function customFor(base: Date): CustomRule {
  return {
    frequency: 'weekly',
    interval: 1,
    weekdays: [WEEKDAYS[base.getUTCDay()]],
    monthly: 'date',
    end: { kind: 'never' },
  };
}

const CUSTOM_KEYS = new Set([
  '@type',
  'frequency',
  'interval',
  'byDay',
  'byMonthDay',
  'count',
  'until',
  'firstDayOfWeek',
  'rscale',
  'skip',
]);

/** Rules as the form edits them; null when the form cannot say them (kept as they are). */
export function customOf(rules: RecurrenceRule[], base: Date): CustomRule | null {
  if (rules.length !== 1) return null;
  const [rule] = rules;
  if (Object.keys(rule).some((k) => !CUSTOM_KEYS.has(k))) return null;
  if ((rule.rscale && rule.rscale !== 'gregorian') || (rule.skip && rule.skip !== 'omit')) return null;
  const { frequency, byDay, byMonthDay } = rule;
  if (frequency !== 'daily' && frequency !== 'weekly' && frequency !== 'monthly' && frequency !== 'yearly') return null;
  const weekday = WEEKDAYS[base.getUTCDay()];
  let weekdays: Weekday[] = [weekday];
  let monthly: CustomRule['monthly'] = 'date';
  if (frequency === 'weekly') {
    if (byMonthDay?.length || byDay?.some((d) => d.nthOfPeriod)) return null;
    if (byDay?.length) weekdays = WEEK.filter((d) => byDay.some((b) => b.day === d));
  } else if (frequency === 'monthly') {
    if (byMonthDay?.length && !(byMonthDay.length === 1 && byMonthDay[0] === base.getUTCDate())) return null;
    if (byDay?.length) {
      if (byMonthDay?.length || byDay.length !== 1 || byDay[0].day !== weekday) return null;
      const { nth, last } = nthOf(base);
      if (byDay[0].nthOfPeriod === nth) monthly = 'nth';
      else if (byDay[0].nthOfPeriod === -1 && last) monthly = 'last';
      else return null;
    }
  } else if (byDay?.length || byMonthDay?.length) return null;
  const end: CustomRule['end'] =
    rule.count !== undefined
      ? { kind: 'count', count: rule.count }
      : rule.until
        ? { kind: 'until', date: rule.until.slice(0, 10) }
        : { kind: 'never' };
  return { frequency, interval: Math.max(1, rule.interval ?? 1), weekdays, monthly, end };
}

/** The rule a custom one is, for the first occurrence's day. */
export function ruleOf(custom: CustomRule, base: Date): RecurrenceRule {
  const rule: RecurrenceRule = { '@type': 'RecurrenceRule', frequency: custom.frequency };
  if (custom.interval > 1) rule.interval = custom.interval;
  if (custom.frequency === 'weekly' && custom.weekdays.length > 0)
    rule.byDay = WEEK.filter((d) => custom.weekdays.includes(d)).map((day) => ({ '@type': 'NDay', day }));
  if (custom.frequency === 'monthly' && custom.monthly !== 'date')
    rule.byDay = [
      {
        '@type': 'NDay',
        day: WEEKDAYS[base.getUTCDay()],
        nthOfPeriod: custom.monthly === 'last' ? -1 : nthOf(base).nth,
      },
    ];
  if (custom.end.kind === 'count') rule.count = Math.max(1, custom.end.count);
  // The last day included, to its end, in the event's wall-clock time.
  if (custom.end.kind === 'until') rule.until = `${custom.end.date}T23:59:59`;
  return rule;
}

/** An address without its "mailto:", lower-cased: how participants are told apart. */
export const addressOf = (uri: string | null | undefined) =>
  (uri ?? '')
    .replace(/^mailto:/i, '')
    .trim()
    .toLowerCase();

const emailOf = (p: Participant) => addressOf(p.calendarAddress ?? p.sendTo?.imip ?? p.email);

/** Participants as the app shows them: the organizer first, then by name. */
export function participantList(
  participants: Record<string, Participant> | null | undefined,
  organizer: string | null,
): EventParticipant[] {
  return Object.entries(participants ?? {})
    .map(([key, p]) => {
      const email = emailOf(p);
      return {
        key,
        name: p.name || email,
        email,
        status: p.participationStatus ?? 'needs-action',
        organizer: email === organizer || !!p.roles?.owner,
      };
    })
    .sort((a, b) => Number(b.organizer) - Number(a.organizer) || a.name.localeCompare(b.name));
}

/** Of an event's raw participants, the person's key, when someone else organizes it. */
export function meOf(
  participants: Record<string, Participant> | null | undefined,
  organizer: string | null,
  mine: string[],
): string | null {
  if (!organizer || mine.includes(organizer)) return null;
  return Object.entries(participants ?? {}).find(([, p]) => mine.includes(emailOf(p)))?.[0] ?? null;
}

/**
 * Whether someone else organizes an event: its organizer, or a participant owning it, is none of
 * the person's addresses. An event without either is the person's own.
 */
export function organizedElsewhere(
  participants: Record<string, Participant> | null | undefined,
  organizer: string | null,
  mine: string[],
): boolean {
  if (organizer) return !mine.includes(organizer);
  return Object.values(participants ?? {}).some((p) => p.roles?.owner && !mine.includes(emailOf(p)));
}

/**
 * JSCalendar participants of an event the person organizes: them, then those invited. Those
 * already invited are kept as they were (their key, answer, roles, kind, comment, delegation…),
 * only their answer asked again when the event moved; new ones are asked for one. None: no participants.
 */
export function participantsFor(
  invited: Contact[],
  organizer: Contact,
  previous: Record<string, Participant> | null | undefined,
  /** The event moved: their answers were for another time, they are asked again. */
  moved = false,
): { participants: Record<string, Participant> | null; replyTo: { imip: string } | null } {
  if (invited.length === 0) return { participants: null, replyTo: null };
  const address = (email: string) => `mailto:${email}`;
  const kept = Object.entries(previous ?? {});
  const find = (email: string) => kept.find(([, p]) => emailOf(p) === email);
  const taken = new Set(kept.map(([key]) => key));
  let n = 0;
  const freshKey = () => {
    while (taken.has(`p${++n}`));
    return `p${n}`;
  };
  const own = addressOf(organizer.email);
  const self = find(own);
  const participants: Record<string, Participant> = {
    [self?.[0] ?? 'organizer']: {
      participationStatus: 'accepted',
      ...self?.[1],
      '@type': 'Participant',
      name: self?.[1].name || organizer.name,
      calendarAddress: self?.[1].calendarAddress ?? address(own),
      sendTo: self?.[1].sendTo ?? { imip: address(own) },
      roles: { attendee: true, ...self?.[1].roles, owner: true },
    },
  };
  for (const contact of invited) {
    const email = addressOf(contact.email);
    if (email === own) continue;
    const before = find(email);
    participants[before?.[0] ?? freshKey()] = before
      ? {
          ...before[1],
          name: before[1].name || contact.name || email,
          ...(moved ? { participationStatus: 'needs-action', expectReply: true } : {}),
        }
      : {
          '@type': 'Participant',
          name: contact.name || email,
          calendarAddress: address(email),
          sendTo: { imip: address(email) },
          roles: { attendee: true },
          participationStatus: 'needs-action',
          expectReply: true,
        };
  }
  return { participants, replyTo: { imip: address(own) } };
}
