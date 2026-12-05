// The calendar's types, as the web app has them (client/src/types.ts) and Amana's server answers
// with them (sync/src/recurrence.rs).
/** A rule as the web app's form edits it: every N days, weeks, months or years, until when. */
interface CustomRule {
  frequency: 'daily' | 'weekly' | 'monthly' | 'yearly';
  interval: number;
  weekdays: string[];
  monthly: 'date' | 'nth' | 'last';
  end: { kind: 'never' } | { kind: 'until'; date: string } | { kind: 'count'; count: number };
}

/** A calendar the person can see: one of their own, or one shared with them. */
export interface Calendar {
  id: string;
  /** The account holding it: the person's own, a group's, or a colleague's. */
  accountId: string;
  name: string;
  /** A CSS colour, as calendar clients set it; null when none was chosen. */
  color: string | null;
  /** Its events are shown (the person's own choice, kept on the server). */
  visible: boolean;
  /** In the person's own account; the others were shared with them. */
  own: boolean;
  /** Who it belongs to, for the shared ones: the account's name. */
  owner: string;
  /** The person may rename and recolour it. */
  editable: boolean;
}

/** RFC 8984 §4.4.6: a participant's answer. */
export type ParticipationStatus = 'needs-action' | 'accepted' | 'declined' | 'tentative' | 'delegated';

/** Someone an event is with: invited, or organizing it. */
interface EventParticipant {
  /** Its id in the event: what an answer changes. */
  key: string;
  name: string;
  email: string;
  status: ParticipationStatus;
  organizer: boolean;
}

export type CalendarEvent = {
  id: string;
  accountId: string;
  calendarId: string;
  title: string;
  /** Empty when none. */
  location: string;
  description: string;
  /** Of a repeating event, which occurrence (its original wall-clock start); null otherwise. */
  occurrence: string | null;
  repeat: Repeat;
  /** Of a repeating event, its rule as the form edits it; null when the form cannot say it. */
  rule: CustomRule | null;
  /** Organizer first; empty when the event is the person's alone. */
  participants: EventParticipant[];
  /** Of an event someone else organizes, the person's own participant: they answer it, not change it. */
  me: string | null;
  /** Someone else organizes it (the person invited or not): theirs to change, not the person's. */
  organizedElsewhere: boolean;
  /** Called off by its organizer: kept in the calendar, struck through, until deleted. */
  cancelled: boolean;
  /** Reminders, in minutes before its start (a whole day starts at midnight: -540 is 9:00 that day). */
  reminders: number[];
  /** The zone its times are kept in (null: floating). */
  seriesZone: string | null;
  /**
   * Of a repeating event, the series as a whole: its first occurrence's times, and its own fields,
   * which an occurrence changed on its own does not show.
   */
  series: {
    start: string;
    end: string;
    title: string;
    location: string;
    description: string;
    reminders: number[];
    participants: EventParticipant[];
  } | null;
} & (
  | {
      allDay: false;
      /** Instants (ISO 8601, UTC): shown in whatever zone the person picked. */
      start: string;
      end: string;
    }
  | {
      allDay: true;
      /** Days (YYYY-MM-DD), the same everywhere; `end` is the day after the last. */
      start: string;
      end: string;
    }
);

/** How an event repeats, among the app's choices; "custom" for rules made elsewhere, kept as they are. */
export type Repeat = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly' | 'custom';
