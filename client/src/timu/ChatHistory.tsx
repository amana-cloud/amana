import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  Archive,
  Bold,
  Code,
  Italic,
  List,
  ListOrdered,
  Lock,
  MessageSquareText,
  Paperclip,
  Pencil,
  Plus,
  Reply,
  Send,
  ShieldAlert,
  Smile,
  SmilePlus,
  SquareCode,
  Strikethrough,
  TextQuote,
  Trash2,
  X,
} from 'lucide-react';
import { Fragment, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { Contact } from '../types';
import { MessageFiles, type Pending, PendingFiles } from './Attachments';
import {
  type ChatMessage,
  MAX_ATTACHMENTS,
  nextPage,
  type QuotedMessage,
  type Reaction,
  type TimuApi,
  UploadError,
} from './api';
import { EmojiText } from './customEmoji';
import { EmojiPicker } from './EmojiPicker';
import { type Edit, fence, prefix, wrap } from './format';
import { Markup } from './Markup';
import { plain } from './markup';
import {
  fold,
  type Mentionable,
  mentionAt,
  mentionsIn,
  namedBeyondPeople,
  peopleOnly,
  splitMentions,
} from './mentions';
import { PersonAvatar as Avatar } from './PersonAvatar';
import { IdentityChanged } from './sealed';
import { useTyping } from './useTyping';
import { VoiceRecorder } from './VoiceRecorder';

/** The reactions offered on a message. */
const REACTIONS = ['👍', '❤️', '😂', '🎉', '👀', '🙏', '✅', '🔥'];

/** Tells the rest of Amana (the notification center) that Timu messages were read. */
export const TIMU_READ = 'amana:timu-read';

interface Props {
  api: TimuApi;
  id: string;
  title: string;
  placeholder: string;
  badge: ReactNode;
  body: string;
  quote?: QuotedMessage;
  setQuote: (quote?: QuotedMessage) => void;
  setBody: (text: string) => void;
  person: (id: string) => Contact;
  /** The other members, who can be named with @. */
  members: Mentionable[];
  /** The person, whose mentions stand out. */
  me?: Mentionable;
  /** Shows a thread instead of the conversation: the message it answers, then the replies. */
  thread?: string;
  target?: { id: string } | null;
  /** Opens a message's thread (the conversation only). */
  onOpenThread?: (message: ChatMessage) => void;
  /**
   * Why the person does not write here, in place of the composer: an archived channel (restored from
   * here by those who manage it), an announcement channel where they answer in threads, or an
   * encrypted conversation this browser cannot encrypt for yet.
   */
  closed?: { text: string; action?: { label: string; run: () => void }; encrypted?: boolean };
  /** The person administers the organization and this is a channel: they delete anyone's message. */
  moderate?: boolean;
  /** Encrypted end to end: by whom, and from when, said where it happened. */
  encryption?: { by: string; at: number };
}

export function ChatHistory({
  api,
  id,
  title,
  placeholder,
  badge,
  person,
  body,
  quote,
  setQuote,
  setBody,
  members,
  me,
  thread,
  target,
  onOpenThread,
  closed,
  moderate = false,
  encryption,
}: Props) {
  const { t, lang } = useI18n();
  const client = useQueryClient();
  const typing = useTyping(api, id, thread, me?.id);
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const emojiMenu = useRef<HTMLFieldSetElement>(null);
  const emojiId = useId();
  const nearEnd = useRef(true);
  const suggestId = useId();
  /** The @ being typed, and the suggestion picked with the arrows. */
  const [suggest, setSuggest] = useState<{ start: number; query: string } | null>(null);
  const [picked, setPicked] = useState(0);
  const history = useInfiniteQuery({
    queryKey: ['messages', id],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.history(id, pageParam),
    getNextPageParam: nextPage,
    enabled: !thread,
  });
  const from = target?.id !== thread ? target?.id : undefined;
  const repliesKey = ['replies', id, thread, from];
  const replies = useQuery({
    queryKey: repliesKey,
    queryFn: async () => {
      const rows = await api.replies(id, thread ?? '');
      if (from && rows.length === 500 && !rows.some((row) => row.id === from)) {
        return api.replies(id, thread ?? '', from);
      }
      return rows;
    },
    enabled: !!thread,
  });
  const loaded = thread ? replies : history;
  const messages = thread ? (replies.data ?? []) : (history.data?.pages.flat().reverse() ?? []);
  const latest = messages.at(-1)?.id;
  useLayoutEffect(() => {
    if (latest && nearEnd.current && scroll.current) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
  }, [latest]);
  const visibleTarget = messages.some((m) => m.id === target?.id);
  useLayoutEffect(() => {
    if (visibleTarget && target) {
      scroll.current?.querySelector('[data-search-match]')?.scrollIntoView({ block: 'center' });
    }
  }, [target, visibleTarget]);
  // What is on screen is read: up to the latest message, once the page is in sight.
  useEffect(() => {
    if (!latest) {
      return;
    }
    const read = () => {
      if (document.visibilityState !== 'visible') {
        return;
      }
      (thread ? api.readThread(id, thread) : api.markRead(id, latest))
        .then(() => {
          void client.invalidateQueries({ queryKey: ['unread'] });
          window.dispatchEvent(new Event(TIMU_READ));
        })
        .catch((error) => console.warn('Timu read marker not saved', error));
    };
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [api, id, thread, latest, client]);
  const candidates = suggest
    ? members.filter((p) => fold(`${p.name} ${p.username}`).includes(fold(suggest.query))).slice(0, 6)
    : [];
  const choose = (person: Mentionable) => {
    const field = input.current;
    if (!field || !suggest) {
      return;
    }
    const caret = field.selectionStart;
    const inserted = `@${person.username} `;
    setBody(body.slice(0, suggest.start) + inserted + body.slice(caret));
    setSuggest(null);
    const at = suggest.start + inserted.length;
    requestAnimationFrame(() => {
      field.focus();
      field.setSelectionRange(at, at);
    });
  };
  const follow = (field: HTMLTextAreaElement) => {
    const next = mentionAt(field.value, field.selectionStart);
    setSuggest(next);
    if (next?.query !== suggest?.query) {
      setPicked(0);
    }
  };
  const people = me ? [...members, me] : members;
  /** The message whose reactions are offered, from its actions. */
  const [picking, setPicking] = useState<string | null>(null);
  const react = useMutation({
    mutationFn: ({ message, emoji, active }: { message: string; emoji: string; active: boolean }) =>
      api.react(id, message, emoji, active),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ['messages', id] });
      void client.invalidateQueries({ queryKey: ['replies', id] });
    },
  });
  /** The message being changed in place, and its text as it is being written. */
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  /** The message whose deletion is being asked. */
  const [confirming, setConfirming] = useState<string | null>(null);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['messages', id] });
    void client.invalidateQueries({ queryKey: ['replies', id] });
  };
  const change = useMutation({
    mutationFn: ({ message, body }: { message: string; body: string }) => api.editMessage(id, message, body),
    onSuccess: () => setEditing(null),
    onSettled: refresh,
  });
  const remove = useMutation({
    mutationFn: (message: string) => api.deleteMessage(id, message),
    onSuccess: () => setConfirming(null),
    onSettled: refresh,
  });
  /** The message every emoji is offered for, as a reaction. */
  const [reactingTo, setReactingTo] = useState<string | null>(null);
  const toggle = (message: string, emoji: string, mine: boolean) => {
    setPicking(null);
    react.mutate({ message, emoji, active: !mine });
  };
  const reactedBy = (reaction: Reaction) =>
    t.timuReactedBy(
      reaction.subjects.map((subject) => (subject === me?.id ? t.timuYou : person(subject).name)),
      reaction.emoji,
    );
  /** The files attached to the message being written, and whether some are being dragged over it. */
  const sendRecording = useRef<() => void>(null);
  const [recording, setRecording] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const [files, setFiles] = useState<Pending[]>([]);
  const [dropping, setDropping] = useState(false);
  const [tooMany, setTooMany] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const attach = (list: Iterable<File>) => {
    const added = [...list];
    if (!added.length) {
      return;
    }
    const room = MAX_ATTACHMENTS - files.length;
    setTooMany(added.length > room);
    for (const file of added.slice(0, Math.max(room, 0))) {
      const key = crypto.randomUUID();
      setFiles((current) => [...current, { key, name: file.name, size: file.size }]);
      const settle = (change: Partial<Pending>) =>
        setFiles((current) => current.map((f) => (f.key === key ? { ...f, ...change } : f)));
      api
        .upload(id, file)
        .then((attachment) => settle({ attachment }))
        .catch((error) => {
          const reason = error instanceof UploadError ? error.reason : 'failed';
          const say = { tooBig: t.timuFileTooBig, infected: t.timuFileInfected, failed: t.timuFileFailed }[reason];
          settle({ error: say(file.name) });
        });
    }
  };
  const ready = files.flatMap((f) => (f.attachment ? [f.attachment.id] : []));
  const uploading = files.some((f) => !f.attachment && !f.error);
  type Outgoing = { text: string; files: Pending[]; voice?: File; quote?: QuotedMessage; key: string };
  const mutationKey = ['send-message', id, thread ?? null];
  const send = useMutation({
    mutationKey,
    scope: { id: JSON.stringify(mutationKey) },
    mutationFn: async ({ text, files, voice, quote }: Outgoing) => {
      const ids = files.flatMap((f) => (f.attachment ? [f.attachment.id] : []));
      if (voice) {
        ids.push((await api.upload(id, voice)).id);
      }
      const named = mentionsIn(text, members);
      return api.send(id, text, peopleOnly(named), thread, ids, quote?.id, namedBeyondPeople(named));
    },
    onSuccess: async (message) => {
      const key = thread ? repliesKey : ['messages', id];
      const fetching = client.isFetching({ queryKey: key, exact: true });
      if (fetching) {
        await client.cancelQueries({ queryKey: key, exact: true });
      }
      if (thread) {
        client.setQueryData<ChatMessage[]>(key, (rows) =>
          rows && !rows.some((row) => row.id === message.id) ? [...rows, message] : rows,
        );
        void client.invalidateQueries({ queryKey: ['messages', id] });
      } else {
        client.setQueryData<InfiniteData<ChatMessage[]>>(key, (data) => {
          if (!data || data.pages.some((page) => page.some((row) => row.id === message.id))) {
            return data;
          }
          return { ...data, pages: [[message, ...data.pages[0]], ...data.pages.slice(1)] };
        });
      }
      if (fetching || !client.getQueryData(key)) {
        void client.invalidateQueries({ queryKey: key });
      }
    },
  });
  const outgoing = useMutationState({
    filters: { mutationKey, exact: true },
    select: (mutation) => ({
      draft: mutation.state.variables as Outgoing,
      status: mutation.state.status,
      error: mutation.state.error,
      mutationId: mutation.mutationId,
    }),
  }).filter((entry) => entry.status === 'pending' || entry.status === 'error');
  const pending = outgoing;
  // Someone's identity changed: once the person accepts it, the message goes as it was written.
  const accept = useMutation({
    mutationFn: async ({ subjects }: { subjects: string[]; draft: Outgoing; mutationId: number }) => {
      for (const subject of subjects) {
        await api.acceptIdentity(subject);
      }
    },
    onSuccess: (_, { draft, mutationId }) => {
      const cache = client.getMutationCache();
      const failed = cache.getAll().find((item) => item.mutationId === mutationId);
      if (failed) {
        cache.remove(failed);
      }
      send.mutate(draft);
    },
  });
  const tail = pending.at(-1)?.draft.key;
  useLayoutEffect(() => {
    if (tail && nearEnd.current && scroll.current) {
      scroll.current.scrollTop = scroll.current.scrollHeight;
    }
  }, [tail]);
  const tooLong = new TextEncoder().encode(body).length > 16 * 1024;
  const sendable =
    (voiceActive ? recording && files.length < MAX_ATTACHMENTS : !!body.trim() || ready.length > 0) &&
    !uploading &&
    !tooLong;
  const submitDraft = (voice?: File) => {
    nearEnd.current = true;
    typing.stop();
    send.mutate({ text: body, files, voice, quote, key: crypto.randomUUID() });
    setBody('');
    setQuote(undefined);
    setFiles([]);
    setTooMany(false);
    setSuggest(null);
  };
  const citation = (source: QuotedMessage) => (
    <blockquote className="timu-quote">
      <strong>{t.timuInReplyTo(person(source.author_subject).name)}</strong>
      <span className="timu-quote-excerpt">
        {source.deleted ? <em>{t.timuDeletedQuote}</em> : plain(source.excerpt) || t.timuAttachments}
      </span>
    </blockquote>
  );
  /** A plain piece of a message, its mentions standing out. */
  // Where encryption was turned on: before the first message sent since, or after the last one, in
  // the conversation only. Not above a page while older messages, maybe after it too, are not read.
  const firstSince = encryption && !thread ? messages.findIndex((m) => m.created_at_ms >= encryption.at) : -1;
  const encryptedBefore = firstSince === -1 ? messages.length : firstSince;
  const encryptionNote = encryption && !thread && !(encryptedBefore === 0 && history.hasNextPage) && (
    <li key="encrypted" className="timu-encrypted">
      <Lock size={14} aria-hidden="true" />
      <span>{encryption.by === me?.id ? t.timuEncryptedByYou : t.timuEncryptedBy(person(encryption.by).name)}</span>
    </li>
  );
  const withMentions = (piece: string) =>
    splitMentions(piece, people).map((part, i) =>
      typeof part === 'string' ? (
        part
      ) : (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one fixed text.
          key={i}
          className={cx('timu-mention', part.person.id === me?.id && 'timu-mention-me')}
          title={part.person.name}
        >
          {part.text}
        </span>
      ),
    );
  /** Applies a formatting button or shortcut to the composer's selection, and keeps it selected. */
  const format = (apply: (text: string, start: number, end: number) => Edit) => {
    const field = input.current;
    if (!field) {
      return;
    }
    const next = apply(field.value, field.selectionStart, field.selectionEnd);
    setBody(next.text);
    typing.change(next.text);
    requestAnimationFrame(() => {
      field.focus();
      field.setSelectionRange(next.start, next.end);
    });
  };
  const formats = [
    { label: t.timuBold, icon: Bold, shortcut: 'B', apply: (x: string, a: number, b: number) => wrap(x, a, b, '**') },
    {
      label: t.timuItalic,
      icon: Italic,
      shortcut: 'I',
      apply: (x: string, a: number, b: number) => wrap(x, a, b, '_'),
    },
    {
      label: t.timuStrike,
      icon: Strikethrough,
      shortcut: '⇧X',
      apply: (x: string, a: number, b: number) => wrap(x, a, b, '~~'),
    },
    { label: t.timuInlineCode, icon: Code, apply: (x: string, a: number, b: number) => wrap(x, a, b, '`') },
    { label: t.timuBullets, icon: List, apply: (x: string, a: number, b: number) => prefix(x, a, b, 'bullet') },
    {
      label: t.timuNumbers,
      icon: ListOrdered,
      apply: (x: string, a: number, b: number) => prefix(x, a, b, 'numbered'),
    },
    { label: t.timuQuote, icon: TextQuote, apply: (x: string, a: number, b: number) => prefix(x, a, b, 'quote') },
    { label: t.timuCodeBlock, icon: SquareCode, apply: fence },
  ];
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
          {!thread && history.hasNextPage && (
            <button
              type="button"
              className="btn btn-secondary btn-sm mx-auto mb-2 flex"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              {t.timuOlder}
            </button>
          )}
          {loaded.isError && (
            <p role="alert">
              {t.timuUnavailable}{' '}
              <button type="button" className="underline" onClick={() => void loaded.refetch()}>
                {t.retry}
              </button>
            </p>
          )}
          {loaded.isPending && (
            <p role="status" className="timu-note">
              {t.loadingList}
            </p>
          )}
          {!thread && history.isSuccess && !messages.length && !pending.length && (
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
                // A thread's first reply starts under the message it answers.
                !(thread && index === 1) &&
                // So does the first one sent encrypted, under where encryption was turned on.
                index !== encryptedBefore &&
                prev.author_subject === m.author_subject &&
                m.created_at_ms - prev.created_at_ms < 5 * 60_000;
              const author = person(m.author_subject);
              const forMe =
                !!me &&
                m.author_subject !== me.id &&
                mentionsIn(m.body, people).some((named) => named === me.id || named.startsWith('broadcast:'));
              const clock = time.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' });
              const encryptedHere = index === encryptedBefore;
              return (
                <Fragment key={m.id}>
                  {encryptedHere && encryptionNote}
                  <li
                    data-search-match={target?.id === m.id ? true : undefined}
                    className={grouped ? undefined : 'timu-first-of-group'}
                  >
                    {newDay && (
                      <div className="timu-day">
                        <time dateTime={time.toISOString()}>
                          {time.toDateString() === today
                            ? t.today
                            : time.toLocaleDateString(lang, { dateStyle: 'long' })}
                        </time>
                      </div>
                    )}
                    {thread && index === 1 && (
                      <div className="timu-thread-divider">{t.timuReplyCount(messages.length - 1)}</div>
                    )}
                    <div className={cx('timu-message', forMe && 'timu-for-me')}>
                      <div
                        role="toolbar"
                        hidden={m.deleted && !onOpenThread}
                        aria-label={t.timuMessageActions}
                        className={cx('timu-message-actions', picking === m.id && 'timu-picking')}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape' && picking === m.id) {
                            e.stopPropagation();
                            setPicking(null);
                          }
                        }}
                      >
                        {!m.deleted &&
                          picking === m.id &&
                          REACTIONS.map((emoji) => {
                            const mine = !!m.reactions?.some(
                              (r) => r.emoji === emoji && r.subjects.includes(me?.id ?? ''),
                            );
                            return (
                              <button
                                key={emoji}
                                type="button"
                                className="timu-quick-reaction"
                                aria-label={t.timuReactWith(emoji)}
                                aria-pressed={mine}
                                onClick={() => toggle(m.id, emoji, mine)}
                              >
                                {emoji}
                              </button>
                            );
                          })}
                        {!m.deleted && picking === m.id && (
                          <button
                            type="button"
                            className="timu-quick-reaction"
                            aria-label={t.timuMoreEmoji}
                            title={t.timuMoreEmoji}
                            onClick={() => {
                              setPicking(null);
                              setReactingTo(m.id);
                            }}
                          >
                            <Plus size={15} aria-hidden="true" />
                          </button>
                        )}
                        {!m.deleted && (
                          <button
                            type="button"
                            aria-label={t.timuReact}
                            title={t.timuReact}
                            aria-expanded={picking === m.id}
                            onClick={() => setPicking(picking === m.id ? null : m.id)}
                          >
                            <SmilePlus size={15} aria-hidden="true" />
                          </button>
                        )}
                        {!m.deleted && m.author_subject === me?.id && (
                          <button
                            type="button"
                            aria-label={t.timuEdit}
                            title={t.timuEdit}
                            onClick={() => setEditing({ id: m.id, text: m.body })}
                          >
                            <Pencil size={15} aria-hidden="true" />
                          </button>
                        )}
                        {!m.deleted && (m.author_subject === me?.id || moderate) && (
                          <button
                            type="button"
                            aria-label={t.timuDelete}
                            title={t.timuDelete}
                            onClick={() => setConfirming(m.id)}
                          >
                            <Trash2 size={15} aria-hidden="true" />
                          </button>
                        )}
                        {!m.deleted && (
                          <button
                            type="button"
                            className="timu-labelled-action"
                            aria-label={t.timuReplyTo(author.name)}
                            title={t.timuReply}
                            onClick={() => {
                              setQuote({
                                id: m.id,
                                author_subject: m.author_subject,
                                excerpt: plain(m.body).slice(0, 160) || m.attachments?.[0]?.name || '',
                              });
                              input.current?.focus();
                            }}
                          >
                            <Reply size={15} aria-hidden="true" />
                            <span>{t.timuReply}</span>
                          </button>
                        )}
                        {onOpenThread && (
                          <button
                            type="button"
                            className="timu-labelled-action"
                            aria-label={m.reply_count ? t.timuOpenThread : t.timuStartThread}
                            title={m.reply_count ? t.timuOpenThread : t.timuStartThread}
                            onClick={() => onOpenThread(m)}
                          >
                            <MessageSquareText size={15} aria-hidden="true" />
                            <span>{m.reply_count ? t.timuOpenThread : t.timuStartThread}</span>
                          </button>
                        )}
                      </div>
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
                            {m.edited_at_ms && !m.deleted && (
                              <span
                                className="timu-edited"
                                title={t.timuEditedAt(new Date(m.edited_at_ms).toLocaleString(lang))}
                              >
                                {t.timuEdited}
                              </span>
                            )}
                          </div>
                        )}
                        {m.quote && !m.deleted && citation(m.quote)}
                        {m.deleted && <p className="timu-body timu-deleted">{t.timuDeleted}</p>}
                        {!m.deleted && m.sealing && 'unreadable' in m.sealing && (
                          <p className="timu-body timu-deleted">
                            <Lock size={14} aria-hidden="true" /> {t.timuUnreadable}
                          </p>
                        )}
                        {!m.deleted && m.sealing && 'trusted' in m.sealing && !m.sealing.trusted && (
                          <p className="timu-untrusted">
                            <ShieldAlert size={14} aria-hidden="true" /> {t.timuUntrustedDevice}
                          </p>
                        )}
                        {editing?.id === m.id ? (
                          <form
                            className="timu-editing"
                            onSubmit={(e) => {
                              e.preventDefault();
                              change.mutate({ message: m.id, body: editing.text });
                            }}
                          >
                            <textarea
                              aria-label={t.timuEdit}
                              aria-describedby={`timu-edit-hint-${m.id}`}
                              // biome-ignore lint/a11y/noAutofocus: editing starts where the person asked.
                              autoFocus
                              value={editing.text}
                              onChange={(e) => setEditing({ id: m.id, text: e.target.value })}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') {
                                  e.stopPropagation();
                                  setEditing(null);
                                } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                                  e.preventDefault();
                                  change.mutate({ message: m.id, body: editing.text });
                                }
                              }}
                            />
                            <div className="timu-editing-actions">
                              <span id={`timu-edit-hint-${m.id}`} className="timu-grow">
                                {t.timuEditHint}
                              </span>
                              <button
                                type="button"
                                className="btn btn-secondary btn-sm"
                                onClick={() => setEditing(null)}
                              >
                                {t.cancel}
                              </button>
                              <button type="submit" className="btn btn-primary btn-sm" disabled={change.isPending}>
                                {t.saveChanges}
                              </button>
                            </div>
                            {change.isError && <p role="alert">{t.timuEditFailed}</p>}
                          </form>
                        ) : (
                          !!m.body && (
                            <div className="timu-body timu-rich wrap-anywhere">
                              <Markup body={m.body} text={withMentions} />
                              {grouped && m.edited_at_ms && (
                                <span
                                  className="timu-edited"
                                  title={t.timuEditedAt(new Date(m.edited_at_ms).toLocaleString(lang))}
                                >
                                  {t.timuEdited}
                                </span>
                              )}
                            </div>
                          )
                        )}
                        {confirming === m.id && (
                          <div className="timu-confirm" role="alert">
                            <span className="timu-grow">{t.timuDeleteMessage}</span>
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => setConfirming(null)}
                            >
                              {t.cancel}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm bg-danger-emphasis text-canvas hover:opacity-90"
                              disabled={remove.isPending}
                              onClick={() => remove.mutate(m.id)}
                            >
                              {t.timuDelete}
                            </button>
                          </div>
                        )}
                        {!!m.attachments?.length && <MessageFiles api={api} id={id} files={m.attachments} />}
                        {!!m.reactions?.length && (
                          <div className="timu-reactions">
                            {m.reactions.map((reaction) => {
                              const mine = reaction.subjects.includes(me?.id ?? '');
                              return (
                                <button
                                  key={reaction.emoji}
                                  type="button"
                                  className="timu-reaction"
                                  aria-pressed={mine}
                                  aria-label={reactedBy(reaction)}
                                  title={reactedBy(reaction)}
                                  onClick={() => toggle(m.id, reaction.emoji, mine)}
                                >
                                  <span aria-hidden="true">
                                    <EmojiText emoji={reaction.emoji} size={16} />
                                  </span>
                                  <span aria-hidden="true">{reaction.subjects.length}</span>
                                </button>
                              );
                            })}
                            <button
                              type="button"
                              className="timu-reaction timu-reaction-add"
                              aria-label={t.timuReact}
                              title={t.timuReact}
                              onClick={() => setPicking(picking === m.id ? null : m.id)}
                            >
                              <SmilePlus size={14} aria-hidden="true" />
                            </button>
                          </div>
                        )}
                        {!thread && !!m.reply_count && onOpenThread && (
                          <button type="button" className="timu-thread-link" onClick={() => onOpenThread(m)}>
                            <MessageSquareText size={14} aria-hidden="true" />
                            <strong>{t.timuReplyCount(m.reply_count)}</strong>
                            {m.last_reply_at_ms && (
                              <span>
                                {t.timuLastReply(
                                  new Date(m.last_reply_at_ms).toDateString() === today
                                    ? new Date(m.last_reply_at_ms).toLocaleTimeString(lang, {
                                        hour: '2-digit',
                                        minute: '2-digit',
                                      })
                                    : new Date(m.last_reply_at_ms).toLocaleDateString(lang, {
                                        day: 'numeric',
                                        month: 'short',
                                      }),
                                  new Date(m.last_reply_at_ms).toDateString() === today,
                                )}
                              </span>
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  </li>
                </Fragment>
              );
            })}
            {encryptedBefore === messages.length && encryptionNote}
            {pending.map(({ draft, status, error, mutationId }) => (
              <li key={draft.key} className="timu-outgoing">
                <strong>{me?.name ?? t.timuYou}</strong>
                {draft.quote && citation(draft.quote)}
                <p className="timu-body wrap-anywhere whitespace-pre-wrap">{draft.text}</p>
                {draft.voice && <span>{draft.voice.name} </span>}
                {draft.files.map((file) => (
                  <span key={file.key}>{file.name} </span>
                ))}
                <small className="timu-send-status" role="status">
                  {status === 'error' ? t.sendFailed : t.timuSending}
                </small>
                {status === 'error' && error instanceof IdentityChanged && (
                  <div className="timu-confirm" role="alert">
                    <span className="timu-grow">
                      {t.timuIdentityChanged(error.subjects.map((subject) => person(subject).name).join(', '))}
                    </span>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={accept.isPending}
                      onClick={() => accept.mutate({ subjects: error.subjects, draft, mutationId })}
                    >
                      {t.timuAcceptIdentity}
                    </button>
                  </div>
                )}
                {status === 'error' && !(error instanceof IdentityChanged) && (
                  <button
                    type="button"
                    className="underline"
                    disabled={voiceActive || !!body || !!quote || !!files.length}
                    onClick={() => {
                      setBody(draft.text);
                      setQuote(draft.quote);
                      setFiles(draft.files);
                      if (draft.voice) {
                        attach([draft.voice]);
                      }
                      const cache = client.getMutationCache();
                      const failed = cache.getAll().find((item) => item.mutationId === mutationId);
                      if (failed) {
                        cache.remove(failed);
                      }
                      input.current?.focus();
                    }}
                  >
                    {t.timuRestoreDraft}
                  </button>
                )}
              </li>
            ))}
          </ol>
        </div>
      </div>
      {reactingTo && (
        <Modal label={t.timuReact} onClose={() => setReactingTo(null)}>
          <ModalHeader title={t.timuReact} onClose={() => setReactingTo(null)} />
          <div className="px-4 pb-4">
            <EmojiPicker
              onPick={(emoji) => {
                const message = messages.find((x) => x.id === reactingTo);
                const mine = !!message?.reactions?.some((r) => r.emoji === emoji && r.subjects.includes(me?.id ?? ''));
                toggle(reactingTo, emoji, mine);
                setReactingTo(null);
              }}
            />
          </div>
        </Modal>
      )}
      <p className="text-fg-muted min-h-5 px-4 text-xs" role="status">
        {typing.typing.length > 0 &&
          `${typing.typing.map((subject) => person(subject).name).join(', ')} ${typing.typing.length === 1 ? t.typingOne : t.typingMany}`}
      </p>
      {closed ? (
        <div className="timu-archived" role="status">
          {closed.encrypted ? <Lock size={16} aria-hidden="true" /> : <Archive size={16} aria-hidden="true" />}
          <span>{closed.text}</span>
          {closed.action && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={closed.action.run}>
              {closed.action.label}
            </button>
          )}
        </div>
      ) : (
        <form
          className={cx('timu-compose', dropping && 'timu-dropping')}
          onSubmit={(e) => {
            e.preventDefault();
            if (!sendable) {
              return;
            }
            if (voiceActive) {
              sendRecording.current?.();
            } else {
              submitDraft();
            }
          }}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes('Files')) {
              return;
            }
            e.preventDefault();
            setDropping(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDropping(false);
            }
          }}
          onDrop={(e) => {
            if (!e.dataTransfer.files.length) {
              return;
            }
            e.preventDefault();
            setDropping(false);
            attach(e.dataTransfer.files);
          }}
        >
          {dropping && <p className="timu-drop-hint">{t.timuDropFiles}</p>}
          {tooLong && (
            <p role="alert" className="text-fg-danger mb-2 text-sm">
              {t.timuTooLong}
            </p>
          )}
          {tooMany && (
            <p role="alert" className="text-fg-danger mb-2 text-sm">
              {t.timuTooManyFiles}
            </p>
          )}
          <div className="timu-compose-box">
            {!!candidates.length && (
              <div id={suggestId} role="listbox" aria-label={t.timuMentionSomeone} className="timu-mentions">
                {candidates.map((p, i) => (
                  <div
                    key={p.id}
                    id={`${suggestId}-${i}`}
                    role="option"
                    tabIndex={-1}
                    aria-selected={i === picked}
                    // Keeps the focus in the text: the click lands, and the typing goes on.
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => choose(p)}
                    onKeyDown={() => {}}
                  >
                    <Avatar contact={person(p.id)} size={24} />
                    <strong>{p.name}</strong>
                    <small>@{p.username}</small>
                  </div>
                ))}
              </div>
            )}
            {quote && (
              <div className="timu-compose-quote">
                {citation(quote)}
                <button
                  type="button"
                  className="timu-emoji-trigger"
                  title={t.timuCancelReply}
                  aria-label={t.timuCancelReply}
                  onClick={() => {
                    setQuote(undefined);
                    input.current?.focus();
                  }}
                >
                  <X size={16} />
                </button>
              </div>
            )}
            <PendingFiles
              files={files}
              onRemove={(key) => {
                setFiles((current) => current.filter((f) => f.key !== key));
                setTooMany(false);
              }}
            />
            <textarea
              ref={input}
              rows={1}
              aria-label={t.timuWrite}
              placeholder={placeholder}
              value={body}
              aria-autocomplete="list"
              aria-controls={candidates.length ? suggestId : undefined}
              aria-activedescendant={candidates.length ? `${suggestId}-${picked}` : undefined}
              onChange={(e) => {
                typing.change(e.target.value);
                setBody(e.target.value);
                follow(e.target);
              }}
              onSelect={(e) => follow(e.currentTarget)}
              onBlur={() => {
                setSuggest(null);
                typing.stop();
              }}
              onPaste={(e) => {
                if (!e.clipboardData.files.length) {
                  return;
                }
                e.preventDefault();
                attach(e.clipboardData.files);
              }}
              className="timu-input"
              onKeyDown={(e) => {
                if (candidates.length) {
                  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
                  if (step) {
                    e.preventDefault();
                    setPicked((picked + step + candidates.length) % candidates.length);
                    return;
                  }
                  if ((e.key === 'Enter' || e.key === 'Tab') && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    choose(candidates[Math.min(picked, candidates.length - 1)]);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setSuggest(null);
                    return;
                  }
                }
                if ((e.metaKey || e.ctrlKey) && !e.altKey) {
                  const key = e.key.toLowerCase();
                  const shortcut =
                    key === 'b' ? formats[0] : key === 'i' ? formats[1] : key === 'x' && e.shiftKey ? formats[2] : null;
                  if (shortcut) {
                    e.preventDefault();
                    format(shortcut.apply);
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
            />
            <div className="timu-compose-tools">
              <div className="flex">
                <div role="toolbar" aria-label={t.timuFormatting} className="timu-format">
                  {formats.map(({ label, icon: Icon, shortcut, apply }) => (
                    <button
                      key={label}
                      type="button"
                      className="timu-emoji-trigger"
                      aria-label={label}
                      title={
                        shortcut ? `${label} (${/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl+'}${shortcut})` : label
                      }
                      // Keeps the selection in the composer.
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => format(apply)}
                    >
                      <Icon size={16} aria-hidden="true" />
                    </button>
                  ))}
                </div>
                <input
                  ref={picker}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    attach(e.currentTarget.files ?? []);
                    e.currentTarget.value = '';
                  }}
                />
                <button
                  type="button"
                  className="timu-emoji-trigger"
                  disabled={files.length >= MAX_ATTACHMENTS}
                  aria-label={t.timuAttach}
                  title={t.timuAttach}
                  onClick={() => picker.current?.click()}
                >
                  <Paperclip size={18} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="timu-emoji-trigger"
                  aria-label={t.timuEmoji}
                  title={t.timuEmoji}
                  popoverTarget={emojiId}
                >
                  <Smile size={18} aria-hidden="true" />
                </button>
                <VoiceRecorder
                  active={voiceActive}
                  setActive={setVoiceActive}
                  disabled={files.length >= MAX_ATTACHMENTS}
                  attach={attach}
                  sendRef={sendRecording}
                  send={submitDraft}
                  onRecording={setRecording}
                />
                <fieldset
                  ref={emojiMenu}
                  id={emojiId}
                  popover="auto"
                  className="timu-emoji-menu"
                  aria-label={t.timuEmoji}
                >
                  <EmojiPicker
                    onPick={(emoji) => {
                      const field = input.current;
                      if (!field) {
                        return;
                      }
                      const start = field.selectionStart;
                      setBody(body.slice(0, start) + emoji + body.slice(field.selectionEnd));
                      emojiMenu.current?.hidePopover();
                      field.focus();
                      requestAnimationFrame(() => field.setSelectionRange(start + emoji.length, start + emoji.length));
                    }}
                  />
                </fieldset>
              </div>
              <button type="submit" className="timu-send" aria-label={t.send} disabled={!sendable}>
                <Send size={14} aria-hidden="true" />
                <span>{t.send}</span>
              </button>
            </div>
          </div>
          <p className="timu-shortcuts">{t.timuKeyboard}</p>
        </form>
      )}
    </>
  );
}
