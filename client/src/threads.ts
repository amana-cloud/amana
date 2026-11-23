import { type Category, classify, type SenderRules } from './categories';
import type { Matcher } from './search';
import type { Contact, Email, View } from './types';

/** What a list shows: a folder or label, or (when searching) all mail but spam and trash. */
export type Scope = View | 'all';

export const threadOf = (email: Email): string => email.threadId ?? email.id;

export interface Conversation {
  id: string;
  /** Messages shown when the conversation is opened, oldest first. */
  messages: Email[];
  /** Most recent matching message: drives date, excerpt and sorting. */
  latest: Email;
  subject: string;
  unread: boolean;
  starred: boolean;
  labels: string[];
  hasAttachments: boolean;
  participants: Contact[];
}

export function isHidden(email: Email): boolean {
  return email.folder === 'trash' || email.folder === 'spam';
}

/** Label id of a `label:…` view, null for folders. */
export function labelOf(view: Scope): string | null {
  return view.startsWith('label:') ? view.slice('label:'.length) : null;
}

function inView(email: Email, view: Scope): boolean {
  if (view === 'all') return !isHidden(email);
  if (view === 'starred') return email.starred && !isHidden(email);
  const label = labelOf(view);
  if (label) return email.labels.includes(label) && !isHidden(email);
  return email.folder === view;
}

const byDate = (a: Email, b: Email) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

export function groupThreads(emails: Email[]): Map<string, Email[]> {
  const threads = new Map<string, Email[]>();
  for (const email of emails) {
    const id = threadOf(email);
    const list = threads.get(id);
    if (list) list.push(email);
    else threads.set(id, [email]);
  }
  for (const list of threads.values()) list.sort(byDate);
  return threads;
}

/** Trash and spam are shown on their own; everywhere else they are left out. */
function displayable(messages: Email[], view: Scope): Email[] {
  if (view === 'trash' || view === 'spam') return messages.filter((m) => m.folder === view);
  return messages.filter((m) => !isHidden(m));
}

function cleanSubject(subject: string): string {
  return subject.replace(/^((re|fwd?|tr)\s*:\s*)+/i, '') || subject;
}

function summarize(id: string, messages: Email[], latest: Email): Conversation {
  const participants = new Map<string, Contact>();
  const labels = new Set<string>();
  for (const m of messages) {
    participants.set(m.from.email.toLowerCase(), m.from);
    for (const label of m.labels) labels.add(label);
  }
  return {
    id,
    messages,
    latest,
    subject: cleanSubject(messages[0].subject),
    unread: messages.some((m) => !m.read),
    starred: messages.some((m) => m.starred),
    labels: [...labels],
    hasAttachments: messages.some((m) => m.attachments?.length),
    participants: [...participants.values()],
  };
}

export function buildConversations(
  threads: Map<string, Email[]>,
  view: Scope,
  { match, category, rules }: { match: Matcher | null; category: Category | null; rules: SenderRules },
): Conversation[] {
  const result: Conversation[] = [];
  for (const [id, all] of threads) {
    const matching = all.filter((m) => inView(m, view));
    if (matching.length === 0) continue;

    const messages = displayable(all, view);
    const shown = messages.length > 0 ? messages : matching;
    if (match && !shown.some(match)) continue;

    const latest = matching[matching.length - 1];
    if (category && classify(latest, rules) !== category) continue;

    result.push(summarize(id, shown, latest));
  }
  return result.sort((a, b) => byDate(b.latest, a.latest));
}

/**
 * Splits a body into what the author wrote and the trailing quoted reply
 * ("Le …, X a écrit :" followed by "> " lines), so the quote can be folded.
 */
export function splitQuote(body: string): { main: string; quote: string | null } {
  const lines = body.split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line === '') continue;
    if (!line.startsWith('>')) break;
    start = i;
  }
  if (start === -1) return { main: body, quote: null };

  let above = start - 1;
  while (above >= 0 && lines[above].trim() === '') above--;
  if (above >= 0 && /(a écrit|wrote)\s*:\s*$/.test(lines[above])) start = above;

  return { main: lines.slice(0, start).join('\n').trimEnd(), quote: lines.slice(start).join('\n') };
}

/** Latest message that isn't a draft: what reply and forward act on. */
export function replyTarget(conversation: Conversation): Email {
  return conversation.messages.findLast((m) => m.folder !== 'drafts') ?? conversation.latest;
}

/**
 * Quotes only what the author wrote, not the quotes they already carried.
 * `header` is the localized attribution line ("On …, X wrote:").
 */
export function quoteMessage(email: Email, header: string): string {
  const quoted = splitQuote(email.body)
    .main.split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  return `${header}\n${quoted}`;
}
