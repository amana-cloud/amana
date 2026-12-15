import { t } from '../i18n';
import { apiOrigin, connectApi } from '../shared/api';
import type { Session } from '../shared/auth';
import { watchEvents } from '../shared/events';
import type { Calendar, CalendarEvent, ParticipationStatus, Repeat } from './types';
import { instantOf, shownZone } from './zone';

const CORE = 'urn:ietf:params:jmap:core';
const CALENDARS = 'urn:ietf:params:jmap:calendars';
const CALENDARS_PARSE = 'urn:ietf:params:jmap:calendars:parse';

/** An answer to an invitation, for one occurrence of a repeating event or for all of it. */
export type Scope = 'occurrence' | 'series';

/**
 * An event as the form sends it to Amana's server: times as typed, in the event's zone
 * (YYYY-MM-DDTHH:mm, or YYYY-MM-DD for whole days, `end` the day after the last).
 */
export type EventForm = {
  title: string;
  allDay: boolean;
  start: string;
  end: string;
  timeZone: string;
  floating?: boolean;
  location: string;
  description: string;
  /** "custom" with no rule keeps the rules a series made elsewhere has. */
  repeat: Repeat;
  rule: null;
  reminders: number[];
  participants: { name: string; email: string }[];
};

/**
 * The person's calendars. Their occurrences come from Amana's server, which reads the events with
 * the person's token and unfolds repeating ones (sync/src/recurrence.rs); answers to invitations
 * go to the mail server, which sends them to the organizer.
 */
