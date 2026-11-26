import { categoryOf, sortOnArrival } from '../categories';
import { demoHtml, identities, initialEmails, labels, me, team, teamEmails } from '../data';
import { previewOf, stripAccents } from '../format';
import { parseSearch } from '../search';
import { countUnread, groupThreads, inView, threadOf } from '../threads';
import type { AdminDirectory, Contact, DemoEmail, Email, Label, MailAccount } from '../types';
import { type AdminApi, AdminError, type ListQuery, type MailSource } from './source';

const withPreview = (email: Omit<Email, 'preview'> & { body: string }): Email => ({
  ...email,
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
function matcher(query: ListQuery): (email: Email) => boolean {
  const search = parseSearch(query.search);
  const { category } = query;
  return (email) =>
    inView(email, query.scope) &&
    (!search || search(email)) &&
    (!category || categoryOf(email, category.rules) === category.id);
}

/** The demo person's mailboxes: their own, and their team's shared one. */
const ACCOUNTS: MailAccount[] = [
  { id: 'own', name: me.name, email: me.email, shared: false },
  { id: 'team', name: team.name, email: team.email, shared: true },
];

/** What each mailbox holds, and who writes from it. */
const CONTENT: Record<string, { emails: DemoEmail[]; labels: Label[]; me: Contact; identities: Contact[] }> = {
  own: { emails: initialEmails, labels, me, identities },
  team: { emails: teamEmails, labels: [], me: team, identities: [team] },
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
  const admin = createDemoAdmin();
  const open = async (id: string) => {
    let source = sources.get(id);
    if (!source) {
      source = createMailbox(id, open, admin);
      sources.set(id, source);
    }
    return source;
  };
  const own = createMailbox('own', open, admin);
  sources.set('own', own);
  return own;
}

function createMailbox(
  accountId: string,
  openAccount: (id: string) => Promise<MailSource>,
  admin: AdminApi,
): MailSource {
  const { emails: initialEmails, labels, me, identities } = CONTENT[accountId];
  const created: Label[] = [];
  /** Every message with its whole text, like the server's store. Sorted on arrival, as the server keeps it. */
  const emails = new Map(initialEmails.map((e) => [e.id, withPreview({ ...e, category: sortOnArrival(e) })]));
  /** What the client has loaded: it is kept current with it (load). */
  const known = new Set<string>();
  const subscribers = new Set<() => void>();

  return {
    kind: 'demo',
    load: async () => ({
      emails: [...known].flatMap((id) => {
        const email = emails.get(id);
        return email ? [listed(email)] : [];
      }),
      labels: [...labels, ...created],
      me,
      identities,
      accounts: ACCOUNTS,
      accountId,
      generation: 0,
    }),
    page: async (query, start, size) => {
      const match = matcher(query);
      // Newest first, one message per conversation: the newest that matches.
      const seen = new Set<string>();
      const hits: Email[] = [];
      for (const email of [...emails.values()].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))) {
        const thread = threadOf(email);
        if (seen.has(thread) || !match(email)) continue;
        seen.add(thread);
        hits.push(email);
      }
      const after = start ? hits.findIndex((e) => e.id === start.after) : -1;
      const from = start ? (after === -1 ? start.position : after + 1) : 0;
      const page = hits.slice(from, from + size);
      const threads = new Set(page.map(threadOf));
      const all = [...emails.values()].filter((e) => threads.has(threadOf(e)));
      for (const email of all) known.add(email.id);
      return { emails: all.map(listed), hits: page.map(listed), more: from + size < hits.length };
    },
    counts: async (rules, tabs, list) => {
      const all = [...emails.values()];
      const match = matcher(list);
      const threads = groupThreads(all.filter(match));
      const unread = [...threads.values()].filter((messages) => messages.some((m) => !m.read)).length;
      return { ...countUnread(groupThreads(all), rules, tabs), list: { total: threads.size, unread } };
    },
    push: async (changes) => {
      for (const change of changes) {
        if (change.type === 'destroy') {
          emails.delete(change.id);
          continue;
        }
        // Updates come from lists, without the text: the stored one stays.
        const body = change.email.body ?? emails.get(change.email.id)?.body ?? '';
        emails.set(change.email.id, withPreview({ ...change.email, body }));
        known.add(change.email.id);
      }
      // As the server would, after its state changed.
      window.setTimeout(() => {
        for (const notify of subscribers) notify();
      });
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
    html: async (email) => ({ html: demoHtml(email.id) ?? '', inline: {} }),
    // Everything the panel can show, so the demo shows all of it.
    account: async () => ({
      admin: true,
      shared: ACCOUNTS.filter((a) => a.shared).map((a) => a.email),
      storage: { used: Math.round(1.3 * 1024 ** 3), limit: 5 * 1024 ** 3 },
      manageUrl: null,
    }),
    openAccount,
    admin,
  };
}

const GB = 1024 ** 3;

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
    },
  ],
  groups: [
    {
      id: 'g1',
      name: 'direction',
      address: 'direction@amana.local',
      members: 1,
      storage: { used: Math.round(0.2 * GB), limit: null },
      aliases: [],
    },
    {
      id: 'g2',
      name: 'equipe',
      address: 'equipe@amana.local',
      members: 3,
      storage: { used: Math.round(3.4 * GB), limit: 10 * GB },
      aliases: ['contact@amana.local'],
    },
  ],
  you: 'u4',
  domain: 'amana.local',
};

/** A username, or a group name: the local part of an address. */
const USERNAME = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/;

/** The backend's rules, in memory: usernames that make an address, 8-character passwords, no self-disabling. */
function createDemoAdmin(): AdminApi {
  const directory = structuredClone(DEMO_DIRECTORY);
  let next = directory.users.length + 1;
  let nextGroup = directory.groups.length + 1;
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
  return {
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
    setAliases: async (id, wanted) => {
      const target = [...directory.users, ...directory.groups].find((entry) => entry.id === id);
      if (!target) throw new AdminError('missing', 'no such user or group');
      if (!target.storage) throw new AdminError('missing', 'no mailbox follows this user or group yet');
      const suffix = `@${directory.domain}`;
      const locals = [...new Set(wanted.map((a) => a.trim().toLowerCase().replace(suffix, '')))];
      if (locals.some((local) => !USERNAME.test(local)))
        throw new AdminError('invalid', 'not an address on the domain');
      const owners = [
        ...directory.users.map((u) => u.username),
        ...directory.groups.map((g) => g.name),
        ...kept,
        ...[...directory.users, ...directory.groups]
          .filter((entry) => entry.id !== id)
          .flatMap((entry) => entry.aliases.map((a) => a.replace(suffix, ''))),
      ];
      if (locals.some((local) => owners.includes(local))) throw new AdminError('taken', 'address already in use');
      target.aliases = locals.map((local) => `${local}${suffix}`);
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
}
