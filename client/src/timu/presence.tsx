import { useQuery } from '@tanstack/react-query';
import { createContext, type ReactNode, useContext, useEffect } from 'react';
import type { Presence, TimuApi } from './api';

/** How often the app says the person is using it, and reads who else is around. */
const EVERY = 60_000;
/** Without a key, a click or a scroll for this long, the person is no longer said to be around. */
const IDLE = 5 * 60_000;

export const PresenceContext = createContext<Map<string, Presence>>(new Map());

/** Someone's presence and status, as last read. */
export function usePresence(subject: string | undefined) {
  return useContext(PresenceContext).get(subject ?? '');
}

/**
 * Who is around, read every minute; and, while the person uses this tab (shown, and touched in the
 * last five minutes), saying so every minute, as Slack's presence works.
 */
export function usePresenceFeed(api: TimuApi) {
  const read = useQuery({ queryKey: ['presence'], queryFn: () => api.presence(), refetchInterval: EVERY });
  useEffect(() => {
    let last = Date.now();
    const touched = () => {
      last = Date.now();
    };
    const say = () => {
      if (document.visibilityState === 'visible' && Date.now() - last < IDLE) {
        api.seen().catch(() => {});
      }
    };
    const events = ['pointerdown', 'keydown', 'scroll', 'focus'] as const;
    for (const name of events) {
      window.addEventListener(name, touched, { passive: true, capture: true });
    }
    say();
    const timer = window.setInterval(say, EVERY);
    return () => {
      window.clearInterval(timer);
      for (const name of events) {
        window.removeEventListener(name, touched, { capture: true });
      }
    };
  }, [api]);
  return new Map((read.data ?? []).map((p) => [p.subject, p]));
}

/** Reads who is around for the Timu below it, and says the person is while they use it. */
export function PresenceFeed({ api, children }: { api: TimuApi; children: ReactNode }) {
  const presence = usePresenceFeed(api);
  return <PresenceContext.Provider value={presence}>{children}</PresenceContext.Provider>;
}
