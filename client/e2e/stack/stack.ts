import { connect } from 'node:net';
import { type Browser, expect, type Page, test } from '@playwright/test';

/**
 * The real stack (root compose.yaml): accounts from config/issuerd/provision.yaml,
 * mail seeded by script/seed-mail.ts. Every password is "amana-dev".
 * The identity provider listens on ISSUERD_PORT, as in the compose file; on KEYCLOAK_PORT
 * when the stack runs on Keycloak (docker-compose.keycloak.yml, config/keycloak/amana-realm.json).
 */
export const PROVIDER_URL = `http://127.0.0.1:${process.env.KEYCLOAK_PORT ?? process.env.ISSUERD_PORT ?? 8592}`;
const TOKEN_URL = `${PROVIDER_URL}/realms/amana/protocol/openid-connect/token`;
/** As the web app asks for them (src/mail/oauth.ts): the mail server refuses a token without its own scopes. */
const SCOPE = [
  'openid profile email',
  'urn:ietf:params:oauth:scope:mail',
  'urn:ietf:params:oauth:scope:calendars',
  'urn:ietf:params:oauth:scope:contacts',
].join(' ');
export const JMAP_URL = 'http://127.0.0.1:8580/jmap';
const PASSWORD = 'amana-dev';
const MAIL = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'];

/** Mail server administrator from the root compose.yaml (STALWART_RECOVERY_ADMIN). */
const ADMIN = `Basic ${btoa('admin:amana-dev')}`;

/**
 * Sets a user's storage limit on the mail server, through its management API
 * (JMAP, urn:stalwart:jmap); null removes it.
 */
export async function setStorageLimit(username: string, bytes: number | null) {
  const account = (await mailAccounts()).find((a) => a.name === username);
  if (!account) {
    throw new Error(`No mail account named ${username}`);
  }
  const quotas = bytes === null ? {} : { maxDiskQuota: bytes };
  const [[, args]] = await stalwartAdmin([['x:Account/set', { update: { [account.id]: { quotas } } }, 's']]);
  if (args.notUpdated) {
    throw new Error(`Storage limit for ${username}: ${JSON.stringify(args.notUpdated)}`);
  }
}

/** The mail server's management API (JMAP, urn:stalwart:jmap), as its administrator. */
async function stalwartAdmin(calls: [string, Record<string, unknown>, string][]) {
  const using = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'];
  const session = await (await fetch(`${JMAP_URL}/session`, { headers: { authorization: ADMIN } })).json();
  const accountId = session.primaryAccounts['urn:stalwart:jmap'];
  const response = await fetch(`${JMAP_URL}/`, {
    method: 'POST',
    headers: { authorization: ADMIN, 'content-type': 'application/json' },
    body: JSON.stringify({ using, methodCalls: calls.map(([name, args, id]) => [name, { accountId, ...args }, id]) }),
  });
  return (await response.json()).methodResponses;
}

/** Every account of the mail server: users and groups. */
export async function mailAccounts(): Promise<{ id: string; name: string }[]> {
  const [[, result]] = await stalwartAdmin([['x:Account/get', { ids: null, properties: ['name'] }, 'g']]);
  return result.list;
}

/**
 * Removes a person a test added: from the identity provider, then their mailbox (the sync keeps
 * a mailbox whose person is gone). Nothing happens for one that is not there.
 */
export async function removeUser(username: string) {
  await removeFromProvider('users', `username=${encodeURIComponent(username)}&exact=true`);
  await removeMailAccount(username);
}

/**
 * Removes the test accounts whose names start with `start` and that `kept` does not cover: users a
 * run left behind, and mailboxes the sync service made again for users removed during one of its
 * rounds (it keeps a mailbox whose person is gone).
 */
export async function removeLeftovers(start: string, kept: (name: string) => boolean) {
  const left = (name?: string) => Boolean(name?.startsWith(start)) && !kept(name ?? '');
  await removeFromProvider('users', `search=${encodeURIComponent(start)}&max=1000`, (u) => left(u.username));
  for (const account of (await mailAccounts()).filter((a) => left(a.name))) {
    await stalwartAdmin([['x:Account/set', { destroy: [account.id] }, 'd']]);
  }
}

