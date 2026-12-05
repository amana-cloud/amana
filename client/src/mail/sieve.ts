import type { FilterRule, Vacation } from '../types';

/**
 * The person's Sieve script (RFC 5228), as Amana writes it: their automatic reply, then their
 * filters. The mail server runs one script per account, and turns its own automatic reply's off
 * when another is active: Amana keeps both in its own.
 *
 * What the form holds is kept in the script's first line, as JSON in a comment: the script is
 * read back from it, never parsed.
 */

/** The script's name on the mail server. */
export const SCRIPT_NAME = 'amana';

const HEADER = '# amana: ';

export interface SieveState {
  rules: FilterRule[];
  vacation: Vacation;
}

export const NO_VACATION: Vacation = { enabled: false, from: null, until: null, subject: '', text: '' };

/** A folder a rule files into, as the mail server names it. */
export interface Target {
  id: string;
  name: string;
}

interface Build {
  /** The mailbox a rule's folder or label is, by the app's id for it ('archive', a label id); null when gone. */
  target: (id: string) => Target | null;
  /** The person's offset from UTC when they set the days of their automatic reply ("+0100"). */
  zone: string;
}

/** The text of a string in a script: quoted, with its quotes and backslashes escaped. */
export function quote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const HEADERS: Record<FilterRule['conditions'][number]['field'], string> = {
  from: '"from"',
  to: '["to", "cc"]',
  subject: '"subject"',
};

function test(condition: FilterRule['conditions'][number]): string {
  return `header :contains ${HEADERS[condition.field]} ${quote(condition.value.trim())}`;
}

function rule(r: FilterRule, build: Build): string | null {
  const conditions = r.conditions.filter((c) => c.value.trim());
  if (conditions.length === 0) {
    return null;
  }
  const tests = conditions.map(test);
  const when = tests.length === 1 ? tests[0] : `${r.match === 'all' ? 'allof' : 'anyof'}(${tests.join(', ')})`;
  const actions: string[] = [];
  if (r.markRead) {
    actions.push('addflag "\\\\Seen";');
  }
  if (r.star) {
    actions.push('addflag "\\\\Flagged";');
  }
  const label = r.label ? build.target(r.label) : null;
  // A copy: the message stays where it goes, with the label too.
  if (label) {
    actions.push(`fileinto :copy :mailboxid ${quote(label.id)} ${quote(label.name)};`);
  }
  const folder = r.moveTo ? build.target(r.moveTo) : null;
  if (folder) {
    actions.push(`fileinto :mailboxid ${quote(folder.id)} ${quote(folder.name)};`);
  }
  if (actions.length === 0) {
    return null;
  }
  // Flags stay for what follows: the inbox keeps the message read, or starred, as the label does.
  if (r.stop) {
    actions.push('stop;');
  }
  return `if ${when} {\n${actions.map((a) => `  ${a}`).join('\n')}\n}`;
}

function vacation(v: Vacation, zone: string): string | null {
  if (!v.enabled || !v.text.trim()) {
    return null;
  }
  const subject = v.subject.trim() ? `:subject ${quote(v.subject.trim())} ` : '';
  const reply = `vacation :days 1 ${subject}${quote(v.text)};`;
  const days = [
    ...(v.from ? [`currentdate :zone ${quote(zone)} :value "ge" "date" ${quote(v.from)}`] : []),
    ...(v.until ? [`currentdate :zone ${quote(zone)} :value "le" "date" ${quote(v.until)}`] : []),
  ];
  if (days.length === 0) {
    return reply;
  }
  return `if ${days.length === 1 ? days[0] : `allof(${days.join(', ')})`} {\n  ${reply}\n}`;
}

/** The script for these filters and this automatic reply; null when neither does anything. */
export function buildScript(state: SieveState, build: Build): string | null {
  const parts = [vacation(state.vacation, build.zone), ...state.rules.map((r) => rule(r, build))].filter(
    (part): part is string => part !== null,
  );
  if (parts.length === 0) {
    return null;
  }
  const require = ['fileinto', 'mailboxid', 'copy', 'imap4flags', 'vacation', 'date', 'relational'];
  return [
    `${HEADER}${JSON.stringify(state)}`,
    '# Written by Amana from its settings: changes made here are lost when they are saved again.',
    `require [${require.map(quote).join(', ')}];`,
    '',
    ...parts,
    '',
  ].join('\n');
}

/** What a script Amana wrote holds; null for another's. */
export function readScript(text: string): SieveState | null {
  const first = text.split('\n', 1)[0];
  if (!first.startsWith(HEADER)) {
    return null;
  }
  try {
    const state = JSON.parse(first.slice(HEADER.length)) as Partial<SieveState>;
    return {
      rules: Array.isArray(state.rules) ? state.rules : [],
      vacation: { ...NO_VACATION, ...state.vacation },
    };
  } catch {
    return null;
  }
}

/** "+0100" for a browser one hour ahead of UTC, on that day. */
export function zoneOffset(day: Date = new Date()): string {
  const minutes = -day.getTimezoneOffset();
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}${String(abs % 60).padStart(2, '0')}`;
}
