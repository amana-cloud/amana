import { useCallback, useEffect, useRef, useState } from 'react';
import type { Email, Label } from '../types';
import { diff } from './diff';
import { type Change, type Mailbox, type MailSource, PartlyRefusedError, UnavailableError } from './source';

/** "Delete forever" waits this long, so its "Undo" can still bring the message back. */
export const DESTROY_DELAY = 10_000;

/** Tries of a change the server can't take for now, before it is given up: about a minute in all. */
const MAX_TRIES = 6;
/** The wait before trying again: a second, doubling each time, at most 30 s. */
const retryDelay = (tries: number) => Math.min(1000 * 2 ** (tries - 1), 30_000);
/** Offline, a change waits for the network to come back; looked at again this often anyway. */
const OFFLINE_CHECK = 30_000;

const byId = (emails: Email[]) => new Map(emails.map((e) => [e.id, e]));

/**
 * What requests sent as the page closes may carry in all (keepalive): browsers allow 64 KiB, some
 * room is left for the requests' own fields.
 */
const KEEPALIVE_BUDGET = 56_000;
/** Changes per request sent as the page closes. */
const KEEPALIVE_PART = 400;

/** Its size in a request, roughly: what the keepalive budget counts. */
const sizeOf = (change: Change) =>
  change.type === 'destroy' ? change.id.length + 4 : JSON.stringify([change.email.id, change.email.labels]).length + 80;

/**
 * Deletions for good waiting for their "Undo" delay, kept in the browser until the server has
 * them: a page closed meanwhile sends them as it closes, but may not manage, so the next visit
 * sends them again (a message already gone is no harm).
 */
const destroysKey = (accountId: string) => `amana-pending-destroy:${accountId}`;

function storedDestroys(accountId: string): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(destroysKey(accountId)) ?? '[]');
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function storeDestroys(accountId: string, ids: Set<string>) {
  try {
    if (ids.size === 0) {
      localStorage.removeItem(destroysKey(accountId));
    } else {
      localStorage.setItem(destroysKey(accountId), JSON.stringify([...ids]));
    }
  } catch {
    // Not kept: sent as the page closes, as best it can.
  }
}

/** Local edits sent together, not acknowledged by the server yet. */
interface Pending {
  changes: Change[];
  tries: number;
}

const idOf = (change: Change) => (change.type === 'destroy' ? change.id : change.email.id);

/**
 * Local mailbox state kept in sync with the source. The app edits `emails`
 * freely (and undoes by reverting its edits); every edit is diffed against
 * the last server state and queued. The queue is sent in order, and a change
 * the server can't take for now is tried again: it is only dropped when the
 * server refuses it, or after its last try, and the person is told. Server
 * changes reload the list.
 */
/** `failed` lists the local edits the server refused (empty when a reload failed). */
export type MailboxError = (error: unknown, failed: Change[]) => void;

