import { type ComponentProps, useEffect, useMemo, useState } from 'react';
import {
  BackHandler,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  type TextStyle,
  View,
} from 'react-native';
import { locale, t } from '../i18n';
import { type Address, formatAddress, parseAddresses, sameAddress, suggestContacts } from '../mail/compose';
import { themed } from '../shared/theme';
import { Avatar, errorText, Icon, IconButton, s } from '../shared/ui';
import type { EventForm } from './calendar';
import { addDays, isoDate, monthOf, sameDay, sameMonth, weeksOf } from './dates';
import { calendarLabel } from './parts';
import { c, colorOf, cs } from './theme';
import type { Calendar, CalendarEvent, Repeat } from './types';
import { ZonePicker, zoneLabel } from './ZonePicker';
import { shownNow, shownZone, wallClock } from './zone';

/** The fields have no browser focus ring on the web. */
const plain = (Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) as TextStyle;

const pad = (n: number) => String(n).padStart(2, '0');
const timeOf = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dayLabel = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short' });
const monthLabel = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' });
const weekdayLabel = new Intl.DateTimeFormat(locale, { weekday: 'narrow' });
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A day ("YYYY-MM-DD") and a time ("HH:mm") as a local Date: wall-clock arithmetic, no zone in it. */
const at = (day: string, time = '00:00') => {
  const [y, m, d] = day.split('-').map(Number);
  const [h, min] = time.split(':').map(Number);
  return new Date(y, m - 1, d, h, min);
};

const REPEATS: Repeat[] = ['none', 'daily', 'weekdays', 'weekly', 'monthly', 'yearly'];
/** Reminders the form offers, in minutes before the start. */
const REMINDERS = [0, 5, 10, 15, 30, 60, 120, 1440];

/** What the form shows: the event's times as days and times in its zone. */
type Draft = {
  title: string;
  allDay: boolean;
  /** The zone its times are typed in, and kept in. */
  timeZone: string;
  startDay: string;
  startTime: string;
  endDay: string;
  endTime: string;
  location: string;
  description: string;
  repeat: Repeat;
  reminders: number[];
  participants: Address[];
  calendar: Calendar | null;
};

/**
 * A new event for an hour: at `day`'s time when it has one (an hour touched in the grid), else at the
 * next whole hour when it is today, else at nine.
 */
export function newDraft(day: Date, calendar: Calendar | null): Draft {
  // `day` is of the calendar, in the zone it shows: the event is typed in that zone.
  const now = shownNow();
  const start =
    day.getHours() || day.getMinutes()
      ? day
      : sameDay(day, now)
        ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1)
        : at(isoDate(day), '09:00');
  const end = new Date(start.getTime() + 3600_000);
  return {
    title: '',
    allDay: false,
    timeZone: shownZone(),
    startDay: isoDate(start),
    startTime: timeOf(start),
    endDay: isoDate(end),
    endTime: timeOf(end),
    location: '',
    description: '',
    repeat: 'none',
    reminders: [15],
    participants: [],
    calendar,
  };
}

/**
 * An event as the form edits it: the occurrence alone, or the whole series from its first; its times
 * in its own zone (a floating one in the zone the calendar shows), as the web app's form has them.
 */
export function draftOf(e: CalendarEvent, whole: boolean, calendar: Calendar | null): Draft {
  const source = whole && e.series ? e.series : e;
  const zone = e.seriesZone ?? shownZone();
  const start = e.allDay ? at(source.start) : wallClock(new Date(source.start), zone);
  // Whole days end the day after the last: the form shows the last.
  const end = e.allDay ? addDays(at(source.end), -1) : wallClock(new Date(source.end), zone);
  return {
    title: source.title,
    allDay: e.allDay,
    timeZone: zone,
    startDay: isoDate(start),
    startTime: timeOf(start),
    endDay: isoDate(end),
    endTime: timeOf(end),
    location: source.location,
    description: source.description,
    repeat: e.repeat,
    reminders: source.reminders,
    participants: source.participants.filter((p) => !p.organizer).map((p) => ({ name: p.name, email: p.email })),
    calendar,
  };
}

