import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  AppState,
  BackHandler,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { composeLabels, listDate, plural, t } from '../i18n';
import type { Session } from '../shared/auth';
import {
  Action,
  Avatar,
  errorText,
  Icon,
  IconButton,
  type IconName,
  Loading,
  type Notice,
  s,
  Toast,
  useLoad,
  violet,
} from '../shared/ui';
import { Composer } from './Composer';
import { type ComposeKind, emptyOutgoing, forwardDraft, type Outgoing, replyDraft, signed } from './compose';
import { type ThreadActions, ThreadView } from './Message';
import {
  type Account,
  type Conversation,
  connectMail,
  conversation,
  type Folder,
  type Inbox,
  type Label,
  type Mail,
  type Page,
  type View as Scope,
  type Summary,
  visibleIn,
} from './mail';
import { matchesWords, plainWords, searchFilter } from './search';

export function Mailbox({ session, signOut }: { session: Session; signOut: () => void }) {
  const load = useCallback(() => connectMail(session), [session]);
  const mail = useLoad(load);
  const [selected, setSelected] = useState<Account | null>(null);
  const [choosing, setChoosing] = useState(false);
  if (!mail.value) {
    return (
      <View style={s.content}>
        <Loading {...mail} />
        {mail.error && <Action label={t.signOut} icon="log-out" onPress={signOut} />}
      </View>
    );
  }
  const account = selected ?? mail.value.accounts[0];
  return (
    <>
      <AccountView key={account.id} mail={mail.value} account={account} choose={() => setChoosing(true)} />
      <Modal visible={choosing} transparent animationType="fade" onRequestClose={() => setChoosing(false)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(25,18,42,0.38)', justifyContent: 'flex-end' }}>
          <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={() => setChoosing(false)} />
          <View
            accessibilityViewIsModal
            style={{
              backgroundColor: '#fff',
              borderTopLeftRadius: 28,
              borderTopRightRadius: 28,
              width: '100%',
              maxWidth: 620,
              maxHeight: '85%',
              alignSelf: 'center',
              paddingTop: 16,
              paddingBottom: 32,
            }}
          >
            <View style={[s.between, { paddingHorizontal: 22 }]}>
              <Text accessibilityRole="header" style={[s.title, { fontSize: 24 }]}>
                {t.myMailboxes}
              </Text>
              <IconButton label={t.close} icon="x" onPress={() => setChoosing(false)} />
            </View>
            <ScrollView contentContainerStyle={{ padding: 14, gap: 6 }}>
              {mail.value.accounts.map((a) => (
                <Pressable
                  key={a.id}
                  accessibilityRole="button"
                  accessibilityLabel={`${a.personal ? t.personalMailbox : t.sharedMailbox}, ${a.email}`}
                  accessibilityState={{ selected: account.id === a.id }}
                  style={({ pressed }) => [
                    s.inline,
                    {
                      padding: 14,
                      borderRadius: 16,
                      backgroundColor: a.id === account.id ? '#f2eefb' : '#fff',
                    },
                    pressed && s.pressed,
                  ]}
                  onPress={() => {
                    setSelected(a);
                    setChoosing(false);
                  }}
                >
                  <Icon name={a.personal ? 'user' : 'users'} color={violet} />
                  <View style={{ flex: 1, gap: 3 }}>
                    <Text style={s.muted}>{a.personal ? t.personalMailbox : t.sharedMailbox}</Text>
                    <Text style={s.bold}>{a.email}</Text>
                  </View>
                  {a.id === account.id && <Icon name="check" color={violet} />}
                </Pressable>
              ))}
              <View style={{ marginTop: 6, paddingTop: 12, borderTopWidth: 1, borderColor: '#eeebf1' }}>
                <Action label={t.signOut} icon="log-out" onPress={signOut} />
              </View>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </>
  );
}

type Screen =
  | { kind: 'list' }
  | { kind: 'thread'; row: Conversation }
  | { kind: 'compose'; compose: ComposeKind; initial: Outgoing; draftId: string | null; back: Screen };

function AccountView({ mail, account, choose }: { mail: Mail; account: Account; choose: () => void }) {
  const load = useCallback(() => mail.open(account), [mail, account]);
  const state = useLoad(load);
  if (!state.value) {
    return (
      <ScrollView>
        <Masthead title={t.inboxTitle} account={account} choose={choose} refresh={state.retry} />
        <Loading {...state} />
      </ScrollView>
    );
  }
  return <AccountScreen inbox={state.value} watch={mail.watch} choose={choose} />;
}

function Masthead({
  title,
  account,
  choose,
  refresh,
  children,
}: {
  title: string;
  account: Account;
  choose: () => void;
  refresh: () => void;
  children?: React.ReactNode;
}) {
  return (
    <View style={s.masthead}>
      <View style={s.between}>
        <Text accessibilityRole="header" style={[s.title, { flexShrink: 1 }]}>
          {title}
        </Text>
        <IconButton label={t.refresh} icon="refresh-cw" onPress={refresh} />
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t.switchMailbox(account.email)}
        onPress={choose}
        style={({ pressed }) => [s.chip, pressed && s.pressed]}
      >
        <Icon name={account.personal ? 'user' : 'users'} size={16} color={violet} />
        <Text numberOfLines={1} style={s.chipText}>
          {account.email}
        </Text>
        <Icon name="chevron-down" size={16} color={violet} />
      </Pressable>
      {children}
    </View>
  );
}

