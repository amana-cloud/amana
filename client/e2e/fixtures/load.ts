import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asUser, JMAP_URL, mailAccounts, PROVIDER_URL, providerAdmin, token } from '../stack/stack';

/**
 * The fixtures: real mail (.eml) and what the mailbox holds, loaded into a real account of the
 * stack through JMAP, as another mail client would leave it. Each test account starts from them.
 *
 * In the files, {{me}} is the account's own address, {{day+N}} the date (YYYYMMDD) of Monday of
 * the current week plus N days, and {{zone}} the browser's time zone.
 */

const HERE = import.meta.dirname;
const MAIL = join(HERE, 'mail');
const PASSWORD = 'amana-dev';
const ZONE = 'Europe/Paris';

export interface Person {
  username: string;
  email: string;
  name: string;
  /** The worker whose test the account is for: its helper accounts, reset by their fixtures, are its. */
  worker?: string;
}

interface Index {
  labels: { id: string; name: string }[];
  messages: {
    file: string;
    mailbox: 'inbox' | 'archive' | 'sent' | 'drafts' | 'spam' | 'trash';
    minutesAgo: number;
    keywords?: string[];
    labels?: string[];
  }[];
}

const ROLES = { inbox: 'inbox', archive: 'archive', sent: 'sent', drafts: 'drafts', spam: 'junk', trash: 'trash' };

/**
 * A test account of its own, made once and kept: in the identity provider with a password that
 * needs no change, then its mailbox, made by the sync service, and the sync service's directory,
 * which its colleagues, the administration and the chat read.
 */
export async function ensurePerson(username: string, name = 'Moi'): Promise<Person> {
  const person = { username, email: `${username}@amana.test`, name };
  if ((await mailAccounts()).some((a) => a.name === username)) {
    return inDirectory(person);
  }
  const headers = { ...(await providerAdmin()), 'content-type': 'application/json' };
  const response = await fetch(`${PROVIDER_URL}/admin/realms/amana/users`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      username,
      email: person.email,
      emailVerified: true,
      firstName: name,
      enabled: true,
      credentials: [{ type: 'password', value: PASSWORD, temporary: false }],
    }),
  });
  if (!response.ok && response.status !== 409) {
    throw new Error(`Test account ${username}: ${response.status}`);
  }
  for (let tries = 0; tries < 120; tries++) {
    if ((await mailAccounts()).some((a) => a.name === username)) {
      return inDirectory(person);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`No mailbox for ${username}: is the sync service running?`);
}

/**
 * The person, once the sync service's directory has them: it makes the mailbox before. Asked with
 * one token, once a second: the sync service answers its API one request at a time.
 */
