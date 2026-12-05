import { CATEGORIES, type Category, categoryOf, type SenderRules } from './categories';
import { bareSubject } from './compose';
import type { Matcher } from './search';
import type { Contact, Email, View } from './types';

/** What a list shows: a folder or label, or (when searching) all mail but spam and trash. */
export type SearchScope = 'all' | 'anywhere' | 'allExceptSpam' | 'allExceptTrash' | 'spam' | 'trash';
export type Scope = View | SearchScope;

export const threadOf = (email: Email): string => email.threadId ?? email.id;

/** What a row of the list gathers, by its id: a whole conversation, or one message alone. */
export type RowOf = (email: Email) => string;

const messageOf: RowOf = (email) => email.id;

/** Rows are conversations, unless the person lists each message on its own (Settings.conversations off). */
export const rowOf = (conversations: boolean): RowOf => (conversations ? threadOf : messageOf);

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

export function inView(email: Email, view: Scope): boolean {
  if (view === 'anywhere') {
    return true;
  }
  if (view === 'allExceptSpam') {
    return email.folder !== 'spam';
  }
  if (view === 'allExceptTrash') {
    return email.folder !== 'trash';
  }
  if (view === 'all') {
    return !isHidden(email);
  }
  if (view === 'starred') {
    return email.starred && !isHidden(email);
  }
  const label = labelOf(view);
  if (label) {
    return email.labels.includes(label) && !isHidden(email);
  }
  return email.folder === view;
}

const byDate = (a: Email, b: Email) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

/** Messages by row (conversations unless `row` says otherwise), each row oldest first. */
export function groupThreads(emails: Email[], row: RowOf = threadOf): Map<string, Email[]> {
  const threads = new Map<string, Email[]>();
  for (const email of emails) {
    const id = row(email);
    const list = threads.get(id);
    if (list) {
      list.push(email);
    } else {
      threads.set(id, [email]);
    }
  }
  for (const list of threads.values()) {
    list.sort(byDate);
  }
  return threads;
}

/** Trash and spam are shown on their own; everywhere else they are left out. */
function displayable(messages: Email[], view: Scope): Email[] {
  if (view === 'anywhere') {
    return messages;
  }
  if (view === 'allExceptSpam' || view === 'allExceptTrash') {
    return messages.filter((email) => inView(email, view));
  }
  if (view === 'trash' || view === 'spam') {
    return messages.filter((m) => m.folder === view);
  }
  return messages.filter((m) => !isHidden(m));
}

/**
 * The loaded messages of the conversation a message belongs to, oldest first, as a list of `view`
 * would show them: what "Show the whole conversation" opens when rows are messages.
 */
export function conversationOf(emails: Email[], email: Email, view: Scope): Email[] {
  const thread = threadOf(email);
  return displayable(
    emails.filter((e) => threadOf(e) === thread),
    view,
  ).sort(byDate);
}

function summarize(id: string, messages: Email[], latest: Email): Conversation {
  const participants = new Map<string, Contact>();
  const labels = new Set<string>();
  for (const m of messages) {
    participants.set(m.from.email.toLowerCase(), m.from);
    for (const label of m.labels) {
      labels.add(label);
    }
  }
  return {
    id,
    messages,
    latest,
    subject: bareSubject(messages[0].subject),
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
    const matching = all.filter((m) => inView(m, view) && (!match || match(m)));
    if (matching.length === 0) {
      continue;
    }

    const messages = displayable(all, view);
    const shown = messages.length > 0 ? messages : matching;

    const latest = matching[matching.length - 1];
    if (category && categoryOf(latest, rules) !== category) {
      continue;
    }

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
    if (line === '') {
      continue;
    }
    if (!line.startsWith('>')) {
      break;
    }
    start = i;
  }
  if (start === -1) {
    return { main: body, quote: null };
  }

  let above = start - 1;
  while (above >= 0 && lines[above].trim() === '') {
    above--;
  }
  if (above >= 0 && /(a écrit|wrote)\s*:\s*$/.test(lines[above])) {
    start = above;
  }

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
export function quoteMessage(body: string, header: string): string {
  const quoted = splitQuote(body)
    .main.split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  return `${header}\n${quoted}`;
}

/** Unread rows (conversations, or messages) per folder or label, and per inbox tab: the sidebar and tab badges. */
export interface Counts {
  views: Partial<Record<View, number>>;
  categories: Record<Category, number>;
  /** The list shown: its rows, and the unread ones (the list header). */
  list: { total: number; unread: number } | null;
}

/**
 * Counts from the messages themselves, like the list does. Drafts count messages, the rest the
 * rows `threads` holds
 * (conversations, or messages alone).
 * With tabs on, the inbox badge only counts what lands in Primary.
 */
export function countUnread(threads: Map<string, Email[]>, rules: SenderRules, tabs: boolean): Counts {
  const views: Partial<Record<View, number>> = {};
  const categories = Object.fromEntries(CATEGORIES.map((c) => [c.id, 0])) as Record<Category, number>;
  const bump = (key: View, by = 1) => (views[key] = (views[key] ?? 0) + by);

  for (const messages of threads.values()) {
    const drafts = messages.filter((m) => m.folder === 'drafts').length;
    if (drafts) {
      bump('drafts', drafts);
    }

    const unread = messages.filter((m) => !m.read);
    if (unread.length === 0) {
      continue;
    }

    const inbox = messages.filter((m) => m.folder === 'inbox');
    if (unread.some((m) => m.folder === 'inbox')) {
      const tab = categoryOf(inbox[inbox.length - 1], rules);
      categories[tab]++;
      if (!tabs || tab === 'primary') {
        bump('inbox');
      }
    }
    if (unread.some((m) => m.folder === 'spam')) {
      bump('spam');
    }

    const labelled = new Set(unread.filter((m) => !isHidden(m)).flatMap((m) => m.labels));
    for (const label of labelled) {
      bump(`label:${label}`);
    }
  }
  return { views, categories, list: null };
}
