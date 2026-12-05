import { useEffect, useRef, useState } from 'react';
import { isEmptyDraft } from './compose';
import type { Draft, Email } from './types';

/** Pause in writing before the draft is saved, in ms. */
const AUTOSAVE_DELAY = 2000;

/**
 * Saves `message` in place of the version `previousId` (deleted once it is accepted); null only
 * deletes it. Resolves with the new message's server id, and whether the previous one is gone too.
 */
export type PersistDraft = (
  previousId: string | undefined,
  message: Email | null,
) => Promise<{ id: string | null; complete: boolean }>;

interface Options {
  persist: PersistDraft;
  /** `scheduled`: the time a message sent is held back until. */
  storeAs: (draft: Draft, folder: 'drafts' | 'sent', scheduled?: string) => Email;
  /** Shows a toast; resolves with its id. */
  notify: (text: string, undo?: () => void) => number;
  /** The toast's "Undo" no longer applies (it is too late). */
  expire: (toast: number) => void;
  /** A message has left (or is held by the server until its time). */
  onSent: (draft: Draft) => void;
  /** A save or a send the server refused (or the session ended). */
  onError: (error: unknown, folder: 'drafts' | 'sent') => void;
  texts: { draftSaved: string; draftDeleted: string; sent: string; scheduledFor: (at: string) => string };
}

/** The composer on screen: what it holds as last reported, and its version on the server. */
interface Open {
  key: number;
  value: Draft;
  /** The server's copy: once saved, or the draft it was opened from. */
  id: string | undefined;
  /** What the server has (or the composer opened with): nothing to save while it is the same. */
  saved: string | null;
}

/** What the composer is given to show. */
export interface Shown {
  key: number;
  draft: Draft;
  /** A message just begun: it gets the sender's signature. */
  fresh: boolean;
}

/** What makes two versions of a draft the same, for saving. */
function signature({ id: _, ...draft }: Draft): string {
  const attachments = draft.attachments.map(({ name, size, blobId }) => ({ name, size, blobId }));
  return JSON.stringify({ ...draft, attachments });
}

/** Holds something the server does not have yet. */
const changed = (entry: Open) => entry.saved !== signature(entry.value);

/**
 * The message being written, one at a time, kept on the server as a draft. Every step (opening
 * another, closing, sending, discarding) runs after the previous one: a draft is saved before the
 * composer shows something else, and comes back when the server refused it. Text is never dropped.
 */
