import type { Category } from '../categories';
import { FOLDERS } from '../folders';
import { type Expression, expression, normalize, searchCategory, searchDate, sizeLimit, type Term } from '../search';
import type { Label, StorageFolder } from '../types';

type Args = Record<string, unknown>;

/** RFC 8621 filter for the shared search expression. An empty object matches everything, null nothing. */
export function searchFilter(
  query: string,
  context: {
    labels: Pick<Label, 'id' | 'name'>[];
    folder: (id: StorageFolder) => string | undefined;
    category: (id: Category) => Args;
  },
  now = Date.now(),
): Args | null {
  /** A search term as a JMAP filter condition (RFC 8621 §4.4.1); null when nothing can match. */
  function condition(term: Term): Args | null {
    const { op, raw, value } = term;
    const asText = { text: op ? `${op}:${raw}` : raw };
    const date = searchDate(term, now);
    if (date) {
      return { [date.key]: date.iso };
    }
    const size = sizeLimit(term);
    if (size) {
      return { [size.key]: size.bytes };
    }
    switch (op) {
      case null:
        return asText;
      case 'cc':
      case 'bcc':
      case 'from':
      case 'subject':
        return { [op]: raw };
      case 'to':
        // Like the local search: copied recipients count too.
        return { operator: 'OR', conditions: [{ to: raw }, { cc: raw }] };
      case 'filename':
        return { hasAttachment: true, text: raw };
      case 'category': {
        const category = searchCategory(value);
        return category ? context.category(category) : asText;
      }
      case 'deliveredto':
        return {
          operator: 'OR',
          conditions: ['Delivered-To', 'X-Original-To'].map((name) => ({ header: [name, raw] })),
        };
      case 'list':
        return { header: ['List-Id', raw] };
      case 'has':
        if (value === 'userlabels' || value === 'nouserlabels') {
          const conditions = context.labels.map(({ id }) => ({ inMailbox: id }));
          if (!conditions.length) {
            return value === 'userlabels' ? null : {};
          }
          return { operator: value === 'userlabels' ? 'OR' : 'NOT', conditions };
        }
        return value === 'attachment' ? { hasAttachment: true } : asText;
      case 'is':
      case 'in': {
        if (op === 'in' && value === 'anywhere') {
          return {};
        }
        if (value === 'unread' && op === 'is') {
          return { notKeyword: '$seen' };
        }
        if (value === 'read' && op === 'is') {
          return { hasKeyword: '$seen' };
        }
        if (value === 'starred') {
          return { hasKeyword: '$flagged' };
        }
        const folder = op === 'in' && FOLDERS.filter((id) => id !== 'starred').find((f) => f === value);
        if (!folder) {
          return asText;
        }
        const id = context.folder(folder);
        return id ? { inMailbox: id } : null;
      }
      case 'label': {
        // By id (what the app's links use) or by name, accents and case aside.
        const label = context.labels.find((m) => m.id === raw || normalize(m.name) === value);
        return label ? { inMailbox: label.id } : null;
      }
    }
    return asText;
  }

  function compile(node: Expression): Args | null {
    if (node.kind === 'term') {
      return condition(node.term);
    }
    if (node.kind === 'not') {
      const child = compile(node.child);
      return child ? { operator: 'NOT', conditions: [child] } : {};
    }
    const parts = node.children.map(compile);
    if (node.kind === 'and' && parts.includes(null)) {
      return null;
    }
    const conditions = parts.filter((part) => part !== null);
    return conditions.length ? { operator: node.kind.toUpperCase(), conditions } : null;
  }
  const tree = expression(query);
  return tree ? compile(tree) : {};
}
