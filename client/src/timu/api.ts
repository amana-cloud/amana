export interface Conversation {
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
  openDirect(member: string): Promise<Conversation>;
  history(id: string, before?: string): Promise<ChatMessage[]>;
  send(id: string, body: string): Promise<ChatMessage>;
}

export const PAGE_SIZE = 50;

export function nextPage(rows: { id: string }[]) {
  return rows.length === PAGE_SIZE ? rows.at(-1)?.id : undefined;
}

export function createTimuApi(authFetch: (url: string, init?: RequestInit) => Promise<Response>): TimuApi {
  async function request<T>(path: string, data?: object): Promise<T> {
    const response = await authFetch(
      `/timu/conversations${path}`,
      data && {
        method: 'POST',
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
    openDirect: (member) => request('', { kind: 'direct', members: [member] }),
    history: (id, before) => request(messages(id) + cursor(before)),
    send: (id, body) => request(messages(id), { body }),
  };
}
