import { type Category, categoryOf, type SenderRules } from './categories';
import { FOLDERS } from './folders';
import { stripAccents } from './format';
import type { SearchScope } from './threads';
import type { Contact, Email, Label } from './types';

export type Matcher = (email: Email) => boolean;
export const QUICK_FILTERS = ['is:unread', 'is:starred', 'has:attachment'] as const;
export type QuickFilter = (typeof QUICK_FILTERS)[number];
export const OPERATORS = [
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'has',
  'is',
  'in',
  'label',
  'before',
  'after',
  'newer',
  'older',
  'newer_than',
  'older_than',
  'size',
  'larger',
  'smaller',
  'filename',
  'category',
  'deliveredto',
  'list',
];
export const normalize = (value: string) => stripAccents(value).toLowerCase();
const people = (contacts: Contact[]) => normalize(contacts.map((c) => `${c.name} ${c.email}`).join('\n'));

function indexFields(email: Email) {
  const from = people([email.from]);
  const cc = people(email.cc ?? []);
  const bcc = people(email.bcc ?? []);
  const to = [people(email.to), cc].join('\n');
  const subject = normalize(email.subject);
  const filename = normalize((email.attachments ?? []).map((a) => [a.name, a.type].join('\n')).join('\n'));
  const all = [subject, normalize(email.body ?? email.preview), from, to, bcc, filename].join('\n');
  return { from, to, cc, bcc, subject, filename, all };
}
const index = new WeakMap<Email, ReturnType<typeof indexFields>>();
function indexed(email: Email) {
  const cached = index.get(email);
  if (cached) {
    return cached;
  }
  const fields = indexFields(email);
  index.set(email, fields);
  return fields;
}

export interface Term {
  op: string | null;
  raw: string;
  value: string;
}
export type Expression = { start: number; end: number } & (
  | { kind: 'term'; term: Term }
  | { kind: 'not'; child: Expression }
  | { kind: 'and' | 'or'; children: Expression[] }
);

function group(kind: 'and' | 'or', children: Expression[]): Expression | null {
  if (!children.length) {
    return null;
  }
  if (children.length === 1) {
    return children[0];
  }
  return { kind, children, start: children[0].start, end: children[children.length - 1].end };
}

