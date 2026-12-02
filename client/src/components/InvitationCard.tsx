import { CalendarDays } from 'lucide-react';
import { useEffect, useState } from 'react';
import { addDays } from '../calendar/dates';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { EventScope } from '../mail/source';
import type { CalendarEvent, Email, Invitation, ParticipationStatus } from '../types';

interface Props {
  email: Email;
  zone: string;
  load: (email: Email) => Promise<Invitation | null>;
  respond: (event: CalendarEvent, status: ParticipationStatus, scope: EventScope) => Promise<void>;
  add: (email: Email) => Promise<void>;
}

const ANSWERS = [
  ['accepted', 'answerYes'],
  ['tentative', 'answerMaybe'],
  ['declined', 'answerNo'],
] as const;

/**
 * The event a message invites the person to, as their calendar has it, answered from here: the
 * same answer as in the calendar, sent to the organizer by the mail server. A message about one
 * occurrence of a repeating event shows it, and is answered for it alone.
 */
export function InvitationCard({ email, zone, load, respond, add }: Props) {
  const { t, lang } = useI18n();
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [event, setEvent] = useState<CalendarEvent | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** Bumped once the event is added: read again, as the calendar keeps it now. */
  const [version, setVersion] = useState(0);
  const [adding, setAdding] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: read again once added (version).
  useEffect(() => {
    let current = true;
    load(email).then(
      (found) => {
        if (!current) return;
        setInvitation(found);
        setEvent(found?.event ?? null);
      },
      (error) => console.warn('Invitation unavailable', error),
    );
    return () => {
      current = false;
    };
  }, [email, load, version]);

  if (!event || !invitation) return null;
  const scope: EventScope = invitation.occurrence ? 'occurrence' : 'series';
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
    setFailed(null);
    respond(event, status, scope).catch((error) => {
      console.error(error);
      setEvent(before);
      setFailed(t.answerNotSent);
    });
  };

  const addToCalendar = () => {
    setAdding(true);
    setFailed(null);
    add(email)
      .then(() => setVersion((v) => v + 1))
      .catch((error) => {
        console.error(error);
        setFailed(t.eventNotAdded);
      })
      .finally(() => setAdding(false));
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
          {event.location && <span className="text-fg-muted">{event.location}</span>}
          {invitation.occurrence && <span className="text-fg-muted">{t.oneOccurrenceOnly}</span>}
        </div>
      </div>
      {event.cancelled ? (
        <p className="text-fg-danger m-0 font-semibold">{t.eventCancelled}</p>
      ) : !invitation.stored ? (
        // In none of the person's calendars (sent to be added, or not kept there): theirs to add.
        <div className="flex justify-end">
          <button type="button" className="btn btn-sm btn-primary" disabled={adding} onClick={addToCalendar}>
            {t.addToCalendar}
          </button>
        </div>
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
          {failed}
        </p>
      )}
    </section>
  );
}
