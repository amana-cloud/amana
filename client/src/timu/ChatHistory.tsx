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
              className="btn btn-secondary btn-sm mx-auto mb-2 flex"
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
            <p role="status" className="timu-note">
              {t.loadingList}
            </p>
          )}
          {history.isSuccess && !messages.length && (
            <div className="timu-first">
              {badge}
              <h3>{title}</h3>
              <p>{t.timuFirst}</p>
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
              const clock = time.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
              return (
                <li key={m.id} className={grouped ? undefined : 'timu-first-of-group'}>
                  {newDay && (
                    <div className="timu-day">
                      <time dateTime={time.toISOString()}>
                        {time.toDateString() === today ? t.today : time.toLocaleDateString(lang, { dateStyle: 'long' })}
                      </time>
                    </div>
                  )}
                  <div className="timu-message">
                    <div className="timu-gutter">
                      {grouped ? (
                        <time dateTime={time.toISOString()} title={time.toLocaleString(lang)}>
                          {clock}
                        </time>
                      ) : (
                        <Avatar contact={author} size={36} />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      {!grouped && (
                        <div className="timu-meta">
                          <strong>{author.name}</strong>
                          <time dateTime={time.toISOString()} title={time.toLocaleString(lang)}>
                            {clock}
                          </time>
                        </div>
                      )}
                      <p className="timu-body wrap-anywhere whitespace-pre-wrap">{m.body}</p>
                    </div>
                  </div>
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
              <Smile size={18} aria-hidden="true" />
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
              <Send size={14} aria-hidden="true" />
              <span>{t.send}</span>
            </button>
          </div>
        </div>
        <p className="timu-shortcuts">{t.timuKeyboard}</p>
      </form>
    </>
  );
}
