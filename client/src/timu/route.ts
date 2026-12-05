/** A conversation or one of its reply threads, including when opened from a notification. */
export function chatPath(id: string, thread?: string | null) {
  const room = `/chat/${encodeURIComponent(id)}`;
  return thread ? `${room}/thread/${encodeURIComponent(thread)}` : room;
}
