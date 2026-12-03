import { cardName, sortCards, withGroupNames } from '../addressbook/cards';
import { DOMAIN, USERNAME } from '../addresses';
import { addDays, isoDate, weekOf } from '../calendar/dates';
import { parseIcs, serializeIcs } from '../calendar/ics';
import {
  counterAccepted,
  invitationOf,
  isCalendarPart,
  type JsEvent,
  occurrenceAt,
  seriesOf,
} from '../calendar/jscalendar';
import {
  alertsFor,
  alertsOf,
  answered,
  type EventSeries,
  locationsOf,
  occurrenceChanged,
  occurrencesOfAll,
  overridesAfter,
  participantsFor,
  rescheduled,
  rulesFor,
  rulesOf,
  timingOf,
} from '../calendar/recurrence';
import { deviceZone } from '../calendar/zone';
import { categoryOf, sortOnArrival } from '../categories';
import {
  absent,
  absentEmails,
  demoHtml,
  demoUnsubscribe,
  demoUnverified,
  identities,
  initialEmails,
  labels,
  me,
  team,
  teamEmails,
} from '../data';
import { previewOf, stripAccents } from '../format';
import { normalize, parseSearch } from '../search';
import { countUnread, groupThreads, inView, rowOf, threadOf } from '../threads';
import { createDemoChat } from '../timu/demo';
import type {
  AdminDirectory,
  AdminDnsCheck,
  AdminDomain,
  Calendar,
  CalendarEvent,
  Contact,
  ContactCard,
  Delegate,
  DemoEmail,
  Email,
  FilterRule,
  Label,
  MailAccount,
  NewCalendarEvent,
  NewContactCard,
  OrganizationDirectory,
  ParticipationStatus,
  StorageFolder,
  Vacation,
} from '../types';
import { applyPatch, type EmailPatch, patchOf } from './diff';
import { toMbox } from './mbox';
import {
  type AdminApi,
  AdminError,
  type CalendarApi,
  type ContactsApi,
  type FiltersApi,
  type ListQuery,
  type MailSource,
  PartlyRefusedError,
  type PersonalApi,
  UnavailableError,
  type VacationApi,
} from './source';

const utf8 = new TextEncoder();
const withPreview = (email: Omit<Email, 'preview'> & { body: string }): Email => ({
  ...email,
  size:
    email.size ??
    utf8.encode(email.subject + email.body).byteLength + (email.attachments ?? []).reduce((n, a) => n + a.size, 0),
  preview: previewOf(email.body),
});

