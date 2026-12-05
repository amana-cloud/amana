import type { Dispatch, SetStateAction } from 'react';
import type { SenderRules } from '../categories';
import type { ConversationHandlers } from '../components/ConversationActions';
import type { I18n } from '../i18n';
import type { Forms, Messages } from '../i18n/fr';
import type { Conversation, Scope } from '../threads';
import type { Contact, Email, StorageFolder } from '../types';
import { type Edit, type EmailPatch, invertPatch, revert } from './diff';
import { AuthError, type ListQuery, type MailSource, PartlyRefusedError } from './source';
import { DESTROY_DELAY } from './useMailbox';

const messageIds = (c: Conversation) => new Set(c.messages.map((m) => m.id));

/** Where a message goes when its conversation moves: my own mail stays in "Sent" unless thrown away. */
function relocate(email: Email, folder: StorageFolder, fromMe: boolean): Email {
  // Personal takes my own messages and drafts too: none may stay behind in a folder others can open.
  if (email.folder === 'drafts') {
    return folder === 'personal' ? { ...email, folder, labels: [] } : email;
  }
  const target = fromMe && folder !== 'trash' && folder !== 'personal' ? 'sent' : folder;
  if (target === 'personal') {
    return { ...email, folder: target, labels: [] };
  }
  return email.folder === target ? email : { ...email, folder: target };
}

/** Folders a list can be every conversation of: the server changes them all with one folder patch. */
const SINGLE_FOLDERS: StorageFolder[] = ['inbox', 'archive', 'personal', 'spam', 'trash', 'sent'];

export interface ActionContext {
  source: MailSource;
  emails: Email[];
  setEmails: Dispatch<SetStateAction<Email[]>>;
  /** The row a message belongs to: its conversation, or itself. */
  row: (email: Email) => string;
  /** The rows the list shows, in order. */
  conversations: Conversation[];
  scope: Scope;
  selectedId: string | null;
  setSelectedId: (id: string | null) => void;
  checked: Set<string>;
  setChecked: Dispatch<SetStateAction<Set<string>>>;
  /** The checked rows that are shown: what a check of the whole list starts from. */
  visibleChecked: Set<string>;
  /** "Every conversation" of the list chosen, by its key; null when not. */
  setEveryIn: (key: string | null) => void;
  /** Every result of a search is chosen: rows are checked among them. */
  everySearch: boolean;
  /** The list shown, and how many rows the server counts in it. */
  listQuery: ListQuery;
  listTotal: number;
  isMine: (contact: Contact) => boolean;
  senderRules: SenderRules;
  setSenderRules: Dispatch<SetStateAction<SenderRules>>;
  /** The mailbox open is the person's own: it has a personal folder. */
  personal: boolean;
  onCreateLabel: (targets?: Conversation[]) => void;
  notify: (text: string, undo?: () => void) => void;
  /** Closes the toast. */
  dismiss: () => void;
  onSignOut: (expired?: boolean) => void;
  t: Messages;
  plural: I18n['plural'];
}

/**
 * What can be done to conversations (all actions take a list: one conversation or a selection), done
 * at once in the list and undone from the toast. With every conversation of a folder chosen, also by
 * the server on those not loaded.
 */
