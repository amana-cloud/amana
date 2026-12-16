import { connectCalendar } from '../calendar/calendar';
import { formatSize, t } from '../i18n';
import { apiOrigin, connectApi } from '../shared/api';
import type { Session } from '../shared/auth';
import { watchEvents } from '../shared/events';
import {
  type Address,
  type Attachment,
  collectContacts,
  fullBody,
  type Outgoing,
  type Source,
  sameAddress,
  type Unsubscribe,
  unsubscribeFrom,
} from './compose';
import { htmlToText, rasterType } from './html';
import { openFile } from './openFile';

const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';
const METADATA = 'urn:ietf:params:jmap:metadata';
/** Where the web app keeps its own mailbox details (a label's color, the personal folder). */
const APP_NAMESPACE = 'app.amana';
const AUTHENTICATION_RESULTS = 'header:Authentication-Results:asText:all';
const UNSUBSCRIBE_URLS = 'header:List-Unsubscribe:asURLs';
const UNSUBSCRIBE_POST = 'header:List-Unsubscribe-Post:asText';

type Identity = Address & { id: string; textSignature?: string | null };
export type Account = { id: string; email: string; personal: boolean };
export type Role = 'inbox' | 'drafts' | 'sent' | 'archive' | 'junk' | 'trash' | 'personal';
/** A label: a mailbox without a role, which messages are in on top of their folder. */
export type Label = { id: string; name: string; hue: number };
export type Folder = { id: string; role: Role; name: string; unread: number };
export type Summary = {
  id: string;
  threadId: string;
  subject: string;
  preview: string;
  keywords: Record<string, boolean>;
  mailboxIds: Record<string, boolean>;
  from: Address[] | null;
  to: Address[] | null;
  receivedAt: string;
  hasAttachment: boolean;
};
type Message = Summary & {
  cc: Address[] | null;
  bcc: Address[] | null;
  replyTo: Address[] | null;
  messageId: string[] | null;
  inReplyTo: string[] | null;
  references: string[] | null;
  textBody: Part[];
  htmlBody: Part[];
  bodyValues: Record<string, { value: string }>;
  attachments: Part[];
  [AUTHENTICATION_RESULTS]: string[] | null;
  [UNSUBSCRIBE_URLS]?: string[] | null;
  [UNSUBSCRIBE_POST]?: string | null;
};
type Part = Attachment & { partId: string | null; disposition: string | null; cid: string | null };
/** An image the HTML refers to by `cid:`, to download when the message shows. */
export type InlinePart = { cid: string; blobId: string; type: string };
export type OpenMessage = Omit<Message, 'attachments'> &
  Source & {
    attachments: Attachment[];
    /** The HTML version, with any plain text part between, or null when the message has none. */
    html: string | null;
    inline: InlinePart[];
    /** The receiving server found the sender's domain forged (DMARC or SPF failed). */
    unverified: boolean;
    /** How to leave the mailing list it came from, when it is from one. */
    unsubscribe: Unsubscribe | null;
  };
export type Page = { list: Conversation[]; more: boolean; next: number };
type Call = [string, Record<string, unknown>, string];
type SetResult = {
  created?: Record<string, { id: string }>;
  notCreated?: Record<string, { type: string; description?: string }>;
  notUpdated?: Record<string, { type: string }>;
  notDestroyed?: Record<string, { type: string }>;
};

/** The server answered and refused: nothing was sent, so trying again is safe. */
export class Refused extends Error {}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);

/**
 * Whether DMARC or SPF failed in the Authentication-Results the receiving server recorded. Only
 * the topmost header counts: any below came with the message, and a sender writes what it likes.
 */
function failedAuthentication(results: readonly string[] | null | undefined) {
  const ours = results?.[0];
  return !!ours && /\b(dmarc|spf)\s*=\s*fail\b/i.test(ours);
}

