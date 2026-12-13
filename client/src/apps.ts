import { BookUser, CalendarDays, type LucideIcon, Mail, MessagesSquare } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect } from 'react';
import { DEVICES_PATH } from './account/DevicesLink';
import { navigate, usePathname } from './location';

/**
 * Amana's apps, one address each: a reload or a shared link opens the same one.
 *
 *   /            the mail (the administration, /admin, opens over it)
 *   /calendar    the calendar
 *   /contacts    the address book, and the organization's directory
 *   /chat        Timu
 *
 * An instance offers some of them only (`modules` in /api/instance): Timu alone, for one.
 */
export type AppId = 'mail' | 'calendar' | 'contacts' | 'timu';

export type AppPage = AppId | 'devices';

export const APPS: { id: AppId; icon: LucideIcon; path: string }[] = [
  { id: 'mail', icon: Mail, path: '/' },
  { id: 'calendar', icon: CalendarDays, path: '/calendar' },
  { id: 'contacts', icon: BookUser, path: '/contacts' },
  { id: 'timu', icon: MessagesSquare, path: '/chat' },
];

function appOf(path: string): AppPage {
  if (path.replace(/\/$/, '') === DEVICES_PATH) {
    return 'devices';
  }
  const under = (prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
  return APPS.find(({ path }) => path !== '/' && under(path))?.id ?? 'mail';
}

/** The app the address bar shows, and a move to another (a new history entry). */
export function useApp(): [AppPage, (app: AppId) => void] {
  const app = appOf(usePathname());
  const go = useCallback((next: AppId) => {
    const target = APPS.find((a) => a.id === next);
    if (target && appOf(location.pathname) !== next) {
      navigate(target.path);
    }
  }, []);
  return [app, go];
}

/** The apps this instance offers, read from the sync service once signed in. */
export const ModulesContext = createContext<readonly AppId[]>(APPS.map(({ id }) => id));

/** Whether the instance offers mail: mailboxes, their addresses, storage and domains go with it. */
export function useMailOffered() {
  return useContext(ModulesContext).includes('mail');
}

/** The apps the instance offers, in the menus' order. */
export function useOfferedApps() {
  const offered = useContext(ModulesContext);
  return APPS.filter(({ id }) => offered.includes(id));
}

/**
 * Leaves an app the instance does not offer for the first it does, in place of the history entry:
 * `/` opens Timu on an instance without mail, a link to the chat opens the mail where Timu is not.
 */
export function useOfferedOnly(offered: readonly AppId[]) {
  const path = usePathname();
  // The administration opens over whichever app is there.
  const app = path === '/admin' || path.startsWith('/admin/') ? null : appOf(path);
  useEffect(() => {
    const first = APPS.find(({ id }) => offered.includes(id));
    if (app && app !== 'devices' && !offered.includes(app) && first) {
      navigate(first.path, { replace: true });
    }
  }, [app, offered]);
}
