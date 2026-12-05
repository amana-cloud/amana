import type { ContactCard, NewContactCard } from '../types';
import { emptyCard } from './cards';

/**
 * Address books in and out: vCard (RFC 6350, and the 3.0 and 2.1 other apps still write) both ways,
 * and the CSV files Gmail and Outlook export. Read into the cards the form edits.
 */

/** The lines of a vCard file, folded ones joined back (RFC 6350 §3.2), quoted-printable ones too (2.1). */
function unfold(text: string): string[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const last = out.length - 1;
    if ((line.startsWith(' ') || line.startsWith('\t')) && last >= 0) {
      out[last] += line.slice(1);
    }
    // A quoted-printable value goes on after a line ending in "=".
    else if (last >= 0 && /ENCODING=QUOTED-PRINTABLE/i.test(out[last]) && out[last].endsWith('=')) {
      out[last] = out[last].slice(0, -1) + line;
    } else {
      out.push(line);
    }
  }
  return out.filter((line) => line.trim());
}

const unescaped = (value: string) =>
  value.replace(/\\([\\,;nN])/g, (_, c: string) => (c === 'n' || c === 'N' ? '\n' : c));

/** A value's parts, split on `separator` where it is not escaped. */
function split(value: string, separator: ',' | ';'): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '\\' && i + 1 < value.length) {
      current += c + value[++i];
    } else if (c === separator) {
      parts.push(current);
      current = '';
    } else {
      current += c;
    }
  }
  parts.push(current);
  return parts.map(unescaped);
}