/** A downloaded image as a data URL of the given raster type: the message frame loads nothing else. */
async function dataUrl(blob: Blob, type: string) {
  const read = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error(t.unreadableImage));
    reader.readAsDataURL(blob);
  });
  return `data:${type};base64,${read.slice(read.indexOf(',') + 1)}`;
}

const ROLES: Role[] = ['inbox', 'drafts', 'sent', 'archive', 'personal', 'junk', 'trash'];

/** A label's color when the web app set none: the same as its own, from the name. */
function hueOf(value: string) {
  let hash = 0;
  for (const char of value) {
    hash = (hash * 31 + char.charCodeAt(0)) % 360;
  }
  return hash;
}
const PAGE = 30;
const summaryFields = [
  'id',
  'threadId',
  'subject',
  'from',
  'to',
  'receivedAt',
  'preview',
  'keywords',
  'mailboxIds',
  'hasAttachment',
];

/** What a list shows: a folder, a label, the starred messages, a category of the inbox. */
export type View = {
  key: string;
  name: string;
  filter: Record<string, unknown>;
  /** One row per conversation; off for drafts, each its own message. */
  collapse: boolean;
  /** The folder the messages are filed in, when the view is one: moves start from it. */
  folder: Folder | null;
  /** Whether a loaded message belongs in the view: the search in loaded messages keeps to it. */
  holds: (m: Summary) => boolean;
};

/** A row of a list: a conversation, with what it shows of its messages. */
export type Conversation = {
  /** The newest message the view matched: the row's date, subject and preview. */
  latest: Summary;
  /** Every message of the conversation the view shows, oldest first. */
  messages: Summary[];
  /** Those filed in the view's folder: what moving the row moves. */
  filed: string[];
  unread: boolean;
  flagged: boolean;
  hasAttachment: boolean;
  answered: boolean;
  forwarded: boolean;
};

/** Messages in the trash or the junk folder show in a conversation only when that folder is open. */
let hiddenFolders: string[] = [];
export function visibleIn(m: Summary, view: View) {
  return !hiddenFolders.some((id) => m.mailboxIds[id] && view.folder?.id !== id);
}

export function conversation(latest: Summary, messages: Summary[], view: View): Conversation {
  const sorted = [...messages].sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  const folder = view.folder;
  const inView = folder ? sorted.filter((m) => m.mailboxIds[folder.id]) : sorted;
  return {
    latest,
    messages: sorted,
    filed: inView.map((m) => m.id),
    unread: inView.some((m) => !m.keywords.$seen && !m.keywords.$draft),
    flagged: sorted.some((m) => m.keywords.$flagged),
    hasAttachment: sorted.some((m) => m.hasAttachment),
    answered: sorted.some((m) => m.keywords.$answered),
    forwarded: sorted.some((m) => m.keywords.$forwarded),
  };
}

const fullFields = [
  'id',
  'threadId',
  'subject',
  'from',
  'to',
  'receivedAt',
  'preview',
  'keywords',
  'mailboxIds',
  'hasAttachment',
  'cc',
  'bcc',
  'replyTo',
  'messageId',
  'inReplyTo',
  'references',
  'textBody',
  'htmlBody',
  'bodyValues',
  'attachments',
  AUTHENTICATION_RESULTS,
  UNSUBSCRIBE_URLS,
  UNSUBSCRIBE_POST,
];

