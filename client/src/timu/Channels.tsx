import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import {
  Archive,
  ArchiveRestore,
  Compass,
  Globe,
  Hash,
  LockKeyhole,
  LogOut,
  Megaphone,
  MessagesSquare,
  Plus,
  Search,
  Shield,
  ShieldOff,
  Trash2,
  UserMinus,
} from 'lucide-react';
import { useState } from 'react';
import { Avatar } from '../components/Avatar';
import { IconButton } from '../components/IconButton';
import { Modal, ModalHeader } from '../components/Modal';
import { useI18n } from '../i18n';
import type { Colleague, Contact } from '../types';
import { type ChannelChanges, type Conversation, nextPage, type Posting, type TimuApi, type Visibility } from './api';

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

export function BrowseChannels({
  api,
  onClose,
  onOpen,
  onCreate,
  admin = false,
  onManage,
}: Props & {
  onCreate: () => void;
  /** An administrator also sees every channel, private ones included, to manage it. */
  admin?: boolean;
  onManage?: (row: Conversation) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const [everything, setEverything] = useState(false);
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
  if (admin && everything) {
    return <AllChannels api={api} onClose={onClose} onManage={onManage} onBack={() => setEverything(false)} />;
  }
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
        {admin ? (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEverything(true)}>
            {t.timuAllChannels}
          </button>
        ) : (
          <span className="text-fg-muted text-sm">{t.timuCreateHint}</span>
        )}
        <button type="button" className="btn btn-secondary btn-sm shrink-0" onClick={onCreate}>
          <Plus size={15} aria-hidden="true" />
          {t.timuCreateChannel}
        </button>
      </footer>
    </Modal>
  );
}

