import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, CornerDownLeft } from 'lucide-react';
import { type ReactNode, useLayoutEffect, useRef } from 'react';
import { Avatar } from '../components/Avatar';
import { useI18n } from '../i18n';
import type { Contact } from '../types';
import { nextPage, type TimuApi } from './api';

interface Props {
  api: TimuApi;
  id: string;
  title: string;
  badge: ReactNode;
  body: string;
  setBody: (text: string) => void;
  person: (id: string) => Contact;
}

export function ChatHistory({ api, id, title, badge, person, body, setBody }: Props) {
  const { t, lang } = useI18n();
  const client = useQueryClient();
  const scroll = useRef<HTMLDivElement>(null);
  const nearEnd = useRef(true);
  const history = useInfiniteQuery({
    queryKey: ['messages', id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.history(id, pageParam),
    getNextPageParam: nextPage,
    refetchInterval: 5000,
  });
  const messages = history.data?.pages.flat().reverse() ?? [];
  const latest = messages.at(-1)?.id;
  useLayoutEffect(() => {
    if (latest && nearEnd.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [latest]);
  const send = useMutation({
    mutationFn: (text: string) => api.send(id, text),
    onSuccess: () => {
      setBody('');
      nearEnd.current = true;
      void client.invalidateQueries({ queryKey: ['messages', id] });
    },
  });
  const tooLong = new TextEncoder().encode(body).length > 16 * 1024;
  const today = new Date().toDateString();
  return (
    <>
      <div
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget;
          nearEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        className="min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto flex min-h-full w-full max-w-[1080px] flex-col justify-end px-4 py-5 sm:px-8 lg:px-10">
          {history.hasNextPage && (
            <button
              type="button"
              className="btn btn-secondary mx-auto mb-4 flex"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              {t.timuOlder}
            </button>
          )}
          {history.isError && (
            <p role="alert">
              {t.timuUnavailable}{' '}
              <button type="button" className="underline" onClick={() => void history.refetch()}>
                {t.retry}
              </button>
            </p>
          )}
          {history.isPending && (
            <p role="status" className="text-fg-muted">
              {t.loadingList}
            </p>
          )}
          {history.isSuccess && !history.hasNextPage && (
            <div className="mb-5">
              {badge}
              <h3 className="mt-3 text-2xl font-bold tracking-tight wrap-anywhere">{title}</h3>
              {!messages.length && <p className="text-fg-muted mt-1">{t.timuFirst}</p>}
            </div>
          )}
          <ol aria-label={t.timuHistory}>
            {messages.map((m, index) => {
              const time = new Date(m.created_at_ms);
              const prev = messages[index - 1];
              const newDay = !prev || time.toDateString() !== new Date(prev.created_at_ms).toDateString();
              const grouped =
                !newDay &&
                prev.author_subject === m.author_subject &&
                m.created_at_ms - prev.created_at_ms < 5 * 60_000;
              const author = person(m.author_subject);
              return (
                <li key={m.id}>
                  {newDay && (
                    <div className="text-fg-muted my-4 flex items-center gap-3 text-xs font-semibold">
                      <span className="border-line flex-1 border-t" />
                      <time dateTime={time.toISOString()}>
                        {time.toDateString() === today ? t.today : time.toLocaleDateString(lang, { dateStyle: 'long' })}
                      </time>
                      <span className="border-line flex-1 border-t" />
                    </div>
                  )}
                  {grouped ? (
                    <p className="mt-0.5 pl-12 wrap-anywhere whitespace-pre-wrap">{m.body}</p>
                  ) : (
                    <div className="mt-4 flex items-start gap-3">
                      <Avatar contact={author} size={36} />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-baseline gap-2">
                          <strong className="font-semibold">{author.name}</strong>
                          <time
                            className="text-fg-muted text-xs"
                            dateTime={time.toISOString()}
                            title={time.toLocaleString(lang)}
                          >
                            {time.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })}
                          </time>
                        </div>
                        <p className="wrap-anywhere whitespace-pre-wrap">{m.body}</p>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      </div>
      <form
        className="mx-auto w-full max-w-[1080px] px-3 pb-3 sm:px-8 sm:pb-5 lg:px-10"
        onSubmit={(e) => {
          e.preventDefault();
          if (body.trim() && !tooLong && !send.isPending) send.mutate(body);
        }}
      >
        {send.isError && (
          <p role="alert" className="text-fg-danger mb-2 text-sm">
            {t.sendFailed}
          </p>
        )}
        {tooLong && (
          <p role="alert" className="text-fg-danger mb-2 text-sm">
            {t.timuTooLong}
          </p>
        )}
        <div className="border-line-emphasis bg-canvas-muted focus-within:border-focus focus-within:ring-focus flex items-end gap-2 rounded-xl border p-2.5 shadow-sm focus-within:ring-1">
          <textarea
            rows={1}
            aria-label={t.timuWrite}
            placeholder={t.timuWrite}
            readOnly={send.isPending}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className="[field-sizing:content] max-h-40 min-h-9 min-w-0 flex-1 resize-none bg-transparent px-2 py-2 outline-none"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <button
            type="submit"
            className="bg-primary text-on-primary enabled:hover:bg-primary-hover grid size-9 shrink-0 place-items-center rounded-lg disabled:opacity-45"
            aria-label={t.send}
            title={t.send}
            disabled={!body.trim() || tooLong || send.isPending}
          >
            <ArrowUp size={19} />
          </button>
        </div>
        <p className="text-fg-muted mt-2 hidden items-center justify-end gap-1.5 text-xs sm:flex">
          <CornerDownLeft size={12} />
          {t.timuKeyboard}
        </p>
      </form>
    </>
  );
}
