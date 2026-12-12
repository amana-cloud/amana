import {
  CATEGORIES,
  CATEGORY_KEYWORDS,
  type Category,
  type SenderRules,
  SORTED_KEYWORD,
  sortOnArrival,
} from '../categories';
import { hueOf, sameAddress } from '../format';
import type { Counts } from '../threads';
import { createTimuApi } from '../timu/api';
import type { AccountDetails, Attachment, Contact, Email, Identity, Label, MailAccount, StorageFolder } from '../types';
import { adminApi, backendOf, personalApi } from './backend';
import { type EmailPatch, patchOf } from './diff';
import { calendarApi } from './jmapCalendars';
import {
  type Args,
  CONTACTS,
  CORE,
  chunks,
  type Invocation,
  MAIL,
  METADATA,
  openJmap,
  PRINCIPALS,
  QUOTA,
  ref,
  SUBMISSION,
} from './jmapClient';
import { contactsApi } from './jmapContacts';
import { listFilters } from './jmapFilters';
import {
  APP_NAMESPACE,
  type Cached,
  categoryIn,
  EMAIL_PROPERTIES,
  FOLDER_PRIORITY,
  headersOf,
  type JmapEmail,
  type JmapMailbox,
  type JmapQuota,
  PERSONAL_KEY,
  type Principal,
  ROLES,
  SORT_BATCH,
  storageOf,
  toAddress,
  toCached,
  toContact,
} from './jmapMail';
import { messageApi } from './jmapMessages';
import { sieveApis } from './jmapSieve';
import { ACCOUNT_URL, type Session as AuthSession } from './oauth';
import {
  AuthError,
  type Change,
  type ListQuery,
  type Mailbox,
  type MailSource,
  type Page,
  type PageStart,
  PartlyRefusedError,
  type PushOptions,
  UnavailableError,
} from './source';

/**
 * The mail source over JMAP (RFC 8621) for the Stalwart server: the open mailbox, kept in step with
 * it. The protocol is in jmapClient.ts; contacts, calendars, filters and the automatic reply have
 * modules of their own.
 *
 * Lists load by pages of conversations (Email/query collapsing threads), each
 * with all its messages; later loads only fetch what changed among the
 * messages (Email/changes), so the app never needs the whole mailbox.
 * Lists carry the server's preview of each message, not its text: the text
 * is read when a conversation opens (texts), and searches run on the server.
 */

const NEWEST_FIRST = [{ property: 'receivedAt', isAscending: false }];

/** How often the server pings the event stream, in seconds. */
const PING_SECONDS = 30;

/**
 * Opens a JMAP session with the signed-in user's token, on one of their mail accounts: their own by
 * default, or the shared mailbox of one of their groups.
 */
