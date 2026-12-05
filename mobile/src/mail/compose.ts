// Pure helpers for writing mail: no React Native here, so `node --test` can load this file.

export type Address = { email: string; name?: string | null };

/** What the composer is for, and the message it starts from. */
export type ComposeKind = 'new' | 'reply' | 'replyAll' | 'forward' | 'draft';

/** The parts of a received message that a reply or a forward is built from. */
export type Source = {
  id: string;
  subject: string;
  from: Address[] | null;
  to: Address[] | null;
  cc: Address[] | null;
  replyTo: Address[] | null;
  messageId: string[] | null;
  references: string[] | null;
  receivedAt: string;
  body: string;
};

export type Attachment = { blobId: string; name: string | null; type: string; size: number };

export type Outgoing = {
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  body: string;
  attachments: Attachment[];
  /** The message answered or forwarded, below what the person writes: joined to it when sent. */
  quote: string;
  inReplyTo: string[] | null;
  references: string[] | null;
  /** The message this one answers or forwards: it gets the matching keyword once sent. */
  answering: { id: string; keyword: '$answered' | '$forwarded' } | null;
};

export const emptyOutgoing: Outgoing = {
  to: [],
  cc: [],
  bcc: [],
  subject: '',
  body: '',
  attachments: [],
  quote: '',
  inReplyTo: null,
  references: null,
  answering: null,
};

const REPLY = /^\s*(?:re|réf|ref|rép|r|aw|sv|antw|vs|odp)(?:\[\d+\])?\.?\s?:\s*/i;
const FORWARD = /^\s*(?:fwd|fw|tr|wg|rv|vb|vl|trs)(?:\[\d+\])?\.?\s?:\s*/i;

/** "Re: " or "Fwd: " before the subject, unless one of the same kind (in any language) is already there. */
export function prefixSubject(subject: string, kind: 'reply' | 'forward') {
  const pattern = kind === 'reply' ? REPLY : FORWARD;
  if (pattern.test(subject)) {
    return subject;
  }
  return `${kind === 'reply' ? 'Re' : 'Fwd'}: ${subject.trim()}`;
}

/** The text the author wrote, and the trailing quote they carried ("> …", with its "a écrit :" line). */
export function splitQuote(body: string): { main: string; quote: string | null } {
  const lines = body.split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line === '') {
      continue;
    }
    if (!line.startsWith('>')) {
      break;
    }
    start = i;
  }
  if (start === -1) {
    return { main: body, quote: null };
  }
  let above = start - 1;
  while (above >= 0 && lines[above].trim() === '') {
    above--;
  }
  if (above >= 0 && /(a écrit|wrote)\s*:\s*$/.test(lines[above])) {
    start = above;
  }
  return { main: lines.slice(0, start).join('\n').trimEnd(), quote: lines.slice(start).join('\n') };
}

export const sameAddress = (a: Address, b: Address) => a.email.toLowerCase() === b.email.toLowerCase();

/** An address as a header shows it: "Camille Laurent <camille@example.org>". */
export const formatAddress = (a: Address) => (a.name && a.name !== a.email ? `${a.name} <${a.email}>` : a.email);

const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/** Addresses typed in a field, separated by commas, semicolons or lines; what does not parse is returned apart. */
export function parseAddresses(text: string): { list: Address[]; invalid: string[] } {
  const list: Address[] = [];
  const invalid: string[] = [];
  for (const raw of text.split(/[,;\n]/)) {
    const token = raw.trim();
    if (!token) {
      continue;
    }
    const named = token.match(/^"?([^"<]*?)"?\s*<([^>]+)>$/);
    const email = (named ? named[2] : token).trim();
    const name = named?.[1].trim() || null;
    if (!EMAIL.test(email)) {
      invalid.push(token);
    } else if (!list.some((a) => sameAddress(a, { email }))) {
      list.push(name ? { email, name } : { email });
    }
  }
  return { list, invalid };
}

