import { Bell, CalendarDays, Clock, MapPin, Repeat } from 'lucide-react';
import { useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { EventScope } from '../mail/source';
import type { Calendar, CalendarEvent } from '../types';
import { colorOf } from './colors';
import { addDays } from './dates';
import { reminderLabel } from './reminders';
import { describeRule } from './ruleText';
import { cityOf } from './zone';

interface Props {
  event: CalendarEvent;
  calendar: Calendar | undefined;
  zone: string;
  onEdit: (scope: EventScope) => void;
  onDelete: (scope: EventScope) => void;
  onClose: () => void;
}

const DANGER = 'btn bg-danger-emphasis text-canvas hover:opacity-90';

/** An event opened: when, where, what about, in which calendar; changed or deleted from here. */
export function EventDetails({ event, calendar, zone, onEdit, onDelete, onClose }: Props) {
  const { t, lang } = useI18n();
  /** Of a repeating event, which change waits for its scope; of another, the deletion waiting to be confirmed. */
  const [pending, setPending] = useState<'edit' | 'delete' | null>(null);
  const repeating = event.occurrence !== null;
  const title = event.title || t.untitledEvent;
  const changeable = calendar?.editable ?? false;

  const when = event.allDay
    ? new Intl.DateTimeFormat(lang, { dateStyle: 'full' }).formatRange(
        new Date(`${event.start}T00:00`),
        addDays(new Date(`${event.end}T00:00`), -1),
      )
    : new Intl.DateTimeFormat(lang, { dateStyle: 'full', timeStyle: 'short', timeZone: zone }).formatRange(
        new Date(event.start),
        new Date(event.end),
      );

  // Kept in another zone than the one shown: its own time too ("9:00 – 10:00, Tokyo time").
  const elsewhere =
    !event.allDay && event.seriesZone && event.seriesZone !== zone
      ? t.inZone(
          new Intl.DateTimeFormat(lang, { timeStyle: 'short', timeZone: event.seriesZone }).formatRange(
            new Date(event.start),
            new Date(event.end),
          ),
          cityOf(event.seriesZone),
        )
      : null;

  return (
    <Modal label={title} onClose={onClose} className="w-[min(440px,calc(100vw-32px))]">
      <ModalHeader title={title} onClose={onClose} />
      <div className="flex flex-col gap-3 px-6 pb-6 text-sm">
        <p className="flex gap-3">
          <Clock size={16} className="text-fg-muted mt-0.5 flex-none" aria-label={t.eventWhen} />
          <span>
            {when}
            {elsewhere && <span className="text-fg-muted block text-xs">{elsewhere}</span>}
          </span>
        </p>
        {repeating && (
          <p className="flex gap-3">
            <Repeat size={16} className="text-fg-muted mt-0.5 flex-none" aria-label={t.repeat} />
            <span>
              {event.rule && event.repeat === 'custom' && event.occurrence
                ? describeRule(t, lang, event.rule, new Date(`${event.occurrence.slice(0, 10)}T00:00:00Z`))
                : t.repeatSummary[event.repeat]}
            </span>
          </p>
        )}
        {event.reminders.length > 0 && (
          <div className="flex gap-3">
            <Bell size={16} className="text-fg-muted mt-0.5 flex-none" aria-label={t.reminders} />
            <ul className="m-0 list-none p-0">
              {event.reminders.map((minutes) => (
                <li key={minutes}>{reminderLabel(t, minutes, event.allDay)}</li>
              ))}
            </ul>
          </div>
        )}
        {event.location && (
          <p className="flex gap-3">
            <MapPin size={16} className="text-fg-muted mt-0.5 flex-none" aria-label={t.eventLocation} />
            <span>{event.location}</span>
          </p>
        )}
        {calendar && (
          <p className="flex items-center gap-3">
            <CalendarDays size={16} className="text-fg-muted flex-none" aria-label={t.eventCalendar} />
            <span
              aria-hidden="true"
              className="size-2.5 flex-none rounded-full"
              style={{ backgroundColor: colorOf(calendar) }}
            />
            <span>
              {calendar.name}
              {!calendar.own && <span className="text-fg-muted"> · {calendar.owner}</span>}
            </span>
          </p>
        )}
        {event.description && <p className="border-line mt-1 border-t pt-3 whitespace-pre-wrap">{event.description}</p>}

        {changeable &&
          (pending ? (
            <div
              role="alert"
              className={cx(
                'mt-2 flex flex-col gap-3 rounded-md p-3',
                pending === 'delete' ? 'bg-danger-muted' : 'bg-canvas-muted',
              )}
            >
              <p>{repeating ? (pending === 'edit' ? t.editWhich : t.deleteWhich) : t.deleteEventConfirm}</p>
              <div className="flex flex-wrap justify-end gap-2">
                <button type="button" className="btn btn-secondary" onClick={() => setPending(null)}>
                  {t.cancel}
                </button>
                {repeating ? (
                  (['occurrence', 'series'] as const).map((scope) => (
                    <button
                      key={scope}
                      type="button"
                      className={pending === 'delete' ? DANGER : 'btn btn-primary'}
                      onClick={() => (pending === 'edit' ? onEdit(scope) : onDelete(scope))}
                    >
                      {scope === 'occurrence' ? t.thisOccurrence : t.wholeSeries}
                    </button>
                  ))
                ) : (
                  <button type="button" className={DANGER} onClick={() => onDelete('series')}>
                    {t.deleteEvent}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <footer className="mt-2 flex justify-end gap-2">
              <button type="button" className="btn btn-secondary" onClick={() => setPending('delete')}>
                {t.deleteEvent}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => (repeating ? setPending('edit') : onEdit('series'))}
              >
                {t.editEvent}
              </button>
            </footer>
          ))}
      </div>
    </Modal>
  );
}
