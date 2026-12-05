import { Check, type LucideIcon, Minus } from 'lucide-react';
import { type CSSProperties, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { cx } from '../cx';
import { IconButton } from './IconButton';

export interface MenuItem {
  id: string;
  label: string;
  icon?: LucideIcon;
  /** Colour dot, for labels. */
  hue?: number;
  /** Set for checkbox items; "mixed" when only some of the selection has it. */
  checked?: boolean | 'mixed';
  /** Draws a line above the item, to set it apart from the ones before. */
  separator?: boolean;
  onSelect: () => void;
}

interface Props {
  icon: LucideIcon;
  label: string;
  items: MenuItem[];
  align?: 'start' | 'end';
  /** Checkbox items keep the menu open so several can be toggled; plain items still close it. */
  keepOpen?: boolean;
}

/** Icon button opening a small menu, operable with arrows, Enter and Escape. */
export function Menu({ icon, label, items, align = 'start', keepOpen = false }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    listRef.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
    const onPointerDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (!open) {
      return;
    }
    const entries = [...(listRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
    const index = entries.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      entries[(index + step + entries.length) % entries.length]?.focus();
    } else if (e.key === 'Escape') {
      // Keep the global Escape shortcut (close the conversation) out of it.
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  return (
    <div ref={rootRef} className="relative flex-none">
      <IconButton
        ref={triggerRef}
        icon={icon}
        label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      />
      {open && (
        <div
          ref={listRef}
          role="menu"
          aria-label={label}
          className={cx(
            'absolute top-[calc(100%+4px)] z-15 flex min-w-[200px] flex-col rounded-md border border-line bg-canvas p-1 shadow-lg',
            align === 'end' ? 'right-0' : 'left-0',
          )}
          onKeyDown={onKeyDown}
        >
          {items.map(({ id, label, icon: Icon, hue, checked, separator, onSelect }) => (
            <button
              key={id}
              type="button"
              {...(checked === undefined
                ? { role: 'menuitem' }
                : { role: 'menuitemcheckbox', 'aria-checked': checked })}
              tabIndex={-1}
              className={cx(
                'flex h-[34px] items-center gap-2 whitespace-nowrap rounded-sm pr-3 pl-2 text-left text-fg-muted text-sm hover:bg-hover hover:text-fg focus-visible:bg-hover focus-visible:text-fg focus-visible:outline-none',
                separator &&
                  "relative mt-[9px] before:absolute before:-inset-x-1 before:-top-[5px] before:border-line before:border-t before:content-['']",
              )}
              onClick={() => {
                onSelect();
                if (!keepOpen || checked === undefined) {
                  close();
                }
              }}
            >
              {checked !== undefined && (
                <span
                  className={cx(
                    'grid size-4 flex-none place-items-center rounded-[4px] border-[1.5px] border-line-emphasis',
                    checked !== false && 'border-accent-emphasis bg-accent-emphasis text-fg-on-emphasis',
                  )}
                  aria-hidden="true"
                >
                  {checked === true && <Check size={12} strokeWidth={3} />}
                  {checked === 'mixed' && <Minus size={12} strokeWidth={3} />}
                </span>
              )}
              {Icon && <Icon size={16} strokeWidth={1.75} />}
              {hue !== undefined && (
                <span
                  className="size-2.5 flex-none rounded-full bg-[hsl(var(--hue)_60%_50%)]"
                  style={{ '--hue': hue } as CSSProperties}
                />
              )}
              <span className="flex-1">{label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
