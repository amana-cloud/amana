import { CalendarDays, type LucideIcon, Mail } from 'lucide-react';
import { useCallback } from 'react';
import { navigate, usePathname } from './location';

/**
 * Amana's apps, one address each: a reload or a shared link opens the same one.
 *
 *   /            the mail (the administration, /admin, opens over it)
 *   /calendar    the calendar
 */
export type AppId = 'mail' | 'calendar';

export const APPS: { id: AppId; icon: LucideIcon; path: string }[] = [
  { id: 'mail', icon: Mail, path: '/' },
  { id: 'calendar', icon: CalendarDays, path: '/calendar' },
];

export function appOf(path: string): AppId {
  return path === '/calendar' || path.startsWith('/calendar/') ? 'calendar' : 'mail';
}

/** The app the address bar shows, and a move to another (a new history entry). */
export function useApp(): [AppId, (app: AppId) => void] {
  const app = appOf(usePathname());
  const go = useCallback((next: AppId) => {
    const target = APPS.find((a) => a.id === next);
    if (target && appOf(location.pathname) !== next) navigate(target.path);
  }, []);
  return [app, go];
}