/** The draft as Amana's server reads a form; a message when it cannot be one. */
function formOf(d: Draft, floating: boolean): EventForm | string {
  if (!d.title.trim()) {
    return t.titleRequired;
  }
  const start = d.allDay ? at(d.startDay) : at(d.startDay, d.startTime);
  const end = d.allDay ? at(d.endDay) : at(d.endDay, d.endTime);
  if (end < start || (!d.allDay && end.getTime() === start.getTime() && d.startDay !== d.endDay)) {
    return t.endBeforeStart;
  }
  return {
    title: d.title.trim(),
    allDay: d.allDay,
    start: d.allDay ? d.startDay : `${d.startDay}T${d.startTime}`,
    end: d.allDay ? isoDate(addDays(end, 1)) : `${d.endDay}T${d.endTime}`,
    timeZone: d.timeZone,
    floating,
    location: d.location.trim(),
    description: d.description,
    repeat: d.repeat,
    rule: null,
    reminders: d.reminders,
    participants: d.participants.map((p) => ({ name: p.name ?? '', email: p.email })),
  };
}

export function EventFormView({
  title,
  initial,
  calendars,
  contacts,
  occurrence,
  floating,
  close,
  save,
}: {
  title: string;
  initial: Draft;
  /** Those an event can be put in: the person's own. */
  calendars: Calendar[];
  /** People to suggest as participants, the most written with first. */
  contacts: Address[];
  /** One occurrence of a series is changed: it keeps the series' repeat and calendar. */
  occurrence: boolean;
  /** An event kept in no zone stays so, unless another zone is chosen. */
  floating: boolean;
  close: () => void;
  save: (form: EventForm, calendar: Calendar) => Promise<void>;
}) {
  const [d, setD] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<'startDay' | 'endDay' | 'startTime' | 'endTime' | null>(null);
  const [sheet, setSheet] = useState<'repeat' | 'reminder' | 'calendar' | 'zone' | null>(null);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setD((current) => ({ ...current, [key]: value }));

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      close();
      return true;
    });
    return () => sub.remove();
  }, [close]);

  /** A start moved keeps the event's length: its end follows. */
  function moveStart(day: string, time: string) {
    const length =
      (d.allDay ? at(d.endDay) : at(d.endDay, d.endTime)).getTime() -
      (d.allDay ? at(d.startDay) : at(d.startDay, d.startTime)).getTime();
    const end = new Date((d.allDay ? at(day) : at(day, time)).getTime() + Math.max(0, length));
    setD((current) => ({
      ...current,
      startDay: day,
      startTime: time,
      endDay: isoDate(end),
      endTime: d.allDay ? current.endTime : timeOf(end),
    }));
  }

  async function submit() {
    const form = formOf(d, floating && d.timeZone === initial.timeZone);
    if (typeof form === 'string') {
      return setError(form);
    }
    if (!d.calendar) {
      return setError(t.noOwnCalendar);
    }
    setBusy(true);
    setError('');
    try {
      await save(form, d.calendar);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const repeatOptions = (d.repeat === 'custom' ? [...REPEATS, 'custom' as const] : REPEATS).map((r) => ({
    value: r,
    label: r === 'none' ? t.noRepeat : t.repeats[r],
  }));
  const calendarKey = (cal: Calendar) => `${cal.accountId}/${cal.id}`;

  return (
    <View style={{ flex: 1, backgroundColor: c.canvas }}>
      <View style={[cs.headerRow, { paddingHorizontal: 8, paddingVertical: 8 }]}>
        <IconButton label={t.close} icon="x" onPress={close} disabled={busy} color={c.ink} />
        <Text accessibilityRole="header" numberOfLines={1} style={[cs.cardTitle, { flex: 1, paddingLeft: 4 }]}>
          {title}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={() => void submit()}
          style={({ pressed }) => [form.save, (pressed || busy) && { opacity: 0.6 }]}
        >
          <Text style={{ color: c.onAccent, fontSize: 15, fontWeight: '700' }}>{busy ? t.saving : t.save}</Text>
        </Pressable>
      </View>
      {!!error && (
        <Text accessibilityRole="alert" style={{ color: c.danger, paddingHorizontal: 22, paddingBottom: 8 }}>
          {error}
        </Text>
      )}
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 14, paddingBottom: 60, gap: 12 }}
      >
        <View style={form.card}>
          <TextInput
            accessibilityLabel={t.eventTitle}
            placeholder={t.addTitle}
            placeholderTextColor={c.faint}
            value={d.title}
            onChangeText={(v) => set('title', v)}
            autoFocus={!initial.title}
            style={[form.title, plain]}
          />
        </View>
        <View style={form.card}>
          <View style={[s.field, s.between, form.row]}>
            <View style={[s.inline, { gap: 14 }]}>
              <Icon name="clock" size={18} color={c.muted} />
              <Text style={form.text}>{t.allDay}</Text>
            </View>
            <Switch
              accessibilityLabel={t.allDay}
              value={d.allDay}
              onValueChange={(v) => set('allDay', v)}
              trackColor={{ true: c.accent, false: c.edge }}
              thumbColor="#fff"
            />
          </View>
          <When
            label={t.starts}
            day={d.startDay}
            time={d.startTime}
            allDay={d.allDay}
            open={open === 'startDay' ? 'day' : open === 'startTime' ? 'time' : null}
            toggle={(what) => setOpen((o) => (o === `start${what}` ? null : (`start${what}` as typeof open)))}
            pickDay={(day) => {
              moveStart(day, d.startTime);
              setOpen(null);
            }}
            pickTime={(time) => {
              moveStart(d.startDay, time);
              setOpen(null);
            }}
          />
          <When
            label={t.ends}
            day={d.endDay}
            time={d.endTime}
            allDay={d.allDay}
            last
            open={open === 'endDay' ? 'day' : open === 'endTime' ? 'time' : null}
            toggle={(what) => setOpen((o) => (o === `end${what}` ? null : (`end${what}` as typeof open)))}
            pickDay={(day) => {
              set('endDay', day);
              setOpen(null);
            }}
            pickTime={(time) => {
              set('endTime', time);
              setOpen(null);
            }}
          />
          {!d.allDay && (
            <View style={form.divided}>
              <OptionRow
                icon="globe"
                label={t.eventTimeZone}
                value={zoneLabel(d.timeZone)}
                onPress={() => setSheet('zone')}
              />
            </View>
          )}
        </View>
        <View style={form.card}>
          {!occurrence && (
            <OptionRow
              icon="repeat"
              label={t.repeat}
              value={repeatOptions.find((o) => o.value === d.repeat)?.label ?? ''}
              onPress={() => setSheet('repeat')}
            />
          )}
          {d.reminders.map((m, i) => (
            <View key={m} style={[s.field, form.row, !occurrence || i > 0 ? form.divided : null]}>
              <Icon name="bell" size={18} color={i === 0 ? c.muted : 'transparent'} />
              <Text style={[form.text, { flex: 1 }]}>{reminderLabel(m)}</Text>
              <IconButton
                label={t.removeReminder(reminderLabel(m))}
                icon="x"
                color={c.muted}
                onPress={() =>
                  set(
                    'reminders',
                    d.reminders.filter((r) => r !== m),
                  )
                }
              />
            </View>
          ))}
          {d.reminders.length < REMINDERS.length && (
            <Pressable
              accessibilityRole="button"
              onPress={() => setSheet('reminder')}
              style={({ pressed }) => [
                s.field,
                form.row,
                (!occurrence || d.reminders.length > 0) && form.divided,
                pressed && s.pressed,
              ]}
            >
              <Icon name="bell" size={18} color={d.reminders.length ? 'transparent' : c.muted} />
              <Text style={[form.text, { color: c.accentText, fontWeight: '600' }]}>{t.addReminder}</Text>
            </Pressable>
          )}
        </View>
        <View style={form.card}>
          <View style={[s.field, form.row]}>
            <Icon name="map-pin" size={18} color={c.muted} />
            <TextInput
              accessibilityLabel={t.place}
              placeholder={t.place}
              placeholderTextColor={c.faint}
              value={d.location}
              onChangeText={(v) => set('location', v)}
              style={[s.fieldInput, plain]}
            />
          </View>
          <View style={form.divided}>
            <Participants list={d.participants} setList={(list) => set('participants', list)} contacts={contacts} />
          </View>
        </View>
        <View style={form.card}>
          {!occurrence && calendars.length > 1 && d.calendar && (
            <OptionRow
              icon="calendar"
              label={t.calendar}
              value={calendarLabel(d.calendar)}
              swatch={colorOf(d.calendar)}
              onPress={() => setSheet('calendar')}
            />
          )}
          <TextInput
            accessibilityLabel={t.notes}
            placeholder={t.notes}
            placeholderTextColor={c.faint}
            multiline
            value={d.description}
            onChangeText={(v) => set('description', v)}
            style={[
              form.text,
              { minHeight: 110, paddingHorizontal: 18, paddingVertical: 14, textAlignVertical: 'top' },
              !occurrence && calendars.length > 1 && form.divided,
              plain,
            ]}
          />
        </View>
      </ScrollView>
      {sheet === 'repeat' && (
        <OptionSheet
          title={t.repeat}
          options={repeatOptions}
          value={d.repeat}
          pick={(r) => set('repeat', r)}
          close={() => setSheet(null)}
        />
      )}
      {sheet === 'reminder' && (
        <OptionSheet
          title={t.addReminder}
          options={REMINDERS.filter((m) => !d.reminders.includes(m)).map((m) => ({
            value: String(m),
            label: reminderLabel(m),
          }))}
          value=""
          pick={(m) =>
            set(
              'reminders',
              [...d.reminders, Number(m)].sort((a, b) => a - b),
            )
          }
          close={() => setSheet(null)}
        />
      )}
      {sheet === 'zone' && (
        <Modal visible animationType="slide" onRequestClose={() => setSheet(null)}>
          <ZonePicker
            title={t.eventTimeZone}
            backLabel={title}
            value={d.timeZone}
            back={() => setSheet(null)}
            pick={(zone) => {
              // The times stay as typed: they are now of this zone, as in Google Calendar.
              if (zone) {
                set('timeZone', zone);
              }
              setSheet(null);
            }}
          />
        </Modal>
      )}
      {sheet === 'calendar' && (
        <OptionSheet
          title={t.calendar}
          options={calendars.map((cal) => ({
            value: calendarKey(cal),
            label: calendarLabel(cal),
            swatch: colorOf(cal),
          }))}
          value={d.calendar ? calendarKey(d.calendar) : ''}
          pick={(key) => set('calendar', calendars.find((cal) => calendarKey(cal) === key) ?? null)}
          close={() => setSheet(null)}
        />
      )}
    </View>
  );
}