/**
 * Removes a test's account and those the test made after it, named `<username>-…` (a colleague, a
 * team), from the identity provider, then their mailboxes.
 */
export async function removeUserAndTheirs(username: string) {
  const theirs = (name?: string) => name === username || Boolean(name?.startsWith(`${username}-`));
  await removeFromProvider('users', `search=${encodeURIComponent(username)}&max=1000`, (u) => theirs(u.username));
  for (const account of (await mailAccounts()).filter((a) => theirs(a.name))) {
    await stalwartAdmin([['x:Account/set', { destroy: [account.id] }, 'd']]);
  }
}

/** Removes a group a test added, and the mailbox the mail server keeps after it. */
export async function removeGroup(name: string) {
  await removeFromProvider('groups', `search=${encodeURIComponent(name)}`, (g) => g.name === name);
  await removeMailAccount(name);
}

/** Sets a user attribute in the identity provider, as its administrator: for what the API refuses. */
export async function setAttribute(username: string, name: string, values: string[]) {
  const headers = { ...(await providerAdmin()), 'content-type': 'application/json' };
  const users = `${PROVIDER_URL}/admin/realms/amana/users`;
  const [found] = (await (
    await fetch(`${users}?username=${encodeURIComponent(username)}&exact=true`, { headers })
  ).json()) as {
    id: string;
  }[];
  if (!found) {
    throw new Error(`No user ${username}`);
  }
  const user = await (await fetch(`${users}/${found.id}`, { headers })).json();
  user.attributes = { ...(user.attributes ?? {}), [name]: values };
  const response = await fetch(`${users}/${found.id}`, { method: 'PUT', headers, body: JSON.stringify(user) });
  if (!response.ok) {
    throw new Error(`Attribute ${name} of ${username}: ${response.status}`);
  }
}

