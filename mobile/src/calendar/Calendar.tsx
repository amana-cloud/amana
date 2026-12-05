import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, BackHandler, Pressable, RefreshControl, ScrollView, Text, View } from 'react-native';
import { locale, t } from '../i18n';
import type { Address } from '../mail/compose';
import type { Session } from '../shared/auth';
import { Action, errorText, Icon, IconButton, Loading, type Notice, s, Toast, useLoad, violet } from '../shared/ui';
import { type CalendarSource, connectCalendar, type Scope } from './calendar';
import { addDays, isoDate, sameDay, weekOf } from './dates';
import { draftOf, EventFormView, newDraft } from './EventForm';
import type { Calendar, CalendarEvent, ParticipationStatus } from './types';

/** Weeks the agenda shows at first, and adds each time more are asked for. */
const WEEKS = 3;

const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
const dayTitle = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' });
const monthTitle = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' });
const weekdayShort = new Intl.DateTimeFormat(locale, { weekday: 'narrow' });
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A day of the agenda, as a date ("YYYY-MM-DD") in the device's own time. */
const dayKey = (day: Date) => isoDate(day);

/** A whole day's date ("YYYY-MM-DD") as a local midnight. */
const dateOf = (day: string) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d);
};

/** Whether an event takes some of a day: whole days by their dates, others by their instants. */
function onDay(e: CalendarEvent, day: Date) {
  if (e.allDay) {
    return dateOf(e.start) <= day && day < dateOf(e.end);
  }
  const next = addDays(day, 1);
  const start = new Date(e.start);
  const end = new Date(e.end);
  return start < next && (end > day || (end.getTime() === start.getTime() && start >= day));
}

/** When an event is, as a line: "10:00 – 11:00", "Toute la journée", from or until another day. */
function when(e: CalendarEvent, day: Date) {
  if (e.allDay) {
    const last = addDays(dateOf(e.end), -1);
    return sameDay(dateOf(e.start), last) ? t.allDay : t.allDayUntil(dayTitle.format(last));
  }
  const start = new Date(e.start);
  const end = new Date(e.end);
  const from = sameDay(start, day) ? time.format(start) : '';
  const to = sameDay(end, day) || (sameDay(start, day) && end <= addDays(day, 1)) ? time.format(end) : '';
  if (from && to) {
    return `${from} – ${to}`;
  }
  if (from) {
    return t.startsAt(from);
  }
  if (to) {
    return t.endsAt(to);
  }
  return t.allDay;
}

/** The colour a calendar's events are drawn in: its own, or the app's. */
const colorOf = (calendar: Calendar | undefined) => calendar?.color || violet;

export function CalendarScreen({ session }: { session: Session }) {
  const load = useCallback(() => connectCalendar(session), [session]);
  const source = useLoad(load);
  if (!source.value) {
    return <Loading {...source} />;
  }
  if (!source.value.hasCalendars) {
    return (
      <View style={[s.content, { alignItems: 'center', paddingVertical: 60 }]}>
        <Icon name="calendar" size={32} color={violet} />
        <Text style={s.muted}>{t.noCalendar}</Text>
      </View>
    );
  }
  return <Agenda source={source.value} />;
}

