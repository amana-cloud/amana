import { BookUser, CalendarDays, type LucideIcon, Mail, MessagesSquare } from 'lucide-react';
import { useCallback } from 'react';
import { DEVICES_PATH } from './account/DevicesLink';
import { navigate, usePathname } from './location';

/**
 * Amana's apps, one address each: a reload or a shared link opens the same one.
 *
 *   /            the mail (the administration, /admin, opens over it)
 *   /calendar    the calendar
 *   /contacts    the address book, and the organization's directory
 *   /chat        Timu, when deployed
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
