import { CalendarDays } from 'lucide-react';
import { useEffect, useState } from 'react';
import { addDays } from '../calendar/dates';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { CalendarEvent, Email, ParticipationStatus } from '../types';

interface Props {
  email: Email;
  zone: string;
  load: (email: Email) => Promise<CalendarEvent | null>;
  respond: (event: CalendarEvent, status: ParticipationStatus) => Promise<void>;
}

const ANSWERS = [
  ['accepted', 'answerYes'],
  ['tentative', 'answerMaybe'],
  ['declined', 'answerNo'],
] as const;

/**
 * The event a message invites the person to, as their calendar has it, answered from here: the
 * same answer as in the calendar, sent to the organizer by the mail server.
 */
export function InvitationCard({ email, zone, load, respond }: Props) {
  const { t, lang } = useI18n();
  const [event, setEvent] = useState<CalendarEvent | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    load(email).then(
      (found) => current && setEvent(found),
      (error) => console.warn('Invitation unavailable', error),
    );
    return () => {
      current = false;
    };
  }, [email, load]);

  if (!event) return null;
  const mine = event.participants.find((p) => p.key === event.me);
  const when = event.allDay
    ? new Intl.DateTimeFormat(lang, { dateStyle: 'full' }).formatRange(
        new Date(`${event.start}T00:00`),
        addDays(new Date(`${event.end}T00:00`), -1),
      )
    : new Intl.DateTimeFormat(lang, { dateStyle: 'full', timeStyle: 'short', timeZone: zone }).formatRange(
        new Date(event.start),
        new Date(event.end),
      );

  const answer = (status: ParticipationStatus) => {
    const before = event;
    const answered = (e: CalendarEvent) => ({
      ...e,
      participants: e.participants.map((p) => (p.key === e.me ? { ...p, status } : p)),
    });
    setEvent(answered(event));
    setFailed(false);
    respond(event, status).catch((error) => {
      console.error(error);
      setEvent(before);
      setFailed(true);
    });
  };

  return (
    <section
      aria-label={event.title || t.untitledEvent}
      className="border-line bg-canvas-muted mt-4 ml-[52px] flex flex-col gap-3 rounded-lg border p-4 text-sm @max-[560px]/reader:ml-0"
    >
      <div className="flex gap-3">
        <CalendarDays size={18} className="text-fg-accent mt-0.5 flex-none" aria-hidden="true" />
        <div className="flex flex-col gap-0.5">
          <span className="text-base font-semibold">{event.title || t.untitledEvent}</span>
          <span className="text-fg-muted">{when}</span>
        </div>
      </div>
      {event.cancelled ? (
        <p className="text-fg-danger m-0 font-semibold">{t.eventCancelled}</p>
      ) : (
        mine && (
          <fieldset className="m-0 flex flex-wrap items-center justify-between gap-2 border-0 p-0">
            <legend className="float-left font-semibold">{t.attending}</legend>
            <span className="flex gap-1">
              {ANSWERS.map(([status, label]) => (
                <button
                  key={status}
                  type="button"
                  aria-pressed={mine.status === status}
                  className={cx('btn btn-sm', mine.status === status ? 'btn-primary' : 'btn-secondary')}
                  onClick={() => answer(status)}
                >
                  {t[label]}
                </button>
              ))}
            </span>
          </fieldset>
        )
      )}
      {failed && (
        <p role="alert" className="text-fg-danger m-0">
          {t.answerNotSent}
        </p>
      )}
    </section>
  );
}
