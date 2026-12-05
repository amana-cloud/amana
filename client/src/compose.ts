import { stripAccents } from './format';
import type { Messages } from './i18n/fr';
import type { Contact, Draft, Email } from './types';

/** The key shortcuts are pressed with: Command on Apple's systems, Ctrl elsewhere. */
export const MOD_KEY = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl';

export const emptyDraft: Draft = { to: [], cc: [], bcc: [], subject: '', body: '', attachments: [] };

/**
 * Prefixes mail clients put before a subject, in the languages they write them in. Ambiguous ones
 * (a single "R", shared or English-looking words) count only before a colon, as all of these do.
 */
const REPLY_PREFIXES = [
  'Re',
  'Réf',
  'Ref',
  'Rép',
  'R',
  'AW',
  'SV',
  'Antw',
  'VS',
  'Vá',
  'RIF',
  'Odp',
  'Atb',
  'BLS',
  'YNT',
  'ΑΠ',
  'ΣΧΕΤ',
  'השב',
  'תשובה',
  'رد',
  '回复',
  '回覆',
];
const FORWARD_PREFIXES = [
  'Fwd',
  'Fw',
  'TR',
  'WG',
  'Doorst',
  'RV',
  'VB',
  'VL',
  'TRS',
  'Pārs',
  'İLT',
  'YML',
  'Továbbítás',
  'ΠΡΘ',
  'הועבר',
  'העברה',
  'إعادة توجيه',
  '转发',
  '轉寄',
];

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** One prefix: "Re:", "RE :", "Re[2]:", "Réf. :". */
const prefixOf = (words: string[]) => `(?:${words.map(escapeRegex).join('|')})(?:\\[\\d+\\])?\\.?\\s?:\\s*`;
const STARTS = {
  reply: new RegExp(`^\\s*${prefixOf(REPLY_PREFIXES)}`, 'i'),
  forward: new RegExp(`^\\s*${prefixOf(FORWARD_PREFIXES)}`, 'i'),
};
const ALL = new RegExp(`^(?:\\s*${prefixOf([...REPLY_PREFIXES, ...FORWARD_PREFIXES])})+`, 'i');

/**
 * The subject of a reply or a forward: "Re: " or "Fwd: " before it, unless it starts with one of
 * the same kind already, in whatever language ("AW: ", "TR : "), so they never pile up.
 */
export function formatSubject(subject: string, kind: 'reply' | 'forward'): string {
  if (STARTS[kind].test(subject)) {
    return subject;
  }
  return `${kind === 'reply' ? 'Re' : 'Fwd'}: ${subject.trim()}`;
}

/** A subject without the reply and forward prefixes before it: what a conversation is called. */
export const bareSubject = (subject: string) => subject.replace(ALL, '') || subject;

/**
 * Words saying a file comes with the message, in French and English: in what the person wrote,
 * not in the message quoted or forwarded below, nor in their signature.
 */
const MENTIONS =
  /\b(pieces?[\s-]+jointes?|pj|ci[\s-]+joint(e|s|es)?|je (te |vous )?joins|attach(ed|ing|ment|ments)?|enclosed)\b/i;

export function mentionsAttachment(body: string): boolean {
  const written = body.split(/\n-- \n|\n\n\n/)[0];
  return MENTIONS.test(stripAccents(written));
}

/** An address as a header shows it: "Camille Laurent <camille@example.org>". */
export const formatAddress = (contact: Contact) =>
  contact.name && contact.name !== contact.email ? `${contact.name} <${contact.email}>` : contact.email;

/**
 * The body of a forward: room to write, then the message whole (its own quotes included), under
 * the headers that say where it comes from, as mail clients set it apart.
 */
export function forwardBody(email: Email, body: string, t: Messages, date: string): string {
  const list = (contacts: Contact[] | undefined) => (contacts ?? []).map(formatAddress).join(', ');
  const headers = [
    t.field(t.from, formatAddress(email.from)),
    t.field(t.date, date),
    t.field(t.subject, email.subject || t.noSubject),
    t.field(t.to, list(email.to)),
    ...(email.cc?.length ? [t.field(t.cc, list(email.cc))] : []),
  ];
  return `\n\n\n---------- ${t.forwardedMessage} ----------\n${headers.join('\n')}\n\n${body}`;
}

export function isEmptyDraft(draft: Draft): boolean {
  return (
    !draft.to.length &&
    !draft.cc.length &&
    !draft.bcc.length &&
    !draft.subject.trim() &&
    !draft.body.trim() &&
    !draft.attachments.length
  );
}
