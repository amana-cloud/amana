import type { Page, Route } from '@playwright/test';
import { asUser } from '../stack/stack';

/**
 * The mail server as the app reaches it, for the tests of live updates and connection faults: what
 * the app asks counted, and some of it failed, refused or answered late. Another client's changes
 * and new mail go to the server itself (JMAP, as any other client).
 */

/**
 * What the app asks, told apart by the calls of its requests (POST /jmap/): the changes the person
 * made (Email/set), a page of a list (Email/query with its threads), and the server state read
 * again (Email/changes).
 */
export type Kind = 'push' | 'page' | 'load';

type Invocation = [string, Record<string, unknown>, string];

/** Patches every message of an Email/set to belong to no mailbox: the server refuses it (RFC 8621). */
const REFUSED = { mailboxIds: {} };

function kindOf(calls: Invocation[], body: string): Kind | null {
  const names = calls.map(([name]) => name);
  if (names.includes('Email/changes')) {
    return 'load';
  }
  if (names[0] === 'Email/query' && names.includes('Thread/get')) {
    return 'page';
  }
  // The app sorting the inbox writes keywords too: not a change the person made.
  if (names.length > 0 && names.every((name) => name === 'Email/set') && !body.includes('$amana-sorted')) {
    return 'push';
  }
  return null;
}

export class MailServer {
  private readonly asked: Record<Kind, number> = { push: 0, page: 0, load: 0 };
  private readonly failing: Record<Kind, number> = { push: 0, page: 0, load: 0 };
  /** Answers held, by kind; null when not holding. */
  private readonly held: Record<Kind, (() => Promise<void>)[] | null> = { push: null, page: null, load: null };
  private refusing: { count: number; ids: Set<string> | null } = { count: 0, ids: null };

  /**
   * From now on, the app's requests to the mail server go through here: those of the page's whole
   * browser context, as the page sends some while it closes.
   */
  static async of(page: Page): Promise<MailServer> {
    const server = new MailServer();
    await page.context().route(
      (url) => url.pathname === '/jmap/',
      (route) => server.handle(route),
    );
    return server;
  }

  /** Requests of this kind asked since, those that failed included. */
  count(kind: Kind): number {
    return this.asked[kind];
  }

  /** The next `count` requests of this kind fail, the server out of reach. */
  fail(kind: Kind, count: number) {
    this.failing[kind] = count;
  }

  /** The next `count` pushes are turned down by the server: for these messages only, or all of theirs. */
  refuse(count: number, ids?: string[]) {
    this.refusing = { count, ids: ids ? new Set(ids) : null };
  }

  /**
   * Answers of this kind are held from now on: read from the server when asked, given to the app
   * when released. A slow server, whose answer is older than what happened meanwhile.
   */
  hold(kind: Kind) {
    this.held[kind] ??= [];
  }

  /** Answers held so far, not given yet. */
  waiting(kind: Kind): number {
    return this.held[kind]?.length ?? 0;
  }

  /** Gives the first `count` answers held; with no count, all of them, and stops holding. */
  async release(kind: Kind, count?: number) {
    const held = this.held[kind] ?? [];
    const given = held.splice(0, count ?? held.length);
    if (count === undefined) {
      this.held[kind] = null;
    }
    for (const give of given) {
      await give();
    }
  }

  private async handle(route: Route) {
    const request = route.request();
    let body = request.postData() ?? '';
    if (request.method() !== 'POST' || !body) {
      return route.fallback();
    }
    const { methodCalls } = JSON.parse(body) as { methodCalls: Invocation[] };
    const kind = kindOf(methodCalls, body);
    if (!kind) {
      return route.fallback();
    }
    this.asked[kind]++;
    if (this.failing[kind] > 0) {
      this.failing[kind]--;
      return route.abort('connectionfailed');
    }
    if (kind === 'push' && this.refusing.count > 0) {
      this.refusing.count--;
      body = this.refused(body, this.refusing.ids);
    }
    const held = this.held[kind];
    if (!held) {
      return route.fallback({ postData: body });
    }
    const response = await route.fetch({ postData: body });
    // The page may be gone by the time it is released.
    held.push(() => route.fulfill({ response }).catch(() => {}));
  }

  /** The request with the changes of these messages (all of them for null) made invalid. */
  private refused(body: string, ids: Set<string> | null): string {
    const request = JSON.parse(body) as { methodCalls: Invocation[] };
    for (const [, args] of request.methodCalls) {
      const update = (args.update ?? {}) as Record<string, unknown>;
      for (const id of Object.keys(update)) {
        if (!ids || ids.has(id)) {
          update[id] = REFUSED;
        }
      }
    }
    return JSON.stringify(request);
  }
}

/** A message as the server has it: its folder (the role of its mailbox), star, read, labels. */
export interface Stored {
  id: string;
  folder: string;
  starred: boolean;
  read: boolean;
  labels: string[];
}

