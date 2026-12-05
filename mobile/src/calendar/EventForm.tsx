import { type ComponentProps, useEffect, useMemo, useState } from 'react';
import {
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  Switch,
  Text,
  TextInput,
  type TextStyle,
  View,
} from 'react-native';
import { locale, t } from '../i18n';
import { type Address, formatAddress, parseAddresses, sameAddress, suggestContacts } from '../mail/compose';
import { Action, Avatar, errorText, Icon, IconButton, s, violet } from '../shared/ui';
import { deviceZone, type EventForm } from './calendar';
import { addDays, isoDate, monthOf, sameDay, sameMonth, weeksOf } from './dates';
import type { Calendar, CalendarEvent, Repeat } from './types';

/** The fields have no browser focus ring on the web. */
const plain = (Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) as TextStyle;

const pad = (n: number) => String(n).padStart(2, '0');
const timeOf = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dayLabel = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const monthLabel = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' });
const weekdayLabel = new Intl.DateTimeFormat(locale, { weekday: 'narrow' });
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A day ("YYYY-MM-DD") and a time ("HH:mm") as a local Date: the device's own zone. */
const at = (day: string, time = '00:00') => {
  const [y, m, d] = day.split('-').map(Number);
  const [h, min] = time.split(':').map(Number);
  return new Date(y, m - 1, d, h, min);
};

const REPEATS: Repeat[] = ['none', 'daily', 'weekdays', 'weekly', 'monthly', 'yearly'];
/** Reminders the form offers, in minutes before the start. */
const REMINDERS = [0, 5, 10, 15, 30, 60, 120, 1440];