function Agenda({ source }: { source: CalendarSource }) {
  const [week, setWeek] = useState(() => weekOf(new Date()));
  const [weeks, setWeeks] = useState(WEEKS);
  const [events, setEvents] = useState<CalendarEvent[] | null>(null);
  const [calendars, setCalendars] = useState<Calendar[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState<CalendarEvent | null>(null);
  // The form open: a new event, or one changed (the occurrence alone, or the whole series).
  const [editing, setEditing] = useState<{ event: CalendarEvent | null; scope: Scope; day: Date } | null>(null);
  const [contacts, setContacts] = useState<Address[]>([]);
  useEffect(() => {
    if (editing) {
      source.directory().then(setContacts, () => undefined);
    }
  }, [editing, source]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const dismiss = useCallback(() => setNotice(null), []);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const positions = useRef(new Map<string, number>());

  const from = week;
  const to = addDays(week, 7 * weeks);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the period (week, weeks) stands for `from` and `to`; attempt is the retry.
  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    Promise.all([source.occurrences(from, to), source.calendars()])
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
      .catch((e) => active && setError(errorText(e)))
      .finally(() => active && setBusy(false));
    return () => {
      active = false;
    };
  }, [source, week.getTime(), weeks, attempt]);

  // Changes made elsewhere (an invitation arriving, an answer from another device) show at once.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setAttempt((n) => n + 1), 400);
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
  }, [source]);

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

  const byCalendar = useMemo(() => new Map(calendars.map((c) => [`${c.accountId}/${c.id}`, c])), [calendars]);
  const calendarOf = (e: CalendarEvent) => byCalendar.get(`${e.accountId}/${e.calendarId}`);
  const today = new Date();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the period (week, weeks) stands for `from` and `to`.
  const days = useMemo(() => {
    const list: { day: Date; events: CalendarEvent[] }[] = [];
    for (let day = from; day < to; day = addDays(day, 1)) {
      const on = (events ?? []).filter((e) => onDay(e, day));
      // Whole days first, then by start.
      on.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start));
      list.push({ day, events: on });
    }
    return list;
  }, [events, week.getTime(), weeks]);

  const own = calendars.filter((c) => c.own);
  if (editing) {
    const e = editing.event;
    const whole = !e || editing.scope === 'series';
    const current = e ? (calendarOf(e) ?? null) : null;
    const leave = () => setEditing(null);
    return (
      <EventFormView
        title={!e ? t.newEvent : whole ? t.editEvent : t.editOccurrence}
        initial={e ? draftOf(e, whole, current) : newDraft(editing.day, own[0] ?? null)}
        calendars={own}
        contacts={contacts}
        occurrence={!!e && !whole}
        floating={!!e && !e.allDay && !e.seriesZone}
        close={leave}
        save={async (form, calendar) => {
          if (e) {
            await source.update(e, form, editing.scope, calendar);
          } else {
            await source.create(calendar, form);
          }
          setEditing(null);
          setOpen(null);
          setNotice({ text: e ? t.eventChanged : t.eventCreated });
          setAttempt((n) => n + 1);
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
            setAttempt((n) => n + 1);
          }}
          edit={(scope) => setEditing({ event: open, scope, day: new Date(open.start) })}
          removed={(text) => {
            setOpen(null);
            setNotice({ text });
            setAttempt((n) => n + 1);
          }}
        />
        <Toast notice={notice} dismiss={dismiss} />
      </View>
    );
  }

  const strip = Array.from({ length: 7 }, (_, i) => addDays(week, i));
  return (
    <View style={{ flex: 1 }}>
      <ScrollView
        ref={scroll}
        contentContainerStyle={{ paddingBottom: 40 }}
        refreshControl={
          <RefreshControl refreshing={busy && !!events} onRefresh={() => setAttempt((n) => n + 1)} tintColor={violet} />
        }
      >
        <View style={s.masthead}>
          <View style={s.between}>
            <Text accessibilityRole="header" style={[s.title, { flexShrink: 1 }]}>
              {capitalized(monthTitle.format(addDays(week, 3)))}
            </Text>
            <View style={[s.inline, { gap: 0 }]}>
              <IconButton label={t.previousWeek} icon="chevron-left" onPress={() => setWeek(addDays(week, -7))} />
              <IconButton label={t.nextWeek} icon="chevron-right" onPress={() => setWeek(addDays(week, 7))} />
            </View>
          </View>
          <View style={[s.between, { gap: 4 }]}>
            {strip.map((day) => {
              const isToday = sameDay(day, today);
              const busyDay = (events ?? []).some((e) => onDay(e, day));
              return (
                <Pressable
                  key={dayKey(day)}
                  accessibilityRole="button"
                  accessibilityLabel={capitalized(dayTitle.format(day))}
                  onPress={() => {
                    const y = positions.current.get(dayKey(day));
                    if (y !== undefined) {
                      scroll.current?.scrollTo({ y, animated: true });
                    }
                  }}
                  style={({ pressed }) => [s.dayChip, isToday && s.dayChipToday, pressed && s.pressed]}
                >
                  <Text style={[s.dayChipWeekday, isToday && s.white]}>{weekdayShort.format(day)}</Text>
                  <Text style={[s.dayChipDate, isToday && s.white]}>{day.getDate()}</Text>
                  <View style={[s.dayDot, { opacity: busyDay ? 1 : 0 }, isToday && { backgroundColor: '#fff' }]} />
                </Pressable>
              );
            })}
          </View>
          {!sameDay(week, weekOf(today)) && (
            <Action icon="calendar" label={t.today} onPress={() => setWeek(weekOf(today))} />
          )}
        </View>
        {!events ? (
          <Loading error={error} retry={() => setAttempt((n) => n + 1)} />
        ) : (
          <>
            {!!error && <Text style={[s.error, { padding: 16 }]}>{error}</Text>}
            {days.map(({ day, events: on }) => {
              const isToday = sameDay(day, today);
              if (!on.length && !isToday) {
                return null;
              }
              return (
                <View key={dayKey(day)} onLayout={(e) => positions.current.set(dayKey(day), e.nativeEvent.layout.y)}>
                  <Text accessibilityRole="header" style={[s.section, isToday && { color: violet }]}>
                    {isToday ? `${t.today} · ` : ''}
                    {capitalized(dayTitle.format(day))}
                  </Text>
                  {!on.length && (
                    <Text style={[s.muted, { paddingHorizontal: 22, paddingBottom: 8 }]}>{t.nothingPlanned}</Text>
                  )}
                  {on.map((e) => (
                    <EventRow
                      key={`${e.id}/${e.occurrence ?? ''}`}
                      event={e}
                      day={day}
                      calendar={calendarOf(e)}
                      open={() => setOpen(e)}
                    />
                  ))}
                </View>
              );
            })}
            {days.every(({ events: on }) => !on.length) && (
              <View style={[s.content, { alignItems: 'center', paddingVertical: 40 }]}>
                <Icon name="sun" size={28} color={violet} />
                <Text style={s.muted}>{t.emptyWeeks}</Text>
              </View>
            )}
            <View style={s.content}>
              <Action label={t.laterWeeks} onPress={() => setWeeks((n) => n + WEEKS)} disabled={busy} />
            </View>
          </>
        )}
      </ScrollView>
      {own.length > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t.newEvent}
          onPress={() => setEditing({ event: null, scope: 'series', day: sameDay(week, weekOf(today)) ? today : week })}
          style={({ pressed }) => [s.fab, pressed && s.pressed]}
        >
          <Icon name="plus" color="#fff" />
          <Text style={[s.actionText, s.white]}>{t.newEventShort}</Text>
        </Pressable>
      )}
      <Toast notice={notice} dismiss={dismiss} />
    </View>
  );
}

