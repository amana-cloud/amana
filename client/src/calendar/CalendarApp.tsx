import { ChevronLeft, ChevronRight, Menu, Plus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AppId } from '../apps';
import { AppSwitcher } from '../components/AppSwitcher';
import { IconButton } from '../components/IconButton';
import { Wordmark } from '../components/Logo';
import { SearchField } from '../components/SearchField';
import { Toast } from '../components/Toast';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { CalendarApi, CalendarPatch, EventScope } from '../mail/source';
import { NotificationBell } from '../notifications/Notifications';
import type { AccountDetails, Calendar, CalendarEvent, Contact, NewCalendarEvent, ParticipationStatus } from '../types';
import { CalendarList } from './CalendarList';
import { colorOf } from './colors';
import { addDays, daysOfWeek, isoDate, monthOf, sameDay, sameMonth, weekOf, weeksOf } from './dates';
import { EventChip } from './EventChip';
import { EventDetails } from './EventDetails';
import { draftAt, draftFrom, draftOf, EventDialog, type EventDraft } from './EventDialog';
import { allDayOn, eventKey, timedOn } from './events';
import { MiniMonth } from './MiniMonth';
import { calendarChanged } from './Reminders';
import { WeekView } from './WeekView';
import { ZonePicker } from './ZonePicker';
import { deviceZone, instantOf, savedZone, saveZone, useNow } from './zone';

interface Props {
  onSwitchApp: (app: AppId) => void;
  loadAccount: () => Promise<AccountDetails>;
  onOpenAdmin: () => void;
  /** Absent when the server keeps no calendars. */
  calendars?: CalendarApi;
  /** Who to suggest as participants. */
  contacts: Contact[];
}

type View = 'day' | 'week' | 'month';
const VIEW_KEY = 'amana:calendar-view';

function savedView(): View {
  try {
    const saved = localStorage.getItem(VIEW_KEY);
    return saved === 'day' || saved === 'month' ? saved : 'week';
  } catch {
    return 'week';
  }
}

