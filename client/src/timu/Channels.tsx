import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { Globe, Hash, LockKeyhole, Plus } from 'lucide-react';
import { useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { useI18n } from '../i18n';
import type { Colleague } from '../types';
import { type Conversation, nextPage, type TimuApi, type Visibility } from './api';

interface Props {
  api: TimuApi;
  onClose: () => void;
  onOpen: (row: Conversation) => void;
}

export function BrowseChannels({ api, onClose, onOpen, onCreate }: Props & { onCreate: () => void }) {
  const { t } = useI18n();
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
  const rows = result.data?.pages.flat() ?? [];
  return (
    <Modal label={t.timuBrowse} onClose={onClose}>
      <ModalHeader title={t.timuBrowse} onClose={onClose} />
      <div className="overflow-y-auto px-6 pt-4 pb-5">
        <button type="button" className="btn btn-primary mb-4" onClick={onCreate}>
          <Plus size={16} />
          {t.timuCreateChannel}
        </button>
        {result.isPending && <p role="status">{t.loadingList}</p>}
        {result.isError && (
          <p role="alert">
            {t.timuUnavailable}{' '}
            <button type="button" className="underline" onClick={() => void result.refetch()}>
              {t.retry}
            </button>
          </p>
        )}
        {result.isSuccess && !rows.length && <p className="text-fg-muted">{t.timuNoChannels}</p>}
        {join.isError && (
          <p role="alert" className="text-fg-danger">
            {t.timuChannelFailed}
          </p>
        )}
        {rows.map((row) => (
          <div key={row.id} className="border-line flex items-center gap-2 border-t py-2.5">
            <Hash size={17} className="text-fg-accent shrink-0" />
            <strong className="min-w-0 flex-1 truncate">{row.name}</strong>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={join.isPending}
              onClick={() => join.mutate(row.id)}
            >
              {t.timuJoin}
            </button>
          </div>
        ))}
        {result.hasNextPage && (
          <button
            type="button"
            className="btn btn-secondary"
            disabled={result.isFetchingNextPage}
            onClick={() => void result.fetchNextPage()}
          >
            {t.timuMore}
          </button>
        )}
      </div>
    </Modal>
  );
}

export function ChannelSettings({
  api,
  channel,
  colleagues,
  onClose,
  onOpen,
}: Props & { channel?: Conversation; colleagues: Colleague[] }) {
  const { t } = useI18n();
  const [name, setName] = useState(channel?.name ?? '');
  const [visibility, setVisibility] = useState<Visibility>(channel?.visibility ?? 'private');
  const [members, setMembers] = useState<string[]>([]);
  const title = channel ? t.timuSettings : t.timuCreateChannel;
  const save = useMutation({
    mutationFn: () =>
      channel
        ? api.manageChannel(channel.id, visibility === channel.visibility ? undefined : visibility, members)
        : api.createChannel(name.trim(), visibility, members),
    onSuccess: onOpen,
  });
  const people = colleagues.filter((p) => !channel?.members.includes(p.id));
  const valid = !!name.trim() && new TextEncoder().encode(name.trim()).length <= 255;
  return (
    <Modal label={title} onClose={onClose}>
      <ModalHeader title={title} onClose={onClose} />
      <form
        className="flex min-h-0 flex-col"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid && !save.isPending) save.mutate();
        }}
      >
        <div className="space-y-5 overflow-y-auto px-6 py-4">
          {channel ? (
            <h3 className="text-fg-muted font-semibold">#{name}</h3>
          ) : (
            <label className="block font-semibold">
              {t.timuChannelName}
              <input
                data-autofocus
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="border-line-emphasis bg-canvas mt-2 block w-full rounded-lg border px-3 py-2 font-normal"
              />
            </label>
          )}
          <fieldset>
            <legend className="mb-2 font-semibold">{t.timuVisibility}</legend>
            {(['private', 'public'] as const).map((value) => {
              const Icon = value === 'private' ? LockKeyhole : Globe;
              return (
                <label
                  key={value}
                  className="border-line has-checked:bg-accent-muted has-checked:border-focus mb-2 flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5"
                >
                  <Icon size={18} className="mt-0.5 shrink-0" />
                  <span className="flex-1">
                    <strong className="block">{value === 'private' ? t.timuPrivate : t.timuPublic}</strong>
                    <span className="text-fg-muted text-sm">
                      {value === 'private' ? t.timuPrivateHint : t.timuPublicHint}
                    </span>
                  </span>
                  <input
                    type="radio"
                    name="visibility"
                    checked={visibility === value}
                    onChange={() => setVisibility(value)}
                    className="accent-primary mt-1"
                  />
                </label>
              );
            })}
          </fieldset>
          {!!people.length && (
            <fieldset>
              <legend className="mb-1 font-semibold">{t.timuAddMembers}</legend>
              <div className="max-h-40 overflow-auto">
                {people.map((p) => (
                  <label key={p.id} className="flex items-center gap-2 px-1 py-1.5">
                    <input
                      type="checkbox"
                      className="accent-primary"
                      checked={members.includes(p.id)}
                      onChange={(e) =>
                        setMembers(e.target.checked ? [...members, p.id] : members.filter((id) => id !== p.id))
                      }
                    />
                    {[p.firstName, p.lastName].filter(Boolean).join(' ') || p.username}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {save.isError && (
            <p role="alert" className="text-fg-danger">
              {t.timuChannelFailed}
            </p>
          )}
        </div>
        <footer className="border-line flex justify-end gap-2 border-t px-6 py-3">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!valid || save.isPending || (!!channel && visibility === channel.visibility && !members.length)}
          >
            {channel ? t.saveChanges : t.create}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
