import { declineCounterIcs, serializeIcs } from '../calendar/ics';
import {
  counterAccepted,
  eventToAdd,
  invitationOf,
  isCalendarPart,
  type JsEvent,
  seriesOf,
} from '../calendar/jscalendar';
import { addressOf } from '../calendar/recurrence';
import type { Calendar, CalendarEvent, Contact, Email, Identity, StorageFolder } from '../types';
import { type Args, CALENDARS, CALENDARS_PARSE, chunks, type JmapClient, MAIL, SUBMISSION } from './jmapClient';
import type { CalendarApi } from './source';

/** JMAP for Calendars (draft-ietf-jmap-calendars), the fields the app reads. */
interface JmapCalendar {
  id: string;
  name: string;
  color?: string | null;
  sortOrder?: number;
  isVisible?: boolean;
  /** The draft names the right to change a calendar mayAdmin; Stalwart grants it with mayDelete. */
  myRights?: { mayAdmin?: boolean; mayDelete?: boolean };
}

/**
 * JSCalendar event (RFC 8984) as JMAP for Calendars serves it. Read whole: Stalwart leaves
 * recurrenceRules out when it is asked for by name.
 */
type JmapEvent = JsEvent;

const CALENDAR_PROPERTIES = ['id', 'name', 'color', 'sortOrder', 'isVisible', 'myRights'];

/** What the calendar needs of the open mailbox: its owner, folders and identities, as they are now. */
export interface CalendarMail {
  me(): Contact;
  roleMailbox(folder: StorageFolder): string | undefined;
  identityOf(from: Contact): (Identity & { id: string }) | undefined;
}

/**
 * The calendars (JMAP for Calendars): read from the mail server, their events computed, changed and
 * answered by Amana's server. Undefined when the session has no calendar.
 */
