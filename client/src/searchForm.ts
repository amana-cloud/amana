import { conjuncts, conjunctText, type Expression, expression } from './search';
import type { FilterCondition, FilterRule } from './types';

export const quoteValue = (value: string) =>
  /[\s"(){}\\]/.test(value) || value === 'OR' || value.startsWith('-') ? `"${value.replace(/["\\]/g, '\\$&')}"` : value;

export const periods = [1, 3, 7, 14, 30, 60, 180, 365];
export const isRelativePeriod = (value: string) => ['7d', '1m', '1y'].includes(value);
const day = 86_400_000;
const dayAt = (time: number) => new Date(time).toISOString().slice(0, 10);
const blank = {
  from: '',
  to: '',
  subject: '',
  words: '',
  without: '',
  size: '',
  comparison: 'larger',
  scope: '',
  attachment: false,
  within: '',
  date: '',
};
export type SearchForm = typeof blank;

export function readForm(query: string): SearchForm {
  const form = { ...blank };
  const words: string[] = [];
  const without: string[] = [];
  const nodes = conjuncts(query);
  const dateNode = (key: string) =>
    nodes.find((n) => n.kind === 'term' && n.term.op === key && /^\d{4}-\d{2}-\d{2}$/.test(n.term.raw));
  const after = dateNode('after');
  const before = dateNode('before');
  if (after?.kind === 'term' && before?.kind === 'term') {
    const start = Date.parse(after.term.raw);
    const radius = ((Date.parse(before.term.raw) - start) / day - 1) / 2;
    if (periods.includes(radius)) {
      form.within = String(radius);
      form.date = dayAt(start + radius * day);
    }
  }
  for (const node of nodes) {
    if (form.date && (node === after || node === before)) {
      continue;
    }
    if (node.kind === 'not' && node.child.kind === 'term' && !node.child.term.op) {
      without.push(query.slice(node.child.start, node.child.end));
      continue;
    }
    if (node.kind === 'term') {
      const { op, raw, value } = node.term;
      if (op === 'newer_than' && !form.within && isRelativePeriod(value)) {
        form.within = value;
        continue;
      }
      if ((op === 'from' || op === 'to' || op === 'subject') && !form[op]) {
        form[op] = raw;
        continue;
      }
      if ((op === 'size' || op === 'larger' || op === 'smaller') && !form.size) {
        form.comparison = op;
        form.size = raw;
        continue;
      }
      if ((op === 'in' || op === 'label') && !form.scope) {
        form.scope = `${op}:${raw}`;
        continue;
      }
      if (op === 'has' && value === 'attachment') {
        form.attachment = true;
        continue;
      }
    }
    words.push(query.slice(node.start, node.end));
  }
  form.words = words.join(' ');
  form.without = without.join(' ');
  return form;
}

export function formQuery(form: SearchForm): string {
  const parts: string[] = [];
  for (const op of ['from', 'to', 'subject'] as const) {
    if (form[op].trim()) {
      parts.push(`${op}:${quoteValue(form[op].trim())}`);
    }
  }
  const words = form.words.trim();
  if (words) {
    parts.push(conjunctText(words));
  }
  for (const n of conjuncts(form.without)) {
    const raw = form.without.slice(n.start, n.end);
    parts.push(n.kind === 'term' ? `-${raw}` : `-(${raw})`);
  }
  if (form.size.trim()) {
    parts.push(`${form.comparison}:${form.size.trim()}`);
  }
  if (isRelativePeriod(form.within)) {
    parts.push(`newer_than:${form.within}`);
  } else if (form.within && form.date) {
    const center = Date.parse(form.date);
    const radius = Number(form.within);
    parts.push(`after:${dayAt(center - radius * day)}`, `before:${dayAt(center + (radius + 1) * day)}`);
  }
  if (form.scope) {
    const i = form.scope.indexOf(':');
    parts.push(form.scope.slice(0, i + 1) + quoteValue(form.scope.slice(i + 1)));
  }
  if (form.attachment) {
    parts.push('has:attachment');
  }
  return parts.join(' ');
}

/** One Sieve rule can combine fields with all or any. Nested alternatives stay out of an AND rule. */
export function filterFromSearch(query: string): Pick<FilterRule, 'conditions' | 'match'> & { partial: boolean } {
  const tree = expression(query);
  const match = tree?.kind === 'or' ? 'any' : 'all';
  let partial = false;
  function fields(node: Expression): FilterCondition[] {
    if ((node.kind === 'or' && match === 'any') || (node.kind === 'and' && match === 'all')) {
      return node.children.flatMap(fields);
    }
    if (node.kind === 'term') {
      const { op, raw } = node.term;
      if (op === 'from' || op === 'to' || op === 'subject') {
        return [{ field: op, value: raw }];
      }
    }
    partial = true;
    return [];
  }
  const conditions = tree ? fields(tree) : [];
  return { match, conditions, partial };
}
