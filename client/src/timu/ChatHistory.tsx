import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Send, Smile } from 'lucide-react';
import { type ReactNode, useId, useLayoutEffect, useRef } from 'react';
import { Avatar } from '../components/Avatar';
import { useI18n } from '../i18n';
import type { Contact } from '../types';
import { nextPage, type TimuApi } from './api';

interface Props {
  api: TimuApi;
  id: string;
  title: string;
  placeholder: string;
  badge: ReactNode;
  body: string;
  setBody: (text: string) => void;
  person: (id: string) => Contact;
}

export function ChatHistory({ api, id, title, placeholder, badge, person, body, setBody }: Props) {
  const { t, lang } = useI18n();
  const client = useQueryClient();
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const emojiMenu = useRef<HTMLFieldSetElement>(null);
  const emojiId = useId();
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
        <div className="timu-stream">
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
          {history.isSuccess && !messages.length && (
            <div className="timu-first">
              {badge}
              <h3 className="mt-3 text-2xl font-bold tracking-tight wrap-anywhere">{title}</h3>
              <p className="text-fg-muted mt-1">{t.timuFirst}</p>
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
                    <div className="timu-day">
                      <span className="border-line flex-1 border-t" />
                      <time dateTime={time.toISOString()}>
                        {time.toDateString() === today ? t.today : time.toLocaleDateString(lang, { dateStyle: 'long' })}
                      </time>
                      <span className="border-line flex-1 border-t" />
                    </div>
                  )}
                  {grouped ? (
                    <p className="timu-continuation wrap-anywhere whitespace-pre-wrap">{m.body}</p>
                  ) : (
                    <div className="timu-post">
                      <Avatar contact={author} size={38} />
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
        className="timu-compose"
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
        <div className="timu-compose-box">
          <textarea
            ref={input}
            rows={1}
            aria-label={t.timuWrite}
            placeholder={placeholder}
            readOnly={send.isPending}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className="timu-input"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <div className="timu-compose-tools">
            <button
              type="button"
              className="timu-emoji-trigger"
              disabled={send.isPending}
              aria-label={t.timuEmoji}
              title={t.timuEmoji}
              popoverTarget={emojiId}
            >
              <Smile size={19} />
            </button>
            <fieldset ref={emojiMenu} id={emojiId} popover="auto" className="timu-emoji-menu" aria-label={t.timuEmoji}>
              {['🙂', '👍', '❤️', '🎉', '👋', '🙌', '💡', '✅'].map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => {
                    const field = input.current;
                    if (!field) return;
                    const start = field.selectionStart;
                    setBody(body.slice(0, start) + emoji + body.slice(field.selectionEnd));
                    emojiMenu.current?.hidePopover();
                    field.focus();
                    requestAnimationFrame(() => field.setSelectionRange(start + emoji.length, start + emoji.length));
                  }}
                >
                  {emoji}
                </button>
              ))}
            </fieldset>
            <button
              type="submit"
              className="timu-send"
              aria-label={t.send}
              disabled={!body.trim() || tooLong || send.isPending}
            >
              <Send size={15} />
              <span>{t.send}</span>
            </button>
          </div>
        </div>
        <p className="timu-shortcuts">{t.timuKeyboard}</p>
      </form>
    </>
  );
}
