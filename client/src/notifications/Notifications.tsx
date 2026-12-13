import { AtSign, Bell, CalendarClock, CalendarPlus, Mail, MessagesSquare, Reply } from 'lucide-react';
import {
  createContext,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ModulesContext } from '../apps';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { IncomingCall, TimuApi, TimuNotification } from '../timu/api';
import { TIMU_READ } from '../timu/ChatHistory';
import { IncomingCallAlert } from './IncomingCallAlert';

/** Something for the person, from one of Amana's apps. */
export interface Notice {
  id: string;
  kind: 'mention' | 'reply' | 'direct' | 'mail' | 'invitation' | 'reminder';
  title: string;
  body: string;
  /** When it happened (Unix milliseconds). */
  at: number;
  /** Still to be looked at: an unread message, a reminder not opened. */
  unread: boolean;
  open: () => void;
}

/** A reminder shown by the calendar, kept here for the center's history. */
export interface ReminderNotice {
  key: string;
  title: string;
  body: string;
  at: number;
}

const REMINDER = 'amana:reminder-shown';
/** The calendar tells the center a reminder was shown. */
export const reminderShown = (items: ReminderNotice[]) =>
  window.dispatchEvent(new CustomEvent<ReminderNotice[]>(REMINDER, { detail: items }));

const SEEN_KEY = 'amana:notifications-seen';
const REMINDERS_KEY = 'amana:notifications-reminders';
/** Timu tells of its changes as they come; this is in case its events don't get through. */
const POLL = 60_000;
const HEALTH = 5 * 60_000;
const KEPT = 7 * 864e5;

function stored<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : (JSON.parse(value) as T);
  } catch {
    return fallback;
  }
}

function store(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage refused: the center forgets on the next visit, nothing else.
  }
}

interface Center {
  notices: Notice[];
  /** Arrived since the person last opened the center. */
  unseen: number;
  markSeen: () => void;
  /** Timu's notifications and the reminders, all read (the mail's clear as messages are read). */
  readAll: () => void;
  canReadAll: boolean;
}

const Context = createContext<Center | null>(null);

interface Props {
  timu: TimuApi;
  /** The names of the person's colleagues, by id: who wrote. */
  names: () => Promise<Map<string, string>>;
  /** The mail's part, made by the mail (it knows the messages and how to open them). */
  mail: Notice[];
  /** A system notification for Timu messages while Amana is not in front (the settings). */
  notifyChat: boolean;
  /** A conversation, and the thread in it when the notification is about a reply. */
  onOpenTimu: (conversationId: string, threadId?: string, callId?: string) => void;
  onOpenCalendar: () => void;
  children: ReactNode;
}

