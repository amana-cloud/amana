/**
 * Where the web app reaches its services. Served behind one address, it finds them under its own:
 * `/api` and `/jmap` (the sync service), `/timu`. Served at an address of its own, it is built
 * with theirs: VITE_API_URL for the sync service, VITE_TIMU_URL for Timu, which then answer it
 * from there (WEB_URL on their side).
 */

const base = (url: string | undefined) => (url ?? '').replace(/\/+$/, '');

const api = base(import.meta.env.VITE_API_URL);
const timu = base(import.meta.env.VITE_TIMU_URL) || api;

/** The address of one of the services' routes, given as its path (`/api/me`, `/timu/me`). */
export function serviceUrl(path: string): string {
  if (!path.startsWith('/')) {
    // Already an address, such as those the mail server's JMAP session gives.
    return path;
  }
  const isTimu = path === '/timu' || /^\/timu[/?]/.test(path);
  return `${isTimu ? timu : api}${path}`;
}