/** A list the app shows, with how its tab looks. */
type Tab = Scope & { icon: IconName; hue?: number };

const CATEGORIES = [
  { id: 'primary', keyword: null, icon: 'inbox' },
  { id: 'social', keyword: '$social', icon: 'users' },
  { id: 'promotions', keyword: '$promotions', icon: 'tag' },
  { id: 'newsletters', keyword: '$newsletters', icon: 'rss' },
] as const;
const SORTED = ['$social', '$promotions', '$newsletters'];

/**
 * The lists of a mailbox: its folders, the starred conversations and its labels; and the inbox's
 * categories, as sorted by the web app (keywords on the messages), which narrow the inbox.
 */
function tabsOf(inbox: Inbox): { main: Tab[]; categories: Tab[] } {
  const folders: Tab[] = inbox.folders.map((f) => ({
    key: f.id,
    name: f.name,
    icon: folderIcons[f.role],
    filter: { inMailbox: f.id },
    collapse: f.role !== 'drafts',
    folder: f,
    holds: (m: Summary) => !!m.mailboxIds[f.id],
  }));
  const hidden = inbox.folders.filter((f) => f.role === 'trash' || f.role === 'junk').map((f) => f.id);
  const starred: Tab = {
    key: 'starred',
    name: t.starred,
    icon: 'star',
    filter: {
      operator: 'AND',
      conditions: [
        { hasKeyword: '$flagged' },
        ...hidden.map((id) => ({ operator: 'NOT', conditions: [{ inMailbox: id }] })),
      ],
    },
    collapse: true,
    folder: null,
    holds: (m) => !!m.keywords.$flagged && !hidden.some((id) => m.mailboxIds[id]),
  };
  const labels: Tab[] = inbox.labels.map((l) => ({
    key: l.id,
    name: l.name,
    icon: 'tag',
    hue: l.hue,
    filter: { inMailbox: l.id },
    collapse: true,
    folder: null,
    holds: (m) => !!m.mailboxIds[l.id],
  }));
  const inboxFolder = inbox.inboxFolder;
  const categories: Tab[] = CATEGORIES.map(({ id, keyword, icon }) => ({
    key: `${inboxFolder.id}:${id}`,
    name: t.categories[id],
    icon,
    filter: {
      operator: 'AND',
      conditions: [
        { inMailbox: inboxFolder.id },
        keyword ? { hasKeyword: keyword } : { operator: 'NOT', conditions: SORTED.map((k) => ({ hasKeyword: k })) },
      ],
    },
    collapse: true,
    folder: inboxFolder,
    holds: (m) =>
      !!m.mailboxIds[inboxFolder.id] && (keyword ? !!m.keywords[keyword] : !SORTED.some((k) => m.keywords[k])),
  }));
  const [first, ...rest] = folders;
  return { main: [first, starred, ...rest, ...labels], categories };
}

/** A label's colors, as the web app draws them from its hue. */
const labelColors = (hue: number) => ({ backgroundColor: `hsl(${hue}, 70%, 94%)`, color: `hsl(${hue}, 50%, 30%)` });

const rowKey = (row: Conversation) => `${row.latest.threadId}/${row.latest.id}`;