/** The person's own answer to an event someone else organizes, when they were invited. */
const myStatus = (e: CalendarEvent): ParticipationStatus | null =>
  e.me ? (e.participants.find((p) => p.key === e.me)?.status ?? 'needs-action') : null;

function EventRow({
  event: e,
  day,
  calendar,
  open,
}: {
  event: CalendarEvent;
  day: Date;
  calendar: Calendar | undefined;
  open: () => void;
}) {
  const status = myStatus(e);
  const declined = status === 'declined';
  return (
    <Pressable
      accessibilityRole="button"
      onPress={open}
      style={({ pressed }) => [
        s.inline,
        { paddingHorizontal: 22, paddingVertical: 10, alignItems: 'stretch' },
        pressed && s.pressed,
      ]}
    >
      <View
        style={{
          width: 4,
          borderRadius: 2,
          backgroundColor: colorOf(calendar),
          opacity: declined || e.cancelled ? 0.4 : 1,
        }}
      />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={s.time}>{when(e, day)}</Text>
        <Text
          numberOfLines={2}
          style={[
            s.subject,
            { fontWeight: '600' },
            (e.cancelled || declined) && { textDecorationLine: 'line-through', color: '#8a8497' },
          ]}
        >
          {e.title || t.untitled}
        </Text>
        {!!e.location && (
          <Text numberOfLines={1} style={s.snippet}>
            {e.location}
          </Text>
        )}
        {e.cancelled ? (
          <Text style={[s.time, { color: '#a32d43' }]}>{t.cancelledEvent}</Text>
        ) : (
          status === 'needs-action' && (
            <Text style={[s.time, { color: violet, fontWeight: '700' }]}>{t.invitationPending}</Text>
          )
        )}
      </View>
    </Pressable>
  );
}

