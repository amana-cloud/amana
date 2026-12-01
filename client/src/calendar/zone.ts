import { useEffect, useState } from 'react';

/**
 * The time zone the calendar shows, an IANA name ("Europe/Paris"). The device's unless the person
 * chose another: kept in this browser, as the view is.
 */
const ZONE_KEY = 'amana:calendar-zone';

export const deviceZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function savedZone(): string | null {
  try {
    const zone = localStorage.getItem(ZONE_KEY);
    return zone && isZone(zone) ? zone : null;
  } catch {
    return null;
  }
}

/** null follows the device again. */
export function saveZone(zone: string | null) {
  try {
    if (zone) localStorage.setItem(ZONE_KEY, zone);
    else localStorage.removeItem(ZONE_KEY);
  } catch {
    // Private browsing: the choice lasts for the visit.
  }
}

function isZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Every zone the browser knows, the device's included (some list it under an older name). */
export function allZones(): string[] {
  const zones = Intl.supportedValuesOf?.('timeZone') ?? [];
  const device = deviceZone();
  return zones.includes(device) ? zones : [device, ...zones];
}

/**
 * The wall-clock time in `zone` at `instant`, as a local Date: its getHours(), getDate()… read as
 * they would there. Only for showing; never to compute instants with.
 */
export function wallClock(instant: Date, zone: string): Date {
  const parts = wallParts(instant, zone);
  return new Date(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
}

/** The wall-clock fields in `zone` at `instant`. */
function wallParts(instant: Date, zone: string): Record<string, number> {
  return Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    })
      .formatToParts(instant)
      .map((p) => [p.type, Number(p.value)]),
  );
}

/** "UTC+1", "UTC−3:30", "UTC": the zone's offset at `instant`. */
export function offsetOf(zone: string, lang: string, instant = new Date()): string {
  return (
    new Intl.DateTimeFormat(lang, { timeZone: zone, timeZoneName: 'shortOffset' })
      .formatToParts(instant)
      .find((p) => p.type === 'timeZoneName')?.value ?? ''
  );
}

/** Offset in minutes at `instant`, to sort zones west to east. */
export function offsetMinutes(zone: string, instant = new Date()): number {
  return wallMinutesAt(instant, zone) - Math.floor(instant.getTime() / 60_000);
}

/** "Europe/Paris" → "Paris", "America/Argentina/Buenos_Aires" → "Buenos Aires". */
export const cityOf = (zone: string): string => (zone.split('/').pop() ?? zone).replaceAll('_', ' ');

/** The time now in `zone`, refreshed every minute: the line marking it moves on its own. */
export function useNow(zone: string): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    // On the minute, so the line and the day change when the clock does.
    let tick: ReturnType<typeof setInterval> | undefined;
    const start = setTimeout(
      () => {
        setNow(new Date());
        tick = setInterval(() => setNow(new Date()), 60_000);
      },
      60_000 - (Date.now() % 60_000),
    );
    return () => {
      clearTimeout(start);
      clearInterval(tick);
    };
  }, []);
  return wallClock(now, zone);
}

/** Minutes since the epoch of a wall-clock time ("YYYY-MM-DDTHH:mm" or "YYYY-MM-DD"), as if in UTC. */
export function wallMinutes(local: string): number {
  const [date, time = '00:00'] = local.split('T');
  const [y, m, d] = date.split('-').map(Number);
  const [h, min] = time.split(':').map(Number);
  return Date.UTC(y, m - 1, d, h, min) / 60_000;
}

/** The instant a wall-clock time ("YYYY-MM-DDTHH:mm") names in `zone`. */
export function instantOf(local: string, zone: string): Date {
  const guess = wallMinutes(local) * 60_000;
  const offset = offsetMinutes(zone, new Date(guess));
  const instant = guess - offset * 60_000;
  // Near a DST change the offset at the instant itself is the right one.
  const corrected = offsetMinutes(zone, new Date(instant));
  return new Date(corrected === offset ? instant : guess - corrected * 60_000);
}

/** Minutes since the epoch of the wall-clock time in `zone` at `instant`, as if in UTC: DST-proof arithmetic. */
export function wallMinutesAt(instant: Date, zone: string): number {
  // From the fields themselves: a local Date would shift a time the device's own clock change skips.
  const w = wallParts(instant, zone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) / 60_000;
}