/** What the form shows: the event's times as days and times in the device's zone. */
type Draft = {
  title: string;
  allDay: boolean;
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

/** A new event at the next whole hour of `day` (now, when it is today), for an hour. */
export function newDraft(day: Date, calendar: Calendar | null): Draft {
  const now = new Date();
  const start = sameDay(day, now)
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 1)
    : at(isoDate(day), '09:00');
  const end = new Date(start.getTime() + 3600_000);
  return {
    title: '',
    allDay: false,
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

/** An event as the form edits it: the occurrence alone, or the whole series from its first. */
export function draftOf(e: CalendarEvent, whole: boolean, calendar: Calendar | null): Draft {
  const source = whole && e.series ? e.series : e;
  const start = e.allDay ? at(source.start) : new Date(source.start);
  // Whole days end the day after the last: the form shows the last.
  const end = e.allDay ? addDays(at(source.end), -1) : new Date(source.end);
  return {
    title: source.title,
    allDay: e.allDay,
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
    timeZone: deviceZone(),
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
  /** An event kept in no zone stays so. */
  floating: boolean;
  close: () => void;
  save: (form: EventForm, calendar: Calendar) => Promise<void>;
}) {
  const [d, setD] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<'startDay' | 'endDay' | 'startTime' | 'endTime' | null>(null);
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
    const form = formOf(d, floating);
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

  return (
    <View style={{ flex: 1, backgroundColor: '#fff' }}>
      <View style={[s.between, { backgroundColor: '#f2eefb', paddingHorizontal: 6, paddingVertical: 6 }]}>
        <IconButton label={t.close} icon="x" onPress={close} disabled={busy} />
        <Text accessibilityRole="header" numberOfLines={1} style={[s.bold, { flex: 1, paddingLeft: 4 }]}>
          {title}
        </Text>
        <View style={{ paddingLeft: 6 }}>
          <Action primary icon="check" label={busy ? t.saving : t.save} onPress={() => void submit()} disabled={busy} />
        </View>
      </View>
      {!!error && (
        <Text accessibilityRole="alert" style={[s.error, { paddingHorizontal: 22, paddingTop: 12 }]}>
          {error}
        </Text>
      )}
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 60 }}>
        <View style={s.field}>
          <TextInput
            accessibilityLabel={t.eventTitle}
            placeholder={t.eventTitle}
            placeholderTextColor="#8a8497"
            value={d.title}
            onChangeText={(v) => set('title', v)}
            autoFocus={!initial.title}
            style={[s.fieldInput, { fontSize: 20, fontWeight: '600' }, plain]}
          />
        </View>
        <View style={[s.field, s.between]}>
          <Text style={s.text}>{t.allDay}</Text>
          <Switch
            accessibilityLabel={t.allDay}
            value={d.allDay}
            onValueChange={(v) => set('allDay', v)}
            trackColor={{ true: violet, false: '#d6d0e2' }}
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
        {!occurrence && (
          <Choice
            icon="repeat"
            label={t.repeat}
            value={d.repeat}
            // A rule made elsewhere, which the form cannot say, is kept as it is.
            options={(d.repeat === 'custom' ? [...REPEATS, 'custom' as const] : REPEATS).map((r) => ({
              value: r,
              label: r === 'none' ? t.noRepeat : t.repeats[r],
            }))}
            pick={(r) => set('repeat', r)}
          />
        )}
        <View style={[s.field, { alignItems: 'flex-start' }]}>
          <Icon name="bell" size={18} color="#716a80" />
          <View style={[s.inline, { flex: 1, flexWrap: 'wrap', gap: 6, paddingVertical: 8 }]}>
            {REMINDERS.map((m) => {
              const on = d.reminders.includes(m);
              return (
                <Pressable
                  key={m}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: on }}
                  aria-checked={on}
                  onPress={() =>
                    set(
                      'reminders',
                      on ? d.reminders.filter((r) => r !== m) : [...d.reminders, m].sort((a, b) => a - b),
                    )
                  }
                  style={[s.recipient, { paddingRight: 12 }, on && { backgroundColor: violet }]}
                >
                  <Text style={[s.recipientText, on && s.white]}>{reminderLabel(m)}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
        <View style={s.field}>
          <Icon name="map-pin" size={18} color="#716a80" />
          <TextInput
            accessibilityLabel={t.place}
            placeholder={t.place}
            placeholderTextColor="#8a8497"
            value={d.location}
            onChangeText={(v) => set('location', v)}
            style={[s.fieldInput, plain]}
          />
        </View>
        <Participants list={d.participants} setList={(list) => set('participants', list)} contacts={contacts} />
        {!occurrence && calendars.length > 1 && (
          <Choice
            icon="calendar"
            label={t.calendar}
            value={d.calendar ? `${d.calendar.accountId}/${d.calendar.id}` : ''}
            options={calendars.map((c) => ({ value: `${c.accountId}/${c.id}`, label: c.name }))}
            pick={(key) => set('calendar', calendars.find((c) => `${c.accountId}/${c.id}` === key) ?? null)}
          />
        )}
        <TextInput
          accessibilityLabel={t.notes}
          placeholder={t.notes}
          placeholderTextColor="#8a8497"
          multiline
          value={d.description}
          onChangeText={(v) => set('description', v)}
          style={[s.text, { minHeight: 120, paddingHorizontal: 22, paddingTop: 16, textAlignVertical: 'top' }, plain]}
        />
      </ScrollView>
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
  open: 'day' | 'time' | null;
  toggle: (what: 'Day' | 'Time') => void;
  pickDay: (day: string) => void;
  pickTime: (time: string) => void;
}) {
  return (
    <View>
      <View style={s.field}>
        <Text style={[s.fieldLabel, { width: 64 }]}>{label}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${label}, ${dayLabel.format(at(day))}`}
          accessibilityState={{ expanded: open === 'day' }}
          onPress={() => toggle('Day')}
          style={({ pressed }) => [{ flex: 1, minHeight: 48, justifyContent: 'center' }, pressed && s.pressed]}
        >
          <Text style={[s.text, open === 'day' && { color: violet }]}>{capitalized(dayLabel.format(at(day)))}</Text>
        </Pressable>
        {!allDay && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${label}, ${time}`}
            accessibilityState={{ expanded: open === 'time' }}
            onPress={() => toggle('Time')}
            style={({ pressed }) => [
              { minHeight: 48, justifyContent: 'center', paddingHorizontal: 8 },
              pressed && s.pressed,
            ]}
          >
            <Text style={[s.text, { fontVariant: ['tabular-nums'] }, open === 'time' && { color: violet }]}>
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
  const today = new Date();
  return (
    <View style={{ paddingHorizontal: 14, paddingBottom: 10, borderBottomWidth: 1, borderColor: '#eeebf1' }}>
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
                style={({ pressed }) => [s.pickerDay, isChosen && { backgroundColor: violet }, pressed && s.pressed]}
              >
                {i === 0 && <Text style={[s.time, { fontSize: 11 }]}>{weekdayLabel.format(day)}</Text>}
                <Text
                  style={[
                    s.text,
                    !sameMonth(day, month) && { color: '#b5afc2' },
                    sameDay(day, today) && { color: violet, fontWeight: '700' },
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
              on && { backgroundColor: violet },
            ]}
          >
            <Text style={[s.recipientText, { fontVariant: ['tabular-nums'] }, on && s.white]}>{time}</Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

/** One choice among a few, shown as chips. */
function Choice<T extends string>({
  icon,
  label,
  value,
  options,
  pick,
}: {
  icon: ComponentProps<typeof Icon>['name'];
  label: string;
  value: T;
  options: { value: T; label: string }[];
  pick: (value: T) => void;
}) {
  return (
    <View accessibilityLabel={label} style={[s.field, { alignItems: 'flex-start' }]}>
      <View style={{ paddingTop: 14 }}>
        <Icon name={icon} size={18} color="#716a80" />
      </View>
      <View style={[s.inline, { flex: 1, flexWrap: 'wrap', gap: 6, paddingVertical: 8 }]}>
        {options.map((o) => {
          const on = o.value === value;
          return (
            <Pressable
              key={o.value}
              accessibilityRole="radio"
              accessibilityState={{ selected: on }}
              aria-checked={on}
              onPress={() => pick(o.value)}
              style={[s.recipient, { paddingRight: 12 }, on && { backgroundColor: violet }]}
            >
              <Text style={[s.recipientText, on && s.white]}>{o.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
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
          <Icon name="users" size={18} color="#716a80" />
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
              <Icon name="x" size={14} color="#5d5670" />
            </Pressable>
          ))}
          <TextInput
            accessibilityLabel={t.participants}
            placeholder={list.length ? '' : t.participants}
            placeholderTextColor="#8a8497"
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
