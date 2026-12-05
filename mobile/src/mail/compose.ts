// Pure helpers for writing mail: no React Native here, so `node --test` can load this file.

export type Address = { email: string; name?: string | null };

/** What the composer is for, and the message it starts from. */
export type ComposeKind = "new" | "reply" | "replyAll" | "forward" | "draft";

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
  inReplyTo: string[] | null;
  references: string[] | null;
  /** The message this one answers or forwards: it gets the matching keyword once sent. */
  answering: { id: string; keyword: "$answered" | "$forwarded" } | null;
};

export const emptyOutgoing: Outgoing = {
  to: [],
  cc: [],
  bcc: [],
  subject: "",
  body: "",
  attachments: [],
  inReplyTo: null,
  references: null,
  answering: null,
};

const REPLY = /^\s*(?:re|réf|ref|rép|r|aw|sv|antw|vs|odp)(?:\[\d+\])?\.?\s?:\s*/i;
const FORWARD = /^\s*(?:fwd|fw|tr|wg|rv|vb|vl|trs)(?:\[\d+\])?\.?\s?:\s*/i;

/** "Re: " or "Fwd: " before the subject, unless one of the same kind (in any language) is already there. */
export function prefixSubject(subject: string, kind: "reply" | "forward") {
  const pattern = kind === "reply" ? REPLY : FORWARD;
  if (pattern.test(subject)) return subject;
  return `${kind === "reply" ? "Re" : "Fwd"}: ${subject.trim()}`;
}

/** The text the author wrote, and the trailing quote they carried ("> …", with its "a écrit :" line). */
export function splitQuote(body: string): { main: string; quote: string | null } {
  const lines = body.split("\n");
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line === "") continue;
    if (!line.startsWith(">")) break;
    start = i;
  }
  if (start === -1) return { main: body, quote: null };
  let above = start - 1;
  while (above >= 0 && lines[above].trim() === "") above--;
  if (above >= 0 && /(a écrit|wrote)\s*:\s*$/.test(lines[above])) start = above;
  return { main: lines.slice(0, start).join("\n").trimEnd(), quote: lines.slice(start).join("\n") };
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
    if (!token) continue;
    const named = token.match(/^"?([^"<]*?)"?\s*<([^>]+)>$/);
    const email = (named ? named[2] : token).trim();
    const name = named?.[1].trim() || null;
    if (!EMAIL.test(email)) invalid.push(token);
    else if (!list.some((a) => sameAddress(a, { email }))) list.push(name ? { email, name } : { email });
  }
  return { list, invalid };
}

export const addressText = (list: Address[]) => list.map(formatAddress).join(", ");

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A mailto: link (RFC 6068) as a new message: recipients, subject and text. */
export function parseMailto(href: string): Outgoing {
  const [path, query = ""] = href.replace(/^mailto:/i, "").split("?", 2);
  const draft: Outgoing = { ...emptyOutgoing, to: parseAddresses(safeDecode(path)).list };
  // Not URLSearchParams: "+" is a plus in a mailto, not a space.
  for (const pair of query.split("&")) {
    const [key, value = ""] = pair.split("=", 2);
    const name = key.toLowerCase();
    if (name === "to") draft.to = unique([...draft.to, ...parseAddresses(safeDecode(value)).list]);
    else if (name === "cc") draft.cc = unique([...draft.cc, ...parseAddresses(safeDecode(value)).list]);
    else if (name === "subject") draft.subject = safeDecode(value);
    else if (name === "body") draft.body = safeDecode(value);
  }
  return draft;
}

function unique(list: Address[], except: Address[] = []) {
  const kept: Address[] = [];
  for (const a of list) {
    if (except.some((e) => sameAddress(e, a)) || kept.some((k) => sameAddress(k, a))) continue;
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
  const to = unique(fromMe ? (message.to ?? []) : message.replyTo?.length ? message.replyTo : from, fromMe ? [] : [self]);
  if (!all) return { to, cc: [] };
  const everyone = fromMe ? (message.cc ?? []) : [...(message.to ?? []), ...(message.cc ?? [])];
  return { to, cc: unique(everyone, [...to, self]) };
}

export type Labels = { date: (iso: string) => string };

function references(message: Source) {
  return {
    inReplyTo: message.messageId?.length ? message.messageId : null,
    references: message.messageId?.length ? [...(message.references ?? []), ...message.messageId] : null,
  };
}

/** The draft a reply starts from: the recipients, the subject, and the message quoted below room to write. */
export function replyDraft(message: Source, me: string, all: boolean, labels: Labels): Outgoing {
  const sender = message.from?.[0];
  const header = `Le ${labels.date(message.receivedAt)}, ${sender ? formatAddress(sender) : "l’expéditeur"} a écrit :`;
  const quoted = splitQuote(message.body)
    .main.split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
  return {
    ...emptyOutgoing,
    ...replyRecipients(message, me, all),
    subject: prefixSubject(message.subject, "reply"),
    body: `\n\n${header}\n${quoted}`,
    ...references(message),
    answering: { id: message.id, keyword: "$answered" },
  };
}

/** The draft a forward starts from: room to write, then the whole message under its headers. */
export function forwardDraft(message: Source, attachments: Attachment[], labels: Labels): Outgoing {
  const headers = [
    `De : ${addressText(message.from ?? [])}`,
    `Date : ${labels.date(message.receivedAt)}`,
    `Objet : ${message.subject || "(Sans objet)"}`,
    `À : ${addressText(message.to ?? [])}`,
    ...(message.cc?.length ? [`Cc : ${addressText(message.cc)}`] : []),
  ];
  return {
    ...emptyOutgoing,
    subject: prefixSubject(message.subject, "forward"),
    body: `\n\n---------- Message transféré ----------\n${headers.join("\n")}\n\n${message.body}`,
    attachments,
    answering: { id: message.id, keyword: "$forwarded" },
  };
}

export function isEmpty(o: Outgoing) {
  return !o.to.length && !o.cc.length && !o.bcc.length && !o.subject.trim() && !o.body.trim() && !o.attachments.length;
}

/** Bytes as a person reads them: "820 o", "14 Ko", "2,3 Mo". */
export function formatSize(bytes: number) {
  if (bytes < 1000) return `${bytes} o`;
  const units = ["Ko", "Mo", "Go"];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value.toLocaleString("fr-FR", { maximumFractionDigits: value < 10 ? 1 : 0 })} ${units[unit]}`;
}
