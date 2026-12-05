import { useInfiniteQuery } from '@tanstack/react-query';
import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { useI18n } from '../i18n';
import type { Conversation, SearchHit, TimuApi } from './api';
import { fold, type Mentionable } from './mentions';

interface Props {
  api: TimuApi;
  people: Mentionable[];
  peopleState: 'pending' | 'error' | 'success';
  reloadPeople: () => void;
  name: (subject: string) => string;
  title: (room: Conversation) => string;
  onPerson: (id: string) => Promise<void>;
  onMessage: (hit: SearchHit) => void;
  onClose: () => void;
}

export function SearchDialog({
  api,
  people,
  peopleState,
  reloadPeople,
  name,
  title,
  onPerson,
  onMessage,
  onClose,
}: Props) {
  const { t, lang } = useI18n();
  const [text, setText] = useState('');
  const term = text.trim();
  const [peopleLimit, setPeopleLimit] = useState(6);
  const [query, setQuery] = useState('');
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(term), 220);
    return () => clearTimeout(timer);
  }, [term]);
  const hits = useInfiniteQuery({
    queryKey: ['message-search', query],
    enabled: !!query && query === term,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => api.search(query, pageParam, signal),
    getNextPageParam: (page) => (page.length === 25 ? page.at(-1)?.id : undefined),
  });
  const matching = people.filter((p) => fold(`${p.name} ${p.username}`).includes(fold(term.replace(/^@/, ''))));
  const found = hits.data?.pages.flat() ?? [];
  const rowClass = 'hover:bg-hover focus-visible:bg-hover block w-full rounded-md px-3 py-2 text-left';
  return (
    <Modal label={t.timuGlobalSearch} onClose={onClose} placement="top">
      <ModalHeader title={t.timuGlobalSearch} onClose={onClose} />
      <div className="border-line mx-4 my-3 flex items-center gap-2 rounded-md border px-3">
        <Search size={16} aria-hidden="true" />
        <input
          type="search"
          data-autofocus
          aria-label={t.timuSearchHint}
          placeholder={t.timuSearchHint}
          maxLength={200}
          value={text}
          onKeyDown={(e) => {
            if (e.key !== 'ArrowDown' && (e.key !== 'Enter' || e.nativeEvent.isComposing || !term)) {
              return;
            }
            const first = e.currentTarget
              .closest('dialog')
              ?.querySelector<HTMLButtonElement>('[data-result]:not(:disabled)');
            if (first) {
              e.preventDefault();
              if (e.key === 'Enter') {
                first.click();
              } else {
                first.focus();
              }
            }
          }}
          onChange={(e) => {
            setText(e.target.value);
            setPeopleLimit(6);
          }}
          className="min-w-0 flex-1 py-2"
        />
      </div>
      <div className="min-h-0 overflow-y-auto px-4 pb-4">
        {(term || matching.length > 0 || peopleState !== 'success') && (
          <section aria-label={t.colleagues}>
            <h3 className="text-fg-muted px-3 py-1 text-xs font-semibold">{t.colleagues}</h3>
            {matching.slice(0, peopleLimit).map((p) => (
              <button
                type="button"
                className={rowClass}
                data-result
                key={p.id}
                disabled={opening}
                onClick={async () => {
                  setOpening(true);
                  setFailed(false);
                  try {
                    await onPerson(p.id);
                    onClose();
                  } catch {
                    setFailed(true);
                  } finally {
                    setOpening(false);
                  }
                }}
              >
                <strong>{p.name}</strong> <small className="text-fg-muted">@{p.username}</small>
              </button>
            ))}
            {matching.length > peopleLimit && (
              <button className="btn btn-secondary btn-sm" type="button" onClick={() => setPeopleLimit((n) => n + 10)}>
                {t.timuMorePeople}
              </button>
            )}
            {peopleState === 'pending' && <p role="status">{t.timuSearching}</p>}
            {peopleState === 'error' && (
              <button type="button" onClick={reloadPeople}>
                {t.directoryUnavailable} {t.retry}
              </button>
            )}
            {peopleState === 'success' && term && !matching.length && (
              <p className="text-fg-muted px-3 text-sm">{t.noResults(term)}</p>
            )}
            {failed && <p role="alert">{t.timuOpenFailed}</p>}
          </section>
        )}
        {term && (
          <section aria-label={t.timuSearchMessages} className="mt-3">
            <h3 className="text-fg-muted px-3 py-1 text-xs font-semibold">{t.timuSearchMessages}</h3>
            {query !== term || hits.isPending ? (
              <p role="status" className="px-3 text-sm">
                {t.timuSearching}
              </p>
            ) : (
              <>
                {found.map((hit) => {
                  const i = hit.snippet.toLowerCase().indexOf(term.toLowerCase());
                  return (
                    <button type="button" data-result className={rowClass} key={hit.id} onClick={() => onMessage(hit)}>
                      <strong className="block truncate">{title(hit.conversation)}</strong>
                      <small className="text-fg-muted">
                        {name(hit.author_subject)} · {new Date(hit.created_at_ms).toLocaleDateString(lang)}
                      </small>
                      <span className="block text-sm wrap-anywhere">
                        {i < 0 ? (
                          hit.snippet
                        ) : (
                          <>
                            {hit.snippet.slice(0, i)}
                            <mark>{hit.snippet.slice(i, i + term.length)}</mark>
                            {hit.snippet.slice(i + term.length)}
                          </>
                        )}
                      </span>
                    </button>
                  );
                })}
                {hits.isError ? (
                  <button
                    className="btn btn-secondary"
                    type="button"
                    onClick={() => void (hits.isFetchNextPageError ? hits.fetchNextPage() : hits.refetch())}
                  >
                    {t.timuUnavailable} {t.retry}
                  </button>
                ) : (
                  !found.length && <p className="text-fg-muted px-3 text-sm">{t.noResults(term)}</p>
                )}
                {hits.hasNextPage && !hits.isFetchNextPageError && (
                  <button
                    className="btn btn-secondary"
                    type="button"
                    disabled={hits.isFetchingNextPage}
                    onClick={() => void hits.fetchNextPage()}
                  >
                    {t.timuMoreMessages}
                  </button>
                )}
              </>
            )}
          </section>
        )}
      </div>
    </Modal>
  );
}
