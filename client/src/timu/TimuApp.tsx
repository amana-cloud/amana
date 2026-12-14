import {
  QueryClient,
  QueryClientProvider,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  ArrowLeft,
  Bell,
  BellOff,
  Check,
  ChevronDown,
  Compass,
  Hash,
  Lock,
  LockKeyhole,
  Plus,
  Search,
  Settings2,
  SquarePen,
  Users,
  X,
} from 'lucide-react';
import { lazy, type ReactNode, Suspense, useContext, useEffect, useId, useRef, useState } from 'react';
import { onKeys } from '../account/deviceCommands';
import { useIdentity } from '../account/IdentityPanel';
import type { AppId } from '../apps';
import { AppMenu, AppRail, type MenuMode } from '../components/AppRail';
import { IconButton } from '../components/IconButton';
import { Modal, ModalHeader } from '../components/Modal';
import { useOwnProfile } from '../components/Profile';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import { navigate, usePathname } from '../location';
import type { AccountSource } from '../mail/source';
import type { Colleague, Contact } from '../types';
import {
  type Admission,
  type Conversation,
  type Notify,
  nextPage,
  type Presence,
  type QuotedMessage,
  type TimuApi,
  type TimuEvent,
} from './api';
import { BrowseChannels, ChannelSettings } from './Channels';
import { ChatHistory } from './ChatHistory';
import { CustomEmojiFeed } from './customEmoji';
import type { Mentionable } from './mentions';
import { PersonAvatar as Avatar, type TimuContact } from './PersonAvatar';
import { PresenceContext, PresenceFeed, usePresence } from './presence';
import { chatPath } from './route';
import { SearchDialog } from './SearchDialog';
import './timu.css';

const CallRoom = lazy(() => import('./CallRoom'));

interface Props {
  source: AccountSource;
  me: Contact;
  onSwitch: (app: AppId) => void;
  onOpenAdmin: () => void;
  /** The menu in full, like the mail's, or reduced to the rail. */
  menu: MenuMode;
  onMenu: (menu: MenuMode) => void;
  /** The account menu, its avatar alone in the rail. */
  account: (compact: boolean) => ReactNode;
  /** A conversation to show, asked from outside (a notification): `at` tells two asks apart. */
  onAnswerConsumed?: () => void;
  focus?: { id: string; thread?: string; callId?: string; at: number };
}

const colleagueName = (person: Colleague) =>
  [person.firstName, person.lastName].filter(Boolean).join(' ') || person.username;

/** How often the list and the unread counts are read again without being told of a change. */
const FALLBACK = 60_000;

/** What a change makes stale: read again if shown, when next shown otherwise. */
function refresh(client: QueryClient, event: TimuEvent) {
  switch (event.kind) {
    case 'message':
      void client.invalidateQueries({ queryKey: ['messages', event.conversation_id] });
      // A reply changes its thread, and the count shown on the message it answers.
      if (event.parent_id) {
        void client.invalidateQueries({ queryKey: ['replies', event.conversation_id, event.parent_id] });
      }
      void client.invalidateQueries({ queryKey: ['unread'] });
      break;
    case 'reaction':
      void client.invalidateQueries({ queryKey: ['messages', event.conversation_id] });
      void client.invalidateQueries({ queryKey: ['replies', event.conversation_id] });
      break;
    case 'call':
      void client.invalidateQueries({ queryKey: ['call', event.conversation_id] });
      break;
    case 'conversation':
      void client.invalidateQueries({ queryKey: ['conversations'] });
      void client.invalidateQueries({ queryKey: ['publicChannels'] });
      break;
    case 'read':
      void client.invalidateQueries({ queryKey: ['unread'] });
      break;
    case 'resync':
      void client.invalidateQueries();
      break;
  }
}

export default function TimuApp(props: Props) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1 } } }));
  return (
    <QueryClientProvider client={client}>
      <PresenceFeed api={props.source.timu}>
        <CustomEmojiFeed api={props.source.timu}>
          <Chat {...props} />
        </CustomEmojiFeed>
      </PresenceFeed>
    </QueryClientProvider>
  );
}

