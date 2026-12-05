import { sameAddress, stripAccents } from './format';
import type { Contact, Email } from './types';

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export function isValidEmail(value: string): boolean {
  return EMAIL.test(value);
}

/** A message counts half as much every this many days: who one writes with lately comes first. */
const HALF_LIFE_DAYS = 30;

/** Everyone appearing in the mailbox except me, the most written with (often, and lately) first. */
export function collectContacts(emails: Email[], me: Contact, now = Date.now()): Contact[] {
  const seen = new Map<string, { contact: Contact; weight: number }>();
  for (const email of emails) {
    const days = Math.max(0, (now - Date.parse(email.date)) / 86_400_000);
    const weight = 0.5 ** (days / HALF_LIFE_DAYS) || 0;
    for (const contact of [email.from, ...email.to, ...(email.cc ?? []), ...(email.bcc ?? [])]) {
      const key = contact.email.toLowerCase();
      const entry = seen.get(key);
      if (entry) {
        entry.weight += weight;
      } else {
        seen.set(key, { contact, weight });
      }
    }
  }
  seen.delete(me.email.toLowerCase());
  return [...seen.values()].sort((a, b) => b.weight - a.weight).map((entry) => entry.contact);
}

/**
 * `contacts` in the order of `ranked` (the most written with first), whatever list they came from;
 * those never written with keep their order, after.
 */
export function byUse(contacts: Contact[], ranked: Contact[]): Contact[] {
  const rank = new Map(ranked.map((c, i) => [c.email.toLowerCase(), i]));
  const of = (c: Contact) => rank.get(c.email.toLowerCase()) ?? ranked.length;
  return contacts
    .map((contact, index) => ({ contact, index }))
    .sort((a, b) => of(a.contact) - of(b.contact) || a.index - b.index)
    .map((entry) => entry.contact);
}

const normalize = (value: string) => stripAccents(value).toLowerCase();

/** Words of a name or an address: "camille.laurent@example.org" → camille, laurent, example, org. */
const words = (value: string) => normalize(value).split(/[\s.@_+'’-]+/);

/**
 * Known contacts whose name or address contains `text`, minus those already chosen: first those
 * where a word starts with it ("lau" for Camille Laurent), then the others; within each, in the
 * order given (the most written with first).
 */
export function suggestContacts(contacts: Contact[], text: string, exclude: Contact[], limit = 6): Contact[] {
  const query = normalize(text.trim());
  if (!query) {
    return [];
  }
  const starts: Contact[] = [];
  const contains: Contact[] = [];
  for (const contact of contacts) {
    if (exclude.some((c) => sameAddress(c, contact))) {
      continue;
    }
    if ([...words(contact.name), ...words(contact.email)].some((word) => word.startsWith(query))) {
      starts.push(contact);
      if (starts.length === limit) {
        break;
      }
    } else if (normalize(contact.name).includes(query) || contact.email.toLowerCase().includes(query)) {
      contains.push(contact);
    }
  }
  return [...starts, ...contains].slice(0, limit);
}

/** `Camille <camille@x.example>, hugo@y.example` → contacts, reusing the names we already know. */
export function parseAddresses(text: string, known: Contact[]): Contact[] {
  return text
    .split(/[,;\n]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [, rawName, bracketed] = part.match(/^(.*?)\s*<([^>]+)>$/) ?? [];
      const email = (bracketed ?? part).trim();
      const match = known.find((c) => c.email.toLowerCase() === email.toLowerCase());
      const name = rawName?.replace(/^"|"$/g, '').trim();
      return match ?? { name: name || email.split('@')[0], email };
    });
}
