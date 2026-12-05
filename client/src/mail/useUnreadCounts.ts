import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SenderRules } from '../categories';
import type { Counts } from '../threads';
import type { Email } from '../types';
import { adjustCounts, type ListShape } from './counts';
import type { ListQuery, MailSource } from './source';

/**
 * The messages as they were when the unread counts were asked, of the answers awaited and the one
 * kept (adjustCounts). What a list page brings, or a list let go takes away, is as the server
 * counts it, not a local edit: they follow it, so that the counts do not.
 */
export interface CountBaselines {
  /** A page of the list arrived: its messages are as the server counts them. */
  notePage(page: Email[]): void;
  /** Messages let go with their list. */
  noteGone(ids: Iterable<string>): void;
}

interface Tracking extends CountBaselines {
  baselines: Set<Map<string, Email>>;
  /** Messages pages brought that the mailbox shown may not hold yet (merged, not rendered). */
  paged: { current: Email[] };
}

/** Where the counts' baselines are kept: called before the list loads, which feeds them. */
export function useCountBaselines(): Tracking {
  const baselines = useRef(new Set<Map<string, Email>>());
  const paged = useRef<Email[]>([]);
  paged.current = [];
  const notePage = useCallback((page: Email[]) => {
    paged.current.push(...page);
    for (const baseline of baselines.current) {
      for (const email of page) {
        if (!baseline.has(email.id)) {
          baseline.set(email.id, email);
        }
      }
    }
  }, []);
  const noteGone = useCallback((ids: Iterable<string>) => {
    for (const baseline of baselines.current) {
      for (const id of ids) {
        baseline.delete(id);
      }
    }
  }, []);
  return { baselines: baselines.current, paged, notePage, noteGone };
}

interface Options {
  emails: Email[];
  /** Bumped with each new server state: the counts are asked again. */
  version: number;
  /** Whether changes are on their way to the server. */
  sending: () => boolean;
  rules: SenderRules;
  tabs: boolean;
  listQuery: ListQuery;
  /** The list shown, for its own counts. */
  list: ListShape;
  row: (email: Email) => string;
  /** Pause before asking, in ms (a search being typed). */
  delay: number;
}

/**
 * Unread badges, counted by the server: again whenever its state is read again. Kept with the
 * messages as they were when asked, so that local edits move them at once (adjustCounts).
 */
export function useUnreadCounts(source: MailSource, { baselines, paged }: Tracking, options: Options) {
  const { emails, version, sending, rules, tabs, listQuery, list, row, delay } = options;
  const [counted, setCounted] = useState<{ query: ListQuery; counts: Counts; baseline: Map<string, Email> } | null>(
    null,
  );
  const emailsNow = useRef(emails);
  emailsNow.current = emails;
  useEffect(() => {
    let current = true;
    void version; // The trigger: a new server state.
    // Like the search itself, after a pause in typing.
    const timer = window.setTimeout(() => {
      const baseline = new Map(emailsNow.current.map((e) => [e.id, e]));
      for (const email of paged.current) {
        if (!baseline.has(email.id)) {
          baseline.set(email.id, email);
        }
      }
      baselines.add(baseline);
      // Edits on their way may or may not be counted: the answer is kept only when there were none.
      // Their acknowledgement brings a new server state, counted again.
      const unsettled = sending();
      source
        .counts(rules, tabs, listQuery)
        .then((loaded) => {
          if (!current) {
            baselines.delete(baseline);
            return;
          }
          setCounted((previous) => {
            const kept =
              unsettled && previous?.query === listQuery ? previous : { query: listQuery, counts: loaded, baseline };
            if (kept !== previous && previous) {
              baselines.delete(previous.baseline);
            }
            if (kept.baseline !== baseline) {
              baselines.delete(baseline);
            }
            return kept;
          });
        })
        .catch((error) => {
          baselines.delete(baseline);
          console.warn('Unread counts unavailable', error);
        });
    }, delay);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [source, version, rules, tabs, listQuery, sending, baselines, paged, delay]);
  const { scope, match, category } = list;
  const unread = useMemo(
    () =>
      counted &&
      adjustCounts(counted.counts, counted.baseline, emails, { rules, tabs, list: { scope, match, category }, row }),
    [counted, emails, rules, tabs, scope, match, category, row],
  );
  /** The list's own counts, once they are of the list shown. */
  const listCounts = counted?.query === listQuery ? unread?.list : null;
  return { unread, listCounts };
}
