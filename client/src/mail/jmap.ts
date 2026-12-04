import { type CardNameField, cardName, nameAfter, namePart, sortCards, withGroupNames } from '../addressbook/cards';
import { addDays, isoDate } from '../calendar/dates';
import { declineCounterIcs, serializeIcs } from '../calendar/ics';
import {
  counterAccepted,
  type DefaultAlerts,
  eventToAdd,
  invitationOf,
  isCalendarPart,
  type JsEvent,
  occurrenceAt,
  rulesOfEvent,
  seriesOf,
} from '../calendar/jscalendar';
import {
  type Alert,
  addressOf,
  alertsFor,
  answered,
  locationsOf,
  occurrenceChanged,
  occurrencesOfAll,
  overridesAfter,
  type Participant,
  participantsFor,
  rescheduled,
  rulesFor,
  timingOf,
} from '../calendar/recurrence';
import {
  CATEGORIES,
  CATEGORY_KEYWORDS,
  type Category,
  type SenderRules,
  SORTED_KEYWORD,
  sortOnArrival,
} from '../categories';
import { hueOf, sameAddress } from '../format';
import { rasterImage, rasterType } from '../images';
import { type Counts, labelOf, type Scope } from '../threads';
import { createTimuApi } from '../timu/api';
import type {
  AccountDetails,
  AdminDnsCheck,
  AdminDomain,
  Attachment,
  Calendar,
  CalendarEvent,
  Contact,
  ContactCard,
  Email,
  Identity,
  Label,
  MailAccount,
  NewCalendarEvent,
  NewContactCard,
  StorageFolder,
  Vacation,
} from '../types';
import { failedAuthentication } from './authentication';
import { type EmailPatch, patchOf } from './diff';
import { toMbox } from './mbox';
import { ACCOUNT_URL, type Session as AuthSession } from './oauth';
import { searchFilter } from './searchFilter';
import { buildScript, NO_VACATION, readScript, SCRIPT_NAME, type SieveState, zoneOffset } from './sieve';
import {
  type AdminApi,
  AdminError,
  type AdminRefusal,
  AuthError,
  type CalendarApi,
  type Change,
  type ContactsApi,
  type FiltersApi,
  ForbiddenError,
  type ListQuery,
  type Mailbox,
  type MailSource,
  type MessageHtml,
  type Page,
  type PageStart,
  PartlyRefusedError,
  type PersonalApi,
  type PushOptions,
  SendLimitError,
  UnavailableError,
  type Uploaded,
  type VacationApi,
} from './source';
import { type Unsubscribe, unsubscribeFrom } from './unsubscribe';

/** Refusals the backend names (`reason`). */
const REFUSALS: AdminRefusal[] = ['taken', 'kept', 'invalid', 'primary', 'in-use'];

/**
 * JMAP client (RFC 8620 core, RFC 8621 mail) for the Stalwart server.
 * Requests go to the page's own origin: the dev server proxies /jmap.
 *
 * Lists load by pages of conversations (Email/query collapsing threads), each
 * with all its messages; later loads only fetch what changed among the
 * messages (Email/changes), so the app never needs the whole mailbox.
 * Lists carry the server's preview of each message, not its text: the text
 * is read when a conversation opens (texts), and searches run on the server.
 */

const CORE = 'urn:ietf:params:jmap:core';
const MAIL = 'urn:ietf:params:jmap:mail';
const SUBMISSION = 'urn:ietf:params:jmap:submission';
const VACATION = 'urn:ietf:params:jmap:vacationresponse';
const SIEVE = 'urn:ietf:params:jmap:sieve';
const BLOB = 'urn:ietf:params:jmap:blob';
const METADATA = 'urn:ietf:params:jmap:metadata';
const PRINCIPALS = 'urn:ietf:params:jmap:principals';
const QUOTA = 'urn:ietf:params:jmap:quota';
const CALENDARS = 'urn:ietf:params:jmap:calendars';
const CALENDARS_PARSE = 'urn:ietf:params:jmap:calendars:parse';
const CONTACTS = 'urn:ietf:params:jmap:contacts';

const NEWEST_FIRST = [{ property: 'receivedAt', isAscending: false }];

/** How often the server pings the event stream, in seconds. */
const PING_SECONDS = 30;

/** Methods that only read: a request made of them alone can be sent again. */
const READ_METHOD = /\/(get|query|changes|queryChanges)$|^Core\/echo$/;
/** Times a read is tried again when the server is out of reach. */
const READ_RETRIES = 3;

/** How long the server asks to wait (Retry-After, in seconds or as a date), in ms. */
function retryAfterOf(res: Response): number | undefined {
  const value = res.headers.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 5 * 60_000) : undefined;
}

/** Mailbox metadata namespace where the app keeps label colours. */
const APP_NAMESPACE = 'app.amana';

type Invocation = [name: string, args: Record<string, unknown>, callId: string];
type Args = Record<string, unknown>;

interface JmapSession {
  apiUrl: string;
  uploadUrl: string;
  downloadUrl: string;
  eventSourceUrl: string;
  accountId: string;
  maxObjectsInGet: number;
  maxObjectsInSet: number;
  maxCallsInRequest: number;
  /** Requests the server takes at once from one person: more are refused, not queued. */
  maxConcurrentRequests: number;
}

/** JSContact card (RFC 9553) as JMAP for Contacts (RFC 9610) serves it: the fields the app reads. */
interface JmapCard {
  id: string;
  uid?: string;
  kind?: string;
  /** Of a group, its members by their cards' uid. */
  members?: Record<string, boolean> | null;
  name?: CardNameField | null;
  emails?: Record<string, { address: string }> | null;
  phones?: Record<string, { number: string }> | null;
  organizations?: Record<string, { name?: string }> | null;
  titles?: Record<string, { name: string }> | null;
  notes?: Record<string, { note: string }> | null;
  media?: Record<string, { kind?: string; uri?: string; blobId?: string; mediaType?: string; pref?: number }> | null;
}

/** A card's photo (RFC 9553 §2.6.4, media of kind photo), the preferred one: shown only from data or https. */
function photoOf(media: JmapCard['media']): string | undefined {
  const photos = Object.values(media ?? {})
    .filter((m) => m.kind === 'photo' && m.uri && /^(data:image\/|https:)/i.test(m.uri))
    .sort((a, b) => (a.pref ?? 100) - (b.pref ?? 100));
  return photos[0]?.uri;
}

/**
 * The photo a card keeps on the server rather than in a link (a picture added by another client,
 * that the server stored as a blob, RFC 9610 §3.1): its blob, the preferred one, when no link shows.
 */
