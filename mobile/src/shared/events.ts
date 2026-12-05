/** The server is asked to ping this often, so a stream silent for twice as long is known dead. */
const PING_SECONDS = 30;
/** What a stream may hold before it is opened again: XMLHttpRequest keeps all it received. */
const MAX_TEXT = 1_000_000;

/**
 * Server-sent events (RFC 8620 §7.3) read with XMLHttpRequest: EventSource can't send a token,
 * and fetch doesn't stream on Android and iOS, where XMLHttpRequest hands over the text as it
 * arrives. Calls `onEvent` with each event's name and data. The connection is watched and opened
 * again after a failure, waiting longer each time; `onReconnect` is called once it is back, as
 * changes made while it was down were never told. Returns how to stop.
 */
export function watchEvents(
  url: string,
  authorization: () => Promise<string>,
  onEvent: (name: string, data: string) => void,
  onReconnect: () => void,
): () => void {
  let stopped = false;
  let current: XMLHttpRequest | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let connectedBefore = false;

  const schedule = () => {
    if (stopped) {
      return;
    }
    failures++;
    // A second, doubling up to a minute, with some jitter.
    const delay = Math.min(1000 * 2 ** (failures - 1), 60_000) + Math.random() * 1000;
    retry = setTimeout(connect, delay);
  };

  async function connect() {
    retry = undefined;
    let token: string;
    try {
      token = await authorization();
    } catch {
      return schedule();
    }
    if (stopped) {
      return;
    }
    const xhr = new XMLHttpRequest();
    current = xhr;
    let read = 0;
    let buffer = '';
    let open = false;
    const watch = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => xhr.abort(), 2 * PING_SECONDS * 1000 + 5000);
    };
    const opened = () => {
      if (open || xhr.status !== 200) {
        return;
      }
      open = true;
      failures = 0;
      if (connectedBefore) {
        onReconnect();
      }
      connectedBefore = true;
    };
    xhr.onreadystatechange = () => {
      if (xhr.readyState >= 2) {
        opened();
      }
    };
    xhr.onprogress = () => {
      // Anything, a ping included, shows the stream is alive.
      watch();
      opened();
      const text = xhr.responseText;
      buffer += text.slice(read).replaceAll('\r', '');
      read = text.length;
      let end = buffer.indexOf('\n\n');
      while (end !== -1) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        end = buffer.indexOf('\n\n');
        const name = /^event:\s*(.*)$/m.exec(block)?.[1].trim() ?? 'message';
        const data = [...block.matchAll(/^data:\s?(.*)$/gm)].map((m) => m[1]).join('\n');
        onEvent(name, data);
      }
      if (read > MAX_TEXT) {
        xhr.abort();
      }
    };
    xhr.onloadend = () => {
      clearTimeout(watchdog);
      if (current === xhr) {
        current = null;
      }
      // A stream that worked a while and ended comes back at once; a refused one waits.
      if (open) {
        failures = 0;
      }
      schedule();
    };
    xhr.open('GET', url.replace('{types}', '*').replace('{closeafter}', 'no').replace('{ping}', String(PING_SECONDS)));
    xhr.setRequestHeader('authorization', token);
    xhr.setRequestHeader('accept', 'text/event-stream');
    watch();
    xhr.send();
  }
  void connect();

  return () => {
    stopped = true;
    clearTimeout(retry);
    clearTimeout(watchdog);
    current?.abort();
  };
}
