import {
  ArrowLeft,
  Globe,
  type LucideIcon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  UserRound,
  UsersRound,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Avatar } from '../components/Avatar';
import { CommandPalette } from '../components/CommandPalette';
import { Wordmark } from '../components/Logo';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { Contact } from '../types';
import type { AdminSection } from './route';

interface Props {
  me: Contact;
  section: AdminSection;
  counts: Record<AdminSection, number | undefined>;
  onNavigate: (section: AdminSection) => void;
  onClose: () => void;
  /** Whether the instance has mail: its domains are listed then only. */
  mail: boolean;
}

const ROW =
  'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active rounded-md focus-visible:outline-sidebar-fg-active';

export function AdminNavigation({ me, section, counts, onNavigate, onClose, mail }: Props) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const toggleLabel = collapsed ? t.expandMenu : t.collapseMenu;
  const ToggleIcon = collapsed ? PanelLeftOpen : PanelLeftClose;
  const shortcut = /Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
  const groups: { label: string; entries: { id: AdminSection; label: string; icon: LucideIcon }[] }[] = [
    {
      label: t.adminDirectory,
      entries: [
        { id: 'users', label: t.adminUsers, icon: UserRound },
        { id: 'groups', label: t.adminGroups, icon: UsersRound },
      ],
    },
    ...(mail
      ? [{ label: t.adminMail, entries: [{ id: 'domains' as const, label: t.adminDomains, icon: Globe }] }]
      : []),
    { label: t.adminInstance, entries: [{ id: 'settings', label: t.adminSettings, icon: Settings }] },
  ];

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) {
        searchButton.current?.focus();
      }
    });
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k') {
        return;
      }
      if (!searchOpen && document.querySelector('dialog[open]')) {
        return;
      }
      e.preventDefault();
      if (searchOpen) {
        closeSearch();
      } else {
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeSearch, searchOpen]);

  return (
    <aside
      aria-label={t.administration}
      className={cx(
        'bg-sidebar text-sidebar-fg flex min-h-0 flex-col px-3 py-3 lg:border-sidebar-line lg:border-r max-lg:gap-2 max-lg:pb-2',
        collapsed ? 'lg:w-16' : 'lg:w-(--sidebar-width)',
      )}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center max-lg:gap-x-1 lg:grid-cols-[minmax(0,1fr)_auto]">
        <h1 className={cx('text-sidebar-fg-active flex h-10 items-center lg:pl-2', collapsed && 'lg:sr-only')}>
          <Wordmark />
          <span className="sr-only">{t.administration}</span>
        </h1>
        <button
          type="button"
          className={cx(
            ROW,
            'grid h-10 w-8 place-items-center max-lg:hidden',
            collapsed && 'lg:col-span-2 lg:justify-self-center',
          )}
          aria-label={toggleLabel}
          aria-expanded={!collapsed}
          title={toggleLabel}
          onClick={() => setCollapsed(!collapsed)}
        >
          <ToggleIcon size={16} strokeWidth={1.75} />
        </button>
        <button
          ref={searchButton}
          type="button"
          className={cx(
            ROW,
            'flex h-9 items-center gap-2 whitespace-nowrap lg:col-span-2 lg:mt-3',
            'max-lg:size-10 max-lg:justify-center',
            collapsed
              ? 'lg:size-10 lg:justify-center lg:justify-self-center'
              : 'lg:border-sidebar-line lg:bg-sidebar-hover lg:border lg:px-3',
          )}
          aria-label={t.adminSearchSections}
          aria-haspopup="dialog"
          aria-keyshortcuts="Control+K Meta+K"
          title={t.adminSearchSections}
          onClick={() => setSearchOpen(true)}
        >
          <Search size={16} strokeWidth={1.75} className="shrink-0" />
          <span className={cx('mr-auto text-sm max-lg:hidden', collapsed && 'lg:hidden')}>{t.searchPlaceholder}</span>
          <kbd
            className={cx('border-sidebar-line text-sidebar-fg bg-transparent max-lg:hidden', collapsed && 'lg:hidden')}
          >
            {shortcut}
          </kbd>
        </button>
        <button
          type="button"
          className={cx(
            ROW,
            'flex h-9 items-center gap-2.5 text-sm max-lg:size-10 max-lg:justify-center lg:col-span-2 lg:mt-4',
            collapsed ? 'lg:justify-center' : 'lg:px-3',
          )}
          aria-label={t.backToMail}
          title={t.backToMail}
          onClick={onClose}
        >
          <ArrowLeft size={16} strokeWidth={1.75} className="shrink-0" />
          <span className={cx('max-lg:hidden', collapsed && 'lg:hidden')}>{t.backToMail}</span>
        </button>
      </div>

      <nav
        className="flex min-h-0 gap-1 lg:mt-5 lg:flex-1 lg:flex-col lg:gap-5 lg:overflow-y-auto lg:p-0.5"
        aria-label={t.adminSections}
      >
        {groups.map(({ label, entries }) => (
          <div className="contents lg:block" key={label}>
            <p className={cx('px-2.5 pb-1.5 text-xs max-lg:hidden', collapsed && 'lg:hidden')}>{label}</p>
            <ul className="contents lg:block lg:space-y-0.5">
              {entries.map(({ id, label, icon: Icon }) => (
                <li className="min-w-0 max-lg:flex-1" key={id}>
                  <button
                    type="button"
                    className={cx(
                      ROW,
                      'flex h-9 w-full items-center gap-2.5 text-sm max-lg:h-10 max-lg:justify-center max-lg:gap-1.5 max-lg:px-1',
                      collapsed ? 'lg:justify-center' : 'lg:px-2.5',
                      id === section && 'bg-sidebar-active text-sidebar-fg-active font-semibold',
                    )}
                    aria-current={id === section ? 'page' : undefined}
                    title={label}
                    onClick={() => onNavigate(id)}
                  >
                    <Icon size={16} strokeWidth={1.75} className="shrink-0 max-[360px]:hidden" />
                    <span className={cx('truncate', collapsed && 'lg:sr-only')}>{label}</span>
                    {counts[id] !== undefined && (
                      <span
                        aria-hidden="true"
                        className={cx('ml-auto text-xs tabular-nums max-lg:hidden', collapsed && 'lg:hidden')}
                      >
                        {counts[id]}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>

      <div
        className={cx(
          'border-sidebar-line mt-3 flex shrink-0 items-center gap-2.5 border-t pt-3 max-lg:hidden',
          collapsed ? 'justify-center' : 'px-2',
        )}
        title={me.email}
      >
        <Avatar contact={me} size={30} />
        <div className={cx('min-w-0', collapsed && 'sr-only')}>
          <p className="text-sidebar-fg-active truncate text-sm font-medium">{me.name || me.email}</p>
          {me.name && me.name !== me.email && <p className="truncate text-xs">{me.email}</p>}
        </div>
      </div>

      {searchOpen && (
        <CommandPalette
          label={t.adminSearchSections}
          commands={groups.flatMap(({ label, entries }) =>
            entries.map((entry) => ({ ...entry, group: label, run: () => onNavigate(entry.id) })),
          )}
          onClose={closeSearch}
        />
      )}
    </aside>
  );
}