export function conversationActions(context: ActionContext) {
  const { emails, setEmails, row, conversations, scope, selectedId, setSelectedId, checked, setChecked } = context;
  const { setEveryIn, notify, t, plural, source } = context;

  /**
   * Applies a per-conversation change to every message of those conversations. Returns what it
   * changed, as the list was shown: what an "Undo" takes back.
   */
  const updateConversations = (
    targets: Conversation[],
    change: (conversation: Conversation) => (email: Email) => Email | null,
  ): Edit[] => {
    const changes = new Map(targets.map((c) => [c.id, change(c)]));
    const edits = emails.flatMap((email) => {
      const apply = changes.get(row(email));
      const after = apply ? apply(email) : email;
      return after === email ? [] : [{ before: email, after }];
    });
    setEmails((list) =>
      list.flatMap((email) => {
        const apply = changes.get(row(email));
        if (!apply) {
          return [email];
        }
        const next = apply(email);
        return next ? [next] : [];
      }),
    );
    return edits;
  };

  const open = (id: string) => {
    setSelectedId(id);
    setEmails((list) => list.map((e) => (!e.read && row(e) === id ? { ...e, read: true } : e)));
  };

  /** Opens the first conversation after the open one that is not being removed (or before it). */
  const openNeighbour = (removed: Set<string>) => {
    const index = conversations.findIndex((c) => c.id === selectedId);
    const keep = (c: Conversation) => !removed.has(c.id);
    const next = conversations.slice(index + 1).find(keep) ?? conversations.slice(0, index).findLast(keep);
    if (next) {
      open(next.id);
    } else {
      setSelectedId(null);
    }
  };

  /** Toast whose "Undo" runs `restore` and puts selection back as it was. */
  const notifyUndo = (text: string, restore: () => void) => {
    const previous = { selectedId, checked };
    notify(text, () => {
      restore();
      setSelectedId(previous.selectedId);
      setChecked(previous.checked);
      context.dismiss();
    });
  };

  /** A change that takes conversations out of the list, with "Undo". Returns what it changed. */
  const withUndo = (
    targets: Conversation[],
    text: Forms,
    change: (conversation: Conversation) => (email: Email) => Email | null,
  ): Edit[] => {
    if (targets.length === 0) {
      return [];
    }
    setEveryIn(null);
    const ids = new Set(targets.map((c) => c.id));
    if (selectedId && ids.has(selectedId)) {
      openNeighbour(ids);
    }
    setChecked(new Set());
    const edits = updateConversations(targets, change);
    // Only what this change did is taken back: mail received since, and what another client
    // changed meanwhile (a star, a label), stay.
    notifyUndo(plural(targets.length, text), () => setEmails((list) => revert(list, edits)));
    return edits;
  };

  const trash = (targets: Conversation[]): Edit[] => {
    if (scope === 'trash') {
      return withUndo(targets, t.deletedForever, (c) => {
        const shown = messageIds(c);
        return (e) => (shown.has(e.id) ? null : e);
      });
    }
    return withUndo(targets, t.trashed, (c) => {
      const shown = messageIds(c);
      return (e) => (shown.has(e.id) ? { ...e, folder: 'trash' } : e);
    });
  };

  const moved: Record<Exclude<StorageFolder, 'drafts' | 'sent' | 'trash'>, Forms> = {
    inbox: t.movedToInbox,
    archive: t.archived,
    personal: t.movedToPersonal,
    spam: t.movedToSpam,
  };

  const move = (targets: Conversation[], folder: StorageFolder): Edit[] => {
    if (folder === 'trash') {
      return trash(targets);
    }
    if (folder === 'drafts' || folder === 'sent') {
      return [];
    }
    return withUndo(targets, moved[folder], (c) => {
      const shown = messageIds(c);
      return (e) => (shown.has(e.id) ? relocate(e, folder, context.isMine(e.from)) : e);
    });
  };

  /** A change that keeps conversations in the list, with "Undo" (only what it changed is taken back). */
  const undoable = (targets: Conversation[], text: Forms, edits: Edit[]): Edit[] => {
    setEveryIn(null);
    if (edits.length > 0) {
      notifyUndo(plural(targets.length, text), () => setEmails((list) => revert(list, edits)));
    }
    return edits;
  };

  const markRead = (targets: Conversation[], read: boolean): Edit[] => {
    if (read) {
      return undoable(
        targets,
        t.markedRead,
        updateConversations(targets, () => (e) => (e.read ? e : { ...e, read: true })),
      );
    }
    // Leaving it open would make it read again as soon as it's opened.
    if (selectedId && targets.some((c) => c.id === selectedId)) {
      setSelectedId(null);
    }
    return undoable(
      targets,
      t.markedUnread,
      updateConversations(targets, (c) => (e) => (e.id === c.latest.id ? { ...e, read: false } : e)),
    );
  };

  const toggleStar = (targets: Conversation[]) => {
    const star = !targets.every((c) => c.starred);
    undoable(
      targets,
      star ? t.starredDone : t.unstarredDone,
      updateConversations(targets, (c) =>
        star
          ? (e) => (e.id === c.latest.id && !e.starred ? { ...e, starred: true } : e)
          : (e) => (e.starred ? { ...e, starred: false } : e),
      ),
    );
  };

  /** Adds the label to every conversation, or removes it if they all have it. */
  const toggleLabel = (targets: Conversation[], labelId: string): Edit[] => {
    const add = !targets.every((c) => c.labels.includes(labelId));
    const edits = updateConversations(targets, (c) => {
      const shown = messageIds(c);
      return (e) => {
        const has = e.labels.includes(labelId);
        if (add) {
          return shown.has(e.id) && !has ? { ...e, labels: [...e.labels, labelId] } : e;
        }
        return has ? { ...e, labels: e.labels.filter((l) => l !== labelId) } : e;
      };
    });
    return undoable(targets, add ? t.labelAdded : t.labelRemoved, edits);
  };

  const moveToPrimary = (c: Conversation) => {
    const { from } = c.latest;
    const previous = context.senderRules;
    notifyUndo(t.senderToPrimary(from.name), () => context.setSenderRules(previous));
    openNeighbour(new Set([c.id]));
    context.setSenderRules((rules) => ({ ...rules, [from.email.toLowerCase()]: 'primary' }));
  };

  const handlers: ConversationHandlers = {
    onMove: move,
    onTrash: trash,
    onMarkRead: markRead,
    onToggleLabel: toggleLabel,
    onCreateLabel: context.onCreateLabel,
    personal: context.personal,
  };

  // ---------- Every conversation of a folder ----------

  // In a single folder the same folder patch can be applied directly on the server.
  const folderScope = SINGLE_FOLDERS.find((f) => f === scope);

  /**
   * An action on every conversation of the folder: done at once on those loaded (`local`), and by
   * the server on all of them; "Undo" takes back both. Deleting for good waits for its "Undo" delay.
   */
  const forEvery = (patch: EmailPatch | null, text: Forms, local: () => Edit[]) => {
    const query = context.listQuery;
    const count = context.listTotal;
    const edits = local();
    setEveryIn(null);
    let cancelled = false;
    const failed = (error: unknown) => {
      if (error instanceof AuthError) {
        return context.onSignOut(true);
      }
      console.error(error);
      notify(t.syncError);
    };
    const changed = new Promise<string[]>((resolve, reject) => {
      // Some the server kept refusing: the person is told, and the undo takes back the others.
      const partly = (error: unknown) => {
        if (!(error instanceof PartlyRefusedError)) {
          return reject(error);
        }
        notify(t.syncError);
        resolve(error.changed);
      };
      const run = () => (cancelled ? resolve([]) : source.bulk(query, patch).then(resolve, partly));
      if (patch === null) {
        window.setTimeout(run, DESTROY_DELAY);
      } else {
        run();
      }
    });
    changed.catch(failed);
    notifyUndo(plural(count, text), () => {
      setEmails((list) => revert(list, edits));
      if (patch === null) {
        cancelled = true;
        return;
      }
      changed.then((ids) => source.bulk(ids, invertPatch(patch))).catch(failed);
    });
  };

  const everyHandlers: ConversationHandlers = {
    ...handlers,
    onMove: (targets, folder) => {
      if (folder === 'trash') {
        return everyHandlers.onTrash(targets);
      }
      if (!folderScope || folder === 'drafts' || folder === 'sent') {
        return;
      }
      forEvery({ folder: { from: folderScope, to: folder } }, moved[folder], () => move(targets, folder));
    },
    onTrash: (targets) => {
      if (!folderScope) {
        return;
      }
      if (folderScope === 'trash') {
        forEvery(null, t.deletedForever, () => trash(targets));
      } else {
        forEvery({ folder: { from: folderScope, to: 'trash' } }, t.trashed, () => trash(targets));
      }
    },
    onMarkRead: (targets, read) =>
      forEvery({ read }, read ? t.markedRead : t.markedUnread, () => markRead(targets, read)),
    onToggleLabel: (targets, labelId) => {
      const add = !targets.every((c) => c.labels.includes(labelId));
      const labels = add ? { add: [labelId], remove: [] } : { add: [], remove: [labelId] };
      forEvery({ labels }, add ? t.labelAdded : t.labelRemoved, () => toggleLabel(targets, labelId));
    },
  };

  const check = (ids: string[], value: boolean) => {
    setEveryIn(null);
    setChecked((previous) => {
      const next = new Set(context.everySearch ? context.visibleChecked : previous);
      for (const id of ids) {
        if (value) {
          next.add(id);
        } else {
          next.delete(id);
        }
      }
      return next;
    });
  };

  return {
    open,
    move,
    trash,
    markRead,
    toggleStar,
    toggleLabel,
    moveToPrimary,
    check,
    handlers,
    everyHandlers,
    folderScope,
  };
}
