import { t } from '../i18n';
import { connectApi } from '../shared/api';
import type { Session } from '../shared/auth';
import { watchEvents } from '../shared/events';
import { inExpoGo } from '../shared/expoGo';
import { type Instance, instance } from '../shared/instance';
import { metroBase, relayed, relayOrigin } from '../shared/relay';
import { namedIn } from './named';

/** Timu's types, as its API answers (timu/README.md) and the web app reads them (client/src/timu/api.ts). */
export interface Conversation {
  id: string;
  /** A channel's name; null for a direct conversation, named after its members. */
  name: string | null;
  visibility: 'public' | 'private';
  owner_subject: string | null;
  /** A channel's topic; empty when none is given. */
  description: string;
  /** Archived: read, not written to. */
  archived: boolean;
  /** Who posts in it: everyone, or its managers only (an announcement channel). */
  posting: 'everyone' | 'managers';
  members: string[];
  /** Those of the members who manage the channel. */
  managers: string[];
  /** How the person hears it, when they chose. */
  notify?: Notify | null;
  /** Whether the person muted it. */
  muted?: boolean;
}

/** A status someone set: an emoji and a few words, until a time or not. */
export interface PersonStatus {
  emoji: string;
  text: string;
  until_ms: number | null;
}

/** Whether someone is around, and their status; `away` told to the person alone. */
export interface Presence {
  subject: string;
  active: boolean;
  status?: PersonStatus;
  away?: boolean;
}

/** How the person hears a conversation: every message, mentions and replies, or nothing. */
export type Notify = 'all' | 'mentions' | 'none';

/** When the person is not to be disturbed, on each of their devices. */
export interface DoNotDisturb {
  paused_until_ms: number | null;
  schedule: { from: string; to: string; days: number[]; zone: string } | null;
}

/** Not to be disturbed, read and changed on Timu for the person of this session. */
export function connectQuiet(session: Session) {
  const url = `${timuOrigin()}/timu/do-not-disturb`;
  const headers = async () => ({ authorization: await session.authorization(), 'content-type': 'application/json' });
  return {
    read: async (): Promise<DoNotDisturb> => {
      const res = await fetch(url, { headers: await headers() });
      if (!res.ok) {
        throw new Error(t.unavailable(t.timuServer, res.status));
      }
      return res.json();
    },
    write: async (quiet: DoNotDisturb) => {
      const res = await fetch(url, { method: 'PUT', headers: await headers(), body: JSON.stringify(quiet) });
      if (!res.ok) {
        throw new Error(t.unavailable(t.timuServer, res.status));
      }
    },
  };
}

