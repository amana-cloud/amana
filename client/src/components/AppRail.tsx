import type { LucideIcon } from 'lucide-react';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import { type MouseEvent, type ReactNode, useEffect, useState } from 'react';
import { APPS, type AppId, type AppPage } from '../apps';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import { NotificationBell } from '../notifications/Notifications';
import type { AccountDetails } from '../types';
import { AppSwitcher } from './AppSwitcher';
import { Wordmark } from './Logo';

/** A menu shown in full, or reduced to a rail of icons; each app remembers its own. */
export type MenuMode = 'full' | 'rail';

interface Common {
  current: AppPage;
  onSwitch: (app: AppId) => void;
  loadAccount: () => Promise<AccountDetails>;
  onOpenAdmin: () => void;
}

/** Timu is offered only where it answers, as in the app switcher. */
function useApps(current: AppPage) {
  const [timu, setTimu] = useState(current === 'timu');
  useEffect(() => {
    if (current === 'timu') {
      return;
    }
    const controller = new AbortController();
    fetch('/timu/health', { signal: controller.signal, cache: 'no-store' })
      .then(async (response) => setTimu(response.status === 200 && (await response.text()) === ''))
      .catch(() => {});
    return () => controller.abort();
  }, [current]);
  return APPS.filter(({ id }) => id !== 'timu' || timu);
}

/** A plain click switches in place; a middle or modified click opens the link as the browser would. */
function follow(app: AppId, onSwitch: (app: AppId) => void) {
  return (event: MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
      return;
    }
    event.preventDefault();
    onSwitch(app);
  };
}

const RAIL_ITEM = 'relative grid size-9 flex-none place-items-center rounded-md transition-[background,color]';
/** One color set each: two utilities for the same property would leave the winner to the stylesheet's order. */
const RAIL_REST = 'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active';
const RAIL_CURRENT = 'bg-sidebar-active text-sidebar-fg-active';
const RAIL_APP = 'bg-sidebar-button text-sidebar-button-fg hover:bg-sidebar-button-hover';

/** An icon of the rail, named by its tooltip and for screen readers; a count shows as a badge. */
export function RailButton({
  icon: Icon,
  label,
  active,
  count,
  onClick,
  children,
}: {
  icon?: LucideIcon;
  label: string;
  active?: boolean;
  count?: number;
  onClick: () => void;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      className={cx(RAIL_ITEM, active ? RAIL_CURRENT : RAIL_REST)}
      aria-label={count ? `${label} (${count})` : label}
      title={label}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
    >
      {Icon ? <Icon size={19} strokeWidth={1.8} /> : children}
      {!!count && (
        <span className="bg-sidebar-button text-sidebar-button-fg absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full px-1 text-[10px] leading-none font-semibold tabular-nums">
          {count > 99 ? '99+' : count}
        </span>
      )}
    </button>
  );
}

/** The menu reduced: the app switcher, the apps, then the app's own icons, and the account at the bottom. */
export function AppRail({
  current,
  onSwitch,
  loadAccount,
  onOpenAdmin,
  onExpand,
  account,
  footer,
  children,
  className,
}: Common & {
  onExpand: () => void;
  account: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const { t } = useI18n();
  const apps = useApps(current);
  return (
    <aside
      className={cx(
        'bg-sidebar text-sidebar-fg relative z-30 flex min-h-0 w-14 flex-none flex-col items-center py-3',
        className,
      )}
    >
      <AppSwitcher current={current} onSwitch={onSwitch} loadAccount={loadAccount} onOpenAdmin={onOpenAdmin} />
      <div className="mt-1">
        <NotificationBell compact />
      </div>
      <nav className="border-sidebar-line mt-3 grid gap-1.5 border-t pt-3" aria-label={t.apps}>
        {apps.map(({ id, path, icon: Icon }) => (
          <a
            key={id}
            href={path}
            title={t.appNames[id]}
            aria-label={t.appNames[id]}
            aria-current={id === current ? 'page' : undefined}
            className={cx(RAIL_ITEM, id === current ? RAIL_APP : RAIL_REST)}
            onClick={follow(id, onSwitch)}
          >
            <Icon size={20} strokeWidth={1.8} />
          </a>
        ))}
      </nav>
      {children && (
        <div className="border-sidebar-line mt-3 flex min-h-0 flex-1 [scrollbar-width:none] flex-col items-center gap-1 overflow-y-auto border-t pt-3">
          {children}
        </div>
      )}
      <div className="mt-auto flex flex-col items-center gap-1 pt-3">
        {footer}
        {/* Small screens keep the rail: nothing to expand there. */}
        <div className="max-lg:hidden">
          <RailButton icon={PanelLeftOpen} label={t.expandMenu} onClick={onExpand} />
        </div>
        <div className="mt-2">{account}</div>
      </div>
    </aside>
  );
}

/** The footer entry that reduces a full menu to its rail. */
export function CollapseButton({ onClick, className }: { onClick: () => void; className?: string }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={cx(
        'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active flex h-8 items-center gap-2.5 rounded-md px-3 text-sm whitespace-nowrap transition-[background,color] max-lg:hidden',
        className,
      )}
      onClick={onClick}
    >
      <PanelLeftClose size={16} />
      {t.collapseMenu}
    </button>
  );
}

/** The menu in full, as the mail shows it: the wordmark, an action, the apps by name, the account. */
export function AppMenu({
  current,
  onSwitch,
  loadAccount,
  onOpenAdmin,
  onCollapse,
  action,
  account,
  className,
}: Common & { onCollapse: () => void; action?: ReactNode; account: ReactNode; className?: string }) {
  const { t } = useI18n();
  const apps = useApps(current);
  return (
    <aside
      className={cx(
        'bg-sidebar text-sidebar-fg relative z-30 flex min-h-0 w-(--sidebar-width) flex-none flex-col p-3',
        className,
      )}
    >
      <div className="mt-1 mb-5 flex items-center justify-between gap-2">
        <Wordmark className="text-sidebar-fg-active h-10 px-2" />
        <div className="flex items-center gap-0.5">
          <NotificationBell />
          <AppSwitcher current={current} onSwitch={onSwitch} loadAccount={loadAccount} onOpenAdmin={onOpenAdmin} />
        </div>
      </div>
      {action}
      <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto" aria-label={t.apps}>
        {apps.map(({ id, path, icon: Icon }) => (
          <a
            key={id}
            href={path}
            aria-current={id === current ? 'page' : undefined}
            className={cx(
              'flex h-9 items-center gap-3 rounded-md px-3 text-base transition-[background,color]',
              id === current
                ? 'bg-sidebar-active text-sidebar-fg-active font-semibold'
                : 'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active',
            )}
            onClick={follow(id, onSwitch)}
          >
            <Icon size={18} strokeWidth={1.75} />
            {t.appNames[id]}
          </a>
        ))}
      </nav>
      <div className="border-sidebar-line flex flex-col gap-1 border-t pt-3">
        <CollapseButton onClick={onCollapse} />
      </div>
      <div className="border-sidebar-line mt-3 border-t pt-3">{account}</div>
    </aside>
  );
}
