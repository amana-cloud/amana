import { Check, ChevronDown } from 'lucide-react';
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { cx } from '../cx';
import { stripAccents } from '../format';
import { useI18n } from '../i18n';
import { allZones, cityOf, deviceZone, offsetMinutes, offsetOf } from './zone';

interface Props {
  zone: string;
  /** null: the device's zone again. */
  onChange: (zone: string | null) => void;
  /** What the zone is for, when not the calendar's ("Time zone"). */
  label?: string;
  /** The button's look, when not the header's. */
  className?: string;
}

const normalize = (text: string) => stripAccents(text).toLowerCase().replaceAll('_', ' ');

/** The zone the calendar shows, and a searchable list of the others. */
export function ZonePicker({ zone, onChange, label, className }: Props) {
  const { t, lang } = useI18n();
  const name = label ?? t.timeZone;
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const device = deviceZone();

  // West to east, then by name; offsets as they are today.
  const zones = useMemo(() => {
    if (!open) {
      return [];
    }
    const now = new Date();
    return allZones()
      .map((id) => ({ id, offset: offsetMinutes(id, now), label: offsetOf(id, lang, now) }))
      .sort((a, b) => a.offset - b.offset || a.id.localeCompare(b.id));
  }, [open, lang]);

  const shown = useMemo(() => {
    const words = normalize(search).split(/\s+/).filter(Boolean);
    return zones.filter((z) => {
      const text = normalize(`${z.id} ${z.label}`);
      return words.every((w) => text.includes(w));
    });
  }, [zones, search]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onOutside = (e: Event) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onOutside);
    document.addEventListener('focusin', onOutside);
    return () => {
      document.removeEventListener('pointerdown', onOutside);
      document.removeEventListener('focusin', onOutside);
    };
  }, [open]);

  // Opens on the zone shown; a search starts at its first match.
  useEffect(() => {
    if (!open) {
      return;
    }
    const index = search
      ? 0
      : Math.max(
          0,
          shown.findIndex((z) => z.id === zone),
        );
    setActive(index);
  }, [open, search, shown, zone]);

  useEffect(() => {
    listRef.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const close = () => {
    setOpen(false);
    setSearch('');
    triggerRef.current?.focus();
  };

  const pick = (id: string) => {
    onChange(id === device ? null : id);
    close();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => Math.min(Math.max(i + step, 0), shown.length - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const chosen = shown[active];
      if (chosen) {
        pick(chosen.id);
      }
    }
  };

  const optionId = (index: number) => `${listId}-${index}`;

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        className={cx(
          className ?? 'hover:bg-hover flex h-8 items-center gap-1.5 rounded-md px-2 text-sm',
          open && 'bg-hover',
        )}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={name}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="sr-only">{name} : </span>
        <span className="text-fg-muted tabular-nums">{offsetOf(zone, lang)}</span>
        <span aria-hidden="true" className="text-fg-muted">
          •
        </span>
        <span className="max-sm:hidden">{zone.replaceAll('_', ' ')}</span>
        <span className="sm:hidden">{cityOf(zone)}</span>
        <ChevronDown size={14} className="text-fg-muted" />
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={name}
          className="bg-canvas text-fg ring-line motion-safe:animate-dialog-enter absolute top-[calc(100%+6px)] right-0 z-40 flex w-80 max-w-[calc(100vw-32px)] flex-col rounded-lg shadow-lg ring-1"
        >
          <input
            // biome-ignore lint/a11y/noAutofocus: the panel opens to search in it.
            autoFocus
            role="combobox"
            aria-label={t.searchTimeZone}
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={shown[active] ? optionId(active) : undefined}
            placeholder={t.searchTimeZone}
            className="border-line text-fg h-10 rounded-t-lg border-b bg-transparent px-3 text-sm outline-none"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={onKeyDown}
          />
          <div
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label={t.timeZone}
            className="max-h-80 overflow-y-auto p-1"
          >
            {shown.map((z, i) => (
              // biome-ignore lint/a11y/useKeyWithClickEvents: the search field handles the keys (aria-activedescendant).
              <div
                key={z.id}
                id={optionId(i)}
                role="option"
                tabIndex={-1}
                aria-selected={i === active}
                className={cx(
                  'flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5 text-sm',
                  'aria-selected:bg-hover',
                  z.id === zone && 'font-semibold',
                )}
                onPointerMove={() => setActive(i)}
                onClick={() => pick(z.id)}
              >
                <span className="text-fg-muted w-20 flex-none tabular-nums">{z.label}</span>
                <span className="min-w-0 flex-1 truncate">{z.id.replaceAll('_', ' ')}</span>
                {z.id === zone && <Check size={14} aria-label={t.zoneShown} className="text-fg-accent flex-none" />}
                {z.id === device && <span className="text-fg-muted flex-none text-xs">{t.thisDevice}</span>}
              </div>
            ))}
          </div>
          {shown.length === 0 && <p className="text-fg-muted px-3 pb-3 text-sm">{t.noTimeZone}</p>}
        </div>
      )}
    </div>
  );
}
