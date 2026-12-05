import { useEffect, useState } from 'react';
import type { ContactsApi } from '../mail/source';
import type { ContactCard, OrganizationDirectory } from '../types';

const CHANGED = 'amana:contacts-changed';

/** Tells whoever suggests addresses that the address book changed. */
export function addressBookChanged() {
  window.dispatchEvent(new Event(CHANGED));
}

/**
 * The person's cards and the organization's directory, read once `active` (while writing a message
 * or an invitation), and again after the address book changed. Each is empty when it could not be read:
 * the suggestions then come from the rest.
 */
export function useAddressBook(
  api: ContactsApi | undefined,
  active: boolean,
): { cards: ContactCard[]; directory: OrganizationDirectory | null } {
  const [cards, setCards] = useState<ContactCard[]>([]);
  const [directory, setDirectory] = useState<OrganizationDirectory | null>(null);
  /** Bumped when the address book changed: read again next time it is needed. */
  const [version, setVersion] = useState(0);
  const [read, setRead] = useState(-1);

  useEffect(() => {
    const changed = () => setVersion((v) => v + 1);
    window.addEventListener(CHANGED, changed);
    return () => window.removeEventListener(CHANGED, changed);
  }, []);

  useEffect(() => {
    if (!api || !active || read === version) {
      return;
    }
    setRead(version);
    api.list().then(setCards, (error) => console.warn('Contacts unavailable', error));
    api.directory().then(setDirectory, (error) => console.warn('Directory unavailable', error));
  }, [api, active, version, read]);

  return { cards, directory };
}
