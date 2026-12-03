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
  send(id: string, body: string): Promise<ChatMessage>;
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
    send: (id, body) => request(messages(id), { body }),
  };
}
