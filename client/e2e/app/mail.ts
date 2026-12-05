import type { Page } from '@playwright/test';
import { ensurePerson, type Person, refillMail } from '../fixtures/load';
import { api, asUser, JMAP_URL } from '../stack/stack';
import { expect, Mailbox } from './test';

/** Helpers for the mail tests on the real stack. */

/** A 1×1 PNG, small and valid. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * The fixture's remote images (https://cdn.banque-horizon.example/…), answered with a small image
 * in place of Amana's server, which cannot reach a domain that does not exist.
 */
export async function serveRemoteImages(page: Page) {
  await page.route(/\/api\/image\?/, (route) => {
    const url = new URL(route.request().url()).searchParams.get('url') ?? '';
    if (!url.startsWith('https://cdn.banque-horizon.example/')) {
      return route.fallback();
    }
    return route.fulfill({ status: 200, contentType: 'image/png', body: PNG });
  });
}

/**
 * The fixture mailbox, put back as the fixtures have it (then `more` added), signed in with its list named
 * `listName`.
 */
export async function openFixtureMailbox(
  page: Page,
  person: Person,
  listName = 'Conversations',
  more?: () => Promise<void>,
): Promise<Mailbox> {
  await refillMail(person);
  await more?.();
  const mailbox = new Mailbox(page, person, listName);
  await mailbox.open();
  return mailbox;
}

/** The messages with exactly this subject, as the server keeps them: roles of their folders (labels left out), keywords. */
export async function messagesBySubject(
  person: Person,
  subject: string,
): Promise<{ id: string; roles: string[]; keywords: Record<string, boolean> }[]> {
  const { accountId, jmap } = await asUser(person.username);
  const [[, boxes], , [, got]] = await jmap([
    ['Mailbox/get', { accountId, properties: ['role'] }, 'm'],
    ['Email/query', { accountId, filter: { subject } }, 'q'],
    [
      'Email/get',
      {
        accountId,
        '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
        properties: ['subject', 'mailboxIds', 'keywords'],
      },
      'g',
    ],
  ]);
  const roles = new Map<string, string | null>(
    (boxes.list as { id: string; role: string | null }[]).map((m) => [m.id, m.role]),
  );
  return (
    got.list as { id: string; subject: string; mailboxIds: Record<string, true>; keywords: Record<string, boolean> }[]
  )
    .filter((m) => m.subject === subject)
    .map((m) => ({
      id: m.id,
      roles: Object.keys(m.mailboxIds)
        .map((id) => roles.get(id))
        .filter((role): role is string => !!role)
        .sort(),
      keywords: m.keywords,
    }));
}

/** How many messages the folder with this role holds on the server. */
export async function countIn(person: Person, role: string): Promise<number> {
  const { accountId, jmap } = await asUser(person.username);
  const [[, boxes]] = await jmap([['Mailbox/query', { accountId, filter: { role } }, 'b']]);
  const [[, query]] = await jmap([
    ['Email/query', { accountId, filter: { inMailbox: boxes.ids[0] }, calculateTotal: true, limit: 1 }, 'q'],
  ]);
  return query.total;
}

/**
 * `count` plain messages made in the folder with this role, a minute apart and older than the
 * fixtures: built by the server from their parts (Email/set), with no upload, which the server
 * counts against a quota.
 */
export async function fillFolder(person: Person, role: string, count: number, { unread = false } = {}) {
  const { accountId, jmap } = await asUser(person.username);
  const [[, boxes]] = await jmap([['Mailbox/query', { accountId, filter: { role } }, 'b']]);
  const create = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `f${i}`,
      {
        mailboxIds: { [boxes.ids[0]]: true },
        keywords: unread ? {} : { $seen: true },
        from: [{ name: 'Lettre d’information', email: 'lettre@info.example' }],
        to: [{ name: person.name, email: person.email }],
        subject: `Lettre n° ${i + 1}`,
        receivedAt: new Date(Date.now() - (60 * 24 * 90 + i) * 60_000).toISOString().replace(/\.\d+Z$/, 'Z'),
        bodyValues: { b: { value: `Numéro ${i + 1} de la lettre.` } },
        textBody: [{ partId: 'b', type: 'text/plain' }],
      },
    ]),
  );
  const [[, made]] = await jmap([['Email/set', { accountId, create }, 's']]);
  if (made.notCreated && Object.keys(made.notCreated).length) {
    throw new Error(`Filler refused: ${JSON.stringify(made.notCreated)}`);
  }
}

/** A colleague of the worker's own (Sofia Moreau), who hands their mailbox to the worker's account. */
export async function delegatedColleague(person: Person): Promise<Person> {
  const colleague = await ensurePerson(`${person.username}-boss`, 'Sofia Moreau');
  const { colleagues } = (await api(colleague.username, '/api/me')).body as {
    colleagues: { id: string; username: string }[];
  };
  const me = colleagues.find((c) => c.username === person.username);
  if (!me) {
    throw new Error(`${person.username} is not among ${colleague.username}'s colleagues`);
  }
  const set = await api(colleague.username, '/api/me/delegates', {
    method: 'PUT',
    body: { delegates: [{ id: me.id, until: null }] },
  });
  if (set.status >= 300) {
    throw new Error(`Delegation to ${person.username}: ${set.status}`);
  }
  return colleague;
}

/** Waits for the sync to share the colleague's folders: their mailbox shows in the sidebar, after a reload. */
export async function waitForDelegated(mailbox: Mailbox, colleague: Person) {
  await expect
    .poll(
      async () => {
        await mailbox.page.reload();
        await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
        // On small screens, in the menu: opened to look.
        const button = await mailbox.sidebarButton(new RegExp(colleague.username));
        return button.count();
      },
      { timeout: 30_000 },
    )
    .toBe(1);
}

/** An event of an hour in the person's first calendar, made as another client would; one of that title only. */
export async function makeEvent(person: Person, title: string, start: Date) {
  const { authorization } = await asUser(person.username);
  const session = await (await fetch(`${JMAP_URL}/session`, { headers: { authorization } })).json();
  const accountId: string = session.primaryAccounts['urn:ietf:params:jmap:calendars'];
  const call = async (methodCalls: unknown[]) => {
    const response = await fetch(`${JMAP_URL}/`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars'], methodCalls }),
    });
    return (await response.json()).methodResponses;
  };
  const [[, calendars], [, events]] = await call([
    ['Calendar/get', { accountId, properties: ['id'] }, 'c'],
    ['CalendarEvent/get', { accountId, properties: ['title'] }, 'e'],
  ]);
  const same = (events.list as { id: string; title?: string }[]).filter((e) => e.title === title).map((e) => e.id);
  const pad = (n: number) => String(n).padStart(2, '0');
  const local = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}T${pad(start.getHours())}:00:00`;
  const [[, made]] = await call([
    [
      'CalendarEvent/set',
      {
        accountId,
        destroy: same,
        create: {
          e: {
            calendarIds: { [calendars.list[0].id]: true },
            title,
            start: local,
            timeZone: 'Europe/Paris',
            duration: 'PT1H',
          },
        },
        sendSchedulingMessages: false,
      },
      's',
    ],
  ]);
  if (!made.created?.e) {
    throw new Error(`Event ${title}: ${JSON.stringify(made.notCreated)}`);
  }
}
