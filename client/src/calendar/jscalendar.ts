import type { Calendar, CalendarEvent, Invitation } from '../types';
import { addDays } from './dates';
import {
  type Alert,
  addressOf,
  type EventSeries,
  meOf,
  type Override,
  occurrences,
  organizedElsewhere,
  type Participant,
  participantList,
  type RecurrenceRule,
} from './recurrence';
import { type CustomZone, instantOf, wallClock, zoneOfDefinition } from './zone';

/**
 * A JSCalendar event (RFC 8984) as JMAP for Calendars serves it, or as CalendarEvent/parse reads
 * one from a message (an iTIP one, RFC 5546, with its method): the fields the app reads.
 */
export interface JsEvent {
  id: string;
  uid?: string;
  /** iTIP: what the message does with the event (request, reply, cancel…), lower-cased. */
  method?: string | null;
  sequence?: number;
  /** Of an occurrence sent on its own: which one, in recurrenceIdTimeZone (or its own zone). */
  recurrenceId?: string | null;
  recurrenceIdTimeZone?: string | null;
  calendarIds?: Record<string, boolean>;
  title?: string;
  showWithoutTime?: boolean;
  start: string;
  timeZone?: string | null;
  timeZones?: Record<string, CustomZone> | null;
  duration?: string;
  description?: string | null;
  locations?: Record<string, { name?: string | null }> | null;
  recurrenceRules?: RecurrenceRule[] | null;
  /** The one rule, as Stalwart keeps an event read from iCalendar (a CalDAV app's, an invitation's). */
  recurrenceRule?: RecurrenceRule | null;
  recurrenceOverrides?: Record<string, Override> | null;
  alerts?: Record<string, Alert> | null;
  useDefaultAlerts?: boolean;
  participants?: Record<string, Participant> | null;
  organizerCalendarAddress?: string | null;
  replyTo?: { imip?: string } | null;
  status?: string | null;
}

/** An event's rules, under either name it may have them. */
export const rulesOfEvent = (e: Pick<JsEvent, 'recurrenceRules' | 'recurrenceRule'>): RecurrenceRule[] =>
  e.recurrenceRules ?? (e.recurrenceRule ? [e.recurrenceRule] : []);

/** JMAP for Calendars: the alerts a calendar gives the events that use its own (useDefaultAlerts). */
export interface DefaultAlerts {
  defaultAlertsWithTime?: Record<string, Alert> | null;
  defaultAlertsWithoutTime?: Record<string, Alert> | null;
}

/**
 * An event as the calendar computes its occurrences, in this calendar; the person's addresses tell
 * theirs apart. One using its calendar's default alerts is reminded by those.
 */
