import { CalendarDays } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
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
  /** Of an event the person organizes, moves it to the time the message proposes. */
  acceptCounter: (email: Email) => Promise<void>;
  /** Of an event the person organizes, keeps its time and tells who proposed another, with this message. */
  declineCounter: (email: Email, note: { subject: string; text: string }) => Promise<void>;
}

const ANSWERS = [
  ['accepted', 'answerYes'],
  ['tentative', 'answerMaybe'],
  ['declined', 'answerNo'],
] as const;

/**
 * The event a message invites the person to, as their calendar has it, answered from here: the
 * same answer as in the calendar, sent to the organizer by the mail server. A message about one
 * occurrence of a repeating event shows it, and is answered for it alone. To the organizer, what
 * a message from someone invited says: their answer, or the time they propose instead.
 */
export function InvitationCard({ email, zone, load, respond, add, acceptCounter, declineCounter }: Props) {
  const { t, lang } = useI18n();
  const [invitation, setInvitation] = useState<Invitation | null>(null);
  const [event, setEvent] = useState<CalendarEvent | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** Bumped once the event is added: read again, as the calendar keeps it now. */
  const [version, setVersion] = useState(0);
  const [adding, setAdding] = useState(false);
  const [proposalAccepted, setProposalAccepted] = useState(false);
  const [proposalDeclined, setProposalDeclined] = useState(false);

  /** Answers given here: a read begun before the last one brings the event as it was before it. */
  const answers = useRef(0);
  const latest = useRef(email);
  latest.current = email;

  // The same message comes again whenever the mailbox reloads (read, moved): read once per message,
  // and again once added or answered (version).
  // biome-ignore lint/correctness/useExhaustiveDependencies: by the message's id, and version.
  useEffect(() => {
    let current = true;
    const answered = answers.current;
    load(latest.current).then(
      (found) => {
        if (!current || answers.current !== answered) {
          return;
        }
        setInvitation(found);
        setEvent(found?.event ?? null);
      },
      (error) => console.warn('Invitation unavailable', error),
    );
    return () => {
      current = false;
    };
  }, [email.id, load, version]);

  if (!event || !invitation) {
    return null;
  }
  const scope: EventScope = invitation.occurrence ? 'occurrence' : 'series';
  const mine = event.participants.find((p) => p.key === event.me);
  const timeOf = (times: { allDay: boolean; start: string; end: string }) =>
    times.allDay
      ? new Intl.DateTimeFormat(lang, { dateStyle: 'full' }).formatRange(
          new Date(`${times.start}T00:00`),
          addDays(new Date(`${times.end}T00:00`), -1),
        )
      : new Intl.DateTimeFormat(lang, { dateStyle: 'full', timeStyle: 'short', timeZone: zone }).formatRange(
          new Date(times.start),
          new Date(times.end),
        );
  const when = timeOf(event);
  const proposer = invitation.answers[0];

  const answer = (status: ParticipationStatus) => {
    const before = event;
    const answered = (e: CalendarEvent) => ({
      ...e,
      participants: e.participants.map((p) => (p.key === e.me ? { ...p, status } : p)),
    });
    answers.current++;
    setEvent(answered(event));
    setFailed(null);
    respond(event, status, scope).then(
      // As the calendar keeps it now.
      () => setVersion((v) => v + 1),
      (error) => {
        console.error(error);
        setEvent(before);
        setFailed(t.answerNotSent);
      },
    );
  };

  const acceptProposal = () => {
    setAdding(true);
    setFailed(null);
    acceptCounter(email)
      .then(() => setProposalAccepted(true))
      .catch((error) => {
        console.error(error);
        setFailed(t.proposalNotAccepted);
      })
      .finally(() => setAdding(false));
  };

  const declineProposal = () => {
    setAdding(true);
    setFailed(null);
    const title = event.title || t.untitledEvent;
    declineCounter(email, { subject: t.declineCounterSubject(title), text: t.declineCounterText(title, when) })
      .then(() => setProposalDeclined(true))
      .catch((error) => {
        console.error(error);
        setFailed(t.proposalNotDeclined);
      })
      .finally(() => setAdding(false));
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
      {invitation.method === 'reply' &&
        invitation.answers.map((p) => (
          <p key={p.key} className="m-0 font-semibold">
            {t.answeredBy(p.name, p.status)}
          </p>
        ))}
      {invitation.method === 'counter' && invitation.proposed && (
        <div className="flex flex-col gap-2">
          <p className="m-0">
            <span className="font-semibold">{t.proposedBy(proposer?.name ?? '')}</span>
            <span className="block">{timeOf(invitation.proposed)}</span>
          </p>
          {proposalAccepted ? (
            <p className="m-0">{t.proposalAccepted}</p>
          ) : proposalDeclined ? (
            <p className="m-0">{t.proposalDeclined(proposer?.name ?? '')}</p>
          ) : (
            invitation.stored && (
              <div className="flex justify-end gap-2">
                <button type="button" className="btn btn-sm btn-secondary" disabled={adding} onClick={declineProposal}>
                  {t.declineProposal}
                </button>
                <button type="button" className="btn btn-sm btn-primary" disabled={adding} onClick={acceptProposal}>
                  {t.acceptProposal}
                </button>
              </div>
            )
          )}
        </div>
      )}
      {invitation.outdated && !event.cancelled && <p className="m-0">{t.invitationOutdated}</p>}
      {invitation.method === 'reply' || invitation.method === 'counter' ? null : event.cancelled ? (
        <p className="text-fg-danger m-0 font-semibold">{t.eventCancelled}</p>
      ) : !invitation.stored ? (
        // In none of the person's calendars (sent to be added, or not kept there): theirs to add.
        <div className="flex justify-end">
          <button type="button" className="btn btn-sm btn-primary" disabled={adding} onClick={addToCalendar}>
            {t.addToCalendar}
          </button>
        </div>
      ) : (
        mine &&
        !invitation.outdated && (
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