function Chat({ source, me, onSwitch, onOpenAdmin, menu, onMenu, account, focus, onAnswerConsumed }: Props) {
  const { t } = useI18n();
  const client = useQueryClient();
  const presence = useContext(PresenceContext);
  const [statusOpen, setStatusOpen] = useState(false);
  const [channelDialog, setChannelDialog] = useState<'browse' | 'create' | 'edit' | null>(null);
  /** The dialog of how the person hears the conversation open. */
  const [hearing, setHearing] = useState(false);
  /** A channel an administrator manages from the list of them all, not the one open. */
  const [managed, setManaged] = useState<Conversation | null>(null);
  const path = usePathname();
  const [, , routeId, , threadId] = path.split('/');
  const composing = path === '/chat/new';
  const roomId = composing ? undefined : routeId;
  const showPane = !!routeId;
  // A newly created room or a search hit may not be in the loaded sidebar pages yet.
  const [selected, remember] = useState<Conversation>();
  const [membersOpen, setMembersOpen] = useState(() => window.matchMedia('(min-width: 1200px)').matches);
  const [finding, setFinding] = useState(false);
  const [target, setTarget] = useState<{ id: string; thread: string } | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  /** The colleagues chosen for a new conversation: one for a direct message, more for a group. */
  const [recipients, setRecipients] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<Record<string, { body?: string; quote?: QuotedMessage }>>({});
  const composer = (key: string) => ({
    body: drafts[key]?.body ?? '',
    quote: drafts[key]?.quote,
    setBody: (body: string) => setDrafts((old) => ({ ...old, [key]: { ...old[key], body } })),
    setQuote: (quote?: QuotedMessage) => setDrafts((old) => ({ ...old, [key]: { ...old[key], quote } })),
  });
  /** The thread open beside the conversation: the message it answers. */
  const thread = threadId ?? null;
  const people = useQuery({
    queryKey: ['people'],
    queryFn: () => source.personal.settings(),
    staleTime: FALLBACK,
    refetchInterval: FALLBACK,
  });
  // Read again as Timu tells of changes; now and then too, should its events not get through.
  const unread = useQuery({ queryKey: ['unread'], queryFn: () => source.timu.unread(), refetchInterval: FALLBACK });
  const unreadOf = (row: Conversation) => unread.data?.find((u) => u.conversation_id === row.id);
  const list = useInfiniteQuery({
    queryKey: ['conversations'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => source.timu.list(pageParam),
    getNextPageParam: nextPage,
    refetchInterval: FALLBACK,
  });
  useEffect(() => source.timu.subscribe((event) => refresh(client, event)), [source.timu, client]);
  // What Timu offers the person: encrypting conversations, once every app reads them.
  const timuMe = useQuery({ queryKey: ['timu-me'], queryFn: () => source.timu.me(), staleTime: FALLBACK });
  // Keys came to this browser: encrypted messages it could not read may be read now.
  const subject = people.data?.id;
  useEffect(
    () =>
      subject
        ? onKeys(subject, () => {
            void client.invalidateQueries({ queryKey: ['messages'] });
            void client.invalidateQueries({ queryKey: ['replies'] });
          })
        : undefined,
    [subject, client],
  );
  const [encrypting, setEncrypting] = useState(false);
  /** A new direct conversation is asked encrypted: the one these people share becomes so. */
  const [startEncrypted, setStartEncrypted] = useState(false);
  // Whether this browser reads encrypted conversations: else, in one, the way to.
  const { identity } = useIdentity(source.personal);
  const ownIdentity = identity.data;
  const rows = list.data?.pages.flat() ?? [];
  const active = roomId
    ? (rows.find((row) => row.id === roomId) ?? (selected?.id === roomId ? selected : undefined))
    : composing
      ? undefined
      : rows[0];
  const setThread = (next: string | null) => {
    if (active) {
      navigate(chatPath(active.id, next));
    }
  };
  const directId = active && !active.name ? active.id : null;
  const call = useQuery({
    queryKey: ['call', directId],
    queryFn: directId ? () => source.timu.currentCall(directId) : skipToken,
    refetchInterval: FALLBACK,
  });
  const [session, setSession] = useState<(Admission & { title: string }) | null>(null);
  const connect = useMutation({
    mutationFn: async ({ id, existing, title }: { id: string; existing: string | null; title: string }) => {
      const room = existing ?? (await source.timu.startCall(id));
      return { ...(await source.timu.joinCall(id, room)), title };
    },
    onSuccess: setSession,
    onSettled: (_data, _error, { id }) => {
      void client.invalidateQueries({ queryKey: ['call', id] });
    },
  });
  const own = useOwnProfile()?.profile;
  const contacts = new Map(
    people.data?.colleagues.map((p) => [
      p.id,
      { name: colleagueName(p), email: p.username, photoSubject: p.hasPhoto ? p.id : undefined, subject: p.id },
    ]),
  );
  const person = (id: string): TimuContact =>
    id === people.data?.id
      ? {
          ...me,
          photo: own?.photo,
          name: [own?.firstName, own?.lastName].filter(Boolean).join(' ') || me.name,
          subject: id,
        }
      : (contacts.get(id) ?? { name: id, email: id });
  /** What a conversation's messages name beyond its people: in a channel everyone, those around, and groups. */
  const beyondPeople = (row: Conversation): Mentionable[] =>
    row.name
      ? [
          { id: 'broadcast:channel', name: t.timuEveryone, username: 'channel' },
          { id: 'broadcast:here', name: t.timuAround, username: 'here' },
          ...(people.data?.groups ?? [])
            .filter((g) => g.members.some((m) => row.members.includes(m)))
            .map((g) => ({ id: `group:${g.id}`, name: t.timuGroup(g.name), username: g.name })),
        ]
      : [];
  const mentionable = (id: string): Mentionable => {
    const colleague = people.data?.colleagues.find((p) => p.id === id);
    return { id, name: person(id).name, username: colleague?.username ?? id };
  };
  // A bookmarked room can be on a later sidebar page.
  useEffect(() => {
    if (roomId && !active && list.hasNextPage && !list.isFetching && !list.isError) {
      void list.fetchNextPage();
    }
  }, [roomId, active, list]);
  useEffect(() => {
    if (!roomId && !composing && active && window.matchMedia('(min-width: 768px)').matches) {
      navigate(chatPath(active.id), { replace: true });
    }
  }, [roomId, composing, active]);
  const self = people.data
    ? { id: people.data.id, name: person(people.data.id).name, username: me.email.split('@')[0] }
    : undefined;
  const title = (row: Conversation) =>
    row.name ??
    row.members
      .filter((id) => id !== people.data?.id)
      .map((id) => person(id).name)
      .join(', ');
  const answered = useRef<number | null>(null);
  useEffect(() => {
    if (!focus?.callId || active?.id !== focus.id || answered.current === focus.at) {
      return;
    }
    answered.current = focus.at;
    onAnswerConsumed?.();
    connect.mutate({ id: active.id, existing: focus.callId, title: title(active) });
  });

  const select = (row: Conversation, nextThread?: string | null) => {
    setTarget(null);
    remember(row);
    navigate(chatPath(row.id, nextThread));
    if (!window.matchMedia('(min-width: 1200px)').matches) {
      setMembersOpen(false);
    }
  };
  const open = useMutation({
    mutationFn: (ids: string[]) => source.timu.openDirect(ids, startEncrypted),
    onSuccess: (row) => {
      select(row);
      setSearch('');
      setRecipients([]);
      void client.invalidateQueries({ queryKey: ['conversations'] });
    },
  });
  const choices =
    people.data?.colleagues.filter((p) =>
      `${colleagueName(p)} ${p.username}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
    ) ?? [];
  const peerId = (row: Conversation) => row.members.find((id) => id !== people.data?.id) ?? row.id;
  /** A direct conversation of more than two: a group, shown by the number of the others. */
  const group = (row: Conversation, size: number) => (
    <span
      className="bg-canvas-inset text-fg-muted grid flex-none place-items-center rounded-full font-semibold"
      style={{ width: size, height: size, fontSize: Math.max(10, size * 0.38) }}
      aria-hidden="true"
    >
      {row.members.length - 1}
    </span>
  );
  const isGroup = (row: Conversation) => !row.name && row.members.length > 2;
  const badge = (row: Conversation, size: number) =>
    row.name ? (
      <span
        className="bg-accent-muted text-fg-accent grid flex-none place-items-center rounded-lg"
        style={{ width: size, height: size }}
      >
        {row.visibility === 'public' ? (
          <Hash aria-hidden="true" size={size * 0.53} />
        ) : (
          <LockKeyhole aria-hidden="true" size={size * 0.5} />
        )}
      </span>
    ) : isGroup(row) ? (
      group(row, size)
    ) : (
      <Avatar contact={{ ...person(peerId(row)), name: title(row) }} size={size} />
    );
  const room = (row: Conversation) => (
    <button
      key={row.id}
      type="button"
      className={cx('timu-room', row.muted && 'timu-muted')}
      aria-current={row.id === active?.id ? 'true' : undefined}
      onClick={() => select(row)}
    >
      {row.name ? (
        row.visibility === 'public' ? (
          <Hash size={16} aria-hidden="true" />
        ) : (
          <LockKeyhole size={15} aria-hidden="true" />
        )
      ) : isGroup(row) ? (
        group(row, 22)
      ) : (
        <Avatar contact={person(peerId(row))} size={22} presence />
      )}
      <span>{title(row)}</span>
      {!row.name && !isGroup(row) && <StatusEmoji subject={peerId(row)} />}
      {row.muted && <BellOff size={13} className="timu-muted-mark" aria-label={t.timuMuted} />}
      {(() => {
        const counts = row.id === active?.id ? undefined : unreadOf(row);
        // A muted conversation counts only what names the person.
        if (!counts || (row.muted && !counts.mentions)) {
          return null;
        }
        return (
          <b
            className={cx('timu-unread', counts.mentions > 0 && 'timu-unread-mention')}
            title={counts.mentions ? t.timuMentionsUnread(counts.mentions) : t.timuUnreadCount(counts.unread)}
          >
            {counts.mentions > 0 ? `@${counts.mentions}` : counts.unread}
            <span className="sr-only">
              {counts.mentions ? t.timuMentionsUnread(counts.mentions) : t.timuUnreadCount(counts.unread)}
            </span>
          </b>
        );
      })()}
    </button>
  );
  function directory() {
    navigate('/chat/new');
    setSearch('');
    setRecipients([]);
    open.reset();
    requestAnimationFrame(() => searchInput.current?.focus());
  }
  function channelChanged(row: Conversation) {
    setChannelDialog(null);
    setManaged(null);
    // An administrator managing a channel they are not in stays where they were.
    if (row.members.includes(people.data?.id ?? '')) {
      select(row);
    }
    void client.invalidateQueries({ queryKey: ['conversations'] });
    void client.invalidateQueries({ queryKey: ['publicChannels'] });
    void client.invalidateQueries({ queryKey: ['administered'] });
  }
  /** The person left the channel, or it was deleted: back to the list. */
  function channelGone() {
    setChannelDialog(null);
    setManaged(null);
    void client.invalidateQueries({ queryKey: ['publicChannels'] });
    void client.invalidateQueries({ queryKey: ['administered'] });
    // The list read again first: /chat opens the latest conversation, which must not be this one.
    void client.invalidateQueries({ queryKey: ['conversations'] }).then(() => navigate('/chat'));
  }
  const admin = people.data?.admin ?? false;
  // An encrypted channel is its managers' alone: an administrator would be given its keys.
  const manages = (row: Conversation) => (admin && !row.encrypted) || row.managers.includes(people.data?.id ?? '');
  /**
   * What the composer gives way to: an archived channel, restored from there by those who manage
   * it; in the conversation of an announcement channel, posting left to its managers.
   */
  const closed = (row: Conversation, inThread: boolean) => {
    if (row.archived) {
      const restore = () =>
        void source.timu
          .manageChannel(row.id, { archived: false })
          .then(() => client.invalidateQueries({ queryKey: ['conversations'] }));
      return { text: t.timuArchived, action: manages(row) ? { label: t.timuRestore, run: restore } : undefined };
    }
    // Encrypted, and this browser cannot encrypt for it: the way to, in place of writing.
    if (row.encrypted && ownIdentity && !ownIdentity.signed) {
      const text = ownIdentity.published ? t.timuEncryptedNeedsVerification : t.timuEncryptedNeedsIdentity;
      return { text, encrypted: true, action: { label: t.timuOpenDevices, run: () => navigate('/account/devices') } };
    }
    return row.posting === 'managers' && !inThread && !manages(row) ? { text: t.timuAnnouncements } : undefined;
  };
  const channels = rows.filter((row) => row.name);
  const directs = rows.filter((row) => !row.name);
  return (
    <main className={cx('timu', showPane && 'timu-pane-open')}>
      <div className="timu-navigation">
        {menu === 'full' && (
          <AppMenu
            className="max-lg:hidden"
            current="timu"
            onSwitch={onSwitch}
            loadAccount={source.account}
            onOpenAdmin={onOpenAdmin}
            onCollapse={() => onMenu('rail')}
            account={account(false)}
            action={
              <button
                type="button"
                className="btn bg-sidebar-button text-sidebar-button-fg hover:bg-sidebar-button-hover mb-5 h-11 w-full justify-start gap-3 rounded-lg px-4 font-semibold shadow-[0_1px_0_rgb(0_0_0/0.2)]"
                onClick={directory}
              >
                <SquarePen size={16} strokeWidth={2} aria-hidden="true" />
                {t.timuNew}
              </button>
            }
          />
        )}
        <AppRail
          className={menu === 'full' ? 'lg:hidden' : undefined}
          current="timu"
          onSwitch={onSwitch}
          loadAccount={source.account}
          onOpenAdmin={onOpenAdmin}
          onExpand={() => onMenu('full')}
          account={account(true)}
        />
        <aside className="timu-sidebar">
          <header className="timu-cover">
            <div className="timu-landscape" aria-hidden="true">
              <i />
              <b />
            </div>
            <h1>Timu</h1>
          </header>
          <div className="timu-sidebar-body">
            <button type="button" className="timu-me" onClick={() => setStatusOpen(true)}>
              <Avatar contact={person(people.data?.id ?? '')} size={28} presence />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold">{person(people.data?.id ?? '').name}</span>
                <small className="timu-me-status truncate">
                  {(() => {
                    const mine = presence.get(people.data?.id ?? '')?.status;
                    return mine ? `${mine.emoji} ${mine.text}`.trim() : t.timuSetStatus;
                  })()}
                </small>
              </span>
            </button>
            <button type="button" className="timu-find" onClick={() => setFinding(true)}>
              <Search size={15} aria-hidden="true" />
              {t.timuSearchHint}
            </button>
            <nav aria-label={t.timuDiscussions}>
              {list.isPending && (
                <p role="status" className="timu-note">
                  {t.loadingList}
                </p>
              )}
              {list.isError && (
                <p role="alert" className="timu-note">
                  {t.timuUnavailable}{' '}
                  <button type="button" className="underline" onClick={() => void list.refetch()}>
                    {t.retry}
                  </button>
                </p>
              )}
              <Section
                label={t.timuChannels}
                action={
                  <IconButton
                    icon={Plus}
                    label={t.timuCreateChannel}
                    className="timu-section-action"
                    onClick={() => setChannelDialog('create')}
                  />
                }
              >
                {channels.map(room)}
                <button type="button" className="timu-room timu-room-quiet" onClick={() => setChannelDialog('browse')}>
                  <Compass size={16} aria-hidden="true" />
                  <span>{t.timuBrowse}</span>
                </button>
              </Section>
              <Section
                label={t.timuDirect}
                action={
                  <IconButton icon={Plus} label={t.timuNew} className="timu-section-action" onClick={directory} />
                }
              >
                {directs.map(room)}
                {list.isSuccess &&
                  !directs.length &&
                  people.data?.colleagues.slice(0, 5).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className="timu-room"
                      disabled={open.isPending}
                      onClick={() => open.mutate([p.id])}
                    >
                      <Avatar contact={person(p.id)} size={22} />
                      <span>{colleagueName(p)}</span>
                    </button>
                  ))}
              </Section>
              {list.hasNextPage && (
                <button
                  type="button"
                  disabled={list.isFetchingNextPage}
                  className="timu-room timu-room-quiet"
                  onClick={() => void list.fetchNextPage()}
                >
                  <ChevronDown size={16} aria-hidden="true" />
                  <span>{t.timuMore}</span>
                </button>
              )}
            </nav>
            {open.isError && (active || !showPane) && (
              <p role="alert" className="timu-note text-fg-danger">
                {t.timuOpenFailed}
              </p>
            )}
          </div>
        </aside>
      </div>
      <section className="timu-pane">
        <header className="timu-room-header">
          <IconButton icon={ArrowLeft} label={t.back} className="md:hidden" onClick={() => navigate('/chat')} />
          {active ? (
            badge(active, 32)
          ) : (
            <span className="timu-header-mark">
              <SquarePen size={17} aria-hidden="true" />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <h2>
              {active ? title(active) : roomId ? t.appNames.timu : t.timuNew}
              {active && !active.name && !isGroup(active) && <StatusEmoji subject={peerId(active)} withText />}
              {active?.encrypted && (
                <Lock size={14} className="timu-encrypted-mark" role="img" aria-label={t.timuEncryptedConversation} />
              )}
            </h2>
            {active && (
              <p>
                {active.name
                  ? active.archived
                    ? t.timuArchivedBadge
                    : active.description || (active.visibility === 'public' ? t.timuPublic : t.timuPrivate)
                  : isGroup(active)
                    ? t.timuMemberCount(active.members.length)
                    : `@${person(peerId(active)).email}`}
              </p>
            )}
          </div>
          {active && call.data?.enabled && !session && (
            <button
              className="timu-call-button"
              type="button"
              disabled={connect.isPending}
              onClick={() => connect.mutate({ id: active.id, existing: call.data.id, title: title(active) })}
            >
              {connect.isPending ? t.timuConnecting : call.data.id ? t.timuJoinCall : t.timuCall}
            </button>
          )}
          {active && (
            <button
              type="button"
              className="timu-members-toggle"
              aria-label={t.participants}
              aria-controls="timu-members"
              aria-expanded={membersOpen && !thread}
              onClick={() => {
                setThread(null);
                setMembersOpen(!membersOpen || !!thread);
              }}
            >
              <Users size={16} aria-hidden="true" />
              {active.members.length}
            </button>
          )}
          {active && (
            <IconButton
              icon={active.muted || active.notify === 'none' ? BellOff : Bell}
              label={t.timuNotifyPreferences}
              onClick={() => setHearing(true)}
            />
          )}
          {active &&
            timuMe.data?.encryption &&
            active.visibility === 'private' &&
            !active.encrypted &&
            !active.archived &&
            // A channel's managers say how its members talk; anyone in a direct conversation.
            (!active.name || active.managers.includes(people.data?.id ?? '')) && (
              <IconButton icon={Lock} label={t.timuEncrypt} onClick={() => setEncrypting(true)} />
            )}
          {active?.name && (
            <IconButton
              icon={Settings2}
              label={manages(active) ? t.timuSettings : t.timuDetails}
              onClick={() => setChannelDialog('edit')}
            />
          )}
        </header>
        {connect.isError && connect.variables.id === directId && <p role="alert">{t.timuCallFailed}</p>}
        {session && (
          <Suspense fallback={<p role="status">{t.timuConnecting}</p>}>
            <CallRoom session={session} name={(id) => person(id).name} leave={() => setSession(null)} />
          </Suspense>
        )}
        {active ? (
          <div className="timu-room-layout">
            <div className={cx('timu-thread', (membersOpen || thread) && 'timu-with-members')}>
              <ChatHistory
                key={active.id}
                api={source.timu}
                id={active.id}
                title={title(active)}
                placeholder={active.name ? t.timuWriteToChannel(active.name) : t.timuWriteTo(title(active))}
                badge={badge(active, 52)}
                person={person}
                {...composer(active.id)}
                members={[
                  ...active.members.filter((id) => id !== people.data?.id).map(mentionable),
                  ...beyondPeople(active),
                ]}
                me={self}
                closed={closed(active, false)}
                moderate={admin && !!active.name}
                encryption={
                  active.encrypted && active.encrypted_by && active.encrypted_at_ms
                    ? { by: active.encrypted_by, at: active.encrypted_at_ms }
                    : undefined
                }
                onOpenThread={(message) => {
                  setThread(message.id);
                  setMembersOpen(false);
                }}
              />
            </div>
            {thread && (
              <aside className="timu-side timu-thread-panel" aria-label={t.timuThread}>
                <div className="timu-side-heading">
                  <h3>
                    {t.timuThread} <span>{active.name ? `#${active.name}` : title(active)}</span>
                  </h3>
                  <IconButton icon={X} label={t.timuCloseThread} onClick={() => setThread(null)} />
                </div>
                <ChatHistory
                  key={`${active.id}:${thread}`}
                  api={source.timu}
                  id={active.id}
                  target={target?.thread === thread ? target : null}
                  thread={thread}
                  title={title(active)}
                  placeholder={t.timuReplyPlaceholder}
                  badge={null}
                  person={person}
                  {...composer(`${active.id}:${thread}`)}
                  members={[
                    ...active.members.filter((id) => id !== people.data?.id).map(mentionable),
                    ...beyondPeople(active),
                  ]}
                  me={self}
                  closed={closed(active, true)}
                  moderate={admin && !!active.name}
                />
              </aside>
            )}
            {membersOpen && !thread && (
              <aside id="timu-members" className="timu-members">
                <div className="timu-members-heading">
                  <h3>
                    {t.participants} <span>{active.members.length}</span>
                  </h3>
                  <IconButton icon={X} label={t.close} onClick={() => setMembersOpen(false)} />
                </div>
                <ul>
                  {active.members.map((id) => (
                    <li key={id}>
                      <Avatar contact={person(id)} size={28} presence />
                      <span>{person(id).name}</span>
                      <StatusEmoji subject={id} />
                    </li>
                  ))}
                </ul>
              </aside>
            )}
          </div>
        ) : roomId ? (
          <p className="timu-note" role="status">
            {list.isError || (list.isSuccess && !list.hasNextPage) ? t.timuOpenFailed : t.timuLoadingRoom}
          </p>
        ) : (
          <div className="timu-directory">
            <div className="timu-picker">
              <p>{t.timuPick}</p>
              <form
                className="timu-recipient-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (recipients.length && !open.isPending) {
                    open.mutate(recipients);
                  }
                }}
              >
                <label className="timu-recipient">
                  <span>{t.to}</span>
                  <span className="timu-chips">
                    {recipients.map((id) => (
                      <span key={id} className="timu-chip">
                        <Avatar contact={person(id)} size={20} />
                        {person(id).name}
                        <button
                          type="button"
                          aria-label={t.timuRemoveRecipient(person(id).name)}
                          onClick={() => setRecipients(recipients.filter((other) => other !== id))}
                        >
                          <X size={13} aria-hidden="true" />
                        </button>
                      </span>
                    ))}
                    <input
                      ref={searchInput}
                      type="search"
                      placeholder={recipients.length ? '' : t.timuSearch}
                      aria-label={t.timuSearch}
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Backspace' && !search && recipients.length) {
                          setRecipients(recipients.slice(0, -1));
                        } else if (e.key === 'Enter' && search.trim() && choices.length) {
                          // Enter picks the first match; with the field empty, it opens the conversation.
                          e.preventDefault();
                          const first = choices[0].id;
                          if (!recipients.includes(first)) {
                            setRecipients([...recipients, first]);
                          }
                          setSearch('');
                        }
                      }}
                    />
                  </span>
                </label>
                <button type="submit" className="btn btn-primary" disabled={!recipients.length || open.isPending}>
                  {recipients.length > 1 ? t.timuStartGroup : t.timuStart}
                </button>
                {timuMe.data?.encryption && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="accent-primary size-4"
                      checked={startEncrypted}
                      onChange={(event) => setStartEncrypted(event.target.checked)}
                    />
                    <Lock size={14} aria-hidden="true" />
                    {t.timuEncryptAtCreation}
                  </label>
                )}
              </form>
              <h4 id="timu-colleagues">{t.colleagues}</h4>
              {people.isPending && <p role="status">{t.adminLoading}</p>}
              {people.isError && (
                <button type="button" className="btn btn-secondary" onClick={() => void people.refetch()}>
                  {t.directoryUnavailable} {t.retry}
                </button>
              )}
              {people.isSuccess && !choices.length && <p>{search ? t.noResults(search) : t.timuNoPeople}</p>}
              {open.isError && (
                <p role="alert" className="text-fg-danger">
                  {t.timuOpenFailed}
                </p>
              )}
              <fieldset className="timu-people" aria-labelledby="timu-colleagues">
                {choices.map((p) => {
                  const chosen = recipients.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      aria-pressed={chosen}
                      disabled={open.isPending}
                      onClick={() => {
                        setRecipients(chosen ? recipients.filter((id) => id !== p.id) : [...recipients, p.id]);
                        setSearch('');
                        searchInput.current?.focus();
                      }}
                    >
                      <Avatar contact={person(p.id)} size={36} />
                      <span>
                        <strong>{colleagueName(p)}</strong>
                        <small>@{p.username}</small>
                      </span>
                      <span className="timu-check" aria-hidden="true">
                        {chosen ? <Check size={14} strokeWidth={3} /> : <Plus size={14} />}
                      </span>
                    </button>
                  );
                })}
              </fieldset>
            </div>
          </div>
        )}
      </section>
      {finding && (
        <SearchDialog
          api={source.timu}
          peopleState={people.status}
          reloadPeople={() => void people.refetch()}
          people={(people.data?.colleagues ?? []).map((p) => ({
            id: p.id,
            name: colleagueName(p),
            username: p.username,
          }))}
          name={(id) => person(id).name}
          title={title}
          onClose={() => setFinding(false)}
          onPerson={async (id) => {
            await open.mutateAsync([id]);
          }}
          onMessage={(hit) => {
            select(hit.conversation, hit.parent_id ?? hit.id);
            setTarget({ id: hit.id, thread: hit.parent_id ?? hit.id });
            setMembersOpen(false);
            setFinding(false);
          }}
        />
      )}
      {channelDialog === 'browse' && (
        <BrowseChannels
          api={source.timu}
          admin={admin}
          onManage={(row) => {
            setManaged(row);
            setChannelDialog('edit');
          }}
          onOpen={channelChanged}
          onCreate={() => setChannelDialog('create')}
          onClose={() => setChannelDialog(null)}
        />
      )}
      {statusOpen && (
        <StatusDialog
          api={source.timu}
          current={presence.get(people.data?.id ?? '')}
          onDone={() => {
            setStatusOpen(false);
            void client.invalidateQueries({ queryKey: ['presence'] });
          }}
        />
      )}
      {encrypting && active && (
        <EncryptDialog
          api={source.timu}
          conversation={active}
          others={active.members.filter((member) => member !== people.data?.id)}
          name={(member) => person(member).name}
          onDone={() => {
            setEncrypting(false);
            void client.invalidateQueries({ queryKey: ['conversations'] });
          }}
        />
      )}
      {hearing && active && (
        <HearingDialog
          api={source.timu}
          conversation={active}
          title={title(active)}
          onDone={() => {
            setHearing(false);
            void client.invalidateQueries({ queryKey: ['conversations'] });
          }}
        />
      )}
      {(channelDialog === 'create' || (channelDialog === 'edit' && (managed ?? active))) && (
        <ChannelSettings
          api={source.timu}
          channel={channelDialog === 'edit' ? (managed ?? active ?? undefined) : undefined}
          colleagues={people.data?.colleagues ?? []}
          person={person}
          me={people.data?.id}
          admin={admin}
          encryption={timuMe.data?.encryption}
          onOpen={channelChanged}
          onChanged={(row) => {
            setManaged((was) => was && row);
            void client.invalidateQueries({ queryKey: ['conversations'] });
          }}
          onGone={channelGone}
          onClose={() => {
            setChannelDialog(null);
            setManaged(null);
          }}
        />
      )}
    </main>
  );
}

