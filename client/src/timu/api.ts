import { sealedTimu } from './sealed';

export type Visibility = 'public' | 'private';
export type Posting = 'everyone' | 'managers';
/** How the person hears a conversation: every message, mentions and replies, or nothing. */
export type Notify = 'all' | 'mentions' | 'none';

/** A status someone set: an emoji and a few words, until a time or not. */
export interface PersonStatus {
  emoji: string;
  text: string;
  until_ms: number | null;
}

/** Whether someone is around, and their status. */
export interface Presence {
  subject: string;
  active: boolean;
  status?: PersonStatus;
  /** Whether they chose to appear away: told to the person alone. */
  away?: boolean;
}

/** When the person is not to be disturbed, as each of their devices follows it. */
export interface DoNotDisturb {
  /** Paused until then, in Unix milliseconds. */
  paused_until_ms: number | null;
  /** Every week, from one hour to another (past midnight when it ends earlier), on these days (0 is Sunday). */
  schedule: { from: string; to: string; days: number[]; zone: string } | null;
}

export interface Conversation {
  visibility: Visibility;
  owner_subject: string | null;
  id: string;
  name: string | null;
  /** A channel's topic; empty when none is given. */
  description: string;
  /** Archived: read, not written to. */
  archived: boolean;
  /** Who posts in it: everyone, or its managers only, the others answering in threads. */
  posting: Posting;
  members: string[];
  /** Those of the members who manage the channel. */
  managers: string[];
  /** How the person hears it, when they chose (their conversations only). */
  notify?: Notify | null;
  /** Whether the person muted it (their conversations only). */
  muted?: boolean;
  /** Encrypted end to end: what was said since, its members' devices alone read. */
  encrypted?: boolean;
  /** Who encrypted it, and when: the apps say so where it happened. */
  encrypted_by?: string | null;
  encrypted_at_ms?: number | null;
}

/** What a channel's managers change of it; anything left out stays as it is. */
export interface ChannelChanges {
  name?: string;
  description?: string;
  visibility?: Visibility;
  posting?: Posting;
  add_members?: string[];
  remove_members?: string[];
  add_managers?: string[];
  remove_managers?: string[];
  archived?: boolean;
}

/** A channel as the organization's administrators list it, member or not. */
export interface AdministeredChannel {
  id: string;
  name: string;
  description: string;
  visibility: Visibility;
  archived: boolean;
  member_count: number;
  member: boolean;
}

export interface SearchHit {
  id: string;
  parent_id: string | null;
  author_subject: string;
  created_at_ms: number;
  snippet: string;
  conversation: Conversation;
}

export interface QuotedMessage {
  id: string;
  author_subject: string;
  excerpt: string;
  /** The quoted message was deleted since. */
  deleted?: boolean;
  /** Encrypted: its excerpt is read from it, as it was sent then. */
  encrypted?: unknown;
  created_at_ms?: number;
}

/** A message of an encrypted conversation as this browser reads it. */
export type Sealing =
  /** Decrypted, from a device its author's identity signed or not. */
  | { trusted: boolean }
  /** Its key not given to this browser, yet or ever. */
  | { unreadable: true };

export interface ChatMessage {
  quote?: QuotedMessage;
  id: string;
  author_subject: string;
  created_at_ms: number;
  body: string;
  /** When its author last changed it, if they did. */
  edited_at_ms?: number;
  /** Deleted: shown as such while its thread has replies. */
  deleted?: boolean;
  /** Of a reply: the message it answers. */
  parent_id?: string | null;
  /** Of a message with a thread: how many replies, and when the last one came. */
  reply_count?: number;
  last_reply_at_ms?: number | null;
  /** The emojis put on the message, each with who put it, in the order they were first put. */
  reactions?: Reaction[];
  /** The files it carries, in the order they were sent. */
  attachments?: Attachment[];
  /** Of an encrypted conversation: the message as its sender's device encrypted it (Megolm). */
  encrypted?: unknown;
  /** Of an encrypted conversation, once read here: whether its text could be read, and from whom. */
  sealing?: Sealing;
}

/** A message as it is sent to an encrypted conversation: encrypted, and its franking tag. */
export interface SealedMessage {
  encrypted: unknown;
  franking_tag: string;
}

/** Who the person is to Timu, and what it offers them. */
export interface TimuMe {
  id: string;
  admin: boolean;
  /** Conversations may be encrypted end to end. */
  encryption: boolean;
}

/** A file sent to a conversation. */
export interface Attachment {
  id: string;
  name: string;
  content_type: string;
  size: number;
}

