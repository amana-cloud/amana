import { CATEGORY_KEYWORDS, type Category, type SenderRules } from '../categories';
import { labelOf, type Scope } from '../threads';
import type { StorageFolder } from '../types';
import type { Args } from './jmapClient';
import type { JmapMailbox } from './jmapMail';
import { searchFilter } from './searchFilter';
import type { ListQuery } from './source';

/** List queries as JMAP filters, over the open mailbox's folders and labels as they are now. */
export function listFilters(roleMailbox: (folder: StorageFolder) => string | undefined, labels: () => JmapMailbox[]) {
  /** Spam and trash: left out of every list but their own. */
  function excludeFolders(folders: StorageFolder[]): Args {
    const conditions = folders.flatMap((f) => {
      const id = roleMailbox(f);
      return id ? [{ inMailbox: id }] : [];
    });
    return conditions.length ? { operator: 'NOT', conditions } : {};
  }

  /** The messages of a folder, label or "all mail"; null when it doesn't exist. */
  function scopeFilter(scope: Scope): Args | null {
    if (scope === 'anywhere') {
      return {};
    }
    if (scope === 'allExceptSpam') {
      return excludeFolders(['spam']);
    }
    if (scope === 'allExceptTrash') {
      return excludeFolders(['trash']);
    }
    if (scope === 'all') {
      return excludeFolders(['spam', 'trash']);
    }
    if (scope === 'starred') {
      return { operator: 'AND', conditions: [{ hasKeyword: '$flagged' }, excludeFolders(['spam', 'trash'])] };
    }
    const label = labelOf(scope);
    if (label) {
      return { operator: 'AND', conditions: [{ inMailbox: label }, excludeFolders(['spam', 'trash'])] };
    }
    const id = roleMailbox(scope as StorageFolder);
    return id ? { inMailbox: id } : null;
  }

  /**
   * An inbox tab: its sort (keywords), the user's sender rules over it. Mail
   * not sorted yet has no keyword: it counts as Primary, as the app shows it
   * until sorted.
   */
  function categoryFilter(category: Category, rules: SenderRules): Args {
    const senders = (keep: (c: Category) => boolean) =>
      Object.entries(rules)
        .filter(([, c]) => keep(c))
        .map(([address]) => ({ from: address }));
    const keywords = Object.values(CATEGORY_KEYWORDS).map((keyword) => ({ hasKeyword: keyword }));
    const sorted =
      category === 'primary' ? { operator: 'NOT', conditions: keywords } : { hasKeyword: CATEGORY_KEYWORDS[category] };
    const elsewhere = senders((c) => c !== category);
    const unruled =
      elsewhere.length > 0
        ? { operator: 'AND', conditions: [sorted, { operator: 'NOT', conditions: elsewhere }] }
        : sorted;
    const ruled = senders((c) => c === category);
    return ruled.length > 0 ? { operator: 'OR', conditions: [...ruled, unruled] } : unruled;
  }

  /**
   * A list query as a JMAP filter; null when nothing can match. Searches go
   * through the whole text on the server. Note: Stalwart matches accents as
   * typed ("equipe" doesn't find "équipe"); the app adds its own
   * accent-insensitive match on what it has loaded.
   */
  function filterOf({ scope, category, search, rules = {}, now = Date.now() }: ListQuery): Args | null {
    const conditions = [
      scopeFilter(scope),
      ...(category ? [categoryFilter(category.id, category.rules)] : []),
      ...(search
        ? [
            searchFilter(
              search,
              {
                labels: labels(),
                folder: roleMailbox,
                category: (id) => categoryFilter(id, rules),
              },
              now,
            ),
          ]
        : []),
    ];
    if (conditions.includes(null)) {
      return null;
    }
    return conditions.length === 1 ? (conditions[0] as Args) : { operator: 'AND', conditions };
  }

  return { categoryFilter, filterOf };
}
