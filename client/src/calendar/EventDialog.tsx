import { AlignJustify, AlignLeft, CalendarDays, Clock, type LucideIcon, MapPin } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { Calendar, CalendarEvent, NewCalendarEvent } from '../types';
import { colorOf } from './colors';
import { addDays, isoDate } from './dates';
import { offsetOf, wallClock, wallMinutes } from './zone';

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
}

interface Props {
  /** The calendars an event may go in. */
  calendars: Calendar[];
  initial: EventDraft;
  /** Changing an event, rather than making one. */
  editing: boolean;
  zone: string;
  onSave: (event: NewCalendarEvent) => void;
  onClose: () => void;
}

const FIELD =
  'border-line-emphasis bg-canvas text-fg focus-visible:border-accent-emphasis h-[38px] rounded-md border px-3';
const pad = (n: number) => String(n).padStart(2, '0');

/** A new event at an hour of a day, in the first calendar offered. */
export function draftAt(calendars: Calendar[], day: Date, hour: number): EventDraft {
  return {
    title: '',
    calendarKey: keyOf(calendars[0]),
    allDay: false,
    startDate: isoDate(day),
    startTime: `${pad(hour)}:00`,
    endDate: isoDate(day),
    endTime: hour === 23 ? '23:59' : `${pad(hour + 1)}:00`,
    location: '',
    description: '',
  };
}

/** An event's fields, its times as the zone shows them. */
export function draftOf(event: CalendarEvent, zone: string): EventDraft {
  const common = {
    title: event.title,
    calendarKey: `${event.accountId}/${event.calendarId}`,
    location: event.location,
    description: event.description,
  };
  if (event.allDay) {
    const last = isoDate(addDays(new Date(`${event.end}T00:00`), -1));
    return { ...common, allDay: true, startDate: event.start, startTime: '09:00', endDate: last, endTime: '10:00' };
  }
  const start = wallClock(new Date(event.start), zone);
  const end = wallClock(new Date(event.end), zone);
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
export function EventDialog({ calendars, initial, editing, zone, onSave, onClose }: Props) {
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

  const start = allDay ? startDate : `${startDate}T${startTime}`;
  // Typed as the last day; stored as the day after it.
  const end = allDay ? isoDate(addDays(new Date(`${endDate}T00:00`), 1)) : `${endDate}T${endTime}`;
  const backwards = !startDate || !endDate || wallMinutes(end) <= wallMinutes(start);
  const calendar = calendars.find((c) => keyOf(c) === calendarKey);

  /** Moving the start carries the end along: the event keeps its length. */
  const moveStart = (date: string, time: string) => {
    if (date && startDate) {
      if (allDay) {
        const shift = (wallMinutes(date) - wallMinutes(startDate)) / 1440;
        setEndDate(isoDate(addDays(new Date(`${endDate}T00:00`), shift)));
      } else {
        const length = wallMinutes(`${endDate}T${endTime}`) - wallMinutes(`${startDate}T${startTime}`);
        if (length > 0) {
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
    if (!title.trim() || backwards || !calendar) return;
    onSave({
      calendar,
      title: title.trim(),
      allDay,
      start,
      end,
      timeZone: zone,
      location: location.trim(),
      description: description.trim(),
    });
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
            <div className="col-span-2 flex flex-wrap items-center justify-between gap-2 pt-1">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={allDay} onChange={(e) => setAllDay(e.target.checked)} />
                {t.allDay}
              </label>
              {!allDay && (
                <span className="text-fg-muted text-xs">
                  {offsetOf(zone, lang)} • {zone.replaceAll('_', ' ')}
                </span>
              )}
            </div>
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
          <button type="submit" className="btn btn-primary" disabled={!title.trim() || backwards || !calendar}>
            {editing ? t.saveChanges : t.create}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

const keyOf = (calendar: Calendar | undefined) => (calendar ? `${calendar.accountId}/${calendar.id}` : '');
