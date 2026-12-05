import { api, JMAP_URL, token } from '../stack/stack';
import { ensurePerson, type Person } from './load';

/**
 * The calendar fixtures: the person's calendars (Personnel, Travail) and a team's (Équipe, shared
 * with them to read only), with their events of this week, as other calendar apps would leave
 * them. Loaded through JMAP for Calendars before each calendar test, over what the last one left.
 *
 * The team is an account of its own next to the test account (`<username>-team`): a group's
 * calendar is one its members may change, where this one is only theirs to read.
 */

const ZONE = 'Europe/Paris';
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars', 'urn:ietf:params:jmap:mail'];
const LEA = { name: 'Léa Martin', email: 'lea@studio-martin.example' };
const CAMILLE = { name: 'Camille Laurent', email: 'camille@amana.test' };

type Call = [string, Record<string, unknown>, string];

/**
 * Each user's token and account, kept a few minutes: the mail server limits how many sessions are
 * opened from a fresh token, and every test loads the fixtures again.
 */
const sessions = new Map<string, { authorization: string; accountId: string; until: number }>();

async function sessionOf(username: string) {
  const kept = sessions.get(username);
  if (kept && kept.until > Date.now()) {
    return kept;
  }
  const authorization = `Bearer ${await token(username)}`;
  const response = await fetch(`${JMAP_URL}/session`, { headers: { authorization } });
  if (!response.ok) {
    throw new Error(`JMAP session for ${username}: ${response.status}`);
  }
  const session = await response.json();
  const fresh = {
    authorization,
    accountId: session.primaryAccounts['urn:ietf:params:jmap:calendars'] as string,
    until: Date.now() + 120_000,
  };
  sessions.set(username, fresh);
  return fresh;
}

/** JMAP for Calendars as a user, on their own account. */
async function calendarsOf(username: string) {
  const { authorization, accountId } = await sessionOf(username);
  const jmap = async (calls: Call[]) => {
    const response = await fetch(`${JMAP_URL}/`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        using: USING,
        methodCalls: calls.map(([name, args, id]) => [name, { accountId, ...args }, id]),
      }),
    });
    if (!response.ok) {
      throw new Error(`JMAP for ${username}: ${response.status} ${await response.text()}`);
    }
    const results = (await response.json()).methodResponses as [string, Record<string, unknown>, string][];
    for (const [name, args] of results) {
      if (name === 'error') {
        throw new Error(`JMAP for ${username}: ${JSON.stringify(args)}`);
      }
      for (const refused of ['notCreated', 'notUpdated', 'notDestroyed']) {
        if (args[refused] && Object.keys(args[refused] as object).length) {
          throw new Error(`${name} for ${username}: ${JSON.stringify(args[refused])}`);
        }
      }
    }
    return results.map(([, args]) => args);
  };
  /** The events of an iCalendar text, as the mail server reads them (CalendarEvent/parse). */
  const parse = async (ics: string) => {
    const upload = await fetch(`${JMAP_URL}/upload/${accountId}/`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'text/calendar' },
      body: ics,
    });
    if (!upload.ok) {
      throw new Error(`Upload for ${username}: ${upload.status}`);
    }
    const { blobId } = (await upload.json()) as { blobId: string };
    const response = await fetch(`${JMAP_URL}/`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        using: [...USING, 'urn:ietf:params:jmap:calendars:parse'],
        methodCalls: [['CalendarEvent/parse', { accountId, blobIds: [blobId] }, 'p']],
      }),
    });
    const [[, parsed]] = (await response.json()).methodResponses;
    return parsed.parsed[blobId] as Record<string, unknown>[];
  };
  return { accountId, jmap, parse };
}

/**
 * Two events as Outlook writes them, {{day}} their day: zones under Windows' names, one of them
 * of its own making ("Customized Time Zone"), each defined in the file.
 */
