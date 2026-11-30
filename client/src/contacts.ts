import { sameAddress, stripAccents } from './format';
import type { Contact, Email } from './types';

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export function isValidEmail(value: string): boolean {
  return EMAIL.test(value);
}

/** Everyone appearing in the mailbox except me, most frequent first. */
export function collectContacts(emails: Email[], me: Contact): Contact[] {
  const seen = new Map<string, { contact: Contact; count: number }>();
  for (const email of emails) {
    for (const contact of [email.from, ...email.to, ...(email.cc ?? [])]) {
      const key = contact.email.toLowerCase();
      const entry = seen.get(key);
      if (entry) entry.count++;
      else seen.set(key, { contact, count: 1 });
    }
  }
  seen.delete(me.email.toLowerCase());
  return [...seen.values()].sort((a, b) => b.count - a.count).map((entry) => entry.contact);
}

const normalize = (value: string) => stripAccents(value).toLowerCase();

/** Known contacts whose name or address contains `text`, minus those already chosen. */
export function suggestContacts(contacts: Contact[], text: string, exclude: Contact[], limit = 6): Contact[] {
  const query = normalize(text.trim());
  if (!query) return [];
  const result: Contact[] = [];
  for (const contact of contacts) {
    if (exclude.some((c) => sameAddress(c, contact))) continue;
    if (normalize(contact.name).includes(query) || contact.email.toLowerCase().includes(query)) {
      result.push(contact);
      if (result.length === limit) break;
    }
  }
  return result;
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
