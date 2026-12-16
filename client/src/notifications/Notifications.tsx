import {
  AtSign,
  Bell,
  BellOff,
  CalendarClock,
  CalendarPlus,
  Hash,
  Lock,
  Mail,
  MessagesSquare,
  Reply,
} from 'lucide-react';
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
import { serviceUrl } from '../services';
import type { DoNotDisturb, IncomingCall, TimuApi, TimuNotification } from '../timu/api';
import { TIMU_READ } from '../timu/ChatHistory';
import { plain } from '../timu/markup';
import { isQuiet } from '../timu/quiet';
import { IncomingCallAlert } from './IncomingCallAlert';

/** Something for the person, from one of Amana's apps. */
export interface Notice {
  id: string;
  kind: 'mention' | 'reply' | 'direct' | 'message' | 'encrypted' | 'mail' | 'invitation' | 'reminder';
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
  /** When the person is not to be disturbed, as Timu keeps it for each of their devices. */
  quiet: DoNotDisturb | null;
  setQuiet: (quiet: DoNotDisturb) => void;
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
  const [quiet, setQuietState] = useState<DoNotDisturb | null>(null);
  const latest = useRef({ notifyChat, onOpenTimu, who, t, quiet });
  latest.current = { notifyChat, onOpenTimu, who, t, quiet };
  const readQuiet = useCallback(() => {
    timu.doNotDisturb().then(setQuietState, () => {});
  }, [timu]);
  const setQuiet = useCallback(
    (next: DoNotDisturb) => {
      setQuietState(next);
      timu.setDoNotDisturb(next).catch(readQuiet);
    },
    [timu, readQuiet],
  );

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
    // Not to be disturbed, read at once: the center may open before Timu's activity comes.
    readQuiet();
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
          const response = await fetch(serviceUrl('/timu/health'), { cache: 'no-store' });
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
        if (event.kind === 'read' && !event.conversation_id) {
          // Read everywhere, or not to be disturbed changed on another device.
          readQuiet();
        }
        if (event.kind === 'call') {
          void refreshCalls();
        } else if (event.kind !== 'reaction' && event.kind !== 'conversation') {
          void refresh(event.kind === 'resync');
        }
      });
      if (includeCalls) {
        void refreshCalls();
        readQuiet();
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
  }, [timu, offersTimu, readQuiet]);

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
    const { notifyChat, onOpenTimu, who, t, quiet } = latest.current;
    if (
      !fresh.length ||
      !notifyChat ||
      isQuiet(quiet) ||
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
      quiet,
      setQuiet,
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
    [notices, seenAt, activity, reminders, timu, refreshTimu, quiet, setQuiet],
  );
  return (
    <Context.Provider value={center}>
      {children}
      <IncomingCallAlert
        calls={incoming}
        names={who}
        api={timu}
        notify={notifyChat && !isQuiet(quiet)}
        open={onOpenTimu}
      />
    </Context.Provider>
  );
}

type Strings = ReturnType<typeof useI18n>['t'];

function textOf(notice: TimuNotification, who: Map<string, string>, t: Strings) {
  // What the message says once its formatting is read; encrypted, only the person's app reads it.
  const a = { ...notice, body: notice.encrypted ? t.timuEncryptedMessage : plain(notice.body) };
  const author = who.get(a.author_subject) ?? a.author_subject;
  const where = a.name ? `#${a.name}` : t.notifConversation;
  if (a.kind === 'encrypted') {
    return { title: t.notifEncrypted(author, where), body: t.notifEncryptedBody };
  }
  if (a.kind === 'reply') {
    return { title: a.thread_id ? t.notifReply(author, where) : t.notifQuotedReply(author, where), body: a.body };
  }
  if (a.kind === 'mention') {
    return { title: t.notifMention(author, where), body: a.body };
  }
  if (a.kind === 'message') {
    return { title: t.notifMessage(author, where), body: a.body };
  }
  return { title: author, body: a.body };
}