export const addressText = (list: Address[]) => list.map(formatAddress).join(', ');

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A mailto: link (RFC 6068) as a new message: recipients, subject and text. */
export function parseMailto(href: string): Outgoing {
  const [path, query = ''] = href.replace(/^mailto:/i, '').split('?', 2);
  const draft: Outgoing = { ...emptyOutgoing, to: parseAddresses(safeDecode(path)).list };
  // Not URLSearchParams: "+" is a plus in a mailto, not a space.
  for (const pair of query.split('&')) {
    const [key, value = ''] = pair.split('=', 2);
    const name = key.toLowerCase();
    if (name === 'to') {
      draft.to = unique([...draft.to, ...parseAddresses(safeDecode(value)).list]);
    } else if (name === 'cc') {
      draft.cc = unique([...draft.cc, ...parseAddresses(safeDecode(value)).list]);
    } else if (name === 'subject') {
      draft.subject = safeDecode(value);
    } else if (name === 'body') {
      draft.body = safeDecode(value);
    }
  }
  return draft;
}

function unique(list: Address[], except: Address[] = []) {
  const kept: Address[] = [];
  for (const a of list) {
    if (except.some((e) => sameAddress(e, a)) || kept.some((k) => sameAddress(k, a))) {
      continue;
    }
    kept.push(a);
  }
  return kept;
}

/**
 * Who a reply goes to. Replying to my own message goes back to its recipients; otherwise to the
 * Reply-To, or the sender. Replying to all adds everyone else in Cc, never me.
 */
export function replyRecipients(message: Source, me: string, all: boolean) {
  const self = { email: me };
  const from = message.from ?? [];
  const fromMe = from.some((a) => sameAddress(a, self));
  const to = unique(
    fromMe ? (message.to ?? []) : message.replyTo?.length ? message.replyTo : from,
    fromMe ? [] : [self],
  );
  if (!all) {
    return { to, cc: [] };
  }
  const everyone = fromMe ? (message.cc ?? []) : [...(message.to ?? []), ...(message.cc ?? [])];
  return { to, cc: unique(everyone, [...to, self]) };
}

/** The words a reply or a forward writes, in the person's language. */
export type Labels = {
  date: (iso: string) => string;
  /** The line above a reply's quote; `who` is null when the sender is unknown. */
  wrote: (date: string, who: string | null) => string;
  forwarded: string;
  noSubject: string;
  header: (name: 'from' | 'date' | 'subject' | 'to' | 'cc', value: string) => string;
};

function references(message: Source) {
  return {
    inReplyTo: message.messageId?.length ? message.messageId : null,
    references: message.messageId?.length ? [...(message.references ?? []), ...message.messageId] : null,
  };
}

/** The draft a reply starts from: the recipients, the subject, and the message quoted below room to write. */
export function replyDraft(message: Source, me: string, all: boolean, labels: Labels): Outgoing {
  const sender = message.from?.[0];
  const header = labels.wrote(labels.date(message.receivedAt), sender ? formatAddress(sender) : null);
  const quoted = splitQuote(message.body)
    .main.split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
  return {
    ...emptyOutgoing,
    ...replyRecipients(message, me, all),
    subject: prefixSubject(message.subject, 'reply'),
    quote: `${header}\n${quoted}`,
    ...references(message),
    answering: { id: message.id, keyword: '$answered' },
  };
}

/** The draft a forward starts from: room to write, then the whole message under its headers. */
export function forwardDraft(message: Source, attachments: Attachment[], labels: Labels): Outgoing {
  const headers = [
    labels.header('from', addressText(message.from ?? [])),
    labels.header('date', labels.date(message.receivedAt)),
    labels.header('subject', message.subject || labels.noSubject),
    labels.header('to', addressText(message.to ?? [])),
    ...(message.cc?.length ? [labels.header('cc', addressText(message.cc))] : []),
  ];
  return {
    ...emptyOutgoing,
    subject: prefixSubject(message.subject, 'forward'),
    quote: `${labels.forwarded}\n${headers.join('\n')}\n\n${message.body}`,
    attachments,
    answering: { id: message.id, keyword: '$forwarded' },
  };
}

export function isEmpty(o: Outgoing) {
  return (
    !o.to.length &&
    !o.cc.length &&
    !o.bcc.length &&
    !o.subject.trim() &&
    !o.body.trim() &&
    !o.quote &&
    !o.attachments.length
  );
}

