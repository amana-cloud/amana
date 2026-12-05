// The search syntax the web app shares: no React Native here, so `bun test` can load this file.

/** Words of a query: "from:léa", "réunion", "\"exact phrase\"". */
export type Term = { op: string | null; raw: string; value: string };
export type Expression =
  | { kind: 'term'; term: Term }
  | { kind: 'not'; child: Expression }
  | { kind: 'and' | 'or'; children: Expression[] };

const OPERATORS = [
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'has',
  'is',
  'in',
  'before',
  'after',
  'newer',
  'older',
  'newer_than',
  'older_than',
  'larger',
  'smaller',
  'size',
  'filename',
  'list',
];

/** A text as search compares it: accents and case aside. */
export const normalize = (value: string) =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

function group(kind: 'and' | 'or', children: Expression[]): Expression | null {
  if (!children.length) {
    return null;
  }
  return children.length === 1 ? children[0] : { kind, children };
}

/** Quotes keep punctuation literal; juxtaposition binds more tightly than OR; "-" negates. */
export function parseQuery(query: string): Expression | null {
  const tokens = [...query.matchAll(/-|[()]|(?:[^\s"()]+|"(?:\\.|[^"\\])*"?)+/g)];
  let pos = 0;
  function sequence(close = '', depth = 0): Expression | null {
    const alternatives: Expression[] = [];
    let terms: Expression[] = [];
    const endClause = () => {
      const clause = group('and', terms);
      if (clause) {
        alternatives.push(clause);
      }
      terms = [];
    };
    while (pos < tokens.length) {
      const token = tokens[pos++];
      const word = token[0];
      if (word === close) {
        break;
      }
      if (word === ')') {
        continue;
      }
      if (word === 'OR') {
        endClause();
        continue;
      }
      let atom = word;
      let negate = false;
      while (atom === '-' && pos < tokens.length && tokens[pos].index === (tokens[pos - 1].index ?? 0) + 1) {
        negate = !negate;
        atom = tokens[pos++][0];
      }
      let node: Expression | null;
      if (atom === '(' && depth < 32) {
        node = sequence(')', depth + 1);
        if (!node) {
          continue;
        }
      } else {
        const parts = /^([a-z_]+):(.+)$/is.exec(atom);
        const op = parts && OPERATORS.includes(parts[1].toLowerCase()) ? parts[1].toLowerCase() : null;
        const raw = (op && parts ? parts[2] : atom).replace(/"((?:\\.|[^"\\])*)"?/g, (_, inner: string) =>
          inner.replace(/\\(["\\])/g, '$1'),
        );
        if (!raw || raw === '-') {
          continue;
        }
        node = { kind: 'term', term: { op, raw, value: normalize(raw) } };
      }
      terms.push(negate ? { kind: 'not', child: node } : node);
    }
    endClause();
    return group('or', alternatives);
  }
  return sequence();
}

const DAY = 86_400_000;

/** before:2026/12/01, after:2026-12-01, older_than:7d, newer_than:1m, as a JMAP date condition. */
function dateCondition({ op, raw }: Term, now: number) {
  const relative = op === 'older_than' || op === 'newer_than';
  if (!relative && !['after', 'newer', 'before', 'older'].includes(op ?? '')) {
    return null;
  }
  const key = op === 'before' || op === 'older' || op === 'older_than' ? 'before' : 'after';
  let time: number;
  if (relative) {
    const match = /^(\d+)([dmy])$/i.exec(raw);
    if (!match) {
      return null;
    }
    time = now - Number(match[1]) * { d: 1, m: 30, y: 365 }[match[2].toLowerCase() as 'd'] * DAY;
  } else {
    time = Date.parse(
      raw.replace(
        /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/,
        (_, y, m, d) => `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`,
      ),
    );
  }
  return Number.isFinite(time) ? { [key]: new Date(time).toISOString() } : null;
}

/** larger:2M, smaller:500k, as a JMAP size condition. */
function sizeCondition({ op, raw }: Term) {
  if (!['larger', 'smaller', 'size'].includes(op ?? '')) {
    return null;
  }
  const match = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec(raw);
  if (!match) {
    return null;
  }
  const bytes = Math.round(Number(match[1]) * 1024 ** (match[2] ? 'kmg'.indexOf(match[2].toLowerCase()) + 1 : 0));
  return op === 'smaller' ? { maxSize: bytes } : { minSize: bytes + 1 };
}

type Filter = Record<string, unknown>;

/**
 * A query as a JMAP filter (RFC 8621 §4.4.1). `folder` finds a folder by role for in:…. An empty
 * object matches everything, null nothing.
 */
export function searchFilter(
  query: string,
  folder: (role: string) => string | undefined,
  now = Date.now(),
): Filter | null {
  function condition(term: Term): Filter | null {
    const { op, raw, value } = term;
    const text = { text: op ? `${op}:${raw}` : raw };
    const date = dateCondition(term, now);
    if (date) {
      return date;
    }
    const size = sizeCondition(term);
    if (size) {
      return size;
    }
    switch (op) {
      case null:
        return text;
      case 'from':
      case 'cc':
      case 'bcc':
      case 'subject':
        return { [op]: raw };
      case 'to':
        return { operator: 'OR', conditions: [{ to: raw }, { cc: raw }] };
      case 'filename':
        return { hasAttachment: true, text: raw };
      case 'list':
        return { header: ['List-Id', raw] };
      case 'has':
        return value === 'attachment' ? { hasAttachment: true } : text;
      case 'is':
        if (value === 'unread') {
          return { notKeyword: '$seen' };
        }
        if (value === 'read') {
          return { hasKeyword: '$seen' };
        }
        if (value === 'starred') {
          return { hasKeyword: '$flagged' };
        }
        return text;
      case 'in': {
        if (value === 'anywhere') {
          return {};
        }
        const role = { spam: 'junk', archives: 'archive' }[value] ?? value;
        const id = folder(role);
        return id ? { inMailbox: id } : text;
      }
    }
    return text;
  }
  function compile(node: Expression): Filter | null {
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
    const conditions = parts.filter((p): p is Filter => p !== null);
    return conditions.length ? { operator: node.kind.toUpperCase(), conditions } : null;
  }
  const tree = parseQuery(query);
  return tree ? compile(tree) : {};
}

/**
 * The free words of a query, when it is only free words: what the app also looks for in loaded
 * messages, accents and case aside (the mail server matches accents as typed). Null otherwise.
 */
export function plainWords(query: string): string[] | null {
  const tree = parseQuery(query);
  if (!tree) {
    return null;
  }
  const terms = tree.kind === 'term' ? [tree] : tree.kind === 'and' ? tree.children : null;
  if (!terms?.every((t) => t.kind === 'term' && t.term.op === null)) {
    return null;
  }
  return terms.map((t) => (t as { term: Term }).term.value);
}

/** Whether a message's visible text holds every word, accents and case aside. */
export function matchesWords(
  m: {
    subject: string;
    preview: string;
    from: { name?: string | null; email: string }[] | null;
    to: { name?: string | null; email: string }[] | null;
  },
  words: string[],
) {
  const people = [...(m.from ?? []), ...(m.to ?? [])].map((a) => `${a.name ?? ''} ${a.email}`).join(' ');
  const text = normalize(`${m.subject}\n${m.preview}\n${people}`);
  return words.every((w) => text.includes(w));
}
