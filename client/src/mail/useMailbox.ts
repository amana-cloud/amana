import { useCallback, useEffect, useRef, useState } from 'react';
import type { Email, Label } from '../types';
import { diff } from './diff';
import type { Change, Mailbox, MailSource } from './source';

/** "Delete forever" waits this long, so its "Undo" can still bring the message back. */
const DESTROY_DELAY = 10_000;

const byId = (emails: Email[]) => new Map(emails.map((e) => [e.id, e]));

/**
 * Local mailbox state kept in sync with the source. The app edits `emails`
 * freely (and undoes by restoring a snapshot); every edit is diffed against
 * the last server state and pushed. Server changes reload the list.
 */
/** `failed` lists the local edits the server refused (empty when a reload failed). */
export type MailboxError = (error: unknown, failed: Change[]) => void;

export function useMailbox(source: MailSource, initial: Mailbox, onError: MailboxError) {
  const [emails, setEmails] = useState(initial.emails);
  const [labels, setLabels] = useState(initial.labels);
  /** The person's mailboxes, with the others' unread counts, as of the last load. */
  const [accounts, setAccounts] = useState(initial.accounts);
  /** See Mailbox.generation: lists load again when it changes. */
  const [generation, setGeneration] = useState(initial.generation);
  /** Bumped each time the server state is read again: what depends on it (badges) follows. */
  const [version, setVersion] = useState(0);
  /** Last state the server is known to have (optimistically including pushed changes). */
  const server = useRef(byId(initial.emails));
  /** Permanent deletions not sent yet: their timer, by message id. */
  const pendingDestroy = useRef(new Map<string, number>());
  const errorRef = useRef(onError);
  errorRef.current = onError;

  const refresh = useCallback(async () => {
    try {
      const box = await source.load();
      // Messages about to be deleted stay hidden.
      const emails = box.emails.filter((e) => !pendingDestroy.current.has(e.id));
      server.current = byId(emails);
      setEmails(emails);
      setLabels(box.labels);
      setAccounts(box.accounts);
      setGeneration(box.generation);
      setVersion((v) => v + 1);
    } catch (error) {
      errorRef.current(error, []);
    }
  }, [source]);

  // Closing the page sends the deletions still waiting for their "Undo" delay.
  useEffect(() => {
    const flush = () => {
      const ids = [...pendingDestroy.current.keys()];
      if (ids.length === 0) return;
      for (const timer of pendingDestroy.current.values()) window.clearTimeout(timer);
      pendingDestroy.current.clear();
      source.push(
        ids.map((id) => ({ type: 'destroy', id })),
        { keepalive: true },
      );
    };
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [source]);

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

  // Push local edits.
  useEffect(() => {
    const changes = diff(server.current, emails).filter((change) => {
      if (change.type === 'destroy') {
        const email = server.current.get(change.id);
        // Drafts are replaced or discarded without undo: delete them right away.
        if (email?.folder === 'drafts') return true;
        const timer = window.setTimeout(() => {
          pendingDestroy.current.delete(change.id);
          source.push([change]).catch((error) => errorRef.current(error, [change]));
        }, DESTROY_DELAY);
        pendingDestroy.current.set(change.id, timer);
        return false;
      }
      // Undoing a deletion before it was sent: just cancel it.
      if (change.type === 'create' && pendingDestroy.current.has(change.email.id)) {
        window.clearTimeout(pendingDestroy.current.get(change.email.id));
        pendingDestroy.current.delete(change.email.id);
        return false;
      }
      return true;
    });
    server.current = byId(emails);
    if (changes.length === 0) return;

    source
      .push(changes)
      // Created messages get their server id (and sent ones their place in "Sent") on reload.
      .then(() => {
        if (changes.some((c) => c.type === 'create')) return refresh();
      })
      .catch((error) => {
        errorRef.current(error, changes);
        refresh();
      });
  }, [emails, source, refresh]);

  /** Keep the previous draft until its replacement or submission is accepted. */
  const persistDraft = async (previousId: string | undefined, message: Email | null) => {
    if (!message && !previousId) return true;
    if (message) await source.push([{ type: 'create', email: message }]);
    try {
      if (previousId) await source.push([{ type: 'destroy', id: previousId }]);
      return true;
    } catch (error) {
      if (!message) throw error;
      // The new message already exists. Report the cleanup failure without retrying submission.
      errorRef.current(error, []);
      return false;
    } finally {
      await refresh();
    }
  };

  /** Adds messages loaded by a list page, as the server has them. */
  const merge = useCallback((loaded: Email[]) => {
    const kept = loaded.filter((e) => !pendingDestroy.current.has(e.id));
    if (kept.length === 0) return;
    // Known to the server: not local edits to push.
    for (const email of kept) server.current.set(email.id, email);
    setEmails((list) => {
      const next = new Map(list.map((e) => [e.id, e]));
      for (const email of kept) next.set(email.id, email);
      return [...next.values()];
    });
  }, []);

  /** Texts already read: a message's content never changes (an edited draft is a new message). */
  const textCache = useRef(new Map<string, string>());

  /** Whole texts of messages, by id: known locally, cached, or read from the source in one go. */
  const texts = useCallback(
    async (messages: Email[]): Promise<Record<string, string>> => {
      const cache = textCache.current;
      const missing = messages.filter((m) => m.body === undefined && !cache.has(m.id)).map((m) => m.id);
      if (missing.length > 0) {
        for (const [id, text] of Object.entries(await source.texts(missing))) cache.set(id, text);
      }
      return Object.fromEntries(
        messages.map((m) => {
          const text = m.body ?? cache.get(m.id);
          // Gone from the server meanwhile: said, rather than shown empty.
          if (text === undefined) throw new Error(`No text for message ${m.id}`);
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

  return { emails, setEmails, labels, accounts, createLabel, texts, merge, generation, version, persistDraft };
}
