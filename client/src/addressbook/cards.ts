import { stripAccents } from '../format';
import type { Contact, ContactCard, NewContactCard, OrganizationDirectory } from '../types';

export const emptyCard: NewContactCard = {
  givenName: '',
  surname: '',
  emails: [],
  phones: [],
  organization: '',
  title: '',
  note: '',
};

/** A card for someone met in the mail: their name split in two, their address. */
export function cardFor(contact: Contact): NewContactCard {
  const named = contact.name.trim() && contact.name.trim().toLowerCase() !== contact.email.toLowerCase();
  const [givenName = '', ...rest] = named ? contact.name.trim().split(/\s+/) : [];
  return { ...emptyCard, givenName, surname: rest.join(' '), emails: [contact.email] };
}

/** Who a card is, as shown: its name, else its organization, else its first address. */
export function cardName(card: Pick<ContactCard, 'givenName' | 'surname' | 'emails' | 'organization'>): string {
  return (
    [card.givenName, card.surname]
      .map((part) => part.trim())
      .filter(Boolean)
      .join(' ') ||
    card.organization.trim() ||
    card.emails[0] ||
    ''
  );
}

/** RFC 9553 §2.2.1: a name, in parts (title, given, given2, surname, surname2, generation, credential…). */
export interface CardNameField {
  full?: string;
  components?: { kind: string; value: string; [other: string]: unknown }[];
  [other: string]: unknown;
}

/** The parts of a name of this kind, as one. */
export const namePart = (name: CardNameField | null | undefined, kind: string) =>
  (name?.components ?? [])
    .filter((c) => c.kind === kind)
    .map((c) => c.value)
    .join(' ');

/**
 * A card's name once the form changed its given name and surname: only those parts are rewritten,
 * where they were; the others (a title, a second given name, a generation…) are kept, and so is the
 * name whole when neither changed.
 */
export function nameAfter(
  before: CardNameField | null | undefined,
  givenName: string,
  surname: string,
): CardNameField | null {
  const given = givenName.trim();
  const family = surname.trim();
  const components = before?.components ?? [];
  // A name of another app with a full name only is shown, and changed, as the given name.
  const shown = components.length ? namePart(before, 'given') : (before?.full ?? '');
  if (before && shown === given && namePart(before, 'surname') === family) {
    return before;
  }
  const out: NonNullable<CardNameField['components']> = [];
  const placed = new Set<string>();
  for (const component of components) {
    const value = component.kind === 'given' ? given : component.kind === 'surname' ? family : null;
    if (value === null) {
      out.push(component);
    } else if (!placed.has(component.kind)) {
      placed.add(component.kind);
      if (value) {
        out.push({ ...component, value });
      }
    }
  }
  // New parts: the given name after a title, the surname before a generation or a credential.
  if (!placed.has('given') && given) {
    const at = out.findIndex((c) => c.kind !== 'title');
    out.splice(at < 0 ? out.length : at, 0, { kind: 'given', value: given });
  }
  if (!placed.has('surname') && family) {
    const at = out.findIndex((c) => c.kind === 'generation' || c.kind === 'credential');
    out.splice(at < 0 ? out.length : at, 0, { kind: 'surname', value: family });
  }
  if (!out.some((c) => c.kind !== 'separator')) {
    return null;
  }
  const full = out
    .filter((c) => c.kind !== 'separator')
    .map((c) => c.value)
    .join(' ');
  return { ...before, components: out, full };
}

/** A group's shared mailbox, named as the mail names it: "direction" → "Direction". */
export function withGroupNames(directory: OrganizationDirectory): OrganizationDirectory {
  return {
    ...directory,
    groups: directory.groups.map((g) => ({ ...g, name: g.name.charAt(0).toUpperCase() + g.name.slice(1) })),
  };
}

const normalize = (value: string) => stripAccents(value).toLowerCase();

/** By name, accents and case aside; a card with no name at all last. */
export function sortCards(cards: ContactCard[]): ContactCard[] {
  const collator = new Intl.Collator(undefined, { sensitivity: 'base' });
  return [...cards].sort((a, b) => Number(!a.name) - Number(!b.name) || collator.compare(a.name, b.name));
}

/** Cards whose name, organization, title, addresses or phone numbers contain every word typed. */
export function searchCards(cards: ContactCard[], query: string): ContactCard[] {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return cards;
  }
  return cards.filter((card) => {
    const text = normalize(
      [card.name, card.organization, card.title, ...card.emails, ...card.phones, ...card.phones.map(digits)].join(' '),
    );
    return words.every((word) => text.includes(word));
  });
}

const digits = (phone: string) => phone.replace(/[^\d+]/g, '');

/**
 * Who to suggest as recipients: the cards' addresses, then the organization's people and shared
 * mailboxes, then whoever the mailbox already wrote with; each address once, as the first named it.
 */
export function suggestable(
  cards: ContactCard[],
  directory: OrganizationDirectory | null,
  collected: Contact[],
  me: Contact,
): Contact[] {
  const seen = new Set([me.email.toLowerCase()]);
  const out: Contact[] = [];
  const add = (contact: Contact) => {
    const key = contact.email.toLowerCase();
    if (!key || seen.has(key)) {
      return;
    }
    seen.add(key);
    out.push(contact);
  };
  for (const card of cards) {
    for (const email of card.emails) {
      add({ name: card.name, email });
    }
  }
  for (const entry of [...(directory?.people ?? []), ...(directory?.groups ?? [])]) {
    add(entry);
  }
  for (const contact of collected) {
    add(contact);
  }
  return out;
}