export async function providerAdmin(): Promise<Record<string, string>> {
  const login = await fetch(`${PROVIDER_URL}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: 'admin',
      password: PASSWORD,
    }),
  });
  return { authorization: `Bearer ${((await login.json()) as { access_token: string }).access_token}` };
}

/** The automatic reply of a mailbox, as the mail server holds it. */
export async function autoReply(username: string): Promise<{ isEnabled: boolean; textBody: string | null } | null> {
  const account = (await mailAccounts()).find((a) => a.name === username);
  if (!account) {
    return null;
  }
  const response = await fetch(`${JMAP_URL}/`, {
    method: 'POST',
    headers: { authorization: ADMIN, 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:vacationresponse'],
      methodCalls: [['VacationResponse/get', { accountId: account.id }, 'v']],
    }),
  });
  return (await response.json()).methodResponses[0][1].list[0];
}

async function removeFromProvider(
  collection: 'users' | 'groups',
  query: string,
  wanted: (item: { name?: string; username?: string }) => boolean = () => true,
) {
  const headers = await providerAdmin();
  const url = `${PROVIDER_URL}/admin/realms/amana/${collection}`;
  const found = (await (await fetch(`${url}?${query}`, { headers })).json()) as {
    id: string;
    name?: string;
    username?: string;
  }[];
  for (const { id } of found.filter(wanted)) {
    await fetch(`${url}/${id}`, { method: 'DELETE', headers });
  }
}

async function removeMailAccount(name: string) {
  const account = (await mailAccounts()).find((a) => a.name === name);
  if (account) {
    await stalwartAdmin([['x:Account/set', { destroy: [account.id] }, 'd']]);
  }
}

/**
 * Whether the mail server takes mail for an address, asked over SMTP (RCPT TO) without sending
 * anything.
 */
export function acceptsMail(address: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = connect(2525, '127.0.0.1');
    const steps = ['EHLO e2e.example.org', 'MAIL FROM:<e2e@example.org>', `RCPT TO:<${address}>`];
    let buffer = '';
    socket.setTimeout(10_000, () => socket.destroy(new Error('SMTP timed out')));
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      // A reply ends with a line whose code is followed by a space.
      const lines = buffer.split('\r\n');
      const last = lines.findLast((line) => /^\d{3} /.test(line));
      if (!last) {
        return;
      }
      buffer = '';
      if (steps.length === 0) {
        socket.end('QUIT\r\n');
        resolve(last.startsWith('250'));
      } else if (last.startsWith('2')) {
        socket.write(`${steps.shift()}\r\n`);
      } else {
        socket.end('QUIT\r\n');
        reject(new Error(`SMTP refused before RCPT: ${last}`));
      }
    });
  });
}

/**
 * Sends a message to an address over SMTP, as another server would: it goes through what the mail
 * server does on arrival (the person's Sieve script included), unlike `deliver`.
 */
export function sendBySmtp(to: string, raw: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(2525, '127.0.0.1');
    const body = `${raw.replaceAll(/\r?\n/g, '\r\n').replaceAll(/^\./gm, '..')}\r\n.`;
    const steps = ['EHLO e2e.example.org', 'MAIL FROM:<e2e@example.org>', `RCPT TO:<${to}>`, 'DATA', body, 'QUIT'];
    let buffer = '';
    socket.setTimeout(20_000, () => socket.destroy(new Error('SMTP timed out')));
    socket.on('error', reject);
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      const last = buffer.split('\r\n').findLast((line) => /^\d{3} /.test(line));
      if (!last) {
        return;
      }
      buffer = '';
      if (!/^[23]/.test(last)) {
        socket.end('QUIT\r\n');
        return reject(new Error(`SMTP refused: ${last}`));
      }
      const step = steps.shift();
      if (step === undefined) {
        return;
      }
      socket.write(`${step}\r\n`);
      if (step === 'QUIT') {
        resolve();
      }
    });
  });
}

/** The message of a user's own mailbox with this subject, once it arrived: its id. */
export async function arrived(username: string, subject: string): Promise<string> {
  const { accountId, jmap } = await asUser(username);
  for (let tries = 0; tries < 40; tries++) {
    const [[, query]] = await jmap([['Email/query', { accountId, filter: { subject } }, 'q']]);
    if (query.ids.length > 0) {
      return query.ids[0];
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`No message "${subject}" for ${username}`);
}

/** Puts a Sieve script on a user's account and makes it the one that runs, as the mail server's administrator. */
export async function runScript(username: string, name: string, text: string) {
  const account = (await mailAccounts()).find((a) => a.name === username);
  if (!account) {
    throw new Error(`No mail account named ${username}`);
  }
  const response = await fetch(`${JMAP_URL}/`, {
    method: 'POST',
    headers: { authorization: ADMIN, 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:sieve', 'urn:ietf:params:jmap:blob'],
      methodCalls: [
        [
          'Blob/upload',
          { accountId: account.id, create: { b: { data: [{ 'data:asText': text }], type: 'application/sieve' } } },
          'u',
        ],
        [
          'SieveScript/set',
          { accountId: account.id, create: { s: { name, blobId: '#b' } }, onSuccessActivateScript: '#s' },
          's',
        ],
      ],
    }),
  });
  const [, [, result]] = (await response.json()).methodResponses;
  if (!result.created?.s) {
    throw new Error(`Sieve script for ${username}: ${JSON.stringify(result)}`);
  }
}

/** The Sieve script that runs for a user, as the mail server's administrator reads it; null for none. */
export async function activeScript(username: string): Promise<{ name: string; text: string } | null> {
  const account = (await mailAccounts()).find((a) => a.name === username);
  if (!account) {
    throw new Error(`No mail account named ${username}`);
  }
  const call = async (calls: unknown[]) =>
    (
      await (
        await fetch(`${JMAP_URL}/`, {
          method: 'POST',
          headers: { authorization: ADMIN, 'content-type': 'application/json' },
          body: JSON.stringify({
            using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:sieve'],
            methodCalls: calls,
          }),
        })
      ).json()
    ).methodResponses;
  const [[, result]] = await call([['SieveScript/get', { accountId: account.id }, 'g']]);
  const active = (result.list as { name: string; blobId: string; isActive: boolean }[]).find((s) => s.isActive);
  if (!active) {
    return null;
  }
  const text = await (
    await fetch(`${JMAP_URL}/download/${account.id}/${active.blobId}/script?accept=text/plain`, {
      headers: { authorization: ADMIN },
    })
  ).text();
  return { name: active.name, text };
}

/** The mail server's answer to a token: 200 while its account may sign in. */
export async function mailStatus(accessToken: string): Promise<number> {
  return (await fetch(`${JMAP_URL}/session`, { headers: { authorization: `Bearer ${accessToken}` } })).status;
}

/** Subjects of the messages tests send start with this: cleaned up after each run. */
export const PREFIX = '[e2e]';

/** Signs in through the identity provider's page, back to the inbox. */
export async function signIn(page: Page, username: string) {
  // Messages leave at once, without the few seconds "Undo" waits for: the tests follow them across accounts.
  await page.addInitScript(() => {
    const settings = JSON.parse(localStorage.getItem('amana-settings') ?? '{}');
    if (!('undoSend' in settings)) {
      localStorage.setItem('amana-settings', JSON.stringify({ ...settings, undoSend: 0 }));
    }
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Se connecter' }).click();
  // The provider's page, in the app's language.
  await page.getByRole('textbox', { name: /Nom d.utilisateur/ }).fill(username);
  // Submitted as a person would, whatever the provider names its button.
  await page.getByRole('textbox', { name: 'Mot de passe' }).fill(PASSWORD);
  await page.getByRole('textbox', { name: 'Mot de passe' }).press('Enter');
  await expect(page.getByRole('heading', { level: 2, name: 'Boîte de réception' })).toBeVisible();
}

/** A page signed in as `username`, in its own browser context (cookies, storage). */
export async function signedIn(browser: Browser, username: string): Promise<Page> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await signIn(page, username);
  return page;
}

/** An access token for a user, as the web app gets one. */
export async function token(username: string): Promise<string> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'amana-web',
      username,
      password: PASSWORD,
      scope: SCOPE,
    }),
  }).catch(() => {
    throw new Error('Identity provider unreachable: start the stack (docker compose up -d in the repository root)');
  });
  if (!response.ok) {
    throw new Error(`Token for ${username}: ${response.status}`);
  }
  return ((await response.json()) as { access_token: string }).access_token;
}

/** A call to Amana's backend API as a user, through the web app's server (as the app makes it). */
export async function api(
  username: string | null,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = username ? { authorization: `Bearer ${await token(username)}` } : {};
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(`http://127.0.0.1:5317${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** JMAP calls as a user, on their mail account. */
export async function asUser(username: string) {
  const authorization = `Bearer ${await token(username)}`;
  const session = await (await fetch(`${JMAP_URL}/session`, { headers: { authorization } })).json();
  const accountId: string = session.primaryAccounts['urn:ietf:params:jmap:mail'];
  /** Every mail account the user can open: their own, and their groups' shared mailboxes. */
  const accountIds = Object.keys(session.accounts as Record<string, unknown>);
  const jmap = async (methodCalls: unknown[]) => {
    const response = await fetch(`${JMAP_URL}/`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ using: MAIL, methodCalls }),
    });
    if (!response.ok) {
      throw new Error(`JMAP for ${username}: ${response.status} ${await response.text()}`);
    }
    return (await response.json()).methodResponses;
  };
  return { authorization, accountId, accountIds, jmap };
}

