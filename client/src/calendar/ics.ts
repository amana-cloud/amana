import type { JsEvent } from './jscalendar';
import { rulesOfEvent } from './jscalendar';
import type { Override, Participant, RecurrenceRule } from './recurrence';

/**
 * Calendars as iCalendar files (RFC 5545), to give to other apps. The server reads the ones the
 * person imports (CalendarEvent/parse).
 */

const escaped = (text: string) =>
  text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');

/** A content line folded at 75 characters (RFC 5545 §3.1). */
const fold = (line: string) => line.match(/.{1,74}/gu)?.join('\r\n ') ?? line;

/** "2026-12-07T10:00:00" as iCalendar writes it: "20261207T100000", or "20261207" for a date. */
const compact = (local: string, date: boolean) =>
  date ? local.slice(0, 10).replaceAll('-', '') : local.slice(0, 19).replaceAll('-', '').replaceAll(':', '');

/** A date-time property: a date, a time in a zone, or a floating time. */
function when(name: string, local: string, allDay: boolean, zone: string | null | undefined): string {
  if (allDay) {
    return `${name};VALUE=DATE:${compact(local, true)}`;
  }
  if (zone === 'Etc/UTC' || zone === 'UTC') {
    return `${name}:${compact(local, false)}Z`;
  }
  return zone ? `${name};TZID=${zone}:${compact(local, false)}` : `${name}:${compact(local, false)}`;
}

function rrule(rule: RecurrenceRule, allDay: boolean): string {
  const parts = [`FREQ=${rule.frequency.toUpperCase()}`];
  if (rule.interval && rule.interval > 1) {
    parts.push(`INTERVAL=${rule.interval}`);
  }
  if (rule.count !== undefined) {
    parts.push(`COUNT=${rule.count}`);
  }
  if (rule.until) {
    parts.push(`UNTIL=${compact(rule.until, allDay)}`);
  }
  const list = (name: string, values: (string | number)[] | undefined) => {
    if (values?.length) {
      parts.push(`${name}=${values.join(',')}`);
    }
  };
  list(
    'BYDAY',
    rule.byDay?.map((d) => `${d.nthOfPeriod ?? ''}${d.day.toUpperCase()}`),
  );
  list('BYMONTHDAY', rule.byMonthDay);
  list('BYMONTH', rule.byMonth);
  list('BYYEARDAY', rule.byYearDay);
  list('BYWEEKNO', rule.byWeekNo);
  list('BYHOUR', rule.byHour);
  list('BYMINUTE', rule.byMinute);
  list('BYSECOND', rule.bySecond);
  list('BYSETPOS', rule.bySetPosition);
  if (rule.firstDayOfWeek && rule.firstDayOfWeek !== 'mo') {
    parts.push(`WKST=${rule.firstDayOfWeek.toUpperCase()}`);
  }
  return `RRULE:${parts.join(';')}`;
}

const address = (p: Participant) => p.calendarAddress ?? p.sendTo?.imip ?? (p.email ? `mailto:${p.email}` : null);

function people(participants: Record<string, Participant> | null | undefined): string[] {
  return Object.values(participants ?? {}).flatMap((p) => {
    const uri = address(p);
    if (!uri) {
      return [];
    }
    const name = p.name ? `;CN="${p.name.replaceAll('"', '')}"` : '';
    if (p.roles?.owner) {
      return [`ORGANIZER${name}:${uri}`];
    }
    const status = (p.participationStatus ?? 'needs-action').toUpperCase();
    return [`ATTENDEE${name};PARTSTAT=${status}${p.expectReply ? ';RSVP=TRUE' : ''}:${uri}`];
  });
}