/** Collects what each app has for the person, for the bell every app shows in its menu. */
export function NotificationProvider({ timu, names, mail, notifyChat, onOpenTimu, onOpenCalendar, children }: Props) {
  const { t } = useI18n();
  const [activity, setActivity] = useState<TimuNotification[]>([]);
  const [incoming, setIncoming] = useState<IncomingCall[]>([]);
  const [who, setWho] = useState<Map<string, string>>(new Map());
  const [reminders, setReminders] = useState<(ReminderNotice & { unread: boolean })[]>(() =>
    stored<(ReminderNotice & { unread: boolean })[]>(REMINDERS_KEY, []).filter((r) => r.at > Date.now() - KEPT),
  );
  const [seenAt, setSeenAt] = useState(() => stored(SEEN_KEY, 0));
  const known = useRef<Set<string> | null>(null);
  const latest = useRef({ notifyChat, onOpenTimu, who, t });
  latest.current = { notifyChat, onOpenTimu, who, t };

  useEffect(() => {
    names()
      .then(setWho)
      .catch(() => {});
  }, [names]);

  // Timu's activity, while its service answers: read again as Timu tells of a message or of
  // something read, as soon as this tab reads something, and now and then. Not at all on an
  // instance without Timu.
  const offersTimu = useContext(ModulesContext).includes('timu');
  useEffect(() => {
    if (!offersTimu) {
      return;
    }
    let cancelled = false;
    let requestId = 0;
    const refreshCalls = async () => {
      const request = ++requestId;
      try {
        const calls = await timu.incomingCalls();
        if (!cancelled && request === requestId) {
          setIncoming(calls);
        }
      } catch {
        /* Retry on reconnect or the next poll. */
      }
    };
    let available = false;
    let checkedAt = 0;
    let unsubscribe: (() => void) | undefined;
    const refresh = async (includeCalls = true) => {
      if (Date.now() - checkedAt > HEALTH) {
        checkedAt = Date.now();
        try {
          const response = await fetch('/timu/health', { cache: 'no-store' });
          available = response.status === 200 && (await response.text()) === '';
        } catch {
          available = false;
        }
      }
      if (!available || cancelled) {
        return;
      }
      unsubscribe ??= timu.subscribe((event) => {
        if (event.kind === 'typing') {
          return;
        }
        if (event.kind === 'call') {
          void refreshCalls();
        } else if (event.kind !== 'reaction' && event.kind !== 'conversation') {
          void refresh(event.kind === 'resync');
        }
      });
      if (includeCalls) {
        void refreshCalls();
      }
      try {
        const rows = await timu.notifications();
        if (!cancelled) {
          setActivity(rows);
        }
      } catch (error) {
        console.warn('Timu notifications unavailable', error);
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, POLL);
    const onVisible = () => document.visibilityState === 'visible' && void refresh();
    const onRead = () => void refresh(false);
    window.addEventListener(TIMU_READ, onRead);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      unsubscribe?.();
      window.clearInterval(timer);
      window.removeEventListener(TIMU_READ, onRead);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [timu, offersTimu]);

  // New Timu messages for the person, while Amana is not in front: a system notification each.
  useEffect(() => {
    if (!known.current) {
      if (activity.length) {
        known.current = new Set(activity.map((a) => a.id));
      }
      return;
    }
    const seen = known.current;
    const fresh = activity.filter((a) => !seen.has(a.id) && !a.read);
    for (const a of activity) {
      seen.add(a.id);
    }
    const { notifyChat, onOpenTimu, who, t } = latest.current;
    if (
      !fresh.length ||
      !notifyChat ||
      !('Notification' in window) ||
      Notification.permission !== 'granted' ||
      (document.visibilityState === 'visible' && document.hasFocus())
    ) {
      return;
    }
    for (const a of fresh.slice(0, 3)) {
      const { title, body } = textOf(a, who, t);
      const notification = new Notification(title, { body, tag: `amana:timu:${a.id}` });
      notification.onclick = () => {
        window.focus();
        onOpenTimu(a.conversation_id, a.thread_id ?? undefined);
        notification.close();
      };
    }
  }, [activity]);

  useEffect(() => {
    const onShown = (event: Event) => {
      const items = (event as CustomEvent<ReminderNotice[]>).detail;
      setReminders((list) => {
        const next = [
          ...items.map((r) => ({ ...r, unread: true })),
          ...list.filter((r) => !items.some((i) => i.key === r.key)),
        ]
          .filter((r) => r.at > Date.now() - KEPT)
          .slice(0, 20);
        store(REMINDERS_KEY, next);
        return next;
      });
    };
    window.addEventListener(REMINDER, onShown);
    return () => window.removeEventListener(REMINDER, onShown);
  }, []);

  /** The poller listens for this: Timu's notifications are fetched again. */
  const refreshTimu = useCallback(() => window.dispatchEvent(new Event(TIMU_READ)), []);
  const openReminder = useCallback(
    (key: string) => {
      setReminders((list) => {
        const next = list.map((r) => (r.key === key ? { ...r, unread: false } : r));
        store(REMINDERS_KEY, next);
        return next;
      });
      onOpenCalendar();
    },
    [onOpenCalendar],
  );

  const notices = useMemo(() => {
    const chat: Notice[] = activity.map((a) => ({
      id: `timu:${a.id}`,
      kind: a.kind,
      ...textOf(a, who, t),
      at: a.created_at_ms,
      unread: !a.read,
      open: () => {
        if (!a.read) {
          void timu.readNotifications([a.id]).then(refreshTimu, () => {});
        }
        onOpenTimu(a.conversation_id, a.thread_id ?? undefined);
      },
    }));
    const calendar: Notice[] = reminders.map((r) => ({
      id: `reminder:${r.key}`,
      kind: 'reminder',
      title: r.title,
      body: r.body,
      at: r.at,
      unread: r.unread,
      open: () => openReminder(r.key),
    }));
    return [...chat, ...mail, ...calendar].sort((a, b) => b.at - a.at).slice(0, 40);
  }, [activity, who, t, mail, reminders, onOpenTimu, openReminder, timu, refreshTimu]);

  const center = useMemo<Center>(
    () => ({
      notices,
      unseen: notices.filter((n) => n.unread && n.at > seenAt).length,
      markSeen: () => {
        const now = Date.now();
        setSeenAt(now);
        store(SEEN_KEY, now);
      },
      canReadAll: activity.some((a) => !a.read) || reminders.some((r) => r.unread),
      readAll: () => {
        void timu.readNotifications().then(refreshTimu, () => {});
        setReminders((list) => {
          const next = list.map((r) => ({ ...r, unread: false }));
          store(REMINDERS_KEY, next);
          return next;
        });
      },
    }),
    [notices, seenAt, activity, reminders, timu, refreshTimu],
  );
  return (
    <Context.Provider value={center}>
      {children}
      <IncomingCallAlert calls={incoming} names={who} api={timu} notify={notifyChat} open={onOpenTimu} />
    </Context.Provider>
  );
}

type Strings = ReturnType<typeof useI18n>['t'];

function textOf(a: TimuNotification, who: Map<string, string>, t: Strings) {
  const author = who.get(a.author_subject) ?? a.author_subject;
  const where = a.name ? `#${a.name}` : t.notifConversation;
  if (a.kind === 'reply') {
    return { title: a.thread_id ? t.notifReply(author, where) : t.notifQuotedReply(author, where), body: a.body };
  }
  if (a.kind === 'mention') {
    return { title: t.notifMention(author, where), body: a.body };
  }
  return { title: author, body: a.body };
}

const ICONS = {
  mention: AtSign,
  reply: Reply,
  direct: MessagesSquare,
  mail: Mail,
  invitation: CalendarPlus,
  reminder: CalendarClock,
};

/** "2 min", "3 h", "hier": how long ago, in the person's language. */
function ago(at: number, now: number, lang: string) {
  const format = new Intl.RelativeTimeFormat(lang, { numeric: 'auto', style: 'short' });
  const minutes = Math.round((at - now) / 60_000);
  if (Math.abs(minutes) < 1) {
    return format.format(0, 'minute');
  }
  if (Math.abs(minutes) < 60) {
    return format.format(minutes, 'minute');
  }
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) {
    return format.format(hours, 'hour');
  }
  return format.format(Math.round(hours / 24), 'day');
}

/** The bell of an app's menu: how many new things, and the list of them. */
export function NotificationBell({ compact = false }: { compact?: boolean }) {
  const center = useContext(Context);
  const { t, lang } = useI18n();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const popup = panel.current;
    const bell = trigger.current;
    if (!open || !popup || !bell) {
      return;
    }
    const position = () => {
      const rect = bell.getBoundingClientRect();
      const left = window.matchMedia('(min-width: 64rem)').matches ? rect.left : 12;
      popup.style.left = `${Math.max(12, Math.min(left, document.documentElement.clientWidth - popup.offsetWidth - 12))}px`;
      popup.style.top = `${rect.bottom + 6}px`;
      popup.style.maxHeight = `min(560px, calc(100dvh - ${rect.bottom + 18}px))`;
    };
    popup.showPopover();
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      popup.hidePopover();
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onOutside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onOutside);
    document.addEventListener('focusin', onOutside);
    return () => {
      document.removeEventListener('pointerdown', onOutside);
      document.removeEventListener('focusin', onOutside);
    };
  }, [open]);

  if (!center) {
    return null;
  }
  const { notices, unseen, markSeen, readAll, canReadAll } = center;
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    close();
  };
  const now = Date.now();
  return (
    <div ref={root} className="relative flex-none">
      <button
        ref={trigger}
        type="button"
        className={cx(
          'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active relative grid size-9 place-items-center rounded-md transition-colors',
          open && 'bg-sidebar-hover text-sidebar-fg-active',
        )}
        aria-label={unseen ? t.notificationsNew(unseen) : t.notifications}
        title={t.notifications}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onKeyDown={onKeyDown}
        onClick={() => {
          if (!open) {
            markSeen();
          }
          setOpen(!open);
        }}
      >
        <Bell size={compact ? 19 : 18} strokeWidth={1.8} />
        {unseen > 0 && (
          <span className="bg-sidebar-button text-sidebar-button-fg absolute -top-0.5 -right-0.5 grid h-4 min-w-4 place-items-center rounded-full px-1 text-[10px] leading-none font-bold tabular-nums">
            {unseen > 99 ? '99+' : unseen}
          </span>
        )}
      </button>
      {open && (
        <div
          ref={panel}
          popover="manual"
          id={panelId}
          role="dialog"
          aria-label={t.notifications}
          onKeyDown={onKeyDown}
          className="bg-canvas text-fg ring-line motion-safe:animate-dialog-enter fixed inset-auto m-0 flex w-[min(380px,calc(100vw-24px))] flex-col rounded-lg shadow-lg ring-1 max-lg:w-[calc(100vw-24px)]"
        >
          <div className="border-line flex items-center justify-between gap-2 border-b py-2 pr-2 pl-4">
            <h2 className="text-base font-semibold">{t.notifications}</h2>
            {canReadAll && (
              <button type="button" className="btn btn-sm text-fg-accent hover:bg-hover" onClick={readAll}>
                {t.notifMarkAllRead}
              </button>
            )}
          </div>
          {notices.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
              <span className="bg-accent-muted text-fg-accent grid size-11 place-items-center rounded-full">
                <Bell size={20} aria-hidden="true" />
              </span>
              <p className="font-semibold">{t.noNotifications}</p>
              <p className="text-fg-muted text-sm">{t.noNotificationsHint}</p>
            </div>
          ) : (
            <ul className="min-h-0 overflow-y-auto p-1">
              {notices.map((notice) => {
                const Icon = ICONS[notice.kind];
                return (
                  <li key={notice.id}>
                    <button
                      type="button"
                      className="hover:bg-hover flex w-full items-start gap-3 rounded-md px-3 py-2.5 text-left"
                      onClick={() => {
                        setOpen(false);
                        notice.open();
                      }}
                    >
                      <span
                        className={cx(
                          'mt-0.5 grid size-8 flex-none place-items-center rounded-full',
                          notice.kind === 'mention'
                            ? 'bg-accent-emphasis text-fg-on-emphasis'
                            : 'bg-canvas-muted text-fg-muted',
                        )}
                        aria-hidden="true"
                      >
                        <Icon size={15} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline gap-2">
                          <span className={cx('line-clamp-2 min-w-0 flex-1 text-sm', notice.unread && 'font-semibold')}>
                            {notice.title}
                          </span>
                          <time
                            className="text-fg-muted flex-none text-xs"
                            dateTime={new Date(notice.at).toISOString()}
                          >
                            {ago(notice.at, now, lang)}
                          </time>
                        </span>
                        <span className="text-fg-muted line-clamp-2 text-sm wrap-anywhere">{notice.body}</span>
                      </span>
                      {notice.unread && (
                        <span className="bg-accent-emphasis mt-2 size-2 flex-none rounded-full">
                          <span className="sr-only">{t.notifUnread}</span>
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
