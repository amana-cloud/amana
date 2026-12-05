import { Platform } from 'react-native';
import { t } from '../i18n';
import { connectApi } from '../shared/api';
import type { Session } from '../shared/auth';
import { watchEvents } from '../shared/events';
import { inExpoGo, metroOrigin } from '../shared/expoGo';

/** Timu's types, as its API answers (timu/README.md) and the web app reads them (client/src/timu/api.ts). */
export interface Conversation {
  id: string;
  /** A channel's name; null for a direct conversation, named after its members. */
  name: string | null;
  visibility: 'public' | 'private';
  owner_subject: string | null;
  members: string[];
}

export interface Reaction {
  emoji: string;
  subjects: string[];
}

export interface Attachment {
  id: string;
  name: string;
  content_type: string;
  size: number;
}

export interface Message {
  id: string;
  author_subject: string;
  created_at_ms: number;
  body: string;
  parent_id?: string | null;
  reply_count?: number;
  last_reply_at_ms?: number | null;
  reactions?: Reaction[];
  attachments?: Attachment[];
  quote?: { id: string; author_subject: string; excerpt: string };
}

export interface Unread {
  conversation_id: string;
  unread: number;
  mentions: number;
}

/** Someone of the organization, as Timu names its members. */
export interface Person {
  id: string;
  name: string;
  username: string;
}

/** What changed, as it happens: the identifiers of what to read again. */
export type TimuEvent =
  | { kind: 'message'; conversation_id: string; message_id: string; parent_id?: string }
  | { kind: 'typing'; conversation_id: string; typer: string; parent_id?: string; active: boolean }
  | { kind: 'reaction'; conversation_id: string; message_id: string }
  | { kind: 'conversation' | 'call'; conversation_id: string }
  | { kind: 'read'; conversation_id?: string }
  | { kind: 'resync' };

/** Lists come by pages of this many, the newest first. */
export const PAGE_SIZE = 50;

/** Where Timu answers: Metro on the web and in Expo Go (it forwards /timu), its own port otherwise. */
export function timuOrigin() {
  if (process.env.EXPO_PUBLIC_TIMU_ORIGIN) {
    return process.env.EXPO_PUBLIC_TIMU_ORIGIN;
  }
  if (inExpoGo) {
    return metroOrigin();
  }
  return Platform.OS === 'web' ? '' : 'http://127.0.0.1:8591';
}

/**
 * Timu for the signed-in person: their conversations, messages and unread counts, the people they
 * are with (from Amana's directory), and the stream of what changes. Fails when Timu is not there.
 */
export async function connectTimu(session: Session) {
  const origin = timuOrigin();
  const directory = connectApi(session, t.timuServer);

  async function call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${origin}/timu${path}`, {
      ...init,
      headers: {
        authorization: await session.authorization(),
        ...(typeof init?.body === 'string' && { 'content-type': 'application/json' }),
        ...init?.headers,
      },
    });
    if (res.status === 401) {
      throw new Error(t.sessionRefused);
    }
    if (!res.ok) {
      throw new Error(t.unavailable(t.timuServer, res.status));
    }
    return res.status === 204 ? (undefined as T) : res.json();
  }
  const post = <T>(path: string, body: object) => call<T>(path, { method: 'POST', body: JSON.stringify(body) });
  const cursor = (before?: string) => (before ? `?before=${encodeURIComponent(before)}` : '');
  const room = (id: string) => `/conversations/${encodeURIComponent(id)}`;

  // Who the person is, and everyone they may meet in Timu, named as the directory names them.
  const [{ id: me }, settings] = await Promise.all([
    call<{ id: string }>('/me'),
    directory('/api/me').then(
      (r) =>
        r.json() as Promise<{ colleagues: { id: string; username: string; firstName?: string; lastName?: string }[] }>,
    ),
  ]);
  const people = new Map<string, Person>(
    settings.colleagues.map((p) => [
      p.id,
      { id: p.id, username: p.username, name: [p.firstName, p.lastName].filter(Boolean).join(' ') || p.username },
    ]),
  );
  const personOf = (id: string): Person =>
    id === me ? { id, name: t.me, username: '' } : (people.get(id) ?? { id, name: t.someone, username: '' });

  return {
    me,
    personOf,
    colleagues: () => [...people.values()],
    /** A conversation's name: the channel's, or the people in it but the person. */
    titleOf: (c: Conversation) =>
      c.name ??
      (c.members
        .filter((id) => id !== me)
        .map((id) => personOf(id).name)
        .join(', ') ||
        t.me),
    conversations: (before?: string) => call<Conversation[]>(`/conversations${cursor(before)}`),
    /** The top-level messages, newest first, by pages. */
    history: (id: string, before?: string) => call<Message[]>(`${room(id)}/messages${cursor(before)}`),
    send: (id: string, body: string) => post<Message>(`${room(id)}/messages`, { body, mentions: [], attachments: [] }),
    markRead: (id: string, messageId: string) => post<void>(`${room(id)}/read`, { message_id: messageId }),
    typing: (id: string, active: boolean) => post<void>(`${room(id)}/typing`, { active }),
    unread: () => call<Unread[]>('/unread'),
    /** Calls `onEvent` with each change; a `resync` after the stream was down a while. Returns how to stop. */
    watch(onEvent: (event: TimuEvent) => void) {
      return watchEvents(
        `${origin}/timu/events`,
        () => session.authorization(),
        (name, data) => {
          if (name === 'resync') {
            return onEvent({ kind: 'resync' });
          }
          try {
            onEvent({ ...JSON.parse(data), kind: name } as TimuEvent);
          } catch {
            onEvent({ kind: 'resync' });
          }
        },
        () => onEvent({ kind: 'resync' }),
      );
    },
  };
}

export type TimuSource = Awaited<ReturnType<typeof connectTimu>>;