/**
 * Puts a raw message (RFC 5322) straight into a user's inbox, as if it had
 * been received: uploaded, then imported with JMAP (Email/import). Returns its id.
 */
export async function deliver(username: string, raw: string | Uint8Array): Promise<string> {
  const [id] = await deliverAll(username, [raw]);
  return id;
}

/**
 * Several messages, received a minute apart up to now: the last one is the
 * newest. (Delivered at once, they would share their second of reception.)
 */
export async function deliverAll(username: string, raws: (string | Uint8Array)[]): Promise<string[]> {
  const user = await asUser(username);
  const ids: string[] = [];
  for (const [i, raw] of raws.entries()) {
    const receivedAt = new Date(Date.now() - (raws.length - 1 - i) * 60_000);
    ids.push(await importOne(user, raw, receivedAt));
  }
  return ids;
}

async function importOne(
  { authorization, accountId, jmap }: Awaited<ReturnType<typeof asUser>>,
  raw: string | Uint8Array,
  receivedAt: Date,
) {
  const upload = await fetch(`${JMAP_URL}/upload/${accountId}/`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'message/rfc822' },
    // Mail lines end with CRLF. Bytes go as they are: a message in another charset than UTF-8.
    body: typeof raw === 'string' ? raw.replaceAll(/\r?\n/g, '\r\n') : new Blob([raw as Uint8Array<ArrayBuffer>]),
  });
  if (!upload.ok) {
    throw new Error(`Upload for ${accountId}: ${upload.status}`);
  }
  const { blobId } = await upload.json();

  const [[, inbox]] = await jmap([['Mailbox/query', { accountId, filter: { role: 'inbox' } }, 'q']]);
  const [[, result]] = await jmap([
    [
      'Email/import',
      {
        accountId,
        emails: {
          m: {
            blobId,
            mailboxIds: { [inbox.ids[0]]: true },
            receivedAt: receivedAt.toISOString().replace(/\.\d+Z$/, 'Z'),
          },
        },
      },
      'i',
    ],
  ]);
  if (!result.created?.m) {
    throw new Error(`Import for ${accountId}: ${JSON.stringify(result.notCreated)}`);
  }
  return result.created.m.id as string;
}

