// Time zones, as the web app has them (client/src/calendar/zone.ts): the calendar shows its times
// in one zone, the device's unless the person chose another in the settings.
import { ZONES } from './zones';

/** The zone the device is in. */
export const deviceZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
};

export function isZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone chosen in the settings; null follows the device. */
let chosen: string | null = null;

export function chooseZone(zone: string | null) {
  chosen = zone && isZone(zone) ? zone : null;
}

/** The zone the calendar shows its times in. */
export const shownZone = () => chosen ?? deviceZone();

/** Every zone, the device's included (some engines list it under an older name). */
export function allZones(): string[] {
  let zones: string[] = ZONES;
  try {
    const listed = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone');
    if (listed?.length) {
      zones = listed.filter((zone) => zone.includes('/') && !zone.startsWith('Etc/'));
    }
  } catch {
    // The list made from Node's.
  }
  const device = deviceZone();
  return zones.includes(device) ? zones : [device, ...zones];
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

/**
 * The wall-clock time in `zone` at `instant`, as a local Date: its getHours(), getDate()… read as
 * they would there. Only for showing; never to compute instants with.
 */
export function wallClock(instant: Date, zone: string): Date {
  const parts = wallParts(instant, zone);
  // Some engines write midnight as 24.
  return new Date(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute);
}

/** An instant (ISO 8601) as the calendar shows it: its wall-clock time in the zone shown. */
export const shownAt = (instant: string) => wallClock(new Date(instant), shownZone());

/** The time now in the zone shown. */
export const shownNow = () => wallClock(new Date(), shownZone());

/** Minutes since the epoch of the wall-clock time in `zone` at `instant`, as if in UTC. */
function wallMinutesAt(instant: Date, zone: string): number {
  const w = wallParts(instant, zone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour % 24, w.minute) / 60_000;
}

/** Offset from UTC in minutes at `instant`. */
export function offsetMinutes(zone: string, instant = new Date()): number {
  return wallMinutesAt(instant, zone) - Math.floor(instant.getTime() / 60_000);
}

/** "UTC+1", "UTC−3:30", "UTC": the zone's offset at `instant`. */
export function offsetOf(zone: string, instant = new Date()): string {
  const minutes = offsetMinutes(zone, instant);
  if (!minutes) {
    return 'UTC';
  }
  const abs = Math.abs(minutes);
  const rest = abs % 60;
  return `UTC${minutes < 0 ? '−' : '+'}${Math.floor(abs / 60)}${rest ? `:${String(rest).padStart(2, '0')}` : ''}`;
}

/** "Europe/Paris" → "Paris", "America/Argentina/Buenos_Aires" → "Buenos Aires". */
export const cityOf = (zone: string): string => (zone.split('/').pop() ?? zone).replaceAll('_', ' ');

/**
 * The instant a wall-clock time ("YYYY-MM-DDTHH:mm", or a day alone) names in `zone`. Across a
 * clock change, as RFC 5545 §3.3.5 reads it: a time gone through twice is the first, one skipped
 * is read with the offset before the change.
 */
export function instantOf(local: string, zone: string): Date {
  const [date, time = '00:00'] = local.split('T');
  const [y, m, d] = date.split('-').map(Number);
  const [h, min] = time.split(':').map(Number);
  const wall = Date.UTC(y, m - 1, d, h, min) / 60_000;
  const guess = wall * 60_000;
  const before = offsetMinutes(zone, new Date(guess - 864e5));
  const after = offsetMinutes(zone, new Date(guess + 864e5));
  const instants = [...new Set([before, after])]
    .map((offset) => guess - offset * 60_000)
    .filter((instant) => wallMinutesAt(new Date(instant), zone) === wall)
    .sort((a, b) => a - b);
  return new Date(instants[0] ?? guess - before * 60_000);
}
