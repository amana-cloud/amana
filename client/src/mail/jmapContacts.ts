import { type CardNameField, cardName, nameAfter, namePart, sortCards, withGroupNames } from '../addressbook/cards';
import type { ContactCard, NewContactCard } from '../types';
import type { Backend } from './backend';
import { type Args, CONTACTS, chunks, type JmapClient } from './jmapClient';
import type { ContactsApi } from './source';

/** JSContact card (RFC 9553) as JMAP for Contacts (RFC 9610) serves it: the fields the app reads. */
interface JmapCard {
  id: string;
  uid?: string;
  kind?: string;
  /** Of a group, its members by their cards' uid. */
  members?: Record<string, boolean> | null;
  name?: CardNameField | null;
  emails?: Record<string, { address: string }> | null;
  phones?: Record<string, { number: string }> | null;
  organizations?: Record<string, { name?: string }> | null;
  titles?: Record<string, { name: string }> | null;
  notes?: Record<string, { note: string }> | null;
  media?: Record<string, { kind?: string; uri?: string; blobId?: string; mediaType?: string; pref?: number }> | null;
}

/** A card's photo (RFC 9553 §2.6.4, media of kind photo), the preferred one: shown only from data or https. */
function photoOf(media: JmapCard['media']): string | undefined {
  const photos = Object.values(media ?? {})
    .filter((m) => m.kind === 'photo' && m.uri && /^(data:image\/|https:)/i.test(m.uri))
    .sort((a, b) => (a.pref ?? 100) - (b.pref ?? 100));
  return photos[0]?.uri;
}

/**
 * The photo a card keeps on the server rather than in a link (a picture added by another client,
 * that the server stored as a blob, RFC 9610 §3.1): its blob, the preferred one, when no link shows.
 */