/** Removes only the message imported for this test. */
export async function removeMessage(username: string, id: string) {
  const { accountId, jmap } = await asUser(username);
  const [[, result]] = await jmap([['Email/set', { accountId, destroy: [id] }, 'd']]);
  if (!result.destroyed?.includes(id)) {
    throw new Error('Test message could not be removed');
  }
}

/** Keywords of a message on the server. */
export async function keywordsOf(username: string, id: string): Promise<Record<string, boolean>> {
  const { accountId, jmap } = await asUser(username);
  const [[, result]] = await jmap([['Email/get', { accountId, ids: [id], properties: ['keywords'] }, 'g']]);
  return result.list[0]?.keywords ?? {};
}

/** The roles of the mailboxes a message is in, on the server. */
export async function rolesOf(username: string, id: string): Promise<string[]> {
  const { accountId, jmap } = await asUser(username);
  const [[, email], [, mailboxes]] = await jmap([
    ['Email/get', { accountId, ids: [id], properties: ['mailboxIds'] }, 'e'],
    ['Mailbox/get', { accountId, properties: ['role'] }, 'm'],
  ]);
  const roles = new Map<string, string>(mailboxes.list.map((m: { id: string; role: string }) => [m.id, m.role]));
  return Object.keys(email.list[0]?.mailboxIds ?? {})
    .map((mailbox) => roles.get(mailbox) ?? '')
    .sort();
}

/** Files a message in one more mailbox, by its role, as a mail client may (IMAP COPY). */
export async function fileAlsoIn(username: string, id: string, role: string) {
  const { accountId, jmap } = await asUser(username);
  const [[, query]] = await jmap([['Mailbox/query', { accountId, filter: { role } }, 'q']]);
  await jmap([['Email/set', { accountId, update: { [id]: { [`mailboxIds/${query.ids[0]}`]: true } } }, 's']]);
}

/** Moves a message to the mailbox with this role, out of all others, as another mail client may. */
export async function moveTo(username: string, id: string, role: string) {
  const { accountId, jmap } = await asUser(username);
  const [[, query]] = await jmap([['Mailbox/query', { accountId, filter: { role } }, 'q']]);
  await jmap([['Email/set', { accountId, update: { [id]: { mailboxIds: { [query.ids[0]]: true } } } }, 's']]);
}