/** A message as the reader shows it: its text, its HTML, its files and inline images. */
function opened(message: Message): OpenMessage {
  const value = (p: Part) => (p.partId && message.bodyValues[p.partId]?.value) || '';
  const parts = message.textBody.length ? message.textBody : message.htmlBody;
  const body = parts
    .map((p) => (p.type === 'text/html' ? htmlToText(value(p)) : value(p)))
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // Inline images referenced by the HTML are part of the body, not files to open.
  const attachments = (message.attachments ?? [])
    .filter((a) => a.disposition === 'attachment' || !a.cid)
    .map(({ blobId, name, type, size }) => ({ blobId, name, type, size }));
  // A mixed message can interleave plain text parts with the HTML ones.
  const html = message.htmlBody.some((p) => p.type === 'text/html')
    ? message.htmlBody
        .filter((p) => p.type === 'text/html' || p.type === 'text/plain')
        .map((p) => (p.type === 'text/html' ? value(p) : `<pre>${escapeHtml(value(p))}</pre>`))
        .join('\n')
    : null;
  // Only the raster images the HTML refers to: any other part could be a document of its own.
  const inline = new Map<string, InlinePart>();
  for (const p of [...message.htmlBody, ...(message.attachments ?? [])]) {
    const cid = p.cid?.replace(/^<|>$/g, '');
    const type = rasterType(p.type);
    if (html && cid && p.blobId && type && html.includes(`cid:${cid}`)) {
      inline.set(cid, { cid, blobId: p.blobId, type });
    }
  }
  return {
    ...message,
    body,
    attachments,
    html,
    inline: [...inline.values()],
    unverified: failedAuthentication(message[AUTHENTICATION_RESULTS]),
    unsubscribe: unsubscribeFrom(message[UNSUBSCRIBE_URLS], message[UNSUBSCRIBE_POST]),
  };
}