const OUTLOOK = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Microsoft Corporation//Outlook 16.0 MIMEDIR//EN',
  'BEGIN:VTIMEZONE',
  'TZID:Eastern Standard Time',
  'BEGIN:STANDARD',
  'DTSTART:16011104T020000',
  'RRULE:FREQ=YEARLY;BYDAY=1SU;BYMONTH=11',
  'TZOFFSETFROM:-0400',
  'TZOFFSETTO:-0500',
  'END:STANDARD',
  'BEGIN:DAYLIGHT',
  'DTSTART:16010311T020000',
  'RRULE:FREQ=YEARLY;BYDAY=2SU;BYMONTH=3',
  'TZOFFSETFROM:-0500',
  'TZOFFSETTO:-0400',
  'END:DAYLIGHT',
  'END:VTIMEZONE',
  'BEGIN:VTIMEZONE',
  'TZID:Customized Time Zone',
  'BEGIN:STANDARD',
  'DTSTART:16010101T000000',
  'TZOFFSETFROM:+0100',
  'TZOFFSETTO:+0100',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'UID:montreal',
  'DTSTAMP:20250101T000000Z',
  // 09:00 in New York.
  'DTSTART;TZID=Eastern Standard Time:{{day}}T090000',
  'DURATION:PT30M',
  'SUMMARY:Appel avec Montréal',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:import',
  'DTSTAMP:20250101T000000Z',
  'DTSTART;TZID=Customized Time Zone:{{day}}T110000',
  'DURATION:PT30M',
  'SUMMARY:Rendez-vous importé',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n');

/** The date of Monday of this week plus `n` days, in the zone, as YYYY-MM-DD. */
export function dayOf(n: number): string {
  const today = new Date(new Date().toLocaleString('en-US', { timeZone: ZONE }));
  const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ((today.getDay() + 6) % 7) + n);
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
}

/** Every event of the account removed, telling no one, and every calendar but its first. */
async function emptied(jmap: Awaited<ReturnType<typeof calendarsOf>>['jmap']) {
  for (;;) {
    const [query] = await jmap([['CalendarEvent/query', { limit: 500 }, 'q']]);
    const ids = query.ids as string[];
    if (!ids.length) {
      break;
    }
    await jmap([['CalendarEvent/set', { destroy: ids, sendSchedulingMessages: false }, 'd']]);
  }
  const [got] = await jmap([['Calendar/get', { properties: ['isDefault', 'sortOrder'] }, 'c']]);
  const list = got.list as { id: string; isDefault?: boolean }[];
  const kept = list.find((c) => c.isDefault) ?? list[0];
  const others = list.filter((c) => c !== kept).map((c) => c.id);
  if (others.length) {
    await jmap([['Calendar/set', { destroy: others, onDestroyRemoveEvents: true }, 'd']]);
  }
  return kept?.id;
}

const teams = new Map<string, Person>();
/** The people whose participant name is set already. */
const named = new Set<string>();
/** The Outlook events, as the mail server read them, by the text read. */
const outlookEvents = new Map<string, Record<string, unknown>[]>();

/**
 * A new calendar of `owner`'s, shared with `reader` to read only (their account is their
 * principal), nothing else of the owner's shared: its id.
 */
export async function shareCalendar(owner: string, reader: string, name: string, color: string): Promise<string> {
  const { accountId } = await sessionOf(reader);
  const { jmap } = await calendarsOf(owner);
  const [made] = await jmap([
    [
      'Calendar/set',
      { create: { c: { name, color, shareWith: { [accountId]: { mayReadItems: true, mayReadFreeBusy: true } } } } },
      's',
    ],
  ]);
  return (made.created as Record<string, { id: string }>).c.id;
}

/**
 * `owner`'s mailbox delegated to `delegate` through Amana's API, as a person does it, once the sync
 * service shared it: the delegate's session reads it.
 */
async function delegateMail(owner: Person, delegate: Person) {
  const reads = async () => {
    const { authorization } = await sessionOf(delegate.username);
    const session = await (await fetch(`${JMAP_URL}/session`, { headers: { authorization } })).json();
    const account = Object.entries(session.accounts as Record<string, { name: string }>).find(
      ([, a]) => a.name === owner.email,
    )?.[0];
    if (!account) {
      return false;
    }
    const response = await fetch(`${JMAP_URL}/`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
        methodCalls: [['Mailbox/get', { accountId: account, properties: ['name'] }, 'm']],
      }),
    });
    return (await response.json()).methodResponses[0][0] === 'Mailbox/get';
  };
  if (await reads()) {
    return;
  }
  const { colleagues } = (await api(owner.username, '/api/me')).body as {
    colleagues: { id: string; username: string }[];
  };
  const id = colleagues.find((c) => c.username === delegate.username)?.id;
  if (!id) {
    throw new Error(`${delegate.username} is not among ${owner.username}'s colleagues`);
  }
  const set = await api(owner.username, '/api/me/delegates', {
    method: 'PUT',
    body: { delegates: [{ id, until: null }] },
  });
  if (set.status >= 300) {
    throw new Error(`Delegation of ${owner.username} to ${delegate.username}: ${set.status}`);
  }
  for (let tries = 0; tries < 60; tries++) {
    if (await reads()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`The sync service did not share ${owner.username}'s mailbox with ${delegate.username}`);
}