/** What a channel's managers change of it; anything left out stays as it is. */
export interface ChannelChanges {
  name?: string;
  description?: string;
  posting?: 'everyone' | 'managers';
  remove_members?: string[];
  add_managers?: string[];
  remove_managers?: string[];
  archived?: boolean;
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
  quote?: { id: string; author_subject: string; excerpt: string; deleted?: boolean };
  /** When its author last changed it, if they did. */
  edited_at_ms?: number;
  /** Deleted: shown as such while its thread has replies. */
  deleted?: boolean;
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

/** A call ringing for the person, until it expires. */
export interface IncomingCall {
  id: string;
  conversation_id: string;
  caller: string;
  expires_at_ms: number;
}

/** Where to join a call, and the token that admits the person to it. */
export interface Admission {
  url: string;
  token: string;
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
/** The most pages of conversations read: a thousand of them. */
export const MAX_PAGES = 20;

/**
 * Where Timu answers: `/timu` under the instance of the account in use (or `chosen`), as the web
 * app has it (through Metro on the web and in Expo Go), or at the address the instance gives for
 * it; its own local port in the development stack.
 */
export function timuOrigin(chosen: Instance | null = instance()) {
  if (process.env.EXPO_PUBLIC_TIMU_ORIGIN) {
    return process.env.EXPO_PUBLIC_TIMU_ORIGIN;
  }
  if (chosen) {
    const at = chosen.timu ?? chosen.origin;
    return relayed ? relayOrigin(at) : at;
  }
  return relayed || inExpoGo ? metroBase() : 'http://127.0.0.1:8591';
}

/**
 * Timu for the signed-in person: their conversations, messages and unread counts, the people they
 * are with (from Amana's directory), and the stream of what changes. Fails when Timu is not there.
 */
export async function connectTimu(session: Session, chosen: Instance | null = instance()) {
  const origin = timuOrigin(chosen);
  const directory = connectApi(session, t.timuServer, chosen);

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
  const [{ id: me, admin = false }, settings, profile] = await Promise.all([
    call<{ id: string; admin?: boolean }>('/me'),
    directory('/api/me').then(
      (r) =>
        r.json() as Promise<{
          username?: string;
          colleagues: { id: string; username: string; firstName?: string; lastName?: string }[];
          groups?: { id: string; name: string; members: string[] }[];
        }>,
    ),
    // The person's own name, as others see it; "Me" when it cannot be read.
    directory('/api/me/profile').then(
      (r) => r.json() as Promise<{ firstName?: string | null; lastName?: string | null }>,
      () => null,
    ),
  ]);
  const myName =
    [profile?.firstName, profile?.lastName].filter(Boolean).join(' ') || t.me.charAt(0).toUpperCase() + t.me.slice(1);
  const people = new Map<string, Person>(
    settings.colleagues.map((p) => [
      p.id,
      { id: p.id, username: p.username, name: [p.firstName, p.lastName].filter(Boolean).join(' ') || p.username },
    ]),
  );
  const personOf = (id: string): Person =>
    id === me ? { id, name: myName, username: '' } : (people.get(id) ?? { id, name: t.someone, username: '' });

  /**
   * Who `@name` names, as a message shows it: the person, a group they are in, or everyone around
   * (`me`); someone else (`other`); or nobody, the @ staying plain text.
   */
  const mentionOf = (name: string): 'me' | 'other' | null => {
    const named = name.replace(/[._-]+$/, '').toLocaleLowerCase();
    if (named === 'channel' || named === 'here' || named === settings.username?.toLocaleLowerCase()) {
      return 'me';
    }
    if (settings.colleagues.some((p) => p.username.toLocaleLowerCase() === named)) {
      return 'other';
    }
    const group = settings.groups?.find((g) => g.name.toLocaleLowerCase() === named);
    return group ? (group.members.includes(me) ? 'me' : 'other') : null;
  };

  return {
    me,
    mentionOf,
    /** Administers the organization: manages every channel, and deletes them. */
    admin,
    personOf,
    /** Whether the person manages this channel: one of its managers, or an administrator. */
    manages: (c: Conversation) => !!c.name && (admin || (c.managers ?? []).includes(me)),
    manageChannel: (id: string, changes: ChannelChanges) =>
      call<Conversation>(room(id), { method: 'PATCH', body: JSON.stringify(changes) }),
    leaveChannel: (id: string) => post<void>(`${room(id)}/leave`, {}),
    /** The organization's own emojis, by name. */
    customEmoji: () => call<{ name: string }[]>('/emoji'),
    /** One's image, as the app's images read it: with the person's session. */
    emojiImage: async (name: string) => ({
      uri: `${origin}/timu/emoji/${encodeURIComponent(name)}`,
      headers: { authorization: await session.authorization() },
    }),
    /** Who of the organization is around, and their statuses. */
    presence: () => call<Presence[]>('/presence'),
    /** The app says the person is using it. */
    seen: () => post<void>('/presence', {}),
    setStatus: (status: PersonStatus) => call<void>('/me/status', { method: 'PUT', body: JSON.stringify(status) }),
    clearStatus: () => call<void>('/me/status', { method: 'DELETE' }),
    setAway: (away: boolean) => call<void>('/me/away', { method: 'PUT', body: JSON.stringify({ away }) }),
    /** How the person hears a conversation: a level, `default` for its own, and muting it. */
    setPreferences: (id: string, preferences: { notify?: Notify | 'default'; muted?: boolean }) =>
      call<void>(`${room(id)}/preferences`, { method: 'PATCH', body: JSON.stringify(preferences) }),
    deleteChannel: (id: string) => call<void>(room(id), { method: 'DELETE' }),
    colleagues: () => [...people.values()],
    /** A conversation's name: the channel's, or the people in it but the person. */
    titleOf: (c: Conversation) =>
      c.name ??
      (c.members
        .filter((id) => id !== me)
        .map((id) => personOf(id).name)
        .join(', ') ||
        t.me),
    /** Every conversation of the person, read page after page. */
    async conversations(): Promise<Conversation[]> {
      const all: Conversation[] = [];
      for (let page = 0; page < MAX_PAGES; page++) {
        const rows = await call<Conversation[]>(`/conversations${cursor(all.at(-1)?.id)}`);
        all.push(...rows);
        if (rows.length < PAGE_SIZE) {
          break;
        }
      }
      return all;
    },
    /** The top-level messages, newest first, by pages. */
    history: (id: string, before?: string) => call<Message[]>(`${room(id)}/messages${cursor(before)}`),
    /**
     * Sends a message; with `replyTo`, quoting that message of the conversation. Those it names with @
     * are told: people by their username, the directory's groups by name, and in a channel @channel
     * (everyone) or @here (those around).
     */
    send: (id: string, body: string, replyTo?: string) => {
      const named = namedIn(body, settings.colleagues, settings.groups ?? []);
      return post<Message>(`${room(id)}/messages`, {
        body,
        mentions: named.people,
        attachments: [],
        ...(named.groups.length && { groups: named.groups }),
        ...(named.broadcast && { broadcast: named.broadcast }),
        ...(replyTo && { reply_to_id: replyTo }),
      });
    },
    /** Its author changes a message's text. */
    editMessage: (id: string, messageId: string, body: string) =>
      call<Message>(`${room(id)}/messages/${encodeURIComponent(messageId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ body }),
      }),
    /** Its author deletes a message, or an administrator in a channel. */
    deleteMessage: (id: string, messageId: string) =>
      call<void>(`${room(id)}/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' }),
    /** Puts an emoji on a message, or takes the person's off. */
    react: (id: string, messageId: string, emoji: string, active: boolean) =>
      post<void>(`${room(id)}/messages/${encodeURIComponent(messageId)}/reactions`, { emoji, active }),
    markRead: (id: string, messageId: string) => post<void>(`${room(id)}/read`, { message_id: messageId }),
    typing: (id: string, active: boolean) => post<void>(`${room(id)}/typing`, { active }),
    unread: () => call<Unread[]>('/unread'),
    /** The call of a direct conversation, when calls are enabled: its id while one is on, null otherwise. */
    currentCall: (id: string) => call<{ enabled: boolean; id: string | null }>(`${room(id)}/call`),
    /** Starts the conversation's call, or gives the one on: its id. The others are rung. */
    startCall: (id: string) => post<string>(`${room(id)}/call`, {}),
    joinCall: (id: string, callId: string) =>
      post<Admission>(`${room(id)}/call/${encodeURIComponent(callId)}/join`, {}),
    incomingCalls: () => call<IncomingCall[]>('/calls/incoming'),
    /** Stops a call ringing for the person, on every device. */
    dismissCall: (callId: string) => post<void>(`/calls/${encodeURIComponent(callId)}/dismiss`, {}),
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
