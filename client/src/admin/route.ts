import { useCallback, useMemo } from 'react';
import { back, navigate, usePathname } from '../location';

/**
 * Where the administration is, in the address bar: a reload or a shared link opens the same
 * place, and the browser's back button steps out of a dialog, then out of the administration.
 *
 *   /admin/users              /admin/groups
 *   /admin/users/new          /admin/groups/new
 *   /admin/users/{id}         /admin/groups/{id}        /admin/domains/{id}
 *   /admin/domains            /admin/domains/new
 *   /admin/settings
 */
export type AdminSection = 'users' | 'groups' | 'domains' | 'settings';

export type AdminDialog =
  | { kind: 'user'; id: string }
  | { kind: 'group'; id: string }
  | { kind: 'domain'; id: string }
  | { kind: 'create-user' }
  | { kind: 'create-group' }
  | { kind: 'create-domain' }
  | null;

export interface AdminRoute {
  section: AdminSection;
  dialog: AdminDialog;
}

const BASE = '/admin';
/** History state key: the entry was pushed by the app. */
const PUSHED = 'amanaPushed';

function parseAdminPath(path: string): AdminRoute | null {
  const parts = path.replace(/\/+$/, '').split('/').slice(1);
  if (parts[0] !== 'admin') {
    return null;
  }
  const named = ['groups', 'domains', 'settings'] as const;
  const section: AdminSection = named.find((it) => it === parts[1]) ?? 'users';
  const target = parts[2] ? decodeURIComponent(parts[2]) : null;
  if (!target || section === 'settings') {
    return { section, dialog: null };
  }
  const kind = ({ users: 'user', groups: 'group', domains: 'domain' } as const)[section as 'users'];
  if (target === 'new') {
    return { section, dialog: { kind: `create-${kind}` } };
  }
  return { section, dialog: { kind, id: target } };
}

function adminPath({ section, dialog }: AdminRoute): string {
  const base = `${BASE}/${section}`;
  if (!dialog) {
    return base;
  }
  if ('id' in dialog) {
    return `${base}/${encodeURIComponent(dialog.id)}`;
  }
  return `${base}/new`;
}

/**
 * The administration's place from the address bar, null outside it. `go` moves there, as a new
 * history entry or, with `replace`, in place of the current one; null leaves for the mail.
 */
export function useAdminRoute(): [AdminRoute | null, (route: AdminRoute | null, replace?: boolean) => void] {
  const pathname = usePathname();
  const route = useMemo(() => parseAdminPath(pathname), [pathname]);

  const go = useCallback((next: AdminRoute | null, replace = false) => {
    const current = parseAdminPath(location.pathname);
    // A dialog this app opened closes by stepping back, so back never lands on it twice. The mark
    // survives a reload; a link opened as it is has none, and is replaced instead.
    if (replace && current?.dialog && next && !next.dialog && history.state?.[PUSHED]) {
      back();
      return;
    }
    navigate(next ? adminPath(next) : '/', replace ? { replace } : { state: { [PUSHED]: true } });
  }, []);

  return [route, go];
}