/** The text a message is sent with: what the person wrote, then the message it answers or forwards. */
export function fullBody(o: Pick<Outgoing, 'body' | 'quote'>) {
  return o.quote ? `${o.body.replace(/\s+$/, '')}\n\n${o.quote}` : o.body;
}

const normalizeName = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** A message counts half as much every this many days: who one writes with lately comes first. */
const HALF_LIFE_DAYS = 30;

/** Everyone in these messages except me, the most written with (often, and lately) first. */
export function collectContacts(
  messages: { receivedAt: string; from: Address[] | null; to: Address[] | null; cc?: Address[] | null }[],
  me: string,
  now = Date.now(),
): Address[] {
  const seen = new Map<string, { contact: Address; weight: number }>();
  for (const m of messages) {
    const days = Math.max(0, (now - Date.parse(m.receivedAt)) / 86_400_000);
    const weight = 0.5 ** (days / HALF_LIFE_DAYS) || 0;
    for (const contact of [...(m.from ?? []), ...(m.to ?? []), ...(m.cc ?? [])]) {
      const key = contact.email.toLowerCase();
      const entry = seen.get(key);
      if (entry) {
        entry.weight += weight;
        if (!entry.contact.name && contact.name) {
          entry.contact = contact;
        }
      } else {
        seen.set(key, { contact, weight });
      }
    }
  }
  seen.delete(me.toLowerCase());
  return [...seen.values()].sort((a, b) => b.weight - a.weight).map((e) => e.contact);
}

/** Words of a name or an address: "camille.laurent@example.org" → camille, laurent, example, org. */
const nameWords = (value: string) => normalizeName(value).split(/[\s.@_+'’-]+/);

/**
 * Contacts whose name or address holds `text`, minus those already chosen: first those where a
 * word starts with it ("lau" for Camille Laurent), then the others, each in the order given.
 */
export function suggestContacts(contacts: Address[], text: string, exclude: Address[], limit = 5): Address[] {
  const query = normalizeName(text.trim());
  if (!query) {
    return [];
  }
  const starts: Address[] = [];
  const contains: Address[] = [];
  for (const contact of contacts) {
    if (exclude.some((c) => sameAddress(c, contact))) {
      continue;
    }
    const name = contact.name ?? '';
    if ([...nameWords(name), ...nameWords(contact.email)].some((w) => w.startsWith(query))) {
      starts.push(contact);
      if (starts.length === limit) {
        break;
      }
    } else if (normalizeName(name).includes(query) || contact.email.toLowerCase().includes(query)) {
      contains.push(contact);
    }
  }
  return [...starts, ...contains].slice(0, limit);
}

/** The field's text with its last, unfinished address replaced by a chosen contact. */
export function completeAddress(text: string, contact: Address) {
  const cut = Math.max(text.lastIndexOf(','), text.lastIndexOf(';'));
  const kept = cut < 0 ? '' : `${text.slice(0, cut + 1).trimEnd()} `;
  return `${kept}${formatAddress(contact)}, `;
}

/**
 * A new message's body with the signature, set apart by the usual "-- " line (RFC 3676): an empty
 * body first gets room to write above it, a reply's quote stays below it.
 */
export function signed(body: string, signature: string) {
  if (!signature.trim()) {
    return body;
  }
  return `\n\n-- \n${signature}${body}`;
}

/** How a mailing list says to leave it (List-Unsubscribe, RFC 2369), best way first. */
export type Unsubscribe = { oneClick?: string; mail?: string; web?: string };

/**
 * The ways out of a list, from its List-Unsubscribe URLs and List-Unsubscribe-Post header; null
 * when there is none. One click (RFC 8058) needs an https URL and the exact one-click value.
 */
export function unsubscribeFrom(
  urls: readonly string[] | null | undefined,
  post: string | null | undefined,
): Unsubscribe | null {
  const mail = urls?.find((u) => /^mailto:/i.test(u));
  const https = urls?.find((u) => /^https:\/\//i.test(u));
  const web = https ?? urls?.find((u) => /^http:\/\//i.test(u));
  const oneClick = https && post?.trim() === 'List-Unsubscribe=One-Click' ? https : undefined;
  return oneClick || mail || web ? { oneClick, mail, web } : null;
}