function photoBlobOf(media: JmapCard['media']): string | undefined {
  if (photoOf(media)) {
    return undefined;
  }
  const photos = Object.values(media ?? {})
    .filter((m) => m.kind === 'photo' && m.blobId && /^image\//i.test(m.mediaType ?? 'image/'))
    .sort((a, b) => (a.pref ?? 100) - (b.pref ?? 100));
  return photos[0]?.blobId;
}

/** A card as the app shows it; a group's members as the ids of the cards with their uid. */
function cardOf(raw: JmapCard, idOfUid: Map<string, string> = new Map()): ContactCard {
  // Written by another app with a full name only: shown, and changed, as the given name.
  const givenName = raw.name?.components?.length ? namePart(raw.name, 'given') : (raw.name?.full ?? '');
  const values = <T>(map: Record<string, T> | null | undefined) => Object.values(map ?? {});
  const card = {
    id: raw.id,
    givenName,
    surname: namePart(raw.name, 'surname'),
    emails: values(raw.emails).map((e) => e.address),
    phones: values(raw.phones).map((p) => p.number),
    organization: values(raw.organizations)[0]?.name ?? '',
    title: values(raw.titles)[0]?.name ?? '',
    note: values(raw.notes)[0]?.note ?? '',
    photo: photoOf(raw.media),
    ...(raw.kind === 'group'
      ? {
          kind: 'group' as const,
          members: Object.keys(raw.members ?? {}).flatMap((uid) => idOfUid.get(uid) ?? []),
        }
      : {}),
  };
  return { ...card, name: cardName(card) };
}

/**
 * The card's fields as the form left them. An entry kept as it was keeps its key and what another
 * app put on it (labels, contexts); a single field (organization, title, note) changes its first entry.
 */
function jmapCardOf(next: NewContactCard, previous: JmapCard | null = null): Omit<JmapCard, 'id'> {
  const list = <T extends object>(
    values: string[],
    before: Record<string, T> | null | undefined,
    entryText: (entry: T) => string,
    entryOf: (value: string) => T,
    prefix: string,
  ) => {
    const kept = Object.entries(before ?? {});
    const out: Record<string, T> = {};
    let n = kept.length;
    for (const value of values.map((v) => v.trim()).filter(Boolean)) {
      const same = kept.find(([key, entry]) => !(key in out) && entryText(entry) === value);
      if (same) {
        out[same[0]] = same[1];
      } else {
        // A key no entry of the card had: a new entry is not mistaken for a removed one.
        let key = `${prefix}${++n}`;
        while (before && key in before) {
          key = `${prefix}${++n}`;
        }
        out[key] = entryOf(value);
      }
    }
    return Object.keys(out).length ? out : null;
  };
  const single = <T extends object>(
    value: string,
    before: Record<string, T> | null | undefined,
    entryOf: (value: string, entry?: T) => T,
    key: string,
  ) => {
    const [first, ...others] = Object.entries(before ?? {});
    const trimmed = value.trim();
    const out = Object.fromEntries(others);
    if (trimmed) {
      out[first?.[0] ?? key] = entryOf(trimmed, first?.[1]);
    }
    return Object.keys(out).length ? (out as Record<string, T>) : null;
  };
  return {
    name: nameAfter(previous?.name, next.givenName, next.surname),
    emails: list(
      next.emails,
      previous?.emails,
      (e) => e.address,
      (address) => ({ address }),
      'e',
    ),
    phones: list(
      next.phones,
      previous?.phones,
      (p) => p.number,
      (number) => ({ number }),
      'p',
    ),
    organizations: single(next.organization, previous?.organizations, (name, entry) => ({ ...entry, name }), 'o1'),
    titles: single(next.title, previous?.titles, (name, entry) => ({ ...entry, name }), 't1'),
    notes: single(next.note, previous?.notes, (note, entry) => ({ ...entry, note }), 'n1'),
  };
}

const CARD_PROPERTIES = [
  'id',
  'uid',
  'kind',
  'members',
  'name',
  'emails',
  'phones',
  'organizations',
  'titles',
  'notes',
  'media',
];

/**
 * The person's address book (JMAP for Contacts, RFC 9610): the cards they keep, in the address book
 * the server made them, in `account`.
 */
export function contactsApi(jmap: JmapClient, backend: Backend, account: string): ContactsApi {
  const { request, queryAll, getMany, authFetch, blobUrl } = jmap;
  /** Cards as last read, whole: a change keeps what the app does not show. */
  const rawCards = new Map<string, JmapCard>();
  let addressBookId: string | null = null;
  const defaultAddressBook = async (account: string) => {
    if (addressBookId) {
      return addressBookId;
    }
    const [result] = await request([CONTACTS], [['AddressBook/get', { accountId: account }, 'a']]);
    const books = result.list as { id: string; isDefault?: boolean }[];
    const found = books.find((b) => b.isDefault) ?? books[0];
    if (found) {
      addressBookId = found.id;
    } else {
      const [created] = await request(
        [CONTACTS],
        [['AddressBook/set', { accountId: account, create: { b: { name: 'Contacts' } } }, 's']],
      );
      addressBookId = (created.created as Record<string, { id: string }>).b.id;
    }
    return addressBookId;
  };
  const setCard = async (account: string, change: Args) =>
    (await request([CONTACTS], [['ContactCard/set', { accountId: account, ...change }, 's']]))[0];

  /** The ids of the cards read, by uid: how a group names its members. */
  const idsOfUids = () =>
    new Map([...rawCards.values()].flatMap((card) => (card.uid ? [[card.uid, card.id] as const] : [])));
  /**
   * A card's fields as JMAP keeps them; of a group, its name whole and its members by uid (those of
   * cards the app does not list, in another address book, kept).
   */
  const fieldsOf = (next: NewContactCard, previous?: JmapCard): Omit<JmapCard, 'id'> => {
    const fields = jmapCardOf(next, previous);
    if (next.kind !== 'group') {
      return fields;
    }
    const known = new Set([...rawCards.values()].map((card) => card.uid));
    const kept = Object.keys(previous?.members ?? {}).filter((uid) => !known.has(uid));
    const chosen = (next.members ?? []).flatMap((id) => rawCards.get(id)?.uid ?? []);
    return {
      ...fields,
      kind: 'group',
      name: { ...previous?.name, full: next.givenName.trim(), components: undefined },
      members: Object.fromEntries([...kept, ...chosen].map((uid) => [uid, true])),
    };
  };
  /** The card with its photo read from the server when it keeps it as a blob: shown as data, as the page may not fetch it. */
  async function withStoredPhoto(account: string, card: ContactCard, raw: JmapCard): Promise<ContactCard> {
    const blobId = photoBlobOf(raw.media);
    if (!blobId) {
      return card;
    }
    try {
      const res = await authFetch(blobUrl(account, blobId, 'photo', 'application/octet-stream'));
      if (!res.ok) {
        return card;
      }
      const blob = await res.blob();
      const type = Object.values(raw.media ?? {}).find((m) => m.blobId === blobId)?.mediaType ?? blob.type;
      if (!/^image\//i.test(type)) {
        return card;
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return { ...card, photo: `data:${type};base64,${btoa(binary)}` };
    } catch {
      // Without its photo: the initials show.
      return card;
    }
  }
  /** A new card's uid, made here: a group may name it at once. */
  const newUid = () => `urn:uuid:${crypto.randomUUID()}`;

  return {
    async list() {
      const ids = await queryAll('ContactCard/query', [CONTACTS], { accountId: account });
      const cards = await getMany<JmapCard>(
        ids,
        { properties: CARD_PROPERTIES },
        { method: 'ContactCard/get', using: [CONTACTS], account },
      );
      rawCards.clear();
      for (const card of cards) {
        rawCards.set(card.id, card);
      }
      const idOfUid = idsOfUids();
      return sortCards(await Promise.all(cards.map((card) => withStoredPhoto(account, cardOf(card, idOfUid), card))));
    },
    async createMany(list) {
      const book = await defaultAddressBook(account);
      // A hundred a call: well within what servers take in one /set.
      for (const batch of chunks(list, 100)) {
        const create = Object.fromEntries(
          batch.map((next, i) => [`c${i}`, { addressBookIds: { [book]: true }, uid: newUid(), ...fieldsOf(next) }]),
        );
        const result = await setCard(account, { create });
        if (result.notCreated && Object.keys(result.notCreated as object).length > 0) {
          throw new Error('Some cards were refused');
        }
      }
    },
    async create(next) {
      const fields = { uid: newUid(), ...fieldsOf(next) };
      const card = { addressBookIds: { [await defaultAddressBook(account)]: true }, ...fields };
      const result = await setCard(account, { create: { c: card } });
      const id = (result.created as Record<string, { id: string }>).c.id;
      const created = { id, ...fields };
      rawCards.set(id, created);
      return cardOf(created, idsOfUids());
    },
    async update(card, next) {
      const patch = fieldsOf(next, rawCards.get(card.id));
      await setCard(account, { update: { [card.id]: patch } });
      const updated = { ...rawCards.get(card.id), id: card.id, ...patch };
      rawCards.set(card.id, updated);
      return cardOf(updated, idsOfUids());
    },
    async remove(card) {
      await setCard(account, { destroy: [card.id] });
      rawCards.delete(card.id);
    },
    directory: async () => withGroupNames(await (await backend('GET', '/directory')).json()),
  };
}