export function useComposer(initial: Draft | undefined, options: Options) {
  const current = useRef(options);
  current.current = options;
  const [first] = useState<Shown | null>(() => (initial ? { key: Date.now(), draft: initial, fresh: false } : null));
  const [shown, setShown] = useState(first);
  const open = useRef<Open | null>(first && { key: first.key, value: first.draft, id: first.draft.id, saved: null });
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  /** Steps asked for and not done yet. */
  const busy = useRef(0);
  /** The next save while writing. */
  const timer = useRef<number | undefined>(undefined);
  /** Messages sent, waiting for their "Undo" delay to pass. */
  const waiting = useRef(0);

  /** Runs after everything asked before it. */
  const enqueue = (task: () => Promise<void>) => {
    busy.current++;
    const run = queue.current.then(task).finally(() => {
      busy.current--;
    });
    queue.current = run.catch((error) => console.error(error));
    return run;
  };

  // Leaving the page while what is written is not on the server yet asks first.
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (busy.current === 0 && waiting.current === 0 && !(open.current && changed(open.current))) {
        return;
      }
      event.preventDefault();
      // Older browsers ask only when a value is set.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  /** `dirty`: what it shows is not on the server (it was refused). */
  const show = (draft: Draft, { id = draft.id, dirty = false, fresh = false } = {}) => {
    const key = Date.now();
    open.current = { key, value: draft, id, saved: dirty ? '' : null };
    setShown({ key, draft: { ...draft, id }, fresh });
  };

  /** Takes the open composer off the screen, for what comes next to keep or send its draft. */
  const take = (): Open | null => {
    const entry = open.current;
    window.clearTimeout(timer.current);
    open.current = null;
    setShown(null);
    return entry;
  };

  /** Saves the draft as it is now, in place of its previous version. */
  const store = async (entry: Open) => {
    const { value } = entry;
    const { persist, storeAs } = current.current;
    const { id } = await persist(entry.id, isEmptyDraft(value) ? null : storeAs(value, 'drafts'));
    entry.id = id ?? undefined;
    entry.saved = signature(value);
  };

  /** Keeps a draft in Drafts (an empty one is deleted); false when the server refused it. */
  const putAway = async (entry: Open): Promise<boolean> => {
    const empty = isEmptyDraft(entry.value);
    try {
      if (empty ? entry.id : !entry.id || changed(entry)) {
        await store(entry);
      }
      if (!empty) {
        current.current.notify(current.current.texts.draftSaved);
      }
      return true;
    } catch (error) {
      current.current.onError(error, 'drafts');
      return false;
    }
  };

  /** Saves the draft while it is being written; a failure waits for the next change, or the close. */
  const autosave = (entry: Open) =>
    enqueue(async () => {
      // Closed, sent or saved meanwhile; a message not begun is not kept.
      if (open.current !== entry || !changed(entry) || (!entry.id && isEmptyDraft(entry.value))) {
        return;
      }
      try {
        await store(entry);
      } catch (error) {
        console.warn('Draft not saved yet', error);
      }
    });

  /** What the composer holds now: called on every change. A pause in writing saves it. */
  const report = (draft: Draft) => {
    const entry = open.current;
    if (!entry) {
      return;
    }
    entry.value = draft;
    if (entry.saved === null) {
      entry.saved = signature(draft);
    }
    window.clearTimeout(timer.current);
    if (changed(entry)) {
      timer.current = window.setTimeout(() => void autosave(entry), AUTOSAVE_DELAY);
    }
  };

  /**
   * Opens a draft, the one being written kept in Drafts first; it stays if that fails. `elsewhere`
   * takes the new draft instead (another mailbox). A draft without id is fresh unless told otherwise.
   */
  const compose = (
    draft: Draft,
    { elsewhere, fresh = !draft.id }: { elsewhere?: (draft: Draft) => void; fresh?: boolean } = {},
  ) =>
    enqueue(async () => {
      const entry = take();
      if (entry && !(await putAway(entry))) {
        return show(entry.value, { id: entry.id, dirty: true });
      }
      if (elsewhere) {
        elsewhere(draft);
      } else {
        show(draft, { fresh, dirty: !fresh && !draft.id });
      }
    });

  /** Runs `then` once the draft being written is kept in Drafts; not if that fails. */
  const leave = (then: () => void) =>
    enqueue(async () => {
      const entry = take();
      if (entry && !(await putAway(entry))) {
        return show(entry.value, { id: entry.id, dirty: true });
      }
      then();
    });

  const close = (draft: Draft) => {
    report(draft);
    return leave(() => {});
  };

  /** Saves the draft now, the composer staying open. */
  const save = (draft: Draft) => {
    report(draft);
    return enqueue(async () => {
      const entry = open.current;
      if (!entry) {
        return;
      }
      window.clearTimeout(timer.current);
      const { notify, onError, texts } = current.current;
      try {
        if (!entry.id || changed(entry)) {
          await store(entry);
        }
        notify(texts.draftSaved);
      } catch (error) {
        onError(error, 'drafts');
      }
    });
  };

  /** Shows a draft again (undone, or refused), the one being written kept in Drafts first. */
  const bringBack = async (entry: Open) => {
    const other = take();
    if (other && !(await putAway(other))) {
      return show(other.value, { id: other.id, dirty: true });
    }
    show(entry.value, { id: entry.id, dirty: changed(entry) });
  };

  /** Sends the message, in place of its draft; it comes back to the composer if the server refuses it. */
  const submit = async (entry: Open, announce: boolean, scheduled?: string) => {
    const { persist, storeAs, notify, onError, onSent, texts } = current.current;
    try {
      const { complete } = await persist(entry.id, storeAs(entry.value, 'sent', scheduled));
      onSent(entry.value);
      if (complete && announce) {
        notify(scheduled ? texts.scheduledFor(scheduled) : texts.sent);
      }
    } catch (error) {
      onError(error, 'sent');
      entry.saved = '';
      await bringBack(entry);
    }
  };

  /**
   * Sends the message after `delay` ms, during which the toast's "Undo" brings it back to the
   * composer. It waits in Drafts meanwhile: closing the page loses no text.
   */
  const send = (draft: Draft, delay = 0) => {
    report(draft);
    return enqueue(async () => {
      const entry = take();
      if (!entry) {
        return;
      }
      if (delay <= 0) {
        return submit(entry, true);
      }
      if (!entry.id || changed(entry)) {
        try {
          await store(entry);
        } catch (error) {
          // Sent all the same when the time comes; the error shows then if it lasts.
          console.warn('Draft not saved before sending', error);
        }
      }
      waiting.current++;
      let undone = false;
      const toast = current.current.notify(current.current.texts.sent, () => {
        if (undone) {
          return;
        }
        undone = true;
        window.clearTimeout(timeout);
        waiting.current--;
        void enqueue(() => bringBack(entry));
      });
      const timeout = window.setTimeout(() => {
        undone = true;
        current.current.expire(toast);
        void enqueue(() => submit(entry, false)).finally(() => {
          waiting.current--;
        });
      }, delay);
    });
  };

  /** Hands the message to the server, which sends it at `at` (ISO 8601). */
  const sendLater = (draft: Draft, at: string) => {
    report(draft);
    return enqueue(async () => {
      const entry = take();
      if (entry) {
        await submit(entry, true, at);
      }
    });
  };

  const discard = (draft: Draft) => {
    report(draft);
    return enqueue(async () => {
      const entry = take();
      if (!entry) {
        return;
      }
      const { persist, notify, onError, texts } = current.current;
      try {
        await persist(entry.id, null);
        // Gone from the server: "Undo" brings it back to the composer, which saves it again.
        entry.id = undefined;
        entry.saved = '';
        notify(texts.draftDeleted, () => void enqueue(() => bringBack(entry)));
      } catch (error) {
        onError(error, 'drafts');
        show(entry.value, { id: entry.id, dirty: true });
      }
    });
  };

  return { shown, report, compose, leave, close, save, send, sendLater, discard };
}
