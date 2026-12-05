import {
  BookUser,
  CalendarDays,
  Inbox,
  Keyboard,
  Languages,
  Moon,
  PanelRight,
  Pencil,
  Plus,
  Rows3,
  Settings as SettingsIcon,
  Sun,
  Tag,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { ContactDialog } from './addressbook/ContactDialog';
import { cardFor, suggestable } from './addressbook/cards';
import { addressBookChanged, useAddressBook } from './addressbook/useAddressBook';
import { calendarChanged, Reminders } from './calendar/Reminders';
import { deviceZone, savedZone } from './calendar/zone';
import { CATEGORIES, type Category, categoryOf } from './categories';
import { AccountMenu } from './components/AccountMenu';
import { BulkBar } from './components/BulkBar';
import { CategoryTabs } from './components/CategoryTabs';
import { type Command, CommandPalette } from './components/CommandPalette';
import { Composer } from './components/Composer';
import {
  ConversationActions,
  type ConversationHandlers,
  primaryAction,
  QuickActions,
} from './components/ConversationActions';
import { LabelDialog } from './components/LabelDialog';
import { MailSearch } from './components/MailSearch';
import { MessageList } from './components/MessageList';
import { SettingsDialog } from './components/SettingsDialog';
import { ShortcutsDialog } from './components/ShortcutsDialog';
import { MailRail, Sidebar } from './components/Sidebar';
import { ThreadView } from './components/ThreadView';
import { Toast } from './components/Toast';
import { emptyDraft, formatAddress, formatSubject, forwardBody } from './compose';
import { byUse, collectContacts } from './contacts';
import { cx } from './cx';
import { archiveTarget, FOLDER_ICONS, FOLDERS } from './folders';
import { previewOf, sameAddress } from './format';
import { I18nOverride, LANGUAGES, useI18n } from './i18n';
import type { Forms } from './i18n/fr';
import { navigate, useSearchQuery, writeSearchQuery } from './location';
import { adjustCounts } from './mail/counts';
import { type Edit, type EmailPatch, invertPatch, revert } from './mail/diff';
import { saveFile } from './mail/mbox';
import {
  AuthError,
  type EventScope,
  type ListQuery,
  type Mailbox,
  type MailSource,
  PartlyRefusedError,
  SendLimitError,
} from './mail/source';
import { type ForgetLists, useList } from './mail/useList';
import { DESTROY_DELAY, useMailbox } from './mail/useMailbox';
import { useNewMailNotifications } from './mail/useNewMailNotifications';
import { cleanHtml } from './richText';
import { parseSearch, searchScope } from './search';
import { type Settings, useSenderRules, useSettings } from './settings';
import {
  buildConversations,
  type Conversation,
  type Counts,
  conversationOf,
  groupThreads,
  inView,
  labelOf,
  quoteMessage,
  replyTarget,
  rowOf,
  type Scope,
  threadOf,
} from './threads';
import { chatPath } from './timu/route';
import type {
  Attachment,
  CalendarEvent,
  Contact,
  Draft,
  Email,
  FolderId,
  NewContactCard,
  ParticipationStatus,
  StorageFolder,
  View,
} from './types';
import { useComposer } from './useComposer';

/** Only admins download it, when they open it. */
const AdminConsole = lazy(() => import('./admin/AdminConsole'));
/** Downloaded when the calendar is first opened. */
const CalendarApp = lazy(() => import('./calendar/CalendarApp'));
const TimuApp = lazy(() => import('./timu/TimuApp'));
/** Downloaded when the address book is first opened. */
const ContactsApp = lazy(() => import('./addressbook/ContactsApp'));

import { useAdminRoute } from './admin/route';
import { useApp } from './apps';
import { isCalendarPart } from './calendar/jscalendar';
import { type Notice, NotificationProvider } from './notifications/Notifications';

interface ToastState {
  id: number;
  text: string;
  undo?: () => void;
}

type DialogId = 'settings' | 'shortcuts' | 'palette' | 'label';

const noUnread = (): Record<Category, number> => ({ primary: 0, social: 0, promotions: 0, newsletters: 0 });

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

/** Mail list references so a reply stays in its conversation. */
const referencesOf = (email: Email) => [...(email.references ?? []), ...(email.messageId ? [email.messageId] : [])];

/** Pause in typing before the server is asked, in ms. */
const SEARCH_DELAY = 250;

interface Props {
  source: MailSource;
  /** Mailbox as first loaded; then kept in sync by useMailbox. */
  initial: Mailbox;
  /** Switches to another of the person's mailboxes (Mailbox.accounts), a draft opened there. */
  onOpenAccount: (id: string, draft?: Draft) => void;
  /** A draft begun in another mailbox, to finish here. */
  initialDraft?: Draft;
  /** `expired`: the server no longer accepts the session. */
  onSignOut: (expired?: boolean) => void;
}

export default function App({ source, initial, onOpenAccount, initialDraft, onSignOut }: Props) {
  const { me, accountId } = initial;
  /** The addresses the person sends from, their signatures as changed in the settings since. */
  const [identities, setIdentities] = useState(initial.identities);
  /** The user's own address, or a shared mailbox's they can send as. */
  const isMine = (c: Contact) => identities.some((i) => sameAddress(i, c));
  const [view, setView] = useState<View>('inbox');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const query = useSearchQuery();
  const editingQuery = useRef(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const [filterQuery, setFilterQuery] = useState<string | undefined>();
  useEffect(() => {
    const restore = () => {
      editingQuery.current = false;
      setSelectedId(null);
      setChecked(new Set());
      setEveryIn(null);
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [dialog, setDialog] = useState<DialogId | null>(null);
  /** The organization's administration, open over the mail (admins only), and where in it. */
  const [adminRoute, goAdmin] = useAdminRoute();
  const adminOpen = adminRoute !== null;
  /** The app shown: the mail stays mounted under the calendar, a draft and the list as they were. */
  const [app, goApp] = useApp();
  const calendarOpen = app === 'calendar';
  const contactsOpen = app === 'contacts';
  /** Conversations a label created from the "Labels" menu gets applied to. */
  const [labelTargets, setLabelTargets] = useState<string[]>([]);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [category, setCategory] = useState<Category>('primary');
  const [settings, updateSettings] = useSettings();
  const { t: wording, lang, setLang, formatFull, displayName, plural } = useI18n();
  /** A row each conversation, or each message on its own (Settings.conversations off). */
  const row = rowOf(settings.conversations);
  // Rows of messages say so: "Message archived", not "Conversation archived".
  const t = useMemo(
    () => (settings.conversations ? wording : { ...wording, ...wording.byMessage }),
    [settings.conversations, wording],
  );
  const searchRef = useRef<HTMLInputElement>(null);

  const {
    emails,
    setEmails,
    labels,
    accounts,
    createLabel: saveLabel,
    texts,
    merge,
    forget,
    generation,
    version,
    persistDraft,
    sending,
  } = useMailbox(source, initial, (error, failed) => {
    if (error instanceof AuthError) {
      return onSignOut(true);
    }
    console.error(error);
    // A message the server refused goes back to the editor instead of being lost.
    const unsaved = failed.find((c) => c.type === 'create');
    if (unsaved?.type === 'create') {
      const { email } = unsaved;
      void composer.compose(
        {
          threadId: email.threadId,
          from: email.from,
          to: email.to,
          cc: email.cc ?? [],
          bcc: email.bcc ?? [],
          subject: email.subject,
          // Created here: the text is known.
          body: email.body ?? '',
          attachments: email.attachments ?? [],
          references: email.references,
        },
        { fresh: false },
      );
      notify(email.folder !== 'sent' ? t.syncError : error instanceof SendLimitError ? t.sendLimited : t.sendFailed);
      return;
    }
    // A change given up after its tries: the list shows the server's state again.
    notify(failed.length > 0 ? t.changeLost : t.syncError);
  });
  /**
   * A draft open in the reader, saved again under a new subject: the server makes the new version a
   * conversation of its own, which the reader opens once it is loaded.
   */
  const followDraft = useRef<string | null>(null);
  const openRow = useRef<string | null>(null);
  const emailsById = useRef(new Map<string, Email>());
  const persistFollowed = async (previousId: string | undefined, message: Email | null) => {
    const before = previousId ? emailsById.current.get(previousId) : undefined;
    const following = Boolean(before && openRow.current && row(before) === openRow.current);
    const result = await persistDraft(previousId, message);
    if (following && result.id) {
      followDraft.current = result.id;
    }
    return result;
  };
  /** The message being written, kept in Drafts as it goes. */
  const composer = useComposer(initialDraft, {
    persist: persistFollowed,
    storeAs: (value, folder, scheduled) => storeAs(value, folder, scheduled),
    notify: (text, undo) =>
      notify(
        text,
        undo &&
          (() => {
            undo();
            setToast(null);
          }),
      ),
    // The message answered or forwarded says so, here and in other mail clients.
    onSent: ({ answering }) =>
      answering && setEmails((list) => list.map((e) => (e.id === answering.id ? { ...e, [answering.as]: true } : e))),
    expire: (id) => setToast((shown) => (shown?.id === id ? { ...shown, undo: undefined } : shown)),
    onError: (error, folder) => {
      if (error instanceof AuthError) {
        return onSignOut(true);
      }
      console.error(error);
      notify(folder !== 'sent' ? t.syncError : error instanceof SendLimitError ? t.sendLimited : t.sendFailed);
    },
    texts: { ...t, scheduledFor: (at) => t.scheduledFor(formatFull(at)) },
  });
  const draft = composer.shown;
  /** The mailbox open, and the person's own (where mail from a delegated one is written). */
  const openAccount = accounts.find((a) => a.id === accountId);
  // A delegated mailbox shows the person's own identity: its rules are kept apart from their own.
  const [senderRules, setSenderRules] = useSenderRules(
    openAccount?.delegated ? `${me.email.toLowerCase()}/${accountId}` : me.email.toLowerCase(),
  );
  const ownAccount = accounts.find((a) => !a.shared);

  const download = source.download
    ? async (attachment: Attachment) => {
        try {
          const blob = await source.download?.(attachment);
          if (!blob) {
            return;
          }
          // Whatever the sender called it, saved as bytes: never shown as a page of the app's origin.
          const url = URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' }));
          const link = document.createElement('a');
          link.href = url;
          link.download = attachment.name;
          link.click();
          window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
        } catch (error) {
          console.error(error);
          notify(t.downloadFailed(attachment.name));
        }
      }
    : undefined;

  const labelsById = useMemo(() => new Map(labels.map((l) => [l.id, l])), [labels]);

  // Typing stays responsive: filtering 10k messages runs on the deferred value.
  const deferredQuery = useDeferredValue(query.trim());
  // Like Gmail, a search looks through all mail (minus spam and trash), not only the open folder.
  const scope: Scope = deferredQuery ? searchScope(deferredQuery) : view;

  const label = labelOf(view);
  const title = deferredQuery
    ? t.searchResults
    : label
      ? (labelsById.get(label)?.name ?? t.label)
      : t.folders[view as FolderId];
  // Tabs only split the inbox, and a search always looks across every tab.
  const tabsActive = settings.categories && view === 'inbox' && !deferredQuery;

  // The list loads from the source page by page; what it shows is computed from every loaded message.
  const listQuery: ListQuery = useMemo(
    () => ({
      scope,
      category: tabsActive ? { id: category, rules: senderRules } : null,
      search: deferredQuery,
      rules: deferredQuery ? senderRules : undefined,
      now: /(?:older|newer)_than:/i.test(deferredQuery) ? Date.now() : undefined,
      conversations: settings.conversations,
    }),
    [scope, tabsActive, category, senderRules, deferredQuery, settings.conversations],
  );
  // A search waits for a pause in typing: one request per search, not per letter.
  // Lists no longer kept: their messages are forgotten, but those another kept list may show (in its
  // scope, down to its last loaded conversation) and the conversation open.
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  /**
   * The messages as they were when the unread counts were asked, of the answers awaited and the one
   * kept (adjustCounts). What a list page brings, or a list let go takes away, is as the server
   * counts it, not a local edit: they follow it, so that the counts do not.
   */
  const baselines = useRef(new Set<Map<string, Email>>());
  /** Messages pages brought that the mailbox shown may not hold yet (merged, not rendered). */
  const paged = useRef<Email[]>([]);
  paged.current = [];
  const mergePage = useCallback(
    (page: Email[]) => {
      paged.current.push(...page);
      for (const baseline of baselines.current) {
        for (const email of page) {
          if (!baseline.has(email.id)) {
            baseline.set(email.id, email);
          }
        }
      }
      merge(page);
    },
    [merge],
  );
  const forgetLists = useCallback<ForgetLists>(
    (threads, kept) => {
      const shows = kept.map(({ query, window }) => {
        const search = parseSearch(query.search, { ...query, labels });
        return (email: Email) =>
          inView(email, query.scope) &&
          (!search || search(email, window.hits.has(email.id))) &&
          (!window.horizon || email.date >= window.horizon);
      });
      const gone = forget(threads, (email) => row(email) === selectedRef.current || shows.some((show) => show(email)));
      for (const baseline of baselines.current) {
        for (const id of gone) {
          baseline.delete(id);
        }
      }
    },
    [forget, row, labels],
  );
  const list = useList(source, listQuery, {
    merge: mergePage,
    forget: forgetLists,
    generation,
    version,
    delay: deferredQuery ? SEARCH_DELAY : 0,
  });

  // A search matches twice: right away on the loaded messages (accents ignored),
  // and on the server through the whole texts. A message found by either is a result.
  const localMatch = useMemo(() => parseSearch(listQuery.search, { ...listQuery, labels }), [listQuery, labels]);
  const hits = list.window?.hits;
  const match = useMemo(
    () => localMatch && ((email: Email) => localMatch(email, hits?.has(email.id))),
    [localMatch, hits],
  );
  const searchFailed = Boolean(deferredQuery && list.window?.failed);

  const threads = useMemo(() => groupThreads(emails, row), [emails, row]);

  const conversations = useMemo(() => {
    const all = buildConversations(threads, scope, {
      match,
      category: tabsActive ? category : null,
      rules: senderRules,
    });
    const horizon = list.window?.horizon;
    // Before its first page, a list knows nothing of its order: only a search shows what it already matches.
    if (!list.window || (list.window.loading && list.window.hits.size === 0 && !list.window.failed)) {
      return deferredQuery ? all : [];
    }
    // Down to the last loaded conversation: older ones may have gaps until their page loads.
    return horizon ? all.filter((c) => c.latest.date >= horizon) : all;
  }, [threads, scope, match, tabsActive, category, senderRules, list.window, deferredQuery]);
  const listLoading = Boolean(list.window?.loading || !list.window);

  openRow.current = selectedId;
  const emailIndex = useMemo(() => new Map(emails.map((e) => [e.id, e])), [emails]);
  emailsById.current = emailIndex;
  useEffect(() => {
    const id = followDraft.current;
    const draft = id ? emailIndex.get(id) : undefined;
    if (!draft) {
      return;
    }
    followDraft.current = null;
    setSelectedId(row(draft));
  }, [emailIndex, row]);

  const selected = useMemo(() => {
    const listed = conversations.find((c) => c.id === selectedId);
    if (listed || !deferredQuery || !selectedId) {
      return listed ?? null;
    }
    // Opening an unread search hit marks it read. Keep its reader open until the next navigation.
    const messages = threads.get(selectedId);
    return messages
      ? (buildConversations(new Map([[selectedId, messages]]), scope, {
          match: null,
          category: null,
          rules: senderRules,
        })[0] ?? null)
      : null;
  }, [conversations, selectedId, deferredQuery, threads, scope, senderRules]);
  /** Rows of messages: the conversation of the one open, as loaded, which it can show whole. */
  const whole = useMemo(() => {
    if (settings.conversations || !selected) {
      return undefined;
    }
    const messages = conversationOf(emails, selected.latest, scope);
    return messages.length > 1 ? messages : undefined;
  }, [settings.conversations, selected, emails, scope]);

  const [everyIn, setEveryIn] = useState<string | null>(null);
  const listKey = JSON.stringify(listQuery);
  // Search results can span folders. Resolve their remaining pages before enabling actions so
  // each conversation uses its actual messages, permissions and original folder for undo.
  const everySearch = Boolean(deferredQuery && everyIn === listKey);
  const resolvingSearch = everySearch && Boolean(list.window?.next || list.window?.loading || list.window?.failed);
  useEffect(() => {
    if (everySearch) {
      list.loadMore();
    }
  }, [everySearch, list.loadMore]);

  // Checked ids can outlive their conversation (archived, filtered out): only visible ones count.
  const checkedConversations = useMemo(
    () => (everySearch ? conversations : checked.size > 0 ? conversations.filter((c) => checked.has(c.id)) : []),
    [conversations, checked, everySearch],
  );
  const visibleChecked = useMemo(() => new Set(checkedConversations.map((c) => c.id)), [checkedConversations]);

  /** What actions apply to: the checked conversations, else the open one. */
  const targets = checkedConversations.length > 0 ? checkedConversations : selected ? [selected] : [];

  const composing = draft !== null;
  // Invitations answered from the message, in the zone the calendar shows.
  const invitations = useMemo(() => {
    const api = source.calendars;
    if (!api) {
      return undefined;
    }
    const zone = savedZone() ?? deviceZone();
    return {
      zone,
      load: (email: Email) => api.fromMessage(email, zone),
      respond: (event: CalendarEvent, status: ParticipationStatus, scope: EventScope) =>
        api.respond(event, status, scope).then(() => void calendarChanged()),
      add: (email: Email) => api.addFromMessage(email).then(() => void calendarChanged()),
      acceptCounter: (email: Email) => api.acceptCounter(email).then(() => void calendarChanged()),
      declineCounter: (email: Email, note: { subject: string; text: string }) => api.declineCounter(email, note),
    };
  }, [source]);
  // Who to suggest while writing a message or an invitation: the address book, the organization,
  // then whoever the mailbox wrote with.
  // Read while writing (suggestions) and while reading (a sender already kept needs no button).
  const { cards, directory } = useAddressBook(
    source.contacts,
    searchFocused || composing || calendarOpen || selected !== null,
  );
  const isContact = (address: string) =>
    cards.some((card) => card.emails.some((e) => e.toLowerCase() === address.toLowerCase()));
  /** The card being made for a sender, from a message. */
  const [newContact, setNewContact] = useState<NewContactCard | null>(null);
  const addContact = (card: NewContactCard) => {
    setNewContact(null);
    source.contacts?.create(card).then(
      () => {
        addressBookChanged();
        notify(t.contactAdded);
      },
      (error) => {
        console.error(error);
        // Refused: the form comes back as it was filled in.
        setNewContact(card);
        notify(t.contactNotSaved);
      },
    );
  };
  const contacts = useMemo(() => {
    if (!searchFocused && !composing && !calendarOpen) {
      return [];
    }
    // Whoever they come from, the people written with most (and lately) come first.
    const collected = collectContacts(emails, me);
    return byUse(suggestable(cards, directory, collected, me), collected);
  }, [searchFocused, composing, calendarOpen, cards, directory, emails, me]);

  // Unread badges, counted by the server: again whenever its state is read again. Kept with the
  // messages as they were when asked, so that local edits move them at once (adjustCounts).
  const [counted, setCounted] = useState<{ query: ListQuery; counts: Counts; baseline: Map<string, Email> } | null>(
    null,
  );
  const emailsNow = useRef(emails);
  emailsNow.current = emails;
  useEffect(() => {
    let current = true;
    void version; // The trigger: a new server state.
    // Like the search itself, after a pause in typing.
    const timer = window.setTimeout(
      () => {
        const baseline = new Map(emailsNow.current.map((e) => [e.id, e]));
        for (const email of paged.current) {
          if (!baseline.has(email.id)) {
            baseline.set(email.id, email);
          }
        }
        baselines.current.add(baseline);
        // Edits on their way may or may not be counted: the answer is kept only when there were none.
        // Their acknowledgement brings a new server state, counted again.
        const unsettled = sending();
        source
          .counts(senderRules, settings.categories, listQuery)
          .then((loaded) => {
            if (!current) {
              baselines.current.delete(baseline);
              return;
            }
            setCounted((previous) => {
              const kept =
                unsettled && previous?.query === listQuery ? previous : { query: listQuery, counts: loaded, baseline };
              if (kept !== previous && previous) {
                baselines.current.delete(previous.baseline);
              }
              if (kept.baseline !== baseline) {
                baselines.current.delete(baseline);
              }
              return kept;
            });
          })
          .catch((error) => {
            baselines.current.delete(baseline);
            console.warn('Unread counts unavailable', error);
          });
      },
      listQuery.search ? SEARCH_DELAY : 0,
    );
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [source, version, senderRules, settings.categories, listQuery, sending]);
  const unread = useMemo(
    () =>
      counted &&
      adjustCounts(counted.counts, counted.baseline, emails, {
        rules: senderRules,
        tabs: settings.categories,
        list: { scope, match, category: tabsActive ? category : null },
        row,
      }),
    [counted, emails, senderRules, settings.categories, scope, match, tabsActive, category, row],
  );
  const counts = unread?.views ?? {};
  const categoryUnread = unread?.categories ?? noUnread();

  const notify = (text: string, undo?: () => void) => {
    const id = Date.now();
    setToast({ id, text, undo });
    return id;
  };

  // Said once per search: the results shown are still those found in the list.
  useEffect(() => {
    if (searchFailed) {
      setToast({ id: Date.now(), text: t.searchFailed });
    }
  }, [searchFailed, t]);
  const dismissToast = useCallback(() => setToast(null), []);

  // ---------- Conversation actions (all take a list: one conversation or a selection) ----------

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
      setToast(null);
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
      return (e) => (shown.has(e.id) ? relocate(e, folder, isMine(e.from)) : e);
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

  const openLabelDialog = (targets: Conversation[] = []) => {
    setLabelTargets(targets.map((c) => c.id));
    setDialog('label');
  };

  const createLabel = async (name: string, hue: number) => {
    const targets = conversations.filter((c) => labelTargets.includes(c.id));
    setDialog(null);
    try {
      const created = await saveLabel(name, hue);
      if (targets.length > 0) {
        toggleLabel(targets, created.id);
      }
      notify(t.labelCreated(name));
    } catch (error) {
      console.error(error);
      notify(t.syncError);
    }
  };

  const moveToPrimary = (c: Conversation) => {
    const { from } = c.latest;
    const previous = senderRules;
    notifyUndo(t.senderToPrimary(from.name), () => setSenderRules(previous));
    openNeighbour(new Set([c.id]));
    setSenderRules((rules) => ({ ...rules, [from.email.toLowerCase()]: 'primary' }));
  };

  const handlers: ConversationHandlers = {
    onMove: move,
    onTrash: trash,
    onMarkRead: markRead,
    onToggleLabel: toggleLabel,
    onCreateLabel: openLabelDialog,
    personal: !openAccount?.shared,
  };

  // ---------- Every conversation of a folder ----------

  const listCounts = counted?.query === listQuery ? unread?.list : null;
  const listTotal = listCounts?.total ?? 0;
  const allChecked = checkedConversations.length === conversations.length;
  // In a single folder the same folder patch can be applied directly on the server.
  const folderScope = (['inbox', 'archive', 'personal', 'spam', 'trash', 'sent'] as StorageFolder[]).find(
    (f) => f === scope,
  );
  const canSelectEvery =
    everySearch || ((Boolean(folderScope) || Boolean(deferredQuery)) && listTotal > conversations.length);
  const selectingEvery = canSelectEvery && allChecked && everyIn === listKey;

  /**
   * An action on every conversation of the folder: done at once on those loaded (`local`), and by
   * the server on all of them; "Undo" takes back both. Deleting for good waits for its "Undo" delay.
   */
  const forEvery = (patch: EmailPatch | null, text: Forms, local: () => Edit[]) => {
    const query = listQuery;
    const count = listTotal;
    const edits = local();
    setEveryIn(null);
    let cancelled = false;
    const failed = (error: unknown) => {
      if (error instanceof AuthError) {
        return onSignOut(true);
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
      const next = new Set(everySearch ? visibleChecked : previous);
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

  // ---------- Composing ----------

  /** The Personnel folder, saved as a file the person keeps. */
  const exportPersonal = () =>
    source.exportPersonal().then(
      (blob) => saveFile(blob, `courrier-personnel-${new Date().toISOString().slice(0, 10)}.mbox`),
      (error) => {
        if (error instanceof AuthError) {
          return onSignOut(true);
        }
        console.error(error);
        notify(t.exportPersonalFailed);
      },
    );

  const compose = (value: Draft = emptyDraft) =>
    composer.compose(value, {
      // From a colleague's mailbox, mail is written in the person's own: sent from their address.
      elsewhere: openAccount?.delegated && ownAccount ? (draft) => onOpenAccount(ownAccount.id, draft) : undefined,
    });

  const quote = (email: Email, body: string) =>
    // Sent to others: the sender as they are, never "Me".
    `\n\n\n${quoteMessage(body, t.quoteHeader(formatFull(email.date), formatAddress(email.from)))}`;

  /** Runs `then` with the whole text of the message (lists only carry previews). */
  const withText = (email: Email, then: (body: string) => void) =>
    texts([email])
      .then((loaded) => then(loaded[email.id]))
      .catch((error) => {
        if (error instanceof AuthError) {
          return onSignOut(true);
        }
        console.error(error);
        notify(t.messageUnavailable);
      });

  /**
   * Replying to my own message goes to its recipients; "all" adds everyone else (minus me) in Cc.
   * The reply is sent as the address the message was sent as, or to, or came through: a shared
   * mailbox answers as itself.
   */
  const replyDraft = (email: Email, body: string, all: boolean): Draft => {
    const fromMe = isMine(email.from);
    const recipients = [...email.to, ...(email.cc ?? [])];
    const others = recipients.filter((c) => !isMine(c) && !sameAddress(c, email.from));
    // Not among them (a list, a Bcc, an alias): the address the server delivered it to.
    const delivered = email.headers?.deliveredTo ?? [];
    const as = fromMe
      ? email.from
      : (identities.find((i) => recipients.some((c) => sameAddress(c, i))) ??
        identities.find((i) => delivered.some((address) => address.toLowerCase() === i.email.toLowerCase())));
    return {
      threadId: threadOf(email),
      from: as && identities.find((i) => sameAddress(i, as)),
      to: fromMe ? email.to : (email.replyTo ?? [email.from]),
      cc: all ? (fromMe ? (email.cc ?? []) : others) : [],
      // My own blind copies stay blind: only a reply to all of my message goes to them again.
      bcc: all && fromMe ? (email.bcc ?? []) : [],
      subject: formatSubject(email.subject, 'reply'),
      body: quote(email, body),
      attachments: [],
      references: referencesOf(email),
      answering: { id: email.id, as: 'answered' },
    };
  };

  const reply = (email: Email) => withText(email, (body) => compose(replyDraft(email, body, false)));
  const replyAll = (email: Email) => withText(email, (body) => compose(replyDraft(email, body, true)));

  const forward = (email: Email) =>
    withText(email, (body) =>
      compose({
        ...emptyDraft,
        subject: formatSubject(email.subject, 'forward'),
        body: forwardBody(email, body, t, formatFull(email.date)),
        attachments: email.attachments ?? [],
        answering: { id: email.id, as: 'forwarded' },
      }),
    );

  /** The message a saved reply answers (its last reference), when it is loaded. */
  const answeredBy = (draft: Email): Draft['answering'] => {
    const replied = draft.references?.at(-1);
    const original = replied && emails.find((e) => e.messageId === replied);
    return original ? { id: original.id, as: 'answered' } : undefined;
  };

  /** A formatted draft's HTML, as it was saved; undefined for plain text. */
  const draftHtml = async (email: Email) => {
    if (!email.hasHtml) {
      return undefined;
    }
    const { html, inline } = await source.html(email);
    for (const url of Object.values(inline)) {
      URL.revokeObjectURL(url);
    }
    return cleanHtml(html);
  };

  const editDraft = (email: Email) =>
    withText(email, async (body) =>
      compose({
        html: await draftHtml(email).catch((error) => {
          // Resumed as plain text: its text is there.
          console.warn('Formats of the draft unavailable', error);
          return undefined;
        }),
        id: email.id,
        threadId: email.threadId,
        from: email.from,
        to: email.to,
        cc: email.cc ?? [],
        bcc: email.bcc ?? [],
        subject: email.subject,
        body,
        attachments: email.attachments ?? [],
        references: email.references,
        answering: answeredBy(email),
      }),
    );

  /** A message held back stays unsent: it goes back to Drafts. */
  const cancelSchedule = (email: Email) =>
    source.scheduling?.cancel(email).then(
      () => {
        notify(t.scheduleCancelled);
        setEmails((list) =>
          list.map((e) => (e.id === email.id ? { ...e, folder: 'drafts', scheduled: undefined } : e)),
        );
      },
      (error) => {
        if (error instanceof AuthError) {
          return onSignOut(true);
        }
        console.error(error);
        notify(t.syncError);
      },
    );

  const storeAs = (value: Draft, folder: StorageFolder, scheduled?: string): Email => {
    const id = crypto.randomUUID();
    return {
      id,
      threadId: value.threadId ?? id,
      folder,
      from: value.from ?? me,
      to: value.to,
      cc: value.cc,
      bcc: value.bcc.length > 0 ? value.bcc : undefined,
      // "(No subject)" is only what the app shows: the message goes without one.
      subject: value.subject.trim(),
      html: value.html,
      hasHtml: value.html !== undefined || undefined,
      body: value.body,
      preview: previewOf(value.body),
      date: new Date().toISOString(),
      read: true,
      starred: false,
      labels: [],
      attachments: value.attachments.length > 0 ? value.attachments : undefined,
      references: value.references,
      scheduled,
    };
  };

  // ---------- Navigation ----------

  const changeView = (next: View) => {
    setView(next);
    setEveryIn(null);
    setSelectedId(null);
    setChecked(new Set());
    editingQuery.current = false;
    writeSearchQuery('', false);
    setCategory('primary');
    setSidebarOpen(false);
  };

  /** A message shown from a notification, wherever the person was. */
  const openFromNotice = (email: Email) => {
    goApp('mail');
    goAdmin(null);
    changeView('inbox');
    if (settings.categories) {
      setCategory(categoryOf(email, senderRules));
    }
    open(row(email));
  };
  const openNotice = useRef(openFromNotice);
  openNotice.current = openFromNotice;

  // New mail while the page is in the background: a notification each, which opens it.
  useNewMailNotifications({
    emails,
    enabled: settings.notifyNewMail,
    isMine: (email) => isMine(email.from),
    textOf: (email) => ({ title: displayName(email.from, me), body: email.subject || t.noSubject }),
    many: t.newMessages,
    onOpen: openFromNotice,
  });

  // The mail's part of the notification center: unread messages of the last week in the inbox,
  // an invitation told apart. Reading the message clears it.
  const mailNotices = useMemo<Notice[]>(
    () =>
      emails
        .filter(
          (e) =>
            e.folder === 'inbox' &&
            !e.read &&
            !identities.some((i) => sameAddress(i, e.from)) &&
            Date.parse(e.date) > Date.now() - 7 * 864e5,
        )
        .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
        .slice(0, 15)
        .map((e) => {
          const invitation = !!e.attachments?.some(isCalendarPart);
          return {
            id: `mail:${e.id}`,
            kind: invitation ? 'invitation' : 'mail',
            title: invitation ? t.notifInvitation(displayName(e.from, me)) : displayName(e.from, me),
            body: e.subject || t.noSubject,
            at: Date.parse(e.date),
            unread: true,
            open: () => openNotice.current(e),
          };
        }),
    [emails, identities, t, me, displayName],
  );
  const [timuFocus, setTimuFocus] = useState<{ id: string; thread?: string; callId?: string; at: number }>();
  const openTimu = useCallback((id: string, thread?: string, callId?: string) => {
    navigate(chatPath(id, thread));
    setTimuFocus({ id, thread, callId, at: Date.now() });
  }, []);
  const openCalendar = useCallback(() => goApp('calendar'), [goApp]);
  const colleagueNames = useCallback(
    () =>
      source.personal
        .settings()
        .then(
          (s) =>
            new Map(s.colleagues.map((p) => [p.id, [p.firstName, p.lastName].filter(Boolean).join(' ') || p.username])),
        ),
    [source],
  );

  const changeCategory = (next: Category) => {
    setCategory(next);
    setSelectedId(null);
    setChecked(new Set());
  };

  const changeQuery = useCallback((next: string) => {
    writeSearchQuery(next, editingQuery.current && Boolean(next));
    editingQuery.current = Boolean(next);
    setSelectedId(null);
    setChecked(new Set());
    setEveryIn(null);
  }, []);

  const changeSettings = (patch: Partial<Settings>) => {
    updateSettings(patch);
    if (patch.categories !== undefined) {
      setCategory('primary');
    }
    // Rows change what they are: the lists load again as such (their query says so), nothing stays
    // open or checked of the rows before.
    if (patch.conversations !== undefined && patch.conversations !== settings.conversations) {
      setSelectedId(null);
      setChecked(new Set());
      setEveryIn(null);
    }
  };

  const step = (delta: number) => {
    if (conversations.length === 0) {
      return;
    }
    const index = conversations.findIndex((c) => c.id === selectedId);
    const target = index === -1 ? 0 : Math.min(Math.max(index + delta, 0), conversations.length - 1);
    open(conversations[target].id);
  };

  /** Action bound to a key, given what is on screen. */
  const shortcut = (key: string): (() => void) | undefined => {
    switch (key) {
      case 'j':
      case 'ArrowDown':
        return () => step(1);
      case 'k':
      case 'ArrowUp':
        return () => step(-1);
      case 'c':
        return () => compose();
      case '/':
        return () => searchRef.current?.focus();
      case '?':
        return () => setDialog('shortcuts');
      case 'z':
        return toast?.undo;
      case 'Escape':
        if (checked.size > 0) {
          return () => {
            setEveryIn(null);
            setChecked(new Set());
          };
        }
        if (sidebarOpen) {
          return () => setSidebarOpen(false);
        }
        return () => setSelectedId(null);
    }
    // 1 to 4 switch inbox tabs.
    const tab = CATEGORIES[Number(key) - 1];
    if (tabsActive && tab) {
      return () => changeCategory(tab.id);
    }

    // These act on the checked conversations, or the open one.
    if (targets.length > 0 && !resolvingSearch) {
      switch (key) {
        case 'e':
          return () => move(targets, archiveTarget(scope, targets));
        case '#':
        case 'Delete':
          return () => trash(targets);
        case 's':
          return () => toggleStar(targets);
        case 'u':
          return () => markRead(targets, false);
        case 'I':
          return () => markRead(targets, true);
      }
    }

    if (!selected) {
      return undefined;
    }
    switch (key) {
      case 'x':
        return () => check([selected.id], !checked.has(selected.id));
      case 'r':
        return () => reply(replyTarget(selected));
      case 'a':
        return () => replyAll(replyTarget(selected));
      case 'f':
        return () => forward(replyTarget(selected));
    }
    return undefined;
  };

  // Keyboard shortcuts. Re-bound on each render so handlers see fresh state.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // The administration has keys of its own; the mail's wait until it closes, and while the
      // calendar is shown.
      if (adminOpen || app !== 'mail') {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setDialog((d) => (d === 'palette' ? null : 'palette'));
        return;
      }
      // Dialogs handle their own keys (Escape closes them natively).
      if (dialog || document.querySelector('dialog[open]')) {
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) {
        if (e.key === 'Escape' && target === searchRef.current) {
          searchRef.current.blur();
        }
        return;
      }
      // The composer has keys of its own; out of it, the mail's still apply.
      if (e.ctrlKey || e.metaKey || e.altKey || target?.closest('[data-composer]')) {
        return;
      }

      const action = shortcut(e.key);
      if (action) {
        e.preventDefault();
        action();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const closeDialog = useCallback(() => {
    setDialog(null);
    setFilterQuery(undefined);
  }, []);
  const searchFromPalette = useCallback(
    (text: string) => {
      editingQuery.current = false;
      changeQuery(text);
      editingQuery.current = false;
    },
    [changeQuery],
  );

  const commands = (): Command[] => {
    const otherLang = lang === 'fr' ? 'en' : 'fr';
    return [
      { id: 'compose', group: t.actions, label: t.compose, icon: Pencil, shortcut: 'C', run: () => compose() },
      ...FOLDERS.map((id) => ({
        id: `go:${id}`,
        group: t.goTo,
        label: t.folders[id],
        icon: FOLDER_ICONS[id],
        run: () => changeView(id),
      })),
      ...labels.map((l) => ({
        id: `go:label:${l.id}`,
        group: t.goTo,
        label: l.name,
        icon: Tag,
        run: () => changeView(`label:${l.id}`),
      })),
      {
        id: 'go:calendar',
        group: t.goTo,
        label: t.appNames.calendar,
        icon: CalendarDays,
        run: () => goApp('calendar'),
      },
      {
        id: 'go:contacts',
        group: t.goTo,
        label: t.appNames.contacts,
        icon: BookUser,
        run: () => goApp('contacts'),
      },
      { id: 'new-label', group: t.actions, label: t.newLabel, icon: Plus, run: () => openLabelDialog() },
      {
        id: 'theme',
        group: t.preferences,
        label: settings.theme === 'dark' ? t.lightTheme : t.darkTheme,
        icon: settings.theme === 'dark' ? Sun : Moon,
        run: () => changeSettings({ theme: settings.theme === 'dark' ? 'light' : 'dark' }),
      },
      {
        id: 'density',
        group: t.preferences,
        label: settings.density === 'compact' ? t.useComfortable : t.useCompact,
        icon: Rows3,
        run: () => changeSettings({ density: settings.density === 'compact' ? 'comfortable' : 'compact' }),
      },
      {
        id: 'pane',
        group: t.preferences,
        label: settings.readingPane === 'right' ? t.hidePane : t.showPane,
        icon: PanelRight,
        run: () => changeSettings({ readingPane: settings.readingPane === 'right' ? 'off' : 'right' }),
      },
      {
        id: 'tabs',
        group: t.preferences,
        label: settings.categories ? t.disableTabs : t.enableTabs,
        icon: Inbox,
        run: () => changeSettings({ categories: !settings.categories }),
      },
      {
        id: 'lang',
        group: t.preferences,
        label: LANGUAGES[otherLang],
        icon: Languages,
        run: () => setLang(otherLang),
      },
      {
        id: 'settings',
        group: t.preferences,
        label: t.settings,
        icon: SettingsIcon,
        run: () => setDialog('settings'),
      },
      {
        id: 'shortcuts',
        group: t.preferences,
        label: t.shortcuts,
        icon: Keyboard,
        shortcut: '?',
        run: () => setDialog('shortcuts'),
      },
    ];
  };

  return (
    <I18nOverride t={t}>
      <NotificationProvider
        timu={source.timu}
        names={colleagueNames}
        mail={mailNotices}
        notifyChat={settings.notifyChat}
        onOpenTimu={openTimu}
        onOpenCalendar={openCalendar}
      >
        <div
          hidden={app !== 'mail'}
          className={cx(
            'bg-sidebar grid h-dvh max-lg:grid-cols-[minmax(0,1fr)]',
            settings.mailMenu === 'rail'
              ? 'grid-cols-[3.5rem_minmax(0,1fr)]'
              : 'grid-cols-[var(--sidebar-width)_minmax(0,1fr)]',
          )}
        >
          {settings.mailMenu === 'rail' && (
            <MailRail
              view={view}
              labels={labels}
              counts={counts}
              onSelect={changeView}
              onCompose={compose}
              onOpenSettings={() => setDialog('settings')}
              me={me}
              accounts={accounts}
              accountId={accountId}
              onOpenAccount={(id) => composer.leave(() => onOpenAccount(id))}
              loadAccount={source.account}
              onOpenAdmin={() => goAdmin({ section: 'users', dialog: null })}
              onSwitchApp={goApp}
              onSignOut={() => onSignOut()}
              onExpand={() => updateSettings({ mailMenu: 'full' })}
            />
          )}
          <Sidebar
            railed={settings.mailMenu === 'rail'}
            onCollapse={() => updateSettings({ mailMenu: 'rail' })}
            view={view}
            labels={labels}
            counts={counts}
            open={sidebarOpen}
            onSelect={changeView}
            onCompose={() => {
              setSidebarOpen(false);
              compose();
            }}
            onOpenSettings={() => setDialog('settings')}
            onOpenShortcuts={() => setDialog('shortcuts')}
            onOpenPalette={() => setDialog('palette')}
            me={me}
            accounts={accounts}
            accountId={accountId}
            onOpenAccount={(id) => {
              setSidebarOpen(false);
              // The message being written stays in this mailbox's Drafts.
              composer.leave(() => onOpenAccount(id));
            }}
            loadAccount={source.account}
            onOpenAdmin={() => {
              setSidebarOpen(false);
              goAdmin({ section: 'users', dialog: null });
            }}
            onSwitchApp={(next) => {
              setSidebarOpen(false);
              goApp(next);
            }}
            onSignOut={() => onSignOut()}
            onCreateLabel={() => openLabelDialog()}
          />
          {sidebarOpen && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={t.closeMenu}
              className="max-lg:bg-backdrop hidden max-lg:fixed max-lg:inset-0 max-lg:z-25 max-lg:block max-lg:cursor-default"
              onClick={() => setSidebarOpen(false)}
            />
          )}

          <main className="bg-canvas mt-2 flex min-h-0 min-w-0 flex-col overflow-hidden rounded-tl-xl max-lg:m-0 max-lg:rounded-none">
            <MailSearch
              account={JSON.stringify([me.email, accountId])}
              query={query}
              onQuery={changeQuery}
              onCommit={() => {
                editingQuery.current = false;
              }}
              onFocus={() => setSearchFocused(true)}
              inputRef={searchRef}
              contacts={contacts}
              labels={labels}
              matches={query.trim() === deferredQuery ? conversations : []}
              onOpen={open}
              onFilter={
                source.filters &&
                ((q) => {
                  setFilterQuery(q);
                  setDialog('settings');
                })
              }
            />
            <div
              className={cx(
                'grid min-h-0 flex-1 overflow-hidden',
                // Reading pane off (and on small screens): the list takes the whole panel, a conversation
                // replaces it. Both stay laid out in the same cell (visibility, not display: none) so the
                // virtualized list keeps its row measurements and scroll position.
                settings.readingPane === 'off'
                  ? cx(
                      'grid-cols-[minmax(0,1fr)] *:[grid-area:1/1]',
                      selected ? '*:first:invisible' : '*:last:invisible',
                    )
                  : cx(
                      'grid-cols-[minmax(320px,400px)_minmax(0,1fr)] max-xl:grid-cols-[minmax(300px,340px)_minmax(0,1fr)] max-md:grid-cols-[minmax(0,1fr)] max-md:*:[grid-area:1/1]',
                      selected ? 'max-md:*:first:invisible' : 'max-md:*:last:invisible',
                    ),
              )}
            >
              <MessageList
                title={title}
                notice={
                  openAccount?.delegated
                    ? t.delegatedNotice(openAccount.name)
                    : scope === 'personal'
                      ? t.personalHint
                      : undefined
                }
                noticeAction={
                  scope === 'personal' ? { label: t.exportPersonal, onClick: () => exportPersonal() } : undefined
                }
                conversations={conversations}
                selectedId={selected?.id ?? null}
                checked={visibleChecked}
                labelsById={labelsById}
                showRecipient={scope === 'sent' || scope === 'drafts'}
                density={settings.density}
                resetKey={`${view}|${tabsActive ? category : ''}|${deferredQuery}|${settings.conversations}`}
                loading={listLoading}
                totals={listCounts ?? null}
                onEndReached={list.loadMore}
                failed={Boolean(list.window?.failed)}
                onRetry={list.retry}
                query={query}
                toolbar={
                  checkedConversations.length > 0 ? (
                    <BulkBar
                      loadingPage={Boolean(
                        deferredQuery && (!list.window || (list.window.loading && !list.window.hits.size)),
                      )}
                      count={checkedConversations.length}
                      total={conversations.length}
                      onToggleAll={() => {
                        setEveryIn(null);
                        setChecked(allChecked ? new Set() : new Set(conversations.map((c) => c.id)));
                      }}
                      every={
                        canSelectEvery
                          ? {
                              loading: resolvingSearch,
                              retry: everySearch && list.window?.failed ? list.retry : undefined,
                              search: Boolean(deferredQuery),
                              total: Math.max(listTotal, conversations.length),
                              selected: selectingEvery,
                              onSelect: () => setEveryIn(listKey),
                            }
                          : undefined
                      }
                    >
                      <fieldset disabled={resolvingSearch} className="flex items-center disabled:opacity-50">
                        <ConversationActions
                          conversations={checkedConversations}
                          view={scope}
                          labels={labels}
                          {...(selectingEvery && !everySearch ? everyHandlers : handlers)}
                        />
                      </fieldset>
                    </BulkBar>
                  ) : undefined
                }
                tabs={
                  tabsActive && <CategoryTabs current={category} unread={categoryUnread} onChange={changeCategory} />
                }
                empty={{
                  icon: label ? Tag : FOLDER_ICONS[view as FolderId],
                  ...(tabsActive ? t.emptyTab : label ? t.emptyLabel : t.empty[view as FolderId]),
                }}
                me={me}
                onQuery={changeQuery}
                onSelect={open}
                onCheck={check}
                onToggleStar={(c) => toggleStar([c])}
                onOpenMenu={() => setSidebarOpen(true)}
                rowActions={(c) => <QuickActions conversation={c} view={scope} {...handlers} />}
                swipe={{
                  ...primaryAction(scope, archiveTarget(scope, []), t),
                  run: (c) => handlers.onMove([c], archiveTarget(scope, [c])),
                }}
              />
              <ThreadView
                conversation={selected}
                whole={whole}
                view={scope}
                me={me}
                labels={labels}
                labelsById={labelsById}
                canMoveToPrimary={tabsActive && category !== 'primary'}
                showBack={settings.readingPane === 'off'}
                onBack={() => setSelectedId(null)}
                onToggleStar={(c) => toggleStar([c])}
                onMoveToPrimary={moveToPrimary}
                onReply={reply}
                onReplyAll={replyAll}
                onForward={forward}
                onCompose={(value) => compose({ ...emptyDraft, ...value })}
                // A colleague's draft cannot move to one's own mailbox: it would be written and sent from there.
                onEditDraft={openAccount?.delegated ? undefined : editDraft}
                onCancelSchedule={source.scheduling && cancelSchedule}
                onDownload={download}
                loadHtml={source.html}
                loadImage={source.image}
                unsubscribing={{ options: source.unsubscribeOptions, oneClick: source.unsubscribe }}
                loadOriginal={source.original}
                loadTexts={texts}
                onAddContact={source.contacts ? (contact) => setNewContact(cardFor(contact)) : undefined}
                isContact={isContact}
                invitations={invitations}
                {...handlers}
              />
            </div>
          </main>

          {/* Small screens: writing is one tap away, not behind the menu. */}
          {!draft && !selected && (
            <button
              type="button"
              className="bg-primary text-on-primary fixed right-4 bottom-4 z-10 hidden size-14 place-items-center rounded-[18px] shadow-lg max-lg:grid"
              aria-label={t.compose}
              title={t.compose}
              onClick={() => compose()}
            >
              <Pencil size={22} />
            </button>
          )}
          {/* Keyed apart from the toast's: both come from the clock, and may share a millisecond. */}
          {draft && (
            <Composer
              key={`composer-${draft.key}`}
              initial={draft.draft}
              fresh={draft.fresh}
              identities={identities}
              contacts={contacts}
              onChange={composer.report}
              rich={settings.richText}
              upload={source.upload}
              limits={source.limits}
              onSend={(value) => composer.send(value, settings.undoSend * 1000)}
              schedule={
                source.scheduling && {
                  maxDelay: source.scheduling.maxDelay,
                  send: composer.sendLater,
                }
              }
              onSave={composer.save}
              onClose={composer.close}
              onDiscard={composer.discard}
            />
          )}
          {toast && <Toast key={`toast-${toast.id}`} text={toast.text} onUndo={toast.undo} onDismiss={dismissToast} />}

          {dialog === 'settings' && (
            <SettingsDialog
              settings={settings}
              onChange={changeSettings}
              personal={source.personal}
              identities={identities}
              onSignature={async (identity, signature) => {
                await source.setSignature(identity, signature);
                setIdentities((list) => list.map((i) => (sameAddress(i, identity) ? { ...i, signature } : i)));
              }}
              vacation={source.vacation}
              filterQuery={filterQuery}
              filters={source.filters}
              labels={labels}
              onClose={closeDialog}
            />
          )}
          {dialog === 'shortcuts' && <ShortcutsDialog onClose={closeDialog} />}
          {newContact && (
            <ContactDialog
              initial={newContact}
              editing={false}
              onSave={addContact}
              onClose={() => setNewContact(null)}
            />
          )}
          {dialog === 'label' && <LabelDialog labels={labels} onCreate={createLabel} onClose={closeDialog} />}
          {dialog === 'palette' && (
            <CommandPalette commands={commands()} onSearch={searchFromPalette} onClose={closeDialog} />
          )}
          {adminRoute && (
            <Suspense fallback={null}>
              <AdminConsole
                admin={source.admin}
                route={adminRoute}
                onNavigate={goAdmin}
                onClose={() => goAdmin(null)}
              />
            </Suspense>
          )}
        </div>
        {app === 'timu' && (
          <Suspense fallback={null}>
            <TimuApp
              me={me}
              source={source}
              onSwitch={goApp}
              onOpenAdmin={() => goAdmin({ section: 'users', dialog: null })}
              focus={timuFocus}
              onAnswerConsumed={() => setTimuFocus((f) => f && { ...f, callId: undefined })}
              menu={settings.timuMenu}
              onMenu={(timuMenu) => updateSettings({ timuMenu })}
              account={(compact) => {
                const own = accounts.find((a) => !a.shared);
                return (
                  <AccountMenu
                    compact={compact}
                    me={own ? { name: own.name, email: own.email } : me}
                    loadDetails={source.account}
                    onOpenAdmin={() => goAdmin({ section: 'users', dialog: null })}
                    onSignOut={() => onSignOut()}
                  />
                );
              }}
            />
          </Suspense>
        )}
        {calendarOpen && (
          <Suspense fallback={null}>
            <CalendarApp
              onSwitchApp={goApp}
              loadAccount={source.account}
              onOpenAdmin={() => goAdmin({ section: 'users', dialog: null })}
              calendars={source.calendars}
              contacts={contacts}
            />
          </Suspense>
        )}
        {contactsOpen && (
          <Suspense fallback={null}>
            <ContactsApp
              onSwitchApp={goApp}
              loadAccount={source.account}
              onOpenAdmin={() => goAdmin({ section: 'users', dialog: null })}
              contacts={source.contacts}
              onWrite={(to) => {
                goApp('mail');
                compose({ ...emptyDraft, to: Array.isArray(to) ? to : [to] });
              }}
            />
          </Suspense>
        )}
        {/* Outside the mail, hidden while the calendar shows: due wherever the person is. */}
        {source.calendars && <Reminders api={source.calendars} />}
      </NotificationProvider>
    </I18nOverride>
  );
}