const ICONS = {
  mention: AtSign,
  reply: Reply,
  direct: MessagesSquare,
  message: Hash,
  encrypted: Lock,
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
        {isQuiet(center.quiet) ? (
          <BellOff size={compact ? 19 : 18} strokeWidth={1.8} aria-hidden="true" />
        ) : (
          <Bell size={compact ? 19 : 18} strokeWidth={1.8} />
        )}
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
          <QuietControl quiet={center.quiet} onChange={center.setQuiet} />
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

/** The next day at 8:00, local time: "until tomorrow". */
function tomorrowMorning(now = new Date()) {
  const next = new Date(now);
  next.setDate(now.getDate() + 1);
  next.setHours(8, 0, 0, 0);
  return next.getTime();
}

const WEEKDAYS = [1, 2, 3, 4, 5];

/**
 * Not to be disturbed: paused for a while, or every week between two hours. Shown at the top of the
 * notification center, as Slack has it in its menu.
 */
function QuietControl({ quiet, onChange }: { quiet: DoNotDisturb | null; onChange: (quiet: DoNotDisturb) => void }) {
  const { t, lang } = useI18n();
  const [editing, setEditing] = useState(false);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [from, setFrom] = useState(quiet?.schedule?.from ?? '22:00');
  const [to, setTo] = useState(quiet?.schedule?.to ?? '08:00');
  const [days, setDays] = useState<number[]>(quiet?.schedule?.days ?? WEEKDAYS);
  const current = quiet ?? { paused_until_ms: null, schedule: null };
  const paused = !!current.paused_until_ms && current.paused_until_ms > Date.now();
  const pause = (until: number | null) => onChange({ ...current, paused_until_ms: until });
  const dayNames = Array.from({ length: 7 }, (_, d) =>
    new Date(2024, 0, 7 + d).toLocaleDateString(lang, { weekday: 'short' }),
  );
  return (
    <div className="border-line flex flex-col gap-2 border-b px-4 py-2 text-sm">
      {paused ? (
        <div className="flex items-center gap-2">
          <BellOff size={15} className="text-fg-muted" aria-hidden="true" />
          <span className="flex-1">
            {t.quietPausedUntil(
              new Date(current.paused_until_ms ?? 0).toLocaleString(lang, {
                weekday: 'short',
                hour: '2-digit',
                minute: '2-digit',
              }),
            )}
          </span>
          <button type="button" className="btn btn-sm text-fg-accent hover:bg-hover" onClick={() => pause(null)}>
            {t.quietResume}
          </button>
        </div>
      ) : (
        <label className="flex items-center gap-2">
          <BellOff size={15} className="text-fg-muted" aria-hidden="true" />
          <span className="flex-1">{t.quietPause}</span>
          <select
            aria-label={t.quietPause}
            className="border-line-emphasis bg-canvas rounded-md border px-2 py-1"
            value=""
            onChange={(e) => {
              const minutes = e.target.value;
              if (minutes) {
                pause(minutes === 'tomorrow' ? tomorrowMorning() : Date.now() + Number(minutes) * 60_000);
              }
            }}
          >
            <option value="">{t.quietChoose}</option>
            <option value="30">{t.quietFor(30)}</option>
            <option value="60">{t.quietFor(60)}</option>
            <option value="120">{t.quietFor(120)}</option>
            <option value="tomorrow">{t.quietUntilTomorrow}</option>
          </select>
        </label>
      )}
      {editing ? (
        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (days.length && from !== to) {
              onChange({ ...current, schedule: { from, to, days, zone } });
              setEditing(false);
            }
          }}
        >
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1">
              {t.quietFrom}
              <input
                type="time"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                className="border-line-emphasis rounded-md border px-1"
              />
            </label>
            <label className="flex items-center gap-1">
              {t.quietTo}
              <input
                type="time"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                className="border-line-emphasis rounded-md border px-1"
              />
            </label>
          </div>
          <fieldset className="flex flex-wrap gap-1">
            <legend className="sr-only">{t.quietDays}</legend>
            {[1, 2, 3, 4, 5, 6, 0].map((d) => (
              <label
                key={d}
                className="has-checked:bg-accent-muted border-line flex cursor-pointer items-center rounded-full border px-2 py-0.5 text-xs"
              >
                <input
                  type="checkbox"
                  className="sr-only"
                  checked={days.includes(d)}
                  onChange={(e) => setDays(e.target.checked ? [...days, d] : days.filter((x) => x !== d))}
                />
                {dayNames[d]}
              </label>
            ))}
          </fieldset>
          <div className="flex justify-end gap-2">
            {current.schedule && (
              <button
                type="button"
                className="btn btn-secondary btn-sm mr-auto"
                onClick={() => {
                  onChange({ ...current, schedule: null });
                  setEditing(false);
                }}
              >
                {t.quietRemoveSchedule}
              </button>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setEditing(false)}>
              {t.cancel}
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={!days.length || from === to}>
              {t.saveChanges}
            </button>
          </div>
        </form>
      ) : (
        <button type="button" className="text-fg-muted self-start text-xs underline" onClick={() => setEditing(true)}>
          {current.schedule ? t.quietSchedule(current.schedule.from, current.schedule.to) : t.quietSetSchedule}
        </button>
      )}
    </div>
  );
}
