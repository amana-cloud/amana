import type { Person } from './load';
import { jmapAs } from './patient-jmap';

/**
 * The address book of a test account: a few people it deals with outside the organization, and a
 * group of two of them, kept by the mail server (JMAP for Contacts) as the app writes them.
 */

const CONTACTS = 'urn:ietf:params:jmap:contacts';

/** Nora's photo, as a card from another app may carry one: a link. */
export const PHOTO = 'https://photos.example/nora.svg';

/** Léa's, inline (a data: URI): the mail server keeps it as a blob of its own. */
const INLINE_PHOTO =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const name = (given: string, surname: string) => ({
  components: [
    { kind: 'given', value: given },
    { kind: 'surname', value: surname },
  ],
});

/** The cards, by the uid a group names them with. */
const CARDS: Record<string, Record<string, unknown>> = {
  nora: {
    name: name('Nora', 'Chevalier'),
    emails: { e1: { address: 'nora.chevalier@client.example' } },
    phones: { p1: { number: '+33 6 12 34 56 78' } },
    organizations: { o1: { name: 'Chevalier & Associés' } },
    titles: { t1: { name: 'Directrice financière' } },
    media: { m1: { kind: 'photo', uri: PHOTO } },
  },
  thomas: {
    name: name('Thomas', 'Petit'),
    emails: { e1: { address: 'thomas.petit@example.org' } },
    notes: { n1: { note: 'Rencontré au salon de Lyon.' } },
  },
  lea: {
    name: name('Léa', 'Martin'),
    emails: { e1: { address: 'lea@studio-martin.example' } },
    organizations: { o1: { name: 'Studio Martin' } },
    titles: { t1: { name: 'Graphiste' } },
    media: { m1: { kind: 'photo', uri: INLINE_PHOTO } },
  },
  librairie: {
    emails: { e1: { address: 'bonjour@librairie-du-coin.example' } },
    phones: { p1: { number: '04 78 00 00 00' } },
    organizations: { o1: { name: 'Librairie du Coin' } },
  },
};

/** The address book emptied, then filled with the fixture cards and their group. */
export async function loadContacts(person: Person) {
  const { accountId, call } = await jmapAs(person, CONTACTS);
  const [[, cards], [, books]] = await call([
    ['ContactCard/get', { accountId, properties: ['id'] }, 'c'],
    ['AddressBook/get', { accountId }, 'b'],
  ]);
  const ids = (cards.list as { id: string }[]).map((c) => c.id);
  if (ids.length) {
    await call([['ContactCard/set', { accountId, destroy: ids }, 'd']]);
  }
  const list = books.list as { id: string; isDefault?: boolean }[];
  let book = (list.find((b) => b.isDefault) ?? list[0])?.id;
  if (!book) {
    const [[, made]] = await call([['AddressBook/set', { accountId, create: { b: { name: 'Contacts' } } }, 's']]);
    book = made.created.b.id as string;
  }
  // A uid of their own per account: the group names its members by it.
  const uid = (key: string) => `urn:uuid:${crypto.randomUUID()}-${key}`;
  const uids = Object.fromEntries(Object.keys(CARDS).map((key) => [key, uid(key)]));
  const create: Record<string, unknown> = Object.fromEntries(
    Object.entries(CARDS).map(([key, card]) => [key, { addressBookIds: { [book]: true }, uid: uids[key], ...card }]),
  );
  create.clients = {
    addressBookIds: { [book]: true },
    uid: uid('clients'),
    kind: 'group',
    name: { full: 'Clients' },
    members: { [uids.nora]: true, [uids.librairie]: true },
  };
  const [[, made]] = await call([['ContactCard/set', { accountId, create }, 's']]);
  if (made.notCreated && Object.keys(made.notCreated).length) {
    throw new Error(`Contact fixtures refused: ${JSON.stringify(made.notCreated)}`);
  }
}
