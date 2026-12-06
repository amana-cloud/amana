import { LayoutGrid, type LucideIcon, Monitor, Settings2 } from 'lucide-react';
import { type KeyboardEvent, type MouseEvent, useEffect, useId, useRef, useState } from 'react';
import { DevicesLink } from '../account/DevicesLink';
import { APPS, type AppId, type AppPage } from '../apps';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { AccountDetails } from '../types';

import { useOwnProfile } from './Profile';

interface Props {
  current: AppPage;
  onSwitch: (app: AppId) => void;
  /** Read when the panel opens: the administration is offered to admins only. */
  loadAccount: () => Promise<AccountDetails>;
  onOpenAdmin: () => void;
}

const TILE =
  'group flex flex-col items-center gap-1.5 rounded-lg p-2 text-center text-sm outline-none transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:ring-2 focus-visible:ring-focus';

/** The grid button by the logo: Amana's apps, one click away from each other. */
export function AppSwitcher({ current, onSwitch, loadAccount, onOpenAdmin }: Props) {
  const { t } = useI18n();
  const own = useOwnProfile();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [timu, setTimu] = useState(current === 'timu');
  const [admin, setAdmin] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) {
      return;
    }
    let current = true;
    const controller = new AbortController();
    fetch('/timu/health', { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => response.status === 200 && (await response.text()) === '')
      .then((available) => current && setTimu(available))
      .catch(() => current && setTimu(false));
    loadAccount()
      .then((details) => current && setAdmin(details.admin))
      .catch((error) => console.warn('Account details unavailable', error));
    gridRef.current?.querySelector<HTMLElement>('[aria-current="page"]')?.focus();
    // Clicking or tabbing anywhere else closes it.
    const onOutside = (e: Event) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onOutside);
    document.addEventListener('focusin', onOutside);
    return () => {
      current = false;
      controller.abort();
      document.removeEventListener('pointerdown', onOutside);
      document.removeEventListener('focusin', onOutside);
    };
  }, [open, loadAccount]);

  const close = () => {
    setOpen(false);
    triggerRef.current?.focus();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      // Keep the global Escape shortcut (close the conversation) out of it.
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) {
      return;
    }
    e.preventDefault();
    const tiles = [...(gridRef.current?.querySelectorAll<HTMLElement>('a, button') ?? [])];
    const index = tiles.indexOf(document.activeElement as HTMLElement);
    tiles[(index + step + tiles.length) % tiles.length]?.focus();
  };

  /** A plain click switches in place; a middle or modified click opens the link as the browser would. */
  const follow = (app: AppId) => (e: MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      return;
    }
    e.preventDefault();
    setOpen(false);
    onSwitch(app);
  };

  return (
    <div ref={rootRef} className="relative flex-none">
      <button
        ref={triggerRef}
        type="button"
        className={cx(
          'grid size-9 place-items-center rounded-md text-sidebar-fg transition-colors hover:bg-sidebar-hover hover:text-sidebar-fg-active',
          open && 'bg-sidebar-hover text-sidebar-fg-active',
        )}
        aria-label={t.apps}
        title={t.apps}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <LayoutGrid size={18} />
      </button>
      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label={t.apps}
          onKeyDown={onKeyDown}
          className="bg-canvas text-fg ring-line motion-safe:animate-dialog-enter absolute top-[calc(100%+6px)] left-0 z-40 w-64 rounded-lg p-2 shadow-lg ring-1"
        >
          <div ref={gridRef} className="grid grid-cols-3 gap-1">
            {APPS.filter(({ id }) => id !== 'timu' || timu).map(({ id, icon, path }) => (
              <a
                key={id}
                href={path}
                className={TILE}
                aria-current={id === current ? 'page' : undefined}
                onClick={follow(id)}
              >
                <Tile icon={icon} active={id === current} />
                <span className={cx(id === current ? 'font-semibold' : 'text-fg-muted group-hover:text-fg')}>
                  {t.appNames[id]}
                </span>
              </a>
            ))}
            {own && (
              <DevicesLink className={TILE} onFollow={close}>
                <Tile icon={Monitor} active={current === 'devices'} />
                <span>{t.devices}</span>
              </DevicesLink>
            )}
            {admin && (
              <button
                type="button"
                className={TILE}
                onClick={() => {
                  setOpen(false);
                  onOpenAdmin();
                }}
              >
                <Tile icon={Settings2} active={false} />
                <span className="text-fg-muted group-hover:text-fg">{t.administration}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Tile({ icon: Icon, active }: { icon: LucideIcon; active: boolean }) {
  return (
    <span
      className={cx(
        'grid size-12 place-items-center rounded-xl ring-1',
        active ? 'bg-primary text-on-primary ring-primary' : 'bg-canvas-muted text-fg ring-line',
      )}
    >
      <Icon size={22} strokeWidth={1.75} />
    </span>
  );
}
