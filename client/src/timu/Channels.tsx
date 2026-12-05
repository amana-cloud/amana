import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { Compass, Globe, Hash, LockKeyhole, Plus, Search } from 'lucide-react';
import { useState } from 'react';
import { Avatar } from '../components/Avatar';
import { Modal, ModalHeader } from '../components/Modal';
import { useI18n } from '../i18n';
import type { Colleague, Contact } from '../types';
import { type Conversation, nextPage, type TimuApi, type Visibility } from './api';

interface Props {
  api: TimuApi;
  onClose: () => void;
  onOpen: (row: Conversation) => void;
}

const colleagueName = (person: Colleague) =>
  [person.firstName, person.lastName].filter(Boolean).join(' ') || person.username;

/** Case and accents ignored: "general" finds "général". */
const fold = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase();

function Filter({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
  return (
    <label className="border-line-emphasis bg-canvas focus-within:border-focus flex h-9 items-center gap-2 rounded-md border px-3">
      <Search size={15} className="text-fg-muted shrink-0" aria-hidden="true" />
      <input
        data-autofocus
        type="search"
        aria-label={label}
        placeholder={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="min-w-0 flex-1 text-sm outline-none"
      />
    </label>
  );
}

export function BrowseChannels({ api, onClose, onOpen, onCreate }: Props & { onCreate: () => void }) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const result = useInfiniteQuery({
    queryKey: ['publicChannels'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.discover(pageParam),
    getNextPageParam: nextPage,
  });
  const join = useMutation({
    mutationFn: (id: string) => api.joinChannel(id),
    onSuccess: onOpen,
    onError: () => void result.refetch(),
  });
  const all = result.data?.pages.flat() ?? [];
  const rows = all.filter((row) => fold(row.name).includes(fold(query.trim())));
  return (
    <Modal label={t.timuBrowse} onClose={onClose}>
      <ModalHeader title={t.timuBrowse} onClose={onClose} />
      {!(result.isSuccess && !all.length) && (
        <div className="px-6 pt-2 pb-1">
          <Filter value={query} onChange={setQuery} label={t.timuFindChannel} />
        </div>
      )}
      <div className="min-h-0 overflow-y-auto px-3 pt-2 pb-4">
        {result.isPending && (
          <p role="status" className="text-fg-muted px-3 py-2 text-sm">
            {t.loadingList}
          </p>
        )}
        {result.isError && (
          <p role="alert" className="px-3 py-2 text-sm">
            {t.timuUnavailable}{' '}
            <button type="button" className="underline" onClick={() => void result.refetch()}>
              {t.retry}
            </button>
          </p>
        )}
        {result.isSuccess && !all.length && (
          <div className="flex flex-col items-center px-6 py-8 text-center">
            <span className="bg-accent-muted text-fg-accent grid size-11 place-items-center rounded-lg">
              <Compass size={20} aria-hidden="true" />
            </span>
            <p className="mt-3 font-semibold">{t.timuNoChannels}</p>
            <p className="text-fg-muted mt-1 text-sm">{t.timuNoChannelsHint}</p>
          </div>
        )}
        {!!all.length && !rows.length && <p className="text-fg-muted px-3 py-2 text-sm">{t.noResults(query)}</p>}
        {join.isError && (
          <p role="alert" className="text-fg-danger px-3 py-2 text-sm">
            {t.timuChannelFailed}
          </p>
        )}
        <ul>
          {rows.map((row) => (
            <li key={row.id} className="hover:bg-hover flex items-center gap-3 rounded-lg px-3 py-2">
              <span className="bg-accent-muted text-fg-accent grid size-8 shrink-0 place-items-center rounded-md">
                <Hash size={16} aria-hidden="true" />
              </span>
              <strong className="min-w-0 flex-1 truncate font-semibold">{row.name}</strong>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={join.isPending}
                onClick={() => join.mutate(row.id)}
              >
                {t.timuJoin}
              </button>
            </li>
          ))}
        </ul>
        {result.hasNextPage && (
          <button
            type="button"
            className="btn btn-secondary btn-sm mx-3 mt-2"
            disabled={result.isFetchingNextPage}
            onClick={() => void result.fetchNextPage()}
          >
            {t.timuMore}
          </button>
        )}
      </div>
      <footer className="border-line flex items-center justify-between gap-3 border-t px-6 py-3">
        <span className="text-fg-muted text-sm">{t.timuCreateHint}</span>
        <button type="button" className="btn btn-secondary btn-sm shrink-0" onClick={onCreate}>
          <Plus size={15} aria-hidden="true" />
          {t.timuCreateChannel}
        </button>
      </footer>
    </Modal>
  );
}

export function ChannelSettings({
  api,
  channel,
  colleagues,
  person,
  onClose,
  onOpen,
}: Props & { channel?: Conversation; colleagues: Colleague[]; person: (id: string) => Contact }) {
  const { t } = useI18n();
  const [name, setName] = useState(channel?.name ?? '');
  const [visibility, setVisibility] = useState<Visibility>(channel?.visibility ?? 'private');
  const [members, setMembers] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const title = channel ? t.timuSettings : t.timuCreateChannel;
  const save = useMutation({
    mutationFn: () =>
      channel
        ? api.manageChannel(channel.id, visibility === channel.visibility ? undefined : visibility, members)
        : api.createChannel(name.trim(), visibility, members),
    onSuccess: onOpen,
  });
  const people = colleagues.filter((p) => !channel?.members.includes(p.id));
  const shown = people.filter((p) => fold(`${colleagueName(p)} ${p.username}`).includes(fold(query.trim())));
  const tooLong = new TextEncoder().encode(name.trim()).length > 255;
  const valid = !!name.trim() && !tooLong;
  const unchanged = !!channel && visibility === channel.visibility && !members.length;
  return (
    <Modal label={title} onClose={onClose}>
      <ModalHeader title={title} onClose={onClose} />
      <form
        className="flex min-h-0 flex-col"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && !unchanged && !save.isPending) {
            save.mutate();
          }
        }}
      >
        <div className="space-y-6 overflow-y-auto px-6 pt-3 pb-5">
          {channel ? (
            <div className="bg-canvas-muted flex items-center gap-3 rounded-lg px-3 py-2.5">
              <span className="bg-accent-muted text-fg-accent grid size-9 shrink-0 place-items-center rounded-md">
                {channel.visibility === 'public' ? (
                  <Hash size={17} aria-hidden="true" />
                ) : (
                  <LockKeyhole size={16} aria-hidden="true" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <strong className="block truncate font-semibold">{channel.name}</strong>
                <span className="text-fg-muted text-sm">{t.timuMemberCount(channel.members.length)}</span>
              </span>
              <span className="flex -space-x-1.5" aria-hidden="true">
                {channel.members.slice(0, 4).map((id) => (
                  <span key={id} className="ring-canvas-muted rounded-full ring-2">
                    <Avatar contact={person(id)} size={24} />
                  </span>
                ))}
              </span>
            </div>
          ) : (
            <div>
              <label htmlFor="timu-channel-name" className="mb-1.5 block font-semibold">
                {t.timuChannelName}
              </label>
              <div className="border-line-emphasis bg-canvas focus-within:border-focus flex h-10 items-center rounded-md border px-3">
                <Hash size={16} className="text-fg-muted mr-2 shrink-0" aria-hidden="true" />
                <input
                  id="timu-channel-name"
                  data-autofocus
                  required
                  autoComplete="off"
                  placeholder={t.timuChannelPlaceholder}
                  aria-invalid={tooLong || undefined}
                  aria-describedby="timu-channel-hint"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="min-w-0 flex-1 outline-none"
                />
              </div>
              <p
                id="timu-channel-hint"
                className={tooLong ? 'text-fg-danger mt-1.5 text-sm' : 'text-fg-muted mt-1.5 text-sm'}
              >
                {tooLong ? t.timuNameTooLong : t.timuChannelNameHint}
              </p>
            </div>
          )}
          <fieldset>
            <legend className="mb-2 font-semibold">{t.timuVisibility}</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {(['private', 'public'] as const).map((value) => {
                const Icon = value === 'private' ? LockKeyhole : Globe;
                return (
                  <label
                    key={value}
                    className="border-line has-checked:border-focus has-checked:bg-accent-muted hover:border-line-emphasis has-focus-visible:outline-focus relative flex cursor-pointer flex-col gap-1 rounded-lg border p-3 has-focus-visible:outline-2"
                  >
                    <span className="flex items-center gap-2">
                      <Icon size={16} className="text-fg-muted shrink-0" aria-hidden="true" />
                      <strong className="flex-1 font-semibold">
                        {value === 'private' ? t.timuPrivate : t.timuPublic}
                      </strong>
                      <input
                        type="radio"
                        name="visibility"
                        checked={visibility === value}
                        onChange={() => setVisibility(value)}
                        className="accent-primary"
                      />
                    </span>
                    <span className="text-fg-muted text-sm leading-snug">
                      {value === 'private' ? t.timuPrivateHint : t.timuPublicHint}
                    </span>
                  </label>
                );
              })}
            </div>
          </fieldset>
          {!!people.length && (
            <fieldset>
              <legend className="mb-2 flex w-full items-baseline justify-between font-semibold">
                {t.timuAddMembers}
                {!!members.length && (
                  <span className="text-fg-muted text-sm font-normal">{t.timuSelected(members.length)}</span>
                )}
              </legend>
              {people.length > 6 && (
                <div className="mb-2">
                  <Filter value={query} onChange={setQuery} label={t.timuSearch} />
                </div>
              )}
              <div className="border-line max-h-52 overflow-y-auto rounded-lg border p-1">
                {shown.map((p) => (
                  <label
                    key={p.id}
                    className="hover:bg-hover has-checked:bg-accent-muted flex cursor-pointer items-center gap-3 rounded-md px-2 py-1.5"
                  >
                    <Avatar contact={person(p.id)} size={28} />
                    <span className="min-w-0 flex-1 truncate">{colleagueName(p)}</span>
                    <input
                      type="checkbox"
                      className="accent-primary size-4 shrink-0"
                      checked={members.includes(p.id)}
                      onChange={(e) =>
                        setMembers(e.target.checked ? [...members, p.id] : members.filter((id) => id !== p.id))
                      }
                    />
                  </label>
                ))}
                {!shown.length && <p className="text-fg-muted px-2 py-1.5 text-sm">{t.noResults(query)}</p>}
              </div>
            </fieldset>
          )}
          {save.isError && (
            <p role="alert" className="text-fg-danger text-sm">
              {t.timuChannelFailed}
            </p>
          )}
        </div>
        <footer className="border-line flex justify-end gap-2 border-t px-6 py-3">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button type="submit" className="btn btn-primary" disabled={!valid || unchanged || save.isPending}>
            {channel ? t.saveChanges : t.create}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