export function seriesOf(
  e: JsEvent,
  calendar: Pick<Calendar, 'id' | 'accountId'>,
  mine: string[],
  defaults: DefaultAlerts = {},
): EventSeries {
  const organizer = e.participants ? addressOf(e.organizerCalendarAddress ?? e.replyTo?.imip) || null : null;
  return {
    id: e.id,
    accountId: calendar.accountId,
    calendarId: calendar.id,
    title: e.title ?? '',
    locations: e.locations ?? null,
    description: e.description ?? '',
    allDay: e.showWithoutTime ?? false,
    start: e.start,
    // A zone the event defines itself (iCalendar's VTIMEZONE, Outlook's own names): read from it.
    timeZone:
      (e.timeZone && e.timeZones?.[e.timeZone] && zoneOfDefinition(e.timeZones[e.timeZone])) || e.timeZone || null,
    duration: e.duration ?? 'PT0S',
    rules: rulesOfEvent(e),
    overrides: e.recurrenceOverrides ?? {},
    alerts:
      (e.useDefaultAlerts
        ? e.showWithoutTime
          ? defaults.defaultAlertsWithoutTime
          : defaults.defaultAlertsWithTime
        : e.alerts) ?? {},
    participants: e.participants ?? null,
    organizer,
    me: meOf(e.participants, organizer, mine),
    organizedElsewhere: organizedElsewhere(e.participants, organizer, mine),
    cancelled: e.status === 'cancelled',
    sequence: e.sequence ?? 0,
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The occurrence an iTIP message is about, as its series keys it: its RECURRENCE-ID, in the series' zone. */
export function occurrenceOf(parsed: JsEvent, series: EventSeries): string | null {
  if (!parsed.recurrenceId) {
    return null;
  }
  const id = parsed.recurrenceId.length === 10 ? `${parsed.recurrenceId}T00:00:00` : parsed.recurrenceId;
  const zone = parsed.recurrenceIdTimeZone ?? parsed.timeZone ?? null;
  if (series.allDay || !zone || !series.timeZone || zone === series.timeZone) {
    return id.slice(0, 19);
  }
  const there = wallClock(instantOf(id.slice(0, 16), zone), series.timeZone);
  return `${there.getFullYear()}-${pad(there.getMonth() + 1)}-${pad(there.getDate())}T${pad(there.getHours())}:${pad(there.getMinutes())}:${id.slice(17, 19) || '00'}`;
}

/** An occurrence of a series, by its key; or its first, for none. null when it is not there (removed). */
export function occurrenceAt(series: EventSeries, id: string | null, floatingZone: string): CalendarEvent | null {
  const at = id ?? series.start;
  const moved = id ? series.overrides[id]?.start : undefined;
  // Around its date, or the date it was moved to, wide enough for any zone.
  const days = [at, moved ?? at].map((d) => new Date(`${d.slice(0, 10)}T00:00:00Z`).getTime());
  const from = addDays(new Date(Math.min(...days)), -2);
  const to = addDays(new Date(Math.max(...days)), 3);
  const list = occurrences(series, from, to, floatingZone);
  if (!id) {
    return list.find((e) => e.occurrence === null || e.occurrence === series.start) ?? list[0] ?? null;
  }
  return list.find((e) => e.occurrence === id) ?? null;
}

/**
 * What an invitation's message shows: the event as the calendar keeps it (`stored`), the occurrence
 * it is about when it is about one, called off when the message cancels it.
 */
export function invitationOf(
  parsed: JsEvent,
  stored: EventSeries | null,
  mine: string[],
  floatingZone: string,
): Invitation | null {
  const method = (parsed.method ?? 'publish').toLowerCase();
  const series = stored ?? seriesOf(parsed, { id: '', accountId: '' }, mine);
  const occurrence = stored ? occurrenceOf(parsed, stored) : null;
  // Of an occurrence the calendar no longer has (cancelled and removed), the message's own.
  const own = { ...seriesOf(parsed, { id: series.calendarId, accountId: series.accountId }, mine), id: series.id };
  const fallback = occurrenceAt(own, null, floatingZone);
  // Still the occurrence it is about: an answer from it goes to that occurrence, never the series.
  const event =
    occurrenceAt(series, occurrence, floatingZone) ?? (fallback && occurrence ? { ...fallback, occurrence } : fallback);
  if (!event) {
    return null;
  }
  // Sent to the organizer: who answered what (a reply), or which time they would rather have (a counter).
  const answers =
    method === 'reply' || method === 'counter'
      ? participantList(parsed.participants, own.organizer).filter((p) => !p.organizer && !mine.includes(p.email))
      : [];
  const proposal = method === 'counter' ? occurrenceAt(own, null, floatingZone) : null;
  return {
    method,
    occurrence,
    stored: stored !== null,
    // An invitation the organizer changed since (RFC 5546 §2.1.5): the calendar has a later one.
    outdated:
      stored !== null && (method === 'request' || method === 'add') && (parsed.sequence ?? 0) < (stored.sequence ?? 0),
    answers,
    proposed: proposal && { allDay: proposal.allDay, start: proposal.start, end: proposal.end },
    event: method === 'cancel' ? { ...event, cancelled: true } : event,
  };
}

/**
 * The change accepting a counter-proposal makes to the event it is about: the time proposed, for
 * the occurrence it is about or the series; a new version, those invited asked again (the one
 * proposing it keeps their answer).
 */
export function counterAccepted(parsed: JsEvent, stored: JsEvent, mine: string[]): Record<string, unknown> {
  const series = seriesOf(stored, { id: '', accountId: '' }, mine);
  const occurrence = occurrenceOf(parsed, series);
  const proposer = addressOf(Object.values(parsed.participants ?? {}).find((p) => !p.roles?.owner)?.calendarAddress);
  const participants = structuredClone(stored.participants ?? {});
  for (const p of Object.values(participants)) {
    if (!p.roles?.owner && addressOf(p.calendarAddress ?? p.sendTo?.imip ?? p.email) !== proposer) {
      p.participationStatus = 'needs-action';
    }
  }
  const timing = { start: parsed.start, duration: parsed.duration ?? stored.duration ?? 'PT0S' };
  const sequence = (stored.sequence ?? 0) + 1;
  if (occurrence) {
    const overrides = structuredClone(stored.recurrenceOverrides ?? {});
    overrides[occurrence] = { ...overrides[occurrence], ...timing };
    return { recurrenceOverrides: overrides, participants, sequence };
  }
  return { ...timing, ...(parsed.timeZone ? { timeZone: parsed.timeZone } : {}), participants, sequence };
}

/** A message's calendar part: an invitation, or an event sent to be added (.ics). */
export const isCalendarPart = (part: { type?: string; name?: string | null }) =>
  /^(text\/calendar|application\/ics)\b/i.test(part.type ?? '') || /\.ics$/i.test(part.name ?? '');

/**
 * An event read from a message, as it is created in a calendar: the same UID (the organizer's
 * later changes find it), without what only the message says (its method, the server's id).
 */
export function eventToAdd(parsed: JsEvent, calendarId: string): Record<string, unknown> {
  const { id: _id, method: _method, calendarIds: _calendars, ...event } = parsed;
  return { '@type': 'Event', ...event, calendarIds: { [calendarId]: true } };
}