function quotedPrintable(value: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '=' && /^[0-9A-F]{2}$/i.test(value.slice(i + 1, i + 3))) {
      bytes.push(Number.parseInt(value.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(value.charCodeAt(i));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

interface Property {
  name: string;
  params: Record<string, string>;
  value: string;
}

function property(line: string): Property | null {
  // The value starts at the first colon outside a quoted parameter.
  let quoted = false;
  let at = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') {
      quoted = !quoted;
    } else if (line[i] === ':' && !quoted) {
      at = i;
      break;
    }
  }
  if (at < 0) {
    return null;
  }
  const [head, ...rest] = line.slice(0, at).split(';');
  // "item1.EMAIL": the group names nothing the app keeps.
  const name = head.replace(/^.*\./, '').toUpperCase();
  const params: Record<string, string> = {};
  for (const param of rest) {
    const [key, value = ''] = param.split('=');
    // vCard 2.1 writes types bare ("TEL;CELL").
    if (value) {
      params[key.toUpperCase()] = value.replace(/^"|"$/g, '');
    } else {
      params.TYPE = params.TYPE ? `${params.TYPE},${key}` : key;
    }
  }
  let value = line.slice(at + 1);
  if (params.ENCODING?.toUpperCase() === 'QUOTED-PRINTABLE') {
    value = quotedPrintable(value);
  }
  return { name, params, value };
}

/** A photo as an image's address: a data: URI as vCard 4.0 writes it, or from vCard 3.0's base64. */
function photoOf({ params, value }: Property): string | undefined {
  if (/^data:image\//i.test(value) || /^https:/i.test(value)) {
    return value;
  }
  const encoding = params.ENCODING?.toLowerCase();
  if (encoding === 'b' || encoding === 'base64') {
    const type = (params.TYPE ?? 'jpeg').toLowerCase().replace(/^image\//, '');
    return `data:image/${type};base64,${value.replace(/\s/g, '')}`;
  }
  return undefined;
}

/** The cards of a vCard file, as the form edits them. */
export function parseVCards(text: string): NewContactCard[] {
  const cards: NewContactCard[] = [];
  let card: NewContactCard | null = null;
  let full = '';
  for (const line of unfold(text)) {
    const prop = property(line);
    if (!prop) {
      continue;
    }
    if (prop.name === 'BEGIN' && prop.value.toUpperCase() === 'VCARD') {
      card = { ...emptyCard, emails: [], phones: [] };
      full = '';
      continue;
    }
    if (!card) {
      continue;
    }
    switch (prop.name) {
      case 'END':
        // A card with a full name only: its first word as the given name, the rest as the surname.
        if (!card.givenName && !card.surname && full) {
          const [given = '', ...rest] = full.trim().split(/\s+/);
          card.givenName = given;
          card.surname = rest.join(' ');
        }
        cards.push(card);
        card = null;
        break;
      case 'FN':
        full = unescaped(prop.value);
        break;
      case 'N': {
        const [surname = '', given = ''] = split(prop.value, ';');
        card.surname = surname.replaceAll(',', ' ').trim();
        card.givenName = given.replaceAll(',', ' ').trim();
        break;
      }
      case 'EMAIL':
        if (prop.value.trim()) {
          card.emails.push(
            unescaped(prop.value)
              .replace(/^mailto:/i, '')
              .trim(),
          );
        }
        break;
      case 'TEL':
        if (prop.value.trim()) {
          card.phones.push(unescaped(prop.value).replace(/^tel:/i, '').trim());
        }
        break;
      case 'ORG':
        card.organization ||= split(prop.value, ';')[0].trim();
        break;
      case 'TITLE':
        card.title ||= unescaped(prop.value).trim();
        break;
      case 'NOTE':
        card.note = [card.note, unescaped(prop.value).trim()].filter(Boolean).join('\n');
        break;
      case 'PHOTO':
        card.photo ??= photoOf(prop);
        break;
    }
  }
  return cards;
}

const escaped = (value: string) =>
  value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;');

/** A content line folded at 75 characters (RFC 6350 §3.2). */
const fold = (line: string) => line.match(/.{1,75}/gu)?.join('\r\n ') ?? line;

/** Cards as a vCard 4.0 file: the people (a group names its members by uids only its own app knows). */
export function serializeVCards(cards: ContactCard[]): string {
  return cards
    .filter((card) => card.kind !== 'group')
    .map((card) =>
      [
        'BEGIN:VCARD',
        'VERSION:4.0',
        `FN:${escaped(card.name)}`,
        `N:${escaped(card.surname)};${escaped(card.givenName)};;;`,
        ...card.emails.map((email) => `EMAIL:${escaped(email)}`),
        ...card.phones.map((phone) => `TEL:${escaped(phone)}`),
        ...(card.organization ? [`ORG:${escaped(card.organization)}`] : []),
        ...(card.title ? [`TITLE:${escaped(card.title)}`] : []),
        ...(card.note ? [`NOTE:${escaped(card.note)}`] : []),
        ...(card.photo ? [`PHOTO:${card.photo}`] : []),
        'END:VCARD',
      ]
        .map(fold)
        .join('\r\n'),
    )
    .join('\r\n')
    .concat('\r\n');
}

/** The rows of a CSV file (RFC 4180): quoted fields may hold commas, quotes and line breaks. */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const source = text.replace(/^\uFEFF/, '');
  // Outlook in some languages separates with semicolons.
  const firstLine = source.split(/\r?\n/, 1)[0] ?? '';
  const separator = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === separator) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && source[i + 1] === '\n') {
        i++;
      }
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim()));
}

/** Which field of a card a column of Gmail's or Outlook's export fills (English and French headers). */
type Column = 'givenName' | 'surname' | 'emails' | 'phones' | 'organization' | 'title' | 'note';

function columnOf(header: string): Column | null {
  const h = header.trim().toLowerCase();
  if (/^(first name|given name|prénom)$/.test(h)) {
    return 'givenName';
  }
  if (/^(last name|family name|nom|nom de famille)$/.test(h)) {
    return 'surname';
  }
  if (/e-?mail.*(value|address)|^e-?mail( \d)?$|adresse (de messagerie|e-mail)/.test(h)) {
    return 'emails';
  }
  if (/phone.*value|phone$|^mobile|téléphone|portable/.test(h)) {
    return 'phones';
  }
  if (/^(organi[sz]ation( 1)?( -)? ?name|company|société|entreprise)$/.test(h)) {
    return 'organization';
  }
  if (/^(organi[sz]ation( 1)?( -)? ?title|job title|fonction|titre)$/.test(h)) {
    return 'title';
  }
  if (/^(notes?|remarques)$/.test(h)) {
    return 'note';
  }
  return null;
}