/** The largest file Timu takes, in bytes. */
export const MAX_ATTACHMENT_SIZE = 25_000_000;
/** The most files one message carries. */
export const MAX_ATTACHMENTS = 10;

/** Why a file was not taken. */
export class UploadError extends Error {
  constructor(readonly reason: 'tooBig' | 'infected' | 'failed') {
    super(`Timu upload ${reason}`);
  }
}

export interface Reaction {
  emoji: string;
  subjects: string[];
}

/** A conversation with messages the person has not read, and how many of them name them. */
interface Unread {
  conversation_id: string;
  unread: number;
  mentions: number;
}

/** What a message brought the person: a mention of them, or a message in a direct conversation. */
export interface TimuNotification {
  id: string;
  kind: 'mention' | 'reply' | 'direct' | 'message' | 'encrypted';
  conversation_id: string;
  conversation_kind: 'direct' | 'channel';
  name: string | null;
  /** None for one of the conversation itself: that it was encrypted. */
  message_id: string | null;
  /** Of a reply: the message its thread answers, where to open it. */
  thread_id: string | null;
  author_subject: string;
  /** The start of the message; empty when it is encrypted. */
  body: string;
  encrypted?: boolean;
  created_at_ms: number;
  read: boolean;
}

/**
 * What changed in Timu, as it happens: the identifiers of what to read again through the API.
 * `resync`: something may have been missed, everything is to be read again.
 */
export type TimuEvent =
  | { kind: 'message'; conversation_id: string; message_id: string; parent_id?: string }
  | { kind: 'typing'; conversation_id: string; typer: string; parent_id?: string; active: boolean }
  | { kind: 'reaction'; conversation_id: string; message_id: string }
  | { kind: 'conversation' | 'call'; conversation_id: string }
  | { kind: 'read'; conversation_id?: string }
  | { kind: 'resync' };

export interface IncomingCall {
  id: string;
  conversation_id: string;
  caller: string;
  expires_at_ms: number;
}

export interface Admission {
  url: string;
  token: string;
}

export interface TimuApi {
  me(): Promise<TimuMe>;
  /** A member encrypts a private conversation end to end, for good. */
  encryptConversation(id: string): Promise<Conversation>;
  /** Accepts a person's new encryption identity: their devices are given the keys again. */
  acceptIdentity(subject: string): Promise<void>;
  /** Whether these people read what is encrypted for them: an identity and a device it signed, or why not. */
  readiness(members: string[]): Promise<Record<string, 'ready' | 'no-identity' | 'no-verified-device'>>;
  typing(id: string, active: boolean, parent_id?: string): Promise<void>;
  search(q: string, before?: string, signal?: AbortSignal): Promise<SearchHit[]>;
  incomingCalls(): Promise<IncomingCall[]>;
  dismissCall(call: string): Promise<void>;
  currentCall(id: string): Promise<{ enabled: boolean; id: string | null }>;
  startCall(id: string): Promise<string>;
  joinCall(id: string, call: string): Promise<Admission>;
  list(before?: string): Promise<Conversation[]>;
  discover(before?: string): Promise<{ id: string; name: string; description: string }[]>;
  /** Every channel, private ones included: the organization's administrators only. */
  administered(before?: string): Promise<AdministeredChannel[]>;
  /** One conversation: to its members, and a channel to the organization's administrators. */
  conversation(id: string): Promise<Conversation>;
  joinChannel(id: string): Promise<Conversation>;
  createChannel(
    name: string,
    visibility: Visibility,
    members: string[],
    description?: string,
    posting?: Posting,
    /** A private channel encrypted end to end from its first message. */
    encrypted?: boolean,
  ): Promise<Conversation>;
  manageChannel(id: string, changes: ChannelChanges): Promise<Conversation>;
  leaveChannel(id: string): Promise<void>;
  /** How the person hears a conversation: a level, `default` for the conversation's own, and muting it. */
  setPreferences(id: string, preferences: { notify?: Notify | 'default'; muted?: boolean }): Promise<void>;
  doNotDisturb(): Promise<DoNotDisturb>;
  /** The organization's own emojis, by name. */
  customEmoji(): Promise<{ name: string; uploader_subject: string }[]>;
  /** Adds one: an image under a name of lowercase letters, digits, _, + or -. */
  addEmoji(name: string, image: File): Promise<void>;
  removeEmoji(name: string): Promise<void>;
  /** One's image, read with the person's session. */
  emojiImage(name: string): Promise<Blob>;
  /** Who of the organization is around, and their statuses. */
  presence(): Promise<Presence[]>;
  /** The person's app says they are using it. */
  seen(): Promise<void>;
  setStatus(status: PersonStatus): Promise<void>;
  clearStatus(): Promise<void>;
  setAway(away: boolean): Promise<void>;
  setDoNotDisturb(quiet: DoNotDisturb): Promise<void>;
  /** Deletes a channel and all that was said in it: the organization's administrators only. */
  deleteChannel(id: string): Promise<void>;
  /** The conversation of exactly these people (and the person): opened again if it exists. */
  openDirect(members: string[], encrypted?: boolean): Promise<Conversation>;
  history(id: string, before?: string): Promise<ChatMessage[]>;
  /** `mentions`: the members the text names with @, who are notified; `attachments`: files sent with `upload`. */
  send(
    id: string,
    body: string,
    mentions?: string[],
    parentId?: string,
    attachments?: string[],
    replyToId?: string,
    /** Names everyone in the channel, or those around; and the directory's groups it names, by id. */
    named?: { broadcast?: 'channel' | 'here'; groups?: string[] },
    /** In an encrypted conversation, the message encrypted, in place of `body`. */
    sealed?: SealedMessage,
  ): Promise<ChatMessage>;
  /** Sends a file to the conversation, for a message to carry; an `UploadError` when it is not taken. */
  upload(id: string, file: File, encrypted?: boolean): Promise<Attachment>;
  /** A file of the conversation's messages. */
  download(id: string, attachmentId: string): Promise<Blob>;
  /** A thread: the message, then its replies, oldest first. */
  replies(id: string, root: string, from?: string): Promise<ChatMessage[]>;
  /** The thread was seen: its notifications are read. */
  readThread(id: string, root: string): Promise<void>;
  /** Puts an emoji on a message, or takes the person's off. */
  react(id: string, messageId: string, emoji: string, active: boolean): Promise<void>;
  /** Its author changes a message's text; encrypted, in an encrypted conversation. */
  editMessage(id: string, messageId: string, body: string, sealed?: SealedMessage): Promise<ChatMessage>;
  /** Its author deletes a message, or an administrator in a channel. */
  deleteMessage(id: string, messageId: string): Promise<void>;
  /** Everything up to this message is read. */
  markRead(id: string, messageId: string): Promise<void>;
  unread(): Promise<Unread[]>;
  notifications(): Promise<TimuNotification[]>;
  /** Those notifications are read; all of them without ids. */
  readNotifications(ids?: string[]): Promise<void>;
  /** Calls back on each change, until the returned function is called. One stream serves every listener. */
  subscribe(listener: (event: TimuEvent) => void): () => void;
}

