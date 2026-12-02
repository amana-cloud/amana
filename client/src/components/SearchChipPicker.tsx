import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { conjuncts, conjunctText, normalize, searchDate } from '../search';
import { formQuery, readForm } from '../searchForm';
import type { Contact } from '../types';

export type ChipField = 'from' | 'to' | 'within';

/** A chip edits one constraint. Other clauses, including a grouped OR, remain in the query. */
export function SearchChipPicker({
  field,
  query,
  contacts,
  onApply,
  onCustom,
  onClose,
}: {
  field: ChipField;
  query: string;
  contacts: Contact[];
  onApply: (q: string) => void;
  onCustom: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const box = useRef<HTMLDivElement>(null);
  const [form] = useState(() => readForm(query));
  const [value, setValue] = useState(field === 'within' ? '' : form[field]);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>('input,button')?.focus();
    const dismiss = (e: PointerEvent) => {
      if (
        e.target instanceof Element &&
        !box.current?.contains(e.target) &&
        !e.target.closest('[aria-controls="search-chip-picker"]')
      )
        onClose();
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [onClose]);
  const chooseTime = (time: string) => {
    const clauses = conjuncts(query).filter((node) => !(node.kind === 'term' && searchDate(node.term, Date.now())));
    const parts = clauses.map((node) => conjunctText(query, node));
    onApply([...parts, time].filter(Boolean).join(' '));
  };
  const entry = 'hover:bg-hover focus-visible:bg-hover block w-full rounded px-2 py-1.5 text-left text-sm';
  return (
    <div
      id="search-chip-picker"
      ref={box}
      className="border-line bg-canvas absolute top-full left-4 z-20 w-72 max-w-[90%] rounded-lg border p-2 shadow-lg"
    >
      {field === 'within' ? (
        <div>
          <button className={entry} type="button" onClick={() => chooseTime('')}>
            {t.anyTime}
          </button>
          {(
            [
              ['7d', t.lastWeek],
              ['1m', t.lastMonth],
              ['1y', t.lastYear],
            ] as const
          ).map(([time, label]) => (
            <button key={time} type="button" className={entry} onClick={() => chooseTime(`newer_than:${time}`)}>
              {label}
            </button>
          ))}
          <button className={entry} type="button" onClick={onCustom}>
            {t.dateWithin}…
          </button>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onApply(formQuery({ ...form, [field]: value }));
          }}
        >
          <div className="flex items-center gap-2">
            <input
              aria-label={t[field]}
              placeholder={t[field]}
              className="border-line-emphasis h-9 min-w-0 flex-1 rounded border px-2"
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            <button type="submit" className="btn btn-primary btn-sm">
              {t.searchPlaceholder}
            </button>
          </div>
          {contacts
            .filter((c) => normalize(`${c.name} ${c.email}`).includes(normalize(value)))
            .slice(0, 5)
            .map((c) => (
              <button
                type="button"
                key={c.email}
                className={entry}
                onClick={() => onApply(formQuery({ ...form, [field]: c.email }))}
              >
                <span className="block truncate">{c.name}</span>
                <span className="text-fg-muted block truncate text-xs">{c.email}</span>
              </button>
            ))}
        </form>
      )}
    </div>
  );
}
