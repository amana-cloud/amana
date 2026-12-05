import { Briefcase, type LucideIcon, Mail, Phone, Plus, StickyNote, UserRound, X } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { IconButton } from '../components/IconButton';
import { Modal, ModalHeader } from '../components/Modal';
import { isValidEmail } from '../contacts';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { NewContactCard } from '../types';

interface Props {
  initial: NewContactCard;
  /** Changing a card, rather than making one. */
  editing: boolean;
  onSave: (card: NewContactCard) => void;
  onClose: () => void;
}

const FIELD =
  'border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis h-[38px] w-full min-w-0 rounded-md border px-3';

/** A card's form: name, company and job title, addresses and phone numbers (as many as needed), a note. */
export function ContactDialog({ initial, editing, onSave, onClose }: Props) {
  const { t } = useI18n();
  const errorId = useId();
  const [card, setCard] = useState<NewContactCard>(() => ({
    ...initial,
    // One empty line to type in, when there is none yet.
    emails: initial.emails.length ? initial.emails : [''],
    phones: initial.phones.length ? initial.phones : [''],
  }));
  const [error, setError] = useState<string | null>(null);
  const heading = editing ? t.editContact : t.newContact;

  const set = <K extends keyof NewContactCard>(key: K, value: NewContactCard[K]) => {
    setCard((c) => ({ ...c, [key]: value }));
    setError(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const emails = card.emails.map((v) => v.trim()).filter(Boolean);
    const phones = card.phones.map((v) => v.trim()).filter(Boolean);
    const invalid = emails.find((address) => !isValidEmail(address));
    if (invalid) {
      return setError(t.contactInvalidEmail(invalid));
    }
    if (!card.givenName.trim() && !card.surname.trim() && !card.organization.trim() && emails.length === 0) {
      return setError(t.contactEmpty);
    }
    onSave({ ...card, emails, phones });
  };

  // The icons only lead the eye: every field has its own label.
  const row = (Icon: LucideIcon, children: ReactNode) => (
    <div className="grid grid-cols-[20px_minmax(0,1fr)] items-start gap-x-4">
      <Icon size={18} strokeWidth={1.75} aria-hidden="true" className="text-fg-muted mt-2.5" />
      {children}
    </div>
  );

  /** Addresses or phone numbers: a field each, one removed with its button, another added below. */
  const list = (
    key: 'emails' | 'phones',
    legend: string,
    labelOf: (n: number) => string,
    add: string,
    type: 'email' | 'tel',
  ) => (
    <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
      <legend className="sr-only">{legend}</legend>
      {card[key].map((value, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the fields are the list's positions, typed in place.
        <div key={i} className="flex items-center gap-1">
          <input
            type={type}
            className={FIELD}
            value={value}
            aria-label={labelOf(i + 1)}
            aria-invalid={key === 'emails' && error !== null && error === t.contactInvalidEmail(value.trim())}
            aria-describedby={error ? errorId : undefined}
            autoComplete="off"
            onChange={(e) =>
              set(
                key,
                card[key].map((v, j) => (j === i ? e.target.value : v)),
              )
            }
          />
          {card[key].length > 1 && (
            <IconButton
              icon={X}
              label={t.removeValue(value.trim())}
              onClick={() =>
                set(
                  key,
                  card[key].filter((_, j) => j !== i),
                )
              }
            />
          )}
        </div>
      ))}
      <button
        type="button"
        className="text-fg-muted hover:text-fg inline-flex items-center gap-1.5 self-start text-sm"
        onClick={() => set(key, [...card[key], ''])}
      >
        <Plus size={14} />
        {add}
      </button>
    </fieldset>
  );

  return (
    <Modal label={heading} onClose={onClose} className="w-[min(520px,calc(100vw-32px))]">
      <ModalHeader title={heading} onClose={onClose} />
      <form className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 pb-6" onSubmit={submit} noValidate>
        {row(
          UserRound,
          <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
            <input
              className={FIELD}
              value={card.givenName}
              maxLength={200}
              data-autofocus
              aria-label={t.givenName}
              placeholder={t.givenName}
              onChange={(e) => set('givenName', e.target.value)}
            />
            <input
              className={FIELD}
              value={card.surname}
              maxLength={200}
              aria-label={t.surname}
              placeholder={t.surname}
              onChange={(e) => set('surname', e.target.value)}
            />
          </div>,
        )}
        {row(
          Briefcase,
          <div className="grid grid-cols-2 gap-2 max-sm:grid-cols-1">
            <input
              className={FIELD}
              value={card.organization}
              maxLength={200}
              aria-label={t.contactOrganization}
              placeholder={t.contactOrganization}
              onChange={(e) => set('organization', e.target.value)}
            />
            <input
              className={FIELD}
              value={card.title}
              maxLength={200}
              aria-label={t.contactTitle}
              placeholder={t.contactTitle}
              onChange={(e) => set('title', e.target.value)}
            />
          </div>,
        )}
        {row(Mail, list('emails', t.contactEmails, t.contactEmailN, t.addEmail, 'email'))}
        {row(Phone, list('phones', t.contactPhones, t.contactPhoneN, t.addPhone, 'tel'))}
        {row(
          StickyNote,
          <textarea
            className={cx(FIELD, 'h-auto min-h-20 py-2')}
            value={card.note}
            maxLength={5000}
            aria-label={t.contactNote}
            placeholder={t.contactNote}
            onChange={(e) => set('note', e.target.value)}
          />,
        )}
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