const STATUS_ICONS: Record<ParticipationStatus, Parameters<typeof Icon>[0]['name']> = {
  accepted: 'check-circle',
  declined: 'x-circle',
  tentative: 'help-circle',
  'needs-action': 'clock',
  delegated: 'share',
};

function EventView({
  event: e,
  calendar,
  source,
  back,
  answered,
  edit,
  removed,
}: {
  event: CalendarEvent;
  calendar: Calendar | undefined;
  source: CalendarSource;
  back: () => void;
  answered: (text: string) => void;
  /** Opens the form: the occurrence alone, or the whole series. */
  edit: (scope: Scope) => void;
  removed: (text: string) => void;
}) {
  const status = myStatus(e);
  const [asking, setAsking] = useState<ParticipationStatus | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [shown, setShown] = useState<ParticipationStatus | null>(status);
  useEffect(() => setShown(status), [status]);

  async function answer(value: ParticipationStatus, scope: Scope) {
    setAsking(null);
    setSending(true);
    setError('');
    const before = shown;
    setShown(value);
    try {
      await source.respond(e, value, scope);
      answered(t.answerSent);
    } catch (err) {
      setShown(before);
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  }
  // Asked before changing or removing an occurrence of a repeating event: it alone, or the series.
  const [scoping, setScoping] = useState<'edit' | 'remove' | null>(null);
  const [confirm, setConfirm] = useState<Scope | null>(null);
  const editable = !e.organizedElsewhere && !!calendar?.own;
  async function remove(scope: Scope) {
    setConfirm(null);
    setSending(true);
    setError('');
    try {
      await source.remove(e, scope);
      removed(scope === 'occurrence' ? t.occurrenceDeleted : t.eventDeleted);
    } catch (err) {
      setError(errorText(err));
      setSending(false);
    }
  }
  const startEdit = () => (e.occurrence ? setScoping('edit') : edit('series'));
  const startRemove = () => (e.occurrence ? setScoping('remove') : setConfirm('series'));
  // An occurrence of a repeating event: answered alone, or with the whole series.
  const choose = (value: ParticipationStatus) => (e.occurrence ? setAsking(value) : void answer(value, 'series'));

  const start = e.allDay ? dateOf(e.start) : new Date(e.start);
  const end = e.allDay ? addDays(dateOf(e.end), -1) : new Date(e.end);
  const dates = e.allDay
    ? sameDay(start, end)
      ? `${capitalized(dayTitle.format(start))} · ${t.allDay}`
      : t.fromTo(capitalized(dayTitle.format(start)), dayTitle.format(end))
    : sameDay(start, end)
      ? `${capitalized(dayTitle.format(start))} · ${time.format(start)} – ${time.format(end)}`
      : t.fromTo(
          `${capitalized(dayTitle.format(start))} ${time.format(start)}`,
          `${dayTitle.format(end)} ${time.format(end)}`,
        );
  const organizer = e.participants.find((p) => p.organizer);
  const others = e.participants.filter((p) => !p.organizer);

  return (
    <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
      <View style={[s.masthead, { paddingTop: 6 }]}>
        <View style={s.between}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t.agenda}
            onPress={back}
            style={[s.inline, { minHeight: 44, alignSelf: 'flex-start' }]}
          >
            <Icon name="arrow-left" size={18} color={violet} />
            <Text style={s.actionText}>{t.agenda}</Text>
          </Pressable>
          <View style={[s.inline, { gap: 0 }]}>
            {editable && !e.cancelled && (
              <IconButton label={t.editEvent} icon="edit-2" onPress={startEdit} disabled={sending} />
            )}
            {calendar?.own && (
              <IconButton label={t.deleteEvent} icon="trash-2" onPress={startRemove} disabled={sending} />
            )}
          </View>
        </View>
        <Text
          selectable
          accessibilityRole="header"
          style={[s.title, { fontSize: 25, lineHeight: 32 }, e.cancelled && { textDecorationLine: 'line-through' }]}
        >
          {e.title || t.untitled}
        </Text>
      </View>
      <View style={[s.content, { gap: 14 }]}>
        {scoping && (
          <View style={[s.reply, { gap: 8 }]}>
            <Text style={s.bold}>{scoping === 'edit' ? t.editWhich : t.deleteWhich}</Text>
            <View style={[s.inline, { flexWrap: 'wrap' }]}>
              {(['occurrence', 'series'] as const).map((scope) => (
                <Action
                  key={scope}
                  primary={scope === 'occurrence'}
                  label={scope === 'occurrence' ? t.thisOccurrence : t.wholeSeries}
                  onPress={() => {
                    setScoping(null);
                    if (scoping === 'edit') {
                      edit(scope);
                    } else {
                      setConfirm(scope);
                    }
                  }}
                />
              ))}
              <Action label={t.cancel} onPress={() => setScoping(null)} />
            </View>
          </View>
        )}
        {confirm && (
          <View style={[s.reply, { gap: 8 }]}>
            <Text style={s.bold}>
              {confirm === 'occurrence'
                ? t.confirmDeleteOccurrence
                : e.participants.length && !e.organizedElsewhere
                  ? t.confirmDeleteInvited
                  : t.confirmDeleteEvent}
            </Text>
            <View style={[s.inline, { flexWrap: 'wrap' }]}>
              <Action danger icon="trash-2" label={t.delete} onPress={() => void remove(confirm)} disabled={sending} />
              <Action label={t.cancel} onPress={() => setConfirm(null)} />
            </View>
          </View>
        )}
        {!!error && !status && <Text style={s.error}>{error}</Text>}
        {e.cancelled && (
          <View accessibilityRole="alert" style={[s.inline, s.warning]}>
            <Icon name="slash" size={16} color="#a32d43" />
            <Text style={[s.error, { flex: 1 }]}>{t.cancelledByOrganizer}</Text>
          </View>
        )}
        <Detail icon="clock" text={dates} />
        {e.repeat !== 'none' && <Detail icon="repeat" text={t.repeats[e.repeat]} />}
        {!!e.location && <Detail icon="map-pin" text={e.location} selectable />}
        {calendar && (
          <View style={[s.inline, { alignItems: 'center' }]}>
            <View
              style={{
                width: 14,
                height: 14,
                borderRadius: 7,
                marginHorizontal: 3,
                backgroundColor: colorOf(calendar),
              }}
            />
            <Text style={s.muted}>{calendar.own ? calendar.name : `${calendar.name} · ${calendar.owner}`}</Text>
          </View>
        )}
        {e.reminders.length > 0 && <Detail icon="bell" text={e.reminders.map(reminderText).join(', ')} />}
        {!!e.description && (
          <Text selectable style={[s.text, { paddingTop: 4 }]}>
            {e.description}
          </Text>
        )}
        {status && !e.cancelled && (
          <View style={[s.reply, { gap: 10 }]}>
            <Text style={s.bold}>{shown === 'needs-action' ? t.areYouComing : t.yourAnswer}</Text>
            <View style={[s.inline, { flexWrap: 'wrap' }]}>
              {(['accepted', 'tentative', 'declined'] as const).map((value) => (
                <Pressable
                  key={value}
                  accessibilityRole="button"
                  accessibilityState={{ selected: shown === value, disabled: sending }}
                  aria-selected={shown === value}
                  disabled={sending}
                  onPress={() => choose(value)}
                  style={({ pressed }) => [s.answer, shown === value && s.answerChosen, pressed && s.pressed]}
                >
                  <Icon name={STATUS_ICONS[value]} size={16} color={shown === value ? '#fff' : violet} />
                  <Text style={[s.actionText, shown === value && s.white]}>{t.answers[value]}</Text>
                </Pressable>
              ))}
            </View>
            {asking && (
              <View style={{ gap: 8 }}>
                <Text style={s.text}>{t.answerFor}</Text>
                <View style={[s.inline, { flexWrap: 'wrap' }]}>
                  <Action primary label={t.thisOccurrence} onPress={() => void answer(asking, 'occurrence')} />
                  <Action label={t.wholeSeries} onPress={() => void answer(asking, 'series')} />
                  <Action label={t.cancel} onPress={() => setAsking(null)} />
                </View>
              </View>
            )}
            {!!error && <Text style={s.error}>{error}</Text>}
          </View>
        )}
        {e.participants.length > 0 && (
          <View style={{ gap: 8 }}>
            <Text style={[s.muted, { fontWeight: '600' }]}>{t.participantsCount(e.participants.length)}</Text>
            {organizer && (
              <Person name={organizer.name} email={organizer.email} note={t.organizer} status={organizer.status} />
            )}
            {others.map((p) => (
              <Person
                key={p.key}
                name={p.name}
                email={p.email}
                status={p.key === e.me && shown ? shown : p.status}
                note={p.key === e.me ? t.you : undefined}
              />
            ))}
          </View>
        )}
      </View>
    </ScrollView>
  );
}

