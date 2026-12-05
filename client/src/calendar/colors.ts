/** Colours offered for a calendar: hex, as CalDAV and JMAP clients write them, so they read it back. */
export const CALENDAR_COLORS = ['#3b82f6', '#16a34a', '#ea580c', '#9333ea', '#dc2626', '#db2777', '#0891b2', '#65a30d'];

/** The colour a calendar shows: its own, or one picked from its id, the same on every visit. */
export function colorOf(calendar: { id: string; accountId: string; color: string | null }): string {
  if (calendar.color) {
    return calendar.color;
  }
  let hash = 0;
  // Servers number calendars per account: the same id comes back in every account.
  for (const char of `${calendar.accountId}/${calendar.id}`) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return CALENDAR_COLORS[hash % CALENDAR_COLORS.length];
}