/** The cards of a CSV export of Gmail or Outlook; none when its columns are not theirs. */
export function parseCsv(text: string): NewContactCard[] {
  const [headers = [], ...rows] = csvRows(text);
  const columns = headers.map(columnOf);
  if (!columns.some((c) => c === 'emails' || c === 'givenName' || c === 'surname')) {
    return [];
  }
  return rows
    .map((row) => {
      const card: NewContactCard = { ...emptyCard, emails: [], phones: [] };
      row.forEach((cell, i) => {
        const column = columns[i];
        const value = cell.trim();
        if (!column || !value) {
          return;
        }
        // Gmail puts several values in one cell: "a@example.org ::: b@example.org".
        if (column === 'emails' || column === 'phones') {
          card[column].push(...value.split(/\s*:::\s*/).filter(Boolean));
        } else if (!card[column]) {
          card[column] = value;
        }
      });
      return card;
    })
    .filter((card) => card.givenName || card.surname || card.organization || card.emails.length > 0);
}

/** A file's cards: a vCard file, or a CSV export. */
export function parseContacts(text: string): NewContactCard[] {
  return /BEGIN:VCARD/i.test(text) ? parseVCards(text) : parseCsv(text);
}

const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const digits = (phone: string) => phone.replace(/[^\d+]/g, '');

/** Two cards of the same person in one: every address and number once, each field filled from either. */
export function mergeCards(kept: NewContactCard, other: NewContactCard): NewContactCard {
  const emails = [...kept.emails];
  for (const email of other.emails) {
    if (!emails.some((e) => sameEmail(e, email))) {
      emails.push(email);
    }
  }
  const phones = [...kept.phones];
  for (const phone of other.phones) {
    if (!phones.some((p) => digits(p) === digits(phone))) {
      phones.push(phone);
    }
  }
  const note = kept.note.includes(other.note) ? kept.note : [kept.note, other.note].filter(Boolean).join('\n');
  return {
    ...kept,
    givenName: kept.givenName || other.givenName,
    surname: kept.surname || other.surname,
    organization: kept.organization || other.organization,
    title: kept.title || other.title,
    note,
    emails,
    phones,
    photo: kept.photo ?? other.photo,
  };
}

/** What importing cards does: those of no address already kept are added, the others merged into the card having it. */
export function importPlan(
  incoming: NewContactCard[],
  existing: ContactCard[],
): { create: NewContactCard[]; update: { card: ContactCard; next: NewContactCard }[] } {
  const create: NewContactCard[] = [];
  const update = new Map<string, { card: ContactCard; next: NewContactCard }>();
  for (const card of incoming) {
    const holds = (emails: string[]) => card.emails.some((email) => emails.some((e) => sameEmail(e, email)));
    const known = existing.find((c) => holds(update.get(c.id)?.next.emails ?? c.emails));
    if (known) {
      const before = update.get(known.id)?.next ?? known;
      update.set(known.id, { card: known, next: mergeCards(before, card) });
      continue;
    }
    // The same person twice in the file: once.
    const twice = create.findIndex((c) => holds(c.emails));
    if (twice >= 0) {
      create[twice] = mergeCards(create[twice], card);
    } else {
      create.push(card);
    }
  }
  return { create, update: [...update.values()] };
}

/** Cards of the address book sharing an address: each group one person, kept on several cards. */
export function duplicates(cards: ContactCard[]): ContactCard[][] {
  const groups: ContactCard[][] = [];
  for (const card of cards) {
    const shares = (other: ContactCard) => other.emails.some((e) => card.emails.some((email) => sameEmail(e, email)));
    const joined = groups.filter((group) => group.some(shares));
    // A card linking two groups makes them one.
    const merged = [...joined.flat(), card];
    for (const group of joined) {
      groups.splice(groups.indexOf(group), 1);
    }
    groups.push(merged);
  }
  return groups.filter((group) => group.length > 1);
}
