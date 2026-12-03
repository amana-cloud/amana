import {
  QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  ArrowLeft,
  BookUser,
  ChevronDown,
  ChevronRight,
  Compass,
  Hash,
  LockKeyhole,
  Plus,
  Search,
  Settings2,
  SquarePen,
  Users,
  X,
} from 'lucide-react';
import { useRef, useState } from 'react';
import { APPS, type AppId } from '../apps';
import { AppSwitcher } from '../components/AppSwitcher';
import { Avatar } from '../components/Avatar';
import { IconButton } from '../components/IconButton';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { MailSource } from '../mail/source';
import type { Colleague, Contact } from '../types';
import { type Conversation, nextPage } from './api';
import { BrowseChannels, ChannelSettings } from './Channels';
import { ChatHistory } from './ChatHistory';
import './timu.css';

interface Props {
  source: MailSource;
  me: Contact;
  onSwitch: (app: AppId) => void;
  onOpenAdmin: () => void;
}

const colleagueName = (person: Colleague) =>
  [person.firstName, person.lastName].filter(Boolean).join(' ') || person.username;

export default function TimuApp(props: Props) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1 } } }));
  return (
    <QueryClientProvider client={client}>
      <Chat {...props} />
    </QueryClientProvider>
  );
}

function Chat({ source, me, onSwitch, onOpenAdmin }: Props) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [channelDialog, setChannelDialog] = useState<'browse' | 'create' | 'edit' | null>(null);
  const [selected, setActive] = useState<Conversation | null>();
  const [showPane, setShowPane] = useState(false);
  const [membersOpen, setMembersOpen] = useState(() => window.matchMedia('(min-width: 1200px)').matches);
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const people = useQuery({ queryKey: ['people'], queryFn: () => source.personal.settings(), staleTime: 60_000 });
  const list = useInfiniteQuery({
    queryKey: ['conversations'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => source.timu.list(pageParam),
    getNextPageParam: nextPage,
    refetchInterval: 15_000,
  });
  const rows = list.data?.pages.flat() ?? [];
  const active = rows.find((row) => row.id === selected?.id) ?? selected;
  if (active === undefined && list.isSuccess) setActive(rows[0] ?? null);
  const contacts = new Map(people.data?.colleagues.map((p) => [p.id, { name: colleagueName(p), email: p.username }]));
  const person = (id: string): Contact => (id === people.data?.id ? me : (contacts.get(id) ?? { name: id, email: id }));
  const title = (row: Conversation) =>
    row.name ??
    row.members
      .filter((id) => id !== people.data?.id)
      .map((id) => person(id).name)
      .join(', ');
  const select = (row: Conversation) => {
    setActive(row);
    if (!window.matchMedia('(min-width: 1200px)').matches) setMembersOpen(false);
    setShowPane(true);
  };
  const open = useMutation({
    mutationFn: (id: string) => source.timu.openDirect(id),
    onSuccess: (row) => {
      select(row);
      setSearch('');
      void client.invalidateQueries({ queryKey: ['conversations'] });
    },
  });
  const choices =
    people.data?.colleagues.filter((p) =>
      `${colleagueName(p)} ${p.username}`.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()),
    ) ?? [];
  const peerId = (row: Conversation) => row.members.find((id) => id !== people.data?.id) ?? row.id;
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
    ) : (
      <Avatar contact={{ name: title(row), email: person(peerId(row)).email }} size={size} />
    );
  function directory() {
    setActive(null);
    setShowPane(true);
    setSearch('');
    open.reset();
    requestAnimationFrame(() => searchInput.current?.focus());
  }
  function channelChanged(row: Conversation) {
    setChannelDialog(null);
    select(row);
    void client.invalidateQueries({ queryKey: ['conversations'] });
    void client.invalidateQueries({ queryKey: ['publicChannels'] });
  }
  const channels = rows.filter((row) => row.name);
  const directs = rows.filter((row) => !row.name);
  return (
    <main className={cx('timu', showPane && 'timu-pane-open')}>
      <div className="timu-navigation">
        <nav className="timu-rail" aria-label={t.apps}>
          <AppSwitcher current="timu" onSwitch={onSwitch} loadAccount={source.account} onOpenAdmin={onOpenAdmin} />
          <div className="timu-apps">
            {APPS.map(({ id, path, icon: Icon }) => (
              <a
                key={id}
                href={path}
                title={t.appNames[id]}
                aria-label={t.appNames[id]}
                aria-current={id === 'timu' ? 'page' : undefined}
                onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                  event.preventDefault();
                  onSwitch(id);
                }}
              >
                <Icon size={20} strokeWidth={1.8} />
              </a>
            ))}
          </div>
          <div className="timu-self" title={me.email}>
            <Avatar contact={me} size={34} />
            <span className="sr-only">{me.name}</span>
          </div>
        </nav>
        <aside className="timu-sidebar">
          <div className="timu-cover">
            <div className="timu-landscape" aria-hidden="true">
              <i />
              <b />
            </div>
            <h1>Timu</h1>
          </div>
          <div className="timu-sidebar-body">
            <div className="timu-sidebar-heading">
              <h2>{t.timuDiscussions}</h2>
              <IconButton icon={SquarePen} label={t.timuNew} onClick={directory} />
            </div>
            <button type="button" className="timu-find" onClick={directory}>
              <Search size={16} />
              {t.timuSearch}
            </button>
            <div className="mb-3 flex items-center gap-1">
              <button type="button" className="timu-room flex-1" onClick={() => setChannelDialog('browse')}>
                <Compass size={17} />
                {t.timuBrowse}
              </button>
              <IconButton icon={Plus} label={t.timuCreateChannel} onClick={() => setChannelDialog('create')} />
            </div>
            <nav aria-label={t.timuDiscussions}>
              {list.isPending && <p role="status">{t.loadingList}</p>}
              {list.isError && (
                <p role="alert">
                  {t.timuUnavailable}{' '}
                  <button type="button" className="underline" onClick={() => void list.refetch()}>
                    {t.retry}
                  </button>
                </p>
              )}
              {[
                { label: t.timuChannels, items: channels },
                { label: t.timuDirect, items: directs },
              ]
                .filter(({ items }) => items.length)
                .map(({ label, items }) => (
                  <details open key={label} className="timu-section">
                    <summary>
                      <ChevronDown size={14} />
                      {label}
                    </summary>
                    {items.map((row) => (
                      <button
                        key={row.id}
                        type="button"
                        className="timu-room"
                        aria-current={row.id === active?.id ? 'true' : undefined}
                        onClick={() => select(row)}
                      >
                        {row.name ? (
                          row.visibility === 'public' ? (
                            <Hash size={18} />
                          ) : (
                            <LockKeyhole size={17} />
                          )
                        ) : (
                          badge(row, 25)
                        )}
                        <span>{title(row)}</span>
                      </button>
                    ))}
                  </details>
                ))}
              {list.hasNextPage && (
                <button
                  type="button"
                  disabled={list.isFetchingNextPage}
                  className="my-2 underline"
                  onClick={() => void list.fetchNextPage()}
                >
                  {t.timuMore}
                </button>
              )}
              {!directs.length && !!people.data?.colleagues.length && (
                <details open className="timu-section">
                  <summary>
                    <ChevronDown size={14} />
                    {t.colleagues}
                  </summary>
                  {people.data.colleagues.slice(0, 5).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className="timu-room"
                      disabled={open.isPending}
                      onClick={() => open.mutate(p.id)}
                    >
                      <Avatar contact={person(p.id)} size={25} />
                      <span>{colleagueName(p)}</span>
                    </button>
                  ))}
                </details>
              )}
            </nav>
            {open.isError && (active || !showPane) && <p role="alert">{t.timuOpenFailed}</p>}
          </div>
        </aside>
      </div>
      <section className="timu-pane">
        <header className="timu-room-header">
          <IconButton icon={ArrowLeft} label={t.back} className="md:hidden" onClick={() => setShowPane(false)} />
          {active ? (
            badge(active, 36)
          ) : (
            <span className="timu-directory-mark">
              <BookUser size={20} />
            </span>
          )}
          <div className="min-w-0">
            <h2>{active ? title(active) : t.timuDirectory}</h2>
            {active && (
              <p>{active.name ? (active.visibility === 'public' ? t.timuPublic : t.timuPrivate) : t.timuDirect}</p>
            )}
          </div>
          {active && (
            <button
              type="button"
              className="timu-members-toggle"
              aria-label={t.participants}
              aria-controls="timu-members"
              aria-expanded={membersOpen}
              onClick={() => setMembersOpen(!membersOpen)}
            >
              <Users size={17} />
              {active.members.length}
            </button>
          )}
          {active?.owner_subject && active.owner_subject === people.data?.id && (
            <IconButton icon={Settings2} label={t.timuSettings} onClick={() => setChannelDialog('edit')} />
          )}
        </header>
        {active ? (
          <div className="timu-room-layout">
            <div className={cx('timu-thread', membersOpen && 'timu-with-members')}>
              <ChatHistory
                key={active.id}
                api={source.timu}
                id={active.id}
                title={title(active)}
                placeholder={active.name ? t.timuWriteToChannel(active.name) : t.timuWriteTo(title(active))}
                badge={badge(active, 52)}
                person={person}
                body={drafts[active.id] ?? ''}
                setBody={(value) => setDrafts((previous) => ({ ...previous, [active.id]: value }))}
              />
            </div>
            {membersOpen && (
              <aside id="timu-members" className="timu-members">
                <div className="timu-members-heading">
                  <h3>{t.participants}</h3>
                  <IconButton icon={X} label={t.close} onClick={() => setMembersOpen(false)} />
                </div>
                <ul>
                  {active.members.map((id) => (
                    <li key={id}>
                      <Avatar contact={person(id)} size={32} />
                      <span>{person(id).name}</span>
                    </li>
                  ))}
                </ul>
              </aside>
            )}
          </div>
        ) : (
          <div className="timu-directory">
            <div className="timu-picker">
              <span className="timu-pencil">
                <SquarePen size={26} />
              </span>
              <h3>{t.timuNew}</h3>
              <p>{t.timuPick}</p>
              <label className="timu-recipient">
                <span>{t.to}</span>
                <input
                  ref={searchInput}
                  type="search"
                  placeholder={t.timuSearch}
                  aria-label={t.timuSearch}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <Search size={18} aria-hidden="true" />
              </label>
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
                {choices.map((p) => (
                  <button key={p.id} type="button" disabled={open.isPending} onClick={() => open.mutate(p.id)}>
                    <Avatar contact={person(p.id)} size={44} />
                    <span>
                      <strong>{colleagueName(p)}</strong>
                      <small>@{p.username}</small>
                    </span>
                    <ChevronRight size={16} />
                  </button>
                ))}
              </fieldset>
            </div>
          </div>
        )}
      </section>
      {channelDialog === 'browse' && (
        <BrowseChannels
          api={source.timu}
          onOpen={channelChanged}
          onCreate={() => setChannelDialog('create')}
          onClose={() => setChannelDialog(null)}
        />
      )}
      {(channelDialog === 'create' || (channelDialog === 'edit' && active)) && (
        <ChannelSettings
          api={source.timu}
          channel={channelDialog === 'edit' ? (active ?? undefined) : undefined}
          colleagues={people.data?.colleagues ?? []}
          onOpen={channelChanged}
          onClose={() => setChannelDialog(null)}
        />
      )}
    </main>
  );
}