/** The lines of one VEVENT: the event itself, or an occurrence of it changed on its own. */
function vevent(e: JsEvent, uid: string, occurrence?: { id: string; override: Override }): string[] {
  const allDay = e.showWithoutTime ?? false;
  const o = occurrence?.override ?? {};
  const start = (o.start as string | undefined) ?? occurrence?.id ?? e.start;
  const title = (o.title as string | undefined) ?? e.title;
  const description = (o.description as string | undefined) ?? e.description;
  const locations = (('locations' in o ? o.locations : e.locations) ?? {}) as Record<string, { name?: string | null }>;
  const location = Object.values(locations)
    .map((l) => l.name)
    .filter(Boolean)
    .join(', ');
  const stamp = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
  return [
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${stamp}`,
    ...(occurrence ? [when('RECURRENCE-ID', occurrence.id, allDay, e.timeZone)] : []),
    when('DTSTART', start, allDay, e.timeZone),
    `DURATION:${(o.duration as string | undefined) ?? e.duration ?? 'PT0S'}`,
    ...(title ? [`SUMMARY:${escaped(title)}`] : []),
    ...(description ? [`DESCRIPTION:${escaped(description)}`] : []),
    ...(location ? [`LOCATION:${escaped(location)}`] : []),
    ...(e.sequence ? [`SEQUENCE:${e.sequence}`] : []),
    ...((o.status ?? e.status) === 'cancelled' ? ['STATUS:CANCELLED'] : []),
    ...(occurrence ? [] : rulesOfEvent(e).map((rule) => rrule(rule, allDay))),
    ...(occurrence
      ? []
      : Object.entries(e.recurrenceOverrides ?? {})
          .filter(([, override]) => override.excluded)
          .map(([id]) => when('EXDATE', id, allDay, e.timeZone))),
    ...people(e.participants),
    ...Object.values(e.alerts ?? {}).flatMap((alert) =>
      alert.trigger['@type'] === 'OffsetTrigger' && alert.trigger.offset
        ? [
            'BEGIN:VALARM',
            'ACTION:DISPLAY',
            `DESCRIPTION:${escaped(title || 'Reminder')}`,
            `TRIGGER${alert.trigger.relativeTo === 'end' ? ';RELATED=END' : ''}:${alert.trigger.offset}`,
            'END:VALARM',
          ]
        : [],
    ),
    'END:VEVENT',
  ];
}

/** Events as an iCalendar file; an occurrence changed on its own as a VEVENT of its own (RECURRENCE-ID). */
export function serializeIcs(events: JsEvent[], name: string): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Amana//Calendar//EN',
    'CALSCALE:GREGORIAN',
    `X-WR-CALNAME:${escaped(name)}`,
  ];
  for (const e of events) {
    const uid = e.uid ?? e.id;
    lines.push(...vevent(e, uid));
    for (const [id, override] of Object.entries(e.recurrenceOverrides ?? {})) {
      if (!override.excluded) {
        lines.push(...vevent(e, uid, { id, override }));
      }
    }
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

/**
 * The organizer's answer to a counter-proposal it turns down (iTIP DECLINECOUNTER, RFC 5546 §3.2.8):
 * the event as it stands is kept, and the one who proposed hears so. An occurrence proposed alone is
 * named by its RECURRENCE-ID.
 */
export function declineCounterIcs(
  stored: JsEvent,
  proposal: JsEvent,
  organizer: string,
  proposer: { email: string; name?: string | null },
  now = new Date(),
): string {
  const name = proposer.name ? `;CN="${proposer.name.replaceAll('"', '')}"` : '';
  const stamp = `${now.toISOString().slice(0, 19).replaceAll('-', '').replaceAll(':', '')}Z`;
  const occurrence = proposal.recurrenceId
    ? [
        when(
          'RECURRENCE-ID',
          proposal.recurrenceId,
          Boolean(stored.showWithoutTime),
          proposal.recurrenceIdTimeZone ?? stored.timeZone,
        ),
      ]
    : [];
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Amana//Calendar//EN',
    'METHOD:DECLINECOUNTER',
    'BEGIN:VEVENT',
    `UID:${stored.uid ?? proposal.uid ?? stored.id}`,
    `DTSTAMP:${stamp}`,
    `SEQUENCE:${stored.sequence ?? 0}`,
    ...occurrence,
    `ORGANIZER:mailto:${organizer}`,
    `ATTENDEE${name}:mailto:${proposer.email}`,
    ...(stored.title ? [`SUMMARY:${escaped(stored.title)}`] : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return `${lines.map(fold).join('\r\n')}\r\n`;
}