/** The UID of a user's event with this title, as the mail server keeps it. */
export async function eventUid(username: string, title: string): Promise<string> {
  const { authorization } = await asUser(username);
  const session = await (await fetch(`${JMAP_URL}/session`, { headers: { authorization } })).json();
  const accountId: string = session.primaryAccounts['urn:ietf:params:jmap:calendars'];
  for (let tries = 0; tries < 20; tries++) {
    const response = await fetch(`${JMAP_URL}/`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars'],
        methodCalls: [
          ['CalendarEvent/query', { accountId, filter: { text: title } }, 'q'],
          [
            'CalendarEvent/get',
            {
              accountId,
              '#ids': { resultOf: 'q', name: 'CalendarEvent/query', path: '/ids' },
              properties: ['uid', 'title'],
            },
            'g',
          ],
        ],
      }),
    });
    const [, [, got]] = (await response.json()).methodResponses;
    const found = (got.list as { uid: string; title: string }[]).find((e) => e.title === title);
    if (found) {
      return found.uid;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`No event "${title}" for ${username}`);
}

/** The text of a message's calendar part (text/calendar), as received. */
export async function calendarPartOf(username: string, id: string): Promise<string> {
  const { authorization, accountId, jmap } = await asUser(username);
  const [[, got]] = await jmap([['Email/get', { accountId, ids: [id], properties: ['attachments'] }, 'g']]);
  const part = (got.list[0]?.attachments ?? []).find((a: { type: string }) => a.type === 'text/calendar');
  if (!part) {
    throw new Error(`No calendar part in ${id}`);
  }
  const response = await fetch(`${JMAP_URL}/download/${accountId}/${part.blobId}/invite.ics?accept=text/calendar`, {
    headers: { authorization },
  });
  return response.text();
}

/** A header of a message as received, its addresses (null when the message has none). */
export async function addressesIn(username: string, id: string, header: string): Promise<string[] | null> {
  const { accountId, jmap } = await asUser(username);
  const property = `header:${header}:asAddresses`;
  const [[, got]] = await jmap([['Email/get', { accountId, ids: [id], properties: [property] }, 'g']]);
  const found = got.list[0]?.[property] as { email: string }[] | null | undefined;
  return found ? found.map((a) => a.email) : null;
}

/** The sendings of a user the mail server still holds back (FUTURERELEASE), with when they go. */
export async function heldSubmissions(username: string): Promise<{ emailId: string; sendAt: string }[]> {
  const { authorization, accountId } = await asUser(username);
  const response = await fetch(`${JMAP_URL}/`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({
      using: [...MAIL, 'urn:ietf:params:jmap:submission'],
      methodCalls: [
        ['EmailSubmission/query', { accountId, filter: { undoStatus: 'pending' } }, 'q'],
        [
          'EmailSubmission/get',
          {
            accountId,
            '#ids': { resultOf: 'q', name: 'EmailSubmission/query', path: '/ids' },
            properties: ['emailId', 'sendAt'],
          },
          'g',
        ],
      ],
    }),
  });
  const [, [, got]] = (await response.json()).methodResponses;
  return got.list;
}

/** Messages with this subject a user has, in any mailbox. */
export async function countOf(username: string, subject: string): Promise<number> {
  const { accountId, jmap } = await asUser(username);
  const [[, query]] = await jmap([['Email/query', { accountId, filter: { subject } }, 'q']]);
  return query.ids.length;
}

/** The unread messages and conversations of a user's inbox, as the mail server counts them. */
export async function inboxUnread(username: string): Promise<{ emails: number; threads: number }> {
  const { accountId, jmap } = await asUser(username);
  const [[, got]] = await jmap([
    ['Mailbox/get', { accountId, properties: ['role', 'unreadEmails', 'unreadThreads'] }, 'g'],
  ]);
  const inbox = got.list.find((m: { role: string }) => m.role === 'inbox');
  return { emails: inbox.unreadEmails, threads: inbox.unreadThreads };
}

