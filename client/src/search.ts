import { stripAccents } from './format';
import type { Contact, Email, FolderId } from './types';

/**
 * Gmail-like search: free words plus operators.
 *   from:camille  to:hugo  subject:devis  has:attachment
 *   is:unread  is:read  is:starred  before:2026-01-01  after:2025-06
 *   in:archive  in:personal  label:travail  "exact phrase"  from:"Camille Laurent"
 * Every term must match the same message. Accents and case are ignored.
 * Like Gmail, a search covers all mail except spam and trash (see searchScope).
 */
export type Matcher = (email: Email) => boolean;

/** Tokens toggled by the quick filter chips. */
export const QUICK_FILTERS = ['is:unread', 'is:starred', 'has:attachment'] as const;
export type QuickFilter = (typeof QUICK_FILTERS)[number];

const FOLDERS = new Set<string>([
  'inbox',
  'drafts',
  'sent',
  'archive',
  'personal',
  'spam',
  'trash',
] satisfies FolderId[]);

const OPERATORS = new Set(['from', 'to', 'subject', 'has', 'is', 'in', 'label', 'before', 'after']);

const normalize = (value: string) => stripAccents(value).toLowerCase();

const people = (contacts: Contact[]) => normalize(contacts.map((c) => `${c.name} ${c.email}`).join('\n'));

interface Indexed {
  from: string;
  to: string;
  subject: string;
  all: string;
}

// Normalized fields, cached per message object (messages are immutable).
const index = new WeakMap<Email, Indexed>();

function indexed(email: Email): Indexed {
  let entry = index.get(email);
  if (!entry) {
    const from = people([email.from]);
    const to = people([...email.to, ...(email.cc ?? [])]);
    const subject = normalize(email.subject);
    const files = normalize((email.attachments ?? []).map((a) => a.name).join('\n'));
    // The whole text when known, else what the list shows: the server searches the rest (MailSource.search).
    const text = normalize(email.body ?? email.preview);
    entry = { from, to, subject, all: [subject, text, from, to, files].join('\n') };
    index.set(email, entry);
  }
  return entry;
}

/** Splits on spaces, keeping `"quoted phrases"` and `op:"quoted values"` whole. */
function tokenize(query: string): string[] {
  return query.match(/(?:[^\s"]+:)?"[^"]*"|\S+/g) ?? [];
}

function operator(op: string, value: string): Matcher | null {
  switch (op) {
    case 'from':
      return (e) => indexed(e).from.includes(value);
    case 'to':
      return (e) => indexed(e).to.includes(value);
    case 'subject':
      return (e) => indexed(e).subject.includes(value);
    case 'has':
      return value === 'attachment' ? (e) => Boolean(e.attachments?.length) : null;
    case 'is':
      if (value === 'unread') return (e) => !e.read;
      if (value === 'read') return (e) => e.read;
      if (value === 'starred') return (e) => e.starred;
      return null;
    case 'in':
      if (value === 'starred') return (e) => e.starred;
      return FOLDERS.has(value) ? (e) => e.folder === value : null;
    case 'label':
      return (e) => e.labels.includes(value);
    case 'before':
    case 'after': {
      const time = Date.parse(value);
      if (Number.isNaN(time)) return null;
      const iso = new Date(time).toISOString();
      return op === 'before' ? (e) => e.date < iso : (e) => e.date >= iso;
    }
  }
  return null;
}

/** One term of a query: an operator and its value, or a free word or phrase (`op` null). */
export interface Term {
  op: string | null;
  /** As typed, quotes removed: what a server is asked. */
  raw: string;
  /** Accents and case removed: what the local match compares. */
  value: string;
}

/** Unknown operators ("re:", "http:") are plain text, searched as typed. */
export function searchTerms(query: string): Term[] {
  const terms: Term[] = [];
  for (const token of tokenize(query)) {
    const [, op, value] = token.match(/^([a-z]+):(.+)$/i) ?? [];
    const name = op?.toLowerCase();
    const known = name && OPERATORS.has(name) ? name : null;
    const raw = (known ? value : token).replaceAll('"', '').trim();
    if (raw) terms.push({ op: known, raw, value: normalize(raw) });
  }
  return terms;
}

/** Returns null for an empty query, so callers can skip filtering entirely. */
export function parseSearch(query: string): Matcher | null {
  const tests: Matcher[] = [];
  for (const { op, value } of searchTerms(query)) {
    // An operator with a value it doesn't know ("is:later") is searched as text, whole.
    const text = op ? `${op}:${value}` : value;
    tests.push((op && operator(op, value)) || ((e) => indexed(e).all.includes(text)));
  }
  if (tests.length === 0) return null;
  return (email) => tests.every((test) => test(email));
}

/** Spam and trash are left out of searches unless asked for with `in:spam` / `in:trash`. */
export function searchScope(query: string): 'all' | 'spam' | 'trash' {
  const words = tokenize(query).map((w) => w.toLowerCase());
  if (words.includes('in:trash')) return 'trash';
  if (words.includes('in:spam')) return 'spam';
  return 'all';
}

export function hasToken(query: string, token: string): boolean {
  return query.split(/\s+/).includes(token);
}

/** Adds the token to the query, or removes it if already there. */
export function toggleToken(query: string, token: string): string {
  const words = query.split(/\s+/).filter(Boolean);
  const next = words.includes(token) ? words.filter((w) => w !== token) : [...words, token];
  return next.join(' ');
}

/** Free words and `subject:` values of a query, normalized: what the list highlights. */
export function highlightTerms(query: string): string[] {
  // Other operators filter on fields the row doesn't show as text (or not text at all).
  return searchTerms(query)
    .filter((term) => term.op === null || term.op === 'subject')
    .map((term) => term.value);
}

/**
 * Where the terms occur in `text`, as [start, end) ranges of the original string,
 * sorted and merged. Accents and case are ignored, as in the search itself.
 */
export function findTerms(text: string, terms: string[]): [number, number][] {
  if (terms.length === 0) return [];
  // Normalized text, with the original index of each normalized character.
  let flat = '';
  const origin: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const n = normalize(text[i]);
    flat += n;
    for (let k = 0; k < n.length; k++) origin.push(i);
  }
  const ranges: [number, number][] = [];
  for (const term of terms) {
    for (let at = flat.indexOf(term); at !== -1; at = flat.indexOf(term, at + term.length)) {
      ranges.push([origin[at], origin[at + term.length - 1] + 1]);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push(range);
  }
  return merged;
}