/** Another client of the person's account, straight on the mail server. */
export async function otherClient(username: string) {
  const { accountId, jmap } = await asUser(username);
  const [[, boxes]] = await jmap([['Mailbox/get', { accountId, properties: ['name', 'role'] }, 'm']]);
  const mailboxes = boxes.list as { id: string; name: string; role: string | null }[];
  const roleId = (role: string) => {
    const found = mailboxes.find((m) => m.role === role);
    if (!found) {
      throw new Error(`No ${role} mailbox for ${username}`);
    }
    return found.id;
  };

  /** The messages with this subject, exactly. */
  async function find(subject: string): Promise<Stored[]> {
    const [, [, got]] = await jmap([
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
    const list = got.list as {
      id: string;
      subject: string;
      mailboxIds: Record<string, true>;
      keywords: Record<string, true>;
    }[];
    return list
      .filter((e) => e.subject === subject)
      .map((e) => {
        const inside = mailboxes.filter((m) => e.mailboxIds[m.id]);
        return {
          id: e.id,
          folder: inside.find((m) => m.role)?.role ?? '',
          starred: Boolean(e.keywords.$flagged),
          read: Boolean(e.keywords.$seen),
          labels: inside
            .filter((m) => !m.role)
            .map((m) => m.name)
            .sort(),
        };
      });
  }

  /** Stars or reads the messages with this subject, as another mail client would. */
  async function change(subject: string, patch: { starred?: boolean; read?: boolean }) {
    const keywords = {
      ...(patch.starred !== undefined && { 'keywords/$flagged': patch.starred || null }),
      ...(patch.read !== undefined && { 'keywords/$seen': patch.read || null }),
    };
    const update = Object.fromEntries((await find(subject)).map((e) => [e.id, keywords]));
    const [[, result]] = await jmap([['Email/set', { accountId, update }, 's']]);
    if (result.notUpdated) {
      throw new Error(`Change of "${subject}": ${JSON.stringify(result.notUpdated)}`);
    }
  }

  /** Whether these messages are still on the server. */
  async function existing(ids: string[]): Promise<string[]> {
    const [[, got]] = await jmap([['Email/get', { accountId, ids, properties: ['id'] }, 'g']]);
    return (got.list as { id: string }[]).map((e) => e.id);
  }

  /** Messages in the mailbox with this role. */
  async function countIn(role: string): Promise<number> {
    const [[, query]] = await jmap([
      ['Email/query', { accountId, filter: { inMailbox: roleId(role) }, calculateTotal: true, limit: 0 }, 'q'],
    ]);
    return query.total;
  }

  /**
   * Adds `count` messages of their own conversations to the mailbox with this role, a minute apart,
   * received before the fixtures (they come after them in the lists). Every `unreadEvery`th is
   * unread, the others read. Sorted as the app leaves the inbox, in Primary: its sorting would
   * change the inbox's badge meanwhile.
   */
  async function add(role: string, count: number, { unreadEvery = 0 } = {}) {
    const start = Date.now() - 60 * 24 * 60 * 60_000;
    const create = Object.fromEntries(
      Array.from({ length: count }, (_, i) => [
        `m${i}`,
        {
          mailboxIds: { [roleId(role)]: true },
          keywords: {
            '$amana-sorted': true,
            ...(!(unreadEvery && i % unreadEvery === 0) && { $seen: true }),
          },
          from: [{ name: 'Lettre', email: 'lettre@example.org' }],
          to: [{ email: `${username}@amana.test` }],
          subject: `Message ${i + 1}`,
          receivedAt: new Date(start - i * 60_000).toISOString().replace(/\.\d+Z$/, 'Z'),
          bodyValues: { b: { value: `Message ${i + 1}.` } },
          textBody: [{ partId: 'b', type: 'text/plain' }],
        },
      ]),
    );
    const [[, result]] = await jmap([['Email/set', { accountId, create }, 'c']]);
    if (result.notCreated) {
      throw new Error(`Messages refused: ${JSON.stringify(result.notCreated)}`);
    }
  }

  /** The inbox's messages the app has not sorted into tabs yet. */
  async function unsorted(): Promise<number> {
    const [[, query]] = await jmap([
      [
        'Email/query',
        {
          accountId,
          filter: { inMailbox: roleId('inbox'), notKeyword: '$amana-sorted' },
          calculateTotal: true,
          limit: 0,
        },
        'q',
      ],
    ]);
    return query.total;
  }

  /** Unread conversations of the inbox's Primary tab, as the server counts them: the inbox's badge. */
  async function primaryUnread(): Promise<number> {
    const tabs = ['$social', '$promotions', '$newsletters'].map((keyword) => ({ hasKeyword: keyword }));
    const filter = {
      operator: 'AND',
      conditions: [
        { inMailbox: roleId('inbox'), notKeyword: '$seen' },
        { operator: 'NOT', conditions: tabs },
      ],
    };
    const [[, query]] = await jmap([
      ['Email/query', { accountId, filter, collapseThreads: true, calculateTotal: true, limit: 0 }, 'q'],
    ]);
    return query.total;
  }

  return { find, change, existing, countIn, add, unsorted, primaryUnread };
}