async function inDirectory(person: Person): Promise<Person> {
  const authorization = `Bearer ${await token(person.username)}`;
  for (let tries = 0; tries < 60; tries++) {
    if ((await fetch('http://127.0.0.1:5317/api/me', { headers: { authorization } })).ok) {
      return person;
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(`${person.username} is not in the sync service's directory`);
}

/** The date of Monday of this week (or of the week of `at`) plus `n` days, in the zone, as YYYYMMDD. */
function dayOf(n: number, at = new Date()): string {
  const today = new Date(at.toLocaleString('en-US', { timeZone: ZONE }));
  const monday = new Date(today);
  monday.setDate(today.getDate() - ((today.getDay() + 6) % 7) + n);
  return `${monday.getFullYear()}${String(monday.getMonth() + 1).padStart(2, '0')}${String(monday.getDate()).padStart(2, '0')}`;
}

function fill(text: string, person: Person): string {
  return text
    .replaceAll('{{me}}', person.email)
    .replaceAll('{{zone}}', ZONE)
    .replaceAll(/\{\{day\+(\d+)\}\}/g, (_, n) => dayOf(Number(n)));
}

/**
 * A JMAP session as the account, kept for a few minutes: the mail server limits how often a
 * session is asked for, and every test resets and fills its mailbox.
 */
const sessions = new Map<string, { until: number; user: ReturnType<typeof asUser> }>();
function session(person: Person): ReturnType<typeof asUser> {
  const kept = sessions.get(person.username);
  if (kept && kept.until > Date.now()) {
    return kept.user;
  }
  const user = asUser(person.username);
  sessions.set(person.username, { until: Date.now() + 4 * 60_000, user });
  user.catch(() => sessions.delete(person.username));
  return user;
}

/**
 * The fixture files already sent to an account, by file. The mail server takes 1,000 uploads an
 * hour from one, and lets a blob go once no message holds it: `refillMail` imports the fixtures
 * again from the blobs of the messages still there before removing those, so an account sends
 * each file once in its life, or once a week for those dated from the week ({{day+N}}): sent a
 * week before, they would name days the calendar fixtures, made anew for each test, no longer have.
 */
const blobs = new Map<string, string>();

/** The Message-ID of a fixture file, as written in it. */
function messageIdIn(file: string): string | undefined {
  return /^Message-ID: <([^>]+)>/m.exec(readFileSync(join(MAIL, file), 'utf8'))?.[1];
}

/** The ids of every message of the account, and the blobs of the fixtures among them, now known. */
async function current(person: Person): Promise<string[]> {
  const { accountId, jmap } = await session(person);
  const index = JSON.parse(readFileSync(join(MAIL, 'index.json'), 'utf8')) as Index;
  const files = new Map(index.messages.map((m) => [messageIdIn(m.file), m.file]));
  const dated = new Set(
    index.messages.map((m) => m.file).filter((f) => readFileSync(join(MAIL, f), 'utf8').includes('{{day+')),
  );
  const ids: string[] = [];
  for (let position = 0; ; position += 500) {
    const [[, query], [, got]] = await jmap([
      ['Email/query', { accountId, position, limit: 500 }, 'q'],
      [
        'Email/get',
        {
          accountId,
          '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
          properties: ['blobId', 'messageId', 'sentAt'],
        },
        'g',
      ],
    ]);
    for (const e of got.list as { id: string; blobId: string; messageId: string[] | null; sentAt: string | null }[]) {
      ids.push(e.id);
      const file = files.get(e.messageId?.[0]);
      const stale = file && dated.has(file) && (!e.sentAt || dayOf(0, new Date(e.sentAt)) !== dayOf(0));
      if (file && !stale) {
        blobs.set(`${person.username}\0${file}`, e.blobId);
      }
    }
    if (query.ids.length < 500) {
      return ids;
    }
  }
}

/**
 * The mailbox as the fixtures have it, whatever a test did to it: the fixture mail imported anew,
 * then every message that was there removed, and the labels tests added.
 */
export async function refillMail(person: Person) {
  const before = await current(person);
  await loadMail(person);
  const { accountId, jmap } = await session(person);
  for (let i = 0; i < before.length; i += 500) {
    await jmap([['Email/set', { accountId, destroy: before.slice(i, i + 500) }, 'd']]);
  }
  const index = JSON.parse(readFileSync(join(MAIL, 'index.json'), 'utf8')) as Index;
  const [[, boxes]] = await jmap([['Mailbox/get', { accountId, properties: ['name', 'role'] }, 'm']]);
  const list = boxes.list as { id: string; name: string; role: string | null }[];
  const added = list
    .filter((m) => !m.role && m.name !== 'Personnel' && !index.labels.some((l) => l.name === m.name))
    .map((m) => m.id);
  if (added.length) {
    await jmap([['Mailbox/set', { accountId, destroy: added, onDestroyRemoveEmails: true }, 's']]);
  }
}

/**
 * The mailbox emptied: no message, no label; the folders the app expects there. The fixtures'
 * blobs go with the messages: prefer `refillMail` before each test.
 */
export async function resetMail(person: Person) {
  const { accountId, jmap } = await session(person);
  for (;;) {
    const [[, query]] = await jmap([['Email/query', { accountId, limit: 500 }, 'q']]);
    if (!query.ids.length) {
      break;
    }
    await jmap([['Email/set', { accountId, destroy: query.ids }, 'd']]);
  }
  const [[, boxes]] = await jmap([['Mailbox/get', { accountId, properties: ['name', 'role'] }, 'm']]);
  const list = boxes.list as { id: string; name: string; role: string | null }[];
  const labels = list.filter((m) => !m.role && m.name !== 'Personnel').map((m) => m.id);
  const create = list.some((m) => m.role === 'archive') ? {} : { archive: { name: 'Archive', role: 'archive' } };
  await jmap([['Mailbox/set', { accountId, destroy: labels, create, onDestroyRemoveEmails: true }, 's']]);
}

/** The fixture mail, every message or those files, put in the mailbox as the index says. */
async function loadMail(person: Person, only?: string[]) {
  const index = JSON.parse(readFileSync(join(MAIL, 'index.json'), 'utf8')) as Index;
  const { accountId, authorization, jmap } = await session(person);
  const [[, boxes]] = await jmap([['Mailbox/get', { accountId, properties: ['name', 'role'] }, 'm']]);
  const mailboxes = boxes.list as { id: string; name: string; role: string | null }[];
  const labelIds: Record<string, string> = {};
  const missing = index.labels.filter((l) => !mailboxes.some((m) => m.name === l.name));
  // Stalwart makes no archive for a new account; the app would, on its first opening.
  const archive = mailboxes.some((m) => m.role === 'archive') ? {} : { archive: { name: 'Archive', role: 'archive' } };
  if (missing.length || Object.keys(archive).length) {
    const create = { ...Object.fromEntries(missing.map((l) => [l.id, { name: l.name }])), ...archive };
    const [[, made]] = await jmap([['Mailbox/set', { accountId, create }, 'l']]);
    for (const [id, created] of Object.entries(made.created as Record<string, { id: string }>)) {
      if (id === 'archive') {
        mailboxes.push({ id: created.id, name: 'Archive', role: 'archive' });
      } else {
        labelIds[id] = created.id;
      }
    }
  }
  for (const l of index.labels) {
    labelIds[l.id] ??= mailboxes.find((m) => m.name === l.name)?.id ?? '';
  }
  const roleId = (role: string) => mailboxes.find((m) => m.role === role)?.id;
  const messages = index.messages.filter((m) => !only || only.includes(m.file));
  const key = (m: Index['messages'][number]) => `${person.username}\0${m.file}`;

  /** Sends the files not sent yet: four at a time, as the mail server takes them (maxConcurrentUpload). */
  async function uploadMissing() {
    const pending = messages.filter((m) => !blobs.has(key(m)));
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let m = pending.shift(); m; m = pending.shift()) {
          const raw = `Date: ${new Date().toUTCString().replace('GMT', '+0000')}\r\n${fill(readFileSync(join(MAIL, m.file), 'utf8'), person)}`;
          const sent = await fetch(`${JMAP_URL}/upload/${accountId}/`, {
            method: 'POST',
            headers: { authorization, 'content-type': 'message/rfc822' },
            body: raw,
          });
          if (!sent.ok) {
            throw new Error(`Upload of ${m.file}: ${sent.status} ${await sent.text()}`);
          }
          blobs.set(key(m), ((await sent.json()) as { blobId: string }).blobId);
        }
      }),
    );
  }

  async function importAll(which: number[]) {
    const emails = Object.fromEntries(
      which.map((i) => {
        const m = messages[i];
        const folder = roleId(ROLES[m.mailbox]);
        if (!folder) {
          throw new Error(`No ${m.mailbox} folder for ${person.username}`);
        }
        const ids = [folder, ...(m.labels ?? []).map((l) => labelIds[l])];
        return [
          `e${i}`,
          {
            blobId: blobs.get(key(m)),
            mailboxIds: Object.fromEntries(ids.map((id) => [id, true])),
            keywords: Object.fromEntries((m.keywords ?? []).map((k) => [k, true])),
            receivedAt: new Date(Date.now() - m.minutesAgo * 60_000).toISOString().replace(/\.\d+Z$/, 'Z'),
          },
        ];
      }),
    );
    const [[, imported]] = await jmap([['Email/import', { accountId, emails }, 'i']]);
    return (imported.notCreated ?? {}) as Record<string, { type: string }>;
  }

  await uploadMissing();
  let refused = await importAll(messages.map((_, i) => i));
  // A blob the server let go of since (its uploads expire): sent again, once.
  const gone = Object.entries(refused).filter(([, e]) => e.type === 'blobNotFound');
  if (gone.length) {
    for (const [id] of gone) {
      blobs.delete(key(messages[Number(id.slice(1))]));
    }
    await uploadMissing();
    refused = await importAll(gone.map(([id]) => Number(id.slice(1))));
  }
  if (Object.keys(refused).length) {
    throw new Error(`Fixtures refused: ${JSON.stringify(refused)}`);
  }
}
