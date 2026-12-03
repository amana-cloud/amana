import { Command, Keyboard, Pencil, Plus, Settings, User, UserCheck, Users } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import type { AppId } from '../apps';
import { cx } from '../cx';
import { FOLDER_ICONS, FOLDERS } from '../folders';
import { useI18n } from '../i18n';
import { NotificationBell } from '../notifications/Notifications';
import type { AccountDetails, Contact, Label, MailAccount, View } from '../types';
import { AccountMenu } from './AccountMenu';
import { AppRail, CollapseButton, RailButton } from './AppRail';
import { AppSwitcher } from './AppSwitcher';
import { Wordmark } from './Logo';

const FOOTER_BUTTON =
  'flex h-8 items-center gap-2.5 whitespace-nowrap rounded-md px-3 text-sidebar-fg text-sm transition-[background,color] hover:bg-sidebar-hover hover:text-sidebar-fg-active';

interface Props {
  view: View;
  labels: Label[];
  counts: Partial<Record<View, number>>;
  open: boolean;
  onSelect: (view: View) => void;
  onCompose: () => void;
  onOpenSettings: () => void;
  onOpenShortcuts: () => void;
  onOpenPalette: () => void;
  onCreateLabel: () => void;
  me: Contact;
  /** The person's mailboxes: a choice when they belong to a group. */
  accounts: MailAccount[];
  accountId: string;
  onOpenAccount: (id: string) => void;
  demo: boolean;
  loadAccount: () => Promise<AccountDetails>;
  onOpenAdmin: () => void;
  onSwitchApp: (app: AppId) => void;
  onSignOut: () => void;
  /** Reduces the menu to a rail of icons (wide screens). */
  onCollapse: () => void;
  /** The rail stands in on wide screens: this full menu is the small screens' drawer only. */
  railed: boolean;
}

export function Sidebar({
  view,
  labels,
  counts,
  open,
  onSelect,
  onCompose,
  onOpenSettings,
  onOpenShortcuts,
  onOpenPalette,
  onCreateLabel,
  me,
  accounts,
  accountId,
  onOpenAccount,
  demo,
  loadAccount,
  onOpenAdmin,
  onSwitchApp,
  onSignOut,
  onCollapse,
  railed,
}: Props) {
  const { t } = useI18n();
  // The panel is about the person, whichever mailbox is open.
  const own = accounts.find((a) => !a.shared);
  /** Personnel is the person's own: no such folder in a shared or delegated mailbox. */
  const current = accounts.find((a) => a.id === accountId);
  const person = own ? { name: own.name, email: own.email } : me;

  return (
    <aside
      className={cx(
        'flex min-h-0 flex-col bg-sidebar p-3 text-sidebar-fg',
        // Keys shown on the dark green: outlined, not raised.
        '[&_kbd]:border-sidebar-line [&_kbd]:border-b [&_kbd]:bg-transparent [&_kbd]:text-sidebar-fg',
        'max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-30 max-lg:w-[272px] max-lg:transition-[translate,visibility] max-lg:duration-200 max-lg:ease-[ease]',
        // Closed on small screens: off screen, and hidden so Tab and screen readers skip it too.
        open ? 'max-lg:shadow-lg' : 'max-lg:invisible max-lg:-translate-x-full',
        railed && 'lg:hidden',
      )}
    >
      <div className="mt-1 mb-5 flex items-center justify-between gap-2">
        <Wordmark className="text-sidebar-fg-active h-10 px-2" />
        <div className="flex items-center gap-0.5">
          <NotificationBell />
          <AppSwitcher current="mail" onSwitch={onSwitchApp} loadAccount={loadAccount} onOpenAdmin={onOpenAdmin} />
        </div>
      </div>

      <button
        type="button"
        className="btn bg-sidebar-button text-sidebar-button-fg hover:bg-sidebar-button-hover mb-5 h-11 w-full justify-start gap-3 rounded-lg px-4 font-semibold shadow-[0_1px_0_rgb(0_0_0/0.2)]"
        onClick={onCompose}
        title={`${t.compose} (C)`}
      >
        <Pencil size={16} strokeWidth={2} />
        {t.compose}
      </button>

      {accounts.length > 1 && (
        <nav className="mb-4 flex flex-col gap-0.5" aria-label={t.mailboxes}>
          {accounts.map((account) => {
            const active = account.id === accountId;
            const Icon = account.delegated ? UserCheck : account.shared ? Users : User;
            const label = account.shared ? account.name : t.myMailbox;
            return (
              <button
                key={account.id}
                type="button"
                className={cx(
                  'flex h-8 items-center gap-3 rounded-md px-3 text-left text-sm transition-[background,color]',
                  active
                    ? 'font-semibold text-sidebar-fg-active'
                    : 'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active',
                )}
                aria-current={active ? 'true' : undefined}
                title={account.delegated ? t.delegatedTo(account.email) : account.email}
                aria-label={account.unread ? t.mailboxUnread(label, account.unread) : undefined}
                onClick={() => !active && onOpenAccount(account.id)}
              >
                <Icon size={16} strokeWidth={1.75} />
                <span className="truncate">{label}</span>
                {active ? (
                  <span className="bg-sidebar-button ml-auto size-1.5 flex-none rounded-full" />
                ) : account.unread ? (
                  <span className="ml-auto text-xs font-semibold tabular-nums">{account.unread}</span>
                ) : null}
              </button>
            );
          })}
        </nav>
      )}

      <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto" aria-label={t.folderNav}>
        {FOLDERS.filter((id) => id !== 'personal' || !current?.shared).map((id) => {
          const Icon = FOLDER_ICONS[id];
          return (
            <NavItem key={id} active={view === id} count={counts[id]} onClick={() => onSelect(id)}>
              <Icon size={18} strokeWidth={1.75} />
              {t.folders[id]}
            </NavItem>
          );
        })}

        <div className="text-sidebar-fg mt-5 mb-1 flex items-center justify-between pr-1 pl-3 text-sm font-medium">
          {t.labels}
          <button
            type="button"
            className="text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active grid size-6 place-items-center rounded-sm"
            title={t.newLabel}
            aria-label={t.newLabel}
            onClick={onCreateLabel}
          >
            <Plus size={14} strokeWidth={2} />
          </button>
        </div>
        {labels.map((label) => {
          const key: View = `label:${label.id}`;
          return (
            <NavItem key={key} active={view === key} count={counts[key]} onClick={() => onSelect(key)}>
              <span
                className="mx-1 size-2.5 rounded-full bg-[hsl(var(--hue)_65%_62%)]"
                style={{ '--hue': label.hue } as CSSProperties}
              />
              {label.name}
            </NavItem>
          );
        })}
      </nav>

      <div className="border-sidebar-line flex flex-col gap-1 border-t pt-3">
        <button type="button" className={FOOTER_BUTTON} onClick={onOpenPalette}>
          <Command size={16} />
          {t.commands}
          <kbd className="ml-auto whitespace-nowrap">Ctrl K</kbd>
        </button>
        <button type="button" className={FOOTER_BUTTON} onClick={onOpenShortcuts}>
          <Keyboard size={16} />
          {t.shortcuts}
          <kbd className="ml-auto whitespace-nowrap">?</kbd>
        </button>
        <button type="button" className={FOOTER_BUTTON} onClick={onOpenSettings}>
          <Settings size={16} />
          {t.settings}
        </button>
        <CollapseButton onClick={onCollapse} />
      </div>
      <div className="border-sidebar-line mt-3 border-t pt-3">
        <AccountMenu
          me={person}
          demo={demo}
          loadDetails={loadAccount}
          onOpenAdmin={onOpenAdmin}
          onSignOut={onSignOut}
        />
      </div>
    </aside>
  );
}

