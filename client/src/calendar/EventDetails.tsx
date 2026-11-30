import { CalendarDays, Clock, MapPin, Repeat } from 'lucide-react';
import { useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { useI18n } from '../i18n';
import type { Calendar, CalendarEvent } from '../types';
import { colorOf } from './colors';
import { addDays } from './dates';

interface Props {
  event: CalendarEvent;
  calendar: Calendar | undefined;
  zone: string;
  onEdit: () => void;
  onDelete: () => void;
  onClose: () => void;
}

/** An event opened: when, where, what about, in which calendar; changed or deleted from here. */
export function EventDetails({ event, calendar, zone, onEdit, onDelete, onClose }: Props) {
  const { t, lang } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const title = event.title || t.untitledEvent;
  const changeable = (calendar?.editable ?? false) && !event.recurring;

  const when = event.allDay
    ? new Intl.DateTimeFormat(lang, { dateStyle: 'full' }).formatRange(
        new Date(`${event.start}T00:00`),
        addDays(new Date(`${event.end}T00:00`), -1),
      )
    : new Intl.DateTimeFormat(lang, { dateStyle: 'full', timeStyle: 'short', timeZone: zone }).formatRange(
        new Date(event.start),
        new Date(event.end),
      );

  return (
    <Modal label={title} onClose={onClose} className="w-[min(440px,calc(100vw-32px))]">
      <ModalHeader title={title} onClose={onClose} />
      <div className="flex flex-col gap-3 px-6 pb-6 text-sm">
        <p className="flex gap-3">
          <Clock size={16} className="text-fg-muted mt-0.5 flex-none" aria-label={t.eventWhen} />
          <span>{when}</span>
        </p>
        {event.recurring && (
          <p className="flex gap-3">
            <Repeat size={16} className="text-fg-muted mt-0.5 flex-none" aria-hidden="true" />
            <span className="text-fg-muted">{t.recurringEvent}</span>
          </p>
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
          (confirming ? (
            <div role="alert" className="bg-danger-muted mt-2 flex flex-col gap-3 rounded-md p-3">
              <p>{t.deleteEventConfirm}</p>
              <div className="flex justify-end gap-2">
                <button type="button" className="btn btn-secondary" onClick={() => setConfirming(false)}>
                  {t.cancel}
                </button>
                <button
                  type="button"
                  className="btn bg-danger-emphasis text-canvas hover:opacity-90"
                  onClick={onDelete}
                >
                  {t.deleteEvent}
                </button>
              </div>
            </div>
          ) : (
            <footer className="mt-2 flex justify-end gap-2">
              <button type="button" className="btn btn-secondary" onClick={() => setConfirming(true)}>
                {t.deleteEvent}
              </button>
              <button type="button" className="btn btn-primary" onClick={onEdit}>
                {t.editEvent}
              </button>
            </footer>
          ))}
      </div>
    </Modal>
  );
}
