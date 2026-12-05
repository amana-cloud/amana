import { useSyncExternalStore } from 'react';

/**
 * The address bar's path, as one store for every part of the app that routes on it (the app
 * shown, the administration's place), so that a move made by one is seen by all.
 */

/** Fired after the app itself moves: the browser fires popstate for back and forward only. */
const NAVIGATED = 'amana:navigated';

function subscribe(onChange: () => void) {
  window.addEventListener('popstate', onChange);
  window.addEventListener(NAVIGATED, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(NAVIGATED, onChange);
  };
}

export function usePathname(): string {
  return useSyncExternalStore(subscribe, () => location.pathname);
}

/**
 * Goes to a path: a new history entry, or in place of the current one with `replace`. `state` is
 * kept with the entry (see the administration's back handling).
 */
export function navigate(path: string, { replace = false, state }: { replace?: boolean; state?: unknown } = {}) {
  if (path === location.pathname + location.search + location.hash) {
    return;
  }
  if (replace) {
    history.replaceState(state ?? history.state, '', path);
  } else {
    history.pushState(state ?? null, '', path);
  }
  window.dispatchEvent(new Event(NAVIGATED));
}

/** Mail search lives in the URL, including on the very first render after a reload. */
export function useSearchQuery(): string {
  return useSyncExternalStore(subscribe, () => new URLSearchParams(location.search).get('q') ?? '');
}
export function writeSearchQuery(query: string, replace: boolean) {
  const url = new URL(location.href);
  if (query) {
    url.searchParams.set('q', query);
  } else {
    url.searchParams.delete('q');
  }
  navigate(url.pathname + url.search + url.hash, { replace });
}

/** Steps back in history; the change arrives through popstate like the browser's own button. */
export function back() {
  history.back();
}
