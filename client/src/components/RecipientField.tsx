import { X } from 'lucide-react';
import { type KeyboardEvent, type ReactNode, type Ref, useId, useMemo, useState } from 'react';
import { isValidEmail, parseAddresses, suggestContacts } from '../contacts';
import { cx } from '../cx';
import { sameAddress } from '../format';
import { useI18n } from '../i18n';
import type { Contact } from '../types';
import { Avatar } from './Avatar';

interface Props {
  label: string;
  value: Contact[];
  /** Text being typed, not yet turned into a chip (owned by the composer so sending includes it). */
  text: string;
  contacts: Contact[];
  placeholder?: string;
  inputRef?: Ref<HTMLInputElement>;
  /** Rendered at the end of the field, e.g. the "Cc" toggle. */
  trailing?: ReactNode;
  /** A field of a form (a box, its label for screen readers), rather than a line of the composer. */
  boxed?: boolean;
  onChange: (value: Contact[]) => void;
  onText: (text: string) => void;
}

/** Recipients as removable chips, with suggestions from known contacts. */
export function RecipientField({
  label,
  value,
  text,
  contacts,
  placeholder,
  inputRef,
  trailing,
  boxed = false,
  onChange,
  onText,
}: Props) {
  const { t } = useI18n();
  const listId = useId();
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(0);

  const suggestions = useMemo(
    () => (focused && !dismissed ? suggestContacts(contacts, text, value) : []),
    [focused, dismissed, contacts, text, value],
  );
  const open = suggestions.length > 0;

  const add = (added: Contact[], rest = '') => {
    const fresh = added.filter(
      (c, i) => !value.some((v) => sameAddress(v, c)) && added.findIndex((x) => sameAddress(x, c)) === i,
    );
    onChange([...value, ...fresh]);
    onText(rest);
    setActive(0);
  };

  const commit = () => {
    if (text.trim()) {
      add(parseAddresses(text, contacts));
    }
  };

  // Typing or pasting a separator turns everything before it into chips.
  const onInput = (next: string) => {
    setDismissed(false);
    setActive(0);
    const parts = next.split(/[,;]/);
    if (parts.length > 1) {
      add(parseAddresses(parts.slice(0, -1).join(','), contacts), parts[parts.length - 1].trimStart());
    } else {
      onText(next);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const modified = e.ctrlKey || e.metaKey;
    if (open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (i + step + suggestions.length) % suggestions.length);
    } else if (open && !modified && (e.key === 'Enter' || e.key === 'Tab')) {
      e.preventDefault();
      add([suggestions[active]]);
    } else if (e.key === 'Enter' && !modified) {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape' && open) {
      // Close the suggestions, not the composer.
      e.preventDefault();
      e.stopPropagation();
      setDismissed(true);
    } else if (e.key === 'Backspace' && !text && value.length > 0) {
      onChange(value.slice(0, -1));
    }
  };

  return (
    <label
      className={cx(
        'relative flex flex-none cursor-text items-start',
        boxed
          ? 'border-line-emphasis bg-canvas focus-within:border-accent-emphasis min-h-[38px] rounded-md border px-2'
          : 'border-line focus-within:border-b-accent-emphasis mx-4 min-h-11 gap-3 border-b',
      )}
    >
      <span className={boxed ? 'sr-only' : 'text-fg-muted w-10 flex-none pt-[11px] text-sm'}>{label}</span>
      {/* A reply-all to 50 people wraps, then scrolls past ~4 lines. */}
      <span className="flex max-h-28 min-w-0 flex-1 flex-wrap items-center gap-1 overflow-y-auto py-2">
        {value.map((contact) => {
          const valid = isValidEmail(contact.email);
          return (
            <span
              key={contact.email}
              className={cx(
                'inline-flex h-7 max-w-full items-center gap-1.5 overflow-hidden text-ellipsis whitespace-nowrap rounded-full border py-0 pr-0.5 pl-0.5 text-sm',
                valid ? 'border-transparent bg-canvas-inset' : 'border-danger-emphasis bg-danger-muted text-fg-danger',
              )}
              title={valid ? contact.email : t.invalidAddress(contact.email)}
            >
              <Avatar contact={contact} size={24} />
              {contact.name}
              <button
                type="button"
                className="text-fg-muted hover:bg-hover hover:text-fg grid size-5 flex-none place-items-center rounded-full border-0 bg-transparent p-0"
                aria-label={t.removeRecipient(contact.name)}
                onClick={(e) => {
                  onChange(value.filter((c) => c !== contact));
                  // The button disappears: keep the focus in the field (and the composer).
                  e.currentTarget.closest('label')?.querySelector('input')?.focus();
                }}
              >
                <X size={12} />
              </button>
            </span>
          );
        })}
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          // Named by the label alone, not by the chips the label also holds.
          aria-label={label}
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open ? `${listId}-${active}` : undefined}
          autoComplete="off"
          className="h-[26px] min-w-[120px] flex-1 border-0 bg-transparent outline-none placeholder:text-(--control-fgColor-placeholder)"
          value={text}
          placeholder={value.length === 0 ? placeholder : undefined}
          onChange={(e) => onInput(e.target.value)}
          onPaste={(e) => {
            // A list of addresses alone (a column of a spreadsheet, a line of them): one chip each.
            const parts = e.clipboardData
              .getData('text')
              .split(/[\s,;]+/)
              .filter(Boolean);
            if (parts.length < 2 || !parts.every(isValidEmail)) {
              return;
            }
            e.preventDefault();
            add(parseAddresses(parts.join(','), contacts), text);
          }}
          onKeyDown={onKeyDown}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            // In a form, the text typed counts as it is: made a chip on leaving, it would move the
            // button being pressed.
            if (!boxed) {
              commit();
            }
          }}
        />
      </span>
      {trailing}
      {open && (
        <div
          id={listId}
          role="listbox"
          className={cx(
            'border-line bg-canvas absolute top-[calc(100%+4px)] right-0 z-5 m-0 list-none rounded-md border p-1 shadow-lg',
            boxed ? 'left-0' : 'left-10',
          )}
        >
          {suggestions.map((contact, i) => (
            // Keyboard selection goes through the combobox (arrows + Enter).
            // biome-ignore lint/a11y/useKeyWithClickEvents: see above.
            <div
              key={contact.email}
              id={`${listId}-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === active}
              className={cx('flex cursor-pointer items-center gap-3 rounded-sm p-2', i === active && 'bg-accent-muted')}
              // Keep the focus in the input so it doesn't commit the half-typed text.
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => add([contact])}
            >
              <Avatar contact={contact} size={28} />
              <span className="flex min-w-0 flex-col leading-[1.3]">
                <span className="truncate font-medium">{contact.name}</span>
                <span className="text-fg-muted truncate text-xs">{contact.email}</span>
              </span>
            </div>
          ))}
        </div>
      )}
    </label>
  );
}