/** Every channel of the organization, for its administrators: each one opened to be managed. */
function AllChannels({
  api,
  onClose,
  onManage,
  onBack,
}: {
  api: TimuApi;
  onClose: () => void;
  onManage?: (row: Conversation) => void;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const result = useInfiniteQuery({
    queryKey: ['administered'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.administered(pageParam),
    getNextPageParam: nextPage,
  });
  const open = useMutation({ mutationFn: (id: string) => api.conversation(id), onSuccess: onManage });
  const all = result.data?.pages.flat() ?? [];
  const rows = all.filter((row) => fold(row.name).includes(fold(query.trim())));
  return (
    <Modal label={t.timuAllChannels} onClose={onClose}>
      <ModalHeader title={t.timuAllChannels} onClose={onClose} />
      <p className="text-fg-muted px-6 text-sm">{t.timuAllChannelsHint}</p>
      <div className="px-6 pt-2 pb-1">
        <Filter value={query} onChange={setQuery} label={t.timuFindChannel} />
      </div>
      <div className="min-h-0 overflow-y-auto px-3 pt-2 pb-4">
        {result.isPending && (
          <p role="status" className="text-fg-muted px-3 py-2 text-sm">
            {t.loadingList}
          </p>
        )}
        {(result.isError || open.isError) && (
          <p role="alert" className="px-3 py-2 text-sm">
            {t.timuUnavailable}
          </p>
        )}
        {!!all.length && !rows.length && <p className="text-fg-muted px-3 py-2 text-sm">{t.noResults(query)}</p>}
        <ul>
          {rows.map((row) => (
            <li key={row.id} className="hover:bg-hover flex items-center gap-3 rounded-lg px-3 py-2">
              <span className="bg-accent-muted text-fg-accent grid size-8 shrink-0 place-items-center rounded-md">
                {row.visibility === 'public' ? (
                  <Hash size={16} aria-hidden="true" />
                ) : (
                  <LockKeyhole size={15} aria-hidden="true" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <strong className="block truncate font-semibold">{row.name}</strong>
                <span className="text-fg-muted text-xs">
                  {t.timuMemberCount(row.member_count)}
                  {row.archived && ` · ${t.timuArchivedBadge}`}
                </span>
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={open.isPending}
                onClick={() => open.mutate(row.id)}
              >
                {t.timuManage}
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
      <footer className="border-line flex justify-start border-t px-6 py-3">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
          {t.timuBrowse}
        </button>
      </footer>
    </Modal>
  );
}

interface SettingsProps extends Props {
  /** The channel to show and manage; none to create one. */
  channel?: Conversation;
  colleagues: Colleague[];
  person: (id: string) => Contact;
  /** Who is looking: their id, and whether they administer the organization. */
  me: string | undefined;
  admin: boolean;
  /** The channel is gone for the person: they left it, or it was deleted. */
  onGone?: () => void;
  /** A change applied at once, the dialog staying open: a member out, a manager named. */
  onChanged?: (row: Conversation) => void;
  /** Channels may be encrypted end to end: a private one is offered so at its creation. */
  encryption?: boolean;
}

/**
 * A channel's details, to every member: its name, topic and members, and leaving it. Its managers
 * and the organization's administrators also change it, take people out, name managers, archive it;
 * administrators delete it. Without a channel, creates one.
 */
export function ChannelSettings({
  api,
  channel: initial,
  colleagues,
  person,
  me,
  admin,
  onClose,
  onOpen,
  onGone,
  onChanged,
  encryption = false,
}: SettingsProps) {
  const { t } = useI18n();
  /** The channel as the last change left it. */
  const [channel, setChannel] = useState(initial);
  // An encrypted channel is its managers' alone; its deletion stays the administrators'.
  const canManage = !channel || (admin && !channel.encrypted) || (!!me && channel.managers.includes(me));
  const member = !!channel && !!me && channel.members.includes(me);
  const [name, setName] = useState(channel?.name ?? '');
  const [description, setDescription] = useState(channel?.description ?? '');
  const [visibility, setVisibility] = useState<Visibility>(channel?.visibility ?? 'private');
  const [posting, setPosting] = useState<Posting>(channel?.posting ?? 'everyone');
  const [encrypted, setEncrypted] = useState(false);
  const [members, setMembers] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [deleting, setDeleting] = useState(false);
  const title = !channel ? t.timuCreateChannel : canManage ? t.timuSettings : t.timuDetails;
  const changes = (): ChannelChanges => ({
    ...(name.trim() !== channel?.name && { name: name.trim() }),
    ...(description.trim() !== channel?.description && { description: description.trim() }),
    ...(visibility !== channel?.visibility && { visibility }),
    ...(posting !== channel?.posting && { posting }),
    ...(members.length > 0 && { add_members: members }),
  });
  const save = useMutation({
    mutationFn: () =>
      channel
        ? api.manageChannel(channel.id, changes())
        : api.createChannel(
            name.trim(),
            visibility,
            members,
            description.trim(),
            posting,
            encrypted && visibility === 'private',
          ),
    onSuccess: onOpen,
  });
  /** A change that applies at once: a member out, a manager named. The dialog stays open. */
  const change = useMutation({
    mutationFn: (next: ChannelChanges) => api.manageChannel(channel?.id ?? '', next),
    onSuccess: (row) => {
      setChannel(row);
      onChanged?.(row);
    },
  });
  /** Archived or brought back: the dialog closes on the channel as it now is. */
  const archive = useMutation({
    mutationFn: (archived: boolean) => api.manageChannel(channel?.id ?? '', { archived }),
    onSuccess: onOpen,
  });
  const leave = useMutation({ mutationFn: () => api.leaveChannel(channel?.id ?? ''), onSuccess: onGone });
  const remove = useMutation({ mutationFn: () => api.deleteChannel(channel?.id ?? ''), onSuccess: onGone });
  const people = colleagues.filter((p) => !channel?.members.includes(p.id));
  const shown = people.filter((p) => fold(`${colleagueName(p)} ${p.username}`).includes(fold(query.trim())));
  const tooLong = new TextEncoder().encode(name.trim()).length > 255;
  const descriptionTooLong = [...description.trim()].length > 1000;
  const valid = !!name.trim() && !tooLong && !descriptionTooLong;
  const unchanged = !!channel && Object.keys(changes()).length === 0;
  const failed = save.isError || change.isError || archive.isError || leave.isError || remove.isError;
  const busy = save.isPending || change.isPending || archive.isPending || leave.isPending || remove.isPending;
  const editable = canManage && !channel?.archived;
  return (
    <Modal label={title} onClose={onClose}>
      <ModalHeader title={title} onClose={onClose} />
      <form
        className="flex min-h-0 flex-col"
        onSubmit={(e) => {
          e.preventDefault();
          if (editable && valid && !unchanged && !busy) {
            save.mutate();
          }
        }}
      >
        <div className="space-y-6 overflow-y-auto px-6 pt-3 pb-5">
          {channel?.archived && (
            <p className="bg-canvas-muted rounded-lg px-3 py-2.5 text-sm" role="status">
              {t.timuArchived}
            </p>
          )}
          {editable ? (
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
          ) : (
            channel && (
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
              </div>
            )
          )}
          {editable ? (
            <div>
              <label htmlFor="timu-channel-description" className="mb-1.5 block font-semibold">
                {t.timuDescription}
              </label>
              <textarea
                id="timu-channel-description"
                rows={2}
                aria-invalid={descriptionTooLong || undefined}
                aria-describedby="timu-channel-description-hint"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                className="border-line-emphasis bg-canvas focus:border-focus w-full resize-y rounded-md border px-3 py-2 outline-none"
              />
              <p
                id="timu-channel-description-hint"
                className={descriptionTooLong ? 'text-fg-danger mt-1.5 text-sm' : 'text-fg-muted mt-1.5 text-sm'}
              >
                {descriptionTooLong ? t.timuDescriptionTooLong : t.timuDescriptionHint}
              </p>
            </div>
          ) : (
            channel?.description && (
              <div>
                <h3 className="mb-1.5 font-semibold">{t.timuDescription}</h3>
                <p className="text-fg-muted text-sm whitespace-pre-line">{channel.description}</p>
              </div>
            )
          )}
          {editable && (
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
                          // Encrypted, a channel stays private: its keys are its members'.
                          disabled={value === 'public' && !!channel?.encrypted}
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
              {!channel && encryption && visibility === 'private' && (
                <label className="mt-3 flex items-start gap-3">
                  <input
                    type="checkbox"
                    className="accent-primary mt-1 size-4"
                    checked={encrypted}
                    onChange={(event) => setEncrypted(event.target.checked)}
                  />
                  <span>
                    <strong className="block font-semibold">{t.timuEncryptAtCreation}</strong>
                    <span className="text-fg-muted text-sm">{t.timuEncryptAtCreationHint}</span>
                  </span>
                </label>
              )}
            </fieldset>
          )}
          {editable && (
            <fieldset>
              <legend className="mb-2 font-semibold">{t.timuPosting}</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {(['everyone', 'managers'] as const).map((value) => (
                  <label
                    key={value}
                    className="border-line has-checked:border-focus has-checked:bg-accent-muted hover:border-line-emphasis has-focus-visible:outline-focus relative flex cursor-pointer flex-col gap-1 rounded-lg border p-3 has-focus-visible:outline-2"
                  >
                    <span className="flex items-center gap-2">
                      {value === 'everyone' ? (
                        <MessagesSquare size={16} className="text-fg-muted shrink-0" aria-hidden="true" />
                      ) : (
                        <Megaphone size={16} className="text-fg-muted shrink-0" aria-hidden="true" />
                      )}
                      <strong className="flex-1 font-semibold">
                        {value === 'everyone' ? t.timuPostingEveryone : t.timuPostingManagers}
                      </strong>
                      <input
                        type="radio"
                        name="posting"
                        checked={posting === value}
                        onChange={() => setPosting(value)}
                        className="accent-primary"
                      />
                    </span>
                    <span className="text-fg-muted text-sm leading-snug">
                      {value === 'everyone' ? t.timuPostingEveryoneHint : t.timuPostingManagersHint}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {channel && (
            <section aria-labelledby="timu-channel-members">
              <h3 id="timu-channel-members" className="mb-2 font-semibold">
                {t.timuMembers} <span className="text-fg-muted font-normal">{channel.members.length}</span>
              </h3>
              <ul className="border-line max-h-60 overflow-y-auto rounded-lg border p-1">
                {channel.members.map((id) => {
                  const who = person(id);
                  const manager = channel.managers.includes(id);
                  return (
                    <li key={id} className="flex items-center gap-3 rounded-md px-2 py-1.5">
                      <Avatar contact={who} size={28} />
                      <span className="min-w-0 flex-1 truncate">{who.name}</span>
                      {manager && (
                        <span className="bg-accent-muted text-fg-accent rounded-full px-2 py-0.5 text-xs">
                          {t.timuManager}
                        </span>
                      )}
                      {editable && (
                        <>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            disabled={busy}
                            aria-label={manager ? t.timuUnmakeManager(who.name) : t.timuMakeManager(who.name)}
                            title={manager ? t.timuUnmakeManager(who.name) : t.timuMakeManager(who.name)}
                            onClick={() => change.mutate(manager ? { remove_managers: [id] } : { add_managers: [id] })}
                          >
                            {manager ? (
                              <ShieldOff size={14} aria-hidden="true" />
                            ) : (
                              <Shield size={14} aria-hidden="true" />
                            )}
                          </button>
                          {id !== me && (
                            <IconButton
                              icon={UserMinus}
                              label={t.timuRemoveMember(who.name)}
                              disabled={busy}
                              onClick={() => change.mutate({ remove_members: [id] })}
                            />
                          )}
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {editable && !!people.length && (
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
          {channel && (canManage || member || admin) && (
            <div className="flex flex-wrap gap-2">
              {canManage && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={busy}
                  title={channel.archived ? undefined : t.timuArchiveHint}
                  onClick={() => archive.mutate(!channel.archived)}
                >
                  {channel.archived ? (
                    <ArchiveRestore size={15} aria-hidden="true" />
                  ) : (
                    <Archive size={15} aria-hidden="true" />
                  )}
                  {channel.archived ? t.timuRestore : t.timuArchive}
                </button>
              )}
              {member && (
                <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => leave.mutate()}>
                  <LogOut size={15} aria-hidden="true" />
                  {t.timuLeave}
                </button>
              )}
              {admin && !deleting && (
                <button
                  type="button"
                  className="btn btn-secondary text-fg-danger"
                  disabled={busy}
                  onClick={() => setDeleting(true)}
                >
                  <Trash2 size={15} aria-hidden="true" />
                  {t.timuDeleteChannel}
                </button>
              )}
            </div>
          )}
          {channel && deleting && (
            <div
              className="border-danger-emphasis bg-danger-muted flex flex-col gap-3 rounded-lg border p-3"
              role="alert"
            >
              <p className="text-sm">{t.timuDeleteConfirm(channel.name ?? '')}</p>
              <div className="flex gap-2">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDeleting(false)}>
                  {t.cancel}
                </button>
                <button
                  type="button"
                  className="btn btn-sm bg-danger-emphasis text-canvas hover:opacity-90"
                  disabled={busy}
                  onClick={() => remove.mutate()}
                >
                  {t.timuDeleteForGood}
                </button>
              </div>
            </div>
          )}
          {failed && (
            <p role="alert" className="text-fg-danger text-sm">
              {t.timuChannelFailed}
            </p>
          )}
        </div>
        <footer className="border-line flex justify-end gap-2 border-t px-6 py-3">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {editable ? t.cancel : t.close}
          </button>
          {editable && (
            <button type="submit" className="btn btn-primary" disabled={!valid || unchanged || busy}>
              {channel ? t.saveChanges : t.create}
            </button>
          )}
        </footer>
      </form>
    </Modal>
  );
}