const PAGE_SIZE = 50;

export function nextPage(rows: { id: string }[]) {
  return rows.length >= PAGE_SIZE ? rows.at(-1)?.id : undefined;
}

/** The server pings a quiet stream this often. */
const PING_SECONDS = 20;
const EVENT_KINDS = new Set(['message', 'reaction', 'conversation', 'read', 'resync', 'call', 'typing']);

/**
 * Timu's server-sent events, read with fetch since EventSource can't send a token. The stream is
 * watched: silent for more than two pings, it is taken as dead and opened again. The server ends
 * it every few minutes to check the token again; it is opened again at once, and after a failure
 * later each time. Once open again, the listener is told to read everything: what changed in
 * between was never told.
 */
function eventStream(
  authFetch: (url: string, init?: RequestInit) => Promise<Response>,
  emit: (event: TimuEvent) => void,
): () => void {
  let stopped = false;
  let controller = new AbortController();
  let retry: number | undefined;
  let watchdog: number | undefined;
  let failures = 0;

  const connect = async () => {
    window.clearTimeout(retry);
    retry = undefined;
    controller = new AbortController();
    const { signal } = controller;
    const watch = () => {
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(() => controller.abort(), 2 * PING_SECONDS * 1000 + 5000);
    };
    let ended = false;
    try {
      watch();
      const res = await authFetch('/timu/events', { headers: { accept: 'text/event-stream' }, signal });
      if (!res.ok || !res.body) {
        throw new Error(`Timu events: ${res.status}`);
      }
      failures = 0;
      // Catch changes committed between the initial HTTP read and the first subscription.
      emit({ kind: 'resync' });
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        // Anything, a ping included, shows the stream is alive.
        watch();
        buffer += value.replaceAll('\r', '');
        let end = buffer.indexOf('\n\n');
        while (end !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          end = buffer.indexOf('\n\n');
          const kind = /^event:\s*(.*)$/m.exec(frame)?.[1];
          if (!kind || !EVENT_KINDS.has(kind)) {
            continue;
          }
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .join('\n');
          try {
            emit(kind === 'resync' ? { kind } : { ...JSON.parse(data), kind });
          } catch {
            emit({ kind: 'resync' });
          }
        }
      }
      ended = !signal.aborted;
    } catch {
      // Network error, silence or abort: tried again below unless unsubscribed.
    }
    window.clearTimeout(watchdog);
    if (stopped) {
      return;
    }
    if (!ended) {
      failures++;
    }
    // A second, doubling up to a minute, with some jitter: tabs cut off together don't come back together.
    const delay = (failures ? Math.min(1000 * 2 ** (failures - 1), 60_000) : 0) + Math.random() * 1000;
    retry = window.setTimeout(connect, delay);
  };
  connect();

  // Back online: no need to wait for the next try.
  const reconnect = () => {
    if (retry !== undefined) {
      connect();
    }
  };
  window.addEventListener('online', reconnect);

  return () => {
    stopped = true;
    controller.abort();
    window.clearTimeout(retry);
    window.clearTimeout(watchdog);
    window.removeEventListener('online', reconnect);
  };
}