export function useMailbox(source: MailSource, initial: Mailbox, onError: MailboxError) {
  const { accountId } = initial;
  /** Deletions left by the last visit: hidden at once, sent again below. */
  const [leftover] = useState(() => new Set(storedDestroys(accountId)));
  const [emails, setEmails] = useState(() => initial.emails.filter((e) => !leftover.has(e.id)));
  const [labels, setLabels] = useState(initial.labels);
  /** The person's mailboxes, with the others' unread counts, as of the last load. */
  const [accounts, setAccounts] = useState(initial.accounts);
  /** See Mailbox.generation: lists load again when it changes. */
  const [generation, setGeneration] = useState(initial.generation);
  /** Bumped each time the server state is read again: what depends on it (badges) follows. */
  const [version, setVersion] = useState(0);
  /** Last state the server is known to have, the queued changes included (they will be). */
  const server = useRef(byId(initial.emails.filter((e) => !leftover.has(e.id))));
  /** Permanent deletions not sent yet: their timer, by message id (none for those left by the last visit). */
  const pendingDestroy = useRef(new Map<string, number | undefined>([...leftover].map((id) => [id, undefined])));
  /** Deletions for good not acknowledged yet, as kept in the browser. */
  const unsentDestroys = useRef(new Set(leftover));
  const keepDestroys = useCallback(() => storeDestroys(accountId, unsentDestroys.current), [accountId]);
  /** Changes not acknowledged yet, oldest first: the first is the one being sent. */
  const queue = useRef<Pending[]>([]);
  const sending = useRef(false);
  const retryTimer = useRef<number | undefined>(undefined);
  /**
   * Orders refreshes and acknowledged changes: a refresh started before a change was acknowledged
   * may have read the server before it, and must not take it back on screen.
   */
  const clock = useRef(0);
  /** When the last refresh started: only its result is shown, those started before it are dropped. */
  const lastRefresh = useRef(0);
  /** When the last change of each message was acknowledged, on the clock. */
  const written = useRef(new Map<string, number>());
  /**
   * A refresh kept the local copy of messages with a change on its way, setting the server's aside:
   * what another client changed in them meanwhile is read again once the changes are acknowledged.
   */
  const setAside = useRef(false);
  const errorRef = useRef(onError);
  errorRef.current = onError;

  const refresh = useCallback(async () => {
    const started = ++clock.current;
    lastRefresh.current = started;
    try {
      const box = await source.load();
      // Another refresh started meanwhile: its result is the newer one.
      if (started !== lastRefresh.current) {
        return;
      }
      // Messages about to be deleted stay hidden.
      const loaded = box.emails.filter((e) => !pendingDestroy.current.has(e.id));
      // Messages with a change on its way keep it (the server doesn't have it yet), as do those
      // whose change was acknowledged after this refresh started (it may have read them before).
      const waiting = new Set(queue.current.flatMap((p) => p.changes.map(idOf)));
      for (const [id, at] of written.current) {
        if (at > started) {
          waiting.add(id);
        } else {
          written.current.delete(id);
        }
      }
      const next = byId(loaded);
      if ([...waiting].some((id) => next.has(id))) {
        setAside.current = true;
      }
      for (const id of waiting) {
        const sent = server.current.get(id);
        if (sent) {
          next.set(id, sent);
        } else {
          next.delete(id);
        }
      }
      server.current = next;
      setEmails((local) => {
        if (waiting.size === 0) {
          return loaded;
        }
        const mine = byId(local.filter((e) => waiting.has(e.id)));
        const kept = loaded.filter((e) => !waiting.has(e.id) || mine.has(e.id)).map((e) => mine.get(e.id) ?? e);
        const present = new Set(kept.map((e) => e.id));
        return [...kept, ...[...mine.values()].filter((e) => !present.has(e.id))];
      });
      setLabels(box.labels);
      setAccounts(box.accounts);
      setGeneration(box.generation);
      setVersion((v) => v + 1);
      // Read before changes it could not show were acknowledged, and none left to send: read again.
      if (setAside.current && waiting.size > 0 && queue.current.length === 0 && !sending.current) {
        setAside.current = false;
        window.setTimeout(() => refreshRef.current());
      }
    } catch (error) {
      errorRef.current(error, []);
    }
  }, [source]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  /** Deletions the server answered for: no longer kept to send again. */
  const settleDestroys = useCallback(
    (changes: Change[]) => {
      let settled = false;
      for (const change of changes) {
        if (change.type === 'destroy') {
          settled = unsentDestroys.current.delete(change.id) || settled;
        }
      }
      if (settled) {
        keepDestroys();
      }
    },
    [keepDestroys],
  );

  /** Sends the queue, in order, until it is empty or the server can't take its first change for now. */
  const send = useCallback(async () => {
    if (sending.current) {
      return;
    }
    sending.current = true;
    window.clearTimeout(retryTimer.current);
    try {
      while (queue.current.length > 0) {
        const pending = queue.current[0];
        pending.tries++;
        try {
          await source.push(pending.changes);
        } catch (error) {
          if (error instanceof UnavailableError) {
            // Offline: it waits for the network, without using up its tries.
            if (!navigator.onLine) {
              pending.tries--;
              retryTimer.current = window.setTimeout(send, OFFLINE_CHECK);
              return;
            }
            if (pending.tries < MAX_TRIES) {
              retryTimer.current = window.setTimeout(send, error.retryAfter ?? retryDelay(pending.tries));
              return;
            }
          }
          // Refused, or out of tries: dropped, the person told, and the server's state shown again.
          // When only some messages were refused, the others went through.
          queue.current.shift();
          settleDestroys(pending.changes);
          const refused = error instanceof PartlyRefusedError ? new Set(error.ids) : null;
          const failed = refused ? pending.changes.filter((c) => refused.has(idOf(c))) : pending.changes;
          const at = ++clock.current;
          for (const change of pending.changes) {
            if (!failed.includes(change)) {
              written.current.set(idOf(change), at);
            }
          }
          errorRef.current(error, failed);
          refresh();
          continue;
        }
        queue.current.shift();
        settleDestroys(pending.changes);
        const at = ++clock.current;
        for (const change of pending.changes) {
          written.current.set(idOf(change), at);
        }
        // Created messages get their server id (and sent ones their place in "Sent") on reload.
        if (pending.changes.some((c) => c.type === 'create')) {
          refresh();
        }
      }
      // Everything acknowledged: what a refresh set aside meanwhile is read again.
      if (setAside.current) {
        setAside.current = false;
        refresh();
      }
    } finally {
      sending.current = false;
    }
  }, [source, refresh, settleDestroys]);

  const enqueue = useCallback(
    (changes: Change[]) => {
      queue.current.push({ changes, tries: 0 });
      send();
    },
    [send],
  );

  // Back online: what waits is sent right away.
  useEffect(() => {
    const resume = () => send();
    window.addEventListener('online', resume);
    return () => window.removeEventListener('online', resume);
  }, [send]);

  // The deletions the last visit could not send: sent now.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on opening.
  useEffect(() => {
    if (leftover.size === 0) {
      return;
    }
    enqueue([...leftover].map((id): Change => ({ type: 'destroy', id })));
  }, []);

  // Closing the page sends what is still waiting: the queue, and the deletions still in their
  // "Undo" delay. Within what the browser lets such requests carry, by parts: the deletions are
  // kept in the browser anyway, for the next visit.
  useEffect(() => {
    const flush = () => {
      const ids = [...pendingDestroy.current.keys()];
      for (const timer of pendingDestroy.current.values()) {
        window.clearTimeout(timer);
      }
      pendingDestroy.current.clear();
      // Created messages are left out: sent twice, they would be there twice.
      const waiting = queue.current.flatMap((p) => p.changes).filter((c) => c.type !== 'create');
      const changes: Change[] = [...waiting, ...ids.map((id): Change => ({ type: 'destroy', id }))];
      let budget = KEEPALIVE_BUDGET;
      let part: Change[] = [];
      const send = () => {
        if (part.length > 0) {
          source.push(part, { keepalive: true }).catch(() => {});
        }
        part = [];
      };
      for (const change of changes) {
        const size = sizeOf(change);
        if (size > budget) {
          break;
        }
        budget -= size;
        part.push(change);
        if (part.length === KEEPALIVE_PART) {
          send();
        }
      }
      send();
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [source]);

  // Back online, or back to the tab: what changed meanwhile may not have been told (the push was
  // down, or the browser held it back), so the server state is read again.
  useEffect(() => {
    const catchUp = () => {
      if (document.visibilityState === 'visible') {
        refresh();
      }
    };
    window.addEventListener('online', catchUp);
    document.addEventListener('visibilitychange', catchUp);
    return () => {
      window.removeEventListener('online', catchUp);
      document.removeEventListener('visibilitychange', catchUp);
    };
  }, [refresh]);

  // Server changes (new mail, other clients, our own pushes) reload the list, batched.
  useEffect(() => {
    let timer: number | undefined;
    const unsubscribe = source.subscribe(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, 300);
    });
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [source, refresh]);

  // Queue local edits.
  useEffect(() => {
    const changes = diff(server.current, emails).filter((change) => {
      if (change.type === 'destroy') {
        const email = server.current.get(change.id);
        // Drafts are replaced or discarded without undo: delete them right away.
        if (email?.folder === 'drafts') {
          return true;
        }
        const timer = window.setTimeout(() => {
          pendingDestroy.current.delete(change.id);
          enqueue([change]);
        }, DESTROY_DELAY);
        pendingDestroy.current.set(change.id, timer);
        unsentDestroys.current.add(change.id);
        keepDestroys();
        return false;
      }
      // Undoing a deletion before it was sent: just cancel it.
      if (change.type === 'create' && pendingDestroy.current.has(change.email.id)) {
        window.clearTimeout(pendingDestroy.current.get(change.email.id));
        pendingDestroy.current.delete(change.email.id);
        unsentDestroys.current.delete(change.email.id);
        keepDestroys();
        return false;
      }
      return true;
    });
    server.current = byId(emails);
    if (changes.length > 0) {
      enqueue(changes);
    }
  }, [emails, enqueue, keepDestroys]);

  /**
   * Keep the previous draft until its replacement or submission is accepted. Resolves with the new
   * message's server id, and whether the previous one is gone too.
   */
  const persistDraft = async (
    previousId: string | undefined,
    message: Email | null,
  ): Promise<{ id: string | null; complete: boolean }> => {
    if (!message && !previousId) {
      return { id: null, complete: true };
    }
    const id = message ? ((await source.push([{ type: 'create', email: message }]))[message.id] ?? message.id) : null;
    try {
      if (previousId) {
        await source.push([{ type: 'destroy', id: previousId }]);
      }
      return { id, complete: true };
    } catch (error) {
      if (!message) {
        throw error;
      }
      // The new message already exists. Report the cleanup failure without retrying submission.
      errorRef.current(error, []);
      return { id, complete: false };
    } finally {
      await refresh();
    }
  };

  /**
   * Adds messages loaded by a list page, as the server has them. Only those not known yet: a
   * message already here is kept current by the refreshes, and may carry a local edit the page,
   * read before it, doesn't have.
   */
  const merge = useCallback((loaded: Email[]) => {
    const kept = loaded.filter((e) => !pendingDestroy.current.has(e.id) && !server.current.has(e.id));
    if (kept.length === 0) {
      return;
    }
    // Known to the server: not local edits to push.
    for (const email of kept) {
      server.current.set(email.id, email);
    }
    setEmails((list) => {
      const present = new Set(list.map((e) => e.id));
      const added = kept.filter((e) => !present.has(e.id));
      return added.length > 0 ? [...list, ...added] : list;
    });
  }, []);

  const emailsNow = useRef(emails);
  emailsNow.current = emails;

  /**
   * Forgets the messages of these conversations, but those `keep` wants (a whole conversation stays
   * when one of its messages is wanted) and those with a change on its way: memory for lists no
   * longer kept. The source forgets them too: no longer kept current, until a list loads them again.
   * Returns the ids of the messages forgotten.
   */
  const forget = useCallback(
    (threads: Set<string>, keep: (email: Email) => boolean) => {
      const thread = (e: Email) => e.threadId ?? e.id;
      const list = emailsNow.current;
      const waiting = new Set(queue.current.flatMap((p) => p.changes.map(idOf)));
      const wanted = new Set(list.filter((e) => !threads.has(thread(e)) || keep(e) || waiting.has(e.id)).map(thread));
      const gone = new Set(list.filter((e) => !wanted.has(thread(e))).map((e) => e.id));
      if (gone.size === 0) {
        return gone;
      }
      for (const id of gone) {
        server.current.delete(id);
      }
      source.forget?.([...gone]);
      setEmails((current) => current.filter((e) => !gone.has(e.id)));
      return gone;
    },
    [source],
  );

  /** Texts already read: a message's content never changes (an edited draft is a new message). */
  const textCache = useRef(new Map<string, string>());

  /** Whole texts of messages, by id: known locally, cached, or read from the source in one go. */
  const texts = useCallback(
    async (messages: Email[]): Promise<Record<string, string>> => {
      const cache = textCache.current;
      const missing = messages.filter((m) => m.body === undefined && !cache.has(m.id)).map((m) => m.id);
      if (missing.length > 0) {
        for (const [id, text] of Object.entries(await source.texts(missing))) {
          cache.set(id, text);
        }
      }
      return Object.fromEntries(
        messages.map((m) => {
          const text = m.body ?? cache.get(m.id);
          // Gone from the server meanwhile: said, rather than shown empty.
          if (text === undefined) {
            throw new Error(`No text for message ${m.id}`);
          }
          return [m.id, text];
        }),
      );
    },
    [source],
  );

  const createLabel = useCallback(
    async (name: string, hue: number): Promise<Label> => {
      const label = await source.createLabel(name, hue);
      setLabels((list) => [...list, label]);
      return label;
    },
    [source],
  );

  /** Whether local edits are on their way to the server: what it counts now may not include them. */
  const sending_ = useCallback(() => queue.current.length > 0, []);

  return {
    emails,
    setEmails,
    labels,
    accounts,
    createLabel,
    texts,
    merge,
    forget,
    generation,
    version,
    persistDraft,
    sending: sending_,
  };
}
