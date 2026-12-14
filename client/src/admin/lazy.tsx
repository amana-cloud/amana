import { lazy } from 'react';
import { useI18n } from '../i18n';

/** Only admins download the console, when they open it, or at start on its address. */
const load = () => import('./AdminConsole');

export const AdminConsole = lazy(load);

/**
 * Starts the download at once when the page opens on the administration, beside the sign-in and
 * the mail, so the console is there, or nearly, by the time the app first renders.
 */
export function preloadOnAdminPath() {
  if (location.pathname === '/admin' || location.pathname.startsWith('/admin/')) {
    void load();
  }
}

/**
 * The console's frame while its code arrives: it covers the app beneath, as the console will, so a
 * reload on the administration never shows the mail first.
 */
export function AdminConsoleLoading() {
  const { t } = useI18n();
  return (
    <div
      role="status"
      aria-label={t.administration}
      aria-busy="true"
      className="bg-canvas fixed inset-0 z-40 grid grid-cols-[auto_minmax(0,1fr)] max-lg:grid-cols-[minmax(0,1fr)] max-lg:grid-rows-[auto_minmax(0,1fr)]"
    >
      <div className="bg-sidebar lg:border-sidebar-line h-16 lg:h-auto lg:w-(--sidebar-width) lg:border-r" />
      <div className="border-line h-[4.5rem] border-b" />
    </div>
  );
}