/** The calendar: a week hour by hour, or a month, with the events of the calendars ticked. */
export default function CalendarApp({ onSwitchApp, loadAccount, onOpenAdmin, calendars: api, contacts }: Props) {
  const { t, lang, formatFull } = useI18n();
  const [query, setQuery] = useState('');
  const [zone, setZoneState] = useState(() => savedZone() ?? deviceZone());
  /** The time where the person chose to see it: today, and the line marking now. */
  const now = useNow(zone);
  const today = now;
  const [view, setViewState] = useState<View>(savedView);
  /** The day shown: its week, or its month. */
  const [day, setDay] = useState(() => now);
  /** On small screens, the side panel (the month, the calendars) opens over the page. */
  const [menuOpen, setMenuOpen] = useState(false);

  const setZone = (next: string | null) => {
    saveZone(next);
    setZoneState(next ?? deviceZone());
  };

  const setView = (next: View) => {
    setViewState(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      // Private browsing: the choice lasts for the visit.
    }
  };

  const [calendars, setCalendars] = useState<Calendar[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const dismiss = useCallback(() => setNotice(null), []);

  useEffect(() => {
    if (!api) {
      return;
    }
    let current = true;
    api.list().then(
      (list) => current && setCalendars(list),
      (error) => {
        console.error(error);
        if (current) {
          setFailed(true);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [api]);

  const same = (a: Calendar, b: Calendar) => a.id === b.id && a.accountId === b.accountId;

  /** Shown at once, then saved; put back as it was if the server refuses. */
  const change = (calendar: Calendar, patch: CalendarPatch) => {
    if (!api) {
      return;
    }
    const replace = (next: Calendar) =>
      setCalendars((list) => list?.map((c) => (same(c, calendar) ? next : c)) ?? null);
    replace({ ...calendar, ...patch });
    api.update(calendar, patch).catch((error) => {
      console.error(error);
      replace(calendar);
      setNotice(t.calendarNotSaved);
    });
  };

  const create = (name: string, color: string) =>
    api?.create(name, color).then(
      (created) =>
        setCalendars((list) => {
          const own = (list ?? []).filter((c) => c.own);
          return [...own, created, ...(list ?? []).filter((c) => !c.own)];
        }),
      (error) => {
        console.error(error);
        setNotice(t.calendarNotSaved);
      },
    );

  // The events of the period shown, from the calendars ticked; fetched again when either changes.
  const firstDay = view === 'day' ? day : view === 'week' ? weekOf(day) : weeksOf(day)[0][0];
  const dayCount = view === 'day' ? 1 : view === 'week' ? 7 : weeksOf(day).length * 7;
  const from = instantOf(isoDate(firstDay), zone).getTime();
  const to = instantOf(isoDate(addDays(firstDay, dayCount)), zone).getTime();
  const shown = useMemo(() => calendars?.filter((c) => c.visible) ?? [], [calendars]);
  const shownKey = shown.map(keyOf).join(',');
  const term = query.trim();
  const [found, setFound] = useState<{ term: string; events: CalendarEvent[]; failed?: boolean } | null>(null);
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  /** Bumped after a change: the period is read again (a series may touch any day of it). */
  const [version, setVersion] = useState(0);
  const reload = () => setVersion((v) => v + 1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: fetched again when the calendars ticked change (shownKey), not on every rename.
  useEffect(() => {
    if (!api || !calendars) {
      return;
    }
    let current = true;
    api.events(shown, new Date(from), new Date(to), zone).then(
      (list) => current && setEvents(list),
      (error) => {
        console.error(error);
        if (current) {
          setNotice(t.eventsUnavailable);
        }
      },
    );
    return () => {
      current = false;
    };
  }, [api, shownKey, from, to, zone, version]);
  useEffect(() => {
    void version; // Refresh matching events after an edit.
    if (!term || !api) {
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      api.searchEvents(shown, term, zone).then(
        (events) => {
          if (active) {
            setFound({ term, events });
          }
        },
        () => {
          if (active) {
            setFound({ term, events: [], failed: true });
          }
        },
      );
    }, 250);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [term, api, shown, zone, version]);
  /** Only the calendars ticked: one unticked hides its events at once. */
  const visibleEvents = useMemo(() => {
    const keys = new Set(shown.map(keyOf));
    return events.filter((e) => keys.has(`${e.accountId}/${e.calendarId}`));
  }, [events, shown]);
  const colors = useMemo(() => new Map((calendars ?? []).map((c) => [keyOf(c), colorOf(c)])), [calendars]);
  const eventColor = useCallback(
    (e: CalendarEvent) => colors.get(`${e.accountId}/${e.calendarId}`) ?? 'var(--color-fg-muted)',
    [colors],
  );

  /** The calendars an event may go in: the person's own first, then the shared ones they may change. */
  const writable = calendars?.filter((c) => c.editable) ?? [];
  /** The form open: a new event (event null), or one being changed, and of a repeating one, which part. */
  const [editor, setEditor] = useState<{
    draft: EventDraft;
    event: CalendarEvent | null;
    scope: EventScope;
  } | null>(null);
  const [opened, setOpened] = useState<CalendarEvent | null>(null);
  const newEventAt = (d: Date, hour: number) =>
    setEditor({ draft: draftAt(writable, d, hour, zone), event: null, scope: 'series' });
  const openNewEvent = () =>
    sameDay(day, now) ? newEventAt(now, Math.min(23, now.getHours() + 1)) : newEventAt(day, 9);
  const isEvent = (a: CalendarEvent) => (b: CalendarEvent) =>
    a.id === b.id && a.accountId === b.accountId && (a.occurrence === null || a.occurrence === b.occurrence);
  const notSaved = (error: unknown) => {
    console.error(error);
    setNotice(t.eventNotSaved);
  };

  const save = (next: NewCalendarEvent) => {
    if (!api || !editor) {
      return;
    }
    const { event, scope } = editor;
    setEditor(null);
    (event ? api.updateEvent(event, next, scope) : api.createEvent(next)).then(
      () => {
        reload();
        calendarChanged();
      },
      (error) => {
        // Refused: the form comes back as it was filled in, nothing typed is lost.
        setEditor({ draft: draftFrom(next), event, scope });
        notSaved(error);
      },
    );
  };

  /** Gone from the grid at once (the whole series, or the occurrence); back if the server refuses. */
  const remove = (event: CalendarEvent, scope: EventScope) => {
    setOpened(null);
    const gone =
      scope === 'series' ? (e: CalendarEvent) => e.id === event.id && e.accountId === event.accountId : isEvent(event);
    setEvents((list) => list.filter((e) => !gone(e)));
    api?.deleteEvent(event, scope).then(
      () => {
        reload();
        calendarChanged();
      },
      (error) => {
        reload();
        notSaved(error);
      },
    );
  };

  /** The person's answer, shown at once (on every occurrence, for the series); back as it was if the server refuses. */
  const respond = (event: CalendarEvent, status: ParticipationStatus, scope: EventScope) => {
    const concerned =
      scope === 'series' ? (e: CalendarEvent) => e.id === event.id && e.accountId === event.accountId : isEvent(event);
    const answered = (e: CalendarEvent): CalendarEvent =>
      concerned(e) ? { ...e, participants: e.participants.map((p) => (p.key === event.me ? { ...p, status } : p)) } : e;
    setEvents((list) => list.map(answered));
    setOpened((open) => open && answered(open));
    api?.respond(event, status, scope).then(
      () => {
        reload();
        calendarChanged();
      },
      (error) => {
        console.error(error);
        reload();
        // The grid comes back from the server; the open event, as it was before the answer.
        setOpened((open) => (open && open.id === event.id && open.accountId === event.accountId ? event : open));
        setNotice(t.answerNotSent);
      },
    );
  };

  /** An iCalendar file's events added to a calendar: how many, and how many it held already. */
  const importEvents = (calendar: Calendar, file: File) => {
    api?.importEvents(calendar, file).then(
      ({ added, skipped }) => {
        setNotice(t.eventsImported(added, skipped));
        reload();
        calendarChanged();
      },
      (error) => {
        console.error(error);
        setNotice(t.eventsNotImported);
      },
    );
  };

  /** A calendar's events, downloaded as an iCalendar file other apps read. */
  const exportEvents = (calendar: Calendar) => {
    api?.exportEvents(calendar).then(
      (text) => {
        const url = URL.createObjectURL(new Blob([text], { type: 'text/calendar' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `${calendar.name.replace(/[\\/:*?"<>|]+/g, '-') || 'calendar'}.ics`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      },
      (error) => {
        console.error(error);
        setNotice(t.calendarNotExported);
      },
    );
  };

  const calendarOf = (event: CalendarEvent) =>
    calendars?.find((c) => c.id === event.calendarId && c.accountId === event.accountId);

  const step = (direction: 1 | -1) =>
    setDay((d) =>
      view === 'day' ? addDays(d, direction) : view === 'week' ? addDays(d, 7 * direction) : monthOf(d, direction),
    );

  const monday = weekOf(day);
  const title =
    view === 'day'
      ? new Intl.DateTimeFormat(lang, { dateStyle: 'full' }).format(day)
      : view === 'week'
        ? new Intl.DateTimeFormat(lang, { month: 'short', year: 'numeric' }).formatRange(monday, addDays(monday, 6))
        : new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' }).format(day);

  const switcher = (
    <div className="flex items-center gap-0.5">
      <NotificationBell />
      <AppSwitcher current="calendar" onSwitch={onSwitchApp} loadAccount={loadAccount} onOpenAdmin={onOpenAdmin} />
    </div>
  );

  return (
    <div className="bg-sidebar grid h-dvh grid-cols-[var(--sidebar-width)_minmax(0,1fr)] max-lg:grid-cols-[minmax(0,1fr)]">
      <aside
        className={cx(
          'bg-sidebar text-sidebar-fg flex min-h-0 flex-col overflow-y-auto p-3',
          'max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-30 max-lg:w-[272px] max-lg:transition-[translate,visibility] max-lg:duration-200 max-lg:ease-[ease]',
          // Closed on small screens: off screen, and hidden so Tab and screen readers skip it too.
          menuOpen ? 'max-lg:shadow-lg' : 'max-lg:invisible max-lg:-translate-x-full',
        )}
      >
        <div className="mt-1 mb-5 flex items-center justify-between gap-2">
          <Wordmark className="text-sidebar-fg-active h-10 px-2" />
          {switcher}
        </div>
        {writable.length > 0 && (
          <button
            type="button"
            className="btn bg-sidebar-button text-sidebar-button-fg hover:bg-sidebar-button-hover mb-5 h-11 w-full justify-start gap-3 rounded-lg px-4 font-semibold shadow-[0_1px_0_rgb(0_0_0/0.2)]"
            onClick={() => {
              setMenuOpen(false);
              openNewEvent();
            }}
          >
            <Plus size={16} strokeWidth={2} />
            {t.newEvent}
          </button>
        )}
        <MiniMonth
          today={today}
          selected={day}
          week={view === 'week'}
          onPick={(d) => {
            setDay(d);
            setMenuOpen(false);
          }}
        />
        {api && (
          <CalendarList
            calendars={calendars}
            failed={failed}
            onCreate={calendars?.some((c) => c.own) || calendars?.length === 0 ? create : null}
            onChange={change}
            onImport={importEvents}
            onExport={exportEvents}
          />
        )}
      </aside>
      {menuOpen && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={t.closeMenu}
          className="max-lg:bg-backdrop hidden max-lg:fixed max-lg:inset-0 max-lg:z-25 max-lg:block max-lg:cursor-default"
          onClick={() => setMenuOpen(false)}
        />
      )}

      <main className="bg-canvas mt-2 flex min-h-0 flex-col overflow-hidden rounded-tl-xl max-lg:m-0 max-lg:rounded-none">
        <div className="border-line border-b px-4 py-2">
          <SearchField query={query} onChange={setQuery} label={t.searchEvents} />
        </div>
        <header className="border-line flex flex-wrap items-center gap-2 border-b px-4 py-3">
          <IconButton
            icon={Menu}
            label={t.menu}
            className="hidden max-lg:inline-grid"
            onClick={() => setMenuOpen(true)}
          />
          <div className="hidden max-lg:block">{switcher}</div>
          {writable.length > 0 && (
            <IconButton icon={Plus} label={t.newEvent} className="hidden max-lg:inline-grid" onClick={openNewEvent} />
          )}
          <button type="button" className="btn btn-secondary h-8" onClick={() => setDay(today)}>
            {t.today}
          </button>
          <IconButton
            icon={ChevronLeft}
            label={{ day: t.previousDay, week: t.previousWeek, month: t.previousMonth }[view]}
            onClick={() => step(-1)}
          />
          <IconButton
            icon={ChevronRight}
            label={{ day: t.nextDay, week: t.nextWeek, month: t.nextMonth }[view]}
            onClick={() => step(1)}
          />
          <h1 className="mr-auto text-xl font-semibold tracking-[-0.01em] first-letter:uppercase">{title}</h1>
          <ZonePicker zone={zone} onChange={setZone} />
          <fieldset className="ring-line flex rounded-md p-0.5 ring-1">
            <legend className="sr-only">{t.calendarViews}</legend>
            {(['day', 'week', 'month'] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => setView(v)}
                className={cx(
                  'h-7 rounded-[5px] px-3 text-sm transition-colors',
                  view === v ? 'bg-canvas-inset text-fg font-medium' : 'text-fg-muted hover:text-fg',
                )}
              >
                {{ day: t.dayView, week: t.weekView, month: t.monthView }[v]}
              </button>
            ))}
          </fieldset>
        </header>

        {term ? (
          <section aria-label={t.searchResults} className="min-h-0 flex-1 overflow-y-auto p-4">
            {!api || failed || (found?.term === term && found.failed) ? (
              <p role="alert">{t.eventsUnavailable}</p>
            ) : found?.term !== term ? (
              <p role="status">{t.searchingEvents}</p>
            ) : found.events.length ? (
              found.events.map((event) => (
                <button
                  type="button"
                  className="border-line hover:bg-hover flex w-full flex-wrap justify-between gap-2 border-b p-3 text-left"
                  key={eventKey(event)}
                  onClick={() => setOpened(event)}
                >
                  <strong>{event.title}</strong>
                  <time>{event.allDay ? event.start : formatFull(event.start)}</time>
                </button>
              ))
            ) : (
              <p>{t.noResults(term)}</p>
            )}
          </section>
        ) : view !== 'month' ? (
          <WeekView
            key={view === 'day' ? isoDate(day) : isoDate(weekOf(day))}
            days={view === 'day' ? [day] : daysOfWeek(day)}
            now={now}
            zone={zone}
            events={visibleEvents}
            colorOf={eventColor}
            onCreateAt={(d, hour) => writable.length > 0 && newEventAt(d, hour)}
            onOpen={setOpened}
          />
        ) : (
          <MonthView
            day={day}
            today={today}
            zone={zone}
            events={visibleEvents}
            colorOf={eventColor}
            onOpen={setOpened}
            onOpenDay={(d) => {
              setDay(d);
              setView('day');
            }}
          />
        )}
      </main>
      {opened && (
        <EventDetails
          event={opened}
          calendar={calendarOf(opened)}
          zone={zone}
          onEdit={(scope) => {
            setOpened(null);
            setEditor({ draft: draftOf(opened, zone, scope), event: opened, scope });
          }}
          onDelete={(scope) => remove(opened, scope)}
          onRespond={(status, scope) => respond(opened, status, scope)}
          onClose={() => setOpened(null)}
        />
      )}
      {editor && (
        <EventDialog
          // An event stays in its account: the server moves none across.
          calendars={editor.event ? writable.filter((c) => c.accountId === editor.event?.accountId) : writable}
          initial={editor.draft}
          editing={editor.event !== null}
          repeatable={!(editor.event?.occurrence && editor.scope === 'occurrence')}
          zone={zone}
          contacts={contacts}
          onSave={save}
          onClose={() => setEditor(null)}
        />
      )}
      {notice && <Toast text={notice} onDismiss={dismiss} />}
    </div>
  );
}

/** Events shown in a day of the month; more are counted. */
const MONTH_CELL_EVENTS = 3;

interface MonthProps {
  day: Date;
  today: Date;
  zone: string;
  events: CalendarEvent[];
  colorOf: (event: CalendarEvent) => string;
  onOpen: (event: CalendarEvent) => void;
  onOpenDay: (day: Date) => void;
}

function MonthView({ day, today, zone, events, colorOf: eventColor, onOpen, onOpenDay }: MonthProps) {
  const { t, lang } = useI18n();
  const time = new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', timeZone: zone });
  const weeks = weeksOf(day);
  const title = new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' }).format(day);
  const weekday = new Intl.DateTimeFormat(lang, { weekday: 'short' });
  const fullDate = new Intl.DateTimeFormat(lang, { dateStyle: 'full' });

  return (
    <table className="grid min-h-0 flex-1 grid-rows-[auto_1fr] text-sm">
      <caption className="sr-only">{title}</caption>
      <thead className="border-line grid grid-cols-7 border-b">
        <tr className="contents">
          {weeks[0].map((d) => (
            <th key={d.getDay()} scope="col" className="text-fg-muted px-2 py-1.5 text-left text-xs font-medium">
              {weekday.format(d)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="grid auto-rows-fr">
        {weeks.map((week) => (
          <tr key={isoDate(week[0])} className="border-line grid grid-cols-7 border-b last:border-b-0">
            {week.map((d) => {
              const isToday = sameDay(d, today);
              return (
                <td
                  key={isoDate(d)}
                  aria-current={isToday ? 'date' : undefined}
                  className={cx(
                    'border-line border-r p-1.5 align-top last:border-r-0',
                    !sameMonth(d, day) && 'bg-canvas-muted text-fg-muted',
                  )}
                >
                  <button
                    type="button"
                    onClick={() => onOpenDay(d)}
                    className={cx(
                      'grid size-7 place-items-center rounded-full text-[13px] tabular-nums transition-colors',
                      isToday ? 'bg-primary text-on-primary font-semibold' : 'hover:bg-hover',
                    )}
                  >
                    <time dateTime={isoDate(d)} aria-hidden="true">
                      {d.getDate()}
                    </time>
                    <span className="sr-only">{fullDate.format(d)}</span>
                  </button>
                  <DayEvents
                    events={[...allDayOn(events, d), ...timedOn(events, d, zone)]}
                    colorOf={eventColor}
                    time={(e) => (e.allDay ? undefined : time.format(new Date(e.start)))}
                    onOpen={onOpen}
                    more={t.moreEvents}
                    onMore={() => onOpenDay(d)}
                  />
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function DayEvents({
  events,
  colorOf: eventColor,
  time,
  more,
  onOpen,
  onMore,
}: {
  events: CalendarEvent[];
  colorOf: (event: CalendarEvent) => string;
  time: (event: CalendarEvent) => string | undefined;
  more: (n: number) => string;
  onOpen: (event: CalendarEvent) => void;
  /** The day shown whole, where those counted are. */
  onMore: () => void;
}) {
  if (events.length === 0) {
    return null;
  }
  const hidden = events.length > MONTH_CELL_EVENTS ? events.length - (MONTH_CELL_EVENTS - 1) : 0;
  return (
    <ul className="mt-1 flex flex-col gap-0.5">
      {events.slice(0, hidden ? MONTH_CELL_EVENTS - 1 : MONTH_CELL_EVENTS).map((e) => (
        <li key={eventKey(e)}>
          <EventChip event={e} color={eventColor(e)} time={time(e)} onOpen={onOpen} />
        </li>
      ))}
      {hidden > 0 && (
        <li>
          <button
            type="button"
            onClick={onMore}
            className="text-fg-muted hover:text-fg hover:bg-hover w-full rounded px-1.5 text-left text-xs"
          >
            {more(hidden)}
          </button>
        </li>
      )}
    </ul>
  );
}

const keyOf = (calendar: Calendar) => `${calendar.accountId}/${calendar.id}`;
