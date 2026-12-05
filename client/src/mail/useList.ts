import { useCallback, useEffect, useRef, useState } from 'react';
import type { Email } from '../types';
import type { ListQuery, MailSource, PageStart } from './source';

/** Rows per page (conversations, or messages): a screen and a half on a large display. */
export const PAGE_SIZE = 50;

/** What is loaded of one list (a folder, tab, label or search). */
export interface ListWindow {
  /** Messages the source matched: a search shows their conversations even when the app can't tell why. */
  hits: Set<string>;
  /** Conversations its pages brought: what can be forgotten once the list is no longer kept. */
  threads: Set<string>;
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
 * Lists kept while others are shown: past that, the one shown longest ago is dropped (it loads
 * again when shown), and the messages only it needed are forgotten. Each search is a list.
 */
const KEPT_LISTS = 8;

/** A list no longer kept: what its pages brought, and the lists still kept, which may need some. */
export type ForgetLists = (threads: Set<string>, kept: { query: ListQuery; window: ListWindow }[]) => void;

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
    forget,
    generation,
    version,
    delay = 0,
  }: {
    merge: (emails: Email[]) => void;
    forget: ForgetLists;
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
    for (const timer of retries.current.values()) {
      clearTimeout(timer);
    }
    retries.current.clear();
    setWindows(new Map());
  }, [generation]);

  useEffect(
    () => () => {
      for (const timer of retries.current.values()) {
        clearTimeout(timer);
      }
    },
    [],
  );

  const load = useCallback(
    async (key: string, query: ListQuery, start: PageStart | null, tries = 1) => {
      if (running.current.has(key)) {
        return;
      }
      const token = Symbol(key);
      running.current.set(key, token);
      const ours = () => running.current.get(key) === token;
      const update = (patch: Partial<ListWindow>) =>
        setWindows((map) => {
          const current = map.get(key) ?? {
            hits: new Set(),
            threads: new Set(),
            horizon: null,
            next: null,
            loading: false,
            failed: false,
          };
          return new Map(map).set(key, { ...current, ...patch });
        });
      update({ loading: true, failed: false });
      try {
        const page = await source.page(query, start, PAGE_SIZE);
        if (!ours()) {
          return; // Started over meanwhile.
        }
        merge(page.emails);
        const last = page.hits[page.hits.length - 1];
        setWindows((map) => {
          const current = map.get(key);
          const hits = new Set(start ? current?.hits : []);
          for (const hit of page.hits) {
            hits.add(hit.id);
          }
          const threads = new Set(start ? current?.threads : []);
          for (const email of page.emails) {
            threads.add(email.threadId ?? email.id);
          }
          const position = (start?.position ?? 0) + page.hits.length;
          return new Map(map).set(key, {
            hits,
            threads,
            horizon: page.more && last ? last.date : null,
            next: page.more && last ? { after: last.id, position } : null,
            loading: false,
            failed: false,
          });
        });
      } catch (error) {
        console.warn('List page unavailable', error);
        if (!ours()) {
          return;
        }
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
        if (ours()) {
          running.current.delete(key);
        }
      }
    },
    [source, merge],
  );

  const window_ = windows.get(key);

  /** Lists by when they were last shown, the latest last. */
  const shown = useRef<string[]>([]);
  // The list shown moves to the end; past KEPT_LISTS, the first ones are dropped.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the list shown changes, on purpose.
  useEffect(() => {
    shown.current = [...shown.current.filter((k) => k !== key), key];
    if (shown.current.length <= KEPT_LISTS) {
      return;
    }
    const dropped = shown.current.slice(0, shown.current.length - KEPT_LISTS);
    shown.current = shown.current.slice(-KEPT_LISTS);
    const threads = new Set<string>();
    for (const k of dropped) {
      for (const thread of windows.get(k)?.threads ?? []) {
        threads.add(thread);
      }
      // A page on its way for it is dropped too.
      running.current.delete(k);
      clearTimeout(retries.current.get(k));
      retries.current.delete(k);
    }
    const kept = shown.current.flatMap((k) => {
      const window = windows.get(k);
      return window ? [{ query: JSON.parse(k) as ListQuery, window }] : [];
    });
    setWindows((map) => {
      const next = new Map(map);
      for (const k of dropped) {
        next.delete(k);
      }
      return next;
    });
    if (threads.size > 0) {
      forget(threads, kept);
    }
  }, [key]);

  // A list shown for the first time loads its first page.
  useEffect(() => {
    if (window_) {
      return;
    }
    const timer = globalThis.setTimeout(() => load(key, latest.current.query, null), delay);
    return () => globalThis.clearTimeout(timer);
  }, [key, window_, load, delay]);

  /** Next page of the list shown, if there is one (the reader reached the end). */
  const loadMore = useCallback(() => {
    const { query, key } = latest.current;
    const current = windows.get(key);
    if (current && !current.loading && !current.failed && current.next) {
      load(key, query, current.next);
    }
  }, [windows, load]);

  /** The page of the list shown that failed, asked again. */
  const retry = useCallback(() => {
    const { query, key } = latest.current;
    const current = windows.get(key);
    if (current?.failed && !current.loading) {
      load(key, query, current.next);
    }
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
