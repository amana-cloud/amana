import type { Messages } from './i18n/fr';
import type { Contact, Draft, Email } from './types';

export const emptyDraft: Draft = { to: [], cc: [], bcc: [], subject: '', body: '', attachments: [] };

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