export function calendarApi(jmap: JmapClient, mail: CalendarMail): CalendarApi | undefined {
  const { raw, accountId, authFetch, request, getEach, queryAll, getMany, upload } = jmap;
  const { roleMailbox, identityOf } = mail;
  // Accounts with calendars: the person's own, and those of the groups and colleagues sharing theirs.
  const ownCalendarsId: string | undefined = raw.primaryAccounts[CALENDARS];
  const calendarAccounts = Object.entries(raw.accounts as Record<string, { name: string; accountCapabilities: object }>)
    .filter(([, account]) => CALENDARS in account.accountCapabilities)
    .map(([id, account]) => ({ id, name: account.name, own: id === ownCalendarsId }));

  /** The person's addresses as a participant, the default one first: fetched once. */
  let participantAddresses: Promise<Contact[]> | null = null;
  const participantIdentities = () => {
    participantAddresses ??= (async () => {
      if (!ownCalendarsId) {
        return [];
      }
      const [result] = await request([CALENDARS], [['ParticipantIdentity/get', { accountId: ownCalendarsId }, 'p']]);
      return (result.list as { name?: string; calendarAddress: string; isDefault?: boolean }[])
        .sort((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false))
        .map((p) => ({ name: p.name ?? '', email: addressOf(p.calendarAddress) }));
    })().catch((error) => {
      participantAddresses = null;
      throw error;
    });
    return participantAddresses;
  };
  const setEvent = async (accountId: string, change: Args) => {
    // Invitations, changes and cancellations reach the participants, when there are some.
    await request([CALENDARS], [['CalendarEvent/set', { accountId, sendSchedulingMessages: true, ...change }, 's']]);
  };

  /** The event a message carries, as the mail server reads it from the message's own mailbox. */
  const parsedOf = async (email: Email): Promise<JmapEvent | null> => {
    const part = email.attachments?.find((a) => isCalendarPart(a) && a.blobId);
    if (!part?.blobId) {
      return null;
    }
    const [parsed] = await request(
      [CALENDARS, CALENDARS_PARSE],
      [['CalendarEvent/parse', { accountId, blobIds: [part.blobId] }, 'p']],
    );
    return ((parsed.parsed as Record<string, JmapEvent[]> | null)?.[part.blobId] ?? [])[0] ?? null;
  };

  /** The event of this UID in the person's own calendars (where the server puts invitations), if there. */
  const storedOf = async (uid: string): Promise<JmapEvent | undefined> => {
    if (!ownCalendarsId) {
      return undefined;
    }
    const [, got] = await request(
      [CALENDARS],
      [
        ['CalendarEvent/query', { accountId: ownCalendarsId, filter: { uid } }, 'q'],
        [
          'CalendarEvent/get',
          { accountId: ownCalendarsId, '#ids': { resultOf: 'q', name: 'CalendarEvent/query', path: '/ids' } },
          'g',
        ],
      ],
    );
    return (got.list as JmapEvent[])[0];
  };

  /** An event's place in Amana's calendar routes: its account and id. */
  const eventPath = (event: CalendarEvent) => `${encodeURIComponent(event.accountId)}/${encodeURIComponent(event.id)}`;

  /** A change of the calendar made by Amana's server, which says why when it refuses. */
  async function calendarWrite(method: string, route: string, body?: unknown): Promise<void> {
    const res = await authFetch(`/api/calendar/${route}`, {
      method,
      ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      const refusal = (await res.json().catch(() => null)) as { error?: string; description?: string } | null;
      throw new Error(
        `Calendar ${method} ${route}: ${res.status} ${refusal?.description || refusal?.error || ''}`.trim(),
      );
    }
  }

  /** Events of these calendars from Amana's server: the occurrences of a period, or those a search finds. */
  async function calendarEvents(
    route: 'occurrences' | 'search',
    shown: Calendar[],
    params: Record<string, string>,
  ): Promise<CalendarEvent[]> {
    const query = new URLSearchParams({ ...params, calendars: shown.map((c) => `${c.accountId}/${c.id}`).join(',') });
    const res = await authFetch(`/api/calendar/${route}?${query}`);
    if (!res.ok) {
      throw new Error(`Calendar ${route}: ${res.status}`);
    }
    return ((await res.json()) as { events: CalendarEvent[] }).events;
  }

  const calendars: CalendarApi = {
    async list() {
      const results = await getEach(
        [CALENDARS],
        calendarAccounts.map(({ id }, i) => [
          'Calendar/get',
          { accountId: id, properties: CALENDAR_PROPERTIES },
          `c${i}`,
        ]),
      );
      return calendarAccounts
        .flatMap((account, i) =>
          ((results[i]?.list ?? []) as JmapCalendar[])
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
                editable: c.myRights?.mayAdmin ?? c.myRights?.mayDelete ?? account.own,
              }),
            ),
        )
        .sort((a, b) => Number(b.own) - Number(a.own));
    },
    async create(name, color) {
      if (!ownCalendarsId) {
        throw new Error('No calendar account in the session');
      }
      const [result] = await request(
        [CALENDARS],
        [['Calendar/set', { accountId: ownCalendarsId, create: { c: { name, color } } }, 's']],
      );
      const { id } = (result.created as Record<string, { id: string }>).c;
      const account = calendarAccounts.find((a) => a.id === ownCalendarsId);
      return {
        id,
        accountId: ownCalendarsId,
        name,
        color,
        visible: true,
        own: true,
        owner: account?.name ?? '',
        editable: true,
      };
    },
    // The occurrences are computed by Amana's server (sync/src/recurrence.rs), from the events it
    // reads with the person's token: repeating ones unfolded, overrides applied, in the zone shown.
    async searchEvents(shown, text, zone) {
      if (!shown.length) {
        return [];
      }
      return calendarEvents('search', shown, { text, zone });
    },
    async events(shown, from, to, floatingZone) {
      if (shown.length === 0) {
        return [];
      }
      return calendarEvents('occurrences', shown, {
        from: from.toISOString(),
        to: to.toISOString(),
        zone: floatingZone,
      });
    },
    // Made, changed, removed and answered by Amana's server (sync/src/event.rs): it keeps what the
    // form cannot show, moves a series' changed occurrences along, and tells those invited.
    async createEvent(next) {
      const { calendar, ...event } = next;
      await calendarWrite('POST', 'events', { calendar: `${calendar.accountId}/${calendar.id}`, event });
    },
    async updateEvent(event, next, scope) {
      const { calendar, ...form } = next;
      await calendarWrite('PATCH', `events/${eventPath(event)}`, {
        event: form,
        ...(calendar.accountId === event.accountId && { calendar: `${calendar.accountId}/${calendar.id}` }),
        ...(event.occurrence && scope === 'occurrence' && { occurrence: event.occurrence, scope }),
      });
    },
    async deleteEvent(event, scope) {
      const one = event.occurrence && scope === 'occurrence';
      const query = one ? `?${new URLSearchParams({ occurrence: event.occurrence ?? '', scope })}` : '';
      await calendarWrite('DELETE', `events/${eventPath(event)}${query}`);
    },
    async fromMessage(email, floatingZone) {
      const invited = await parsedOf(email);
      if (!invited?.uid || !ownCalendarsId) {
        return null;
      }
      const mine = (await participantIdentities()).map((p) => p.email);
      // The server put the invitation in the person's own calendar: found there by its UID.
      const event = await storedOf(invited.uid);
      const calendar =
        event && (await calendars.list()).find((c) => c.accountId === ownCalendarsId && event.calendarIds?.[c.id]);
      // Not in the person's calendars: as the message has it, to be added.
      const stored = event && calendar ? seriesOf(event, calendar, mine) : null;
      return invitationOf(invited, stored, mine, floatingZone);
    },
    async importEvents(calendar, file) {
      // Read by the mail server, whatever type the browser gave the file.
      const { blobId } = await upload(new File([file], file.name, { type: 'text/calendar' }));
      const [parsed] = await request(
        [CALENDARS, CALENDARS_PARSE],
        [['CalendarEvent/parse', { accountId, blobIds: [blobId] }, 'p']],
      );
      const events = ((parsed.parsed as Record<string, JmapEvent[]> | null)?.[blobId] ?? []) as JmapEvent[];
      let added = 0;
      let skipped = 0;
      for (const batch of chunks(events, 50)) {
        const create = Object.fromEntries(batch.map((e, i) => [`e${i}`, eventToAdd(e, calendar.id)]));
        // Added, not sent: an import invites no one.
        const [result] = await request(
          [CALENDARS],
          [['CalendarEvent/set', { accountId: calendar.accountId, create }, 's']],
        );
        added += Object.keys((result.created as object | null) ?? {}).length;
        skipped += Object.keys((result.notCreated as object | null) ?? {}).length;
      }
      return { added, skipped };
    },
    async exportEvents(calendar) {
      const ids = await queryAll('CalendarEvent/query', [CALENDARS], {
        accountId: calendar.accountId,
        filter: { inCalendar: calendar.id },
      });
      const events = await getMany<JmapEvent>(
        ids,
        {},
        {
          method: 'CalendarEvent/get',
          using: [CALENDARS],
          account: calendar.accountId,
        },
      );
      return serializeIcs(events, calendar.name);
    },
    async acceptCounter(email) {
      const parsed = await parsedOf(email);
      if (!parsed?.uid) {
        throw new Error('No proposal');
      }
      const stored = await storedOf(parsed.uid);
      if (!stored || !ownCalendarsId) {
        throw new Error('The event is gone');
      }
      const mine = (await participantIdentities()).map((p) => p.email);
      // Those invited hear of the new time.
      await setEvent(ownCalendarsId, { update: { [stored.id]: counterAccepted(parsed, stored, mine) } });
    },
    async declineCounter(email, note) {
      const parsed = await parsedOf(email);
      if (!parsed?.uid) {
        throw new Error('No proposal');
      }
      const stored = await storedOf(parsed.uid);
      if (!stored) {
        throw new Error('The event is gone');
      }
      const proposer = Object.values(parsed.participants ?? {}).find((p) => !p.roles?.owner);
      const proposerEmail = (proposer?.calendarAddress ?? proposer?.sendTo?.imip ?? '').replace(/^mailto:/i, '');
      if (!proposerEmail) {
        throw new Error('No one proposed it');
      }
      const organizer = (stored.organizerCalendarAddress ?? '').replace(/^mailto:/i, '') || mail.me().email;
      const ics = declineCounterIcs(stored, parsed, organizer, { email: proposerEmail, name: proposer?.name });
      const blob = await upload(new File([ics], 'invite.ics', { type: 'text/calendar' }));
      const drafts = roleMailbox('drafts');
      const sent = roleMailbox('sent');
      if (!drafts || !sent) {
        throw new Error('No drafts or sent mailbox');
      }
      // The organizer's own address when the person has it, else theirs by default.
      const from = identityOf({ name: '', email: organizer });
      // Sent as any message the person writes: from the drafts, then filed in "sent" once accepted.
      await request(
        [MAIL, SUBMISSION],
        [
          [
            'Email/set',
            {
              accountId,
              create: {
                d: {
                  mailboxIds: { [drafts]: true },
                  keywords: { $draft: true, $seen: true },
                  from: [{ name: from?.name ?? mail.me().name, email: from?.email ?? organizer }],
                  to: [{ name: proposer?.name ?? null, email: proposerEmail }],
                  subject: note.subject,
                  bodyValues: { body: { value: note.text } },
                  textBody: [{ partId: 'body', type: 'text/plain' }],
                  attachments: [{ blobId: blob.blobId, type: 'text/calendar', name: 'invite.ics' }],
                },
              },
            },
            'e',
          ],
          [
            'EmailSubmission/set',
            {
              accountId,
              create: { s: { emailId: '#d', identityId: from?.id ?? '' } },
              onSuccessUpdateEmail: {
                '#s': { [`mailboxIds/${drafts}`]: null, [`mailboxIds/${sent}`]: true, 'keywords/$draft': null },
              },
            },
            's',
          ],
        ],
      );
    },
    async addFromMessage(email) {
      const parsed = await parsedOf(email);
      const calendar = (await calendars.list()).find((c) => c.own && c.editable);
      if (!parsed || !calendar) {
        throw new Error('Nothing to add');
      }
      // Added, not sent: the organizer hears from the person when they answer.
      await request(
        [CALENDARS],
        [['CalendarEvent/set', { accountId: calendar.accountId, create: { e: eventToAdd(parsed, calendar.id) } }, 's']],
      );
    },
    async respond(event, status, scope) {
      if (!event.me) {
        return;
      }
      await calendarWrite('POST', `events/${eventPath(event)}/answer`, {
        status,
        ...(event.occurrence && scope === 'occurrence' && { occurrence: event.occurrence, scope }),
      });
    },
    async update(calendar, { name, color, visible }) {
      const patch = { name, color, isVisible: visible };
      await request(
        [CALENDARS],
        [['Calendar/set', { accountId: calendar.accountId, update: { [calendar.id]: patch } }, 'u']],
      );
    },
  };

  return calendarAccounts.length > 0 ? calendars : undefined;
}
