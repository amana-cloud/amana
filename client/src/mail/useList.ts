import { useCallback, useEffect, useRef, useState } from 'react';
import type { Email } from '../types';
import type { ListQuery, MailSource, PageStart } from './source';

/** Conversations per page: a screen and a half on a large display. */
export const PAGE_SIZE = 50;

/** What is loaded of one list (a folder, tab, label or search). */
export interface ListWindow {
  /** Messages the source matched: a search shows their conversations even when the app can't tell why. */
  hits: Set<string>;
  /**
   * Date of the last conversation loaded, while there are more: the list shows
   * nothing older, the messages loaded for other lists included, so it has no
   * gap. Null once everything is loaded.
   */
  horizon: string | null;
  /** Where the next page starts; null when there is none. */
  next: PageStart | null;
  loading: boolean;
  /**
   * The last page asked could not be loaded, after its tries: it is asked again when the person
   * says so, the connection comes back or the server state changes, not on its own.
   */
  failed: boolean;
}

/** Tries of a page before the list waits to be told to try again. */
const PAGE_TRIES = 3;
/** The wait before the next try: half a second, doubling. */
const pageRetryDelay = (tries: number) => 500 * 2 ** (tries - 1);

const keyOf = (query: ListQuery) => JSON.stringify(query);

/**
 * Loads a list page by page, as the reader reaches its end; each list keeps
 * what it loaded while another one is shown. The pages' messages go to the
 * mailbox (`merge`): the list itself is computed from all loaded messages.
 *
 * `delay` waits for typing to pause before the first page (searches).
 */
export function useList(
  source: MailSource,
  query: ListQuery,
  {
    merge,
    generation,
    version,
    delay = 0,
  }: {
    merge: (emails: Email[]) => void;
    generation: number;
    /** Bumped when the server state changes (useMailbox): a list that failed tries again. */
    version: number;
    delay?: number;
  },
) {
  const [windows, setWindows] = useState(() => new Map<string, ListWindow>());
  const key = keyOf(query);
  const latest = useRef({ query, key });
  latest.current = { query, key };
  /**
   * Requests running, by list: one at a time each. Each its own token: one started before the
   * source started over is told apart from the one started after, and its page dropped.
   */
  const running = useRef(new Map<string, symbol>());
  /** Next tries waiting, by list. */
  const retries = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  // The source started over: what was loaded is gone.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the generation changes, on purpose.
  useEffect(() => {
    running.current.clear();
    for (const timer of retries.current.values()) clearTimeout(timer);
    retries.current.clear();
    setWindows(new Map());
  }, [generation]);

  useEffect(
    () => () => {
      for (const timer of retries.current.values()) clearTimeout(timer);
    },
    [],
  );

  const load = useCallback(
    async (key: string, query: ListQuery, start: PageStart | null, tries = 1) => {
      if (running.current.has(key)) return;
      const token = Symbol(key);
      running.current.set(key, token);
      const ours = () => running.current.get(key) === token;
      const update = (patch: Partial<ListWindow>) =>
        setWindows((map) => {
          const current = map.get(key) ?? { hits: new Set(), horizon: null, next: null, loading: false, failed: false };
          return new Map(map).set(key, { ...current, ...patch });
        });
      update({ loading: true, failed: false });
      try {
        const page = await source.page(query, start, PAGE_SIZE);
        if (!ours()) return; // Started over meanwhile.
        merge(page.emails);
        const last = page.hits[page.hits.length - 1];
        setWindows((map) => {
          const current = map.get(key);
          const hits = new Set(start ? current?.hits : []);
          for (const hit of page.hits) hits.add(hit.id);
          const position = (start?.position ?? 0) + page.hits.length;
          return new Map(map).set(key, {
            hits,
            horizon: page.more && last ? last.date : null,
            next: page.more && last ? { after: last.id, position } : null,
            loading: false,
            failed: false,
          });
        });
      } catch (error) {
        console.warn('List page unavailable', error);
        if (!ours()) return;
        running.current.delete(key);
        if (tries >= PAGE_TRIES) {
          update({ loading: false, failed: true });
          return;
        }
        // Still loading, a little later: not at once, which would ask the server again and again.
        const timer = setTimeout(() => {
          retries.current.delete(key);
          load(key, query, start, tries + 1);
        }, pageRetryDelay(tries));
        retries.current.set(key, timer);
      } finally {
        if (ours()) running.current.delete(key);
      }
    },
    [source, merge],
  );

  const window_ = windows.get(key);

  // A list shown for the first time loads its first page.
  useEffect(() => {
    if (window_) return;
    const timer = globalThis.setTimeout(() => load(key, latest.current.query, null), delay);
    return () => globalThis.clearTimeout(timer);
  }, [key, window_, load, delay]);

  /** Next page of the list shown, if there is one (the reader reached the end). */
  const loadMore = useCallback(() => {
    const { query, key } = latest.current;
    const current = windows.get(key);
    if (current && !current.loading && !current.failed && current.next) load(key, query, current.next);
  }, [windows, load]);

  /** The page of the list shown that failed, asked again. */
  const retry = useCallback(() => {
    const { query, key } = latest.current;
    const current = windows.get(key);
    if (current?.failed && !current.loading) load(key, query, current.next);
  }, [windows, load]);

  // A failed list is asked again when the connection comes back, or the server state changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the version is the trigger, not an input.
  useEffect(() => {
    retry();
  }, [version]);
  useEffect(() => {
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [retry]);

  return { window: window_ ?? null, loadMore, retry };
}
