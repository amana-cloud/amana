import { Bell, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import type { CalendarApi } from '../mail/source';
import { reminderShown } from '../notifications/Notifications';
import { addDays } from './dates';
import { type Due, dueReminders, endOf, startOf } from './reminders';
import { deviceZone, instantOf, savedZone } from './zone';

/** Events are fetched again this often, and whenever the calendar says it changed. */
const REFRESH = 5 * 60_000;
const TICK = 15_000;
/** A reminder missed by this much (the app closed, the computer asleep) still shows; older ones do not. */
const GRACE = 15 * 60_000;
/** The furthest a reminder goes before its event: a week before a whole day at 9:00. */
const AHEAD = 8 * 864e5;
const SHOWN_KEY = 'amana:reminded';
const CHANGED = 'amana:calendar-changed';

/** Tells the reminders the events changed: one made, moved, or deleted. */
export const calendarChanged = () => window.dispatchEvent(new Event(CHANGED));

/** Reminders already shown, by key, with when they were due: across visits and tabs. */
function shownReminders(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(SHOWN_KEY) ?? '{}');
  } catch {
    return {};
  }
}

function markShown(due: Due) {
  const shown = shownReminders();
  shown[due.key] = due.at;
  const recent = Object.entries(shown).filter(([, at]) => at > Date.now() - AHEAD);
  try {
    localStorage.setItem(SHOWN_KEY, JSON.stringify(Object.fromEntries(recent)));
  } catch {
    // Storage full or refused (private browsing): the reminder shows anyway, maybe again later.
  }
}

/**
 * The person's event reminders, while Amana is open (mail or calendar): shown in the page, and
 * as a system notification when the page is not in sight and the browser allows it.
 */
export function Reminders({ api }: { api: CalendarApi }) {
  const { t, lang } = useI18n();
  const [active, setActive] = useState<Due[]>([]);
  const pending = useRef<Due[]>([]);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    let cancelled = false;
    const refresh = async () => {
      try {
        const zone = savedZone() ?? deviceZone();
        const calendars = await api.list();
        const from = new Date(Date.now() - GRACE);
        const events = await api.events(calendars, from, addDays(from, AHEAD / 864e5), zone);
        if (!cancelled) {
          pending.current = dueReminders(events, zone);
          setNow(Date.now());
        }
      } catch (error) {
        console.error(error);
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, REFRESH);
    const onVisible = () => document.visibilityState === 'visible' && void refresh();
    window.addEventListener(CHANGED, refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener(CHANGED, refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [api]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), TICK);
    return () => window.clearInterval(timer);
  }, []);

  // Due, not shown yet at that time (a meeting moved is reminded again), its event not over: shown now.
  useEffect(() => {
    const shown = shownReminders();
    const zone = savedZone() ?? deviceZone();
    const due = pending.current.filter(
      (d) => d.at <= now && d.at > now - GRACE && shown[d.key] !== d.at && endOf(d.event, zone) > now,
    );
    if (due.length === 0) {
      return;
    }
    reminderShown(
      due.map((d) => ({
        key: `${d.key}:${d.at}`,
        title: d.event.title || t.untitledEvent,
        body: whenOf(d, zone, now, lang),
        at: d.at,
      })),
    );
    for (const d of due) {
      markShown(d);
      if ('Notification' in window && Notification.permission === 'granted' && document.visibilityState !== 'visible') {
        const notification = new Notification(d.event.title || t.untitledEvent, {
          body: whenOf(d, zone, now, lang),
          tag: d.key,
        });
        notification.onclick = () => window.focus();
      }
    }
    // One card per event: a second reminder of the same event replaces the first.
    setActive((list) => [
      ...list.filter((a) => !due.some((d) => sameEvent(a, d))),
      ...due.filter((d, i) => due.findIndex((e) => sameEvent(e, d)) === i),
    ]);
  }, [now, t, lang]);

  if (active.length === 0) {
    return null;
  }
  const zone = savedZone() ?? deviceZone();
  return (
    <section
      aria-label={t.reminders}
      className="fixed right-4 bottom-6 z-50 flex w-[min(340px,calc(100vw-32px))] flex-col gap-2 max-lg:bottom-22"
    >
      {active.map((d) => {
        const title = d.event.title || t.untitledEvent;
        return (
          <article
            key={d.key}
            role="alert"
            aria-label={title}
            className="bg-canvas border-line flex items-start gap-3 rounded-lg border p-3 text-sm shadow-lg"
          >
            <Bell size={16} aria-hidden="true" className="text-fg-accent mt-0.5 flex-none" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-semibold">{title}</p>
              <p className="text-fg-muted">{whenOf(d, zone, now, lang)}</p>
              {d.event.location && <p className="text-fg-muted truncate">{d.event.location}</p>}
            </div>
            <button
              type="button"
              className="text-fg-muted hover:bg-canvas-muted hover:text-fg -m-1 grid size-7 flex-none place-items-center rounded-md"
              aria-label={t.dismissReminder(title)}
              onClick={() => setActive((list) => list.filter((a) => a.key !== d.key))}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </article>
        );
      })}
    </section>
  );
}

const sameEvent = (a: Due, b: Due) =>
  a.event.accountId === b.event.accountId && a.event.id === b.event.id && a.event.occurrence === b.event.occurrence;

/** "10:00 – 11:00 · in 15 minutes", "Tomorrow". */
function whenOf(due: Due, zone: string, now: number, lang: string): string {
  const relative = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
  const { event } = due;
  if (event.allDay) {
    const days = Math.round((startOf(event, zone) - startOfDay(now, zone)) / 864e5);
    return relative.format(days, 'day');
  }
  const minutes = Math.round((Date.parse(event.start) - now) / 60_000);
  const range = new Intl.DateTimeFormat(lang, { timeStyle: 'short', timeZone: zone }).formatRange(
    new Date(event.start),
    new Date(event.end),
  );
  const soon =
    Math.abs(minutes) < 60
      ? relative.format(minutes, 'minute')
      : Math.abs(minutes) < 1440
        ? relative.format(Math.round(minutes / 60), 'hour')
        : relative.format(Math.round(minutes / 1440), 'day');
  return `${range} · ${soon}`;
}

/** Midnight of the day `now` falls on, in `zone`. */
function startOfDay(now: number, zone: string): number {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: zone, dateStyle: 'short' }).format(now);
  return instantOf(`${day}T00:00`, zone).getTime();
}
