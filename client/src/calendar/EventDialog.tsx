import {
  AlignJustify,
  AlignLeft,
  Bell,
  CalendarDays,
  Clock,
  type LucideIcon,
  MapPin,
  Plus,
  Repeat as RepeatIcon,
  Users,
  X,
} from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { RecipientField } from '../components/RecipientField';
import { isValidEmail, parseAddresses } from '../contacts';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { EventScope } from '../mail/source';
import type { Calendar, CalendarEvent, Contact, NewCalendarEvent, Repeat } from '../types';
import { colorOf } from './colors';
import { addDays, isoDate } from './dates';
import { RuleEditor } from './RuleEditor';
import { type CustomRule, customFor } from './recurrence';
import { defaultReminders, REMINDER_CHOICES, reminderLabel } from './reminders';
import { describeRule } from './ruleText';
import { ZonePicker } from './ZonePicker';
import { deviceZone, offsetOf, wallClock, wallMinutes } from './zone';

/** The form's fields; for a whole day, `endDate` is the last day (the event ends the day after). */
export interface EventDraft {
  title: string;
  calendarKey: string;
  allDay: boolean;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  location: string;
  description: string;
  repeat: Repeat;
  /** Of a custom repeat, its rule; null when the form cannot say it (kept as it is). */
  rule: CustomRule | null;
  /** The zone its times are typed in, and kept in. */
  timeZone: string;
  /** Kept in no zone (made so by another app): it stays so unless another zone is chosen. */
  floating?: boolean;
  /** Minutes before the start. */
  reminders: number[];
  /** Invited, the person (organizing) aside. */
  participants: Contact[];
}

/** The form as it was filled in, from what it gave: shown again when the server refused it. */
export function draftFrom(next: NewCalendarEvent): EventDraft {
  const [startDate, startTime = '09:00'] = next.start.split('T');
  const [endDay, endTime = '10:00'] = next.end.split('T');
  return {
    title: next.title,
    calendarKey: keyOf(next.calendar),
    allDay: next.allDay,
    startDate,
    startTime,
    // A whole day's end is the day after it; the form shows the last day.
    endDate: next.allDay ? isoDate(addDays(new Date(`${endDay}T00:00`), -1)) : endDay,
    endTime,
    location: next.location,
    description: next.description,
    repeat: next.repeat,
    rule: next.rule,
    timeZone: next.timeZone,
    floating: next.floating,
    reminders: next.reminders,
    participants: next.participants,
  };
}

interface Props {
  /** The calendars an event may go in. */
  calendars: Calendar[];
  initial: EventDraft;
  /** Changing an event, rather than making one. */
  editing: boolean;
  /**
   * False for one occurrence of a repeating event: it follows its series' rule, and stays in its
   * calendar, timed or whole-day like the series (an occurrence keeps neither change of its own).
   */
  repeatable: boolean;
  zone: string;
  /** Who to suggest as participants. */
  contacts: Contact[];
  onSave: (event: NewCalendarEvent) => void;
  onClose: () => void;
}

const FIELD =
  'border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis h-[38px] rounded-md border px-3';
const pad = (n: number) => String(n).padStart(2, '0');
/** Past these, more reminders are noise. */
const MAX_REMINDERS = 5;

/** A new event at an hour of a day, in the first calendar offered. */
export function draftAt(calendars: Calendar[], day: Date, hour: number, zone: string): EventDraft {
  return {
    title: '',
    calendarKey: keyOf(calendars[0]),
    allDay: false,
    startDate: isoDate(day),
    startTime: `${pad(hour)}:00`,
    // An hour long, past midnight from 23:00: the length follows the start when it moves.
    endDate: isoDate(hour === 23 ? addDays(day, 1) : day),
    endTime: `${pad((hour + 1) % 24)}:00`,
    location: '',
    description: '',
    repeat: 'none',
    rule: null,
    timeZone: zone,
    reminders: defaultReminders(false),
    participants: [],
  };
}

/**
 * An event's fields: of this occurrence, or of its series' first; its times in its own zone (a
 * floating one in the zone shown).
 */
export function draftOf(event: CalendarEvent, shownZone: string, scope: EventScope): EventDraft {
  // The whole series: its own fields, not those this occurrence may have changed on its own.
  const source = scope === 'series' && event.series ? event.series : event;
  const zone = event.seriesZone ?? shownZone;
  const common = {
    title: source.title,
    calendarKey: `${event.accountId}/${event.calendarId}`,
    location: source.location,
    description: source.description,
    repeat: event.repeat,
    rule: event.repeat === 'custom' ? event.rule : null,
    timeZone: zone,
    floating: !event.allDay && event.seriesZone === null,
    reminders: source.reminders,
    participants: source.participants.filter((p) => !p.organizer).map(({ name, email }) => ({ name, email })),
  };
  if (event.allDay) {
    const last = isoDate(addDays(new Date(`${source.end}T00:00`), -1));
    return { ...common, allDay: true, startDate: source.start, startTime: '09:00', endDate: last, endTime: '10:00' };
  }
  const start = wallClock(new Date(source.start), zone);
  const end = wallClock(new Date(source.end), zone);
  const time = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return {
    ...common,
    allDay: false,
    startDate: isoDate(start),
    startTime: time(start),
    endDate: isoDate(end),
    endTime: time(end),
  };
}

