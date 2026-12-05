import { useCallback, useEffect, useMemo, useState } from 'react';
import { AppState, BackHandler, Pressable, Text, View } from 'react-native';
import { locale, t } from '../i18n';
import type { Address } from '../mail/compose';
import { loadPreferences, onPreferencesChange } from '../settings/prefs';
import type { Session } from '../shared/auth';
import { themed } from '../shared/theme';
import { errorText, Icon, IconButton, type IconName, Loading, type Notice, Toast, useLoad } from '../shared/ui';
import { type CalendarSource, connectCalendar, type Scope } from './calendar';
import { DayView } from './DayView';
import { addDays, isoDate, monthOf, sameDay, sameMonth, weekOf, weeksOf } from './dates';
import { draftOf, EventFormView, newDraft } from './EventForm';
import { EventView } from './EventView';
import { FullMonthView } from './FullMonthView';
import { MonthView } from './MonthView';
import { capitalized } from './parts';
import { c, cs } from './theme';
import type { Calendar, CalendarEvent } from './types';
import { WeekView } from './WeekView';
import { chooseZone, shownAt, shownNow, shownZone } from './zone';

type ViewId = 'month' | 'week' | 'list' | 'day';
const VIEWS: { id: ViewId; icon: IconName; label: () => string }[] = [
  { id: 'month', icon: 'grid', label: () => t.viewMonth },
  { id: 'week', icon: 'columns', label: () => t.viewWeek },
  { id: 'list', icon: 'list', label: () => t.viewList },
  { id: 'day', icon: 'square', label: () => t.viewDay },
];

const monthTitle = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' });
const shortDay = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' });
const weekdayLong = new Intl.DateTimeFormat(locale, { weekday: 'long' });
const dayMonthYear = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'long', year: 'numeric' });

/** What the header says of the period shown. */
function titleOf(view: ViewId, day: Date) {
  if (view === 'month' || view === 'list') {
    return capitalized(monthTitle.format(day));
  }
  if (view === 'week') {
    const first = weekOf(day);
    const last = addDays(first, 6);
    return sameMonth(first, last)
      ? capitalized(monthTitle.format(first))
      : `${shortDay.format(first)} – ${shortDay.format(last)}`;
  }
  return capitalized(dayMonthYear.format(day));
}

/**
 * The days whose events are read: the month's grid around the day shown, and the week it is in,
 * with the day after for the day view's look ahead.
 */
function rangeOf(day: Date) {
  const weeks = weeksOf(monthOf(day));
  const from = new Date(Math.min(weeks[0][0].getTime(), weekOf(day).getTime()));
  const gridEnd = addDays(weeks[weeks.length - 1][6], 1);
  const to = new Date(Math.max(gridEnd.getTime(), addDays(weekOf(day), 8).getTime()));
  return { from, to };
}

export function CalendarScreen({ session }: { session: Session }) {
  const load = useCallback(() => connectCalendar(session), [session]);
  const source = useLoad(load);
  if (!source.value) {
    return <Loading {...source} />;
  }
  if (!source.value.hasCalendars) {
    return (
      <View style={[cs.screen, { alignItems: 'center', justifyContent: 'center', gap: 10 }]}>
        <Icon name="calendar" size={32} color={c.accentText} />
        <Text style={cs.cardMeta}>{t.noCalendar}</Text>
      </View>
    );
  }
  return <Agenda source={source.value} />;
}

