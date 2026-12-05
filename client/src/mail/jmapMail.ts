import { CATEGORY_KEYWORDS, type Category, SORTED_KEYWORD } from '../categories';
import type { AccountDetails, Contact, Email, StorageFolder } from '../types';

/** Messages and mailboxes as the mail server keeps them (RFC 8621), and as the app reads them. */

/** Mailbox metadata namespace where the app keeps label colours. */
export const APP_NAMESPACE = 'app.amana';

export interface Principal {
  type: string;
  description: string | null;
  email: string | null;
}

export interface JmapMailbox {
  id: string;
  name: string;
  role: string | null;
  parentId?: string | null;
  metadata?: Record<string, Record<string, string>>;
}

export interface JmapAddress {
  name: string | null;
  email: string;
}

export interface JmapPart {
  partId: string | null;
  blobId: string | null;
  size: number;
  name: string | null;
  type: string;
  cid: string | null;
  disposition: string | null;
}

/** Every instance, topmost first: the first is the one the receiving server added (authentication.ts). */
export const AUTHENTICATION_RESULTS = 'header:Authentication-Results:asText:all';

export interface JmapEmail {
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
  if (sizes.length === 0) {
    return null;
  }
  const tightest = sizes.reduce((a, b) => (b.used / b.hardLimit > a.used / a.hardLimit ? b : a));
  return { used: tightest.used, limit: tightest.hardLimit };
}

/** What is kept of a message between loads: its list fields. */
export type Cached = Omit<JmapEmail, 'textBody' | 'htmlBody' | 'bodyValues'> & { hasHtml: boolean };

export const EMAIL_PROPERTIES = [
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
export const ROLES: Record<Exclude<StorageFolder, 'personal'>, string> = {
  inbox: 'inbox',
  drafts: 'drafts',
  sent: 'sent',
  archive: 'archive',
  spam: 'junk',
  trash: 'trash',
};

/** When a message sits in several role mailboxes, the first one wins. */
export const FOLDER_PRIORITY: Exclude<StorageFolder, 'personal'>[] = [
  'drafts',
  'trash',
  'spam',
  'inbox',
  'sent',
  'archive',
];

/** Marks, in the app's metadata, the folder a person keeps personal (sync/src/delegation.rs reads it). */
export const PERSONAL_KEY = 'personal';

function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return (doc.body.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
}

export const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function toCached({ htmlBody, ...email }: Omit<JmapEmail, 'textBody' | 'bodyValues'>): Cached {
  return { ...email, hasHtml: htmlBody.some((part) => part.type === 'text/html') };
}

/** Bytes as a string of one character each (0 to 255), which any charset survives unchanged. */
export function bytesToText(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return text;
}

/** The text parts of a message, the HTML ones turned into text. */

export function textOf({ textBody, bodyValues }: Pick<JmapEmail, 'textBody' | 'bodyValues'>): string {
  return textBody
    .map((part) => {
      const value = (part.partId && bodyValues[part.partId]?.value) || '';
      return part.type === 'text/html' ? htmlToText(value) : value;
    })
    .join('\n\n')
    .trim();
}

/** The inbox tab kept in a message's keywords; undefined when not sorted yet. */
export function categoryIn(keywords: Record<string, boolean>): Category | undefined {
  if (!keywords[SORTED_KEYWORD]) {
    return undefined;
  }
  const found = Object.entries(CATEGORY_KEYWORDS).find(([, keyword]) => keywords[keyword]);
  return found ? (found[0] as Category) : 'primary';
}

/** Messages sorted per request by the inbox sort. */
export const SORT_BATCH = 500;

/** The headers sorting reads. */
export function headersOf(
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

export const toContact = (a: JmapAddress): Contact => ({ name: a.name || a.email.split('@')[0], email: a.email });
export const toAddress = (c: Contact): JmapAddress => ({ name: c.name || null, email: c.email });
