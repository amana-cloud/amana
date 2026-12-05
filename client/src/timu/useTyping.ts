import { useEffect, useRef, useState } from 'react';
import type { TimuApi } from './api';

export function useTyping(api: TimuApi, id: string, thread?: string, me?: string) {
  const [typing, setTyping] = useState<string[]>([]);
  useEffect(() => {
    const expiry = new Map<string, number>();
    const forget = (subject: string) => {
      clearTimeout(expiry.get(subject));
      expiry.delete(subject);
      setTyping([...expiry.keys()]);
    };
    const unsubscribe = api.subscribe((event) => {
      if (event.kind !== 'typing' || event.conversation_id !== id || event.parent_id !== thread || event.typer === me) {
        return;
      }
      if (!event.active) {
        forget(event.typer);
        return;
      }
      clearTimeout(expiry.get(event.typer));
      expiry.set(
        event.typer,
        window.setTimeout(() => forget(event.typer), 6000),
      );
      setTyping([...expiry.keys()]);
    });
    return () => {
      unsubscribe();
      for (const timer of expiry.values()) {
        clearTimeout(timer);
      }
    };
  }, [api, id, thread, me]);

  const last = useRef(0);
  const idle = useRef<number | undefined>(undefined);
  const queue = useRef(Promise.resolve());
  const signal = (active: boolean) => {
    queue.current = queue.current.then(() => api.typing(id, active, thread)).catch(() => {});
  };
  const stop = () => {
    clearTimeout(idle.current);
    if (!last.current) {
      return;
    }
    last.current = 0;
    signal(false);
  };
  useEffect(
    () => () => {
      clearTimeout(idle.current);
      if (last.current) {
        last.current = 0;
        void queue.current.then(() => api.typing(id, false, thread)).catch(() => {});
      }
    },
    [api, id, thread],
  );
  const change = (text: string) => {
    if (!text.trim()) {
      stop();
      return;
    }
    if (Date.now() - last.current >= 2500) {
      last.current = Date.now();
      signal(true);
    }
    clearTimeout(idle.current);
    idle.current = window.setTimeout(stop, 3500);
  };
  return { typing, change, stop };
}