/** "15 min", "1 h", "La veille": a reminder as a chip says it. */
function reminderLabel(minutes: number) {
  if (minutes === 0) {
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

/** A start or an end: its day, and its time unless the event takes whole days; each opens its picker. */
function When({
  label,
  day,
  time,
  allDay,
  open,
  toggle,
  pickDay,
  pickTime,
}: {
  label: string;
  day: string;
  time: string;
  allDay: boolean;
  /** The last row of its card. */
  last?: boolean;
  open: 'day' | 'time' | null;
  toggle: (what: 'Day' | 'Time') => void;
  pickDay: (day: string) => void;
  pickTime: (time: string) => void;
}) {
  return (
    <View style={form.divided}>
      <View style={[s.field, form.row]}>
        <Text style={[form.text, { width: 50, color: c.soft }]}>{label}</Text>
        <View style={{ flex: 1 }} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${label}, ${dayLabel.format(at(day))}`}
          accessibilityState={{ expanded: open === 'day' }}
          onPress={() => toggle('Day')}
          style={({ pressed }) => [form.pill, open === 'day' && form.pillOpen, pressed && s.pressed]}
        >
          <Text style={[form.text, open === 'day' && { color: c.accentText }]}>
            {capitalized(dayLabel.format(at(day)))}
          </Text>
        </Pressable>
        {!allDay && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${label}, ${time}`}
            accessibilityState={{ expanded: open === 'time' }}
            onPress={() => toggle('Time')}
            style={({ pressed }) => [form.pill, open === 'time' && form.pillOpen, pressed && s.pressed]}
          >
            <Text style={[form.text, { fontVariant: ['tabular-nums'] }, open === 'time' && { color: c.accentText }]}>
              {time}
            </Text>
          </Pressable>
        )}
      </View>
      {open === 'day' && <MonthPicker value={day} pick={pickDay} />}
      {open === 'time' && <TimePicker value={time} pick={pickTime} />}
    </View>
  );
}

