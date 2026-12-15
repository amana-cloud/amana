import { MAX_PAGES, PAGE_SIZE, timuOrigin } from '../timu/timu';
import type { SavedAccount } from './accounts';
import { apiOrigin } from './api';
import { keptAuthorization } from './auth';

/**
 * What waits on an account not in use, as Gmail counts it beside each account and the desktop app's
 * rail for each instance: the unread messages of its inbox, the Timu messages that name the person,
 * and whether other Timu conversations have unread messages (a muted one only for a mention).
 */
export interface Waiting {
  /** Unread messages of the inbox and Timu mentions. */
  count: number;
  /** Timu conversations with unread messages, mentions aside. */
  unread: boolean;
}

const MAIL = 'urn:ietf:params:jmap:mail';

/** Reads what waits on that account with its kept session; null when it can't be read. */
export async function peek(account: SavedAccount): Promise<Waiting | null> {
  const authorization = await keptAuthorization(account.id);
  if (!authorization) {
    return null;
  }
  const headers = { authorization, accept: 'application/json' };
  const [mail, timu] = await Promise.all([
    inbox(apiOrigin(account.instance), headers).catch(() => null),
    chat(timuOrigin(account.instance), headers).catch(() => null),
  ]);
  if (mail === null && timu === null) {
    return null;
  }
  return { count: (mail ?? 0) + (timu?.mentions ?? 0), unread: !!timu?.unread };
}

/** The unread messages of the person's own inbox, or null without mail. */
async function inbox(origin: string, headers: Record<string, string>): Promise<number | null> {
  const res = await fetch(`${origin}/jmap/session`, { headers });
  if (!res.ok) {
    return null;
  }
  const session = await res.json();
  const accountId: string | undefined = session.primaryAccounts?.[MAIL];
  if (!accountId) {
    return null;
  }
  const answer = await fetch(`${origin}/jmap`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      using: ['urn:ietf:params:jmap:core', MAIL],
      methodCalls: [
        ['Mailbox/query', { accountId, filter: { role: 'inbox' } }, '0'],
        [
          'Mailbox/get',
          { accountId, '#ids': { resultOf: '0', name: 'Mailbox/query', path: '/ids' }, properties: ['unreadEmails'] },
          '1',
        ],
      ],
    }),
  });
  if (!answer.ok) {
    return null;
  }
  const [, got] = (await answer.json()).methodResponses?.[1] ?? [];
  return got?.list?.[0]?.unreadEmails ?? null;
}

/** Timu's mentions, and whether a conversation the person hears has unread messages. */
async function chat(origin: string, headers: Record<string, string>) {
  const res = await fetch(`${origin}/timu/unread`, { headers });
  if (!res.ok) {
    return null;
  }
  const counts: { conversation_id: string; unread: number; mentions: number }[] = await res.json();
  const mentions = counts.reduce((sum, c) => sum + c.mentions, 0);
  const others = counts.filter((c) => c.unread > 0 && c.mentions === 0);
  if (!others.length) {
    return { mentions, unread: false };
  }
  // A muted conversation counts only for its mentions.
  const muted = await mutedConversations(origin, headers);
  return { mentions, unread: others.some((c) => !muted.has(c.conversation_id)) };
}

/** The conversations the person muted, read page after page as the list does. */
async function mutedConversations(origin: string, headers: Record<string, string>) {
  const muted = new Set<string>();
  let before: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await fetch(`${origin}/timu/conversations${before ? `?before=${encodeURIComponent(before)}` : ''}`, {
      headers,
    });
    if (!res.ok) {
      break;
    }
    const rows: { id: string; muted?: boolean }[] = await res.json();
    for (const row of rows) {
      if (row.muted) {
        muted.add(row.id);
      }
    }
    if (rows.length < PAGE_SIZE) {
      break;
    }
    before = rows.at(-1)?.id;
  }
  return muted;
}
