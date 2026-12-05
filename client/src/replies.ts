import { emptyDraft, formatAddress, formatSubject, forwardBody } from './compose';
import { previewOf, sameAddress } from './format';
import type { Messages } from './i18n/fr';
import { quoteMessage, threadOf } from './threads';
import type { Contact, Draft, Email, Identity, StorageFolder } from './types';

/** How a message is quoted in an answer: its sender and date, as the person reads them. */
export interface Quoting {
  t: Messages;
  formatFull(iso: string): string;
}

/** Mail list references so a reply stays in its conversation. */
const referencesOf = (email: Email) => [...(email.references ?? []), ...(email.messageId ? [email.messageId] : [])];

const quote = (email: Email, body: string, { t, formatFull }: Quoting) =>
  // Sent to others: the sender as they are, never "Me".
  `\n\n\n${quoteMessage(body, t.quoteHeader(formatFull(email.date), formatAddress(email.from)))}`;

/**
 * Replying to my own message goes to its recipients; "all" adds everyone else (minus me) in Cc.
 * The reply is sent as the address the message was sent as, or to, or came through: a shared
 * mailbox answers as itself.
 */
export function replyDraft(email: Email, body: string, all: boolean, identities: Identity[], quoting: Quoting): Draft {
  const isMine = (c: Contact) => identities.some((i) => sameAddress(i, c));
  const fromMe = isMine(email.from);
  const recipients = [...email.to, ...(email.cc ?? [])];
  const others = recipients.filter((c) => !isMine(c) && !sameAddress(c, email.from));
  // Not among them (a list, a Bcc, an alias): the address the server delivered it to.
  const delivered = email.headers?.deliveredTo ?? [];
  const as = fromMe
    ? email.from
    : (identities.find((i) => recipients.some((c) => sameAddress(c, i))) ??
      identities.find((i) => delivered.some((address) => address.toLowerCase() === i.email.toLowerCase())));
  return {
    threadId: threadOf(email),
    from: as && identities.find((i) => sameAddress(i, as)),
    to: fromMe ? email.to : (email.replyTo ?? [email.from]),
    cc: all ? (fromMe ? (email.cc ?? []) : others) : [],
    // My own blind copies stay blind: only a reply to all of my message goes to them again.
    bcc: all && fromMe ? (email.bcc ?? []) : [],
    subject: formatSubject(email.subject, 'reply'),
    body: quote(email, body, quoting),
    attachments: [],
    references: referencesOf(email),
    answering: { id: email.id, as: 'answered' },
  };
}

/** A message forwarded with its attachments, its text below. */
export function forwardDraft(email: Email, body: string, { t, formatFull }: Quoting): Draft {
  return {
    ...emptyDraft,
    subject: formatSubject(email.subject, 'forward'),
    body: forwardBody(email, body, t, formatFull(email.date)),
    attachments: email.attachments ?? [],
    answering: { id: email.id, as: 'forwarded' },
  };
}

/** A draft saved again to finish it: as it was kept, the message it answers when that one is loaded. */
export function resumedDraft(email: Email, body: string, html: string | undefined, emails: Email[]): Draft {
  const replied = email.references?.at(-1);
  const original = replied && emails.find((e) => e.messageId === replied);
  return {
    html,
    id: email.id,
    threadId: email.threadId,
    from: email.from,
    to: email.to,
    cc: email.cc ?? [],
    bcc: email.bcc ?? [],
    subject: email.subject,
    body,
    attachments: email.attachments ?? [],
    references: email.references,
    answering: original ? { id: original.id, as: 'answered' } : undefined,
  };
}

/** The message a draft becomes once kept in `folder`, as the list shows it until the server answers. */
export function storedEmail(value: Draft, folder: StorageFolder, me: Contact, scheduled?: string): Email {
  const id = crypto.randomUUID();
  return {
    id,
    threadId: value.threadId ?? id,
    folder,
    from: value.from ?? me,
    to: value.to,
    cc: value.cc,
    bcc: value.bcc.length > 0 ? value.bcc : undefined,
    // "(No subject)" is only what the app shows: the message goes without one.
    subject: value.subject.trim(),
    html: value.html,
    hasHtml: value.html !== undefined || undefined,
    body: value.body,
    preview: previewOf(value.body),
    date: new Date().toISOString(),
    read: true,
    starred: false,
    labels: [],
    attachments: value.attachments.length > 0 ? value.attachments : undefined,
    references: value.references,
    scheduled,
  };
}

/** A message that failed to send, back in the editor as it was written. */
export function draftOfFailed(email: Email): Draft {
  return {
    threadId: email.threadId,
    from: email.from,
    to: email.to,
    cc: email.cc ?? [],
    bcc: email.bcc ?? [],
    subject: email.subject,
    // Created here: the text is known.
    body: email.body ?? '',
    attachments: email.attachments ?? [],
    references: email.references,
  };
}