/** The conversations of a view (matching a search), a page at a time, with local changes applied. */
function useList(inbox: Inbox, view: Scope, search: string) {
  const key = `${view.key}\n${search}`;
  // null: the search matches nothing (in:… a folder this mailbox lacks).
  const filter = search.trim() ? searchFilter(search, (role) => inbox.folder(role as Folder['role'])) : null;
  const nothing = filter === null && !!search.trim();
  const [state, setState] = useState<{ key: string; page: Page } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the view and the search; attempt is the retry.
  useEffect(() => {
    let active = true;
    setError('');
    setBusy(true);
    (nothing ? Promise.resolve({ list: [], more: false, next: 0 }) : inbox.page(view, filter))
      .then(
        (page) => active && setState({ key, page }),
        (e) => active && setError(errorText(e)),
      )
      .finally(() => active && setBusy(false));
    return () => {
      active = false;
    };
  }, [inbox, key, attempt]);
  const loaded = state?.key === key ? state.page : null;
  // The mail server matches accents as typed: free words are also looked for in loaded messages.
  const page = useMemo(() => {
    const words = loaded && search.trim() ? plainWords(search) : null;
    if (!loaded || !words) {
      return loaded;
    }
    const found = new Set(loaded.list.flatMap((r) => r.messages.map((m) => m.threadId)));
    const extra = new Map<string, Summary[]>();
    for (const m of inbox.cached()) {
      if (found.has(m.threadId) || !view.holds(m) || !matchesWords(m, words)) {
        continue;
      }
      const group = view.collapse ? m.threadId : m.id;
      extra.set(group, [...(extra.get(group) ?? []), m]);
    }
    if (!extra.size) {
      return loaded;
    }
    // The rest of each conversation found, as far as it was loaded.
    if (view.collapse) {
      for (const m of inbox.cached()) {
        const thread = extra.get(m.threadId);
        if (thread && visibleIn(m, view) && !thread.some((x) => x.id === m.id)) {
          thread.push(m);
        }
      }
    }
    const rows = [...extra.values()].map((messages) => {
      const latest = messages.reduce((a, b) => (a.receivedAt > b.receivedAt ? a : b));
      return conversation(latest, messages, view);
    });
    const list = [...loaded.list, ...rows].sort((a, b) => b.latest.receivedAt.localeCompare(a.latest.receivedAt));
    return { ...loaded, list };
  }, [loaded, search, inbox, view]);
  const edit = (change: (list: Conversation[]) => Conversation[]) =>
    setState((st) => st && { ...st, page: { ...st.page, list: change(st.page.list) } });
  return {
    page,
    error,
    busy,
    refresh: () => setAttempt((n) => n + 1),
    /** Reads what is loaded again, quietly: what changed on the server shows, nothing else moves. */
    async sync() {
      if (!page) {
        return;
      }
      try {
        const fresh = await inbox.page(view, filter, 0, Math.max(page.list.length, 30));
        setState((st) => (st && st.key === key ? { key, page: fresh } : st));
      } catch {
        // The next change or a pull to refresh tries again.
      }
    },
    async more() {
      if (!page || busy) {
        return;
      }
      setBusy(true);
      setError('');
      try {
        const next = await inbox.page(view, filter, page.next);
        setState((st) => {
          if (!st || st.key !== key) {
            return st;
          }
          const rows = new Map(st.page.list.map((r) => [rowKey(r), r]));
          for (const r of next.list) {
            rows.set(rowKey(r), r);
          }
          return { key, page: { ...next, list: [...rows.values()] } };
        });
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    },
    /** Sets a keyword on some messages of the loaded conversations, as the server will have it. */
    keyword(ids: string[], keyword: string, on: boolean) {
      const changed = new Set(ids);
      edit((list) =>
        list.map((row) => {
          if (!row.messages.some((m) => changed.has(m.id))) {
            return row;
          }
          const touch = (m: Summary) => (changed.has(m.id) ? { ...m, keywords: { ...m.keywords, [keyword]: on } } : m);
          return conversation(touch(row.latest), row.messages.map(touch), view);
        }),
      );
    },
    /** Takes rows out, and returns how to put them back where they were. */
    remove(keys: string[]) {
      let removed: { row: Conversation; index: number }[] = [];
      edit((list) => {
        removed = list.flatMap((row, index) => (keys.includes(rowKey(row)) ? [{ row, index }] : []));
        return list.filter((row) => !keys.includes(rowKey(row)));
      });
      return () =>
        edit((list) => {
          const copy = [...list];
          for (const { row, index } of removed) {
            if (!copy.some((r) => rowKey(r) === rowKey(row))) {
              copy.splice(Math.min(index, copy.length), 0, row);
            }
          }
          return copy;
        });
    },
  };
}

function AccountScreen({ inbox, watch, choose }: { inbox: Inbox; watch: Mail['watch']; choose: () => void }) {
  const tabs = tabsOf(inbox);
  const views = [...tabs.main, ...tabs.categories];
  const [viewKey, setViewKey] = useState(views[0].key);
  const view = views.find((v) => v.key === viewKey) ?? views[0];
  const inboxId = tabs.main[0].key;
  const inInbox =
    view.folder?.id === inboxId && view.collapse && (view.key === inboxId || viewKey.startsWith(`${inboxId}:`));
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const list = useList(inbox, view, search);
  const [screen, setScreen] = useState<Screen>({ kind: 'list' });
  const [notice, setNotice] = useState<Notice | null>(null);
  // Rows chosen with a long press: while any is, a tap chooses rather than opens.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const selecting = selected.size > 0;
  const chosen = list.page?.list.filter((r) => selected.has(rowKey(r))) ?? [];
  const dismiss = useCallback(() => setNotice(null), []);
  const [counts, setCounts] = useState<Record<string, number>>(() =>
    Object.fromEntries(inbox.folders.map((f) => [f.id, f.unread])),
  );
  // Bumped when the server says mail changed: the list and the counts are read again.
  const [changes, setChanges] = useState(0);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Changes come in bursts (a message filed, then read): read once they settle.
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setChanges((n) => n + 1), 400);
    };
    let stop = watch(changed);
    // In the background the stream is let go; back in front, it opens again and catches up.
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        stop();
        stop = watch(changed);
        changed();
      } else if (state === 'background') {
        stop();
        stop = () => undefined;
      }
    });
    return () => {
      clearTimeout(timer);
      stop();
      sub.remove();
    };
  }, [watch]);

  const sync = list.sync;
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new change reads again, not a new list.
  useEffect(() => {
    if (!changes) {
      return;
    }
    void sync();
    inbox.counts().then(setCounts, () => undefined);
  }, [changes, inbox]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: another view or search lets the selection go.
  useEffect(() => setSelected(new Set()), [view.key, search]);
  useEffect(() => {
    if (!selecting || screen.kind !== 'list') {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setSelected(new Set());
      return true;
    });
    return () => sub.remove();
  }, [selecting, screen.kind]);

  useEffect(() => {
    if (screen.kind !== 'thread') {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setScreen({ kind: 'list' });
      return true;
    });
    return () => sub.remove();
  }, [screen.kind]);

  function compose(kind: ComposeKind, initial: Outgoing, draftId: string | null = null) {
    // A draft has its signature already, if any.
    if (kind !== 'draft') {
      initial = { ...initial, body: signed(initial.body, inbox.signature) };
    }
    setScreen((current) => ({
      kind: 'compose',
      compose: kind,
      initial,
      draftId,
      back: current.kind === 'compose' ? current.back : current,
    }));
  }

  async function openDraft(id: string) {
    try {
      const d = await inbox.read(id);
      compose(
        'draft',
        {
          ...emptyOutgoing,
          to: d.to ?? [],
          cc: d.cc ?? [],
          bcc: d.bcc ?? [],
          subject: d.subject,
          body: d.body,
          attachments: d.attachments,
          inReplyTo: d.inReplyTo,
          references: d.references,
        },
        d.id,
      );
    } catch (e) {
      setNotice({ text: errorText(e) });
    }
  }

  function toggleChosen(row: Conversation) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(rowKey(row))) {
        next.delete(rowKey(row));
      } else {
        next.add(rowKey(row));
      }
      return next;
    });
  }

  /**
   * Sets a keyword on messages, with an undo that puts back what each had: one already starred
   * stays starred when starring is undone.
   */
  async function setKeyword(ids: string[], keyword: string, on: boolean, text: string) {
    const was = new Map(
      (list.page?.list ?? []).flatMap((r) => r.messages).map((m) => [m.id, !!m.keywords[keyword]] as const),
    );
    const changed = ids.filter((id) => was.get(id) !== on);
    if (!changed.length) {
      return;
    }
    list.keyword(changed, keyword, on);
    try {
      await inbox.mark(changed, keyword, on);
      setNotice({
        text,
        undo: () => {
          list.keyword(changed, keyword, !on);
          inbox.mark(changed, keyword, !on).catch((e) => setNotice({ text: errorText(e) }));
        },
      });
    } catch (e) {
      list.keyword(changed, keyword, !on);
      setNotice({ text: errorText(e) });
    }
  }

  /** What the selection bar does to the chosen conversations. */
  const bulk = {
    read(on: boolean) {
      const ids = chosen.flatMap((r) => (on ? r.messages.map((m) => m.id) : r.filed.length ? r.filed : [r.latest.id]));
      setSelected(new Set());
      void setKeyword(ids, '$seen', on, plural(chosen.length, on ? t.markedRead : t.markedUnread));
    },
    star(on: boolean) {
      const ids = chosen.flatMap((r) =>
        on ? [r.latest.id] : r.messages.filter((m) => m.keywords.$flagged).map((m) => m.id),
      );
      setSelected(new Set());
      void setKeyword(ids, '$flagged', on, plural(chosen.length, on ? t.starredMany : t.unstarredMany));
    },
    move(to: Folder | null) {
      setSelected(new Set());
      moveRows(chosen, to);
    },
  };

  function select(row: Conversation) {
    if (selecting) {
      return toggleChosen(row);
    }
    if (!view.collapse && row.latest.keywords.$draft && inbox.sender) {
      return void openDraft(row.latest.id);
    }
    setScreen({ kind: 'thread', row });
    const unread = row.messages.filter((m) => !m.keywords.$seen).map((m) => m.id);
    if (unread.length) {
      list.keyword(unread, '$seen', true);
      inbox.mark(unread, '$seen', true).catch(() => list.keyword(unread, '$seen', false));
    }
  }

  /** Moves conversations out of the view, with an undo; destroys their messages when `to` is null. */
  function moveRows(rows: Conversation[], to: Folder | null) {
    const from = view.folder;
    const ids = rows.flatMap((r) => r.filed);
    // A move needs the folder the messages leave, for the undo too.
    const move = to && from ? { from, to } : null;
    if (!ids.length || (to && !move)) {
      return;
    }
    const restore = list.remove(rows.map(rowKey));
    setScreen({ kind: 'list' });
    const done = move ? inbox.move(ids, move.from.id, move.to.id) : inbox.destroy(ids);
    done.then(
      () =>
        setNotice({
          text:
            rows.length > 1
              ? plural(rows.length, !to ? t.deletedMany : to.role === 'trash' ? t.trashedMany : t.movedMany).replace(
                  '{folder}',
                  to?.name ?? '',
                )
              : !to
                ? t.deleted
                : to.role === 'trash'
                  ? t.trashed
                  : t.movedTo(to.name),
          undo: move
            ? () => {
                restore();
                inbox.move(ids, move.to.id, move.from.id).catch((e) => setNotice({ text: errorText(e) }));
              }
            : undefined,
        }),
      (e) => {
        restore();
        setNotice({ text: errorText(e) });
      },
    );
  }

  const actions: ThreadActions = {
    reply: (m, all) =>
      inbox.sender
        ? compose(all ? 'replyAll' : 'reply', replyDraft(m, inbox.sender, all, composeLabels))
        : setNotice({ text: t.cannotSend }),
    forward: (m) => compose('forward', forwardDraft(m, m.attachments, composeLabels)),
    write: (draft) => (inbox.sender ? compose('new', draft) : setNotice({ text: t.cannotSend })),
    editDraft: (m) => void openDraft(m.id),
    async mark(_row, ids, keyword, on) {
      await inbox.mark(ids, keyword, on);
      list.keyword(ids, keyword, on);
    },
    move: (row, to) => moveRows([row], to),
    async label(row, add, remove) {
      await inbox.label(
        row.messages.map((m) => m.id),
        add,
        remove,
      );
      void list.sync();
    },
  };

  if (screen.kind === 'compose') {
    const back = screen.back;
    const leave = () => {
      if (view.folder?.role === 'drafts') {
        list.refresh();
      }
      setScreen(back);
    };
    return (
      <View style={{ flex: 1 }}>
        <Composer
          inbox={inbox}
          kind={screen.compose}
          initial={screen.initial}
          draftId={screen.draftId}
          close={leave}
          saved={() => {
            setNotice({ text: t.draftSaved });
            leave();
          }}
          sent={(o) => {
            if (o.answering) {
              list.keyword([o.answering.id], o.answering.keyword, true);
            }
            if (view.folder?.role === 'sent') {
              list.refresh();
            }
            setNotice({ text: t.sent });
            leave();
          }}
        />
        <Toast notice={notice} dismiss={dismiss} />
      </View>
    );
  }

  if (screen.kind === 'thread') {
    return (
      <View style={{ flex: 1 }}>
        <ThreadView
          key={rowKey(screen.row) + changes}
          inbox={inbox}
          row={screen.row}
          view={view}
          back={() => setScreen({ kind: 'list' })}
          actions={actions}
        />
        <Toast notice={notice} dismiss={dismiss} />
      </View>
    );
  }

  const title = inInbox ? t.inboxTitle : view.name;
  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: 110 }}
        refreshControl={
          <RefreshControl refreshing={list.busy && !!list.page} onRefresh={list.refresh} tintColor={violet} />
        }
      >
        {selecting ? (
          <SelectionBar
            inbox={inbox}
            view={view}
            rows={chosen}
            all={list.page?.list.length ?? 0}
            selectAll={() => setSelected(new Set(list.page?.list.map(rowKey)))}
            clear={() => setSelected(new Set())}
            bulk={bulk}
          />
        ) : (
          <Masthead title={title} account={inbox.account} choose={choose} refresh={list.refresh}>
            <View style={s.search}>
              <Icon name="search" size={18} color="#736b84" />
              <TextInput
                accessibilityLabel={t.search}
                placeholder={t.searchIn(view.name)}
                placeholderTextColor="#8a8497"
                value={query}
                onChangeText={setQuery}
                onSubmitEditing={() => setSearch(query)}
                returnKeyType="search"
                autoCorrect={false}
                style={[s.fieldInput, { minHeight: 44 }]}
              />
              {!!(query || search) && (
                <IconButton
                  label={t.clearSearch}
                  icon="x"
                  onPress={() => {
                    setQuery('');
                    setSearch('');
                  }}
                />
              )}
            </View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
              {tabs.main.map((v) => {
                const active = v.key === view.key || (v.key === inboxId && inInbox);
                const count =
                  v.folder && !['sent', 'drafts', 'trash'].includes(v.folder.role) ? counts[v.folder.id] : 0;
                return (
                  <Pressable
                    key={v.key}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    onPress={() => setViewKey(v.key)}
                    style={({ pressed }) => [s.tab, active && s.tabActive, pressed && s.pressed]}
                  >
                    <Icon
                      name={v.icon}
                      size={15}
                      color={active ? '#fff' : v.hue !== undefined ? labelColors(v.hue).color : violet}
                    />
                    <Text style={[s.chipText, active && s.white]}>{v.name}</Text>
                    {!!count && (
                      <Text
                        accessibilityLabel={plural(count, t.unreadCount)}
                        style={[s.badge, active && s.badgeActive]}
                      >
                        {count}
                      </Text>
                    )}
                  </Pressable>
                );
              })}
            </ScrollView>
            {inInbox && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                {[tabs.main[0], ...tabs.categories].map((v) => {
                  const active = v.key === view.key;
                  return (
                    <Pressable
                      key={v.key}
                      accessibilityRole="tab"
                      accessibilityState={{ selected: active }}
                      aria-selected={active}
                      onPress={() => setViewKey(v.key)}
                      style={({ pressed }) => [s.subTab, active && s.subTabActive, pressed && s.pressed]}
                    >
                      <Text style={[s.subTabText, active && { color: violet }]}>
                        {v.key === inboxId ? t.allMail : v.name}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
          </Masthead>
        )}
        {list.page ? (
          <MessageList
            page={list.page}
            view={view}
            me={inbox.sender ?? inbox.account.email}
            labels={inbox.labels}
            search={search}
            select={select}
            selected={selected}
            choose={toggleChosen}
            more={list.more}
            busy={list.busy}
            error={list.error}
          />
        ) : (
          <Loading error={list.error} retry={list.refresh} />
        )}
      </ScrollView>
      {inbox.sender && !selecting && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t.newMessage}
          onPress={() => compose('new', emptyOutgoing)}
          style={({ pressed }) => [s.fab, pressed && s.pressed]}
        >
          <Icon name="edit-3" color="#fff" />
          <Text style={[s.actionText, s.white]}>{t.write}</Text>
        </Pressable>
      )}
      <Toast notice={notice} dismiss={dismiss} />
    </View>
  );
}

const folderIcons: Record<Folder['role'], IconName> = {
  inbox: 'inbox',
  drafts: 'file-text',
  sent: 'send',
  archive: 'archive',
  junk: 'alert-octagon',
  trash: 'trash-2',
  personal: 'lock',
};

/** In place of the masthead while rows are chosen: what to do with them. */
function SelectionBar({
  inbox,
  view,
  rows,
  all,
  selectAll,
  clear,
  bulk,
}: {
  inbox: Inbox;
  view: Scope;
  rows: Conversation[];
  all: number;
  selectAll: () => void;
  clear: () => void;
  bulk: { read: (on: boolean) => void; star: (on: boolean) => void; move: (to: Folder | null) => void };
}) {
  const role = view.folder?.role;
  const archive = inbox.folders.find((f) => f.role === 'archive');
  const trash = inbox.folders.find((f) => f.role === 'trash');
  const inbound = inbox.inboxFolder;
  const unread = rows.some((r) => r.unread);
  const starred = rows.length > 0 && rows.every((r) => r.flagged);
  const [confirm, setConfirm] = useState(false);
  const deleteForever = role === 'trash' || !trash;
  return (
    <View style={[s.masthead, { gap: 10 }]}>
      <View style={s.between}>
        <View style={[s.inline, { flexShrink: 1 }]}>
          <IconButton label={t.close} icon="x" onPress={clear} />
          <Text
            accessibilityRole="header"
            accessibilityLiveRegion="polite"
            numberOfLines={1}
            style={[s.bold, { fontSize: 20, flexShrink: 1 }]}
          >
            {plural(rows.length, t.selectedCount)}
          </Text>
        </View>
        {rows.length < all && <Action label={t.selectAll} onPress={selectAll} />}
      </View>
      <View style={[s.inline, { gap: 0, flexWrap: 'wrap' }]}>
        <IconButton
          label={unread ? t.markRead : t.markUnread}
          icon={unread ? 'eye' : 'mail'}
          onPress={() => bulk.read(unread)}
        />
        <IconButton
          label={starred ? t.unflag : t.flag}
          icon="star"
          color={starred ? '#c27a00' : undefined}
          onPress={() => bulk.star(!starred)}
        />
        {view.folder &&
          (role === 'archive' || role === 'trash' || role === 'junk' ? (
            <IconButton label={t.backToInbox} icon="inbox" onPress={() => bulk.move(inbound)} />
          ) : (
            archive &&
            role !== 'sent' &&
            role !== 'drafts' && <IconButton label={t.archive} icon="archive" onPress={() => bulk.move(archive)} />
          ))}
        {view.folder && (
          <IconButton
            label={deleteForever ? t.deleteForever : t.delete}
            icon="trash-2"
            onPress={() => (trash && !deleteForever ? bulk.move(trash) : setConfirm(true))}
          />
        )}
      </View>
      {confirm && (
        <View style={s.reply}>
          <Text style={s.bold}>{plural(rows.length, t.confirmDeleteMany)}</Text>
          <View style={[s.inline, { flexWrap: 'wrap' }]}>
            <Action danger icon="trash-2" label={t.deleteForever} onPress={() => bulk.move(null)} />
            <Action label={t.cancel} onPress={() => setConfirm(false)} />
          </View>
        </View>
      )}
    </View>
  );
}

/** Who a conversation is with, as its row names them: "Léa, moi (3)". */
function participants(row: Conversation, me: string, outgoing: boolean) {
  if (outgoing) {
    return t.labelled(t.to, row.latest.to?.map((a) => a.name || a.email).join(', ') || t.noRecipient);
  }
  const names: string[] = [];
  for (const m of row.messages) {
    const a = m.from?.[0];
    if (!a) {
      continue;
    }
    const name = a.email.toLowerCase() === me.toLowerCase() ? t.me : (a.name || a.email).split(' ')[0];
    if (!names.includes(name)) {
      names.push(name);
    }
  }
  return names.join(', ') || t.unknownSender;
}

function MessageList({
  page,
  view,
  me,
  labels,
  search,
  select,
  selected,
  choose,
  more,
  busy,
  error,
}: {
  page: Page;
  view: Scope;
  me: string;
  labels: Label[];
  search: string;
  select: (row: Conversation) => void;
  selected: Set<string>;
  /** Adds the row to the selection, or takes it out (a long press). */
  choose: (row: Conversation) => void;
  more: () => void;
  busy: boolean;
  error: string;
}) {
  if (!page.list.length) {
    return (
      <View style={[s.content, { alignItems: 'center', paddingVertical: 60 }]}>
        <Icon name={search ? 'search' : ((view as Tab).icon ?? 'inbox')} size={32} color={violet} />
        <Text style={s.muted}>{search ? t.noMatch(search) : t.emptyFolder}</Text>
      </View>
    );
  }
  const outgoing = view.folder?.role === 'sent' || view.folder?.role === 'drafts';
  const now = new Date();
  let group = '';
  return (
    <>
      {page.list.map((row) => {
        const m = row.latest;
        const date = listDate(new Date(m.receivedAt), now);
        const showGroup = group !== date.group;
        group = date.group;
        const person = outgoing ? m.to?.[0] : m.from?.[0];
        const unread = !outgoing && row.unread;
        const count = row.messages.length;
        const isChosen = selected.has(rowKey(row));
        return (
          <Fragment key={rowKey(row)}>
            {showGroup && (
              <Text accessibilityRole="header" style={s.section}>
                {group}
              </Text>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityState={selected.size ? { selected: isChosen } : undefined}
              aria-selected={selected.size ? isChosen : undefined}
              accessibilityHint={selected.size ? undefined : t.longPressToSelect}
              accessibilityActions={[{ name: 'longpress', label: t.select }]}
              onAccessibilityAction={() => choose(row)}
              onPress={() => select(row)}
              onLongPress={() => choose(row)}
              delayLongPress={350}
              style={({ pressed }) => [s.entry, isChosen && s.chosen, pressed && s.pressed]}
            >
              {isChosen ? (
                <View style={[s.avatar, { backgroundColor: violet }]}>
                  <Icon name="check" color="#fff" />
                </View>
              ) : (
                <Avatar name={person?.name} address={person?.email} />
              )}
              <View style={s.entryBody}>
                <View style={s.between}>
                  <Text numberOfLines={1} style={[s.sender, unread && { fontWeight: '700' }]}>
                    {participants(row, me, outgoing)}
                    {count > 1 && <Text style={s.time}>{`  ${count}`}</Text>}
                  </Text>
                  <View style={s.inline}>
                    {row.answered && <Icon name="corner-up-left" size={13} color="#716a80" />}
                    {row.forwarded && <Icon name="corner-up-right" size={13} color="#716a80" />}
                    {row.hasAttachment && <Icon name="paperclip" size={13} color="#716a80" />}
                    {row.flagged && <Icon name="star" size={13} color="#c27a00" />}
                    {unread && <View accessibilityLabel={t.unread} style={s.dot} />}
                    <Text style={s.time}>{date.stamp}</Text>
                  </View>
                </View>
                <Text style={[s.subject, unread && { fontWeight: '600' }]} numberOfLines={1}>
                  {m.keywords.$draft && <Text style={{ color: '#a32d43' }}>{t.draftPrefix}</Text>}
                  {m.subject || t.noSubject}
                </Text>
                {!!m.preview && (
                  <Text style={s.snippet} numberOfLines={1}>
                    {m.preview}
                  </Text>
                )}
                {(() => {
                  const on = labels.filter((l) => l.id !== view.key && row.messages.some((x) => x.mailboxIds[l.id]));
                  return on.length > 0 ? (
                    <View style={[s.inline, { gap: 4, flexWrap: 'wrap', marginTop: 2 }]}>
                      {on.map((l) => (
                        <Text key={l.id} style={[s.labelChip, labelColors(l.hue)]}>
                          {l.name}
                        </Text>
                      ))}
                    </View>
                  ) : null;
                })()}
              </View>
            </Pressable>
          </Fragment>
        );
      })}
      {!!error && <Text style={[s.error, { padding: 16 }]}>{error}</Text>}
      {page.more && (
        <View style={s.content}>
          <Action label={t.olderMessages} onPress={more} disabled={busy} />
        </View>
      )}
    </>
  );
}
