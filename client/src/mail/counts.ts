import type { SenderRules } from '../categories';
import type { Matcher } from '../search';
import { buildConversations, type Counts, countUnread, groupThreads, type RowOf, type Scope } from '../threads';
import type { Email } from '../types';

/** What the list shown is: its counts follow the local edits too. */
export interface ListShape {
  scope: Scope;
  match: Matcher | null;
  category: Parameters<typeof buildConversations>[2]['category'];
}

/**
 * The server's counts, moved by the local edits made since they were asked (`baseline`: the
 * messages as they were then): a conversation read, moved or labelled changes its badges at once,
 * not after the change went to the server and came back. Only the rows (conversations, or
 * messages alone: `row`) whose messages changed are counted again, before and after, and the
 * difference applied.
 */
export function adjustCounts(
  counts: Counts,
  baseline: Map<string, Email>,
  current: Email[],
  { rules, tabs, list, row }: { rules: SenderRules; tabs: boolean; list: ListShape; row: RowOf },
): Counts {
  const changed = new Set<string>();
  const present = new Set<string>();
  for (const email of current) {
    present.add(email.id);
    if (baseline.get(email.id) !== email) {
      changed.add(row(email));
    }
  }
  for (const [id, email] of baseline) {
    if (!present.has(id)) {
      changed.add(row(email));
    }
  }
  if (changed.size === 0) {
    return counts;
  }

  const before = groupThreads(
    [...baseline.values()].filter((e) => changed.has(row(e))),
    row,
  );
  const after = groupThreads(
    current.filter((e) => changed.has(row(e))),
    row,
  );
  const was = countUnread(before, rules, tabs);
  const is = countUnread(after, rules, tabs);
  const moved = (server: number | undefined, key: keyof typeof was.views) =>
    Math.max(0, (server ?? 0) + (is.views[key] ?? 0) - (was.views[key] ?? 0));

  const views: Counts['views'] = { ...counts.views };
  for (const key of new Set([...Object.keys(was.views), ...Object.keys(is.views)]) as Set<keyof Counts['views']>) {
    views[key] = moved(counts.views[key], key);
  }
  const categories = { ...counts.categories };
  for (const key of Object.keys(categories) as (keyof typeof categories)[]) {
    categories[key] = Math.max(0, categories[key] + is.categories[key] - was.categories[key]);
  }
  const shown = (threads: Map<string, Email[]>) => {
    const conversations = buildConversations(threads, list.scope, {
      match: list.match,
      category: list.category,
      rules,
    });
    return { total: conversations.length, unread: conversations.filter((c) => c.unread).length };
  };
  const listBefore = shown(before);
  const listAfter = shown(after);
  return {
    views,
    categories,
    list: counts.list && {
      total: Math.max(0, counts.list.total + listAfter.total - listBefore.total),
      unread: Math.max(0, counts.list.unread + listAfter.unread - listBefore.unread),
    },
  };
}