/** "15 min", "1 h", "1 day": a reminder in minutes before the start, as a person says it. */
function reminderText(minutes: number) {
  if (minutes <= 0) {
    return t.reminderAtStart;
  }
  if (minutes % 1440 === 0) {
    return t.reminderDays(minutes / 1440);
  }
  if (minutes % 60 === 0) {
    return t.reminderHours(minutes / 60);
  }
  return t.reminderMinutes(minutes);
}

function Detail({
  icon,
  text,
  selectable,
}: {
  icon: Parameters<typeof Icon>[0]['name'];
  text: string;
  selectable?: boolean;
}) {
  return (
    <View style={[s.inline, { alignItems: 'flex-start' }]}>
      <Icon name={icon} size={18} color="#716a80" />
      <Text selectable={selectable} style={[s.text, { flex: 1 }]}>
        {text}
      </Text>
    </View>
  );
}

function Person({
  name,
  email,
  status,
  note,
}: {
  name: string;
  email: string;
  status: ParticipationStatus;
  note?: string;
}) {
  return (
    <View
      style={[s.inline, { alignItems: 'center' }]}
      accessible
      accessibilityLabel={`${name}, ${t.answers[status]}${note ? `, ${note}` : ''}`}
    >
      <Icon
        name={STATUS_ICONS[status]}
        size={18}
        color={status === 'accepted' ? '#27654e' : status === 'declined' ? '#a32d43' : '#716a80'}
      />
      <View style={{ flex: 1 }}>
        <Text numberOfLines={1} style={s.text}>
          {name}
          {note ? <Text style={s.muted}>{`  ${note}`}</Text> : null}
        </Text>
        {name !== email && (
          <Text numberOfLines={1} style={s.time}>
            {email}
          </Text>
        )}
      </View>
    </View>
  );
}
