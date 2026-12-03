import {
  QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { ArrowLeft, ArrowUpRight, BookUser, Hash, MessagesSquare, Search, SquarePen } from 'lucide-react';
import { useState } from 'react';
import type { AppId } from '../apps';
import { AppSwitcher } from '../components/AppSwitcher';
import { Avatar } from '../components/Avatar';
import { IconButton } from '../components/IconButton';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { MailSource } from '../mail/source';
import type { Colleague, Contact } from '../types';
import { type Conversation, nextPage } from './api';
import { ChatHistory } from './ChatHistory';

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
  const [active, setActive] = useState<Conversation | null>();
  const [showPane, setShowPane] = useState(false);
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
        <Hash aria-hidden="true" size={size * 0.53} />
      </span>
    ) : (
      <Avatar contact={{ name: title(row), email: person(peerId(row)).email }} size={size} />
    );
  return (
    <main className="bg-canvas text-fg grid h-dvh min-h-0 md:grid-cols-[260px_minmax(0,1fr)] xl:grid-cols-[280px_minmax(0,1fr)]">
      <aside className={cx('bg-sidebar text-sidebar-fg flex min-h-0 flex-col', showPane && 'max-md:hidden')}>
        <header className="border-sidebar-line flex h-[68px] shrink-0 items-center gap-3 border-b px-4">
          <AppSwitcher current="timu" onSwitch={onSwitch} loadAccount={source.account} onOpenAdmin={onOpenAdmin} />
          <span className="border-sidebar-line h-5 border-l" />
          <MessagesSquare size={22} className="text-sidebar-fg-active" />
          <h1 className="text-sidebar-fg-active text-xl font-bold tracking-tight">Timu</h1>
        </header>
        <div className="flex-1 overflow-y-auto px-3 py-5">
          <button
            type="button"
            className="bg-sidebar-button text-sidebar-button-fg hover:bg-sidebar-button-hover flex w-full items-center gap-3 rounded-lg px-3.5 py-2.5 text-left font-semibold"
            onClick={() => {
              setActive(null);
              setShowPane(true);
              setSearch('');
              open.reset();
            }}
          >
            <SquarePen size={17} /> {t.timuNew}
          </button>
          <nav aria-label={t.timuDiscussions} className="mt-7">
            {list.isPending && (
              <p role="status" className="px-3 text-sm">
                {t.loadingList}
              </p>
            )}
            {list.isError && (
              <p role="alert" className="px-3 text-sm">
                {t.timuUnavailable}{' '}
                <button type="button" className="underline" onClick={() => void list.refetch()}>
                  {t.retry}
                </button>
              </p>
            )}
            {[
              { label: t.timuChannels, items: rows.filter((row) => row.name) },
              { label: t.timuDirect, items: rows.filter((row) => !row.name) },
            ].map(
              ({ label, items }) =>
                (items.length > 0 || (label === t.timuDirect && list.isSuccess)) && (
                  <section key={label} className="mb-6">
                    <h2 className="mb-2 px-3 text-xs font-semibold tracking-wide">{label}</h2>
                    {!items.length && <p className="px-3 text-sm">{t.timuEmpty}</p>}
                    {items.map((row) => (
                      <button
                        key={row.id}
                        type="button"
                        aria-current={row.id === active?.id ? 'true' : undefined}
                        onClick={() => select(row)}
                        className={cx(
                          'flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left',
                          row.id === active?.id
                            ? 'bg-sidebar-active text-sidebar-fg-active font-semibold'
                            : 'hover:bg-sidebar-hover',
                        )}
                      >
                        {row.name ? <Hash size={18} /> : badge(row, 26)}
                        <span className="truncate">{title(row)}</span>
                      </button>
                    ))}
                  </section>
                ),
            )}
            {list.hasNextPage && (
              <button
                type="button"
                disabled={list.isFetchingNextPage}
                className="mx-3 underline"
                onClick={() => void list.fetchNextPage()}
              >
                {t.timuMore}
              </button>
            )}
          </nav>
        </div>
        <footer className="border-sidebar-line flex items-center gap-3 border-t px-5 py-4">
          <Avatar contact={me} size={36} />
          <div className="min-w-0">
            <p className="text-sidebar-fg-active truncate font-semibold">{me.name}</p>
            <p className="truncate text-xs">{me.email}</p>
          </div>
        </footer>
      </aside>
      <section className={cx('flex min-h-0 min-w-0 flex-col', !showPane && 'max-md:hidden')}>
        <header className="border-line flex h-[68px] shrink-0 items-center gap-3 border-b px-4 md:px-7">
          <IconButton icon={ArrowLeft} label={t.back} className="md:hidden" onClick={() => setShowPane(false)} />
          {active ? badge(active, 36) : <BookUser size={20} className="text-fg-muted" />}
          <div className="min-w-0">
            <h2 className="truncate text-lg font-semibold">{active ? title(active) : t.timuDirectory}</h2>
            {active && <p className="text-fg-muted text-xs">{active.name ? t.timuChannel : t.timuDirect}</p>}
          </div>
        </header>
        {active ? (
          <ChatHistory
            key={active.id}
            api={source.timu}
            id={active.id}
            title={title(active)}
            badge={badge(active, 58)}
            person={person}
            body={drafts[active.id] ?? ''}
            setBody={(value) => setDrafts((previous) => ({ ...previous, [active.id]: value }))}
          />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-[780px] px-5 pt-8 pb-12 sm:px-9 md:pt-[clamp(2rem,8vh,5rem)]">
              <div className="bg-accent-muted text-fg-accent relative isolate overflow-hidden rounded-xl px-5 py-7 sm:px-8 sm:py-9">
                <MessagesSquare
                  aria-hidden="true"
                  strokeWidth={0.85}
                  className="pointer-events-none absolute -right-4 -bottom-10 -z-10 size-40 -rotate-12 opacity-[0.12] sm:right-6 sm:size-48"
                />
                <h3 className="text-fg text-2xl font-bold tracking-[-0.04em] sm:text-[32px]">{t.timuNew}</h3>
                <p className="mt-1 max-w-[80%]">{t.timuPick}</p>
              </div>
              <label className="border-line-emphasis bg-canvas text-fg-muted focus-within:ring-focus mt-6 flex items-center gap-3 rounded-lg border px-4 py-3 focus-within:ring-2">
                <Search size={18} />
                <input
                  type="search"
                  className="text-fg min-w-0 flex-1 bg-transparent outline-none"
                  placeholder={t.timuSearch}
                  aria-label={t.timuSearch}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </label>
              <h4 className="text-fg-muted mt-7 mb-2 text-xs font-semibold tracking-wide">{t.colleagues}</h4>
              {people.isPending && <p role="status">{t.adminLoading}</p>}
              {people.isError && (
                <button type="button" className="btn btn-secondary" onClick={() => void people.refetch()}>
                  {t.directoryUnavailable} {t.retry}
                </button>
              )}
              {people.isSuccess && !choices.length && (
                <p className="text-fg-muted">{search ? t.noResults(search) : t.timuNoPeople}</p>
              )}
              {open.isError && (
                <p role="alert" className="text-fg-danger">
                  {t.timuOpenFailed}
                </p>
              )}
              {choices.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  disabled={open.isPending}
                  onClick={() => open.mutate(p.id)}
                  className="border-line hover:bg-canvas-muted group flex w-full items-center gap-3 border-b px-2 py-3 text-left"
                >
                  <Avatar contact={person(p.id)} size={38} />
                  <span className="min-w-0 flex-1">
                    <strong className="block truncate font-semibold">{colleagueName(p)}</strong>
                    <span className="text-fg-muted block truncate text-xs">@{p.username}</span>
                  </span>
                  <ArrowUpRight size={17} className="text-fg-muted group-hover:text-fg-accent" />
                </button>
              ))}
            </div>
          </div>
        )}
      </section>
    </main>
  );
}
