import { addDays, sameDay } from './dates';
import type { CalendarEvent } from './types';
import { shownAt, shownNow } from './zone';

const DAY_MS = 864e5;

/** A whole day's date ("YYYY-MM-DD") as a local midnight. */
export const dateOf = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d);
};

/**
 * An event's start and end as the calendar shows them, local Dates of the zone shown: whole days from
 * midnight to the midnight after the last.
 */
export const boundsOf = (e: CalendarEvent) =>
  e.allDay ? { start: dateOf(e.start), end: dateOf(e.end) } : { start: shownAt(e.start), end: shownAt(e.end) };

/** Whether an event takes some of a day: whole days by their dates, others by their instants. */
export function onDay(e: CalendarEvent, day: Date) {
  const next = addDays(day, 1);
  const { start, end } = boundsOf(e);
  if (e.allDay) {
    return start <= day && day < end;
  }
  return start < next && (end > day || (end.getTime() === start.getTime() && start >= day));
}

/** Shown with the whole days, above the hours: whole days, and timed events of a day or more. */
export const inBand = (e: CalendarEvent) =>
  e.allDay || new Date(e.end).getTime() - new Date(e.start).getTime() >= DAY_MS;

/** Of an event over several days, which day this is: { index: 2, count: 3 }; null for one day. */
export function dayOfEvent(e: CalendarEvent, day: Date): { index: number; count: number } | null {
  const { start, end } = boundsOf(e);
  const first = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  // A timed event ending at midnight does not take the day after.
  const lastInstant = new Date(end.getTime() - (e.allDay ? DAY_MS : 1));
  const last = new Date(lastInstant.getFullYear(), lastInstant.getMonth(), lastInstant.getDate());
  const count = Math.round((last.getTime() - first.getTime()) / DAY_MS) + 1;
  if (count <= 1) {
    return null;
  }
  return { index: Math.round((day.getTime() - first.getTime()) / DAY_MS) + 1, count };
}

/** Minutes since the day's midnight, clamped to the day. */
const minutesIn = (instant: Date, day: Date) =>
  Math.min(24 * 60, Math.max(0, (instant.getTime() - day.getTime()) / 60_000));

export interface Placed {
  event: CalendarEvent;
  /** Minutes from midnight, and length in minutes (at least a quarter hour, to be seen). */
  top: number;
  height: number;
  /** Its column among those it overlaps, and how many there are. */
  column: number;
  columns: number;
}

/**
 * The timed events of a day, placed on its hours: overlapping ones side by side, each group as
 * wide as the most that overlap at once.
 */
export function placeDay(events: CalendarEvent[], day: Date): Placed[] {
  const timed = events
    .filter((e) => !inBand(e) && onDay(e, day))
    .map((event) => {
      const top = minutesIn(shownAt(event.start), day);
      const bottom = minutesIn(shownAt(event.end), day);
      return { event, top, height: Math.max(15, bottom - top), column: 0, columns: 1 };
    })
    .sort((a, b) => a.top - b.top || b.height - a.height);
  let group: Placed[] = [];
  let groupEnd = -1;
  const close = () => {
    const columns = Math.max(1, ...group.map((p) => p.column + 1));
    for (const p of group) {
      p.columns = columns;
    }
    group = [];
  };
  for (const p of timed) {
    if (p.top >= groupEnd) {
      close();
    }
    const ends: number[] = [];
    for (const q of group) {
      ends[q.column] = Math.max(ends[q.column] ?? 0, q.top + q.height);
    }
    const free = ends.findIndex((end) => end <= p.top);
    p.column = free === -1 ? ends.length : free;
    group.push(p);
    groupEnd = Math.max(groupEnd, p.top + p.height);
  }
  close();
  return timed;
}

export interface Bar {
  event: CalendarEvent;
  /** First and last of the days shown it covers, as their indices. */
  from: number;
  to: number;
  row: number;
}

/** Events of the band (whole days, several days) over the days shown, in rows that do not overlap. */
export function bandBars(events: CalendarEvent[], days: Date[]): Bar[] {
  const bars = events
    .filter(inBand)
    .map((event) => {
      const covered = days.map((day, i) => (onDay(event, day) ? i : -1)).filter((i) => i >= 0);
      return covered.length ? { event, from: covered[0], to: covered[covered.length - 1], row: 0 } : null;
    })
    .filter((b): b is Bar => b !== null)
    .sort((a, b) => a.from - b.from || b.to - b.from - (a.to - a.from));
  const rowEnds: number[] = [];
  for (const bar of bars) {
    const row = rowEnds.findIndex((end) => end < bar.from);
    bar.row = row === -1 ? rowEnds.length : row;
    rowEnds[bar.row] = bar.to;
  }
  return bars;
}

/** The events of a day, whole days first, then by start. */
export function eventsOn(events: CalendarEvent[], day: Date) {
  return events
    .filter((e) => onDay(e, day))
    .sort((a, b) => Number(inBand(b)) - Number(inBand(a)) || a.start.localeCompare(b.start));
}

/** Minutes between two instants. */
export const minutesBetween = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / 60_000);

/** Whether a day is today, in the zone shown. */
export const isToday = (day: Date) => sameDay(day, shownNow());

/**
 * Every event of a week of the month grid, as bars in rows that do not overlap: those over several
 * days first, across the days they cover, then each day's others by their start.
 */
export function monthBars(events: CalendarEvent[], week: Date[]): Bar[] {
  const bars = events
    .map((event) => {
      const covered = week.map((day, i) => (onDay(event, day) ? i : -1)).filter((i) => i >= 0);
      if (!covered.length) {
        return null;
      }
      // A timed event of less than a day shows on its first day only.
      const to = inBand(event) ? covered[covered.length - 1] : covered[0];
      return { event, from: covered[0], to, row: 0 };
    })
    .filter((b): b is Bar => b !== null)
    .sort(
      (a, b) =>
        Number(inBand(b.event)) - Number(inBand(a.event)) ||
        a.from - b.from ||
        b.to - b.from - (a.to - a.from) ||
        a.event.start.localeCompare(b.event.start),
    );
  const taken: boolean[][] = [];
  for (const bar of bars) {
    let row = 0;
    while (taken[row]?.slice(bar.from, bar.to + 1).some(Boolean)) {
      row++;
    }
    taken[row] ??= [];
    for (let i = bar.from; i <= bar.to; i++) {
      taken[row][i] = true;
    }
    bar.row = row;
  }
  return bars;
}