function NavItem({
  active,
  count,
  onClick,
  children,
}: {
  active: boolean;
  count?: number;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={cx(
        'flex h-9 items-center gap-3 rounded-md px-3 text-left text-base transition-[background,color]',
        active
          ? 'bg-sidebar-active font-semibold text-sidebar-fg-active'
          : 'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active',
      )}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
    >
      {children}
      {count ? <span className="ml-auto text-xs font-semibold tabular-nums">{count}</span> : null}
    </button>
  );
}

/** The mail's menu reduced to a rail, as Timu shows it: the same entries, as icons named by their tooltips. */
export function MailRail({
  view,
  labels,
  counts,
  onSelect,
  onCompose,
  onOpenSettings,
  me,
  accounts,
  accountId,
  onOpenAccount,
  demo,
  loadAccount,
  onOpenAdmin,
  onSwitchApp,
  onSignOut,
  onExpand,
}: Omit<Props, 'open' | 'onCollapse' | 'railed' | 'onOpenShortcuts' | 'onOpenPalette' | 'onCreateLabel'> & {
  onExpand: () => void;
}) {
  const { t } = useI18n();
  const own = accounts.find((a) => !a.shared);
  const current = accounts.find((a) => a.id === accountId);
  const person = own ? { name: own.name, email: own.email } : me;
  return (
    <AppRail
      current="mail"
      onSwitch={onSwitchApp}
      loadAccount={loadAccount}
      onOpenAdmin={onOpenAdmin}
      onExpand={onExpand}
      className="max-lg:hidden"
      footer={<RailButton icon={Settings} label={t.settings} onClick={onOpenSettings} />}
      account={
        <AccountMenu
          compact
          me={person}
          demo={demo}
          loadDetails={loadAccount}
          onOpenAdmin={onOpenAdmin}
          onSignOut={onSignOut}
        />
      }
    >
      <button
        type="button"
        className="bg-sidebar-button text-sidebar-button-fg hover:bg-sidebar-button-hover mb-2 grid size-9 flex-none place-items-center rounded-lg shadow-[0_1px_0_rgb(0_0_0/0.2)]"
        aria-label={t.compose}
        title={`${t.compose} (C)`}
        onClick={onCompose}
      >
        <Pencil size={17} strokeWidth={2} />
      </button>
      {accounts.length > 1 && (
        <nav className="border-sidebar-line mb-2 flex flex-col gap-0.5 border-b pb-2" aria-label={t.mailboxes}>
          {accounts.map((account) => {
            const active = account.id === accountId;
            const label = account.shared ? account.name : t.myMailbox;
            return (
              <RailButton
                key={account.id}
                icon={account.delegated ? UserCheck : account.shared ? Users : User}
                label={label}
                active={active}
                count={active ? undefined : account.unread}
                onClick={() => !active && onOpenAccount(account.id)}
              />
            );
          })}
        </nav>
      )}
      <nav className="flex flex-col items-center gap-0.5" aria-label={t.folderNav}>
        {FOLDERS.filter((id) => id !== 'personal' || !current?.shared).map((id) => (
          <RailButton
            key={id}
            icon={FOLDER_ICONS[id]}
            label={t.folders[id]}
            active={view === id}
            count={counts[id]}
            onClick={() => onSelect(id)}
          />
        ))}
        {labels.map((label) => {
          const key: View = `label:${label.id}`;
          return (
            <RailButton
              key={key}
              label={label.name}
              active={view === key}
              count={counts[key]}
              onClick={() => onSelect(key)}
            >
              <span
                className="size-2.5 rounded-full bg-[hsl(var(--hue)_65%_62%)]"
                style={{ '--hue': label.hue } as CSSProperties}
              />
            </RailButton>
          );
        })}
      </nav>
    </AppRail>
  );
}