export async function connectCalendar(session: Session) {
  const send = connectApi(session, t.calendarServer);
  const raw: {
    primaryAccounts: Record<string, string>;
    accounts: Record<string, { name: string; accountCapabilities: Record<string, unknown> }>;
    eventSourceUrl: string;
  } = await (await send('/jmap/session')).json();
  const own = raw.primaryAccounts[CALENDARS];
  const accounts = Object.entries(raw.accounts)
    .filter(([, a]) => CALENDARS in a.accountCapabilities)
    .map(([id, a]) => ({ id, name: a.name, own: id === own }));

  async function jmap(calls: [string, Record<string, unknown>][], using = [CORE, CALENDARS]) {
    const { methodResponses } = await (
      await send('/jmap/', {
        method: 'POST',
        body: JSON.stringify({ using, methodCalls: calls.map(([n, a], i) => [n, a, String(i)]) }),
      })
    ).json();
    return calls.map(([name], i) => {
      const [method, result] = methodResponses[i] ?? [];
      if (method !== name) {
        throw new Error(t.operationRefused(result?.type ?? name));
      }
      return result;
    });
  }

  /** Every calendar the person can see, their own first. */
  async function calendars(): Promise<Calendar[]> {
    if (!accounts.length) {
      return [];
    }
    const results = await jmap(
      accounts.map(({ id }) => [
        'Calendar/get',
        { accountId: id, properties: ['id', 'name', 'color', 'isVisible', 'sortOrder'] },
      ]),
    );
    return accounts
      .flatMap((account, i) =>
        (
          (results[i]?.list ?? []) as {
            id: string;
            name: string;
            color?: string | null;
            isVisible?: boolean;
            sortOrder?: number;
          }[]
        )
          .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name))
          .map(
            (c): Calendar => ({
              id: c.id,
              accountId: account.id,
              name: c.name,
              color: c.color ?? null,
              visible: c.isVisible ?? true,
              own: account.own,
              owner: account.name,
              editable: account.own,
            }),
          ),
      )
      .sort((a, b) => Number(b.own) - Number(a.own));
  }

  /**
   * The occurrences of the visible calendars overlapping the days [from, to) of the zone shown, which
   * is also where Amana's server places floating times.
   */
  async function occurrences(from: string, to: string): Promise<CalendarEvent[]> {
    const zone = shownZone();
    const query = new URLSearchParams({
      from: instantOf(from, zone).toISOString(),
      to: instantOf(to, zone).toISOString(),
      zone,
    });
    const res = await send(`/api/calendar/occurrences?${query}`);
    return ((await res.json()) as { events: CalendarEvent[] }).events;
  }

  /** A change made by Amana's server (sync/src/event.rs), which says why when it refuses one. */
  async function write(method: string, route: string, body?: unknown) {
    const res = await fetch(`${apiOrigin()}/api/calendar/${route}`, {
      method,
      headers: {
        authorization: await session.authorization(),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (res.ok) {
      return;
    }
    if (res.status === 401) {
      throw new Error(t.sessionRefused);
    }
    const refusal = (await res.json().catch(() => null)) as { error?: string; description?: string } | null;
    throw new Error(t.calendarRefused(refusal?.description || refusal?.error || `HTTP ${res.status}`));
  }
  const path = (e: CalendarEvent) => `events/${encodeURIComponent(e.accountId)}/${encodeURIComponent(e.id)}`;
  const one = (e: CalendarEvent, scope: Scope) =>
    e.occurrence && scope === 'occurrence' ? { occurrence: e.occurrence, scope } : {};

  /** A new event in this calendar, the person its organizer: those invited are sent the invitation. */
  async function create(calendar: Calendar, form: EventForm) {
    await write('POST', 'events', { calendar: `${calendar.accountId}/${calendar.id}`, event: form });
  }

  /** An event changed by its organizer: the whole series, or one occurrence alone. */
  async function update(event: CalendarEvent, form: EventForm, scope: Scope, calendar?: Calendar) {
    await write('PATCH', path(event), {
      event: form,
      ...(calendar && calendar.accountId === event.accountId && { calendar: `${calendar.accountId}/${calendar.id}` }),
      ...one(event, scope),
    });
  }

  /** An event removed: the whole series, or one occurrence alone. */
  async function remove(event: CalendarEvent, scope: Scope) {
    const query =
      event.occurrence && scope === 'occurrence'
        ? `?${new URLSearchParams({ occurrence: event.occurrence, scope })}`
        : '';
    await write('DELETE', `${path(event)}${query}`);
  }

  /** The person's answer to an invitation, sent to its organizer: for the series, or one occurrence. */
  async function respond(event: CalendarEvent, status: ParticipationStatus, scope: Scope) {
    if (!event.me) {
      return;
    }
    await write('POST', `${path(event)}/answer`, { status, ...one(event, scope) });
  }

  /**
   * The event a message's calendar part (`blobId`) invites the person to, as their calendar keeps
   * it (the mail server puts invitations there): null when it is not there, or the part is none.
   */
  async function invitation(blobId: string): Promise<{ event: CalendarEvent; scope: Scope } | null> {
    if (!own) {
      return null;
    }
    const [parsed] = await jmap(
      [['CalendarEvent/parse', { accountId: own, blobIds: [blobId] }]],
      [CORE, CALENDARS, CALENDARS_PARSE],
    );
    const invited = ((parsed?.parsed as Record<string, { uid?: string; start?: string; recurrenceId?: string }[]>)?.[
      blobId
    ] ?? [])[0];
    if (!invited?.uid || !invited.start) {
      return null;
    }
    const [, got] = await jmap([
      ['CalendarEvent/query', { accountId: own, filter: { uid: invited.uid } }],
      [
        'CalendarEvent/get',
        { accountId: own, '#ids': { resultOf: '0', name: 'CalendarEvent/query', path: '/ids' }, properties: ['id'] },
      ],
    ]);
    const id = ((got?.list ?? []) as { id: string }[])[0]?.id;
    if (!id) {
      return null;
    }
    // Its occurrence in the days around the time the message says, as the calendar shows it.
    const day = new Date(`${(invited.recurrenceId ?? invited.start).slice(0, 10)}T00:00:00Z`);
    const around = (days: number) => new Date(day.getTime() + days * 864e5).toISOString().slice(0, 10);
    const found = (await occurrences(around(-2), around(3))).filter((e) => e.accountId === own && e.id === id);
    const wanted = invited.recurrenceId?.slice(0, 16);
    const event = found.find((e) => !wanted || e.occurrence?.slice(0, 16) === wanted) ?? found[0];
    // A message about one occurrence is answered for it alone; one about the series, for all of it.
    return event ? { event, scope: wanted ? 'occurrence' : 'series' } : null;
  }

  /** Calls `onChange` whenever a calendar changes on the server. Returns how to stop listening. */
  function watch(onChange: () => void) {
    const target = new URL(raw.eventSourceUrl, 'https://mail.invalid');
    const url = apiOrigin() + target.pathname + target.search.replace(/%7B/gi, '{').replace(/%7D/gi, '}');
    return watchEvents(
      url,
      () => session.authorization(),
      (name, data) => {
        if (name === 'state' && /"(CalendarEvent|Calendar)"/.test(data)) {
          onChange();
        }
      },
      onChange,
    );
  }

  /** The organization's people and shared mailboxes, to invite. */
  async function directory(): Promise<{ name: string; email: string }[]> {
    const found: { people?: { name: string; email: string }[]; groups?: { name: string; email: string }[] } = await (
      await send('/api/directory')
    ).json();
    return [...(found.people ?? []), ...(found.groups ?? [])].filter((c) => c.email);
  }

  return {
    calendars,
    occurrences,
    directory,
    create,
    update,
    remove,
    respond,
    invitation,
    watch,
    hasCalendars: accounts.length > 0,
  };
}

export type CalendarSource = Awaited<ReturnType<typeof connectCalendar>>;
