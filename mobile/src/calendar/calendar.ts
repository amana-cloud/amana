import { t } from "../i18n";
import { apiOrigin, connectApi } from "../shared/api";
import type { Session } from "../shared/auth";
import { watchEvents } from "../shared/events";
import type { Calendar, CalendarEvent, ParticipationStatus } from "./types";

const CORE = "urn:ietf:params:jmap:core";
const CALENDARS = "urn:ietf:params:jmap:calendars";

/** The zone the device shows: where Amana's server places floating times. */
export const deviceZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

/** An answer to an invitation, for one occurrence of a repeating event or for all of it. */
export type Scope = "occurrence" | "series";

type Override = Record<string, unknown>;

/**
 * The person's calendars. Their occurrences come from Amana's server, which reads the events with
 * the person's token and unfolds repeating ones (sync/src/recurrence.rs); answers to invitations
 * go to the mail server, which sends them to the organizer.
 */
export async function connectCalendar(session: Session) {
  const send = connectApi(session, t.calendarServer);
  const raw: {
    primaryAccounts: Record<string, string>;
    accounts: Record<string, { name: string; accountCapabilities: Record<string, unknown> }>;
    eventSourceUrl: string;
  } = await (await send("/jmap/session")).json();
  const own = raw.primaryAccounts[CALENDARS];
  const accounts = Object.entries(raw.accounts)
    .filter(([, a]) => CALENDARS in a.accountCapabilities)
    .map(([id, a]) => ({ id, name: a.name, own: id === own }));

  async function jmap(calls: [string, Record<string, unknown>][]) {
    const { methodResponses } = await (
      await send("/jmap/", {
        method: "POST",
        body: JSON.stringify({ using: [CORE, CALENDARS], methodCalls: calls.map(([n, a], i) => [n, a, String(i)]) }),
      })
    ).json();
    return calls.map(([name], i) => {
      const [method, result] = methodResponses[i] ?? [];
      if (method !== name) throw new Error(t.operationRefused(result?.type ?? name));
      return result;
    });
  }

  /** Every calendar the person can see, their own first. */
  async function calendars(): Promise<Calendar[]> {
    if (!accounts.length) return [];
    const results = await jmap(
      accounts.map(({ id }) => ["Calendar/get", { accountId: id, properties: ["id", "name", "color", "isVisible", "sortOrder"] }]),
    );
    return accounts
      .flatMap((account, i) =>
        ((results[i]?.list ?? []) as { id: string; name: string; color?: string | null; isVisible?: boolean; sortOrder?: number }[])
          .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name))
          .map(
            (c): Calendar => ({
              id: c.id,
              accountId: account.id,
              name: c.name,
              color: c.color ?? null,
              visible: c.isVisible ?? true,
              own: account.own,
              owner: account.name,
              editable: account.own,
            }),
          ),
      )
      .sort((a, b) => Number(b.own) - Number(a.own));
  }

  /** The occurrences of the visible calendars overlapping [from, to), in the device's zone. */
  async function occurrences(from: Date, to: Date): Promise<CalendarEvent[]> {
    const query = new URLSearchParams({ from: from.toISOString(), to: to.toISOString(), zone: deviceZone() });
    const res = await send(`/api/calendar/occurrences?${query}`);
    return ((await res.json()) as { events: CalendarEvent[] }).events;
  }

  /**
   * The person's answer to an invitation, sent to its organizer by the mail server: for the whole
   * series, or for one occurrence alone (an override of it, its other changes kept).
   */
  async function respond(event: CalendarEvent, status: ParticipationStatus, scope: Scope) {
    const me = event.me;
    if (!me) return;
    const set = async (update: Record<string, unknown>, scheduling = true) => {
      const [result] = await jmap([
        [
          "CalendarEvent/set",
          { accountId: event.accountId, update: { [event.id]: update }, ...(scheduling && { sendSchedulingMessages: true }) },
        ],
      ]);
      if (result.notUpdated?.[event.id]) throw new Error(t.answerRefused);
    };
    if (!event.occurrence || scope === "series") {
      return set({ [`participants/${me}/participationStatus`]: status });
    }
    const [got] = await jmap([
      ["CalendarEvent/get", { accountId: event.accountId, ids: [event.id], properties: ["recurrenceOverrides"] }],
    ]);
    const overrides: Record<string, Override> = got.list?.[0]?.recurrenceOverrides ?? {};
    const current = overrides[event.occurrence];
    const answered = (override: Override, value: ParticipationStatus): Override => {
      const next: Override = { ...override };
      delete next.excluded;
      const whole = next.participants as Record<string, Record<string, unknown>> | undefined;
      if (whole?.[me]) next.participants = { ...whole, [me]: { ...whole[me], participationStatus: value } };
      else next[`participants/${me}/participationStatus`] = value;
      return next;
    };
    if (!current) {
      // The mail server refuses an attendee adding an occurrence with scheduling messages (it reads
      // it as changing the series' dates), not changing one: added as it stands, quietly, then answered.
      const now = event.participants.find((p) => p.key === me)?.status ?? "needs-action";
      await set({ recurrenceOverrides: { ...overrides, [event.occurrence]: answered({}, now) } }, false);
    }
    await set({ recurrenceOverrides: { ...overrides, [event.occurrence]: answered(current ?? {}, status) } });
  }

  /** Calls `onChange` whenever a calendar changes on the server. Returns how to stop listening. */
  function watch(onChange: () => void) {
    const target = new URL(raw.eventSourceUrl, "https://mail.invalid");
    const url = apiOrigin() + target.pathname + target.search.replace(/%7B/gi, "{").replace(/%7D/gi, "}");
    return watchEvents(
      url,
      () => session.authorization(),
      (name, data) => {
        if (name === "state" && /"(CalendarEvent|Calendar)"/.test(data)) onChange();
      },
      onChange,
    );
  }

  return { calendars, occurrences, respond, watch, hasCalendars: accounts.length > 0 };
}

export type CalendarSource = Awaited<ReturnType<typeof connectCalendar>>;
