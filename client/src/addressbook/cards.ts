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
  if (words.length === 0) return cards;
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
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(contact);
  };
  for (const card of cards) for (const email of card.emails) add({ name: card.name, email });
  for (const entry of [...(directory?.people ?? []), ...(directory?.groups ?? [])]) add(entry);
  for (const contact of collected) add(contact);
  return out;
}
