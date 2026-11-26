import { useCallback, useEffect, useState } from 'react';

/**
 * Where the administration is, in the address bar: a reload or a shared link opens the same
 * place, and the browser's back button steps out of a dialog, then out of the administration.
 *
 *   /admin/users              /admin/groups
 *   /admin/users/new          /admin/groups/new
 *   /admin/users/{id}         /admin/groups/{id}
 */
export type AdminSection = 'users' | 'groups';

export type AdminDialog =
  | { kind: 'user'; id: string }
  | { kind: 'group'; id: string }
  | { kind: 'create-user' }
  | { kind: 'create-group' }
  | null;

export interface AdminRoute {
  section: AdminSection;
  dialog: AdminDialog;
}

const BASE = '/admin';
/** History state key: the entry was pushed by the app. */
const PUSHED = 'amanaPushed';

export function parseAdminPath(path: string): AdminRoute | null {
  const parts = path.replace(/\/+$/, '').split('/').slice(1);
  if (parts[0] !== 'admin') return null;
  const section: AdminSection = parts[1] === 'groups' ? 'groups' : 'users';
  const target = parts[2] ? decodeURIComponent(parts[2]) : null;
  if (!target) return { section, dialog: null };
  if (target === 'new') return { section, dialog: { kind: section === 'users' ? 'create-user' : 'create-group' } };
  return { section, dialog: section === 'users' ? { kind: 'user', id: target } : { kind: 'group', id: target } };
}

export function adminPath({ section, dialog }: AdminRoute): string {
  const base = `${BASE}/${section}`;
  if (!dialog) return base;
  if (dialog.kind === 'user' || dialog.kind === 'group') return `${base}/${encodeURIComponent(dialog.id)}`;
  return `${base}/new`;
}

/**
 * The administration's place from the address bar, null outside it. `go` moves there, as a new
 * history entry or, with `replace`, in place of the current one; null leaves for the mail.
 */
export function useAdminRoute(): [AdminRoute | null, (route: AdminRoute | null, replace?: boolean) => void] {
  const [route, setRoute] = useState(() => parseAdminPath(location.pathname));

  useEffect(() => {
    const onPop = () => setRoute(parseAdminPath(location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const go = useCallback((next: AdminRoute | null, replace = false) => {
    const current = parseAdminPath(location.pathname);
    // A dialog this app opened closes by stepping back, so back never lands on it twice. The mark
    // survives a reload; a link opened as it is has none, and is replaced instead.
    if (replace && current?.dialog && next && !next.dialog && history.state?.[PUSHED]) {
      history.back();
      return;
    }
    const path = next ? adminPath(next) : '/';
    if (path === location.pathname) {
      setRoute(next);
      return;
    }
    if (replace) history.replaceState(null, '', path);
    else history.pushState({ [PUSHED]: true }, '', path);
    setRoute(next);
  }, []);

  return [route, go];
}