/** A titled group of the sidebar, folded with its heading; an action can sit beside the heading. */
function Section({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(true);
  const id = useId();
  return (
    <section className="timu-section" aria-label={label}>
      <div className="timu-section-heading">
        <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          <ChevronDown size={14} aria-hidden="true" />
          {label}
        </button>
        {action}
      </div>
      <div id={id} hidden={!open}>
        {children}
      </div>
    </section>
  );
}

/**
 * How the person hears a conversation: every message, mentions and replies, or nothing; and muted,
 * kept out of the way. As Slack offers them from a conversation's header.
 */
function HearingDialog({
  api,
  conversation,
  title,
  onDone,
}: {
  api: TimuApi;
  conversation: Conversation;
  title: string;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const ownLevel: Notify = conversation.name ? 'mentions' : 'all';
  const [notify, setNotify] = useState<Notify>(conversation.notify ?? ownLevel);
  const [muted, setMuted] = useState(!!conversation.muted);
  const save = useMutation({
    mutationFn: () => api.setPreferences(conversation.id, { notify: notify === ownLevel ? 'default' : notify, muted }),
    onSuccess: onDone,
  });
  const levels: { value: Notify; label: string; hint: string }[] = [
    { value: 'all', label: t.timuNotifyAll, hint: t.timuNotifyAllHint },
    { value: 'mentions', label: t.timuNotifyMentions, hint: t.timuNotifyMentionsHint },
    { value: 'none', label: t.timuNotifyNone, hint: t.timuNotifyNoneHint },
  ];
  const heading = t.timuNotifyFor(title);
  return (
    <Modal label={heading} onClose={onDone}>
      <ModalHeader title={heading} onClose={onDone} />
      <form
        className="flex flex-col gap-4 px-6 pt-2 pb-5"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <fieldset className="flex flex-col gap-2">
          <legend className="sr-only">{heading}</legend>
          {levels.map((level) => (
            <label
              key={level.value}
              className="border-line has-checked:border-focus has-checked:bg-accent-muted flex cursor-pointer items-start gap-3 rounded-lg border p-3"
            >
              <input
                type="radio"
                name="notify"
                className="accent-primary mt-1"
                checked={notify === level.value}
                onChange={() => setNotify(level.value)}
              />
              <span>
                <strong className="block font-semibold">
                  {level.label}
                  {level.value === ownLevel && (
                    <span className="text-fg-muted font-normal"> · {t.timuNotifyDefault}</span>
                  )}
                </strong>
                <span className="text-fg-muted text-sm">{level.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <label className="flex items-center gap-3">
          <input
            type="checkbox"
            className="accent-primary size-4"
            checked={muted}
            onChange={(e) => setMuted(e.target.checked)}
          />
          <span>
            <strong className="block font-semibold">{t.timuMute}</strong>
            <span className="text-fg-muted text-sm">{t.timuMuteHint}</span>
          </span>
        </label>
        {save.isError && (
          <p role="alert" className="text-fg-danger text-sm">
            {t.timuChannelFailed}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" onClick={onDone}>
            {t.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={save.isPending}>
            {t.saveChanges}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Someone's status emoji next to their name, its words in its title; with `withText`, the words too. */
function StatusEmoji({ subject, withText = false }: { subject: string; withText?: boolean }) {
  const status = usePresence(subject)?.status;
  if (!status) {
    return null;
  }
  return (
    <span className="timu-status-emoji" title={status.text || undefined}>
      {status.emoji}
      {withText && status.text && <small className="text-fg-muted ml-1 text-sm font-normal">{status.text}</small>}
    </span>
  );
}

/** The end of today, and of this week (Sunday), local time. */
function endOf(span: 'today' | 'week', now = new Date()) {
  const end = new Date(now);
  end.setHours(23, 59, 59, 0);
  if (span === 'week') {
    end.setDate(end.getDate() + ((7 - end.getDay()) % 7));
  }
  return end.getTime();
}

/** The person's status, cleared after a while or not, and appearing away; as Slack sets them. */
function StatusDialog({ api, current, onDone }: { api: TimuApi; current: Presence | undefined; onDone: () => void }) {
  const { t } = useI18n();
  const [emoji, setEmoji] = useState(current?.status?.emoji ?? '');
  const [text, setText] = useState(current?.status?.text ?? '');
  const [clearAfter, setClearAfter] = useState<string>(current?.status?.until_ms ? 'keep' : 'never');
  const [away, setAway] = useState(!!current?.away);
  const until = (): number | null => {
    switch (clearAfter) {
      case 'never':
        return null;
      case 'keep':
        return current?.status?.until_ms ?? null;
      case 'today':
        return endOf('today');
      case 'week':
        return endOf('week');
      default:
        return Date.now() + Number(clearAfter) * 60_000;
    }
  };
  const save = useMutation({
    mutationFn: async () => {
      if (emoji.trim() || text.trim()) {
        await api.setStatus({ emoji: emoji.trim(), text: text.trim(), until_ms: until() });
      } else if (current?.status) {
        await api.clearStatus();
      }
      if (away !== !!current?.away) {
        await api.setAway(away);
      }
    },
    onSuccess: onDone,
  });
  const clear = useMutation({ mutationFn: () => api.clearStatus(), onSuccess: onDone });
  return (
    <Modal label={t.timuSetStatus} onClose={onDone}>
      <ModalHeader title={t.timuSetStatus} onClose={onDone} />
      <form
        className="flex flex-col gap-4 px-6 pt-2 pb-5"
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="flex gap-2">
          <input
            aria-label={t.timuStatusEmoji}
            value={emoji}
            maxLength={16}
            onChange={(e) => setEmoji(e.target.value.replace(/\s/g, ''))}
            className="border-line-emphasis bg-canvas w-14 rounded-md border px-2 text-center text-lg"
          />
          <input
            data-autofocus
            aria-label={t.timuStatusText}
            placeholder={t.timuStatusText}
            value={text}
            maxLength={100}
            onChange={(e) => setText(e.target.value)}
            className="border-line-emphasis bg-canvas min-w-0 flex-1 rounded-md border px-3 py-2"
          />
        </div>
        <ul className="flex flex-col">
          {t.timuStatusPresets.map((preset) => (
            <li key={preset.text}>
              <button
                type="button"
                className="hover:bg-hover flex w-full items-center gap-3 rounded-md px-2 py-1.5 text-left"
                onClick={() => {
                  setEmoji(preset.emoji);
                  setText(preset.text);
                }}
              >
                <span aria-hidden="true">{preset.emoji}</span>
                {preset.text}
              </button>
            </li>
          ))}
        </ul>
        <label className="flex items-center gap-3">
          <span className="font-semibold">{t.timuStatusClearAfter}</span>
          <select
            value={clearAfter}
            onChange={(e) => setClearAfter(e.target.value)}
            className="border-line-emphasis bg-canvas rounded-md border px-2 py-1"
          >
            {current?.status?.until_ms && (
              <option value="keep">{new Date(current.status.until_ms).toLocaleString()}</option>
            )}
            <option value="never">{t.timuStatusNever}</option>
            <option value="30">{t.timuStatusMinutes(30)}</option>
            <option value="60">{t.timuStatusMinutes(60)}</option>
            <option value="240">{t.timuStatusMinutes(240)}</option>
            <option value="today">{t.timuStatusToday}</option>
            <option value="week">{t.timuStatusThisWeek}</option>
          </select>
        </label>
        <label className="flex items-center gap-3">
          <input
            type="checkbox"
            className="accent-primary size-4"
            checked={away}
            onChange={(e) => setAway(e.target.checked)}
          />
          <span>
            <strong className="block font-semibold">{t.timuAppearAway}</strong>
            <span className="text-fg-muted text-sm">{t.timuAppearAwayHint}</span>
          </span>
        </label>
        {(save.isError || clear.isError) && (
          <p role="alert" className="text-fg-danger text-sm">
            {t.timuChannelFailed}
          </p>
        )}
        <div className="flex justify-end gap-2">
          {current?.status && (
            <button type="button" className="btn btn-secondary mr-auto" onClick={() => clear.mutate()}>
              {t.timuStatusClear}
            </button>
          )}
          <button type="button" className="btn btn-secondary" onClick={onDone}>
            {t.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={save.isPending}>
            {t.saveChanges}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * Encrypts a conversation end to end, for good, once the person read what it means, and who of
 * the others would not read the new messages for now.
 */
function EncryptDialog({
  api,
  conversation,
  others,
  name,
  onDone,
}: {
  api: TimuApi;
  conversation: Conversation;
  others: string[];
  name: (member: string) => string;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const encrypt = useMutation({ mutationFn: () => api.encryptConversation(conversation.id), onSuccess: onDone });
  const readiness = useQuery({
    queryKey: ['readiness', conversation.id, others],
    queryFn: () => api.readiness(others),
    retry: 1,
  });
  const left = others.filter((member) => readiness.data && readiness.data[member] !== 'ready');
  return (
    <Modal label={t.timuEncrypt} onClose={onDone}>
      <ModalHeader title={t.timuEncrypt} onClose={onDone} />
      <div className="flex flex-col gap-4 px-6 pt-2 pb-5">
        <p>{t.timuEncryptExplained}</p>
        {readiness.isPending && <p role="status">{t.timuCheckingMembers}</p>}
        {readiness.isSuccess && left.length === 0 && <p>{t.timuAllCanRead}</p>}
        {readiness.isError && <p role="alert">{t.timuReadinessUnknown}</p>}
        {left.length > 0 && (
          <div role="alert" className="flex flex-col gap-1">
            <p>{t.timuCannotRead}</p>
            <ul className="list-disc ps-5">
              {left.map((member) => (
                <li key={member}>
                  {readiness.data?.[member] === 'no-identity'
                    ? t.timuNoIdentity(name(member))
                    : t.timuNoVerifiedDevice(name(member))}
                </li>
              ))}
            </ul>
          </div>
        )}
        {encrypt.isError && <p role="alert">{t.timuEncryptFailed}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn btn-secondary" onClick={onDone}>
            {t.cancel}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            // Not before the person is told who would not read it, or that it could not be told.
            disabled={encrypt.isPending || readiness.isPending}
            onClick={() => encrypt.mutate()}
          >
            {t.timuEncryptConfirm}
          </button>
        </div>
      </div>
    </Modal>
  );
}