/** A month's days, to pick one; the month changes with the arrows. */
function MonthPicker({ value, pick }: { value: string; pick: (day: string) => void }) {
  const chosen = at(value);
  const [month, setMonth] = useState(monthOf(chosen));
  const today = shownNow();
  return (
    <View style={{ paddingHorizontal: 14, paddingBottom: 10, borderBottomWidth: 1, borderColor: c.line }}>
      <View style={s.between}>
        <IconButton label={t.previousMonth} icon="chevron-left" onPress={() => setMonth(monthOf(month, -1))} />
        <Text style={s.bold}>{capitalized(monthLabel.format(month))}</Text>
        <IconButton label={t.nextMonth} icon="chevron-right" onPress={() => setMonth(monthOf(month, 1))} />
      </View>
      {weeksOf(month).map((week, i) => (
        <View key={week[0].getTime()} style={{ flexDirection: 'row' }}>
          {week.map((day) => {
            const isChosen = sameDay(day, chosen);
            return (
              <Pressable
                key={isoDate(day)}
                accessibilityRole="button"
                accessibilityLabel={dayLabel.format(day)}
                accessibilityState={{ selected: isChosen }}
                onPress={() => pick(isoDate(day))}
                style={({ pressed }) => [s.pickerDay, isChosen && { backgroundColor: c.accent }, pressed && s.pressed]}
              >
                {i === 0 && <Text style={[s.time, { fontSize: 11 }]}>{weekdayLabel.format(day)}</Text>}
                <Text
                  style={[
                    s.text,
                    !sameMonth(day, month) && { color: c.faint },
                    sameDay(day, today) && { color: c.accentText, fontWeight: '700' },
                    isChosen && s.white,
                  ]}
                >
                  {day.getDate()}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ))}
    </View>
  );
}

/** Times of the day by quarter hours, to pick one; the one chosen kept if it is off the quarters. */
function TimePicker({ value, pick }: { value: string; pick: (time: string) => void }) {
  const times = useMemo(() => {
    const list = Array.from({ length: 96 }, (_, i) => `${pad(Math.floor(i / 4))}:${pad((i % 4) * 15)}`);
    return list.includes(value) ? list : [...list, value].sort();
  }, [value]);
  const hour = Number(value.slice(0, 2));
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ gap: 6, paddingHorizontal: 14, paddingBottom: 12 }}
      contentOffset={{ x: Math.max(0, hour * 4 - 2) * 70, y: 0 }}
    >
      {times.map((time) => {
        const on = time === value;
        return (
          <Pressable
            key={time}
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            onPress={() => pick(time)}
            style={[
              s.recipient,
              { width: 64, justifyContent: 'center', paddingRight: 12 },
              on && { backgroundColor: c.accent },
            ]}
          >
            <Text style={[s.recipientText, { fontVariant: ['tabular-nums'] }, on && s.white]}>{time}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/** A choice shown as a row with its value; it opens its options. */
function OptionRow({
  icon,
  label,
  value,
  swatch,
  onPress,
}: {
  icon: ComponentProps<typeof Icon>['name'];
  label: string;
  value: string;
  swatch?: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${value}`}
      onPress={onPress}
      style={({ pressed }) => [s.field, form.row, pressed && s.pressed]}
    >
      <Icon name={icon} size={18} color={c.muted} />
      {swatch && <View style={{ width: 12, height: 12, borderRadius: 4, backgroundColor: swatch }} />}
      <Text style={[form.text, { flex: 1 }]}>{value}</Text>
      <Icon name="chevron-right" size={18} color={c.faint} />
    </Pressable>
  );
}

/** Options in a sheet from the bottom: one is picked, and the sheet closes. */
function OptionSheet<T extends string>({
  title,
  options,
  value,
  pick,
  close,
}: {
  title: string;
  options: { value: T; label: string; swatch?: string }[];
  value: T;
  pick: (value: T) => void;
  close: () => void;
}) {
  return (
    <Modal visible transparent animationType="fade" onRequestClose={close}>
      <View style={s.sheetBackdrop}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={close} />
        <View accessibilityViewIsModal style={[s.sheet, { gap: 4, paddingHorizontal: 8 }]}>
          <Text accessibilityRole="header" style={[cs.cardTitle, { paddingHorizontal: 14, paddingBottom: 8 }]}>
            {title}
          </Text>
          {options.map((o) => {
            const on = o.value === value;
            return (
              <Pressable
                key={o.value}
                accessibilityRole="radio"
                accessibilityState={{ selected: on }}
                aria-checked={on}
                onPress={() => {
                  pick(o.value);
                  close();
                }}
                style={({ pressed }) => [form.option, on && { backgroundColor: c.accentSoft }, pressed && s.pressed]}
              >
                {o.swatch && <View style={{ width: 12, height: 12, borderRadius: 4, backgroundColor: o.swatch }} />}
                <Text style={[form.text, { flex: 1 }, on && { color: c.accentText, fontWeight: '700' }]}>
                  {o.label}
                </Text>
                {on && <Icon name="check" size={18} color={c.accentText} />}
              </Pressable>
            );
          })}
        </View>
      </View>
    </Modal>
  );
}

/** Those invited, as chips; an address typed becomes one at a comma, people known are suggested. */
function Participants({
  list,
  setList,
  contacts,
}: {
  list: Address[];
  setList: (list: Address[]) => void;
  contacts: Address[];
}) {
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const suggestions = focused ? suggestContacts(contacts, text, list) : [];
  const add = (found: Address[]) => setList([...list, ...found.filter((a) => !list.some((b) => sameAddress(a, b)))]);
  function commit(value: string, all = false) {
    const parts = value.split(/[,;\n]/);
    const parsed = parseAddresses((all ? parts : parts.slice(0, -1)).join(','));
    if (parsed.list.length) {
      add(parsed.list);
    }
    setText([...parsed.invalid, all ? '' : parts[parts.length - 1].trimStart()].filter(Boolean).join(', '));
  }
  return (
    <View>
      <View style={[s.field, { alignItems: 'flex-start' }]}>
        <View style={{ paddingTop: 14 }}>
          <Icon name="users" size={18} color={c.subtle} />
        </View>
        <View
          style={{ flex: 1, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, paddingVertical: 6 }}
        >
          {list.map((a) => (
            <Pressable
              key={a.email}
              accessibilityRole="button"
              accessibilityLabel={t.removeRecipient(formatAddress(a))}
              onPress={() => setList(list.filter((b) => !sameAddress(a, b)))}
              style={({ pressed }) => [s.recipient, pressed && s.pressed]}
            >
              <Text numberOfLines={1} style={s.recipientText}>
                {a.name || a.email}
              </Text>
              <Icon name="x" size={14} color={c.subtle} />
            </Pressable>
          ))}
          <TextInput
            accessibilityLabel={t.participants}
            placeholder={list.length ? '' : t.participants}
            placeholderTextColor={c.muted}
            value={text}
            onChangeText={(v) => (/[,;\n]/.test(v) ? commit(v) : setText(v))}
            onSubmitEditing={() => commit(text, true)}
            onFocus={() => setFocused(true)}
            onBlur={() =>
              setTimeout(() => {
                setFocused(false);
                commit(text, true);
              }, 200)
            }
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            inputMode="email"
            blurOnSubmit={false}
            style={[
              s.fieldInput,
              { flexGrow: 1, flexBasis: 60, minWidth: 60, minHeight: 36, paddingVertical: 6 },
              plain,
            ]}
          />
        </View>
      </View>
      {suggestions.length > 0 && (
        <View accessibilityRole="list" style={s.suggestions}>
          {suggestions.map((c) => (
            <Pressable
              key={c.email}
              accessibilityRole="button"
              accessibilityLabel={formatAddress(c)}
              onPress={() => {
                add([c]);
                setText('');
              }}
              style={({ pressed }) => [s.inline, s.suggestion, pressed && s.pressed]}
            >
              <Avatar name={c.name} address={c.email} />
              <View style={{ flex: 1 }}>
                {!!c.name && (
                  <Text numberOfLines={1} style={s.bold}>
                    {c.name}
                  </Text>
                )}
                <Text numberOfLines={1} style={s.muted}>
                  {c.email}
                </Text>
              </View>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

const form = themed(() => ({
  card: {
    backgroundColor: c.card,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
    overflow: 'hidden',
  },
  row: { borderBottomWidth: 0, gap: 14, paddingHorizontal: 18 },
  divided: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.line },
  title: { fontSize: 22, fontWeight: '700', color: c.ink, paddingHorizontal: 18, paddingVertical: 16, minHeight: 64 },
  text: { fontSize: 16, lineHeight: 22, color: c.ink },
  pill: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
    justifyContent: 'center',
    backgroundColor: c.fill,
  },
  pillOpen: { backgroundColor: c.accentSoft },
  save: { minHeight: 40, paddingHorizontal: 18, borderRadius: 20, justifyContent: 'center', backgroundColor: c.accent },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 50,
    paddingHorizontal: 14,
    borderRadius: 12,
  },
}));
