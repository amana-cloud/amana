import type { CalendarEvent } from '../types';
import { isoDate } from './dates';
import { wallMinutes, wallMinutesAt } from './zone';

/** A timed event's piece on one day, in minutes from that day's midnight, and its lane among overlapping ones. */
export interface Placed {
  event: CalendarEvent & { allDay: false };
  top: number;
  bottom: number;
  /** Starts before this day, or ends after it. */
  continued: { before: boolean; after: boolean };
  lane: number;
  lanes: number;
}

const DAY = 24 * 60;
/** The shortest an event is drawn: enough for its title. */
const MIN_HEIGHT = 20;

export const isTimed = (e: CalendarEvent): e is CalendarEvent & { allDay: false } => !e.allDay;

/**
 * Overlapping events past the lanes a day has room for, drawn as one "+N" in its last lane: from the
 * first of them to start to the last to end.
 */
export interface Overflow {
  events: (CalendarEvent & { allDay: false })[];
  top: number;
  bottom: number;
  lane: number;
  lanes: number;
}

/**
 * The timed events of a day, as the zone sees it, each in a lane so overlapping ones sit side by side.
 * With `maxLanes`, a group needing more keeps its first lanes but one, and counts the others in the last.
 */
export function placeDay(
  events: CalendarEvent[],
  day: Date,
  zone: string,
  maxLanes = Number.POSITIVE_INFINITY,
): { placed: Placed[]; overflows: Overflow[] } {
  const midnight = wallMinutes(isoDate(day));
  const pieces = events
    .filter(isTimed)
    .map((event) => {
      const start = wallMinutesAt(new Date(event.start), zone) - midnight;
      const end = wallMinutesAt(new Date(event.end), zone) - midnight;
      return { event, start, end };
    })
    .filter(({ start, end }) => end > 0 && start < DAY)
    .sort((a, b) => a.start - b.start || b.end - a.end)
    .map(({ event, start, end }) => ({
      event,
      top: Math.max(0, start),
      bottom: Math.min(DAY, Math.max(end, start + MIN_HEIGHT)),
      continued: { before: start < 0, after: end > DAY },
      lane: 0,
      lanes: 1,
    }));

  // Overlapping events form a group; each takes the first lane free when it starts.
  const hidden = new Set<Placed>();
  const overflows: Overflow[] = [];
  let group: Placed[] = [];
  let groupEnd = -1;
  const close = () => {
    const lanes = Math.max(...group.map((p) => p.lane)) + 1;
    if (lanes <= maxLanes) {
      for (const p of group) {
        p.lanes = lanes;
      }
    } else {
      // Too narrow side by side: the last lane counts those that would not fit.
      const shown = Math.max(1, maxLanes - 1);
      const over = group.filter((p) => p.lane >= shown);
      for (const p of group) {
        p.lanes = maxLanes;
      }
      for (const p of over) {
        hidden.add(p);
      }
      overflows.push({
        events: over.map((p) => p.event),
        top: Math.min(...over.map((p) => p.top)),
        bottom: Math.max(...over.map((p) => p.bottom)),
        lane: shown,
        lanes: maxLanes,
      });
    }
    group = [];
  };
  for (const piece of pieces) {
    if (piece.top >= groupEnd && group.length > 0) {
      close();
    }
    const taken = group.filter((p) => p.bottom > piece.top).map((p) => p.lane);
    let lane = 0;
    while (taken.includes(lane)) {
      lane++;
    }
    piece.lane = lane;
    group.push(piece);
    groupEnd = Math.max(groupEnd, piece.bottom);
  }
  if (group.length > 0) {
    close();
  }
  return { placed: pieces.filter((p) => !hidden.has(p)), overflows };
}

/** Whole-day events covering this day. */
export function allDayOn(events: CalendarEvent[], day: Date): CalendarEvent[] {
  const date = isoDate(day);
  return events.filter((e) => e.allDay && e.start <= date && date < e.end);
}

/** Whole-day events over a week: each spans its days, in the first row free for all of them. */
export function placeWeek(
  events: CalendarEvent[],
  days: Date[],
): { event: CalendarEvent; from: number; to: number; row: number }[] {
  const dates = days.map(isoDate);
  const rows: boolean[][] = [];
  return events
    .filter((e) => e.allDay && e.start <= dates[dates.length - 1] && e.end > dates[0])
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : b.end.localeCompare(a.end)))
    .map((event) => {
      const from = Math.max(
        0,
        dates.findIndex((d) => d >= event.start),
      );
      const last = dates.findLastIndex((d) => d < event.end);
      const to = last === -1 ? dates.length - 1 : last;
      let row = 0;
      while (rows[row]?.slice(from, to + 1).some(Boolean)) {
        row++;
      }
      rows[row] ??= [];
      for (let i = from; i <= to; i++) {
        rows[row][i] = true;
      }
      return { event, from, to, row };
    });
}

/** The timed events touching a day, in the zone, by start: for the month's cells. */
export function timedOn(events: CalendarEvent[], day: Date, zone: string): (CalendarEvent & { allDay: false })[] {
  const midnight = wallMinutes(isoDate(day));
  return events
    .filter(isTimed)
    .filter(
      (e) => wallMinutesAt(new Date(e.start), zone) < midnight + DAY && wallMinutesAt(new Date(e.end), zone) > midnight,
    )
    .sort((a, b) => a.start.localeCompare(b.start));
}

/** A key for an event as shown: its account, its id, and for a repeating one, which occurrence. */
export const eventKey = (e: CalendarEvent) => `${e.accountId}/${e.id}/${e.occurrence ?? ''}`;