/** Deletes the events tests made (titled with PREFIX) from the users' calendars, telling no one. */
export async function cleanUpEvents(usernames: string[]) {
  for (const username of usernames) {
    const { authorization } = await asUser(username);
    const session = await (await fetch(`${JMAP_URL}/session`, { headers: { authorization } })).json();
    const accountId: string = session.primaryAccounts['urn:ietf:params:jmap:calendars'];
    const call = async (methodCalls: unknown[]) =>
      (
        await (
          await fetch(`${JMAP_URL}/`, {
            method: 'POST',
            headers: { authorization, 'content-type': 'application/json' },
            body: JSON.stringify({
              using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars'],
              methodCalls,
            }),
          })
        ).json()
      ).methodResponses;
    const [[, got]] = await call([['CalendarEvent/get', { accountId, properties: ['title'] }, 'g']]);
    const ids = (got.list as { id: string; title?: string }[])
      .filter((e) => e.title?.startsWith(PREFIX))
      .map((e) => e.id);
    if (ids.length > 0) {
      await call([['CalendarEvent/set', { accountId, destroy: ids, sendSchedulingMessages: false }, 'd']]);
    }
  }
}

/** Deletes the contact cards tests made (named with PREFIX), groups included. */
export async function cleanUpCards(username: string) {
  const { authorization } = await asUser(username);
  const session = await (await fetch(`${JMAP_URL}/session`, { headers: { authorization } })).json();
  const accountId: string = session.primaryAccounts['urn:ietf:params:jmap:contacts'];
  const using = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:contacts'];
  const call = async (methodCalls: unknown[]) =>
    (
      await (
        await fetch(`${JMAP_URL}/`, {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/json' },
          body: JSON.stringify({ using, methodCalls }),
        })
      ).json()
    ).methodResponses;
  const [[, got]] = await call([['ContactCard/get', { accountId, properties: ['name'] }, 'g']]);
  const ids = (got.list as { id: string; name?: { full?: string; components?: { value: string }[] } }[])
    .filter((c) => JSON.stringify(c.name ?? {}).includes(PREFIX))
    .map((c) => c.id);
  if (ids.length > 0) {
    await call([['ContactCard/set', { accountId, destroy: ids }, 'd']]);
  }
}

/** Deletes the messages tests sent, from every listed user's mailboxes, shared ones included. */
export async function cleanUp(usernames: string[]) {
  for (const username of usernames) {
    const { accountIds, jmap } = await asUser(username);
    for (const accountId of accountIds) {
      const [[, query]] = await jmap([['Email/query', { accountId, filter: { subject: PREFIX } }, 'q']]);
      if (query.ids.length > 0) {
        await jmap([['Email/set', { accountId, destroy: query.ids }, 'd']]);
      }
    }
  }
}

test.beforeAll(async () => {
  // The tests ask far more than people do, all from this machine: the mail server's limits of 1,000
  // requests a minute per account, and of 100 a minute per address for requests it has not
  // authenticated yet (a bearer token included), would refuse them (429) part way through the run.
  // Raised on the development stack only, as its administrator, before anything else.
  const limits = { rateLimitAuthenticated: 100_000, rateLimitAnonymous: 100_000 };
  const http = await stalwartAdmin([
    ['x:Http/get', { ids: ['singleton'], properties: Object.keys(limits) }, 'g'],
  ]).catch(() => {
    throw new Error('Mail server unreachable: start the stack (docker compose up -d in the repository root)');
  });
  const current = http[0]?.[1]?.list?.[0] ?? {};
  if (Object.entries(limits).some(([key, count]) => current[key]?.count !== count)) {
    const update = Object.fromEntries(Object.entries(limits).map(([key, count]) => [key, { count, period: 60_000 }]));
    await stalwartAdmin([
      ['x:Http/set', { update: { singleton: update } }, 's'],
      ['x:Action/set', { create: { r: { '@type': 'ReloadSettings' } } }, 'r'],
    ]);
  }
  // Fails early, and clearly, when the stack is not running or not set up yet.
  const response = await fetch(`${JMAP_URL}/session`, {
    headers: { authorization: `Bearer ${await token('moi')}` },
  }).catch(() => null);
  if (response?.status !== 200) {
    throw new Error('Mail server not ready: start the stack and wait for the sync (docker compose logs sync)');
  }
});

export { expect, test };
