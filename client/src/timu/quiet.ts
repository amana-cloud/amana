import type { DoNotDisturb } from './api';

/** The day of the week (0 is Sunday) and the time as HH:MM, at this moment in this time zone. */
function clockIn(zone: string, at: Date): { day: number; time: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(part('weekday'));
  return { day, time: `${part('hour')}:${part('minute')}` };
}

/**
 * Whether the person is not to be disturbed now: paused until later, or within their weekly hours.
 * Hours that end earlier than they start run past midnight, into the next day.
 */
export function isQuiet(quiet: DoNotDisturb | null | undefined, at = new Date()): boolean {
  if (!quiet) {
    return false;
  }
  if (quiet.paused_until_ms && quiet.paused_until_ms > at.getTime()) {
    return true;
  }
  const schedule = quiet.schedule;
  if (!schedule) {
    return false;
  }
  let now: { day: number; time: string };
  try {
    now = clockIn(schedule.zone, at);
  } catch {
    // A zone this browser does not know: its own.
    now = clockIn(Intl.DateTimeFormat().resolvedOptions().timeZone, at);
  }
  const { from, to, days } = schedule;
  if (from < to) {
    return days.includes(now.day) && now.time >= from && now.time < to;
  }
  const yesterday = (now.day + 6) % 7;
  return (days.includes(now.day) && now.time >= from) || (days.includes(yesterday) && now.time < to);
}
