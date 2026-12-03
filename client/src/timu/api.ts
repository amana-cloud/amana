export type Visibility = 'public' | 'private';

export interface Conversation {
  visibility: Visibility;
  owner_subject: string | null;
  id: string;
  name: string | null;
  members: string[];
}

export interface ChatMessage {
  id: string;
  author_subject: string;
  created_at_ms: number;
  body: string;
  /** Of a reply: the message it answers. */
  parent_id?: string | null;
  /** Of a message with a thread: how many replies, and when the last one came. */
  reply_count?: number;
  last_reply_at_ms?: number | null;
  /** The emojis put on the message, each with who put it, in the order they were first put. */
  reactions?: Reaction[];
}

export interface Reaction {
  emoji: string;
  subjects: string[];
}

/** A conversation with messages the person has not read, and how many of them name them. */
export interface Unread {
  conversation_id: string;
  unread: number;
  mentions: number;
}

/** What a message brought the person: a mention of them, or a message in a direct conversation. */
export interface TimuNotification {
  id: string;
  kind: 'mention' | 'reply' | 'direct';
  conversation_id: string;
  conversation_kind: 'direct' | 'channel';
  name: string | null;
  message_id: string;
  /** Of a reply: the message its thread answers, where to open it. */
  thread_id: string | null;
  author_subject: string;
  /** The start of the message. */
  body: string;
  created_at_ms: number;
  read: boolean;
}

export interface TimuApi {
  list(before?: string): Promise<Conversation[]>;
  discover(before?: string): Promise<{ id: string; name: string }[]>;
  joinChannel(id: string): Promise<Conversation>;
  createChannel(name: string, visibility: Visibility, members: string[]): Promise<Conversation>;
  manageChannel(id: string, visibility: Visibility | undefined, members: string[]): Promise<Conversation>;
  /** The conversation of exactly these people (and the person): opened again if it exists. */
  openDirect(members: string[]): Promise<Conversation>;
  history(id: string, before?: string): Promise<ChatMessage[]>;
  /** `mentions`: the members the text names with @, who are notified. */
  send(id: string, body: string, mentions?: string[], parentId?: string): Promise<ChatMessage>;
  /** A thread: the message, then its replies, oldest first. */
  replies(id: string, root: string): Promise<ChatMessage[]>;
  /** The thread was seen: its notifications are read. */
  readThread(id: string, root: string): Promise<void>;
  /** Puts an emoji on a message, or takes the person's off. */
  react(id: string, messageId: string, emoji: string, active: boolean): Promise<void>;
  /** Everything up to this message is read. */
  markRead(id: string, messageId: string): Promise<void>;
  unread(): Promise<Unread[]>;
  notifications(): Promise<TimuNotification[]>;
  /** Those notifications are read; all of them without ids. */
  readNotifications(ids?: string[]): Promise<void>;
}

export const PAGE_SIZE = 50;

export function nextPage(rows: { id: string }[]) {
  return rows.length === PAGE_SIZE ? rows.at(-1)?.id : undefined;
}

export function createTimuApi(authFetch: (url: string, init?: RequestInit) => Promise<Response>): TimuApi {
  async function request<T>(path: string, data?: object, method = 'POST'): Promise<T> {
    const response = await authFetch(
      `/timu/conversations${path}`,
      data && {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      },
    );
    if (!response.ok) throw new Error(`Timu ${response.status}`);
    return response.status === 204 ? (undefined as T) : response.json();
  }
  async function fetchJson<T>(url: string): Promise<T> {
    const response = await authFetch(url);
    if (!response.ok) throw new Error(`Timu ${response.status}`);
    return response.json();
  }
  const cursor = (before?: string) => (before ? `?before=${encodeURIComponent(before)}` : '');
  const messages = (id: string) => `/${encodeURIComponent(id)}/messages`;
  return {
    list: (before) => request(cursor(before)),
    discover: (before) => request(`/public${cursor(before)}`),
    joinChannel: (id) => request(`/${encodeURIComponent(id)}/join`, {}),
    createChannel: (name, visibility, members) => request('', { kind: 'channel', name, visibility, members }),
    manageChannel: (id, visibility, members) =>
      request(`/${encodeURIComponent(id)}`, { visibility, add_members: members }, 'PATCH'),
    openDirect: (members) => request('', { kind: 'direct', members }),
    history: (id, before) => request(messages(id) + cursor(before)),
    send: (id, body, mentions = [], parentId) =>
      request(messages(id), { body, mentions, ...(parentId ? { parent_id: parentId } : {}) }),
    replies: (id, root) => request(`${messages(id)}/${encodeURIComponent(root)}/replies`),
    readThread: (id, root) => request(`${messages(id)}/${encodeURIComponent(root)}/read`, {}),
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
      if (!response.ok) throw new Error(`Timu ${response.status}`);
    },
  };
}
