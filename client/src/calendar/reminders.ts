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

/** "15 minutes before", "The day before at 09:00". */
export function reminderLabel(t: Messages, minutes: number, allDay: boolean): string {
  if (allDay) {
    const daysBefore = Math.max(0, Math.ceil(minutes / 1440));
    const at = daysBefore * 1440 - minutes;
    return t.reminderOnDay(daysBefore, `${pad(Math.floor(at / 60))}:${pad(at % 60)}`);
  }
  if (minutes <= 0) return t.reminderAtStart;
  if (minutes % 10080 === 0) return t.reminderBefore(minutes / 10080, 'week');
  if (minutes % 1440 === 0) return t.reminderBefore(minutes / 1440, 'day');
  if (minutes % 60 === 0) return t.reminderBefore(minutes / 60, 'hour');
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

/** The reminders of events, each at the time it is due. */
export function dueReminders(events: CalendarEvent[], zone: string): Due[] {
  return events.flatMap((event) =>
    event.reminders.map((minutes) => ({
      key: `${event.accountId}/${event.id}/${event.occurrence ?? ''}/${minutes}`,
      at: startOf(event, zone) - minutes * 60_000,
      event,
    })),
  );
}