export async function connectMail(session: Session) {
  const send = connectApi(session, t.mailServer);
  /** The calendar, connected the first time a message invites the person to something. */
  let calendar: ReturnType<typeof connectCalendar> | undefined;

  const raw: {
    primaryAccounts: Record<string, string>;
    apiUrl: string;
    downloadUrl: string;
    uploadUrl: string;
    eventSourceUrl: string;
    capabilities: Record<string, { maxSizeUpload?: number }>;
    accounts: Record<string, { name: string; accountCapabilities: Record<string, unknown> }>;
  } = await (await send('/jmap/session')).json();
  const accounts: Account[] = Object.entries(raw.accounts)
    .filter(
      ([id, a]) =>
        MAIL in a.accountCapabilities && (id === raw.primaryAccounts[MAIL] || SUBMISSION in a.accountCapabilities),
    )
    .map(([id, a]) => ({ id, email: a.name, personal: id === raw.primaryAccounts[MAIL] }))
    .sort((a, b) => Number(b.personal) - Number(a.personal) || a.email.localeCompare(b.email));
  const path = new URL(raw.apiUrl, 'https://mail.invalid').pathname;
  if (!accounts.length || !['/jmap', '/jmap/'].includes(path)) {
    throw new Error(t.inboxNotFound);
  }

  /** Several method calls in one request, each answered in order; any error response throws. */
  async function batch(accountId: string, calls: [string, Record<string, unknown>][]) {
    const methodCalls: Call[] = calls.map(([name, args], i) => [name, { ...args, accountId }, String(i)]);
    const { methodResponses } = await (
      await send(path, {
        method: 'POST',
        body: JSON.stringify({ using: [CORE, MAIL, SUBMISSION, ...(hasMetadata ? [METADATA] : [])], methodCalls }),
      })
    ).json();
    return calls.map(([name], i) => {
      const [method, result] = methodResponses[i] ?? [];
      if (method !== name) {
        throw new Refused(t.operationRefused(result?.type ?? name));
      }
      return result;
    });
  }
  function downloadPath(accountId: string, a: { blobId: string; type: string; name: string | null }) {
    const url = raw.downloadUrl
      .replace('{accountId}', encodeURIComponent(accountId))
      .replace('{blobId}', encodeURIComponent(a.blobId))
      .replace('{type}', encodeURIComponent(a.type))
      .replace('{name}', encodeURIComponent(a.name || t.attachmentFile));
    const target = new URL(url, 'https://mail.invalid');
    return target.pathname + target.search;
  }
  /** The most a file may weigh, as the server says; 50 MB when it doesn't. */
  const maxUpload = raw.capabilities[CORE]?.maxSizeUpload ?? 50_000_000;
  const hasMetadata = METADATA in raw.capabilities;

  async function call<T>(accountId: string, name: string, args: Record<string, unknown> = {}) {
    return (await batch(accountId, [[name, args]]))[0] as T;
  }

  async function open(account: Account) {
    const [mailboxes, identities] = (await batch(account.id, [
      ['Mailbox/get', { properties: ['id', 'role', 'name', 'unreadEmails', ...(hasMetadata ? ['metadata'] : [])] }],
      ['Identity/get', {}],
    ])) as [
      {
        list: {
          id: string;
          role: string | null;
          name: string;
          unreadEmails: number;
          metadata?: Record<string, Record<string, string>>;
        }[];
      },
      { list: Identity[] },
    ];
    // The folder the person keeps private, marked by the web app: neither a role nor a label.
    const isPersonal = (m: (typeof mailboxes.list)[number]) => m.metadata?.[APP_NAMESPACE]?.personal === 'true';
    const folders: Folder[] = ROLES.flatMap((role) => {
      const found = mailboxes.list.find((f) => (role === 'personal' ? isPersonal(f) : f.role === role));
      return found
        ? [{ id: found.id, role, name: role === 'personal' ? found.name : t.folders[role], unread: found.unreadEmails }]
        : [];
    });
    const roles = new Set<string>(ROLES);
    const labels: Label[] = mailboxes.list
      .filter((m) => !isPersonal(m) && (!m.role || !roles.has(m.role)))
      .map((m) => {
        const hue = Number(m.metadata?.[APP_NAMESPACE]?.hue);
        return {
          id: m.id,
          name: m.name,
          hue: Number.isFinite(hue) && m.metadata?.[APP_NAMESPACE]?.hue ? hue : hueOf(m.name),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    const folder = (role: Role) => folders.find((f) => f.role === role)?.id;
    const inboxFolder = folders.find((f) => f.role === 'inbox');
    const drafts = folder('drafts');
    const sent = folder('sent');
    if (!inboxFolder) {
      throw new Error(t.inboxUnreachable);
    }
    hiddenFolders = [folder('trash'), folder('junk')].filter((id): id is string => !!id);
    const identity = identities.list.find((i) => i.email.toLowerCase() === account.email.toLowerCase());

    function draftObject(o: Outgoing, from: Identity, draftsId: string) {
      return {
        mailboxIds: { [draftsId]: true },
        keywords: { $draft: true, $seen: true },
        from: [{ email: from.email, ...(from.name && { name: from.name }) }],
        to: o.to,
        ...(o.cc.length && { cc: o.cc }),
        ...(o.bcc.length && { bcc: o.bcc }),
        subject: o.subject,
        ...(o.inReplyTo?.length && { inReplyTo: o.inReplyTo }),
        ...(o.references?.length && { references: o.references }),
        textBody: [{ partId: 'body', type: 'text/plain' }],
        bodyValues: { body: { value: fullBody(o) } },
        ...(o.attachments.length && {
          attachments: o.attachments.map((a) => ({
            blobId: a.blobId,
            type: a.type,
            name: a.name,
            disposition: 'attachment',
          })),
        }),
      };
    }

    /** Sets or clears a keyword ($seen, $flagged…) on messages. */
    async function mark(ids: string[], keyword: string, on: boolean) {
      const update = Object.fromEntries(ids.map((id) => [id, { [`keywords/${keyword}`]: on || null }]));
      const result = await call<SetResult>(account.id, 'Email/set', { update });
      if (result.notUpdated && Object.keys(result.notUpdated).length) {
        throw new Error(t.changeRefused);
      }
    }

    /** Every message a list brought, as it was then: what the search in loaded messages looks at. */
    const seen = new Map<string, Summary>();
    let known: Promise<Address[]> | null = null;

    return {
      account,
      folders,
      /** The inbox: every account has one. */
      inboxFolder,
      labels,
      /** Adds messages to labels and takes them out of others; their folder stays. */
      async label(ids: string[], add: string[], remove: string[]) {
        const patch = {
          ...Object.fromEntries(add.map((l) => [`mailboxIds/${l}`, true])),
          ...Object.fromEntries(remove.map((l) => [`mailboxIds/${l}`, null])),
        };
        const result = await call<SetResult>(account.id, 'Email/set', {
          update: Object.fromEntries(ids.map((id) => [id, patch])),
        });
        if (result.notUpdated && Object.keys(result.notUpdated).length) {
          throw new Error(t.changeRefused);
        }
      },
      cached: () => [...seen.values()],
      /**
       * People to suggest as recipients: those written with lately and often first, then the rest
       * of the organization's directory. Read once.
       */
      contacts() {
        known ??= (async () => {
          const [recent, directory] = await Promise.all([
            batch(account.id, [
              ['Email/query', { sort: [{ property: 'receivedAt', isAscending: false }], limit: 300 }],
              [
                'Email/get',
                {
                  '#ids': { resultOf: '0', name: 'Email/query', path: '/ids' },
                  properties: ['receivedAt', 'from', 'to', 'cc'],
                },
              ],
            ]).then(([, got]) => got.list as Summary[]),
            send('/api/directory')
              .then((r) => r.json() as Promise<{ people?: Address[]; groups?: Address[] }>)
              .catch(() => ({ people: [], groups: [] })),
          ]);
          const ranked = collectContacts(recent, identity?.email ?? account.email);
          const rest = [...(directory.people ?? []), ...(directory.groups ?? [])].filter(
            (c) => c.email && !ranked.some((r) => sameAddress(r, c)) && !sameAddress(c, { email: account.email }),
          );
          return [...ranked, ...rest.map((c) => ({ email: c.email, name: c.name }))];
        })().catch(() => {
          known = null;
          return [];
        });
        return known;
      },
      folder,
      sender: identity && drafts && sent ? identity.email : null,
      /** The signature of the sending identity, the same as the web app's. */
      signature: identity?.textSignature ?? '',
      /** Leaves a mailing list in one click (RFC 8058), the request made by Amana's server. */
      async unsubscribe(url: string) {
        await send('/api/unsubscribe', { method: 'POST', body: JSON.stringify({ url }) });
      },
      /** Unread messages by folder id, as the server counts them now. */
      async counts() {
        const { list } = await call<{ list: { id: string; unreadEmails: number }[] }>(account.id, 'Mailbox/get', {
          ids: folders.map((f) => f.id),
          properties: ['unreadEmails'],
        });
        return Object.fromEntries(list.map((m) => [m.id, m.unreadEmails]));
      },
      /**
       * A page of conversations matching `filter` (a JMAP filter: a folder, a label, a category),
       * newest first, each with every message of its thread. With `collapse` off, each message is
       * a row of its own (drafts).
       */
      async page(view: View, search: object | null, position = 0, limit = PAGE): Promise<Page> {
        const filter = search ? { operator: 'AND', conditions: [view.filter, search] } : view.filter;
        const query = {
          filter,
          sort: [{ property: 'receivedAt', isAscending: false }],
          collapseThreads: view.collapse,
          limit,
          position,
        };
        const ref = (resultOf: string, name: string, path: string) => ({ resultOf, name, path });
        const responses = await batch(account.id, [
          ['Email/query', query],
          ['Email/get', { '#ids': ref('0', 'Email/query', '/ids'), properties: summaryFields }],
          ...(view.collapse
            ? ([
                ['Thread/get', { '#ids': ref('1', 'Email/get', '/list/*/threadId') }],
                ['Email/get', { '#ids': ref('2', 'Thread/get', '/list/*/emailIds'), properties: summaryFields }],
              ] as [string, Record<string, unknown>][])
            : []),
        ]);
        const ids: string[] = responses[0].ids;
        const found = new Map<string, Summary>();
        for (const m of [...responses[1].list, ...(responses[3]?.list ?? [])] as Summary[]) {
          found.set(m.id, m);
        }
        const threads = new Map<string, string[]>(
          ((responses[2]?.list ?? []) as { id: string; emailIds: string[] }[]).map((th) => [th.id, th.emailIds]),
        );
        for (const m of found.values()) {
          seen.set(m.id, m);
        }
        const list = ids.flatMap((id): Conversation[] => {
          const latest = found.get(id);
          if (!latest) {
            return [];
          }
          const thread = view.collapse ? (threads.get(latest.threadId) ?? [id]) : [id];
          const messages = thread.flatMap((m) => found.get(m) ?? []).filter((m) => visibleIn(m, view));
          return [conversation(latest, messages.length ? messages : [latest], view)];
        });
        return { list, more: ids.length === limit, next: position + ids.length };
      },
      /** The messages of a conversation, whole, oldest first. */
      async readThread(row: Conversation): Promise<OpenMessage[]> {
        const { list } = await call<{ list: Message[] }>(account.id, 'Email/get', {
          ids: row.messages.map((m) => m.id),
          properties: fullFields,
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
          maxBodyValueBytes: 5_000_000,
        });
        if (!list.length) {
          throw new Error(t.messageGone);
        }
        return list.map(opened).sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
      },
      async read(id: string): Promise<OpenMessage> {
        const { list } = await call<{ list: Message[] }>(account.id, 'Email/get', {
          ids: [id],
          properties: fullFields,
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
          maxBodyValueBytes: 5_000_000,
        });
        if (!list[0]) {
          throw new Error(t.messageGone);
        }
        return opened(list[0]);
      },
      /** The inline images of a message as data URLs by cid; one that fails is left out. */
      async inlineImages(parts: InlinePart[]) {
        const loaded: Record<string, string> = {};
        await Promise.all(
          parts.map(async (p) => {
            try {
              const blob = await (await send(downloadPath(account.id, { ...p, name: p.cid }))).blob();
              loaded[p.cid] = await dataUrl(blob, p.type);
            } catch {
              // The rest of the message still shows.
            }
          }),
        );
        return loaded;
      },
      mark,
      image,
      maxUpload,
      /**
       * Sends a file to the mail server, to attach to a draft. `content` is the file itself on the
       * web; on a device, the file is read from its local URI.
       */
      async upload(file: { name: string; type: string; size: number; uri: string; content?: Blob }) {
        if (file.size > maxUpload) {
          throw new Refused(t.fileTooLarge(file.name, formatSize(maxUpload)));
        }
        const content = file.content ?? (await (await fetch(file.uri)).blob());
        const path = new URL(
          raw.uploadUrl.replace('{accountId}', encodeURIComponent(account.id)),
          'https://mail.invalid',
        );
        const uploaded: { blobId: string; type: string; size: number } = await (
          await send(path.pathname, {
            method: 'POST',
            body: content,
            headers: { 'content-type': file.type || 'application/octet-stream' },
          })
        ).json();
        return { blobId: uploaded.blobId, name: file.name, type: uploaded.type || file.type, size: uploaded.size };
      },
      /** Moves messages from one folder to another; they keep any other folder (label) they are in. */
      async move(ids: string[], from: string, to: string) {
        const update = Object.fromEntries(
          ids.map((id) => [id, { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true }]),
        );
        const result = await call<SetResult>(account.id, 'Email/set', { update });
        if (result.notUpdated && Object.keys(result.notUpdated).length) {
          throw new Error(t.moveRefused);
        }
      },
      async destroy(ids: string[]) {
        const result = await call<SetResult>(account.id, 'Email/set', { destroy: ids });
        if (result.notDestroyed && Object.keys(result.notDestroyed).length) {
          throw new Error(t.deleteRefused);
        }
      },
      /** Saves the draft, replacing the previous version of it in the same request. Returns its new id. */
      async saveDraft(o: Outgoing, replacing: string | null) {
        if (!identity || !drafts) {
          throw new Refused(t.cannotSaveDraft);
        }
        const result = await call<SetResult>(account.id, 'Email/set', {
          create: { draft: draftObject(o, identity, drafts) },
          ...(replacing && { destroy: [replacing] }),
        });
        const created = result.created?.draft;
        if (!created) {
          throw new Refused(result.notCreated?.draft?.description ?? t.draftRefused);
        }
        return created.id;
      },
      /**
       * Submits a saved draft, files it in Sent, then marks the message it answers. Throws Refused
       * when the server answered no (nothing went out); any other error leaves delivery unknown.
       */
      async submit(draftId: string, answering: Outgoing['answering']) {
        if (!identity || !sent || !drafts) {
          throw new Refused(t.noIdentity);
        }
        const result = await call<SetResult>(account.id, 'EmailSubmission/set', {
          create: { mail: { emailId: draftId, identityId: identity.id } },
          onSuccessUpdateEmail: {
            '#mail': {
              [`mailboxIds/${drafts}`]: null,
              [`mailboxIds/${sent}`]: true,
              'keywords/$draft': null,
            },
          },
        });
        if (!result.created?.mail) {
          const reason = result.notCreated?.mail;
          throw new Refused(
            reason?.type === 'invalidRecipients' ? t.recipientRefused : (reason?.description ?? t.sendRefused),
          );
        }
        // Sent already: a failure to mark the original must not read as a failure to send.
        if (answering) {
          await mark([answering.id], answering.keyword, true).catch(() => {});
        }
      },
      /** Opens an attachment on the phone, with the app that shows its kind. */
      async open(a: Attachment) {
        const path = downloadPath(account.id, a);
        await openFile(apiOrigin() + path, await session.authorization(), a.name || t.attachmentFile, a.type);
      },
      /**
       * The event a message's calendar part invites the person to, as their calendar keeps it,
       * and how to answer it: null when it is not in their calendar.
       */
      async invitation(part: Attachment) {
        calendar ??= connectCalendar(session);
        const source = await calendar;
        const found = await source.invitation(part.blobId);
        return found && { ...found, respond: source.respond };
      },
      /** Web only: downloads an attachment through the authenticated relay and saves it. */
      async download(a: Attachment) {
        const blob = await (await send(downloadPath(account.id, a))).blob();
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = a.name || t.attachmentFile;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      },
    };
  }
  /**
   * A remote image of a message, fetched by Amana's server so the sender never sees the reader's
   * address, as a data URL; null when it is not a raster image.
   */
  async function image(url: string) {
    const blob = await (await send(`/api/image?url=${encodeURIComponent(url)}`)).blob();
    const type = rasterType(blob.type);
    return type ? dataUrl(blob, type) : null;
  }

  /**
   * Calls `onChange` whenever mail changes on the server, in any of the person's mailboxes: a
   * message arrives, another device reads or moves one. Returns how to stop listening.
   */
  function watch(onChange: () => void) {
    const target = new URL(raw.eventSourceUrl, 'https://mail.invalid');
    const url = apiOrigin() + target.pathname + target.search.replace(/%7B/gi, '{').replace(/%7D/gi, '}');
    return watchEvents(
      url,
      () => session.authorization(),
      (name, data) => {
        if (name === 'state' && /"(Email|Mailbox|Thread)"/.test(data)) {
          onChange();
        }
      },
      onChange,
    );
  }

  return { accounts, open, watch };
}

export type Mail = Awaited<ReturnType<typeof connectMail>>;
export type Inbox = Awaited<ReturnType<Mail['open']>>;