/** URL-safe id from a label name ("Mes projets" → "mes-projets"), usable in `label:` searches. */
function labelId(name: string, taken: Label[]): string {
  const base =
    stripAccents(name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'label';
  let id = base;
  for (let n = 2; taken.some((l) => l.id === id); n++) id = `${base}-${n}`;
  return id;
}

/** A message as the client gets it: without its text, read on demand. */
const listed = ({ body, ...email }: Email): Email => email;

/** Whether a message matches the list query, like a server filter (one message at a time). */
function matcher(query: ListQuery, labels: Label[]): (email: Email) => boolean {
  const search = parseSearch(query.search, { ...query, labels });
  const { category } = query;
  return (email) =>
    inView(email, query.scope) &&
    (!search || search(email)) &&
    (!category || categoryOf(email, category.rules) === category.id);
}

/** The demo person's mailboxes: their own, their team's shared one, and an absent colleague's. */
const ACCOUNTS: MailAccount[] = [
  { id: 'own', name: me.name, email: me.email, shared: false, delegated: false },
  { id: 'team', name: team.name, email: team.email, shared: true, delegated: false },
  { id: 'absent', name: absent.name, email: absent.email, shared: true, delegated: true },
];

/** The other mailboxes, with their inbox's unread count as when the demo opened. */
const accountsSeenFrom = (accountId: string): MailAccount[] =>
  ACCOUNTS.map((account) =>
    account.id === accountId
      ? account
      : {
          ...account,
          unread: CONTENT[account.id].emails.filter((e) => e.folder === 'inbox' && !e.read).length,
        },
  );

/** What each mailbox holds, and who writes from it. */
const CONTENT: Record<string, { emails: DemoEmail[]; labels: Label[]; me: Contact; identities: Contact[] }> = {
  own: { emails: initialEmails, labels, me, identities },
  team: { emails: teamEmails, labels: [], me: team, identities: [team] },
  // The person writes as themself from a colleague's mailbox.
  absent: { emails: absentEmails, labels: [], me, identities },
};

/**
 * Generated data kept in memory: nothing is saved, a reload of the page starts over.
 * It serves like the mail server: lists by pages and without the text, changes
 * pushed to the subscribers, counts over all the messages. Each mailbox keeps its
 * changes while the person moves between them.
 */
export function createDemoSource(): MailSource {
  const sources = new Map<string, MailSource>();
  // One organization for every mailbox of the session.
  const { admin, personal, organization } = createDemoOrganization();
  const shared: Shared = {
    timu: createDemoChat(DEMO_DIRECTORY.you, 'u1', 'u2'),
    stores: new Map(),
    faults: {
      pushes: { count: 0, refuse: false },
      pushed: 0,
      pages: 0,
      paged: 0,
      held: { load: null, page: null },
      refused: new Set(),
    },
    admin,
    personal,
    // What the calendar sends (an answer to a proposal) goes out from the person's own mailbox.
    calendars: createDemoCalendars((email) => {
      const store = shared.stores.get('own');
      if (!store) return;
      store.emails.set(email.id, withPreview(email));
      store.known.add(email.id);
      store.notify();
    }),
    contacts: createDemoContacts(organization),
    signatures: new Map(),
    vacation: createDemoVacation(),
    filters: createDemoFilters(),
  };
  const open = async (id: string) => {
    let source = sources.get(id);
    if (!source) {
      source = createMailbox(id, open, shared);
      sources.set(id, source);
    }
    return source;
  };
  const own = createMailbox('own', open, shared);
  sources.set('own', own);
  (globalThis as { amanaDemo?: DemoControls }).amanaDemo = demoControls(shared.stores, shared.faults);
  return own;
}

/** One mailbox's store, as the tests reach it. */
interface Store {
  emails: Map<string, Email>;
  /** What the app has loaded. */
  known: Set<string>;
  /** Tells the app the server state changed, as the push would. */
  notify(): void;
}

/**
 * What the browser tests do to the demo's "server", from the page (`window.amanaDemo`): what another
 * client does meanwhile. On the person's own mailbox.
 */
export interface DemoControls {
  /** The messages with this subject, as the server has them now. */
  find(subject: string): Email[];
  /** Changes the messages with this subject, as another client would; `notify: false` for a tab not told. */
  change(subject: string, patch: EmailPatch, options?: { notify?: boolean }): void;
  /**
   * The next `count` changes sent fail: the server out of reach for a moment, or with `refuse`, turning
   * them down for good.
   */
  failPushes(count: number, options?: { refuse?: boolean }): void;
  /** Changes sent so far, those that failed included. */
  pushes(): number;
  /** The next `count` list pages asked fail, the server out of reach. */
  failPages(count: number): void;
  /** List pages asked so far, those that failed included. */
  pages(): number;
  /**
   * Answers to loads (the server state read again) or list pages are held from now on: read when
   * asked, given when released. A slow server, whose answer is older than what happened meanwhile.
   */
  hold(kind: HeldKind): void;
  /** Answers held so far, not released yet. */
  held(kind: HeldKind): number;
  /** Gives the first `count` answers held (all by default); with no count, stops holding. */
  release(kind: HeldKind, count?: number): void;
  /** Tells the app the server state changed, as the push does. */
  notify(): void;
  /** Whether the app has the messages with this subject loaded. */
  isLoaded(subject: string): boolean;
  /** How many messages the server holds in this folder. */
  count(folder: StorageFolder): number;
  /** From now on, changes to the messages with this subject are refused; the others go through. */
  refuse(subject: string): void;
}

type HeldKind = 'load' | 'page';

/** What the tests make go wrong, for every mailbox. */
interface Faults {
  pushes: { count: number; refuse: boolean };
  pushed: number;
  pages: number;
  paged: number;
  /** Messages whose changes are refused. */
  refused: Set<string>;
  /** Answers held, by kind; null when not holding. */
  held: Record<HeldKind, (() => void)[] | null>;
}

/** Waits until the tests release this answer, when they hold this kind. */
function gate(faults: Faults, kind: HeldKind): Promise<void> | undefined {
  const held = faults.held[kind];
  return held ? new Promise((resolve) => held.push(resolve)) : undefined;
}

function demoControls(stores: Map<string, Store>, faults: Faults): DemoControls {
  const store = () => {
    const found = stores.get('own');
    if (!found) throw new Error('No demo mailbox');
    return found;
  };
  const find = (subject: string) => [...store().emails.values()].filter((e) => e.subject === subject);
  return {
    find: (subject) => find(subject).map(listed),
    change: (subject, patch, { notify = true } = {}) => {
      const { emails, notify: tell } = store();
      for (const email of find(subject)) emails.set(email.id, applyPatch(email, patch));
      if (notify) tell();
    },
    failPushes: (count, { refuse = false } = {}) => {
      faults.pushes = { count, refuse };
    },
    pushes: () => faults.pushed,
    failPages: (count) => {
      faults.pages = count;
    },
    pages: () => faults.paged,
    hold: (kind) => {
      faults.held[kind] ??= [];
    },
    held: (kind) => faults.held[kind]?.length ?? 0,
    release: (kind, count) => {
      const held = faults.held[kind] ?? [];
      for (const resolve of held.splice(0, count ?? held.length)) resolve();
      if (count === undefined) faults.held[kind] = null;
    },
    notify: () => store().notify(),
    isLoaded: (subject) => find(subject).some((e) => store().known.has(e.id)),
    count: (folder) => [...store().emails.values()].filter((e) => e.folder === folder).length,
    refuse: (subject) => {
      for (const email of find(subject)) faults.refused.add(email.id);
    },
  };
}

/** What every mailbox of the session shares: the organization, the person's calendars and address book. */
interface Shared {
  timu: MailSource['timu'];
  /** Each mailbox's store, for the tests' controls. */
  stores: Map<string, Store>;
  faults: Faults;
  admin: AdminApi;
  personal: PersonalApi;
  calendars: CalendarApi;
  contacts: ContactsApi;
  /** Signatures by address, set during the visit. */
  signatures: Map<string, string>;
  vacation: VacationApi;
  filters: FiltersApi;
}

/** The person's filters, kept for the visit: none to begin with. */
function createDemoFilters(): FiltersApi {
  let rules: FilterRule[] = [];
  return {
    list: async () => structuredClone(rules),
    save: async (next) => {
      rules = structuredClone(next);
    },
  };
}

/** The person's automatic reply, kept for the visit: off to begin with. */
function createDemoVacation(): VacationApi {
  let current: Vacation = { enabled: false, from: null, until: null, subject: '', text: '' };
  return {
    get: async () => ({ ...current }),
    set: async (next) => {
      current = { ...next };
    },
  };
}

function createMailbox(
  accountId: string,
  openAccount: (id: string) => Promise<MailSource>,
  { stores, faults, admin, personal, timu, calendars, contacts, signatures, vacation, filters }: Shared,
): MailSource {
  const { emails: initialEmails, labels, me, identities } = CONTENT[accountId];
  const created: Label[] = [];
  /** Every message with its whole text, like the server's store. Sorted on arrival, as the server keeps it. */
  const emails = new Map(initialEmails.map((e) => [e.id, withPreview({ ...e, category: sortOnArrival(e) })]));
  /** What the client has loaded: it is kept current with it (load). */
  const known = new Set<string>();
  const subscribers = new Set<() => void>();
  // As the server would, after its state changed.
  const notify = () =>
    window.setTimeout(() => {
      for (const subscriber of subscribers) subscriber();
    });
  stores.set(accountId, { emails, known, notify });
  /** A message held back goes at its time (while the page stays open, timers allowing). */
  const release = (id: string, at: string) =>
    window.setTimeout(
      () => {
        const email = emails.get(id);
        if (!email?.scheduled) return;
        emails.set(id, { ...email, scheduled: undefined, date: new Date().toISOString() });
        notify();
      },
      Math.min(Date.parse(at) - Date.now(), 2 ** 31 - 1),
    );

  return {
    kind: 'demo',
    timu,
    load: async () => {
      const box = {
        emails: [...known].flatMap((id) => {
          const email = emails.get(id);
          return email ? [listed(email)] : [];
        }),
        labels: [...labels, ...created],
        me,
        identities: identities.map((i) => ({ ...i, signature: signatures.get(i.email.toLowerCase()) ?? '' })),
        accounts: accountsSeenFrom(accountId),
        accountId,
        generation: 0,
      };
      await gate(faults, 'load');
      return box;
    },
    page: async (query, start, size) => {
      faults.paged++;
      if (faults.pages > 0) {
        faults.pages--;
        throw new UnavailableError('Demo: out of reach');
      }
      const match = matcher(query, [...labels, ...created]);
      const row = rowOf(query.conversations);
      // Newest first, one message per row: of a conversation, the newest that matches.
      const seen = new Set<string>();
      const hits: Email[] = [];
      for (const email of [...emails.values()].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))) {
        const id = row(email);
        if (seen.has(id) || !match(email)) continue;
        seen.add(id);
        hits.push(email);
      }
      const after = start ? hits.findIndex((e) => e.id === start.after) : -1;
      const from = start ? (after === -1 ? start.position : after + 1) : 0;
      const page = hits.slice(from, from + size);
      const threads = new Set(page.map(threadOf));
      const all = [...emails.values()].filter((e) => threads.has(threadOf(e)));
      for (const email of all) known.add(email.id);
      const result = { emails: all.map(listed), hits: page.map(listed), more: from + size < hits.length };
      await gate(faults, 'page');
      return result;
    },
    counts: async (rules, tabs, list) => {
      const all = [...emails.values()];
      const match = matcher(list, [...labels, ...created]);
      const row = rowOf(list.conversations);
      const rows = groupThreads(all.filter(match), row);
      const unread = [...rows.values()].filter((messages) => messages.some((m) => !m.read)).length;
      return { ...countUnread(groupThreads(all, row), rules, tabs), list: { total: rows.size, unread } };
    },
    push: async (changes) => {
      faults.pushed++;
      if (faults.pushes.count > 0) {
        faults.pushes.count--;
        throw faults.pushes.refuse ? new Error('Demo: change refused') : new UnavailableError('Demo: out of reach');
      }
      const refused: string[] = [];
      const created: Record<string, string> = {};
      for (const change of changes) {
        if (faults.refused.has(change.type === 'destroy' ? change.id : change.email.id)) {
          refused.push(change.type === 'destroy' ? change.id : change.email.id);
          continue;
        }
        if (change.type === 'destroy') {
          emails.delete(change.id);
          continue;
        }
        if (change.type === 'update') {
          // Only what changed, as the mail server patches it: what another client did stays.
          const stored = emails.get(change.email.id);
          if (stored) emails.set(stored.id, applyPatch(stored, patchOf(change.before, change.email)));
          continue;
        }
        const body = change.email.body ?? emails.get(change.email.id)?.body ?? '';
        emails.set(change.email.id, withPreview({ ...change.email, body }));
        known.add(change.email.id);
        if (change.type === 'create' && change.email.scheduled) release(change.email.id, change.email.scheduled);
        if (change.type === 'create') created[change.email.id] = change.email.id;
      }
      notify();
      if (refused.length > 0) throw new PartlyRefusedError(refused);
      return created;
    },
    bulk: async (target, patch) => {
      const match = Array.isArray(target)
        ? (e: Email) => target.includes(e.id)
        : matcher(target, [...labels, ...created]);
      const changed = [...emails.values()].filter((e) => match(e) && !faults.refused.has(e.id));
      for (const email of changed) {
        if (patch) emails.set(email.id, applyPatch(email, patch));
        else emails.delete(email.id);
      }
      notify();
      return changed.map((e) => e.id);
    },
    forget: (ids) => {
      for (const id of ids) known.delete(id);
    },
    texts: async (ids) =>
      Object.fromEntries(
        ids.flatMap((id) => {
          const body = emails.get(id)?.body;
          return body === undefined ? [] : [[id, body]];
        }),
      ),
    createLabel: async (name, hue) => {
      const label = { id: labelId(name, [...labels, ...created]), name, hue };
      created.push(label);
      return label;
    },
    subscribe: (onChange) => {
      subscribers.add(onChange);
      return () => subscribers.delete(onChange);
    },
    // Demo images are the app's own files: fetched as they are, there is no server to go through.
    image: async (url) => {
      if (new URL(url).origin !== location.origin) throw new Error(`No demo image at ${url}`);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Image: ${res.status}`);
      return res.blob();
    },
    // Demo messages were never received: their source is made up from what they hold.
    original: async (email) => {
      const found = emails.get(email.id);
      if (!found) throw new Error(`Message ${email.id} not found`);
      const address = (c: Contact) => `${c.name} <${c.email}>`;
      const html = found.hasHtml ? demoHtml(found.id) : null;
      return [
        `From: ${address(found.from)}`,
        `To: ${found.to.map(address).join(', ')}`,
        ...(found.cc?.length ? [`Cc: ${found.cc.map(address).join(', ')}`] : []),
        `Subject: ${found.subject}`,
        `Date: ${new Date(found.date).toUTCString()}`,
        `Message-ID: <${found.id}@demo.amana.test>`,
        'MIME-Version: 1.0',
        `Content-Type: ${html ? 'text/html' : 'text/plain'}; charset=utf-8`,
        '',
        html ?? found.body ?? '',
      ].join('\r\n');
    },
    unsubscribeOptions: async (email) => demoUnsubscribe[email.id] ?? null,
    unsubscribe: async () => {},
    html: async (email) => ({
      html: emails.get(email.id)?.html ?? demoHtml(email.id) ?? '',
      inline: {},
      unverified: demoUnverified.has(email.id),
    }),
    // Nothing goes anywhere: the time an upload takes, for the composer to show it.
    upload: (file, progress, signal) =>
      new Promise((resolve, reject) => {
        let step = 0;
        const timer = window.setInterval(() => {
          progress(++step / 4);
          if (step < 4) return;
          window.clearInterval(timer);
          resolve({ blobId: `demo-${crypto.randomUUID()}`, type: file.type });
        }, 400);
        signal.addEventListener('abort', () => {
          window.clearInterval(timer);
          reject(new DOMException('Upload cancelled', 'AbortError'));
        });
      }),
    limits: { file: 25 * 1024 ** 2, message: 25 * 1024 ** 2 },
    // Everything the panel can show, so the demo shows all of it.
    account: async () => ({
      admin: true,
      shared: ACCOUNTS.filter((a) => a.shared).map((a) => a.email),
      storage: { used: Math.round(1.3 * 1024 ** 3), limit: 5 * 1024 ** 3 },
      manageUrl: null,
    }),
    openAccount,
    calendars,
    contacts,
    scheduling: {
      maxDelay: 30 * 86_400,
      cancel: async (email) => {
        const held = emails.get(email.id);
        if (!held?.scheduled) throw new Error(`${email.id} is not held back`);
        emails.set(email.id, { ...held, folder: 'drafts', scheduled: undefined });
        notify();
      },
    },
    setSignature: async (identity, signature) => {
      signatures.set(identity.email.toLowerCase(), signature);
    },
    vacation,
    // Filters sort the person's own mail: offered from their own mailbox only.
    filters: accountId === 'own' ? filters : undefined,
    admin,
    personal,
    exportPersonal: async () => {
      const address = (c: Contact) => `${c.name} <${c.email}>`;
      const messages = [...emails.values()]
        .filter((e) => e.folder === 'personal')
        .sort((a, b) => a.date.localeCompare(b.date))
        .map((e) => ({
          date: new Date(e.date),
          raw: [
            `From: ${address(e.from)}`,
            `To: ${e.to.map(address).join(', ')}`,
            `Subject: ${e.subject}`,
            `Date: ${new Date(e.date).toUTCString()}`,
            'Content-Type: text/plain; charset=utf-8',
            '',
            e.body ?? '',
          ].join('\n'),
        }));
      return new Blob([toMbox(messages)], { type: 'application/mbox' });
    },
  };
}

const GB = 1024 ** 3;

/** A day from today, as YYYY-MM-DD. */
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

/** The demo organization, as its admin console shows it; "moi" is its admin. */
const DEMO_DIRECTORY: AdminDirectory = {
  users: [
    {
      id: 'u1',
      username: 'camille',
      firstName: 'Camille',
      lastName: 'Laurent',
      enabled: true,
      groups: ['g2'],
      storage: { used: Math.round(4.6 * GB), limit: 5 * GB },
      aliases: [],
      delegates: [],
      departure: null,
    },
    {
      id: 'u2',
      username: 'hugo',
      firstName: 'Hugo',
      lastName: 'Bernard',
      enabled: true,
      groups: ['g2'],
      storage: { used: Math.round(0.8 * GB), limit: 5 * GB },
      aliases: [],
      delegates: [],
      departure: null,
    },
    {
      id: 'u3',
      username: 'lea',
      firstName: 'Léa',
      lastName: 'Martin',
      enabled: false,
      groups: [],
      storage: null,
      aliases: [],
      delegates: [],
      departure: null,
    },
    {
      id: 'u4',
      username: 'moi',
      firstName: 'Moi',
      lastName: null,
      enabled: true,
      groups: ['g2'],
      storage: { used: Math.round(1.3 * GB), limit: 5 * GB },
      aliases: [],
      delegates: [],
      departure: null,
    },
    {
      id: 'u5',
      username: 'sofia',
      firstName: 'Sofia',
      lastName: 'Moreau',
      enabled: true,
      groups: ['g1'],
      storage: { used: Math.round(2.1 * GB), limit: null },
      aliases: [],
      // Away: her mailbox is open to "moi", who sees it in the demo.
      delegates: [{ id: 'u4', until: inDays(14) }],
      departure: null,
    },
  ],
  groups: [
    {
      id: 'g1',
      name: 'direction',
      address: 'direction@amana.test',
      members: 1,
      storage: { used: Math.round(0.2 * GB), limit: null },
      aliases: [],
    },
    {
      id: 'g2',
      name: 'equipe',
      address: 'equipe@amana.test',
      members: 3,
      storage: { used: Math.round(3.4 * GB), limit: 10 * GB },
      aliases: ['contact@amana.test'],
    },
  ],
  you: 'u4',
  domain: 'amana.test',
  domains: ['amana.test'],
};

/** The records a mail server asks a domain to publish, as Stalwart writes them. */
function demoRecords(name: string): AdminDomain['records'] {
  const host = 'mail.amana.test';
  return [
    {
      name: `v1-ed25519-20261126._domainkey.${name}`,
      type: 'TXT',
      value: 'v=DKIM1; k=ed25519; h=sha256; p=PsBxW4qyCZEkfKv0LXrmPV+w0PoNGOAYJwr8bVvl2zM=',
      essential: true,
    },
    {
      name: `v1-rsa-20261126._domainkey.${name}`,
      type: 'TXT',
      value:
        'v=DKIM1; k=rsa; h=sha256; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA58tyvbL8AqBQATsU4tFCRSHd2LsYcsey0NoDgvCHp8dI7xSbzAAdPcYedj',
      essential: true,
    },
    { name, type: 'TXT', value: 'v=spf1 mx -all', essential: true },
    { name, type: 'MX', value: `10 ${host}.`, essential: true },
    {
      name: `_dmarc.${name}`,
      type: 'TXT',
      value: `v=DMARC1; p=reject; rua=mailto:postmaster@${name}`,
      essential: true,
    },
    { name: `_jmap._tcp.${name}`, type: 'SRV', value: `0 1 443 ${host}.`, essential: false },
    { name: `_imaps._tcp.${name}`, type: 'SRV', value: `0 1 993 ${host}.`, essential: false },
    { name: `autoconfig.${name}`, type: 'CNAME', value: `${host}.`, essential: false },
  ];
}

/** The main domain half set up, as one often is: the others not at all. */
function demoCheck(domain: AdminDomain, record: AdminDomain['records'][number]): AdminDnsCheck {
  if (!domain.primary) return { status: 'missing' };
  if (record.type === 'MX' || record.value.startsWith('v=spf1') || record.value.includes('ed25519')) {
    return { status: 'published' };
  }
  if (record.value.startsWith('v=DMARC1')) return { status: 'different', found: ['v=DMARC1; p=none'] };
  return { status: 'missing' };
}

/** A username, or a group name: the local part of an address. */

/** The backend's rules, in memory: usernames that make an address, 8-character passwords, no self-disabling. */
/** The person's calendars, and their team's: kept for the visit, like the rest of the demo. */
function createDemoCalendars(sent: (email: Omit<Email, 'preview'> & { body: string }) => void): CalendarApi {
  const mine = { accountId: 'own', own: true, owner: me.email, editable: true };
  const store: Calendar[] = [
    { id: 'personal', name: 'Personnel', color: '#3b82f6', visible: true, ...mine },
    { id: 'work', name: 'Travail', color: '#16a34a', visible: true, ...mine },
    {
      id: 'team',
      accountId: 'team',
      name: 'Équipe',
      color: '#ea580c',
      visible: true,
      own: false,
      owner: team.email,
      editable: false,
    },
  ];
  // This week's, wherever and whenever the demo opens: Monday, then n days after it, in this device's zone.
  const monday = weekOf(new Date());
  const day = (n: number) => isoDate(addDays(monday, n));
  const zone = deviceZone();
  const timed = (
    id: string,
    calendar: Calendar,
    title: string,
    n: number,
    start: string,
    duration: string,
    more: Partial<EventSeries> = {},
  ): EventSeries => ({
    id,
    accountId: calendar.accountId,
    calendarId: calendar.id,
    title,
    locations: null,
    description: '',
    allDay: false,
    start: `${day(n)}T${start}:00`,
    timeZone: zone,
    duration,
    rules: [],
    overrides: {},
    alerts: {},
    participants: null,
    organizer: null,
    me: null,
    organizedElsewhere: false,
    cancelled: false,
    ...more,
  });
  const [personal, work, shared] = store;
  const lea = { name: 'Léa Martin', email: 'lea@studio-martin.example' };
  const camille = { name: 'Camille Laurent', email: 'camille@amana.test' };
  /** Invited by the person, with the answers given: as the server would keep them. */
  const invites = (contacts: Contact[], answers: ParticipationStatus[]) => {
    const { participants } = participantsFor(contacts, me, null);
    for (const [i, p] of Object.values(participants ?? {})
      .slice(1)
      .entries())
      p.participationStatus = answers[i];
    return { participants, organizer: me.email };
  };
  const series: EventSeries[] = [
    // Every Monday, from a month ago: the weeks before and after show it too.
    timed('standup', shared, 'Point d’équipe', -28, '09:30', 'PT30M', { rules: rulesOf('weekly') }),
    timed('review', work, 'Revue de la maquette avec Léa', 1, '14:00', 'PT1H30M', {
      ...invites([lea], ['accepted']),
      locations: locationsOf('Studio Martin, 12 rue des Arts'),
      description: 'Relire ensemble la maquette de la page d’accueil et décider des couleurs.',
    }),
    timed('lunch', personal, 'Déjeuner avec Camille', 2, '12:30', 'PT1H15M'),
    timed('client', work, 'Appel client : Studio Martin', 2, '13:00', 'PT1H'),
    timed('sprint', shared, 'Revue de sprint', 3, '16:00', 'PT1H'),
    timed('dentist', personal, 'Dentiste', 4, '08:30', 'PT45M', { alerts: alertsOf([1440]) ?? {} }),
    // Mondays, Wednesdays and Fridays: a rule of the app's choices does not name, kept as it is.
    timed('run', personal, 'Course à pied', -7, '07:00', 'PT45M', {
      rules: [
        {
          '@type': 'RecurrenceRule',
          frequency: 'weekly',
          byDay: (['mo', 'we', 'fr'] as const).map((d) => ({ '@type': 'NDay', day: d })),
        },
      ],
    }),
    // Léa invites the person: theirs to answer.
    timed('workshop', personal, 'Atelier design system', 3, '10:00', 'PT2H', {
      participants: {
        lea: {
          name: lea.name,
          calendarAddress: `mailto:${lea.email}`,
          roles: { owner: true },
          participationStatus: 'accepted',
        },
        me: {
          name: me.name,
          calendarAddress: `mailto:${me.email}`,
          roles: { attendee: true },
          participationStatus: 'needs-action',
        },
        camille: {
          name: camille.name,
          calendarAddress: `mailto:${camille.email}`,
          roles: { attendee: true },
          participationStatus: 'tentative',
        },
      },
      organizer: lea.email,
      me: 'me',
      organizedElsewhere: true,
      // Changed once since she first sent it.
      sequence: 1,
    }),
    // Every Thursday with Léa, the person's: she cannot come this week.
    timed('weekly-lea', work, 'Point hebdo avec Léa', -4, '09:00', 'PT30M', {
      ...invites([lea], ['accepted']),
      rules: rulesOf('weekly'),
      overrides: { [`${day(3)}T09:00:00`]: { 'participants/p1/participationStatus': 'declined' } },
    }),
    // Every Tuesday, Léa's: one of the next ones moved, another called off, each by its own message.
    timed('committee', personal, 'Comité de lecture', -6, '11:00', 'PT1H', {
      rules: rulesOf('weekly'),
      participants: {
        lea: {
          name: lea.name,
          calendarAddress: `mailto:${lea.email}`,
          roles: { owner: true },
          participationStatus: 'accepted',
        },
        me: {
          name: me.name,
          calendarAddress: `mailto:${me.email}`,
          roles: { attendee: true },
          participationStatus: 'accepted',
        },
      },
      organizer: lea.email,
      me: 'me',
      organizedElsewhere: true,
    }),
    // Forwarded by a colleague: Léa organizes it, the person is not among those she invited.
    timed('launch', personal, 'Lancement du site', 4, '17:00', 'PT1H', {
      participants: {
        lea: {
          name: lea.name,
          calendarAddress: `mailto:${lea.email}`,
          roles: { owner: true },
          participationStatus: 'accepted',
        },
        camille: {
          name: camille.name,
          calendarAddress: `mailto:${camille.email}`,
          roles: { attendee: true },
          participationStatus: 'accepted',
        },
      },
      organizer: lea.email,
      organizedElsewhere: true,
    }),
    // In no zone (made so by another app): at 07:30 wherever the person is.
    timed('meditation', personal, 'Méditation', 5, '07:30', 'PT20M', { timeZone: null }),
    // Made in Outlook, its zone under Windows' name: 09:00 in New York.
    timed('montreal', work, 'Appel avec Montréal', 0, '09:00', 'PT30M', { timeZone: 'Eastern Standard Time' }),
    // Imported with a zone no app knows: shown in the calendar's zone, not left out with the others.
    timed('import', personal, 'Rendez-vous importé', 0, '11:00', 'PT30M', { timeZone: '/Customized Time Zone' }),
    {
      ...timed('fair', work, 'Salon du numérique', 3, '00:00', 'P2D', {
        locations: locationsOf('Parc des expositions'),
      }),
      allDay: true,
      timeZone: null,
    },
  ];
  const find = (event: CalendarEvent) => series.find((e) => e.id === event.id && e.accountId === event.accountId);
  /**
   * The calendar parts of the demo's messages, by their blob, as the server parses them: the
   * events they are about (by UID, the demo's ids), and what they do with them.
   */
  const messages: Record<string, () => JsEvent> = {
    'invitation:workshop': () => ({
      id: '',
      uid: 'workshop',
      method: 'request',
      sequence: 1,
      start: `${day(3)}T10:00:00`,
    }),
    // Its first version, an hour long: changed since.
    'invitation:workshop-first': () => ({
      id: '',
      uid: 'workshop',
      method: 'request',
      sequence: 0,
      start: `${day(3)}T10:00:00`,
      duration: 'PT1H',
    }),
    // Léa's answers to the person's review: first she declines, then she proposes 16:00.
    'invitation:review-reply': () => ({
      id: '',
      uid: 'review',
      method: 'reply',
      start: `${day(1)}T14:00:00`,
      timeZone: zone,
      organizerCalendarAddress: `mailto:${me.email}`,
      participants: {
        lea: { name: lea.name, calendarAddress: `mailto:${lea.email}`, participationStatus: 'declined' },
      },
    }),
    'invitation:review-counter': () => ({
      id: '',
      uid: 'review',
      method: 'counter',
      start: `${day(1)}T16:00:00`,
      timeZone: zone,
      duration: 'PT1H30M',
      organizerCalendarAddress: `mailto:${me.email}`,
      participants: {
        lea: { name: lea.name, calendarAddress: `mailto:${lea.email}`, participationStatus: 'tentative' },
      },
    }),
    // The Tuesday committee of next week, moved to the afternoon: answered for that day alone.
    'invitation:committee-moved': () => ({
      id: '',
      uid: 'committee',
      method: 'request',
      recurrenceId: `${day(8)}T11:00:00`,
      start: `${day(8)}T15:00:00`,
      timeZone: zone,
    }),
    // A concert sent to be added (METHOD:PUBLISH): in no calendar until the person adds it.
    'invitation:concert': () => ({
      id: '',
      uid: 'concert',
      method: 'publish',
      title: 'Concert du conservatoire',
      start: `${day(5)}T20:00:00`,
      timeZone: zone,
      duration: 'PT2H',
      locations: locationsOf('Auditorium'),
    }),
    // The one of the week after, called off.
    'invitation:committee-cancelled': () => ({
      id: '',
      uid: 'committee',
      method: 'cancel',
      recurrenceId: `${day(15)}T11:00:00`,
      start: `${day(15)}T11:00:00`,
      timeZone: zone,
      status: 'cancelled',
    }),
  };
  const parsedOf = (email: Email) => {
    const part = email.attachments?.find(isCalendarPart);
    return part?.blobId ? (messages[part.blobId]?.() ?? null) : null;
  };
  // As the server would have it already: the committee moved, from the message that moved it.
  const committee = series.find((e) => e.id === 'committee');
  if (committee) committee.overrides[`${day(8)}T11:00:00`] = { start: `${day(8)}T15:00:00` };
  const fromForm = (id: string, next: NewCalendarEvent, previous?: EventSeries): EventSeries => ({
    id,
    accountId: next.calendar.accountId,
    calendarId: next.calendar.id,
    title: next.title,
    locations: locationsOf(next.location),
    description: next.description,
    ...timingOf(next),
    rules: rulesFor(next) ?? previous?.rules ?? [],
    overrides: previous
      ? overridesAfter(previous.overrides, previous, {
          ...timingOf(next),
          rules: rulesFor(next) ?? previous.rules,
        })
      : {},
    alerts: alertsFor(next.reminders, previous?.alerts) ?? {},
    ...(() => {
      const moved = !!previous && rescheduled(previous, { ...timingOf(next), rules: rulesFor(next) ?? previous.rules });
      const { participants } = participantsFor(next.participants, me, previous?.participants, moved);
      return {
        participants,
        organizer: participants ? me.email : null,
        me: null,
        organizedElsewhere: false,
        cancelled: false,
      };
    })(),
  });
  let next = 0;
  let nextEvent = 0;
  return {
    list: async () => store.map((c) => ({ ...c })),
    searchEvents: async (shown, query, zone) =>
      series
        .flatMap((s) => {
          if (!shown.some((c) => c.id === s.calendarId && c.accountId === s.accountId)) return [];
          const event = occurrenceAt(s, null, zone);
          return event &&
            normalize([event.title, event.location, event.description].join(' ')).includes(normalize(query))
            ? [event]
            : [];
        })
        .sort((a, b) => a.start.localeCompare(b.start)),
    events: async (shown, from, to, floatingZone) =>
      occurrencesOfAll(
        series.filter((e) => shown.some((c) => c.id === e.calendarId && c.accountId === e.accountId)),
        from,
        to,
        floatingZone,
      ),
    createEvent: async (form) => {
      series.push(fromForm(`event-${nextEvent++}`, form));
    },
    updateEvent: async (event, form, scope) => {
      const found = find(event);
      if (!found) return;
      if (event.occurrence && scope === 'occurrence') {
        found.overrides[event.occurrence] = occurrenceChanged(
          found.overrides[event.occurrence],
          form,
          found.timeZone,
          found.alerts,
        );
        return;
      }
      series.splice(series.indexOf(found), 1, fromForm(found.id, form, found));
    },
    respond: async (event, status, scope) => {
      const found = find(event);
      if (!found || !event.me) return;
      if (event.occurrence && scope === 'occurrence')
        found.overrides[event.occurrence] = answered(found.overrides[event.occurrence] ?? {}, event.me, status);
      else {
        const mine = found.participants?.[event.me];
        if (mine) mine.participationStatus = status;
      }
    },
    fromMessage: async (email, floatingZone) => {
      const parsed = parsedOf(email);
      if (!parsed) return null;
      const stored = series.find((e) => e.id === parsed.uid) ?? null;
      return invitationOf(parsed, stored, [me.email], floatingZone);
    },
    importEvents: async (calendar, file) => {
      const events = parseIcs(await file.text());
      let added = 0;
      for (const e of events) {
        const id = e.uid ?? `imported-${nextEvent++}`;
        if (series.some((s) => s.id === id && s.calendarId === calendar.id)) continue;
        series.push(seriesOf({ ...e, id }, calendar, [me.email]));
        added++;
      }
      return { added, skipped: events.length - added };
    },
    exportEvents: async (calendar) =>
      serializeIcs(
        series
          .filter((s) => s.calendarId === calendar.id && s.accountId === calendar.accountId)
          .map((s) => ({
            id: s.id,
            uid: s.id,
            title: s.title,
            description: s.description,
            locations: s.locations,
            start: s.start,
            timeZone: s.timeZone,
            showWithoutTime: s.allDay,
            duration: s.duration,
            recurrenceRules: s.rules,
            recurrenceOverrides: s.overrides,
            alerts: s.alerts,
            participants: s.participants,
            status: s.cancelled ? 'cancelled' : null,
          })),
        calendar.name,
      ),
    declineCounter: async (email, note) => {
      const parsed = parsedOf(email);
      if (!parsed || !series.some((e) => e.id === parsed.uid)) throw new Error('No proposal');
      const proposer = Object.values(parsed.participants ?? {}).find((p) => !p.roles?.owner);
      const address = (proposer?.calendarAddress ?? '').replace(/^mailto:/i, '');
      if (!address) throw new Error('No one proposed it');
      // The event stays as it is: only the message goes.
      sent({
        id: `decline-${++nextEvent}`,
        folder: 'sent',
        from: me,
        to: [{ name: proposer?.name ?? address, email: address }],
        subject: note.subject,
        body: note.text,
        date: new Date().toISOString(),
        read: true,
        starred: false,
        labels: [],
        attachments: [{ name: 'invite.ics', type: 'text/calendar', size: 400 }],
      });
    },
    acceptCounter: async (email) => {
      const parsed = parsedOf(email);
      const found = series.find((e) => e.id === parsed?.uid);
      if (!parsed || !found) throw new Error('No proposal');
      const raw = { ...found, recurrenceRules: found.rules, recurrenceOverrides: found.overrides };
      const patch = counterAccepted(parsed, raw, [me.email]) as Partial<JsEvent>;
      Object.assign(found, {
        start: patch.start ?? found.start,
        duration: patch.duration ?? found.duration,
        participants: patch.participants ?? found.participants,
        overrides: patch.recurrenceOverrides ?? found.overrides,
        sequence: patch.sequence,
      });
    },
    addFromMessage: async (email) => {
      const parsed = parsedOf(email);
      if (!parsed?.uid) throw new Error('Nothing to add');
      series.push(seriesOf({ ...parsed, id: parsed.uid }, personal, [me.email]));
    },
    deleteEvent: async (event, scope) => {
      const found = find(event);
      if (!found) return;
      if (event.occurrence && scope === 'occurrence') found.overrides[event.occurrence] = { excluded: true };
      else series.splice(series.indexOf(found), 1);
    },
    create: async (name, color) => {
      const calendar = { id: `created-${next++}`, name, color, visible: true, ...mine };
      store.splice(store.filter((c) => c.own).length, 0, calendar);
      return { ...calendar };
    },
    update: async (calendar, patch) => {
      const found = store.find((c) => c.id === calendar.id && c.accountId === calendar.accountId);
      if (found) Object.assign(found, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    },
  };
}

/** The person's address book, kept for the visit: a few people they deal with outside the organization. */
function createDemoContacts(organization: () => OrganizationDirectory): ContactsApi {
  let next = 1;
  const make = (fields: NewContactCard): ContactCard => {
    const card = { id: `card${next++}`, ...fields };
    return { ...card, name: cardName(card) };
  };
  const blank = { phones: [], organization: '', title: '', note: '' };
  let cards: ContactCard[] = [
    make({
      ...blank,
      givenName: 'Nora',
      surname: 'Chevalier',
      emails: ['nora.chevalier@client.example'],
      phones: ['+33 6 12 34 56 78'],
      organization: 'Chevalier & Associés',
      title: 'Directrice financière',
      // Her photo, as a card from another app may carry one.
      photo: `data:image/svg+xml,${encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#c7d2fe"/><circle cx="32" cy="25" r="12" fill="#4338ca"/><path d="M10 60c4-14 14-20 22-20s18 6 22 20z" fill="#4338ca"/></svg>',
      )}`,
    }),
    make({
      ...blank,
      givenName: 'Thomas',
      surname: 'Petit',
      emails: ['thomas.petit@example.org'],
      note: 'Rencontré au salon de Lyon.',
    }),
    make({
      ...blank,
      givenName: 'Léa',
      surname: 'Martin',
      emails: ['lea@studio-martin.example'],
      organization: 'Studio Martin',
      title: 'Graphiste',
    }),
    make({
      ...blank,
      givenName: '',
      surname: '',
      emails: ['bonjour@librairie-du-coin.example'],
      phones: ['04 78 00 00 00'],
      organization: 'Librairie du Coin',
    }),
  ];
  // A group of the cards above, as JSContact keeps them (kind "group").
  cards.push(
    make({ ...blank, givenName: 'Clients', surname: '', emails: [], kind: 'group', members: ['card1', 'card4'] }),
  );
  const find = (card: ContactCard) => {
    if (!cards.some((c) => c.id === card.id)) throw new Error(`No card ${card.id}`);
  };
  return {
    list: async () => sortCards(structuredClone(cards)),
    create: async (fields) => {
      const card = make(structuredClone(fields));
      cards = [...cards, card];
      return structuredClone(card);
    },
    createMany: async (list) => {
      cards = [...cards, ...list.map((fields) => make(structuredClone(fields)))];
    },
    update: async (card, fields) => {
      find(card);
      const updated = { id: card.id, ...structuredClone(fields), name: cardName(fields) };
      cards = cards.map((c) => (c.id === card.id ? updated : c));
      return structuredClone(updated);
    },
    remove: async (card) => {
      find(card);
      cards = cards.filter((c) => c.id !== card.id);
    },
    directory: async () => withGroupNames(organization()),
  };
}

function createDemoOrganization(): {
  admin: AdminApi;
  personal: PersonalApi;
  organization: () => OrganizationDirectory;
} {
  const directory = structuredClone(DEMO_DIRECTORY);
  /** Automatic replies set on departed people's mailboxes. */
  const replies = new Map<string, string | null>();
  const setDelegates = (id: string, delegates: Delegate[]) => {
    const target = directory.users.find((u) => u.id === id);
    if (!target) throw new AdminError('missing', 'no such user');
    if (delegates.some((d) => d.id === id || !directory.users.some((u) => u.id === d.id))) {
      throw new AdminError('invalid', 'a delegate must be another person of the directory');
    }
    target.delegates = delegates.map((d) => ({ id: d.id, until: d.until }));
  };
  const personal: PersonalApi = {
    settings: async () => {
      const me = directory.users.find((u) => u.id === directory.you);
      return {
        id: directory.you,
        colleagues: directory.users
          .filter((u) => u.enabled && u.id !== directory.you)
          .map(({ id, username, firstName, lastName }) => ({ id, username, firstName, lastName })),
        delegates: structuredClone(me?.delegates ?? []),
      };
    },
    setDelegates: async (delegates) => setDelegates(directory.you, delegates),
  };
  let next = directory.users.length + 1;
  let nextGroup = directory.groups.length + 1;
  /** The last domain id given: the main domain's, d1, to begin with. */
  let domainIds = 1;
  let domains: AdminDomain[] = [
    { id: 'd1', name: DEMO_DIRECTORY.domain, primary: true, records: demoRecords(DEMO_DIRECTORY.domain) },
  ];
  /** Addresses of deleted groups: the mail server keeps their mailboxes. */
  const kept = new Set(['archives']);
  const user = (id: string) => {
    const found = directory.users.find((u) => u.id === id);
    if (!found) throw new AdminError('missing', 'no such user');
    return found;
  };
  const checkPassword = (password: string) => {
    if (password.length < 8) throw new AdminError('invalid', 'password must be at least 8 characters long');
  };
  const counted = (): AdminDirectory => ({
    ...structuredClone(directory),
    groups: directory.groups.map((g) => ({
      ...g,
      members: directory.users.filter((u) => u.groups.includes(g.id)).length,
    })),
  });
  const admin: AdminApi = {
    directory: async () => counted(),
    createUser: async ({ username, firstName, lastName, password }) => {
      const name = username.trim().toLowerCase();
      if (!USERNAME.test(name)) throw new AdminError('invalid', 'not a valid address');
      if (directory.users.some((u) => u.username === name)) throw new AdminError('taken', 'username taken');
      checkPassword(password);
      directory.users.push({
        id: `u${next++}`,
        username: name,
        firstName: firstName.trim() || null,
        lastName: lastName.trim() || null,
        enabled: true,
        groups: [],
        storage: { used: 0, limit: null },
        aliases: [],
        delegates: [],
        departure: null,
      });
      directory.users.sort((a, b) => a.username.localeCompare(b.username));
    },
    setEnabled: async (id, enabled) => {
      if (!enabled && id === directory.you) throw new AdminError('self', 'you cannot disable your own account');
      user(id).enabled = enabled;
    },
    resetPassword: async (id, password) => {
      user(id);
      checkPassword(password);
    },
    setMember: async (groupId, id, member) => {
      const target = user(id);
      if (!directory.groups.some((g) => g.id === groupId)) throw new AdminError('missing', 'no such group');
      const others = target.groups.filter((g) => g !== groupId);
      target.groups = member
        ? directory.groups.map((g) => g.id).filter((g) => g === groupId || others.includes(g))
        : others;
    },
    setLimit: async (id, limit) => {
      const target = [...directory.users, ...directory.groups].find((entry) => entry.id === id);
      if (!target) throw new AdminError('missing', 'no such user or group');
      if (!target.storage) throw new AdminError('missing', 'no mailbox follows this user or group yet');
      target.storage.limit = limit;
    },
    setDelegates: async (id, delegates) => setDelegates(id, delegates),
    planDeparture: async (id, { purgeOn, successor, autoReply }) => {
      if (id === directory.you) throw new AdminError('self', 'you cannot plan your own departure');
      const target = user(id);
      if (purgeOn < new Date().toISOString().slice(0, 10)) throw new AdminError('invalid', 'the purge date is past');
      target.departure = { purgeOn, successor };
      target.enabled = false;
      target.delegates = successor ? [{ id: successor, until: purgeOn }] : [];
      replies.set(id, autoReply);
    },
    cancelDeparture: async (id) => {
      const target = user(id);
      // As the API: nothing to cancel is a refusal, not a reset of the account.
      if (!target.departure) throw new AdminError('missing', 'no departure is planned');
      target.departure = null;
      target.enabled = true;
      target.delegates = [];
      replies.delete(id);
    },
    setAliases: async (id, wanted) => {
      const target = [...directory.users, ...directory.groups].find((entry) => entry.id === id);
      if (!target) throw new AdminError('missing', 'no such user or group');
      if (!target.storage) throw new AdminError('missing', 'no mailbox follows this user or group yet');
      const primary = directory.domain;
      const addresses = [
        ...new Set(
          wanted.map((a) => {
            const lower = a.trim().toLowerCase();
            return lower.includes('@') ? lower : `${lower}@${primary}`;
          }),
        ),
      ];
      // As the API: one "@" in each, at most 20.
      const valid = (address: string) => {
        const parts = address.split('@');
        return parts.length === 2 && USERNAME.test(parts[0]) && domains.some((d) => d.name === parts[1]);
      };
      if (addresses.length > 20) throw new AdminError('invalid', 'at most 20 aliases');
      if (!addresses.every(valid)) throw new AdminError('invalid', 'not an address on the domains');
      const owners = [
        ...directory.users.map((u) => `${u.username}@${primary}`),
        ...directory.groups.map((g) => `${g.name}@${primary}`),
        ...[...kept].map((local) => `${local}@${primary}`),
        ...[...directory.users, ...directory.groups]
          .filter((entry) => entry.id !== id)
          .flatMap((entry) => entry.aliases),
      ];
      if (addresses.some((address) => owners.includes(address)))
        throw new AdminError('taken', 'address already in use');
      target.aliases = addresses;
    },
    domains: async () => structuredClone(domains),
    checkDomain: async (id) => {
      const domain = domains.find((d) => d.id === id);
      if (!domain) throw new AdminError('missing', 'no such domain');
      return domain.records.map((record) => demoCheck(domain, record));
    },
    createDomain: async (input) => {
      const name = input.trim().replace(/\.$/, '').toLowerCase();
      if (!DOMAIN.test(name)) {
        throw new AdminError('invalid', 'not a domain name');
      }
      if (domains.some((d) => d.name === name)) throw new AdminError('taken', 'this domain is there already');
      // Never an id used before: one deleted would make the next one share it.
      domainIds += 1;
      domains.push({ id: `d${domainIds}`, name, primary: false, records: demoRecords(name) });
      directory.domains.push(name);
    },
    deleteDomain: async (id) => {
      const domain = domains.find((d) => d.id === id);
      if (!domain) throw new AdminError('missing', 'no such domain');
      if (domain.primary) throw new AdminError('primary', 'the main domain holds every mailbox');
      const used = [...directory.users, ...directory.groups].some((entry) =>
        entry.aliases.some((a) => a.endsWith(`@${domain.name}`)),
      );
      if (used) throw new AdminError('in-use', 'addresses still use this domain');
      domains = domains.filter((d) => d.id !== id);
      directory.domains = directory.domains.filter((name) => name !== domain.name);
    },
    createGroup: async (input) => {
      const name = input.trim().toLowerCase();
      if (!USERNAME.test(name)) throw new AdminError('invalid', 'not a valid address');
      if (directory.groups.some((g) => g.name === name) || directory.users.some((u) => u.username === name)) {
        throw new AdminError('taken', 'this name is already taken');
      }
      if (kept.has(name)) throw new AdminError('kept', 'the mail server still has a mailbox at this address');
      directory.groups.push({
        id: `g${nextGroup++}`,
        name,
        address: `${name}@${directory.domain}`,
        members: 0,
        storage: { used: 0, limit: null },
        aliases: [],
      });
      directory.groups.sort((a, b) => a.name.localeCompare(b.name));
    },
    deleteGroup: async (groupId) => {
      const group = directory.groups.find((g) => g.id === groupId);
      if (!group) throw new AdminError('missing', 'no such group');
      kept.add(group.name);
      for (const alias of group.aliases) kept.add(alias.replace(`@${directory.domain}`, ''));
      directory.groups = directory.groups.filter((g) => g.id !== groupId);
      for (const user of directory.users) user.groups = user.groups.filter((g) => g !== groupId);
    },
  };
  /** Who everyone may write to, as Amana's backend lists them: the people still there, the groups' mailboxes. */
  const organization = (): OrganizationDirectory => {
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    return {
      people: directory.users
        .filter((u) => u.enabled)
        .map((u) => ({
          id: u.id,
          name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username,
          email: `${u.username}@${directory.domain}`,
        }))
        .sort(byName),
      groups: directory.groups
        .map((g) => ({ id: g.id, name: g.name, email: `${g.name}@${directory.domain}` }))
        .sort(byName),
    };
  };
  return { admin, personal, organization };
}