/** An event made or changed: what, when, where, in which calendar. */
export function EventDialog({
  calendars,
  initial,
  editing,
  repeatable,
  zone: shownZone,
  contacts,
  onSave,
  onClose,
}: Props) {
  const { t, lang } = useI18n();
  const errorId = useId();
  const heading = editing ? t.editEvent : t.newEvent;
  const [title, setTitle] = useState(initial.title);
  const [calendarKey, setCalendarKey] = useState(initial.calendarKey);
  const [allDay, setAllDay] = useState(initial.allDay);
  const [startDate, setStartDate] = useState(initial.startDate);
  const [endDate, setEndDate] = useState(initial.endDate);
  const [startTime, setStartTime] = useState(initial.startTime);
  const [endTime, setEndTime] = useState(initial.endTime);
  const [location, setLocation] = useState(initial.location);
  const [description, setDescription] = useState(initial.description);
  const [repeat, setRepeat] = useState<Repeat>(initial.repeat);
  const [rule, setRule] = useState<CustomRule | null>(initial.rule);
  /** Made elsewhere, beyond what the form says: kept as it is, unless another repeat is chosen. */
  const keptAsIs = initial.repeat === 'custom' && initial.rule === null;
  // The first occurrence's day, its wall-clock date read in UTC.
  const base = new Date(`${startDate || isoDate(new Date())}T00:00:00Z`);
  const ruleInvalid = repeat === 'custom' && rule?.end.kind === 'until' && rule.end.date < startDate;
  const chooseRepeat = (next: Repeat) => {
    setRepeat(next);
    if (next === 'custom' && !rule && !keptAsIs) {
      setRule(customFor(base));
    }
  };
  const [zone, setZone] = useState(initial.timeZone);
  const [floating, setFloating] = useState(initial.floating ?? false);
  const [reminders, setReminders] = useState(initial.reminders);
  const [participants, setParticipants] = useState(initial.participants);
  /** An address typed, not yet a chip: it counts when the event is saved. */
  const [typed, setTyped] = useState('');
  const invited = [...participants, ...(typed.trim() ? parseAddresses(typed, contacts) : [])];
  const badAddress = invited.some((c) => !isValidEmail(c.email));
  /** The zone is offered when asked for, or from the start when it is not the one the calendar shows. */
  const [zoneShown, setZoneShown] = useState(initial.timeZone !== shownZone);

  const start = allDay ? startDate : `${startDate}T${startTime}`;
  // Typed as the last day; stored as the day after it.
  const end = allDay ? isoDate(addDays(new Date(`${endDate}T00:00`), 1)) : `${endDate}T${endTime}`;
  // A time cleared reads as no time at all (NaN), which no comparison passes: refused too.
  const backwards = !startDate || !endDate || !(wallMinutes(end) > wallMinutes(start));
  const calendar = calendars.find((c) => keyOf(c) === calendarKey);

  /** Moving the start carries the end along: the event keeps its length. */
  const moveStart = (date: string, time: string) => {
    if (date && startDate) {
      if (allDay) {
        const shift = (wallMinutes(date) - wallMinutes(startDate)) / 1440;
        setEndDate(isoDate(addDays(new Date(`${endDate}T00:00`), shift)));
      } else {
        const length = wallMinutes(`${endDate}T${endTime}`) - wallMinutes(`${startDate}T${startTime}`);
        if (time && length > 0) {
          // Wall-clock minutes read back as UTC: no zone in the arithmetic.
          const moved = new Date((wallMinutes(`${date}T${time}`) + length) * 60_000).toISOString();
          setEndDate(moved.slice(0, 10));
          setEndTime(moved.slice(11, 16));
        }
      }
    }
    setStartDate(date);
    setStartTime(time);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim() || backwards || ruleInvalid || badAddress || !calendar) {
      return;
    }
    // Asked while the person acts: browsers refuse the question otherwise.
    if (reminders.length > 0 && 'Notification' in window && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
    onSave({
      calendar,
      title: title.trim(),
      allDay,
      start,
      end,
      timeZone: zone,
      floating: floating && !allDay,
      location: location.trim(),
      description: description.trim(),
      repeat,
      rule: repeat === 'custom' ? rule : null,
      participants: invited,
      reminders: [...new Set(reminders)].sort((a, b) => a - b),
    });
  };

  /** A whole day's reminders are times of day, not lengths before: switching starts over from the defaults. */
  const changeAllDay = (next: boolean) => {
    setAllDay(next);
    setReminders(defaultReminders(next));
  };
  const choices = REMINDER_CHOICES[allDay ? 'allDay' : 'timed'];
  /** A reminder's choices: those offered and its own, less those the other reminders took. */
  const choicesFor = (i: number) =>
    [...new Set([...choices, reminders[i]])]
      .filter((m) => m === reminders[i] || !reminders.includes(m))
      .sort((a, b) => a - b);
  const addReminder = () => {
    const free = choices.filter((m) => !reminders.includes(m));
    const next = free.find((m) => m >= (allDay ? 900 : 30)) ?? free[0];
    if (next !== undefined) {
      setReminders([...reminders, next]);
    }
  };
  const blocked = reminders.length > 0 && 'Notification' in window && Notification.permission === 'denied';

  const repeatChoices = (date: string): [Repeat, string][] => {
    const day = date ? new Date(`${date}T00:00`) : new Date();
    const weekday = new Intl.DateTimeFormat(lang, { weekday: 'long' }).format(day);
    const dayMonth = new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'long' }).format(day);
    const choices: [Repeat, string][] = [
      ['none', t.repeatNone],
      ['daily', t.repeatDaily],
      ['weekdays', t.repeatWeekdays],
      ['weekly', t.repeatWeekly(weekday)],
      ['monthly', t.repeatMonthly(day.getDate())],
      ['yearly', t.repeatYearly(dayMonth)],
    ];
    const custom = rule ? describeRule(t, lang, rule, base) : keptAsIs ? t.repeatCustom : t.repeatCustomize;
    return [...choices, ['custom', custom]];
  };

  /** A row: its icon in the left column, its fields beside. */
  const row = (icon: LucideIcon, children: ReactNode, align: 'center' | 'start' = 'center') => {
    const Icon = icon;
    return (
      <div
        className={cx(
          'grid grid-cols-[20px_minmax(0,1fr)] gap-x-4',
          align === 'center' ? 'items-center' : 'items-start',
        )}
      >
        <Icon
          size={18}
          strokeWidth={1.75}
          aria-hidden="true"
          className={cx('text-fg-muted', align === 'start' && 'mt-2.5')}
        />
        {children}
      </div>
    );
  };

  return (
    <Modal label={heading} onClose={onClose} className="w-[min(520px,calc(100vw-32px))]">
      <ModalHeader title={heading} onClose={onClose} />
      <form className="flex flex-col gap-4 px-6 pb-6" onSubmit={submit}>
        {row(
          AlignLeft,
          <input
            className={`${FIELD} text-base`}
            value={title}
            maxLength={200}
            required
            data-autofocus
            aria-label={t.eventTitle}
            placeholder={t.eventTitlePlaceholder}
            onChange={(e) => setTitle(e.target.value)}
          />,
        )}

        {row(
          Clock,
          <fieldset className="m-0 grid grid-cols-[minmax(0,1fr)_8.5rem] gap-2 border-0 p-0">
            <legend className="sr-only">{t.eventWhen}</legend>
            <input
              type="date"
              className={cx(FIELD, allDay && 'col-span-2')}
              aria-label={t.eventStartDate}
              value={startDate}
              required
              onChange={(e) => moveStart(e.target.value, startTime)}
            />
            {!allDay && (
              <input
                type="time"
                className={FIELD}
                aria-label={t.eventStartTime}
                value={startTime}
                required
                onChange={(e) => moveStart(startDate, e.target.value)}
              />
            )}
            <input
              type="date"
              className={cx(FIELD, allDay && 'col-span-2')}
              aria-label={t.eventEndDate}
              value={endDate}
              required
              aria-invalid={backwards}
              aria-describedby={backwards ? errorId : undefined}
              onChange={(e) => setEndDate(e.target.value)}
            />
            {!allDay && (
              <input
                type="time"
                className={FIELD}
                aria-label={t.eventEndTime}
                value={endTime}
                required
                aria-invalid={backwards}
                aria-describedby={backwards ? errorId : undefined}
                onChange={(e) => setEndTime(e.target.value)}
              />
            )}
            {backwards && (
              <span id={errorId} className="text-fg-danger col-span-2 text-xs">
                {t.eventEndsBeforeStart}
              </span>
            )}
            {!allDay &&
              (zoneShown ? (
                <div className="col-span-2 flex items-center justify-end">
                  <ZonePicker
                    zone={zone}
                    label={t.eventTimeZone}
                    className="border-line-emphasis bg-canvas text-fg flex h-8 items-center gap-1.5 rounded-md border px-2 text-sm"
                    onChange={(next) => {
                      setZone(next ?? deviceZone());
                      setFloating(false);
                    }}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  className="text-fg-accent col-span-2 -mt-1 justify-self-end text-xs hover:underline"
                  onClick={() => setZoneShown(true)}
                >
                  {offsetOf(zone, lang)} • {zone.replaceAll('_', ' ')} · {t.changeTimeZone}
                </button>
              ))}
            <div className="col-span-2 flex flex-wrap items-center justify-between gap-2">
              {repeatable && (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={allDay} onChange={(e) => changeAllDay(e.target.checked)} />
                  {t.allDay}
                </label>
              )}
              {repeatable && (
                <span className="relative flex items-center">
                  <RepeatIcon
                    size={14}
                    aria-hidden="true"
                    className="text-fg-muted pointer-events-none absolute left-2.5"
                  />
                  <select
                    className="border-line-emphasis bg-canvas text-fg h-8 max-w-60 rounded-md border pr-2 pl-8 text-sm"
                    aria-label={t.repeat}
                    value={repeat}
                    onChange={(e) => chooseRepeat(e.target.value as Repeat)}
                  >
                    {repeatChoices(startDate).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </span>
              )}
            </div>
            {repeatable && repeat === 'custom' && rule && (
              <RuleEditor rule={rule} base={base} startDate={startDate} onChange={setRule} />
            )}
          </fieldset>,
        )}

        {row(
          CalendarDays,
          <span className="relative flex items-center">
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-3 size-3 rounded-full"
              style={{ backgroundColor: calendar ? colorOf(calendar) : undefined }}
            />
            <select
              className={`${FIELD} w-full pl-8`}
              aria-label={t.eventCalendar}
              value={calendarKey}
              disabled={!repeatable}
              onChange={(e) => setCalendarKey(e.target.value)}
            >
              {calendars.map((c) => (
                <option key={keyOf(c)} value={keyOf(c)}>
                  {c.name}
                </option>
              ))}
            </select>
          </span>,
        )}

        {/* One occurrence keeps its series' participants. */}
        {repeatable &&
          row(
            Users,
            <RecipientField
              boxed
              label={t.participants}
              value={participants}
              text={typed}
              contacts={contacts}
              placeholder={t.addParticipants}
              onChange={setParticipants}
              onText={setTyped}
            />,
          )}

        {row(
          Bell,
          <fieldset className="m-0 flex flex-col items-start gap-2 border-0 p-0">
            <legend className="sr-only">{t.reminders}</legend>
            {reminders.map((minutes, i) => {
              const label = reminderLabel(t, minutes, allDay);
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: a reminder is its place in the list, its value changes.
                <span key={i} className="flex w-full items-center gap-1">
                  <select
                    className={`${FIELD} min-w-0 flex-1`}
                    aria-label={t.reminderN(i + 1)}
                    value={minutes}
                    onChange={(e) => setReminders(reminders.map((m, j) => (j === i ? Number(e.target.value) : m)))}
                  >
                    {choicesFor(i).map((m) => (
                      <option key={m} value={m}>
                        {reminderLabel(t, m, allDay)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="text-fg-muted hover:bg-canvas-muted hover:text-fg grid size-8 flex-none place-items-center rounded-md"
                    aria-label={t.removeReminder(label)}
                    title={t.removeReminder(label)}
                    onClick={() => setReminders(reminders.filter((_, j) => j !== i))}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
                </span>
              );
            })}
            {reminders.length < Math.min(MAX_REMINDERS, choices.length) && (
              <button
                type="button"
                className="text-fg-accent flex h-8 items-center gap-1.5 text-sm hover:underline"
                onClick={addReminder}
              >
                <Plus size={14} aria-hidden="true" />
                {t.addReminder}
              </button>
            )}
            {blocked && <span className="text-fg-muted text-xs">{t.notificationsBlocked}</span>}
          </fieldset>,
          reminders.length > 0 ? 'start' : 'center',
        )}

        {row(
          MapPin,
          <input
            className={FIELD}
            value={location}
            maxLength={200}
            aria-label={t.eventLocation}
            placeholder={t.eventLocationPlaceholder}
            onChange={(e) => setLocation(e.target.value)}
          />,
        )}

        {row(
          AlignJustify,
          <textarea
            className="border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis min-h-24 rounded-md border px-3 py-2"
            value={description}
            maxLength={5000}
            aria-label={t.eventDescription}
            placeholder={t.eventDescriptionPlaceholder}
            onChange={(e) => setDescription(e.target.value)}
          />,
          'start',
        )}

        <footer className="mt-2 flex justify-between gap-2">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            {t.cancel}
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!title.trim() || backwards || ruleInvalid || badAddress || !calendar}
          >
            {editing ? t.saveChanges : t.create}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

const keyOf = (calendar: Calendar | undefined) => (calendar ? `${calendar.accountId}/${calendar.id}` : '');
