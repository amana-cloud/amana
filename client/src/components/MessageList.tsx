import { useVirtualizer } from '@tanstack/react-virtual';
import type { LucideIcon } from 'lucide-react';
import {
  Check,
  Clock,
  CloudOff,
  Forward,
  LoaderCircle,
  Menu,
  Paperclip,
  Reply,
  Search,
  SearchX,
  Star,
  X,
} from 'lucide-react';
import {
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { cx } from '../cx';
import { excerpt } from '../format';
import { useI18n } from '../i18n';
import { findTerms, hasToken, highlightTerms, QUICK_FILTERS, toggleToken } from '../search';
import type { Density } from '../settings';
import { type Conversation, splitQuote } from '../threads';
import type { Contact, Label } from '../types';
import { Avatar } from './Avatar';
import { Highlight } from './Highlight';
import { IconButton } from './IconButton';
import { LabelChips } from './LabelChips';

interface Props {
  title: string;
  /** A line under the title, about the mailbox open (a colleague's, delegated). */
  notice?: string;
  /** An action next to the notice. */
  noticeAction?: { label: string; onClick: () => void };
  conversations: Conversation[];
  selectedId: string | null;
  checked: Set<string>;
  labelsById: Map<string, Label>;
  showRecipient: boolean;
  density: Density;
  /** Changes whenever the list content is replaced (folder, tab…): scrolls back to top. */
  resetKey: string;
  /** A page of the list is loading. */
  loading: boolean;
  /** The whole list's conversations and unread ones, as the server counts them (null until known). */
  totals: { total: number; unread: number } | null;
  /** The reader is near the end of what is loaded: time for the next page. */
  onEndReached: () => void;
  /** The last page could not be loaded, even after a few tries. */
  failed: boolean;
  /** Asks the page that failed again. */
  onRetry: () => void;
  query: string;
  /** Replaces the title row while conversations are checked (bulk actions). */
  toolbar?: ReactNode;
  /** Optional bar rendered under the search field (e.g. category tabs). */
  tabs?: ReactNode;
  /** Shown when the folder (not a search) has no conversations. */
  empty: { icon: LucideIcon; title: string; hint: string };
  me: Contact;
  searchRef: RefObject<HTMLInputElement | null>;
  onQuery: (query: string) => void;
  onSelect: (id: string) => void;
  onCheck: (ids: string[], checked: boolean) => void;
  onToggleStar: (conversation: Conversation) => void;
  onOpenMenu: () => void;
  /** Actions shown on a row while the pointer is over it (or focus is inside), in place of its time. */
  rowActions?: (conversation: Conversation) => ReactNode;
  /** On touch screens, swiping a row to the left runs this (archive, usually). */
  swipe?: { icon: LucideIcon; label: string; run: (conversation: Conversation) => void };
}

/** Rows left below the viewport when the next page is asked for. */
const END_MARGIN = 10;

/** How far a row must be swiped, in pixels, for the action to run when released. */
const SWIPE_DISTANCE = 96;

/** The excerpt shows the first searched term, even past the start of the message. */
function excerptAround(body: string, terms: string[]): string {
  const text = excerpt(body, 10_000);
  const first = findTerms(text, terms)[0];
  if (!first || first[0] < 60) return text.slice(0, 140);
  const start = text.lastIndexOf(' ', first[0] - 30) + 1;
  return `…${text.slice(start, start + 140)}`;
}

export function MessageList({
  title,
  notice,
  noticeAction,
  conversations,
  selectedId,
  checked,
  labelsById,
  showRecipient,
  density,
  resetKey,
  query,
  toolbar,
  tabs,
  empty,
  loading,
  totals,
  onEndReached,
  failed,
  onRetry,
  me,
  searchRef,
  onQuery,
  onSelect,
  onCheck,
  onToggleStar,
  onOpenMenu,
  rowActions,
  swipe,
}: Props) {
  const { t, formatShort, plural, summarizeContacts, displayName } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  /** Last checked row, for shift+click ranges. */
  const anchorRef = useRef<number | null>(null);
  const compact = density === 'compact';
  const terms = useMemo(() => highlightTerms(query), [query]);

  // Touch swipe on one row: where it started, and how far it went (negative: to the left).
  const gesture = useRef<{ id: string; x: number; y: number; active: boolean } | null>(null);
  const [swiping, setSwiping] = useState<{ id: string; dx: number } | null>(null);
  const swipeHandlers = (conversation: Conversation) =>
    swipe && {
      onPointerDown: (e: PointerEvent) => {
        if (e.pointerType === 'touch')
          gesture.current = { id: conversation.id, x: e.clientX, y: e.clientY, active: false };
      },
      onPointerMove: (e: PointerEvent) => {
        const g = gesture.current;
        if (!g || g.id !== conversation.id) return;
        const dx = e.clientX - g.x;
        if (!g.active) {
          // Mostly vertical: the list scrolls, this is not a swipe.
          if (Math.abs(e.clientY - g.y) > 10) gesture.current = null;
          else if (dx < -10) {
            g.active = true;
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // Pointer already gone: the swipe follows it anyway while it stays on the row.
            }
          }
          return;
        }
        setSwiping({ id: g.id, dx: Math.min(0, dx) });
      },
      onPointerUp: () => {
        const g = gesture.current;
        gesture.current = null;
        if (g?.active && swiping && swiping.dx <= -SWIPE_DISTANCE) swipe.run(conversation);
        setSwiping(null);
      },
      onPointerCancel: () => {
        gesture.current = null;
        setSwiping(null);
      },
      // A swipe ends with a click on the row: not an opening.
      onClickCapture: (e: MouseEvent) => {
        if (swiping) e.stopPropagation();
      },
    };
  const selecting = checked.size > 0;

  // Only the rows in (and just around) the viewport are rendered, so the
  // list stays fluid with tens of thousands of conversations.
  const virtualizer = useVirtualizer({
    count: conversations.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => (compact ? 64 : 92),
    overscan: 10,
    getItemKey: (index) => conversations[index].id,
    useFlushSync: false,
  });

  // Near the end of what is loaded (or nothing shown yet), the next page loads.
  const lastShown = virtualizer.getVirtualItems().at(-1)?.index ?? -1;
  useEffect(() => {
    if (lastShown >= conversations.length - END_MARGIN) onEndReached();
  }, [lastShown, conversations.length, onEndReached]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: resetKey is the trigger, not an input.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    anchorRef.current = null;
  }, [resetKey]);

  // Keep the keyboard selection in view. Only when the selection changes: list
  // updates (starring, reading…) must not pull the scroll back to it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above.
  useEffect(() => {
    if (!selectedId) return;
    const index = conversations.findIndex((c) => c.id === selectedId);
    if (index !== -1) virtualizer.scrollToIndex(index, { align: 'auto' });
  }, [selectedId]);

  const toggleCheck = (index: number, range: boolean) => {
    const value = !checked.has(conversations[index].id);
    const anchor = anchorRef.current;
    if (range && anchor !== null && anchor < conversations.length) {
      const [from, to] = anchor < index ? [anchor, index] : [index, anchor];
      onCheck(
        conversations.slice(from, to + 1).map((c) => c.id),
        value,
      );
    } else {
      onCheck([conversations[index].id], value);
    }
    anchorRef.current = index;
  };

  const sendersLabel = (conversation: Conversation) => {
    const { participants } = conversation;
    if (participants.length === 1) return displayName(participants[0], me);
    // Several people: first names keep the line short ("Sofia, Moi, Hugo").
    return summarizeContacts(
      participants.map((c) => ({ name: displayName(c, me).split(' ')[0] })),
      3,
    );
  };

  const filterLabels: Record<(typeof QUICK_FILTERS)[number], string> = {
    'is:unread': t.filterUnread,
    'is:starred': t.filterStarred,
    'has:attachment': t.filterAttachments,
  };

  return (
    <section
      className="border-line @container/messages flex min-h-0 min-w-0 flex-col border-r max-lg:border-r-0"
      aria-label={t.conversationList}
    >
      <header className="border-line flex flex-col gap-3 border-b px-4 pt-5 pb-3">
        {toolbar ?? (
          <div className="flex items-baseline gap-2">
            <IconButton
              icon={Menu}
              label={t.menu}
              className="-ml-2 hidden self-center max-lg:inline-grid"
              onClick={onOpenMenu}
            />
            <h2 className="text-xl font-semibold tracking-[-0.02em]">{title}</h2>
            <span className="text-fg-muted ml-auto text-xs">
              {totals && (totals.unread > 0 ? plural(totals.unread, t.unread) : plural(totals.total, t.conversations))}
            </span>
          </div>
        )}
        {notice && (
          <div className="bg-canvas-muted text-fg-muted flex items-center gap-3 rounded-md px-3 py-2 text-xs">
            <p className="m-0 flex-1" role="note">
              {notice}
            </p>
            {noticeAction && (
              <button type="button" className="btn btn-secondary btn-sm flex-none" onClick={noticeAction.onClick}>
                {noticeAction.label}
              </button>
            )}
          </div>
        )}
        <label className="bg-canvas-inset text-fg-muted focus-within:border-accent-emphasis focus-within:bg-canvas focus-within:outline-focus flex h-10 items-center gap-2.5 rounded-lg border border-transparent px-3 transition-[border-color,background] focus-within:outline-2 focus-within:-outline-offset-2">
          <Search size={16} strokeWidth={2} />
          <input
            ref={searchRef}
            type="search"
            // The browser's own clear button differs between engines: ours follows the design.
            className="text-fg min-w-0 flex-1 border-0 bg-transparent outline-0 [&::-webkit-search-cancel-button]:appearance-none"
            placeholder={t.searchPlaceholder}
            value={query}
            onChange={(e) => onQuery(e.target.value)}
          />
          {query ? (
            <IconButton
              icon={X}
              label={t.clearSearch}
              className="-mr-2 size-8"
              onClick={() => {
                onQuery('');
                searchRef.current?.focus();
              }}
            />
          ) : (
            <kbd>/</kbd>
          )}
        </label>
        {/* Quick filters write search operators, so they combine with typed text. */}
        <fieldset className="-mt-1 flex min-w-0 flex-wrap gap-1" aria-label={t.filters}>
          {QUICK_FILTERS.map((token) => {
            const active = hasToken(query, token);
            return (
              <button
                key={token}
                type="button"
                className={cx(
                  'inline-flex h-[26px] items-center gap-1 rounded-full border px-3 font-medium text-xs transition-[background,border-color] hover:bg-hover hover:text-fg',
                  active
                    ? 'border-accent-emphasis bg-accent-muted text-fg-accent'
                    : 'border-line bg-transparent text-fg-muted',
                )}
                aria-pressed={active}
                title={token}
                onClick={() => onQuery(toggleToken(query, token))}
              >
                {active && <Check size={13} strokeWidth={2.5} />}
                {filterLabels[token]}
              </button>
            );
          })}
        </fieldset>
        {tabs}
      </header>

      {conversations.length === 0 && loading ? (
        <div className="text-fg-muted flex flex-1 items-center justify-center gap-2 p-8 text-sm" role="status">
          <LoaderCircle size={16} className="motion-safe:animate-spin" aria-hidden="true" />
          {t.loadingList}
        </div>
      ) : conversations.length === 0 && failed ? (
        <EmptyState icon={CloudOff} title={t.listFailed} hint={t.listFailedHint}>
          <button type="button" className="btn btn-secondary btn-sm mt-2" onClick={onRetry}>
            {t.retry}
          </button>
        </EmptyState>
      ) : conversations.length === 0 ? (
        <EmptyState
          icon={query.trim() ? SearchX : empty.icon}
          title={query.trim() ? t.noResults(query.trim()) : empty.title}
          hint={query.trim() ? t.noResultsHint : empty.hint}
        >
          {query.trim() && (
            <button type="button" className="btn btn-secondary btn-sm mt-2" onClick={() => onQuery('')}>
              {t.clearSearch}
            </button>
          )}
        </EmptyState>
      ) : (
        <div className="flex-1 overflow-y-auto overscroll-contain" ref={scrollRef}>
          <ul className="relative list-none" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((row) => {
              const conversation = conversations[row.index];
              const { latest } = conversation;
              const recipients = [...latest.to, ...(latest.cc ?? [])];
              const contact = showRecipient ? (latest.to[0] ?? me) : latest.from;
              const selected = conversation.id === selectedId;
              const isChecked = checked.has(conversation.id);
              return (
                <li
                  key={row.key}
                  data-index={row.index}
                  ref={virtualizer.measureElement}
                  className="group/row absolute top-0 left-0 w-full"
                  style={{ transform: `translateY(${row.start}px)` }}
                >
                  {swiping?.id === conversation.id && swipe && (
                    <div
                      className={cx(
                        'absolute inset-0 flex items-center justify-end gap-2 pr-6 font-medium transition-colors',
                        swiping.dx <= -SWIPE_DISTANCE
                          ? 'bg-accent-emphasis text-fg-on-emphasis'
                          : 'bg-accent-muted text-fg-accent',
                      )}
                      aria-hidden="true"
                    >
                      <swipe.icon size={20} />
                      {swipe.label}
                    </div>
                  )}
                  <button
                    type="button"
                    className={cx(
                      // The divider starts under the text, not the avatar.
                      'relative flex w-full touch-pan-y gap-3 px-4 text-left transition-[background] after:absolute after:right-0 after:bottom-0 after:left-16 after:h-px after:bg-line focus-visible:shadow-[inset_0_0_0_2px_var(--color-accent-emphasis)]',
                      compact ? 'py-2' : 'py-3.5',
                      isChecked
                        ? 'bg-[color-mix(in_srgb,var(--color-accent-muted)_70%,var(--color-canvas))]'
                        : selected
                          ? 'bg-accent-muted'
                          : 'bg-canvas hover:bg-hover',
                    )}
                    aria-current={selected ? 'true' : undefined}
                    style={swiping?.id === conversation.id ? { transform: `translateX(${swiping.dx}px)` } : undefined}
                    {...swipeHandlers(conversation)}
                    onClick={(e) =>
                      e.shiftKey || e.ctrlKey || e.metaKey
                        ? toggleCheck(row.index, e.shiftKey)
                        : onSelect(conversation.id)
                    }
                  >
                    {conversation.unread && <span className="sr-only">{t.unreadConversation}</span>}
                    {conversation.unread && (
                      <span
                        className={cx(
                          'absolute left-[5px] size-1.5 rounded-full bg-accent-emphasis',
                          compact ? 'top-[15px]' : 'top-[22px]',
                        )}
                        aria-hidden="true"
                      />
                    )}
                    <Avatar contact={contact} />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={cx(
                            'flex-1 truncate',
                            conversation.unread ? 'font-semibold text-fg' : 'text-fg-muted',
                          )}
                        >
                          {showRecipient
                            ? t.field(t.to, summarizeContacts(recipients.map((c) => ({ name: displayName(c, me) }))))
                            : sendersLabel(conversation)}
                        </span>
                        {conversation.messages.length > 1 && (
                          <span className="border-line bg-canvas-muted text-fg-muted min-w-[18px] flex-none rounded-full border px-[5px] text-center text-[11px] leading-4 font-semibold">
                            {conversation.messages.length}
                          </span>
                        )}
                        <time
                          className={cx(
                            'flex-none text-xs tabular-nums',
                            conversation.unread ? 'font-semibold text-fg-accent' : 'text-fg-muted',
                            rowActions && 'group-hover/row:invisible group-has-[:focus-visible]/row:invisible',
                          )}
                          dateTime={latest.date}
                        >
                          {formatShort(latest.date)}
                        </time>
                      </div>
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={cx('truncate', conversation.unread ? 'font-semibold text-fg' : 'text-fg-muted')}
                          // Each in its own direction: a Hebrew subject in a French list reads right to left.
                          dir="auto"
                        >
                          <Highlight text={conversation.subject || t.noSubject} terms={terms} />
                        </span>
                        {latest.answered && (
                          <Reply size={14} className="text-fg-muted flex-none" role="img" aria-label={t.answered} />
                        )}
                        {latest.forwarded && (
                          <Forward size={14} className="text-fg-muted flex-none" role="img" aria-label={t.forwarded} />
                        )}
                        {latest.scheduled && (
                          <span className="text-fg-accent flex flex-none items-center gap-1 text-xs font-medium">
                            <Clock size={13} aria-hidden="true" />
                            {t.scheduledShort(formatShort(latest.scheduled))}
                          </span>
                        )}
                        {conversation.hasAttachments ? (
                          <Paperclip size={14} className="text-fg-muted flex-none" />
                        ) : null}
                      </div>
                      <p className={cx('truncate pr-7 text-fg-muted text-sm', compact && 'hidden')} dir="auto">
                        <Highlight text={excerptAround(splitQuote(latest.preview).main, terms)} terms={terms} />
                      </p>
                      {conversation.labels.length > 0 && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          <LabelChips ids={conversation.labels} labelsById={labelsById} />
                        </div>
                      )}
                    </div>
                  </button>
                  {/* Sits over the avatar: hover (or tap it on touch screens) to select. */}
                  <input
                    type="checkbox"
                    checked={isChecked}
                    readOnly
                    aria-label={t.select(conversation.subject || t.noSubject)}
                    className={cx(
                      'absolute left-4 grid size-9 cursor-pointer appearance-none place-items-center rounded-full border-2 border-line-emphasis bg-canvas opacity-0 transition-opacity checked:border-accent-emphasis checked:bg-accent-emphasis checked:after:-mt-[3px] checked:after:h-[13px] checked:after:w-[7px] checked:after:rotate-45 checked:after:border-r-[2.5px] checked:after:border-b-[2.5px] checked:after:border-fg-on-emphasis hover:border-accent-emphasis focus-visible:opacity-100 group-hover/row:opacity-100',
                      compact ? 'top-2' : 'top-3',
                      selecting && 'opacity-100',
                    )}
                    // onClick (not onChange) to read the Shift key for ranges.
                    onClick={(e) => toggleCheck(row.index, e.shiftKey)}
                  />
                  <button
                    type="button"
                    className={cx(
                      'absolute right-3 grid size-7 place-items-center rounded-sm border-0 bg-transparent transition-[opacity,color] hover:text-star focus-visible:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100',
                      compact ? 'bottom-2' : 'bottom-3',
                      conversation.starred ? 'text-star opacity-100' : 'text-fg-muted opacity-0',
                    )}
                    aria-label={conversation.starred ? t.unstar : t.star}
                    aria-pressed={conversation.starred}
                    onClick={() => onToggleStar(conversation)}
                  >
                    <Star size={16} strokeWidth={1.75} fill={conversation.starred ? 'currentColor' : 'none'} />
                  </button>
                  {rowActions && (
                    <div
                      className={cx(
                        'absolute right-2 hidden items-center rounded-md group-hover/row:flex group-has-[:focus-visible]/row:flex',
                        compact ? 'top-1' : 'top-2',
                      )}
                    >
                      {rowActions(conversation)}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {loading && (
            <div className="text-fg-muted flex items-center justify-center gap-2 py-4 text-sm" role="status">
              <LoaderCircle size={16} className="motion-safe:animate-spin" aria-hidden="true" />
              {t.loadingMore}
            </div>
          )}
          {failed && !loading && (
            <div className="text-fg-muted flex items-center justify-center gap-3 py-4 text-sm" role="status">
              {t.moreFailed}
              <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
                {t.retry}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function EmptyState({
  icon: Icon,
  title,
  hint,
  children,
}: {
  icon: LucideIcon;
  title: string;
  hint: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1 p-8 pb-[15%] text-center">
      <span className="bg-accent-muted text-fg-accent mb-3 grid size-16 place-items-center rounded-full">
        <Icon size={28} strokeWidth={1.5} />
      </span>
      <p className="text-fg max-w-[28ch] text-lg font-medium text-balance">{title}</p>
      <p className="text-fg-muted max-w-[34ch] text-sm text-balance">{hint}</p>
      {children}
    </div>
  );
}