/** The person's calendars and the team's, emptied, then filled with the fixture events. */
export async function loadCalendars(person: Person) {
  const teamName = `${person.username}-team`;
  const team = teams.get(teamName) ?? (await ensurePerson(teamName, 'Équipe'));
  const own = await calendarsOf(person.username);
  const shared = await calendarsOf(team.username);

  // Their name as a participant, as they would have set it: the mail server's is their username.
  if (!named.has(person.username)) {
    const [identities] = await own.jmap([['ParticipantIdentity/get', {}, 'p']]);
    const update = Object.fromEntries((identities.list as { id: string }[]).map((p) => [p.id, { name: person.name }]));
    await own.jmap([['ParticipantIdentity/set', { update }, 'p']]);
    named.add(person.username);
  }

  // The person's: their first calendar renamed Personnel, Travail made next to it.
  const first = await emptied(own.jmap);
  const [made] = await own.jmap([
    [
      'Calendar/set',
      {
        update: first ? { [first]: { name: 'Personnel', color: '#3b82f6', isVisible: true, sortOrder: 0 } } : {},
        create: {
          ...(first ? {} : { personal: { name: 'Personnel', color: '#3b82f6', sortOrder: 0 } }),
          work: { name: 'Travail', color: '#16a34a', sortOrder: 1 },
        },
      },
      's',
    ],
  ]);
  const created = made.created as Record<string, { id: string }>;
  const personal = first ?? created.personal.id;
  const work = created.work.id;

  // The team's, shared with the person to read only.
  await emptied(shared.jmap);
  const teamCalendar = await shareCalendar(team.username, person.username, 'Équipe', '#ea580c');
  // Its mail too: the app does not open for someone with a mailbox account they may not read
  // (calendars.spec.ts, "a calendar shared alone"). The sync service owns the sharing of mailboxes
  // and takes away any share it did not plan: the team delegates its mailbox to the person.
  await delegateMail(team, person);
  teams.set(teamName, team);

  const day = dayOf;
  const me = { name: person.name, email: person.email };
  const timed = (
    uid: string,
    calendar: string,
    title: string,
    n: number,
    start: string,
    duration: string,
    more: Record<string, unknown> = {},
  ) => ({
    '@type': 'Event',
    uid,
    calendarIds: { [calendar]: true },
    title,
    start: `${day(n)}T${start}:00`,
    timeZone: ZONE,
    duration,
    useDefaultAlerts: false,
    ...more,
  });
  const participant = (who: { name: string; email: string }, status: string, owner = false) => ({
    '@type': 'Participant',
    name: who.name,
    calendarAddress: `mailto:${who.email}`,
    sendTo: { imip: `mailto:${who.email}` },
    roles: owner ? { owner: true, attendee: true } : { attendee: true },
    participationStatus: status,
  });
  /** Organized by the person, those invited with the answers they gave. */
  const invites = (answers: [{ name: string; email: string }, string][]) => ({
    participants: {
      organizer: participant(me, 'accepted', true),
      ...Object.fromEntries(answers.map(([who, status], i) => [`p${i + 1}`, participant(who, status)])),
    },
    organizerCalendarAddress: `mailto:${me.email}`,
    replyTo: { imip: `mailto:${me.email}` },
  });
  /** Organized by Léa. */
  const byLea = (others: Record<string, unknown>) => ({
    participants: { lea: participant(LEA, 'accepted', true), ...others },
    organizerCalendarAddress: `mailto:${LEA.email}`,
    replyTo: { imip: `mailto:${LEA.email}` },
  });
  const weekly = [{ '@type': 'RecurrenceRule', frequency: 'weekly' }];
  const location = (name: string) => ({ l1: { '@type': 'Location', name } });

  const mine = [
    timed('review', work, 'Revue de la maquette avec Léa', 1, '14:00', 'PT1H30M', {
      ...invites([[LEA, 'accepted']]),
      locations: location('Studio Martin, 12 rue des Arts'),
      description: 'Relire ensemble la maquette de la page d’accueil et décider des couleurs.',
    }),
    timed('lunch', personal, 'Déjeuner avec Camille', 2, '12:30', 'PT1H15M'),
    timed('client', work, 'Appel client : Studio Martin', 2, '13:00', 'PT1H'),
    timed('dentist', personal, 'Dentiste', 4, '08:30', 'PT45M', {
      alerts: {
        r1: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-P1D', relativeTo: 'start' } },
      },
    }),
    // Mondays, Wednesdays and Fridays: a rule the app's choices do not name, kept as it is.
    timed('run', personal, 'Course à pied', -7, '07:00', 'PT45M', {
      recurrenceRules: [
        {
          '@type': 'RecurrenceRule',
          frequency: 'weekly',
          byDay: ['mo', 'we', 'fr'].map((d) => ({ '@type': 'NDay', day: d })),
        },
      ],
    }),
    // Léa invites the person: theirs to answer. Changed once since she first sent it.
    timed('workshop', personal, 'Atelier design system', 3, '10:00', 'PT2H', {
      ...byLea({ me: participant(me, 'needs-action'), camille: participant(CAMILLE, 'tentative') }),
      sequence: 1,
    }),
    // Every Thursday with Léa, the person's: she cannot come this week.
    timed('weekly-lea', work, 'Point hebdo avec Léa', -4, '09:00', 'PT30M', {
      ...invites([[LEA, 'accepted']]),
      recurrenceRules: weekly,
      recurrenceOverrides: {
        [`${day(3)}T09:00:00`]: {
          participants: {
            organizer: participant(me, 'accepted', true),
            p1: participant(LEA, 'declined'),
          },
        },
      },
    }),
    // Every Tuesday, Léa's: next week's moved to the afternoon by her message.
    timed('committee', personal, 'Comité de lecture', -6, '11:00', 'PT1H', {
      ...byLea({ me: participant(me, 'accepted') }),
      recurrenceRules: weekly,
      recurrenceOverrides: { [`${day(8)}T11:00:00`]: { start: `${day(8)}T15:00:00` } },
    }),
    // Forwarded by a colleague: Léa organizes it, the person is not among those she invited.
    timed('launch', personal, 'Lancement du site', 4, '17:00', 'PT1H', {
      ...byLea({ camille: participant(CAMILLE, 'accepted') }),
    }),
    // In no zone (made so by another app): at 07:30 wherever the person is.
    timed('meditation', personal, 'Méditation', 5, '07:30', 'PT20M', { timeZone: null }),
    {
      ...timed('fair', work, 'Salon du numérique', 3, '00:00', 'P2D', {
        locations: location('Parc des expositions'),
      }),
      showWithoutTime: true,
      timeZone: null,
    },
  ];
  const theirs = [
    // Every Monday, from a month ago: the weeks before and after show it too.
    timed('standup', teamCalendar, 'Point d’équipe', -28, '09:30', 'PT30M', { recurrenceRules: weekly }),
    timed('sprint', teamCalendar, 'Revue de sprint', 3, '16:00', 'PT1H'),
  ];
  await own.jmap([
    [
      'CalendarEvent/set',
      { create: Object.fromEntries(mine.map((e) => [e.uid, e])), sendSchedulingMessages: false },
      'e',
    ],
  ]);
  // Made in Outlook, their zones under Windows' names (one no other app knows): as the mail server
  // reads them from the iCalendar Outlook writes. Read once a run, by the team: the mail server
  // holds few uploads of an account, and the person's go to the mail fixtures.
  const ics = OUTLOOK.replaceAll('{{day}}', day(0).replaceAll('-', ''));
  if (!outlookEvents.has(ics)) {
    outlookEvents.set(ics, await shared.parse(ics));
  }
  const outlook = outlookEvents.get(ics) ?? [];
  const calendarOf: Record<string, string> = { montreal: work, import: personal };
  await own.jmap([
    [
      'CalendarEvent/set',
      {
        create: Object.fromEntries(
          outlook.map(({ id: _id, calendarIds: _calendars, ...e }) => [
            e.uid,
            { ...e, calendarIds: { [calendarOf[e.uid as string]]: true } },
          ]),
        ),
        sendSchedulingMessages: false,
      },
      'o',
    ],
  ]);
  await shared.jmap([
    [
      'CalendarEvent/set',
      { create: Object.fromEntries(theirs.map((e) => [e.uid, e])), sendSchedulingMessages: false },
      'e',
    ],
  ]);
}