/** Timu, its encrypted conversations read and written as any other (sealed.ts). */
export function createTimuApi(authFetch: (url: string, init?: RequestInit) => Promise<Response>): TimuApi {
  return sealedTimu(plainTimuApi(authFetch));
}

/** Timu as the server answers: encrypted messages as they are kept. */
function plainTimuApi(authFetch: (url: string, init?: RequestInit) => Promise<Response>): TimuApi {
  const listeners = new Set<(event: TimuEvent) => void>();
  let close: (() => void) | undefined;
  async function request<T>(path: string, data?: object, method = 'POST'): Promise<T> {
    const response = await authFetch(
      `/timu/conversations${path}`,
      data && {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      },
    );
    if (!response.ok) {
      throw new Error(`Timu ${response.status}`);
    }
    return response.status === 204 ? (undefined as T) : response.json();
  }
  async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
    const response = await authFetch(url, { signal });
    if (!response.ok) {
      throw new Error(`Timu ${response.status}`);
    }
    return response.json();
  }
  /** A change outside the conversations' routes, answered without a body. */
  async function send(url: string, method: string, data?: object): Promise<void> {
    const response = await authFetch(url, {
      method,
      ...(data && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
    });
    if (!response.ok) {
      throw new Error(`Timu ${response.status}`);
    }
  }
  const cursor = (before?: string) => (before ? `?before=${encodeURIComponent(before)}` : '');
  const messages = (id: string) => `/${encodeURIComponent(id)}/messages`;
  return {
    me: () => fetchJson('/timu/me'),
    encryptConversation: (id) => request(`/${encodeURIComponent(id)}/encryption`, {}),
    // The keys are the device's: the encryption layer answers it (sealed.ts).
    acceptIdentity: async () => {},
    readiness: async () => ({}),
    typing: (id, active, parent_id) => request(`/${encodeURIComponent(id)}/typing`, { active, parent_id }),
    search: (q, before, signal) =>
      fetchJson(`/timu/search?${new URLSearchParams(before ? { q, before } : { q })}`, signal),
    incomingCalls: () => fetchJson('/timu/calls/incoming'),
    dismissCall: async (id) => {
      const response = await authFetch(`/timu/calls/${encodeURIComponent(id)}/dismiss`, { method: 'POST' });
      if (!response.ok) {
        throw new Error(`Timu ${response.status}`);
      }
    },
    currentCall: (id) => request(`/${encodeURIComponent(id)}/call`),
    startCall: (id) => request(`/${encodeURIComponent(id)}/call`, {}),
    joinCall: (id, call) => request(`/${encodeURIComponent(id)}/call/${encodeURIComponent(call)}/join`, {}),
    list: (before) => request(cursor(before)),
    discover: (before) => request(`/public${cursor(before)}`),
    administered: (before) => fetchJson(`/timu/admin/channels${cursor(before)}`),
    conversation: (id) => request(`/${encodeURIComponent(id)}`),
    joinChannel: (id) => request(`/${encodeURIComponent(id)}/join`, {}),
    createChannel: (name, visibility, members, description = '', posting = 'everyone', encrypted = false) =>
      request('', {
        kind: 'channel',
        name,
        description,
        visibility,
        posting,
        members,
        ...(encrypted && { encrypted }),
      }),
    manageChannel: (id, changes) => request(`/${encodeURIComponent(id)}`, changes, 'PATCH'),
    leaveChannel: (id) => request(`/${encodeURIComponent(id)}/leave`, {}),
    setPreferences: (id, preferences) => request(`/${encodeURIComponent(id)}/preferences`, preferences, 'PATCH'),
    doNotDisturb: () => fetchJson('/timu/do-not-disturb'),
    presence: () => fetchJson('/timu/presence'),
    customEmoji: () => fetchJson('/timu/emoji'),
    addEmoji: async (name, image) => {
      const response = await authFetch(`/timu/emoji?name=${encodeURIComponent(name)}`, {
        method: 'POST',
        headers: { 'Content-Type': image.type || 'application/octet-stream' },
        body: image,
      });
      if (!response.ok) {
        throw new Error(`Timu ${response.status}`);
      }
    },
    removeEmoji: (name) => send(`/timu/emoji/${encodeURIComponent(name)}`, 'DELETE'),
    emojiImage: async (name) => {
      const response = await authFetch(`/timu/emoji/${encodeURIComponent(name)}`);
      if (!response.ok) {
        throw new Error(`Timu ${response.status}`);
      }
      return response.blob();
    },
    seen: () => send('/timu/presence', 'POST'),
    setStatus: (status) => send('/timu/me/status', 'PUT', status),
    clearStatus: () => send('/timu/me/status', 'DELETE'),
    setAway: (away) => send('/timu/me/away', 'PUT', { away }),
    setDoNotDisturb: async (quiet) => {
      const response = await authFetch('/timu/do-not-disturb', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(quiet),
      });
      if (!response.ok) {
        throw new Error(`Timu ${response.status}`);
      }
    },
    deleteChannel: (id) => request(`/${encodeURIComponent(id)}`, {}, 'DELETE'),
    openDirect: (members, encrypted = false) =>
      request('', { kind: 'direct', members, ...(encrypted && { encrypted }) }),
    history: (id, before) => request(messages(id) + cursor(before)),
    send: (id, body, mentions = [], parentId, attachments = [], replyToId, named = {}, sealed) =>
      request(messages(id), {
        ...(sealed ?? { body }),
        mentions,
        attachments,
        reply_to_id: replyToId,
        ...(parentId ? { parent_id: parentId } : {}),
        ...(named.broadcast && { broadcast: named.broadcast }),
        ...(named.groups?.length && { groups: named.groups }),
      }),
    upload: async (id, file, encrypted = false) => {
      if (file.size > MAX_ATTACHMENT_SIZE) {
        throw new UploadError('tooBig');
      }
      const response = await authFetch(
        `/timu/conversations/${encodeURIComponent(id)}/attachments?name=${encodeURIComponent(file.name)}${encrypted ? '&encrypted=true' : ''}`,
        {
          method: 'POST',
          headers: { 'Content-Type': file.type || 'application/octet-stream' },
          body: file,
          signal: AbortSignal.timeout(180_000),
        },
      );
      if (response.status === 413) {
        throw new UploadError('tooBig');
      }
      if (response.status === 422) {
        throw new UploadError('infected');
      }
      if (!response.ok) {
        throw new UploadError('failed');
      }
      return response.json();
    },
    download: async (id, attachmentId) => {
      const response = await authFetch(
        `/timu/conversations/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`,
      );
      if (!response.ok) {
        throw new Error(`Timu ${response.status}`);
      }
      return response.blob();
    },
    replies: (id, root, from) =>
      request(`${messages(id)}/${encodeURIComponent(root)}/replies${from ? `?from=${encodeURIComponent(from)}` : ''}`),
    readThread: (id, root) => request(`${messages(id)}/${encodeURIComponent(root)}/read`, {}),
    editMessage: (id, messageId, body, sealed) =>
      request(`${messages(id)}/${encodeURIComponent(messageId)}`, sealed ?? { body }, 'PATCH'),
    deleteMessage: (id, messageId) => request(`${messages(id)}/${encodeURIComponent(messageId)}`, {}, 'DELETE'),
    react: (id, messageId, emoji, active) =>
      request(`${messages(id)}/${encodeURIComponent(messageId)}/reactions`, { emoji, active }),
    markRead: (id, messageId) => request(`/${encodeURIComponent(id)}/read`, { message_id: messageId }),
    unread: () => fetchJson('/timu/unread'),
    notifications: () => fetchJson('/timu/notifications'),
    readNotifications: async (ids) => {
      const response = await authFetch('/timu/notifications/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ids ? { ids } : {}),
      });
      if (!response.ok) {
        throw new Error(`Timu ${response.status}`);
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      close ??= eventStream(authFetch, (event) => {
        for (const each of listeners) {
          each(event);
        }
      });
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          close?.();
          close = undefined;
        }
      };
    },
  };
}