function Agenda({ source }: { source: CalendarSource }) {
  const [view, setView] = useState<ViewId>('month');
  // The zone the times are shown in: none until the settings are read, then whenever it changes.
  const [zone, setZone] = useState<string | null>(null);
  const [day, setDay] = useState(() => startOfDay(shownNow()));
  // The view and the zone chosen in the settings, once read; the zone again when it changes.
  useEffect(() => {
    const apply = (timeZone: string | null) => {
      chooseZone(timeZone);
      setZone(shownZone());
    };
    void loadPreferences().then((prefs) => {
      setView(prefs.calendarView);
      apply(prefs.timeZone);
      setDay(startOfDay(shownNow()));
    });
    return onPreferencesChange((prefs) => apply(prefs.timeZone));
  }, []);
  const [events, setEvents] = useState<CalendarEvent[] | null>(null);
  const [calendars, setCalendars] = useState<Calendar[]>([]);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState<CalendarEvent | null>(null);
  // The form open: a new event at a time, or one changed (the occurrence alone, or the whole series).
  const [editing, setEditing] = useState<{ event: CalendarEvent | null; scope: Scope; start: Date } | null>(null);
  const [contacts, setContacts] = useState<Address[]>([]);
  useEffect(() => {
    if (editing) {
      source.directory().then(setContacts, () => undefined);
    }
  }, [editing, source]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const dismiss = useCallback(() => setNotice(null), []);
  const refresh = useCallback(() => setAttempt((n) => n + 1), []);

  const { from, to } = rangeOf(day);
  const rangeKey = `${isoDate(from)}/${isoDate(to)}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the range's key stands for `from` and `to`; attempt is the retry.
  useEffect(() => {
    if (!zone) {
      return;
    }
    let active = true;
    setError('');
    Promise.all([source.occurrences(isoDate(from), isoDate(to)), source.calendars()])
      .then(([list, all]) => {
        if (!active) {
          return;
        }
        setEvents(list);
        setCalendars(all);
        // An event open stays open, as it is now.
        setOpen((current) =>
          current ? (list.find((e) => e.id === current.id && e.occurrence === current.occurrence) ?? current) : null,
        );
      })
      .catch((e) => active && setError(errorText(e)));
    return () => {
      active = false;
    };
  }, [source, rangeKey, attempt, zone]);

  // Changes made elsewhere (an invitation arriving, an answer from another device) show at once.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 400);
    };
    let stop = source.watch(changed);
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        stop();
        stop = source.watch(changed);
        changed();
      } else if (state === 'background') {
        stop();
        stop = () => undefined;
      }
    });
    return () => {
      clearTimeout(timer);
      stop();
      sub.remove();
    };
  }, [source, refresh]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setOpen(null);
      return true;
    });
    return () => sub.remove();
  }, [open]);

  const byCalendar = useMemo(() => new Map(calendars.map((cal) => [`${cal.accountId}/${cal.id}`, cal])), [calendars]);
  const calendarOf = useCallback((e: CalendarEvent) => byCalendar.get(`${e.accountId}/${e.calendarId}`), [byCalendar]);
  const own = calendars.filter((cal) => cal.own);

  if (editing) {
    const e = editing.event;
    const whole = !e || editing.scope === 'series';
    const current = e ? (calendarOf(e) ?? null) : null;
    return (
      <EventFormView
        title={!e ? t.newEvent : whole ? t.editEvent : t.editOccurrence}
        initial={e ? draftOf(e, whole, current) : newDraft(editing.start, own[0] ?? null)}
        calendars={own}
        contacts={contacts}
        occurrence={!!e && !whole}
        floating={!!e && !e.allDay && !e.seriesZone}
        close={() => setEditing(null)}
        save={async (form, calendar) => {
          if (e) {
            await source.update(e, form, editing.scope, calendar);
          } else {
            await source.create(calendar, form);
          }
          setEditing(null);
          setOpen(null);
          setNotice({ text: e ? t.eventChanged : t.eventCreated });
          refresh();
        }}
      />
    );
  }

  if (open) {
    return (
      <View style={{ flex: 1 }}>
        <EventView
          event={open}
          calendar={calendarOf(open)}
          source={source}
          back={() => setOpen(null)}
          answered={(text) => {
            setNotice({ text });
            refresh();
          }}
          edit={(scope) => setEditing({ event: open, scope, start: shownAt(open.start) })}
          removed={(text) => {
            setOpen(null);
            setNotice({ text });
            refresh();
          }}
        />
        <Toast notice={notice} dismiss={dismiss} />
      </View>
    );
  }

  const today = shownNow();
  const step = (direction: -1 | 1) => () =>
    setDay((d) =>
      view === 'month' || view === 'list'
        ? new Date(d.getFullYear(), d.getMonth() + direction, Math.min(d.getDate(), 28))
        : addDays(d, direction * (view === 'week' ? 7 : 1)),
    );
  const showDay = (d: Date) => {
    setDay(d);
    setView('day');
  };
  const list = events ?? [];

  return (
    <View style={cs.screen}>
      <View style={cs.header}>
        <View style={cs.headerRow}>
          <View style={{ flex: 1 }}>
            {view === 'day' && (
              <Text style={[cs.overline, !sameDay(day, today) && { color: c.muted }]}>
                {sameDay(day, today) ? t.today : weekdayLong.format(day)}
              </Text>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t.viewMonth}
              onPress={() => setView('month')}
              disabled={view === 'month'}
              style={[cs.headerRow, { alignSelf: 'flex-start' }]}
            >
              <Text accessibilityRole="header" numberOfLines={1} style={cs.title}>
                {titleOf(view, day)}
              </Text>
              {view !== 'month' && <Icon name="chevron-down" size={18} color={c.muted} />}
            </Pressable>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t.goToToday}
            onPress={() => setDay(startOfDay(today))}
            style={({ pressed }) => [todayButton, pressed && { opacity: 0.6 }]}
          >
            <Text style={{ fontSize: 13, fontWeight: '700', color: c.ink }}>{today.getDate()}</Text>
          </Pressable>
          <IconButton label={t.previousPeriod} icon="chevron-left" onPress={step(-1)} color={c.ink} />
          <IconButton label={t.nextPeriod} icon="chevron-right" onPress={step(1)} color={c.ink} />
        </View>
        <View accessibilityRole="tablist" accessibilityLabel={t.calendarView} style={cs.segment}>
          {VIEWS.map(({ id, icon, label }) => {
            const on = view === id;
            return (
              <Pressable
                key={id}
                accessibilityRole="tab"
                accessibilityState={{ selected: on }}
                aria-selected={on}
                onPress={() => setView(id)}
                style={[cs.segmentItem, on && cs.segmentActive]}
              >
                <Icon name={icon} size={16} color={on ? c.accent : c.muted} />
                <Text style={[cs.segmentText, on && cs.segmentTextActive]}>{label()}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      {!events ? (
        <Loading error={error} retry={refresh} />
      ) : (
        <View style={{ flex: 1 }}>
          {!!error && <Text style={{ color: c.danger, paddingHorizontal: 18, paddingBottom: 8 }}>{error}</Text>}
          {view === 'month' && (
            <FullMonthView
              month={monthOf(day)}
              events={list}
              calendarOf={calendarOf}
              openDay={showDay}
              previous={step(-1)}
              next={step(1)}
            />
          )}
          {view === 'list' && (
            <MonthView
              month={monthOf(day)}
              selected={day}
              events={list}
              calendarOf={calendarOf}
              select={setDay}
              openDay={showDay}
              openEvent={setOpen}
              previous={step(-1)}
              next={step(1)}
            />
          )}
          {view === 'week' && (
            <WeekView
              days={Array.from({ length: 7 }, (_, i) => addDays(weekOf(day), i))}
              events={list}
              calendarOf={calendarOf}
              openEvent={setOpen}
              openDay={showDay}
              createAt={own.length ? (start) => setEditing({ event: null, scope: 'series', start }) : undefined}
              previous={step(-1)}
              next={step(1)}
            />
          )}
          {view === 'day' && (
            <DayView
              day={day}
              events={list}
              calendarOf={calendarOf}
              openEvent={setOpen}
              select={setDay}
              previous={step(-1)}
              next={step(1)}
            />
          )}
        </View>
      )}
      {own.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t.newEvent}
          onPress={() => setEditing({ event: null, scope: 'series', start: day })}
          style={({ pressed }) => [cs.fab, pressed && { opacity: 0.8 }]}
        >
          <Icon name="plus" size={26} color={c.onAccent} />
        </Pressable>
      )}
      <Toast notice={notice} dismiss={dismiss} />
    </View>
  );
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

const { todayButton } = themed(() => ({
  todayButton: {
    width: 30,
    height: 30,
    borderRadius: 8,
    borderWidth: 1.5,
    borderColor: c.ink,
    alignItems: 'center',
    justifyContent: 'center',
    marginHorizontal: 6,
  },
}));
