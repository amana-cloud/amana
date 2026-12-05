import { Search } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { Avatar } from '../components/Avatar';
import { Modal, ModalHeader } from '../components/Modal';
import { useI18n } from '../i18n';
import type { ContactCard } from '../types';
import { searchCards } from './cards';

interface Props {
  /** The group's name and members (ids of the person's cards), as they are. */
  initial: { name: string; members: string[] };
  editing: boolean;
  /** The cards it may hold: the person's, groups aside. */
  cards: ContactCard[];
  onSave: (group: { name: string; members: string[] }) => void;
  onClose: () => void;
}

const FIELD =
  'border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis h-[38px] w-full min-w-0 rounded-md border px-3';

/** A group of contacts (a JSContact card of kind group): its name, who is in it. */
export function GroupDialog({ initial, editing, cards, onSave, onClose }: Props) {
  const { t } = useI18n();
  const errorId = useId();
  const [name, setName] = useState(initial.name);
  const [members, setMembers] = useState(() => new Set(initial.members));
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const heading = editing ? t.editGroup : t.newGroup;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      return setError(t.groupNeedsName);
    }
    onSave({ name: name.trim(), members: cards.filter((c) => members.has(c.id)).map((c) => c.id) });
  };

  const toggle = (id: string) =>
    setMembers((set) => {
      const next = new Set(set);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });

  return (
    <Modal label={heading} onClose={onClose} className="w-[min(480px,calc(100vw-32px))]">
      <ModalHeader title={heading} onClose={onClose} />
      <form className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pb-6" onSubmit={submit} noValidate>
        <input
          className={FIELD}
          value={name}
          maxLength={200}
          data-autofocus
          aria-label={t.groupName}
          placeholder={t.groupName}
          aria-describedby={error ? errorId : undefined}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
        <fieldset className="m-0 flex min-h-0 flex-col gap-2 border-0 p-0">
          <legend className="mb-2 text-sm font-semibold">{t.groupMembers(members.size)}</legend>
          <label className="border-line-emphasis focus-within:border-accent-emphasis flex h-9 items-center gap-2 rounded-md border px-3">
            <Search size={16} className="text-fg-muted flex-none" aria-hidden="true" />
            <input
              type="search"
              className="min-w-0 flex-1 bg-transparent outline-none"
              placeholder={t.searchContacts}
              aria-label={t.searchContacts}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <ul className="m-0 flex max-h-72 list-none flex-col overflow-y-auto p-0">
            {searchCards(cards, query).map((card) => (
              <li key={card.id}>
                <label className="hover:bg-hover flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5">
                  <input type="checkbox" checked={members.has(card.id)} onChange={() => toggle(card.id)} />
                  <Avatar contact={{ name: card.name, email: card.emails[0] ?? card.name }} size={26} />
                  <span className="truncate">{card.name}</span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
        {error && (
          <p id={errorId} role="alert" className="text-fg-danger text-sm">
            {error}
          </p>
        )}
        <footer className="flex justify-end gap-2 pt-1">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="submit" className="btn btn-primary">
            {editing ? t.saveChanges : t.create}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
