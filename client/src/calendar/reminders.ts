import type { Messages } from '../i18n/fr';
import type { CalendarEvent } from '../types';
import { instantOf } from './zone';

/** Reminders offered, in minutes before the start: of a timed event, then of a whole day (from its midnight). */
export const REMINDER_CHOICES = {
  timed: [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080],
  // The day itself, the day before, two days before, a week before: at 9:00.
  allDay: [-540, 900, 2340, 9540],
};

/** A new event's reminders: half an hour before a meeting; none for a whole day. */
export const defaultReminders = (allDay: boolean): number[] => (allDay ? [] : [30]);

const pad = (n: number) => String(n).padStart(2, '0');

/** A whole day's reminder as a day and a time of it: 900 minutes before its midnight is the day before, at 09:00. */
function dayAndTime(minutes: number): { daysBefore: number; time: string } {
  const daysBefore = Math.max(0, Math.ceil(minutes / 1440));
  const at = daysBefore * 1440 - minutes;
  return { daysBefore, time: `${pad(Math.floor(at / 60))}:${pad(at % 60)}` };
}

/** "15 minutes before", "The day before at 09:00". */
export function reminderLabel(t: Messages, minutes: number, allDay: boolean): string {
  if (allDay) {
    const { daysBefore, time } = dayAndTime(minutes);
    return t.reminderOnDay(daysBefore, time);
  }
  if (minutes <= 0) {
    return t.reminderAtStart;
  }
  if (minutes % 10080 === 0) {
    return t.reminderBefore(minutes / 10080, 'week');
  }
  if (minutes % 1440 === 0) {
    return t.reminderBefore(minutes / 1440, 'day');
  }
  if (minutes % 60 === 0) {
    return t.reminderBefore(minutes / 60, 'hour');
  }
  return t.reminderBefore(minutes, 'minute');
}

/** When an event's start is: its instant, or for a whole day, its midnight in the zone shown. */
export const startOf = (event: CalendarEvent, zone: string): number =>
  event.allDay ? instantOf(`${event.start}T00:00`, zone).getTime() : Date.parse(event.start);

export const endOf = (event: CalendarEvent, zone: string): number =>
  event.allDay ? instantOf(`${event.end}T00:00`, zone).getTime() : Date.parse(event.end);

export interface Due {
  /** Which event, which occurrence, which reminder: remembered as shown, with its time. */
  key: string;
  at: number;
  event: CalendarEvent;
}

/**
 * When a reminder is due. A whole day's is a time of a day, read on the wall clock: "the day before
 * at 09:00" stays at 09:00 when the clocks change in between.
 */
function dueAt(event: CalendarEvent, minutes: number, zone: string): number {
  if (!event.allDay) {
    return startOf(event, zone) - minutes * 60_000;
  }
  const { daysBefore, time } = dayAndTime(minutes);
  const [y, m, d] = event.start.slice(0, 10).split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d - daysBefore)).toISOString().slice(0, 10);
  return instantOf(`${day}T${time}`, zone).getTime();
}

/** The reminders of events, each at the time it is due. */
export function dueReminders(events: CalendarEvent[], zone: string): Due[] {
  // A cancelled meeting stays in the calendar, marked so: nothing to be reminded of.
  return events.flatMap((event) =>
    (event.cancelled ? [] : event.reminders).map((minutes) => ({
      key: `${event.accountId}/${event.id}/${event.occurrence ?? ''}/${minutes}`,
      at: dueAt(event, minutes, zone),
      event,
    })),
  );
}