function photoBlobOf(media: JmapCard['media']): string | undefined {
  if (photoOf(media)) return undefined;
  const photos = Object.values(media ?? {})
    .filter((m) => m.kind === 'photo' && m.blobId && /^image\//i.test(m.mediaType ?? 'image/'))
    .sort((a, b) => (a.pref ?? 100) - (b.pref ?? 100));
  return photos[0]?.blobId;
}

/** A card as the app shows it; a group's members as the ids of the cards with their uid. */
function cardOf(raw: JmapCard, idOfUid: Map<string, string> = new Map()): ContactCard {
  // Written by another app with a full name only: shown, and changed, as the given name.
  const givenName = raw.name?.components?.length ? namePart(raw.name, 'given') : (raw.name?.full ?? '');
  const values = <T>(map: Record<string, T> | null | undefined) => Object.values(map ?? {});
  const card = {
    id: raw.id,
    givenName,
    surname: namePart(raw.name, 'surname'),
    emails: values(raw.emails).map((e) => e.address),
    phones: values(raw.phones).map((p) => p.number),
    organization: values(raw.organizations)[0]?.name ?? '',
    title: values(raw.titles)[0]?.name ?? '',
    note: values(raw.notes)[0]?.note ?? '',
    photo: photoOf(raw.media),
    ...(raw.kind === 'group'
      ? {
          kind: 'group' as const,
          members: Object.keys(raw.members ?? {}).flatMap((uid) => idOfUid.get(uid) ?? []),
        }
      : {}),
  };
  return { ...card, name: cardName(card) };
}

/**
 * The card's fields as the form left them. An entry kept as it was keeps its key and what another
 * app put on it (labels, contexts); a single field (organization, title, note) changes its first entry.
 */
function jmapCardOf(next: NewContactCard, previous: JmapCard | null = null): Omit<JmapCard, 'id'> {
  const list = <T extends object>(
    values: string[],
    before: Record<string, T> | null | undefined,
    entryText: (entry: T) => string,
    entryOf: (value: string) => T,
    prefix: string,
  ) => {
    const kept = Object.entries(before ?? {});
    const out: Record<string, T> = {};
    let n = kept.length;
    for (const value of values.map((v) => v.trim()).filter(Boolean)) {
      const same = kept.find(([key, entry]) => !(key in out) && entryText(entry) === value);
      if (same) out[same[0]] = same[1];
      else {
        // A key no entry of the card had: a new entry is not mistaken for a removed one.
        let key = `${prefix}${++n}`;
        while (before && key in before) key = `${prefix}${++n}`;
        out[key] = entryOf(value);
      }
    }
    return Object.keys(out).length ? out : null;
  };
  const single = <T extends object>(
    value: string,
    before: Record<string, T> | null | undefined,
    entryOf: (value: string, entry?: T) => T,
    key: string,
  ) => {
    const [first, ...others] = Object.entries(before ?? {});
    const trimmed = value.trim();
    const out = Object.fromEntries(others);
    if (trimmed) out[first?.[0] ?? key] = entryOf(trimmed, first?.[1]);
    return Object.keys(out).length ? (out as Record<string, T>) : null;
  };
  return {
    name: nameAfter(previous?.name, next.givenName, next.surname),
    emails: list(
      next.emails,
      previous?.emails,
      (e) => e.address,
      (address) => ({ address }),
      'e',
    ),
    phones: list(
      next.phones,
      previous?.phones,
      (p) => p.number,
      (number) => ({ number }),
      'p',
    ),
    organizations: single(next.organization, previous?.organizations, (name, entry) => ({ ...entry, name }), 'o1'),
    titles: single(next.title, previous?.titles, (name, entry) => ({ ...entry, name }), 't1'),
    notes: single(next.note, previous?.notes, (note, entry) => ({ ...entry, note }), 'n1'),
  };
}

const CARD_PROPERTIES = [
  'id',
  'uid',
  'kind',
  'members',
  'name',
  'emails',
  'phones',
  'organizations',
  'titles',
  'notes',
  'media',
];

interface Principal {
  type: string;
  description: string | null;
  email: string | null;
}

interface JmapMailbox {
  id: string;
  name: string;
  role: string | null;
  parentId?: string | null;
  metadata?: Record<string, Record<string, string>>;
}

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

/** What the app writes of an event: what it is, when, where, and how it repeats ("custom" rules kept). */
function jmapEventOf(
  next: NewCalendarEvent,
  organizer: Contact,
  previous: Record<string, Participant> | null = null,
  moved = false,
  /** The alerts it has: those the form cannot show are kept. */
  previousAlerts: Record<string, Alert> | null = null,
): Args {
  const { allDay, start, duration, timeZone } = timingOf(next);
  const rules = rulesFor(next);
  return {
    title: next.title,
    description: next.description,
    locations: locationsOf(next.location),
    alerts: alertsFor(next.reminders, previousAlerts),
    // The calendar's own default alerts would come on top of the person's choice.
    useDefaultAlerts: false,
    start,
    duration,
    timeZone,
    showWithoutTime: allDay,
    ...(rules ? { recurrenceRules: rules } : {}),
    ...participantsFor(next.participants, organizer, previous, moved),
  };
}

const CALENDAR_PROPERTIES = ['id', 'name', 'color', 'sortOrder', 'isVisible', 'myRights'];

interface JmapAddress {
  name: string | null;
  email: string;
}

interface JmapPart {
  partId: string | null;
  blobId: string | null;
  size: number;
  name: string | null;
  type: string;
  cid: string | null;
  disposition: string | null;
}

/** Every instance, topmost first: the first is the one the receiving server added (authentication.ts). */
const AUTHENTICATION_RESULTS = 'header:Authentication-Results:asText:all';

interface JmapEmail {
  size: number;
  'header:List-Id:asText'?: string | null;
  id: string;
  threadId: string;
  mailboxIds: Record<string, boolean>;
  keywords: Record<string, boolean>;
  from: JmapAddress[] | null;
  to: JmapAddress[] | null;
  cc: JmapAddress[] | null;
  bcc: JmapAddress[] | null;
  replyTo: JmapAddress[] | null;
  subject: string | null;
  preview: string;
  receivedAt: string;
  messageId: string[] | null;
  references: string[] | null;
  attachments: JmapPart[];
  textBody: JmapPart[];
  /** Part list only: the HTML values are fetched when a message is opened. */
  htmlBody: JmapPart[];
  bodyValues: Record<string, { value: string; isTruncated?: boolean }>;
  'header:List-Unsubscribe:asRaw': string | null;
  'header:Precedence:asText': string | null;
  'header:Delivered-To:asAddresses:all'?: JmapAddress[][] | null;
  'header:X-Original-To:asAddresses:all'?: JmapAddress[][] | null;
}

/** RFC 9425 quota, the fields the app reads. */
export interface JmapQuota {
  resourceType: string;
  used: number;
  hardLimit: number;
}

/** Storage to show: of the size limits (octets), the one closest to being reached. */
export function storageOf(quotas: JmapQuota[]): AccountDetails['storage'] {
  const sizes = quotas.filter((q) => q.resourceType === 'octets' && q.hardLimit > 0);
  if (sizes.length === 0) return null;
  const tightest = sizes.reduce((a, b) => (b.used / b.hardLimit > a.used / a.hardLimit ? b : a));
  return { used: tightest.used, limit: tightest.hardLimit };
}

/** What is kept of a message between loads: its list fields. */
type Cached = Omit<JmapEmail, 'textBody' | 'htmlBody' | 'bodyValues'> & { hasHtml: boolean };

const EMAIL_PROPERTIES = [
  'size',
  'header:List-Id:asText',
  'id',
  'threadId',
  'mailboxIds',
  'keywords',
  'from',
  'to',
  'cc',
  'bcc',
  'replyTo',
  'subject',
  'preview',
  'receivedAt',
  'messageId',
  'references',
  'attachments',
  // Part list only, to know whether there is an HTML version.
  'htmlBody',
  'header:List-Unsubscribe:asRaw',
  'header:Precedence:asText',
  // Which of the person's addresses a message came through, to answer from it.
  'header:Delivered-To:asAddresses:all',
  'header:X-Original-To:asAddresses:all',
];

/** JMAP mailbox roles (RFC 8621) behind the app's folders. */
const ROLES: Record<Exclude<StorageFolder, 'personal'>, string> = {
  inbox: 'inbox',
  drafts: 'drafts',
  sent: 'sent',
  archive: 'archive',
  spam: 'junk',
  trash: 'trash',
};

/** When a message sits in several role mailboxes, the first one wins. */
const FOLDER_PRIORITY: Exclude<StorageFolder, 'personal'>[] = ['drafts', 'trash', 'spam', 'inbox', 'sent', 'archive'];

/** Marks, in the app's metadata, the folder a person keeps personal (sync/src/delegation.rs reads it). */
const PERSONAL_KEY = 'personal';

/** The server advertises absolute URLs for its public hostname: keep only the path, on our origin. */
const onOrigin = (url: string) => url.replace(/^[a-z]+:\/\/[^/]+/i, '');

function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return (doc.body.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
}

const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function toCached({ htmlBody, ...email }: Omit<JmapEmail, 'textBody' | 'bodyValues'>): Cached {
  return { ...email, hasHtml: htmlBody.some((part) => part.type === 'text/html') };
}

/** Bytes as a string of one character each (0 to 255), which any charset survives unchanged. */
function bytesToText(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return text;
}

/** The text parts of a message, the HTML ones turned into text. */

function textOf({ textBody, bodyValues }: Pick<JmapEmail, 'textBody' | 'bodyValues'>): string {
  return textBody
    .map((part) => {
      const value = (part.partId && bodyValues[part.partId]?.value) || '';
      return part.type === 'text/html' ? htmlToText(value) : value;
    })
    .join('\n\n')
    .trim();
}

/** The inbox tab kept in a message's keywords; undefined when not sorted yet. */
function categoryIn(keywords: Record<string, boolean>): Category | undefined {
  if (!keywords[SORTED_KEYWORD]) return undefined;
  const found = Object.entries(CATEGORY_KEYWORDS).find(([, keyword]) => keywords[keyword]);
  return found ? (found[0] as Category) : 'primary';
}

/** Messages sorted per request by the inbox sort. */
const SORT_BATCH = 500;

/** The headers sorting reads. */
function headersOf(
  e: Pick<
    JmapEmail,
    | 'header:List-Id:asText'
    | 'header:List-Unsubscribe:asRaw'
    | 'header:Precedence:asText'
    | 'header:Delivered-To:asAddresses:all'
    | 'header:X-Original-To:asAddresses:all'
  >,
): Email['headers'] {
  const precedence = e['header:Precedence:asText']?.trim().toLowerCase();
  const deliveredTo = [
    ...(e['header:Delivered-To:asAddresses:all'] ?? []),
    ...(e['header:X-Original-To:asAddresses:all'] ?? []),
  ]
    .flat()
    .map((a) => a.email);
  return {
    listId: e['header:List-Id:asText'] ?? undefined,
    listUnsubscribe: Boolean(e['header:List-Unsubscribe:asRaw']),
    precedence: precedence === 'bulk' || precedence === 'list' ? precedence : undefined,
    deliveredTo: deliveredTo.length > 0 ? deliveredTo : undefined,
  };
}

const toContact = (a: JmapAddress): Contact => ({ name: a.name || a.email.split('@')[0], email: a.email });
const toAddress = (c: Contact): JmapAddress => ({ name: c.name || null, email: c.email });

const chunks = <T>(list: T[], size: number) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/**
 * Opens a JMAP session with the signed-in user's token, on one of their mail accounts: their own by
 * default, or the shared mailbox of one of their groups.
 */
export async function connectJmap(auth: AuthSession, openAccountId?: string): Promise<MailSource> {
  /**
   * fetch with the access token; a 401 renews it once, then gives up with AuthError, as does the
   * mail server's 403 (account disabled).
   */
  async function authFetch(url: string, init: RequestInit = {}, retry = true): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set('authorization', await auth.authorization());
    const res = await fetch(url, { ...init, headers });
    // The mail server refuses a valid token once the account is disabled: signed out, as when
    // the session ends. Amana's backend answers 403 to non-admins, which is not that.
    if (res.status === 403 && !url.startsWith('/api/')) throw new AuthError();
    if (res.status !== 401) return res;
    if (!retry) throw new AuthError();
    await auth.renew();
    return authFetch(url, init, false);
  }

  const response = await authFetch('/jmap/session');
  if (!response.ok) throw new Error(`JMAP session: ${response.status}`);
  const raw = await response.json();
  const session: JmapSession = {
    apiUrl: onOrigin(raw.apiUrl),
    uploadUrl: onOrigin(raw.uploadUrl),
    downloadUrl: onOrigin(raw.downloadUrl),
    eventSourceUrl: onOrigin(raw.eventSourceUrl),
    accountId: openAccountId ?? raw.primaryAccounts[MAIL],
    maxObjectsInGet: raw.capabilities[CORE]?.maxObjectsInGet ?? 500,
    maxObjectsInSet: raw.capabilities[CORE]?.maxObjectsInSet ?? 500,
    maxCallsInRequest: raw.capabilities[CORE]?.maxCallsInRequest ?? 16,
    maxConcurrentRequests: Math.max(1, raw.capabilities[CORE]?.maxConcurrentRequests ?? 4),
  };
  const { accountId } = session;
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
  if (!mailAccounts.some((a) => a.id === accountId)) throw new Error(`No mail account ${accountId} in the session`);
  const shared = mailAccounts.filter((a) => a.shared).map((a) => a.email);
  /** A colleague's mailbox: its identities and sending are the person's own. */
  const delegated = mailAccounts.find((a) => a.id === accountId)?.delegated ?? false;
  /** Mailboxes named after the people and groups they belong to, once principals are read. */
  let accounts: MailAccount[] = mailAccounts.map((a) => ({ ...a, name: a.email.split('@')[0] }));

  /**
   * Requests waiting for one of the server's places (maxConcurrentRequests): lists, counts, changes
   * and pushes are asked together, and the server refuses those past its limit rather than queue them.
   */
  let running = 0;
  const waiting: (() => void)[] = [];
  async function withPlace<T>(run: () => Promise<T>): Promise<T> {
    if (running >= session.maxConcurrentRequests) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await run();
    } finally {
      // The place goes straight to the next one waiting, if any.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  }

  /** One request; UnavailableError when the server can't be reached or can't take it now. */
  function postOnce(using: string[], calls: Invocation[], init: RequestInit): Promise<Invocation[]> {
    return withPlace(() => postNow(using, calls, init));
  }

  async function postNow(using: string[], calls: Invocation[], init: RequestInit): Promise<Invocation[]> {
    let res: Response;
    try {
      res = await authFetch(session.apiUrl, {
        ...init,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ using: [CORE, ...using], methodCalls: calls }),
      });
    } catch (error) {
      // fetch fails with a TypeError when the network does.
      if (error instanceof TypeError) throw new UnavailableError(`JMAP: ${error.message}`);
      throw error;
    }
    if (res.status === 429 || res.status >= 500) {
      throw new UnavailableError(`JMAP ${res.status}`, retryAfterOf(res));
    }
    if (!res.ok) {
      const text = await res.text();
      // Another tab of the person's took the server's places meanwhile: a moment later, there is room.
      if (/"limit"\s*:\s*"maxConcurrentRequests"/.test(text)) throw new UnavailableError(`JMAP ${res.status}`, 250);
      throw new Error(`JMAP ${res.status}: ${text}`);
    }
    return ((await res.json()) as { methodResponses: Invocation[] }).methodResponses;
  }

  /**
   * A request. Reads are tried again a few times when the server is out of reach for a moment: they
   * change nothing, so asking twice is harmless. Writes are left to the caller (useMailbox queues them).
   */
  async function post(using: string[], calls: Invocation[], init: RequestInit = {}): Promise<Invocation[]> {
    const reads = !init.keepalive && calls.every(([name]) => READ_METHOD.test(name));
    for (let attempt = 0; ; attempt++) {
      try {
        return await postOnce(using, calls, init);
      } catch (error) {
        if (!reads || !(error instanceof UnavailableError) || attempt >= READ_RETRIES) throw error;
        await new Promise((resolve) => setTimeout(resolve, error.retryAfter ?? 500 * 2 ** attempt));
      }
    }
  }

  async function request(using: string[], calls: Invocation[], init: RequestInit = {}): Promise<Args[]> {
    const methodResponses = await post(using, calls, init);
    return methodResponses.map(([name, args]) => {
      if (name === 'error') throw Object.assign(new Error(`JMAP error: ${JSON.stringify(args)}`), { type: args.type });
      for (const key of ['notCreated', 'notUpdated', 'notDestroyed']) {
        if (!args[key]) continue;
        const refusals = Object.values(args[key] as Record<string, { description?: string }>);
        const Refused =
          name === 'EmailSubmission/set' && refusals.some((r) => /\b4\.4\.5\b/.test(r.description ?? ''))
            ? SendLimitError
            : Error;
        throw new Refused(`JMAP ${name} ${key}: ${JSON.stringify(args[key])}`);
      }
      return args;
    });
  }

  /**
   * Gets, one per account, in as many requests as the server's limit on calls needs: an account the
   * server will not answer this method for comes back as null, and the others still do. (A colleague's
   * delegated mailbox is listed with calendars, but only its mail folders are shared.)
   */
  async function getEach(using: string[], calls: Invocation[]): Promise<(Args | null)[]> {
    const results: (Args | null)[] = [];
    for (const batch of chunks(calls, session.maxCallsInRequest)) {
      for (const [name, args] of await post(using, batch)) {
        if (name !== 'error') results.push(args);
        else if (args.type === 'accountNotSupportedByMethod' || args.type === 'forbidden') results.push(null);
        else throw Object.assign(new Error(`JMAP error: ${JSON.stringify(args)}`), { type: args.type });
      }
    }
    return results;
  }

  /** Independent calls, in as many requests as the server's limit on calls needs. */
  async function requestAll(using: string[], calls: Invocation[]): Promise<Args[]> {
    const results: Args[] = [];
    for (const batch of chunks(calls, session.maxCallsInRequest)) results.push(...(await request(using, batch)));
    return results;
  }

  /** Objects by id, as many per call and calls per request as the server allows. */
  async function getMany<T>(
    ids: string[],
    args: Args,
    { method = 'Email/get', using = [MAIL], account = accountId } = {},
  ): Promise<T[]> {
    const calls: Invocation[] = chunks(ids, session.maxObjectsInGet).map((chunk, i) => [
      method,
      { accountId: account, ids: chunk, ...args },
      `g${i}`,
    ]);
    return (await requestAll(using, calls)).flatMap((result) => result.list as T[]);
  }

  /** Every id a query finds, by pages when the server returns fewer than it found. */
  async function queryAll(method: string, using: string[], args: Args, from = 0): Promise<string[]> {
    const ids: string[] = [];
    for (;;) {
      const position = from + ids.length;
      const [result] = await request(using, [[method, { ...args, position, calculateTotal: true }, 'q']]);
      const page = result.ids as string[];
      ids.push(...page);
      if (page.length === 0 || from + ids.length >= ((result.total as number | undefined) ?? 0)) return ids;
    }
  }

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
      if (!p.email || !p.description) continue;
      const group = p.type === 'group';
      const name = group ? p.description[0].toUpperCase() + p.description.slice(1) : p.description;
      names.set(p.email.toLowerCase(), name);
      if (group) groups.set(p.email.toLowerCase(), name);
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
    if (own) me = { name: own.name, email: own.email };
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
    if (unique.length === 0) return [];
    const [threads] = await request([MAIL], [['Thread/get', { accountId, ids: unique }, 't']]);
    const ids = (threads.list as { emailIds: string[] }[]).flatMap((t) => t.emailIds);
    const wanted = missingOnly ? ids.filter((id) => !cache.has(id)) : ids;
    for (const email of await getEmails(wanted)) cache.set(email.id, email);
    return ids;
  }

  /** The answer to one call of a request, by its id; JMAP errors as thrown errors, with their type. */
  function answerOf(responses: Invocation[], callId: string): Args {
    const found = responses.find(([, , id]) => id === callId);
    if (!found) throw new Error(`JMAP: no answer to ${callId}`);
    const [name, args] = found;
    if (name === 'error') throw Object.assign(new Error(`JMAP error: ${JSON.stringify(args)}`), { type: args.type });
    return args;
  }

  /** The same, null when the server would not answer it (an account it won't open). */
  function answerOrNull(responses: Invocation[], callId: string): Args | null {
    try {
      return answerOf(responses, callId);
    } catch {
      return null;
    }
  }

  const ref = (resultOf: string, name: string, path: string) => ({ resultOf, name, path });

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
      if ((error as { type?: string }).type === 'cannotCalculateChanges') return false;
      throw error;
    }
    for (;;) {
      await applyEmailChanges(result);
      emailState = result.newState as string;
      if (!result.hasMoreChanges) return true;
      try {
        [result] = await request(
          [MAIL],
          [['Email/changes', { accountId, sinceState: emailState, maxChanges: 1000 }, 'c']],
        );
      } catch (error) {
        if ((error as { type?: string }).type === 'cannotCalculateChanges') return false;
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
      if ((error as { type?: string }).type !== 'cannotCalculateChanges') throw error;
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
    if (destroyed.size === 0 && fetched.every(same)) return;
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
    if (missing.length === 0 || cache.size === 0) return;
    let oldest = '';
    for (const email of cache.values()) if (!oldest || email.receivedAt < oldest) oldest = email.receivedAt;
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
    if (created.length === 0 && updated.length === 0) return;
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
    if (updated.length > 0) calls.push(['Email/get', { accountId, ids: updated, properties: EMAIL_PROPERTIES }, 'u']);
    try {
      if (created.length > session.maxObjectsInGet || updated.length > session.maxObjectsInGet) {
        throw new Error('More changes than one request takes');
      }
      const responses = await post([MAIL], calls);
      const fetched = [
        ...(created.length > 0 ? (answerOf(responses, 'n').list as JmapEmail[]) : []),
        ...(updated.length > 0 ? (answerOf(responses, 'u').list as JmapEmail[]) : []),
      ];
      for (const email of fetched.map(toCached)) cache.set(email.id, email);
    } catch (error) {
      if (error instanceof UnavailableError || error instanceof AuthError) throw error;
      // Too many at once (a large conversation, a lot of mail): by parts, as the server's limits allow.
      const fetched = await getEmails([...created, ...updated]);
      for (const email of fetched) cache.set(email.id, email);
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
    if (memo && memo.from === cached && memo.version === mailboxesVersion) return memo.email;
    if (labelIds.version !== mailboxesVersion) labelIds = { version: mailboxesVersion, ids: labelIdSet() };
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
    if (!inbox || sorting) return;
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
        if (list.length === 0) return;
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
        if (list.length < SORT_BATCH) return;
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
    if (!maxDelayedSend) return;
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
    if (emailState === null) await startOver();
    else if (!(await loadChanges())) {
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

  async function texts(ids: string[]): Promise<Record<string, string>> {
    type Text = Pick<JmapEmail, 'id' | 'textBody' | 'bodyValues'>;
    const properties = ['id', 'textBody', 'bodyValues'];
    const list = await getMany<Text>(ids, { properties, fetchTextBodyValues: true, maxBodyValueBytes: 256_000 });
    // The few longer ones in full: a draft resumed, then saved, would lose its end otherwise.
    const truncated = list.filter((email) => Object.values(email.bodyValues).some((v) => v.isTruncated));
    const whole =
      truncated.length > 0
        ? await getMany<Text>(
            truncated.map((email) => email.id),
            { properties, fetchTextBodyValues: true },
          )
        : [];
    return Object.fromEntries([...list, ...whole].map((email) => [email.id, textOf(email)]));
  }

  /** Spam and trash: left out of every list but their own. */
  function excludeFolders(folders: StorageFolder[]): Args {
    const conditions = folders.flatMap((f) => {
      const id = roleMailbox(f);
      return id ? [{ inMailbox: id }] : [];
    });
    return conditions.length ? { operator: 'NOT', conditions } : {};
  }

  /** The messages of a folder, label or "all mail"; null when it doesn't exist. */
  function scopeFilter(scope: Scope): Args | null {
    if (scope === 'anywhere') return {};
    if (scope === 'allExceptSpam') return excludeFolders(['spam']);
    if (scope === 'allExceptTrash') return excludeFolders(['trash']);
    if (scope === 'all') return excludeFolders(['spam', 'trash']);
    if (scope === 'starred') {
      return { operator: 'AND', conditions: [{ hasKeyword: '$flagged' }, excludeFolders(['spam', 'trash'])] };
    }
    const label = labelOf(scope);
    if (label) return { operator: 'AND', conditions: [{ inMailbox: label }, excludeFolders(['spam', 'trash'])] };
    const id = roleMailbox(scope as StorageFolder);
    return id ? { inMailbox: id } : null;
  }

  /**
   * An inbox tab: its sort (keywords), the user's sender rules over it. Mail
   * not sorted yet has no keyword: it counts as Primary, as the app shows it
   * until sorted.
   */
  function categoryFilter(category: Category, rules: SenderRules): Args {
    const senders = (keep: (c: Category) => boolean) =>
      Object.entries(rules)
        .filter(([, c]) => keep(c))
        .map(([address]) => ({ from: address }));
    const keywords = Object.values(CATEGORY_KEYWORDS).map((keyword) => ({ hasKeyword: keyword }));
    const sorted =
      category === 'primary' ? { operator: 'NOT', conditions: keywords } : { hasKeyword: CATEGORY_KEYWORDS[category] };
    const elsewhere = senders((c) => c !== category);
    const unruled =
      elsewhere.length > 0
        ? { operator: 'AND', conditions: [sorted, { operator: 'NOT', conditions: elsewhere }] }
        : sorted;
    const ruled = senders((c) => c === category);
    return ruled.length > 0 ? { operator: 'OR', conditions: [...ruled, unruled] } : unruled;
  }

  /**
   * A list query as a JMAP filter; null when nothing can match. Searches go
   * through the whole text on the server. Note: Stalwart matches accents as
   * typed ("equipe" doesn't find "équipe"); the app adds its own
   * accent-insensitive match on what it has loaded.
   */
  function filterOf({ scope, category, search, rules = {}, now = Date.now() }: ListQuery): Args | null {
    const conditions = [
      scopeFilter(scope),
      ...(category ? [categoryFilter(category.id, category.rules)] : []),
      ...(search
        ? [
            searchFilter(
              search,
              {
                labels: mailboxes.filter(isLabel),
                folder: roleMailbox,
                category: (id) => categoryFilter(id, rules),
              },
              now,
            ),
          ]
        : []),
    ];
    if (conditions.includes(null)) return null;
    return conditions.length === 1 ? (conditions[0] as Args) : { operator: 'AND', conditions };
  }

  /**
   * A page of a list in one request (RFC 8620 §3.7 back-references): the conversations' newest
   * matching messages (every matching message when rows are messages), their threads, and every
   * message of those threads.
   */
  async function page(query: ListQuery, start: PageStart | null, size: number): Promise<Page> {
    const filter = filterOf(query);
    if (!filter) return { emails: [], hits: [], more: false };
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
      if (!start || (error as { type?: string }).type !== 'anchorNotFound') throw error;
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
      for (const email of (answerOf(responses, 'e').list as JmapEmail[]).map(toCached)) cache.set(email.id, email);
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
    for (const m of mailboxList) if (labelIds.has(m.id)) views[`label:${m.id}`] = unreadRows(m);

    const list = listFilter
      ? { total: total(perTab.length), unread: total(perTab.length + 1) }
      : { total: 0, unread: 0 };
    return { views, categories, list };
  }

  async function upload(file: File): Promise<{ blobId: string; type: string }> {
    const res = await authFetch(session.uploadUrl.replace('{accountId}', accountId), {
      method: 'POST',
      headers: { 'content-type': file.type || 'application/octet-stream' },
      body: file,
    });
    if (!res.ok) throw new Error(`Upload ${file.name}: ${res.status}`);
    return res.json();
  }

  /** An upload that says how far it got: fetch cannot, XMLHttpRequest can. */
  async function uploadWithProgress(
    file: File,
    progress: (done: number) => void,
    signal: AbortSignal,
    retry = true,
  ): Promise<Uploaded> {
    const authorization = await auth.authorization();
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', session.uploadUrl.replace('{accountId}', accountId));
      xhr.setRequestHeader('authorization', authorization);
      xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
      xhr.upload.onprogress = (event) => event.lengthComputable && progress(event.loaded / event.total);
      xhr.onload = () => resolve({ status: xhr.status, body: xhr.responseText });
      xhr.onerror = () => reject(new Error(`Upload ${file.name}: network error`));
      xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
      signal.addEventListener('abort', () => xhr.abort(), { once: true });
      xhr.send(file);
    });
    if (response.status === 401 && retry) {
      await auth.renew();
      return uploadWithProgress(file, progress, signal, false);
    }
    if (response.status === 401 || response.status === 403) throw new AuthError();
    if (response.status < 200 || response.status >= 300) throw new Error(`Upload ${file.name}: ${response.status}`);
    progress(1);
    return JSON.parse(response.body);
  }

  async function download(attachment: Attachment): Promise<Blob> {
    if (attachment.file) return attachment.file;
    if (!attachment.blobId) throw new Error(`${attachment.name} has no content`);
    const type = attachment.type || 'application/octet-stream';
    const url = session.downloadUrl
      .replace('{accountId}', encodeURIComponent(accountId))
      .replace('{blobId}', encodeURIComponent(attachment.blobId))
      .replace('{name}', encodeURIComponent(attachment.name))
      .replace('{type}', encodeURIComponent(type));
    const res = await authFetch(url);
    if (!res.ok) throw new Error(`Download ${attachment.name}: ${res.status}`);
    return res.blob();
  }

  async function exportPersonal(): Promise<Blob> {
    const personal = roleMailbox('personal');
    if (!personal) return new Blob([], { type: 'application/mbox' });
    const ids = await queryAll('Email/query', [MAIL], { accountId, filter: { inMailbox: personal } });
    const found = await getMany<{ blobId: string; receivedAt: string }>(ids, { properties: ['blobId', 'receivedAt'] });
    found.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    const messages = [];
    for (const { blobId, receivedAt } of found) {
      const raw = await download({ name: 'message.eml', type: 'message/rfc822', size: 0, blobId });
      messages.push({ raw: bytesToText(new Uint8Array(await raw.arrayBuffer())), date: new Date(receivedAt) });
    }
    // Back to the very bytes: a message in another charset than UTF-8 comes out as it came in.
    const mbox = toMbox(messages);
    return new Blob([Uint8Array.from(mbox, (char) => char.charCodeAt(0))], { type: 'application/mbox' });
  }

  /** The HTML parts of one message, object URLs for the inline images it references, and whether its sender was verified. */
  async function html(email: Email): Promise<MessageHtml> {
    const [result] = await request(
      [MAIL],
      [
        [
          'Email/get',
          {
            accountId,
            ids: [email.id],
            properties: ['htmlBody', 'attachments', 'bodyValues', AUTHENTICATION_RESULTS],
            fetchHTMLBodyValues: true,
            maxBodyValueBytes: 5_000_000,
          },
          'h',
        ],
      ],
    );
    const [message] = result.list as (Pick<JmapEmail, 'htmlBody' | 'attachments' | 'bodyValues'> & {
      [AUTHENTICATION_RESULTS]: string[] | null;
    })[];
    if (!message) throw new Error(`Message ${email.id} not found`);
    const value = (part: JmapPart) => (part.partId && message.bodyValues[part.partId]?.value) || '';
    // A mixed message can interleave plain text parts with the HTML ones.
    const content = message.htmlBody
      .filter((part) => part.type === 'text/html' || part.type === 'text/plain')
      .map((part) => (part.type === 'text/html' ? value(part) : `<pre>${escapeHtml(value(part))}</pre>`))
      .join('\n');

    // Only the images the HTML refers to are downloaded. One that fails is left out, not the message.
    // Raster images only: any other part (HTML, SVG) would be served by the app's origin (images.ts).
    const referenced = new Map<string, JmapPart>();
    for (const part of [...message.htmlBody, ...message.attachments]) {
      const cid = part.cid?.replace(/^<|>$/g, '');
      if (cid && part.blobId && rasterType(part.type) && content.includes(`cid:${cid}`)) referenced.set(cid, part);
    }
    const inline: Record<string, string> = {};
    await Promise.all(
      [...referenced].map(async ([cid, part]) => {
        try {
          const blob = await download({
            name: part.name ?? cid,
            size: part.size,
            type: part.type,
            blobId: part.blobId ?? '',
          });
          const image = rasterImage(blob, part.type);
          if (image) inline[cid] = URL.createObjectURL(image);
        } catch (error) {
          console.warn(`Inline image ${cid} unavailable`, error);
        }
      }),
    );
    return { html: content, inline, unverified: failedAuthentication(message[AUTHENTICATION_RESULTS]) };
  }

  async function image(url: string): Promise<Blob> {
    const res = await authFetch(`/api/image?url=${encodeURIComponent(url)}`);
    if (!res.ok) throw new Error(`Image: ${res.status}`);
    return res.blob();
  }

  async function original(email: Email): Promise<string> {
    const [found] = await getMany<{ blobId: string }>([email.id], { properties: ['blobId'] });
    if (!found) throw new Error(`Message ${email.id} not found`);
    const raw = await download({ name: 'message.eml', type: 'message/rfc822', size: 0, blobId: found.blobId });
    // Mostly ASCII, encoded parts included: shown as UTF-8, a stray byte as a replacement character.
    return new TextDecoder().decode(await raw.arrayBuffer());
  }

  async function unsubscribeOptions(email: Email): Promise<Unsubscribe | null> {
    const urls = 'header:List-Unsubscribe:asURLs';
    const post = 'header:List-Unsubscribe-Post:asText';
    type Found = { [urls]: string[] | null; [post]: string | null };
    const [found] = await getMany<Found>([email.id], { properties: [urls, post] });
    return found ? unsubscribeFrom(found[urls], found[post]) : null;
  }

  async function unsubscribe(url: string): Promise<void> {
    const res = await authFetch('/api/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) throw new Error(`Unsubscribe: ${res.status}`);
  }

  /**
   * An update as a JMAP patch (RFC 8620 §5.3): only the keywords and mailboxes it changes, so what
   * another client changed meanwhile stays.
   */
  function jmapPatch(patch: EmailPatch): Args {
    const update: Args = {};
    if (patch.read !== undefined) update['keywords/$seen'] = patch.read || null;
    if (patch.starred !== undefined) update['keywords/$flagged'] = patch.starred || null;
    if (patch.answered !== undefined) update['keywords/$answered'] = patch.answered || null;
    if (patch.forwarded !== undefined) update['keywords/$forwarded'] = patch.forwarded || null;
    if (patch.folder?.to === 'personal') {
      const personal = roleMailbox('personal');
      if (!personal) throw new Error('No mailbox for personal');
      // Alone in it: a label is a folder too, which a delegate may open.
      update.mailboxIds = { [personal]: true };
      return update;
    }
    if (patch.folder) {
      const from = roleMailbox(patch.folder.from);
      const to = roleMailbox(patch.folder.to);
      if (!to) throw new Error(`No mailbox for ${patch.folder.to}`);
      if (from && from !== to) update[`mailboxIds/${from}`] = null;
      update[`mailboxIds/${to}`] = true;
    }
    for (const id of patch.labels?.add ?? []) update[`mailboxIds/${id}`] = true;
    for (const id of patch.labels?.remove ?? []) update[`mailboxIds/${id}`] = null;
    return update;
  }

  /** A draft or a message to send, as a JMAP Email (always created as a draft first). */
  async function toJmap(email: Email): Promise<Args> {
    const drafts = roleMailbox('drafts');
    if (!drafts) throw new Error('No drafts mailbox');
    const attachments = [];
    for (const a of email.attachments ?? []) {
      // One kept on the server, or a file picked in the composer.
      const blob = a.blobId ? { blobId: a.blobId, type: a.type } : a.file ? await upload(a.file) : null;
      if (blob) attachments.push({ blobId: blob.blobId, type: blob.type, name: a.name, disposition: 'attachment' });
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
        if (name === 'error')
          throw Object.assign(new Error(`JMAP error: ${JSON.stringify(args)}`), { type: args.type });
        refused.push(...Object.keys((args.notUpdated as Args | null) ?? {}));
        for (const [id, why] of Object.entries((args.notDestroyed as Record<string, { type: string }> | null) ?? {})) {
          if (why.type !== 'notFound') refused.push(id);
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
    if (refused.length > 0) throw new PartlyRefusedError(refused);
    return created;
  }

  /** See MailSource.bulk: the list's messages found by pages, then changed by as many as the server takes. */
  async function bulk(target: ListQuery | string[], patch: EmailPatch | null): Promise<string[]> {
    let ids: string[];
    if (Array.isArray(target)) {
      ids = target;
    } else {
      const filter = filterOf(target);
      if (!filter) return [];
      ids = await queryAll('Email/query', [MAIL], { accountId, filter });
    }
    if (ids.length === 0) return [];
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
    if (refused.length > 0) throw new PartlyRefusedError(refused, changed);
    return changed;
  }

  /** Stops a message held back, and puts it back in Drafts. */
  async function cancelHeld(email: Email) {
    const submission = held.get(email.id)?.submission;
    if (!submission) throw new Error(`${email.id} is not held back`);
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
        if (account !== accountId)
          return mailAccounts.some((a) => a.id === account) && ('Email' in types || 'Mailbox' in types);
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
        if (!res.ok || !res.body) throw new Error(`Event source: ${res.status}`);
        failures = 0;
        if (connectedBefore) onChange();
        connectedBefore = true;
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          // Anything, a ping included, shows the stream is alive.
          watch();
          buffer += value.replaceAll('\r', '');
          let end = buffer.indexOf('\n\n');
          while (end !== -1) {
            const event = buffer.slice(0, end);
            if (/^event:\s*state$/m.test(event) && concernsMail(event)) onChange();
            buffer = buffer.slice(end + 2);
            end = buffer.indexOf('\n\n');
          }
        }
      } catch {
        // Network error, silence or abort: tried again below unless unsubscribed.
      }
      window.clearTimeout(watchdog);
      if (stopped) return;
      failures++;
      // A second, doubling up to a minute, with some jitter: tabs cut off together don't come back together.
      const delay = Math.min(1000 * 2 ** (failures - 1), 60_000) + Math.random() * 1000;
      retry = window.setTimeout(connect, delay);
    };
    connect();

    // Back online: no need to wait for the next try.
    const reconnect = () => {
      if (retry !== undefined) connect();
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
        ? // The person's own storage, whichever mailbox is open.
          request([QUOTA], [['Quota/get', { accountId: ownId }, 'q']])
            .then(([result]) => storageOf(result.list as JmapQuota[]))
            .catch((error) => {
              console.warn('Storage quota unavailable', error);
              return null;
            })
        : null,
    ]);
    return { admin: info.admin, shared, storage, manageUrl: ACCOUNT_URL };
  }

  /** Amana's backend, on the app's origin like the mail server, with the same token. */
  async function backend(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await authFetch(path.startsWith('/') ? `/api${path}` : `/api/admin/${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.ok) return res;
    if (res.status === 403) throw new ForbiddenError();
    const reply: { error?: string; reason?: string } = await res.json().catch(() => ({}));
    const detail = reply.error ?? '';
    const refusal: AdminRefusal =
      reply.reason && REFUSALS.includes(reply.reason as AdminRefusal)
        ? (reply.reason as AdminRefusal)
        : res.status === 409
          ? method === 'PATCH'
            ? 'self'
            : 'taken'
          : res.status === 422
            ? 'invalid'
            : res.status === 404
              ? 'missing'
              : 'failed';
    throw new AdminError(refusal, detail || `Backend ${res.status}`);
  }

  const admin: AdminApi = {
    directory: async () => (await backend('GET', 'directory')).json(),
    createUser: async (user) => void (await backend('POST', 'users', user)),
    setEnabled: async (id, enabled) => void (await backend('PATCH', `users/${encodeURIComponent(id)}`, { enabled })),
    resetPassword: async (id, password) =>
      void (await backend('POST', `users/${encodeURIComponent(id)}/password`, { password })),
    setMember: async (group, user, member) =>
      void (await backend(
        member ? 'PUT' : 'DELETE',
        `groups/${encodeURIComponent(group)}/members/${encodeURIComponent(user)}`,
      )),
    setLimit: async (id, limit) => void (await backend('PUT', `storage/${encodeURIComponent(id)}`, { limit })),
    setAliases: async (id, aliases) => void (await backend('PUT', `aliases/${encodeURIComponent(id)}`, { aliases })),
    domains: async () => ((await (await backend('GET', 'domains')).json()) as { domains: AdminDomain[] }).domains,
    checkDomain: async (id) =>
      ((await (await backend('GET', `domains/${encodeURIComponent(id)}/check`)).json()) as { records: AdminDnsCheck[] })
        .records,
    createDomain: async (name) => void (await backend('POST', 'domains', { name })),
    deleteDomain: async (id) => void (await backend('DELETE', `domains/${encodeURIComponent(id)}`)),
    planDeparture: async (id, plan) => void (await backend('PUT', `users/${encodeURIComponent(id)}/departure`, plan)),
    cancelDeparture: async (id) => void (await backend('DELETE', `users/${encodeURIComponent(id)}/departure`)),
    setDelegates: async (id, delegates) =>
      void (await backend('PUT', `users/${encodeURIComponent(id)}/delegates`, { delegates })),
    createGroup: async (name) => void (await backend('POST', 'groups', { name })),
    deleteGroup: async (id) => void (await backend('DELETE', `groups/${encodeURIComponent(id)}`)),
  };

  // Accounts with calendars: the person's own, and those of the groups and colleagues sharing theirs.
  const ownCalendarsId: string | undefined = raw.primaryAccounts[CALENDARS];
  const calendarAccounts = Object.entries(raw.accounts as Record<string, { name: string; accountCapabilities: object }>)
    .filter(([, account]) => CALENDARS in account.accountCapabilities)
    .map(([id, account]) => ({ id, name: account.name, own: id === ownCalendarsId }));

  /** The person's addresses as a participant, the default one first: fetched once. */
  let participantAddresses: Promise<Contact[]> | null = null;
  const participantIdentities = () => {
    participantAddresses ??= (async () => {
      if (!ownCalendarsId) return [];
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
  /** Who organizes what the person invites to: their default participant address. */
  const organizer = async (): Promise<Contact> => {
    const [first] = await participantIdentities();
    if (!first) throw new Error('No participant identity');
    return first;
  };

  const setEvent = async (accountId: string, change: Args) => {
    // Invitations, changes and cancellations reach the participants, when there are some.
    await request([CALENDARS], [['CalendarEvent/set', { accountId, sendSchedulingMessages: true, ...change }, 's']]);
  };

  /**
   * An event as the server has it now, whole: a change keeps what the app does not show, and its
   * overrides are replaced whole (Stalwart patches none).
   */
  const currentEvent = async (event: CalendarEvent) => {
    const [result] = await request(
      [CALENDARS],
      [['CalendarEvent/get', { accountId: event.accountId, ids: [event.id] }, 'g']],
    );
    const [found] = result.list as JmapEvent[];
    if (!found) throw new Error('The event is gone');
    return found;
  };
  const overridesOf = async (event: CalendarEvent) => (await currentEvent(event)).recurrenceOverrides ?? {};

  /**
   * Of each account, the events begun before the periods read: the repeating ones (their
   * occurrences may reach any later period), null for the others (no later period shows them).
   * Read once, kept while the server says they did not change (CalendarEvent/changes since `state`).
   */
  const earlier = new Map<string, { state: string | null; events: Map<string, JmapEvent | null> }>();
  const earlierOf = (account: string) => {
    const kept = earlier.get(account) ?? { state: null, events: new Map<string, JmapEvent | null>() };
    earlier.set(account, kept);
    return kept;
  };
  /** Those changed or gone since they were read are read again; all of an account whose changes the server cannot tell. */
  const forgetChanged = async (accounts: string[]) => {
    const known = accounts.filter((account) => earlier.get(account)?.state);
    if (known.length === 0) return;
    const results = await requestAll(
      [CALENDARS],
      known.map(
        (account): Invocation => [
          'CalendarEvent/changes',
          { accountId: account, sinceState: earlier.get(account)?.state },
          account,
        ],
      ),
    ).catch(() => null);
    known.forEach((account, i) => {
      const changes = results?.[i];
      const kept = earlierOf(account);
      if (!changes?.newState || changes.hasMoreChanges) {
        earlier.delete(account);
        return;
      }
      for (const id of [...((changes.updated ?? []) as string[]), ...((changes.destroyed ?? []) as string[])])
        kept.events.delete(id);
      kept.state = changes.newState as string;
    });
  };

  /** The event a message carries, as the mail server reads it from the message's own mailbox. */
  const parsedOf = async (email: Email): Promise<JmapEvent | null> => {
    const part = email.attachments?.find((a) => isCalendarPart(a) && a.blobId);
    if (!part?.blobId) return null;
    const [parsed] = await request(
      [CALENDARS, CALENDARS_PARSE],
      [['CalendarEvent/parse', { accountId, blobIds: [part.blobId] }, 'p']],
    );
    return ((parsed.parsed as Record<string, JmapEvent[]> | null)?.[part.blobId] ?? [])[0] ?? null;
  };

  /** The event of this UID in the person's own calendars (where the server puts invitations), if there. */
  const storedOf = async (uid: string): Promise<JmapEvent | undefined> => {
    if (!ownCalendarsId) return undefined;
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

  async function defaultAlerts(shown: Calendar[], accounts: string[]) {
    const defaults = await requestAll(
      [CALENDARS],
      accounts.map(
        (account): Invocation => [
          'Calendar/get',
          {
            accountId: account,
            ids: shown.filter((c) => c.accountId === account).map((c) => c.id),
            properties: ['id', 'defaultAlertsWithTime', 'defaultAlertsWithoutTime'],
          },
          account,
        ],
      ),
      // A server without them: the events' own alerts only, never no calendar.
    ).catch((error) => {
      console.warn('Default alerts unavailable', error);
      return [] as Args[];
    });
    return new Map(
      defaults.flatMap((result, n) =>
        ((result.list ?? []) as (DefaultAlerts & { id: string })[]).map((c) => [`${accounts[n]}/${c.id}`, c]),
      ),
    );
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
      if (!ownCalendarsId) throw new Error('No calendar account in the session');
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
    async searchEvents(shown, text, zone) {
      if (!shown.length) return [];
      const accounts = [...new Set(shown.map((c) => c.accountId))];
      const [mine, defaults] = await Promise.all([
        participantIdentities().then((list) => list.map((c) => c.email)),
        defaultAlerts(shown, accounts),
      ]);
      const results = await Promise.all(
        shown.map(async (calendar) => {
          const { accountId } = calendar;
          const ids = await queryAll('CalendarEvent/query', [CALENDARS], {
            accountId,
            filter: { inCalendar: calendar.id, text },
          });
          const events = await getMany<JmapEvent>(
            ids,
            {},
            { method: 'CalendarEvent/get', using: [CALENDARS], account: accountId },
          );
          return events.flatMap((raw) => {
            const series = seriesOf(raw, calendar, mine, defaults.get(`${accountId}/${calendar.id}`));
            const event = occurrenceAt(series, null, zone);
            return event ? [event] : [];
          });
        }),
      );
      return results.flat().sort((a, b) => a.start.localeCompare(b.start));
    },
    async events(shown, from, to, floatingZone) {
      if (shown.length === 0) return [];
      // The events of the period, a day wider for whole days and floating times. Stalwart matches a
      // repeating event by its first occurrence only: those begun before are read too, once, and
      // kept (see `earlier`); their occurrences are computed here.
      const utc = (instant: number) => new Date(instant).toISOString().replace(/\.\d+Z$/, 'Z');
      const after = utc(from.getTime() - 864e5);
      const before = utc(to.getTime() + 864e5);
      const accounts = [...new Set(shown.map((c) => c.accountId))];
      await forgetChanged(accounts);
      // Every calendar's queries in one go, a further page only for one with more than the server returned.
      const query = (calendar: Calendar, filter: Args): Args => ({
        accountId: calendar.accountId,
        filter: { inCalendar: calendar.id, ...filter },
        // Where a floating event's times are read.
        timeZone: floatingZone,
        calculateTotal: true,
      });
      const filters: Args[] = [{ after, before }, { before: after }];
      const queries = shown.flatMap((calendar) =>
        filters.map(
          (filter, f): Invocation => ['CalendarEvent/query', query(calendar, filter), `q${calendar.id}-${f}`],
        ),
      );
      const firsts = await requestAll([CALENDARS], queries);
      const found = await Promise.all(
        queries.map(async ([, args], n) => {
          const ids = [...(firsts[n].ids as string[])];
          const total = (firsts[n].total as number | undefined) ?? 0;
          if (ids.length > 0 && ids.length < total)
            ids.push(...(await queryAll('CalendarEvent/query', [CALENDARS], args, ids.length)));
          return ids;
        }),
      );
      const inPeriod = shown.map((_, i) => found[2 * i]);
      const begunBefore = shown.map((_, i) => found[2 * i + 1]);
      // Those of the period, and those begun before not read yet.
      const wanted = shown.map((calendar, i) => [
        ...new Set([...inPeriod[i], ...begunBefore[i].filter((id) => !earlierOf(calendar.accountId).events.has(id))]),
      ]);
      // Then their events, in as few requests as the server's limits allow.
      const gets = shown.flatMap((calendar, i) =>
        chunks(wanted[i], session.maxObjectsInGet).map(
          (chunk): Invocation => ['CalendarEvent/get', { accountId: calendar.accountId, ids: chunk }, String(i)],
        ),
      );
      // The calendars' own alerts, for the events that use them.
      const [results, mine, alertsOfCalendar] = await Promise.all([
        requestAll([CALENDARS], gets),
        participantIdentities().then((list) => list.map((c) => c.email)),
        defaultAlerts(shown, accounts),
      ]);
      const read: Map<string, JmapEvent>[] = shown.map(() => new Map());
      results.forEach((result, n) => {
        const i = Number(gets[n][2]);
        const kept = earlierOf(shown[i].accountId);
        kept.state ??= (result.state as string | undefined) ?? null;
        for (const e of result.list as JmapEvent[]) read[i].set(e.id, e);
      });
      return shown.flatMap((calendar, i) => {
        const kept = earlierOf(calendar.accountId);
        // Of those begun before, only the repeating ones can reach the period: kept, the others remembered as such.
        for (const id of begunBefore[i]) {
          const e = read[i].get(id);
          if (e) kept.events.set(id, rulesOfEvent(e).length ? e : null);
          else {
            const repeating = kept.events.get(id);
            if (repeating) read[i].set(id, repeating);
          }
        }
        return occurrencesOfAll(
          [...read[i].values()].map((e) =>
            seriesOf(e, calendar, mine, alertsOfCalendar.get(`${calendar.accountId}/${calendar.id}`)),
          ),
          from,
          to,
          floatingZone,
        );
      });
    },
    async createEvent(next) {
      const { calendar } = next;
      await setEvent(calendar.accountId, {
        create: {
          e: { '@type': 'Event', calendarIds: { [calendar.id]: true }, ...jmapEventOf(next, await organizer()) },
        },
      });
    },
    async updateEvent(event, next, scope) {
      // Changed by its organizer only: anyone else's change would make the person its organizer.
      if (event.organizedElsewhere) throw new Error('The event is organized by someone else');
      if (event.occurrence && scope === 'occurrence') {
        const current = await currentEvent(event);
        const overrides = current.recurrenceOverrides ?? {};
        overrides[event.occurrence] = occurrenceChanged(
          overrides[event.occurrence],
          next,
          event.seriesZone,
          current.useDefaultAlerts ? null : current.alerts,
        );
        await setEvent(event.accountId, { update: { [event.id]: { recurrenceOverrides: overrides } } });
        return;
      }
      const [current, own] = await Promise.all([currentEvent(event), organizer()]);
      const before = {
        start: current.start,
        duration: current.duration ?? 'PT0S',
        rules: rulesOfEvent(current),
        timeZone: current.timeZone,
      };
      const timing = timingOf(next);
      const rules = rulesFor(next) ?? before.rules;
      const moved = rescheduled(before, { ...timing, rules });
      const patch: Args = {
        calendarIds: { [next.calendar.id]: true },
        ...jmapEventOf(next, own, current.participants, moved, current.useDefaultAlerts ? null : current.alerts),
      };
      // Its rules under the name the app writes them: not both.
      if (current.recurrenceRule && patch.recurrenceRules) patch.recurrenceRule = null;
      // A new version for those invited (RFC 5546 §2.1.4), whether or not the server counts it itself.
      if (moved && patch.participants) patch.sequence = (current.sequence ?? 0) + 1;
      if (current.recurrenceOverrides) {
        const overrides = overridesAfter(current.recurrenceOverrides, before, { ...timing, rules });
        patch.recurrenceOverrides = Object.keys(overrides).length ? overrides : null;
      }
      await setEvent(event.accountId, { update: { [event.id]: patch } });
    },
    async deleteEvent(event, scope) {
      if (event.occurrence && scope === 'occurrence') {
        const overrides = await overridesOf(event);
        overrides[event.occurrence] = { excluded: true };
        await setEvent(event.accountId, { update: { [event.id]: { recurrenceOverrides: overrides } } });
        return;
      }
      await setEvent(event.accountId, { destroy: [event.id] });
    },
    async fromMessage(email, floatingZone) {
      const invited = await parsedOf(email);
      if (!invited?.uid || !ownCalendarsId) return null;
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
      if (!parsed?.uid) throw new Error('No proposal');
      const stored = await storedOf(parsed.uid);
      if (!stored || !ownCalendarsId) throw new Error('The event is gone');
      const mine = (await participantIdentities()).map((p) => p.email);
      // Those invited hear of the new time.
      await setEvent(ownCalendarsId, { update: { [stored.id]: counterAccepted(parsed, stored, mine) } });
    },
    async declineCounter(email, note) {
      const parsed = await parsedOf(email);
      if (!parsed?.uid) throw new Error('No proposal');
      const stored = await storedOf(parsed.uid);
      if (!stored) throw new Error('The event is gone');
      const proposer = Object.values(parsed.participants ?? {}).find((p) => !p.roles?.owner);
      const proposerEmail = (proposer?.calendarAddress ?? proposer?.sendTo?.imip ?? '').replace(/^mailto:/i, '');
      if (!proposerEmail) throw new Error('No one proposed it');
      const organizer = (stored.organizerCalendarAddress ?? '').replace(/^mailto:/i, '') || me.email;
      const ics = declineCounterIcs(stored, parsed, organizer, { email: proposerEmail, name: proposer?.name });
      const blob = await upload(new File([ics], 'invite.ics', { type: 'text/calendar' }));
      const drafts = roleMailbox('drafts');
      const sent = roleMailbox('sent');
      if (!drafts || !sent) throw new Error('No drafts or sent mailbox');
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
                  from: [{ name: from?.name ?? me.name, email: from?.email ?? organizer }],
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
      if (!parsed || !calendar) throw new Error('Nothing to add');
      // Added, not sent: the organizer hears from the person when they answer.
      await request(
        [CALENDARS],
        [['CalendarEvent/set', { accountId: calendar.accountId, create: { e: eventToAdd(parsed, calendar.id) } }, 's']],
      );
    },
    async respond(event, status, scope) {
      if (!event.me) return;
      if (event.occurrence && scope === 'occurrence') {
        const overrides = await overridesOf(event);
        const current = overrides[event.occurrence];
        if (!current) {
          // Stalwart refuses an attendee adding an occurrence with scheduling messages (it reads it
          // as changing the series' dates), not changing one: the occurrence is added as it stands,
          // quietly, then answered.
          const now = event.participants.find((p) => p.key === event.me)?.status ?? 'needs-action';
          const added = { ...overrides, [event.occurrence]: answered({}, event.me, now) };
          await request(
            [CALENDARS],
            [
              [
                'CalendarEvent/set',
                { accountId: event.accountId, update: { [event.id]: { recurrenceOverrides: added } } },
                's',
              ],
            ],
          );
        }
        overrides[event.occurrence] = answered(current ?? {}, event.me, status);
        await setEvent(event.accountId, { update: { [event.id]: { recurrenceOverrides: overrides } } });
        return;
      }
      await setEvent(event.accountId, {
        update: { [event.id]: { [`participants/${event.me}/participationStatus`]: status } },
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

  // The person's own address book: the cards they keep, in the address book the server made them.
  const ownContactsId: string | undefined = raw.primaryAccounts[CONTACTS];
  /** Cards as last read, whole: a change keeps what the app does not show. */
  const rawCards = new Map<string, JmapCard>();
  let addressBookId: string | null = null;
  const defaultAddressBook = async (account: string) => {
    if (addressBookId) return addressBookId;
    const [result] = await request([CONTACTS], [['AddressBook/get', { accountId: account }, 'a']]);
    const books = result.list as { id: string; isDefault?: boolean }[];
    const found = books.find((b) => b.isDefault) ?? books[0];
    if (found) addressBookId = found.id;
    else {
      const [created] = await request(
        [CONTACTS],
        [['AddressBook/set', { accountId: account, create: { b: { name: 'Contacts' } } }, 's']],
      );
      addressBookId = (created.created as Record<string, { id: string }>).b.id;
    }
    return addressBookId;
  };
  const setCard = async (account: string, change: Args) =>
    (await request([CONTACTS], [['ContactCard/set', { accountId: account, ...change }, 's']]))[0];

  /** The ids of the cards read, by uid: how a group names its members. */
  const idsOfUids = () =>
    new Map([...rawCards.values()].flatMap((card) => (card.uid ? [[card.uid, card.id] as const] : [])));
  /**
   * A card's fields as JMAP keeps them; of a group, its name whole and its members by uid (those of
   * cards the app does not list, in another address book, kept).
   */
  const fieldsOf = (next: NewContactCard, previous?: JmapCard): Omit<JmapCard, 'id'> => {
    const fields = jmapCardOf(next, previous);
    if (next.kind !== 'group') return fields;
    const known = new Set([...rawCards.values()].map((card) => card.uid));
    const kept = Object.keys(previous?.members ?? {}).filter((uid) => !known.has(uid));
    const chosen = (next.members ?? []).flatMap((id) => rawCards.get(id)?.uid ?? []);
    return {
      ...fields,
      kind: 'group',
      name: { ...previous?.name, full: next.givenName.trim(), components: undefined },
      members: Object.fromEntries([...kept, ...chosen].map((uid) => [uid, true])),
    };
  };
  /** The card with its photo read from the server when it keeps it as a blob: shown as data, as the page may not fetch it. */
  async function withStoredPhoto(account: string, card: ContactCard, raw: JmapCard): Promise<ContactCard> {
    const blobId = photoBlobOf(raw.media);
    if (!blobId) return card;
    try {
      const url = session.downloadUrl
        .replace('{accountId}', encodeURIComponent(account))
        .replace('{blobId}', encodeURIComponent(blobId))
        .replace('{name}', 'photo')
        .replace('{type}', encodeURIComponent('application/octet-stream'));
      const res = await authFetch(url);
      if (!res.ok) return card;
      const blob = await res.blob();
      const type = Object.values(raw.media ?? {}).find((m) => m.blobId === blobId)?.mediaType ?? blob.type;
      if (!/^image\//i.test(type)) return card;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return { ...card, photo: `data:${type};base64,${btoa(binary)}` };
    } catch {
      // Without its photo: the initials show.
      return card;
    }
  }
  /** A new card's uid, made here: a group may name it at once. */
  const newUid = () => `urn:uuid:${crypto.randomUUID()}`;

  const contacts = (account: string): ContactsApi => ({
    async list() {
      const ids = await queryAll('ContactCard/query', [CONTACTS], { accountId: account });
      const cards = await getMany<JmapCard>(
        ids,
        { properties: CARD_PROPERTIES },
        { method: 'ContactCard/get', using: [CONTACTS], account },
      );
      rawCards.clear();
      for (const card of cards) rawCards.set(card.id, card);
      const idOfUid = idsOfUids();
      return sortCards(await Promise.all(cards.map((card) => withStoredPhoto(account, cardOf(card, idOfUid), card))));
    },
    async createMany(list) {
      const book = await defaultAddressBook(account);
      // A hundred a call: well within what servers take in one /set.
      for (const batch of chunks(list, 100)) {
        const create = Object.fromEntries(
          batch.map((next, i) => [`c${i}`, { addressBookIds: { [book]: true }, uid: newUid(), ...fieldsOf(next) }]),
        );
        const result = await setCard(account, { create });
        if (result.notCreated && Object.keys(result.notCreated as object).length > 0)
          throw new Error('Some cards were refused');
      }
    },
    async create(next) {
      const fields = { uid: newUid(), ...fieldsOf(next) };
      const card = { addressBookIds: { [await defaultAddressBook(account)]: true }, ...fields };
      const result = await setCard(account, { create: { c: card } });
      const id = (result.created as Record<string, { id: string }>).c.id;
      const created = { id, ...fields };
      rawCards.set(id, created);
      return cardOf(created, idsOfUids());
    },
    async update(card, next) {
      const patch = fieldsOf(next, rawCards.get(card.id));
      await setCard(account, { update: { [card.id]: patch } });
      const updated = { ...rawCards.get(card.id), id: card.id, ...patch };
      rawCards.set(card.id, updated);
      return cardOf(updated, idsOfUids());
    },
    async remove(card) {
      await setCard(account, { destroy: [card.id] });
      rawCards.delete(card.id);
    },
    directory: async () => withGroupNames(await (await backend('GET', '/directory')).json()),
  });

  const setSignature = async (identity: Contact, signature: string) => {
    const found = identities.find((i) => sameAddress(i, identity));
    if (!found) throw new Error(`No identity ${identity.email}`);
    // A delegated mailbox's identities are the person's own (loadMailboxes).
    const account = delegated ? ownId : accountId;
    await request(
      [MAIL, SUBMISSION],
      [['Identity/set', { accountId: account, update: { [found.id]: { textSignature: signature } } }, 's']],
    );
    found.signature = signature;
  };

  // The automatic reply of the person's own mailbox, and their filters. The mail server runs one
  // Sieve script per account: both live in Amana's (sieve.ts). Its own automatic reply
  // (VacationResponse) is only read, when something else turned it on (a departure, another app).
  const ownCapabilities = (raw.accounts[ownId]?.accountCapabilities as object | undefined) ?? {};
  const hasVacation = VACATION in ownCapabilities;
  const hasSieve = SIEVE in ownCapabilities;

  /** Amana's script on the server: its id, whether it runs, and what it holds. */
  async function readSieve(): Promise<{ id: string | null; active: boolean; state: SieveState | null }> {
    const [result] = await request([SIEVE], [['SieveScript/get', { accountId: ownId }, 'g']]);
    const script = (result.list as { id: string; name: string; blobId: string; isActive: boolean }[]).find(
      (s) => s.name === SCRIPT_NAME,
    );
    if (!script) return { id: null, active: false, state: null };
    const url = session.downloadUrl
      .replace('{accountId}', encodeURIComponent(ownId))
      .replace('{blobId}', encodeURIComponent(script.blobId))
      .replace('{name}', SCRIPT_NAME)
      .replace('{type}', encodeURIComponent('text/plain'));
    const res = await authFetch(url);
    if (!res.ok) throw new Error(`Sieve script: ${res.status}`);
    return { id: script.id, active: script.isActive, state: readScript(await res.text()) };
  }

  /** The server's own automatic reply, as the form shows one. */
  async function serverVacation(): Promise<Vacation | null> {
    if (!hasVacation) return null;
    const [result] = await request([VACATION], [['VacationResponse/get', { accountId: ownId }, 'v']]);
    const v = (result.list as Args[])[0] ?? {};
    const day = (instant: unknown) => (typeof instant === 'string' ? isoDate(new Date(instant)) : null);
    return {
      enabled: v.isEnabled === true,
      from: day(v.fromDate),
      // It stops at the midnight after the last day: that day is the one before.
      until: typeof v.toDate === 'string' ? day(new Date(Date.parse(v.toDate) - 1).toISOString()) : null,
      subject: typeof v.subject === 'string' ? v.subject : '',
      text: typeof v.textBody === 'string' ? v.textBody : '',
    };
  }

  /** What the settings show: Amana's script, unless the server's own reply was turned on since. */
  async function currentSieve(): Promise<SieveState> {
    const [{ state }, server] = await Promise.all([readSieve(), serverVacation()]);
    return {
      rules: state?.rules ?? [],
      vacation: server?.enabled ? server : (state?.vacation ?? NO_VACATION),
    };
  }

  /** Writes Amana's script and makes it the one that runs; removes it when it would do nothing. */
  async function writeSieve(next: SieveState) {
    // Folders and labels of the person's own mailbox, whichever is open.
    const [mailboxResult] = await request(
      [MAIL],
      [['Mailbox/get', { accountId: ownId, properties: ['name', 'role'] }, 'm']],
    );
    const own = mailboxResult.list as JmapMailbox[];
    const target = (id: string) => {
      const role = (ROLES as Record<string, string>)[id];
      const found = role ? own.find((m) => m.role === role) : own.find((m) => m.id === id);
      return found ? { id: found.id, name: found.name } : null;
    };
    const text = buildScript(next, {
      target,
      zone: zoneOffset(next.vacation.from ? new Date(`${next.vacation.from}T12:00`) : new Date()),
    });
    const current = await readSieve();
    // The server's own reply, once copied into Amana's script, must not run instead of it.
    if ((await serverVacation())?.enabled) {
      await request(
        [VACATION],
        [['VacationResponse/set', { accountId: ownId, update: { singleton: { isEnabled: false } } }, 'v']],
      );
    }
    if (text === null) {
      if (!current.id) return;
      if (current.active)
        await request([SIEVE], [['SieveScript/set', { accountId: ownId, onSuccessDeactivateScript: true }, 'd']]);
      await request([SIEVE], [['SieveScript/set', { accountId: ownId, destroy: [current.id] }, 'x']]);
      return;
    }
    const script = current.id
      ? { update: { [current.id]: { blobId: '#b' } }, onSuccessActivateScript: current.id }
      : { create: { s: { name: SCRIPT_NAME, blobId: '#b' } }, onSuccessActivateScript: '#s' };
    await request(
      [SIEVE, BLOB],
      [
        [
          'Blob/upload',
          { accountId: ownId, create: { b: { data: [{ 'data:asText': text }], type: 'application/sieve' } } },
          'u',
        ],
        ['SieveScript/set', { accountId: ownId, ...script }, 's'],
      ],
    );
  }

  /**
   * Changes the script from what it holds now, one change after the other: the reply and the
   * filters are saved apart, and one saved while the other is would otherwise put it back as it was.
   */
  let sieveQueue: Promise<unknown> = Promise.resolve();
  const changeSieve = (change: (state: SieveState) => SieveState): Promise<void> => {
    const next = sieveQueue.then(async () => writeSieve(change(await currentSieve())));
    sieveQueue = next.catch(() => {});
    return next;
  };

  const vacation: VacationApi = hasSieve
    ? {
        get: async () => (await currentSieve()).vacation,
        set: (next) => changeSieve((state) => ({ ...state, vacation: next })),
      }
    : {
        get: async () => (await serverVacation()) ?? NO_VACATION,
        async set(next) {
          const midnight = (day: string, shift = 0) => addDays(new Date(`${day}T00:00`), shift).toISOString();
          const patch = {
            isEnabled: next.enabled,
            fromDate: next.from ? midnight(next.from) : null,
            toDate: next.until ? midnight(next.until, 1) : null,
            subject: next.subject.trim() || null,
            textBody: next.text,
            htmlBody: null,
          };
          await request(
            [VACATION],
            [['VacationResponse/set', { accountId: ownId, update: { singleton: patch } }, 's']],
          );
        },
      };

  const filters: FiltersApi = {
    list: async () => (await currentSieve()).rules,
    save: (rules) => changeSieve((state) => ({ ...state, rules })),
  };

  const personal: PersonalApi = {
    profile: async (id) => (await backend('GET', id ? `/profiles/${encodeURIComponent(id)}` : '/me/profile')).json(),
    saveProfile: async (profile) => void (await backend('PUT', '/me/profile', profile)),
    settings: async () => (await backend('GET', '/me')).json(),
    setDelegates: async (delegates) => void (await backend('PUT', '/me/delegates', { delegates })),
  };

  return {
    timu: createTimuApi(authFetch),
    exportPersonal,
    setSignature,
    vacation: hasVacation || hasSieve ? vacation : undefined,
    // Filters sort the person's own mail, with its labels: offered from their own mailbox only.
    filters: hasSieve && accountId === ownId ? filters : undefined,
    admin,
    personal,
    calendars: calendarAccounts.length > 0 ? calendars : undefined,
    contacts: ownContactsId ? contacts(ownContactsId) : undefined,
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
    upload: uploadWithProgress,
    limits,
    account,
    signOut: auth.signOut,
  };
}
