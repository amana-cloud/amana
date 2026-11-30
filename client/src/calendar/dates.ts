/** Calendar arithmetic in local time: days are built from their parts, so DST never shifts them. */

export function addDays(day: Date, days: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + days);
}

/** First day of the month `offset` months from `day`'s. */
export function monthOf(day: Date, offset = 0): Date {
  return new Date(day.getFullYear(), day.getMonth() + offset, 1);
}

/** The Monday of `day`'s week. */
export function weekOf(day: Date): Date {
  return addDays(day, -((day.getDay() + 6) % 7));
}

export function daysOfWeek(day: Date): Date[] {
  const monday = weekOf(day);
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

/** The weeks shown for a month, Monday first: whole weeks, from the one holding its 1st. */
export function weeksOf(month: Date): Date[][] {
  const weeks: Date[][] = [];
  let monday = weekOf(monthOf(month));
  do {
    weeks.push(daysOfWeek(monday));
    monday = addDays(monday, 7);
  } while (monday.getMonth() === month.getMonth());
  return weeks;
}

/** ISO 8601 week number: weeks start on Monday, week 1 holds the year's first Thursday. */
export function isoWeek(day: Date): number {
  const thursday = addDays(weekOf(day), 3);
  const firstThursday = addDays(weekOf(new Date(thursday.getFullYear(), 0, 4)), 3);
  return 1 + Math.round((thursday.getTime() - firstThursday.getTime()) / (7 * 864e5));
}

/** YYYY-MM-DD in local time (toISOString would give the UTC day, a day early east of Greenwich). */
export function isoDate(day: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

export function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

export function sameMonth(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();
}