/** Quotes keep punctuation literal. Juxtaposition binds more tightly than OR, braces imply OR. */
export function expression(query: string): Expression | null {
  const tokens = [...query.matchAll(/-|[(){}]|(?:[^\s"(){}]+|"(?:\\.|[^"\\])*"?)+/g)];
  let pos = 0;
  function sequence(close = '', depth = 0): Expression | null {
    const alternatives: Expression[] = [];
    let terms: Expression[] = [];
    function endClause() {
      const clause = group('and', terms);
      if (clause) {
        alternatives.push(clause);
      }
      terms = [];
    }
    while (pos < tokens.length) {
      const token = tokens[pos++];
      const word = token[0];
      if (word === close) {
        break;
      }
      if (word === ')' || word === '}') {
        continue;
      }
      if (word === 'OR') {
        endClause();
        continue;
      }
      const start = token.index;
      let atom = word;
      let negate = false;
      while (atom === '-' && pos < tokens.length && tokens[pos].index === tokens[pos - 1].index + 1) {
        negate = !negate;
        atom = tokens[pos++][0];
      }
      let node: Expression | null;
      if ((atom === '(' || atom === '{') && depth < 64) {
        node = sequence(atom === '(' ? ')' : '}', depth + 1);
        if (!node) {
          continue;
        }
        node = { ...node, start, end: tokens[pos - 1].index + tokens[pos - 1][0].length };
      } else {
        const parts = /^([a-z_]+):(.+)$/is.exec(atom);
        const op = parts && OPERATORS.includes(parts[1].toLowerCase()) ? parts[1].toLowerCase() : null;
        const raw = (op && parts ? parts[2] : atom).replace(/"((?:\\.|[^"\\])*)"?/g, (_, s: string) =>
          s.replace(/\\(["\\])/g, '$1'),
        );
        if (!raw) {
          continue;
        }
        node = {
          kind: 'term',
          start: tokens[pos - 1].index,
          end: tokens[pos - 1].index + atom.length,
          term: { op, raw, value: normalize(raw) },
        };
      }
      if (negate) {
        node = { kind: 'not', child: node, start, end: node.end };
      }
      terms.push(node);
      if (close === '}') {
        endClause();
      }
    }
    endClause();
    return group('or', alternatives);
  }
  return sequence();
}

export function searchDate({ op, raw }: Term, now: number): { key: 'before' | 'after'; iso: string } | null {
  const relative = op === 'older_than' || op === 'newer_than';
  const key = op === 'before' || op === 'older' || op === 'older_than' ? 'before' : 'after';
  if (!relative && !['after', 'newer', 'before', 'older'].includes(op ?? '')) {
    return null;
  }
  let time: number;
  if (relative) {
    const match = /^(\d+)([dmy])$/i.exec(raw);
    if (!match) {
      return null;
    }
    const days = { d: 1, m: 30, y: 365 }[match[2].toLowerCase()] ?? 0;
    time = new Date(now - Number(match[1]) * days * 86_400_000).getTime();
  } else {
    const iso = raw.replace(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/, (_, y, m, d) =>
      [y, m.padStart(2, '0'), d.padStart(2, '0')].join('-'),
    );
    time = Date.parse(iso);
  }
  return Number.isFinite(time) ? { key, iso: new Date(time).toISOString() } : null;
}
export function sizeLimit({ op, raw }: Term) {
  if (!['larger', 'smaller', 'size'].includes(op ?? '')) {
    return null;
  }
  const match = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec(raw);
  if (!match) {
    return null;
  }
  const bytes = Number(match[1]) * 1024 ** (match[2] ? 'kmg'.indexOf(match[2].toLowerCase()) + 1 : 0);
  if (!Number.isSafeInteger(bytes) || bytes >= Number.MAX_SAFE_INTEGER) {
    return null;
  }
  return { key: op === 'smaller' ? 'maxSize' : 'minSize', bytes: bytes + (op === 'smaller' ? 0 : 1) };
}
export function searchCategory(value: string): Category | null {
  if (value === 'updates' || value === 'newsletters') {
    return 'newsletters';
  }
  return value === 'primary' || value === 'social' || value === 'promotions' ? value : null;
}
export interface SearchContext {
  rules?: SenderRules;
  labels?: Label[];
  now?: number;
}

type Test = (email: Email) => boolean | undefined;
function termTest(term: Term, { rules = {}, labels = [], now = Date.now() }: SearchContext): Test {
  const { op, value, raw } = term;
  const date = searchDate(term, now);
  if (date) {
    const cutoff = Date.parse(date.iso);
    return date.key === 'before' ? (e) => Date.parse(e.date) < cutoff : (e) => Date.parse(e.date) >= cutoff;
  }
  const limit = sizeLimit(term);
  if (limit) {
    return (e) =>
      e.size === undefined ? undefined : limit.key === 'minSize' ? e.size >= limit.bytes : e.size < limit.bytes;
  }
  switch (op) {
    case 'from':
    case 'to':
    case 'cc':
    case 'bcc':
    case 'subject':
    case 'filename':
      return (e) => indexed(e)[op].includes(value);
    case 'has':
      if (value === 'attachment') {
        return (e) => Boolean(e.attachments?.length);
      }
      if (value === 'userlabels' || value === 'nouserlabels') {
        return (e) => Boolean(e.labels.length) === (value === 'userlabels');
      }
      break;
    case 'is':
      if (value === 'unread' || value === 'read') {
        return (e) => e.read === (value === 'read');
      }
      if (value === 'starred') {
        return (e) => e.starred;
      }
      break;
    case 'in':
      if (value === 'anywhere') {
        return () => true;
      }
      if (value === 'starred') {
        return (e) => e.starred;
      }
      if (FOLDERS.some((folder) => folder === value)) {
        return (e) => e.folder === value;
      }
      break;
    case 'label': {
      const id = labels.find((l) => l.id === raw || normalize(l.name) === value)?.id ?? raw;
      return (e) => e.labels.includes(id);
    }
    case 'category': {
      const category = searchCategory(value);
      if (category) {
        return (e) => categoryOf(e, rules) === category;
      }
      break;
    }
    case 'deliveredto':
      return (e) => Boolean(e.headers?.deliveredTo?.some((address) => normalize(address).includes(value)));
    case 'list':
      return (e) => normalize(e.headers?.listId ?? '').includes(value);
  }
  const text = op ? `${op}:${value}` : value;
  return (e) => indexed(e).all.includes(text) || (e.body === undefined ? undefined : false);
}

export function parseSearch(
  query: string,
  context: SearchContext = {},
): ((email: Email, serverHit?: boolean) => boolean) | null {
  const tree = expression(query);
  function compile(node: Expression): Test {
    if (node.kind === 'term') {
      return termTest(node.term, context);
    }
    if (node.kind === 'not') {
      const test = compile(node.child);
      return (email) => {
        const result = test(email);
        return result === undefined ? undefined : !result;
      };
    }
    const tests = node.children.map(compile);
    const decisive = node.kind === 'or';
    return (email) => {
      let unknown = false;
      for (const test of tests) {
        const result = test(email);
        if (result === decisive) {
          return decisive;
        }
        if (result === undefined) {
          unknown = true;
        }
      }
      return unknown ? undefined : !decisive;
    };
  }
  if (!tree) {
    return null;
  }
  const test = compile(tree);
  // The server can settle an unknown (a word beyond the preview). Known fields such as
  // a filename or read flag still apply, including after a local edit to an old server hit.
  return (email, serverHit = false) => test(email) ?? serverHit;
}

function positiveTerms(node: Expression | null, negated = false): Term[] {
  if (!node) {
    return [];
  }
  if (node.kind === 'term') {
    return negated ? [] : [node.term];
  }
  if (node.kind === 'not') {
    return positiveTerms(node.child, !negated);
  }
  return node.children.flatMap((child) => positiveTerms(child, negated));
}

export function searchScope(query: string): SearchScope {
  const tree = expression(query);
  const required = tree?.kind === 'and' ? tree.children : [tree];
  for (const n of required) {
    if (n?.kind === 'term' && n.term.op === 'in' && (n.term.value === 'spam' || n.term.value === 'trash')) {
      return n.term.value;
    }
  }
  const folders = positiveTerms(tree)
    .filter((term) => term.op === 'in')
    .map((term) => term.value);
  if (folders.includes('anywhere') || (folders.includes('spam') && folders.includes('trash'))) {
    return 'anywhere';
  }
  if (folders.includes('spam')) {
    return 'allExceptTrash';
  }
  if (folders.includes('trash')) {
    return 'allExceptSpam';
  }
  return 'all';
}

export function conjuncts(query: string) {
  const tree = expression(query);
  return tree?.kind === 'and' ? tree.children : tree ? [tree] : [];
}
/** Render a clause beside another AND term, preserving existing parentheses and braces. */
export function conjunctText(query: string, node = expression(query)): string {
  if (!node) {
    return query.trim();
  }
  const raw = query.slice(node.start, node.end);
  return node.kind === 'or' && node.start === node.children[0].start ? `(${raw})` : raw;
}

export function hasToken(query: string, token: string): boolean {
  return conjuncts(query).some((n) => n.kind === 'term' && `${n.term.op}:${n.term.value}` === token);
}
export function toggleToken(query: string, token: string): string {
  if (hasToken(query, token)) {
    return conjuncts(query)
      .filter((n) => !(n.kind === 'term' && `${n.term.op}:${n.term.value}` === token))
      .map((n) => query.slice(n.start, n.end))
      .join(' ');
  }
  return [conjunctText(query), token].filter(Boolean).join(' ');
}
export function highlightTerms(query: string): string[] {
  return positiveTerms(expression(query))
    .filter((t) => !t.op || t.op === 'subject')
    .map((t) => t.value);
}

/**
 * Where the terms occur in `text`, as [start, end) ranges of the original string,
 * sorted and merged. Accents and case are ignored, as in the search itself.
 */
export function findTerms(text: string, terms: string[]): [number, number][] {
  if (terms.length === 0) {
    return [];
  }
  // Normalized text, with the original index of each normalized character.
  let flat = '';
  const origin: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const n = normalize(text[i]);
    flat += n;
    for (let k = 0; k < n.length; k++) {
      origin.push(i);
    }
  }
  const ranges: [number, number][] = [];
  for (const term of terms) {
    if (!term) {
      continue;
    }
    for (let at = flat.indexOf(term); at !== -1; at = flat.indexOf(term, at + term.length)) {
      ranges.push([origin[at], origin[at + term.length - 1] + 1]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push(range);
    }
  }
  return merged;
}