export async function connectJmap(auth: AuthSession, openAccountId?: string): Promise<MailSource> {
  const jmap = await openJmap(auth, openAccountId);
  const {
    raw,
    session,
    accountId,
    authFetch,
    post,
    request,
    getEach,
    requestAll,
    getMany,
    queryAll,
    answerOf,
    answerOrNull,
    upload,
    download,
  } = jmap;
  const hasMetadata = METADATA in raw.capabilities;
  const hasPrincipals = PRINCIPALS in raw.capabilities;
  const hasQuota = QUOTA in raw.capabilities;
  /** The largest file the server takes, and all the files of a message (RFC 8620, RFC 8621). */
  const limits = {
    file: raw.capabilities[CORE]?.maxSizeUpload ?? 50_000_000,
    message:
      raw.accounts[openAccountId ?? raw.primaryAccounts[MAIL]]?.accountCapabilities?.[MAIL]
        ?.maxSizeAttachmentsPerEmail ?? 50_000_000,
  };
  /** How far ahead the server holds a message back (FUTURERELEASE), in seconds; 0 when it does not. */
  const maxDelayedSend: number =
    raw.accounts[openAccountId ?? raw.primaryAccounts[MAIL]]?.accountCapabilities?.[SUBMISSION]?.maxDelayedSend ?? 0;
  const ownId: string = raw.primaryAccounts[MAIL];
  // Accounts with mail in the session: the user's own, and the shared mailboxes of their groups.
  const mailAccounts = Object.entries(raw.accounts as Record<string, { name: string; accountCapabilities: object }>)
    .filter(([, account]) => MAIL in account.accountCapabilities)
    .map(([id, account]) => ({
      id,
      email: account.name,
      shared: id !== ownId,
      // Only accounts the person may send from carry submission: a delegated one does not.
      delegated: id !== ownId && !(SUBMISSION in account.accountCapabilities),
    }))
    .sort((a, b) => Number(a.shared) - Number(b.shared) || a.email.localeCompare(b.email));
  if (!mailAccounts.some((a) => a.id === accountId)) {
    throw new Error(`No mail account ${accountId} in the session`);
  }
  const shared = mailAccounts.filter((a) => a.shared).map((a) => a.email);
  /** A colleague's mailbox: its identities and sending are the person's own. */
  const delegated = mailAccounts.find((a) => a.id === accountId)?.delegated ?? false;
  /** Mailboxes named after the people and groups they belong to, once principals are read. */
  let accounts: MailAccount[] = mailAccounts.map((a) => ({ ...a, name: a.email.split('@')[0] }));

  const getEmails = async (ids: string[]) =>
    (await getMany<JmapEmail>(ids, { properties: EMAIL_PROPERTIES })).map(toCached);

  // Mailboxes: read whole on the first load, then only what changed. Role mailboxes are folders,
  // the others are labels.
  let mailboxes: JmapMailbox[] = [];
  /** The server state the mailboxes reflect; null until first read. */
  let mailboxState: string | null = null;
  /** Bumped when the mailboxes change: what messages show (folder, labels) is worked out again. */
  let mailboxesVersion = 0;
  const MAILBOX_PROPERTIES = ['name', 'role', 'parentId', ...(hasMetadata ? ['metadata'] : [])];
  /** The user's own identity first, then those of the shared mailboxes they belong to. */
  let identities: (Identity & { id: string })[] = [];
  let me: Contact = { name: raw.username, email: raw.username };
  /** The identity a message is sent as: the one of its sender, the user's own otherwise. */
  const identityOf = (from: Contact) => identities.find((i) => sameAddress(i, from)) ?? identities[0];
  /** The folder the person keeps private: not a label, and never shared by the sync. */
  const isPersonal = (m: JmapMailbox) => m.metadata?.[APP_NAMESPACE]?.[PERSONAL_KEY] === 'true';
  const roleMailbox = (folder: StorageFolder) =>
    (folder === 'personal' ? mailboxes.find(isPersonal) : mailboxes.find((m) => m.role === ROLES[folder]))?.id;
  const isLabel = (m: JmapMailbox) => !isPersonal(m) && (!m.role || !Object.values(ROLES).includes(m.role));

  /** Messages known locally, and the server state they reflect. */
  const cache = new Map<string, Cached>();
  let emailState: string | null = null;
  const { categoryFilter, filterOf } = listFilters(roleMailbox, () => mailboxes.filter(isLabel));
  const { texts, exportPersonal, html, image, original, unsubscribeOptions, unsubscribe } = messageApi(
    jmap,
    roleMailbox,
  );

  /** The other mailboxes' inboxes, for their unread counts in the sidebar. */
  const otherInboxCalls = () =>
    accounts
      .filter((a) => a.id !== accountId)
      .map((a): Invocation => ['Mailbox/get', { accountId: a.id, properties: ['role', 'unreadEmails'] }, `u${a.id}`]);

  /** Their unread counts, by account, from the answers to `otherInboxCalls`. */
  function unreadOf(results: (Args | null)[]): Map<string, number> {
    const others = accounts.filter((a) => a.id !== accountId);
    return new Map(
      others.map((a, i) => {
        const list = (results[i]?.list ?? []) as { role: string | null; unreadEmails: number }[];
        return [a.id, list.find((m) => m.role === 'inbox')?.unreadEmails ?? 0];
      }),
    );
  }

  /**
   * The first load: mailboxes, identities, and the directory's names. Later loads only ask what
   * changed in the mailboxes (loadChanges); identities only change here (setSignature), names hardly.
   */
  async function loadMailboxes() {
    const others = otherInboxCalls();
    const [mailboxResult, identityResult, principalResult] = await requestAll(
      [MAIL, SUBMISSION, ...(hasMetadata ? [METADATA] : []), ...(hasPrincipals ? [PRINCIPALS] : [])],
      [
        ['Mailbox/get', { accountId, properties: MAILBOX_PROPERTIES }, 'm'],
        // A delegated mailbox has no identities of its own: the person writes as themself.
        ['Identity/get', { accountId: delegated ? ownId : accountId }, 'i'],
        ...(hasPrincipals
          ? [
              [
                'Principal/get',
                { accountId, ids: null, properties: ['type', 'description', 'email'] },
                'p',
              ] as Invocation,
            ]
          : [['Core/echo', {}, 'p'] as Invocation]),
      ],
    );
    // Apart: one the server will not list folders of (a colleague who shared a calendar alone) has
    // no mail to open, and must not keep the person out of their own.
    const otherInboxes = await getEach([MAIL], others);
    const unread = unreadOf(otherInboxes);
    const unreadable = new Set(others.filter((_, i) => otherInboxes[i] === null).map(([, args]) => args.accountId));
    accounts = accounts.filter((a) => !unreadable.has(a.id));
    // People and groups by address, named as in the directory (a group "direction" → "Direction").
    const names = new Map<string, string>();
    const groups = new Map<string, string>();
    for (const p of (principalResult?.list ?? []) as Principal[]) {
      if (!p.email || !p.description) {
        continue;
      }
      const group = p.type === 'group';
      const name = group ? p.description[0].toUpperCase() + p.description.slice(1) : p.description;
      names.set(p.email.toLowerCase(), name);
      if (group) {
        groups.set(p.email.toLowerCase(), name);
      }
    }
    accounts = accounts.map((a) => ({
      ...a,
      name: names.get(a.email.toLowerCase()) ?? a.name,
      unread: unread.get(a.id),
    }));
    mailboxes = mailboxResult.list as JmapMailbox[];
    mailboxState = mailboxResult.state as string;
    mailboxesVersion++;
    // A member of groups also gets their shared addresses as identities, in no set order: the
    // user's own is the one named like the session.
    const listed = (
      identityResult.list as { id: string; name: string; email: string; textSignature?: string | null }[]
    ).map((i) => ({
      id: i.id,
      // Stalwart names a shared mailbox's identity after the member: it is the group writing.
      name: groups.get(i.email.toLowerCase()) ?? (i.name || i.email.split('@')[0]),
      email: i.email,
      signature: i.textSignature ?? '',
    }));
    const own = listed.find((i) => i.email === raw.username) ?? listed[0];
    identities = own ? [own, ...listed.filter((i) => i !== own)] : [];
    if (own) {
      me = { name: own.name, email: own.email };
    }
    // The person's private folder, in their own mailbox: where the server can mark it.
    if (accountId === ownId && hasMetadata && !roleMailbox('personal')) {
      // A label of that name may be there already: it stays a label (its mail is often in the inbox too).
      const taken = mailboxes.some((m) => !m.parentId && m.name.toLowerCase() === 'personnel');
      const name = taken ? 'Personnel (privé)' : 'Personnel';
      const personal = { name, metadata: { [APP_NAMESPACE]: { [PERSONAL_KEY]: 'true' } } };
      const [created] = await request([MAIL, METADATA], [['Mailbox/set', { accountId, create: { personal } }, 'c']]);
      const { id } = (created.created as Record<string, { id: string }>).personal;
      mailboxes.push({ id, name: personal.name, role: null, metadata: personal.metadata });
    }
    // Stalwart creates no archive mailbox by default; the app needs one (a delegate may not add one).
    if (!roleMailbox('archive') && !delegated) {
      const [created] = await request(
        [MAIL],
        [['Mailbox/set', { accountId, create: { archive: { name: 'Archive', role: 'archive' } } }, 'c']],
      );
      const { id } = (created.created as Record<string, { id: string }>).archive;
      mailboxes.push({ id, name: 'Archive', role: 'archive' });
    }
  }

  /**
   * Loads every message of these threads; with `missingOnly`, those not loaded
   * yet. Returns the thread's message ids, in thread order.
   */
  async function loadThreads(threadIds: string[], missingOnly = false): Promise<string[]> {
    const unique = [...new Set(threadIds)];
    if (unique.length === 0) {
      return [];
    }
    const [threads] = await request([MAIL], [['Thread/get', { accountId, ids: unique }, 't']]);
    const ids = (threads.list as { emailIds: string[] }[]).flatMap((t) => t.emailIds);
    const wanted = missingOnly ? ids.filter((id) => !cache.has(id)) : ids;
    for (const email of await getEmails(wanted)) {
      cache.set(email.id, email);
    }
    return ids;
  }

  /**
   * Applies what changed on the server since the last load: the mailboxes, the messages, and the
   * other mailboxes' unread counts, asked together. Returns false when it can't tell what changed
   * in the messages.
   */
  async function loadChanges(): Promise<boolean> {
    const others = otherInboxCalls();
    // The other mailboxes in a request of their own when they would not fit in this one.
    const together = 4 + others.length <= session.maxCallsInRequest;
    const responses = await post(
      [MAIL, ...(hasMetadata ? [METADATA] : [])],
      [
        ['Mailbox/changes', { accountId, sinceState: mailboxState }, 'mc'],
        [
          'Mailbox/get',
          { accountId, '#ids': ref('mc', 'Mailbox/changes', '/created'), properties: MAILBOX_PROPERTIES },
          'mn',
        ],
        [
          'Mailbox/get',
          { accountId, '#ids': ref('mc', 'Mailbox/changes', '/updated'), properties: MAILBOX_PROPERTIES },
          'mu',
        ],
        ['Email/changes', { accountId, sinceState: emailState, maxChanges: 1000 }, 'ec'],
        ...(together ? others : []),
      ],
    );
    await applyMailboxChanges(responses);
    const unread = unreadOf(
      together ? others.map(([, , id]) => answerOrNull(responses, id)) : await getEach([MAIL], others),
    );
    accounts = accounts.map((a) => (a.id === accountId ? a : { ...a, unread: unread.get(a.id) }));

    let result: Args;
    try {
      result = answerOf(responses, 'ec');
    } catch (error) {
      if ((error as { type?: string }).type === 'cannotCalculateChanges') {
        return false;
      }
      throw error;
    }
    for (;;) {
      await applyEmailChanges(result);
      emailState = result.newState as string;
      if (!result.hasMoreChanges) {
        return true;
      }
      try {
        [result] = await request(
          [MAIL],
          [['Email/changes', { accountId, sinceState: emailState, maxChanges: 1000 }, 'c']],
        );
      } catch (error) {
        if ((error as { type?: string }).type === 'cannotCalculateChanges') {
          return false;
        }
        throw error;
      }
    }
  }

  /** The mailboxes changed since the last load; all of them again when the server can't tell. */
  async function applyMailboxChanges(responses: Invocation[]) {
    let changes: Args;
    try {
      changes = answerOf(responses, 'mc');
    } catch (error) {
      if ((error as { type?: string }).type !== 'cannotCalculateChanges') {
        throw error;
      }
      changes = { hasMoreChanges: true };
    }
    if (changes.hasMoreChanges) {
      const [all] = await request(
        [MAIL, ...(hasMetadata ? [METADATA] : [])],
        [['Mailbox/get', { accountId, properties: MAILBOX_PROPERTIES }, 'm']],
      );
      mailboxes = all.list as JmapMailbox[];
      mailboxState = all.state as string;
      mailboxesVersion++;
      return;
    }
    mailboxState = changes.newState as string;
    const destroyed = new Set(changes.destroyed as string[]);
    const fetched = [
      ...(answerOf(responses, 'mn').list as JmapMailbox[]),
      ...(answerOf(responses, 'mu').list as JmapMailbox[]),
    ];
    // Only counts changed (new mail, read): nothing the app shows from the mailboxes themselves.
    const byId = new Map(mailboxes.map((m) => [m.id, m]));
    const same = (m: JmapMailbox) => JSON.stringify(byId.get(m.id)) === JSON.stringify(m);
    if (destroyed.size === 0 && fetched.every(same)) {
      return;
    }
    const updated = new Map(fetched.map((m) => [m.id, m]));
    mailboxes = [
      ...mailboxes.filter((m) => !destroyed.has(m.id)).map((m) => updated.get(m.id) ?? m),
      ...fetched.filter((m) => !byId.has(m.id)),
    ];
    mailboxesVersion++;
  }

  /**
   * The messages changed since the last load, in one request: the new ones with the rest of their
   * conversation (so it opens whole), and of those changed, only the ones loaded here (the others
   * are read when a list shows them).
   */
  async function applyEmailChanges(result: Args) {
    for (const id of result.destroyed as string[]) {
      cache.delete(id);
      shown.delete(id);
    }
    const created = result.created as string[];
    const updated = (result.updated as string[]).filter((id) => cache.has(id));
    const unloaded = (result.updated as string[]).filter((id) => !cache.has(id));
    await applyLoaded(created, updated);
    await loadMoved(unloaded);
  }

  /**
   * Messages changed elsewhere that were never loaded here: one another client moved back into the
   * inbox, say. Those as recent as what is loaded may now show in a list, and come with their
   * conversation; older ones would be past the end of every list, and are read when a list gets there.
   */
  async function loadMoved(ids: string[]) {
    const missing = ids.filter((id) => !cache.has(id));
    if (missing.length === 0 || cache.size === 0) {
      return;
    }
    let oldest = '';
    for (const email of cache.values()) {
      if (!oldest || email.receivedAt < oldest) {
        oldest = email.receivedAt;
      }
    }
    const found = await getMany<{ threadId: string; receivedAt: string }>(missing, {
      properties: ['threadId', 'receivedAt'],
    });
    await loadThreads(
      found.filter((e) => e.receivedAt >= oldest).map((e) => e.threadId),
      true,
    );
  }

  /** The new messages with the rest of their conversation, and the loaded ones that changed. */
  async function applyLoaded(created: string[], updated: string[]) {
    if (created.length === 0 && updated.length === 0) {
      return;
    }
    const calls: Invocation[] = [];
    if (created.length > 0) {
      calls.push(
        ['Email/get', { accountId, ids: created, properties: ['threadId'] }, 'c'],
        ['Thread/get', { accountId, '#ids': ref('c', 'Email/get', '/list/*/threadId') }, 't'],
        [
          'Email/get',
          { accountId, '#ids': ref('t', 'Thread/get', '/list/*/emailIds'), properties: EMAIL_PROPERTIES },
          'n',
        ],
      );
    }
    if (updated.length > 0) {
      calls.push(['Email/get', { accountId, ids: updated, properties: EMAIL_PROPERTIES }, 'u']);
    }
    try {
      if (created.length > session.maxObjectsInGet || updated.length > session.maxObjectsInGet) {
        throw new Error('More changes than one request takes');
      }
      const responses = await post([MAIL], calls);
      const fetched = [
        ...(created.length > 0 ? (answerOf(responses, 'n').list as JmapEmail[]) : []),
        ...(updated.length > 0 ? (answerOf(responses, 'u').list as JmapEmail[]) : []),
      ];
      for (const email of fetched.map(toCached)) {
        cache.set(email.id, email);
      }
    } catch (error) {
      if (error instanceof UnavailableError || error instanceof AuthError) {
        throw error;
      }
      // Too many at once (a large conversation, a lot of mail): by parts, as the server's limits allow.
      const fetched = await getEmails([...created, ...updated]);
      for (const email of fetched) {
        cache.set(email.id, email);
      }
      const fresh = new Set(created);
      await loadThreads(
        fetched.filter((e) => fresh.has(e.id)).map((e) => e.threadId),
        true,
      );
    }
  }

  const labelIdSet = () => new Set(mailboxes.filter(isLabel).map((m) => m.id));

  /**
   * Messages as the app shows them, kept while neither they nor the mailboxes change: the app gets
   * the same objects for what did not change, and skips them (diff, lists).
   */
  const shown = new Map<string, { from: Cached; version: number; email: Email }>();
  let labelIds = { version: -1, ids: new Set<string>() };
  function emailOf(cached: Cached): Email {
    const memo = shown.get(cached.id);
    if (memo && memo.from === cached && memo.version === mailboxesVersion) {
      return memo.email;
    }
    if (labelIds.version !== mailboxesVersion) {
      labelIds = { version: mailboxesVersion, ids: labelIdSet() };
    }
    const email = toEmail(cached, labelIds.ids);
    shown.set(cached.id, { from: cached, version: mailboxesVersion, email });
    return email;
  }

  function toEmail(e: Cached, labelIds: Set<string>): Email {
    const roles = new Set(Object.keys(e.mailboxIds).map((id) => mailboxes.find((m) => m.id === id)?.role));
    const personal = roleMailbox('personal');
    // A draft thrown away or kept personal keeps its $draft keyword: where it sits comes first.
    const folder: StorageFolder = roles.has(ROLES.trash)
      ? 'trash'
      : personal && e.mailboxIds[personal]
        ? 'personal'
        : e.keywords.$draft
          ? 'drafts'
          : (FOLDER_PRIORITY.find((f) => roles.has(ROLES[f])) ?? 'archive');
    const attachments: Attachment[] = e.attachments.map((a) => ({
      name: a.name ?? 'attachment',
      size: a.size,
      type: a.type,
      blobId: a.blobId ?? undefined,
      inline: Boolean(a.cid) && a.disposition !== 'attachment' && a.type.startsWith('image/'),
    }));
    return {
      id: e.id,
      size: e.size,
      threadId: e.threadId,
      folder,
      from: e.from?.[0] ? toContact(e.from[0]) : { name: '', email: '' },
      to: (e.to ?? []).map(toContact),
      cc: e.cc?.length ? e.cc.map(toContact) : undefined,
      bcc: e.bcc?.length ? e.bcc.map(toContact) : undefined,
      replyTo: e.replyTo?.length ? e.replyTo.map(toContact) : undefined,
      subject: e.subject ?? '',
      preview: e.preview ?? '',
      hasHtml: e.hasHtml,
      date: e.receivedAt,
      category: categoryIn(e.keywords),
      read: Boolean(e.keywords.$seen),
      starred: Boolean(e.keywords.$flagged),
      answered: Boolean(e.keywords.$answered),
      forwarded: Boolean(e.keywords.$forwarded),
      labels: Object.keys(e.mailboxIds).filter((id) => labelIds.has(id)),
      attachments: attachments.length > 0 ? attachments : undefined,
      messageId: e.messageId?.[0],
      references: e.references ?? undefined,
      headers: headersOf(e),
      scheduled: held.get(e.id)?.sendAt,
    };
  }

  /**
   * Sorts the inbox messages not sorted yet into tabs (categories.ts), and keeps
   * the result on the server as keywords: the existing mail once, then what
   * arrives. Batch by batch; runs once at a time, in the background.
   */
  let sorting: Promise<void> | null = null;
  function sortInbox() {
    const inbox = roleMailbox('inbox');
    if (!inbox || sorting) {
      return;
    }
    sorting = (async () => {
      for (;;) {
        const [, found] = await request(
          [MAIL],
          [
            [
              'Email/query',
              { accountId, filter: { inMailbox: inbox, notKeyword: SORTED_KEYWORD }, limit: SORT_BATCH },
              'q',
            ],
            [
              'Email/get',
              {
                accountId,
                '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
                properties: ['from', 'subject', 'header:List-Unsubscribe:asRaw', 'header:Precedence:asText'],
              },
              'g',
            ],
          ],
        );
        const list = found.list as JmapEmail[];
        if (list.length === 0) {
          return;
        }
        const update: Args = {};
        for (const e of list) {
          const category = sortOnArrival({
            from: e.from?.[0] ? toContact(e.from[0]) : { name: '', email: '' },
            subject: e.subject ?? '',
            headers: headersOf(e),
          });
          update[e.id] = {
            [`keywords/${SORTED_KEYWORD}`]: true,
            ...(category !== 'primary' && { [`keywords/${CATEGORY_KEYWORDS[category]}`]: true }),
          };
        }
        await request([MAIL], [['Email/set', { accountId, update }, 's']]);
        if (list.length < SORT_BATCH) {
          return;
        }
      }
    })()
      .catch((error) => console.warn('Sorting the inbox failed', error))
      .finally(() => {
        sorting = null;
      });
  }

  /** Bumped when the cache starts over. */
  let generation = 0;

  /** The current state: changes are asked from there; messages are loaded by pages. */
  async function startOver() {
    const [current] = await request([MAIL], [['Email/get', { accountId, ids: [] }, 's']]);
    cache.clear();
    shown.clear();
    emailState = current.state as string;
  }

  /** The messages held back for later, by email id: their submission, and when it goes. */
  let held = new Map<string, { submission: string; sendAt: string }>();

  async function loadHeld() {
    if (!maxDelayedSend) {
      return;
    }
    try {
      const [, found] = await request(
        [MAIL, SUBMISSION],
        [
          ['EmailSubmission/query', { accountId, filter: { undoStatus: 'pending' } }, 'q'],
          [
            'EmailSubmission/get',
            {
              accountId,
              '#ids': { resultOf: 'q', name: 'EmailSubmission/query', path: '/ids' },
              properties: ['id', 'emailId', 'sendAt'],
            },
            'g',
          ],
        ],
      );
      const now = new Date().toISOString();
      held = new Map(
        (found.list as { id: string; emailId: string; sendAt: string }[])
          // A message sent right away is pending for a moment too.
          .filter((s) => s.sendAt > now)
          .map((s) => [s.emailId, { submission: s.id, sendAt: s.sendAt }]),
      );
    } catch (error) {
      console.warn('Scheduled messages unavailable', error);
    }
  }

  /**
   * One load at a time: they share the cache and the state changes are asked from. One asked while
   * another runs waits for it, then runs once for all those asked meanwhile (the one running may
   * have read the server before the change that asked for another).
   */
  let loading: Promise<Mailbox> | null = null;
  let loadAgain: Promise<Mailbox> | null = null;
  function load(): Promise<Mailbox> {
    if (!loading) {
      loading = loadOnce().finally(() => {
        loading = null;
      });
      return loading;
    }
    loadAgain ??= loading
      .catch(() => undefined)
      .then(() => {
        loadAgain = null;
        return load();
      });
    return loadAgain;
  }

  async function loadOnce(): Promise<Mailbox> {
    await Promise.all([mailboxState === null ? loadMailboxes() : undefined, loadHeld()]);
    if (emailState === null) {
      await startOver();
    } else if (!(await loadChanges())) {
      await startOver();
      generation++;
    }
    // Its changes come back through the push like any other: the next load shows them.
    sortInbox();

    const labelMailboxes = mailboxes.filter(isLabel);
    const emails = [...cache.values()].map(emailOf);
    const labels: Label[] = labelMailboxes
      .map((m) => {
        const hue = Number(m.metadata?.[APP_NAMESPACE]?.hue);
        return { id: m.id, name: m.name, hue: Number.isFinite(hue) ? hue : hueOf(m.name) };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    const sendAs = identities.map((i) => ({ name: i.name, email: i.email, signature: i.signature }));
    return {
      emails,
      labels,
      me,
      identities: sendAs.length > 0 ? sendAs : [{ ...me, signature: '' }],
      accounts,
      accountId,
      generation,
    };
  }

  /**
   * A page of a list in one request (RFC 8620 §3.7 back-references): the conversations' newest
   * matching messages (every matching message when rows are messages), their threads, and every
   * message of those threads.
   */
  async function page(query: ListQuery, start: PageStart | null, size: number): Promise<Page> {
    const filter = filterOf(query);
    if (!filter) {
      return { emails: [], hits: [], more: false };
    }
    const ask = (at: Args) =>
      post(
        [MAIL],
        [
          [
            'Email/query',
            // One more than asked: whether there is a next page.
            {
              accountId,
              filter,
              sort: NEWEST_FIRST,
              collapseThreads: query.conversations,
              limit: size + 1,
              ...at,
            },
            'q',
          ],
          ['Email/get', { accountId, '#ids': ref('q', 'Email/query', '/ids'), properties: ['threadId'] }, 'h'],
          ['Thread/get', { accountId, '#ids': ref('h', 'Email/get', '/list/*/threadId') }, 't'],
          [
            'Email/get',
            { accountId, '#ids': ref('t', 'Thread/get', '/list/*/emailIds'), properties: EMAIL_PROPERTIES },
            'e',
          ],
        ],
      );
    let responses: Invocation[];
    let result: Args;
    try {
      responses = await ask(start ? { anchor: start.after, anchorOffset: 1 } : { position: 0 });
      result = answerOf(responses, 'q');
    } catch (error) {
      // The last message of the previous page is gone meanwhile: its position stands in.
      if (!start || (error as { type?: string }).type !== 'anchorNotFound') {
        throw error;
      }
      responses = await ask({ position: start.position });
      result = answerOf(responses, 'q');
    }
    const found = result.ids as string[];
    const hitIds = found.slice(0, size);
    const threadOf = new Map(
      (answerOf(responses, 'h').list as { id: string; threadId: string }[]).map((e) => [e.id, e.threadId]),
    );
    const wanted = new Set(hitIds.map((id) => threadOf.get(id)));
    const threads = (answerOf(responses, 't').list as { id: string; emailIds: string[] }[]).filter((t) =>
      wanted.has(t.id),
    );
    let ids = threads.flatMap((t) => t.emailIds);
    try {
      for (const email of (answerOf(responses, 'e').list as JmapEmail[]).map(toCached)) {
        cache.set(email.id, email);
      }
    } catch {
      // Too many messages for one call (long conversations): by parts, as the server's limits allow.
      ids = await loadThreads([...wanted].filter((id): id is string => Boolean(id)));
    }
    const known = (list: string[]) =>
      list.flatMap((id) => {
        const cached = cache.get(id);
        return cached ? [emailOf(cached)] : [];
      });
    return { emails: known(ids), hits: known(hitIds), more: found.length > size };
  }

  /** Rows in a query, the server counts them: conversations, or messages. */
  const rowsIn = (filter: Args, conversations: boolean): Invocation => [
    'Email/query',
    { accountId, filter, collapseThreads: conversations, calculateTotal: true, limit: 0 },
    'n',
  ];
  const unreadIn = (filter: Args, conversations: boolean) =>
    rowsIn({ operator: 'AND', conditions: [filter, { notKeyword: '$seen' }] }, conversations);

  async function counts(rules: SenderRules, tabs: boolean, listQuery: ListQuery): Promise<Counts> {
    const { conversations } = listQuery;
    const inbox = roleMailbox('inbox');
    const perTab = tabs && inbox ? CATEGORIES.map(({ id }) => id) : [];
    // A list that can't match anything (an unknown label) is counted empty, without asking.
    const listFilter = filterOf(listQuery);
    const [boxes, ...totals] = await request(
      [MAIL],
      [
        ['Mailbox/get', { accountId, properties: ['role', 'unreadThreads', 'unreadEmails', 'totalEmails'] }, 'm'],
        ...perTab.map((id) =>
          unreadIn({ operator: 'AND', conditions: [{ inMailbox: inbox }, categoryFilter(id, rules)] }, conversations),
        ),
        ...(listFilter ? [rowsIn(listFilter, conversations), unreadIn(listFilter, conversations)] : []),
      ],
    );
    const total = (i: number) => (totals[i]?.total as number | undefined) ?? 0;
    const categories = Object.fromEntries(CATEGORIES.map(({ id }) => [id, 0])) as Record<Category, number>;
    perTab.forEach((id, i) => {
      categories[id] = total(i);
    });

    const mailboxList = boxes.list as {
      id: string;
      role: string | null;
      unreadThreads: number;
      unreadEmails: number;
      totalEmails: number;
    }[];
    const unreadRows = (m: (typeof mailboxList)[number] | undefined) =>
      (conversations ? m?.unreadThreads : m?.unreadEmails) ?? 0;
    const byRole = (folder: keyof typeof ROLES) => mailboxList.find((m) => m.role === ROLES[folder]);
    const views: Counts['views'] = {
      inbox: perTab.length > 0 ? categories.primary : unreadRows(byRole('inbox')),
      drafts: byRole('drafts')?.totalEmails ?? 0,
      spam: unreadRows(byRole('spam')),
    };
    const labelIds = labelIdSet();
    for (const m of mailboxList) {
      if (labelIds.has(m.id)) {
        views[`label:${m.id}`] = unreadRows(m);
      }
    }

    const list = listFilter
      ? { total: total(perTab.length), unread: total(perTab.length + 1) }
      : { total: 0, unread: 0 };
    return { views, categories, list };
  }

  /**
   * An update as a JMAP patch (RFC 8620 §5.3): only the keywords and mailboxes it changes, so what
   * another client changed meanwhile stays.
   */
  function jmapPatch(patch: EmailPatch): Args {
    const update: Args = {};
    if (patch.read !== undefined) {
      update['keywords/$seen'] = patch.read || null;
    }
    if (patch.starred !== undefined) {
      update['keywords/$flagged'] = patch.starred || null;
    }
    if (patch.answered !== undefined) {
      update['keywords/$answered'] = patch.answered || null;
    }
    if (patch.forwarded !== undefined) {
      update['keywords/$forwarded'] = patch.forwarded || null;
    }
    if (patch.folder?.to === 'personal') {
      const personal = roleMailbox('personal');
      if (!personal) {
        throw new Error('No mailbox for personal');
      }
      // Alone in it: a label is a folder too, which a delegate may open.
      update.mailboxIds = { [personal]: true };
      return update;
    }
    if (patch.folder) {
      const from = roleMailbox(patch.folder.from);
      const to = roleMailbox(patch.folder.to);
      if (!to) {
        throw new Error(`No mailbox for ${patch.folder.to}`);
      }
      if (from && from !== to) {
        update[`mailboxIds/${from}`] = null;
      }
      update[`mailboxIds/${to}`] = true;
    }
    for (const id of patch.labels?.add ?? []) {
      update[`mailboxIds/${id}`] = true;
    }
    for (const id of patch.labels?.remove ?? []) {
      update[`mailboxIds/${id}`] = null;
    }
    return update;
  }

  /** A draft or a message to send, as a JMAP Email (always created as a draft first). */
  async function toJmap(email: Email): Promise<Args> {
    const drafts = roleMailbox('drafts');
    if (!drafts) {
      throw new Error('No drafts mailbox');
    }
    const attachments = [];
    for (const a of email.attachments ?? []) {
      // One kept on the server, or a file picked in the composer.
      const blob = a.blobId ? { blobId: a.blobId, type: a.type } : a.file ? await upload(a.file) : null;
      if (blob) {
        attachments.push({ blobId: blob.blobId, type: blob.type, name: a.name, disposition: 'attachment' });
      }
    }
    const references = email.references ?? [];
    return {
      mailboxIds: { [drafts]: true },
      keywords: { $draft: true, $seen: true },
      from: [toAddress(identityOf(email.from) ?? me)],
      // Empty headers are left out: Stalwart rejects null or empty address lists.
      ...(email.to.length > 0 && { to: email.to.map(toAddress) }),
      ...(email.cc?.length && { cc: email.cc.map(toAddress) }),
      // In the sender's own copy only: the submission reads it for the envelope, then strips the header.
      ...(email.bcc?.length && { bcc: email.bcc.map(toAddress) }),
      subject: email.subject,
      ...(references.length > 0 && { inReplyTo: [references[references.length - 1]], references }),
      // Formatted: HTML, and its plain text version for mail clients that show no HTML.
      bodyValues: { body: { value: email.body }, ...(email.html !== undefined && { html: { value: email.html } }) },
      textBody: [{ partId: 'body', type: 'text/plain' }],
      ...(email.html !== undefined && { htmlBody: [{ partId: 'html', type: 'text/html' }] }),
      attachments,
    };
  }

  /**
   * Updates and deletions of messages, as many per call as the server allows (maxObjectsInSet) and
   * calls per request (maxCallsInRequest). Each message refused is told apart: the others go
   * through. Returns the ids refused; one already gone counts as deleted.
   */
  async function setEach(update: Args, destroy: string[], init: RequestInit = {}): Promise<string[]> {
    const objects: ({ id: string; patch: Args } | { id: string; patch: null })[] = [
      ...Object.entries(update).map(([id, patch]) => ({ id, patch: patch as Args })),
      ...destroy.map((id) => ({ id, patch: null })),
    ];
    const calls = chunks(objects, session.maxObjectsInSet).map(
      (chunk, i): Invocation => [
        'Email/set',
        {
          accountId,
          update: Object.fromEntries(chunk.flatMap((o) => (o.patch ? [[o.id, o.patch]] : []))),
          destroy: chunk.flatMap((o) => (o.patch ? [] : [o.id])),
        },
        `s${i}`,
      ],
    );
    const refused: string[] = [];
    for (const batch of chunks(calls, session.maxCallsInRequest)) {
      for (const [name, args] of await post([MAIL], batch, init)) {
        if (name === 'error') {
          throw Object.assign(new Error(`JMAP error: ${JSON.stringify(args)}`), { type: args.type });
        }
        refused.push(...Object.keys((args.notUpdated as Args | null) ?? {}));
        for (const [id, why] of Object.entries((args.notDestroyed as Record<string, { type: string }> | null) ?? {})) {
          if (why.type !== 'notFound') {
            refused.push(id);
          }
        }
      }
    }
    return refused;
  }

  async function push(changes: Change[], { keepalive = false }: PushOptions = {}) {
    const update: Args = {};
    const destroy: string[] = [];
    const create: Args = {};
    const submissions: Args = {};
    const afterSend: Args = {};
    let created: Record<string, string> = {};

    for (const [i, change] of changes.entries()) {
      if (change.type === 'destroy') {
        destroy.push(change.id);
      } else if (change.type === 'update') {
        update[change.email.id] = jmapPatch(patchOf(change.before, change.email));
      } else {
        const key = `new${i}`;
        create[key] = await toJmap(change.email);
        if (change.email.folder === 'sent') {
          // Sent from the drafts mailbox, then moved to "sent" once accepted by the server.
          const { email } = change;
          const identity = identityOf(email.from);
          submissions[`send${i}`] = {
            emailId: `#${key}`,
            identityId: identity?.id ?? '',
            // Held back until then (RFC 4865 FUTURERELEASE): an envelope given names every recipient.
            ...(email.scheduled && {
              envelope: {
                mailFrom: { email: identity?.email ?? me.email, parameters: { HOLDUNTIL: email.scheduled } },
                rcptTo: [...email.to, ...(email.cc ?? []), ...(email.bcc ?? [])].map((c) => ({ email: c.email })),
              },
            }),
          };
          afterSend[`#send${i}`] = {
            [`mailboxIds/${roleMailbox('drafts')}`]: null,
            [`mailboxIds/${roleMailbox('sent')}`]: true,
            'keywords/$draft': null,
          };
        }
      }
    }

    // New messages and their sending in one request: the submission names the message created.
    if (Object.keys(create).length > 0) {
      const calls: Invocation[] = [['Email/set', { accountId, create }, 'e']];
      if (Object.keys(submissions).length > 0) {
        calls.push(['EmailSubmission/set', { accountId, create: submissions, onSuccessUpdateEmail: afterSend }, 's']);
      }
      const [result] = await request([MAIL, SUBMISSION], calls, { keepalive });
      const made = (result.created ?? {}) as Record<string, { id: string }>;
      created = Object.fromEntries(
        changes.flatMap((change, i) =>
          change.type === 'create' && made[`new${i}`] ? [[change.email.id, made[`new${i}`].id]] : [],
        ),
      );
    }
    const refused = await setEach(update, destroy, { keepalive });
    if (refused.length > 0) {
      throw new PartlyRefusedError(refused);
    }
    return created;
  }

  /** See MailSource.bulk: the list's messages found by pages, then changed by as many as the server takes. */
  async function bulk(target: ListQuery | string[], patch: EmailPatch | null): Promise<string[]> {
    let ids: string[];
    if (Array.isArray(target)) {
      ids = target;
    } else {
      const filter = filterOf(target);
      if (!filter) {
        return [];
      }
      ids = await queryAll('Email/query', [MAIL], { accountId, filter });
    }
    if (ids.length === 0) {
      return [];
    }
    const change = (some: string[]) =>
      patch === null ? setEach({}, some) : setEach(Object.fromEntries(some.map((id) => [id, jmapPatch(patch)])), []);
    // The messages the list holds are changed at the same moment, one by one: the server turns down
    // those it is changing already ("another process modified this message"). The same change is
    // asked again for them, a little later.
    let refused = await change(ids);
    for (let tries = 0; refused.length > 0 && tries < 4; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** tries));
      refused = await change(refused);
    }
    const kept = new Set(refused);
    const changed = ids.filter((id) => !kept.has(id));
    if (refused.length > 0) {
      throw new PartlyRefusedError(refused, changed);
    }
    return changed;
  }

  /** Stops a message held back, and puts it back in Drafts. */
  async function cancelHeld(email: Email) {
    const submission = held.get(email.id)?.submission;
    if (!submission) {
      throw new Error(`${email.id} is not held back`);
    }
    await request(
      [MAIL, SUBMISSION],
      [
        [
          'EmailSubmission/set',
          {
            accountId,
            update: { [submission]: { undoStatus: 'canceled' } },
            onSuccessUpdateEmail: {
              [submission]: {
                [`mailboxIds/${roleMailbox('sent')}`]: null,
                [`mailboxIds/${roleMailbox('drafts')}`]: true,
                'keywords/$draft': true,
              },
            },
          },
          's',
        ],
      ],
    );
    held.delete(email.id);
  }

  async function createLabel(name: string, hue: number): Promise<Label> {
    const label = { name, ...(hasMetadata && { metadata: { [APP_NAMESPACE]: { hue: String(hue) } } }) };
    const [result] = await request(
      [MAIL, ...(hasMetadata ? [METADATA] : [])],
      [['Mailbox/set', { accountId, create: { label } }, 'c']],
    );
    const { id } = (result.created as Record<string, { id: string }>).label;
    mailboxes.push({ id, name, role: null });
    mailboxesVersion++;
    return { id, name, hue };
  }

  /**
   * Whether a state change (RFC 8620 §7.1) is news for the mail: messages or mailboxes of this
   * account in another state than the one last loaded (not the calendars or the address book), or
   * of another mail account (its unread count in the sidebar). When it can't be read, it is.
   */
  function concernsMail(event: string): boolean {
    const data = event
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');
    try {
      const { changed } = JSON.parse(data) as { changed?: Record<string, Record<string, string>> };
      return Object.entries(changed ?? {}).some(([account, types]) => {
        if (account !== accountId) {
          return mailAccounts.some((a) => a.id === account) && ('Email' in types || 'Mailbox' in types);
        }
        return (
          (types.Email !== undefined && types.Email !== emailState) ||
          (types.Mailbox !== undefined && types.Mailbox !== mailboxState)
        );
      });
    } catch {
      return true;
    }
  }

  /**
   * Server-sent events (RFC 8620 §7.3), read with fetch since EventSource can't send a token. The
   * connection is watched: the server pings every 30 s, so a stream silent for twice as long is
   * taken as dead (a proxy or the network dropped it without saying) and opened again. Reconnecting
   * waits longer after each failure, and calls back once connected: changes made while it was down
   * were never told.
   */
  function subscribe(onChange: () => void): () => void {
    let stopped = false;
    let controller = new AbortController();
    let retry: number | undefined;
    let watchdog: number | undefined;
    let failures = 0;
    let connectedBefore = false;
    const url = session.eventSourceUrl
      .replace('{types}', '*')
      .replace('{closeafter}', 'no')
      .replace('{ping}', String(PING_SECONDS));

    const connect = async () => {
      window.clearTimeout(retry);
      retry = undefined;
      controller = new AbortController();
      const { signal } = controller;
      const watch = () => {
        window.clearTimeout(watchdog);
        watchdog = window.setTimeout(() => controller.abort(), 2 * PING_SECONDS * 1000 + 5000);
      };
      try {
        watch();
        const res = await authFetch(url, { headers: { accept: 'text/event-stream' }, signal });
        if (!res.ok || !res.body) {
          throw new Error(`Event source: ${res.status}`);
        }
        failures = 0;
        if (connectedBefore) {
          onChange();
        }
        connectedBefore = true;
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) {
            break;
          }
          // Anything, a ping included, shows the stream is alive.
          watch();
          buffer += value.replaceAll('\r', '');
          let end = buffer.indexOf('\n\n');
          while (end !== -1) {
            const event = buffer.slice(0, end);
            if (/^event:\s*state$/m.test(event) && concernsMail(event)) {
              onChange();
            }
            buffer = buffer.slice(end + 2);
            end = buffer.indexOf('\n\n');
          }
        }
      } catch {
        // Network error, silence or abort: tried again below unless unsubscribed.
      }
      window.clearTimeout(watchdog);
      if (stopped) {
        return;
      }
      failures++;
      // A second, doubling up to a minute, with some jitter: tabs cut off together don't come back together.
      const delay = Math.min(1000 * 2 ** (failures - 1), 60_000) + Math.random() * 1000;
      retry = window.setTimeout(connect, delay);
    };
    connect();

    // Back online: no need to wait for the next try.
    const reconnect = () => {
      if (retry !== undefined) {
        connect();
      }
    };
    window.addEventListener('online', reconnect);

    return () => {
      stopped = true;
      controller.abort();
      window.clearTimeout(retry);
      window.clearTimeout(watchdog);
      window.removeEventListener('online', reconnect);
    };
  }

  /** Each part fails on its own: the panel still shows what could be read. */
  async function account(): Promise<AccountDetails> {
    const [info, storage] = await Promise.all([
      auth.userInfo().catch((error) => {
        console.warn('Account role unavailable', error);
        return { admin: false };
      }),
      hasQuota
        ? // The person's own storage, whichever mailbox is open. The mail server lists only the
          // quotas of the capabilities named in the request: the mail's, here.
          request([QUOTA, MAIL], [['Quota/get', { accountId: ownId }, 'q']])
            .then(([result]) => storageOf(result.list as JmapQuota[]))
            .catch((error) => {
              console.warn('Storage quota unavailable', error);
              return null;
            })
        : null,
    ]);
    return { admin: info.admin, shared, storage, manageUrl: ACCOUNT_URL };
  }

  const backend = backendOf(authFetch);
  // The person's own address book.
  const ownContactsId: string | undefined = raw.primaryAccounts[CONTACTS];

  const setSignature = async (identity: Contact, signature: string) => {
    const found = identities.find((i) => sameAddress(i, identity));
    if (!found) {
      throw new Error(`No identity ${identity.email}`);
    }
    // A delegated mailbox's identities are the person's own (loadMailboxes).
    const account = delegated ? ownId : accountId;
    await request(
      [MAIL, SUBMISSION],
      [['Identity/set', { accountId: account, update: { [found.id]: { textSignature: signature } } }, 's']],
    );
    found.signature = signature;
  };

  const { vacation, filters } = sieveApis(jmap, ownId);

  return {
    timu: createTimuApi(authFetch),
    exportPersonal,
    setSignature,
    vacation,
    // Filters sort the person's own mail, with its labels: offered from their own mailbox only.
    filters: accountId === ownId ? filters : undefined,
    admin: adminApi(backend),
    personal: personalApi(backend),
    calendars: calendarApi(jmap, { me: () => me, roleMailbox, identityOf }),
    contacts: ownContactsId ? contactsApi(jmap, backend, ownContactsId) : undefined,
    scheduling: maxDelayedSend > 0 && !delegated ? { maxDelay: maxDelayedSend, cancel: cancelHeld } : undefined,
    load,
    push,
    bulk,
    forget: (ids: string[]) => {
      for (const id of ids) {
        cache.delete(id);
        shown.delete(id);
      }
    },
    createLabel,
    subscribe,
    page,
    counts,
    openAccount: (id) => connectJmap(auth, id),
    texts,
    html,
    image,
    original,
    unsubscribeOptions,
    unsubscribe,
    download,
    upload: jmap.uploadWithProgress,
    limits,
    account,
    signOut: auth.signOut,
  };
}
