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
    if (zone) {
      localStorage.setItem(ZONE_KEY, zone);
    } else {
      localStorage.removeItem(ZONE_KEY);
    }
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

/**
 * Windows zone names (Outlook and Exchange write them) for the zones most used, as CLDR maps them
 * (windowsZones.xml, "001" territory). Lower-cased.
 */
const WINDOWS_ZONES: Record<string, string> = {
  'dateline standard time': 'Etc/GMT+12',
  'hawaiian standard time': 'Pacific/Honolulu',
  'alaskan standard time': 'America/Anchorage',
  'pacific standard time': 'America/Los_Angeles',
  'us mountain standard time': 'America/Phoenix',
  'mountain standard time': 'America/Denver',
  'central america standard time': 'America/Guatemala',
  'central standard time': 'America/Chicago',
  'central standard time (mexico)': 'America/Mexico_City',
  'canada central standard time': 'America/Regina',
  'sa pacific standard time': 'America/Bogota',
  'eastern standard time': 'America/New_York',
  'us eastern standard time': 'America/Indianapolis',
  'venezuela standard time': 'America/Caracas',
  'atlantic standard time': 'America/Halifax',
  'sa western standard time': 'America/La_Paz',
  'pacific sa standard time': 'America/Santiago',
  'newfoundland standard time': 'America/St_Johns',
  'e. south america standard time': 'America/Sao_Paulo',
  'argentina standard time': 'America/Buenos_Aires',
  'sa eastern standard time': 'America/Cayenne',
  'greenland standard time': 'America/Godthab',
  'azores standard time': 'Atlantic/Azores',
  'cape verde standard time': 'Atlantic/Cape_Verde',
  utc: 'Etc/UTC',
  'coordinated universal time': 'Etc/UTC',
  'gmt standard time': 'Europe/London',
  'greenwich standard time': 'Atlantic/Reykjavik',
  'morocco standard time': 'Africa/Casablanca',
  'w. europe standard time': 'Europe/Berlin',
  'central europe standard time': 'Europe/Budapest',
  'romance standard time': 'Europe/Paris',
  'central european standard time': 'Europe/Warsaw',
  'w. central africa standard time': 'Africa/Lagos',
  'gtb standard time': 'Europe/Bucharest',
  'e. europe standard time': 'Europe/Chisinau',
  'egypt standard time': 'Africa/Cairo',
  'south africa standard time': 'Africa/Johannesburg',
  'fle standard time': 'Europe/Kiev',
  'israel standard time': 'Asia/Jerusalem',
  'jordan standard time': 'Asia/Amman',
  'middle east standard time': 'Asia/Beirut',
  'turkey standard time': 'Europe/Istanbul',
  'arab standard time': 'Asia/Riyadh',
  'arabic standard time': 'Asia/Baghdad',
  'russian standard time': 'Europe/Moscow',
  'e. africa standard time': 'Africa/Nairobi',
  'iran standard time': 'Asia/Tehran',
  'arabian standard time': 'Asia/Dubai',
  'afghanistan standard time': 'Asia/Kabul',
  'pakistan standard time': 'Asia/Karachi',
  'west asia standard time': 'Asia/Tashkent',
  'india standard time': 'Asia/Calcutta',
  'sri lanka standard time': 'Asia/Colombo',
  'nepal standard time': 'Asia/Katmandu',
  'central asia standard time': 'Asia/Almaty',
  'bangladesh standard time': 'Asia/Dhaka',
  'myanmar standard time': 'Asia/Rangoon',
  'se asia standard time': 'Asia/Bangkok',
  'china standard time': 'Asia/Shanghai',
  'singapore standard time': 'Asia/Singapore',
  'taipei standard time': 'Asia/Taipei',
  'w. australia standard time': 'Australia/Perth',
  'korea standard time': 'Asia/Seoul',
  'tokyo standard time': 'Asia/Tokyo',
  'cen. australia standard time': 'Australia/Adelaide',
  'aus central standard time': 'Australia/Darwin',
  'e. australia standard time': 'Australia/Brisbane',
  'aus eastern standard time': 'Australia/Sydney',
  'tasmania standard time': 'Australia/Hobart',
  'west pacific standard time': 'Pacific/Port_Moresby',
  'central pacific standard time': 'Pacific/Guadalcanal',
  'new zealand standard time': 'Pacific/Auckland',
  'fiji standard time': 'Pacific/Fiji',
  'tonga standard time': 'Pacific/Tongatapu',
};

/** Zone names as other apps write them, and the IANA zone each is (null: none found). */
const resolved = new Map<string, string | null>();

/**
 * The IANA zone a zone name of another app means: an IANA name, an older one, a Windows name
 * ("Romance Standard Time", "(UTC+01:00) Brussels, Copenhagen…"), or a name with an IANA one in it
 * ("/example.org/Europe/Paris"). null when none is found: the event is then shown in the zone the
 * calendar shows, rather than not at all. After Proton's getSupportedTimezone.
 */
export function ianaZone(name: string): string | null {
  const known = resolved.get(name);
  if (known !== undefined) {
    return known;
  }
  let zone: string | null = null;
  if (isZone(name)) {
    zone = name;
  } else {
    // "(UTC+01:00) Amsterdam, Berlin" and "Romance Standard Time (UTC+01:00)": the name without its offset.
    const match = /^\((?:UTC|GMT)[^)]*\)\s*(.*)$|^(.*?)\s*\((?:UTC|GMT)[^)]*\)$/i.exec(name.trim());
    const stripped = (match ? (match[1] ?? match[2]) : name).trim().toLowerCase();
    // Outlook numbers the zones it exports ("Romance Standard Time 1").
    zone = WINDOWS_ZONES[stripped] ?? WINDOWS_ZONES[stripped.replace(/\s+\d+$/, '')] ?? null;
    const zones = (Intl.supportedValuesOf?.('timeZone') ?? []).filter((iana) => iana.includes('/'));
    zone ??=
      zones.filter((iana) => stripped.includes(iana.toLowerCase())).sort((a, b) => b.length - a.length)[0] ?? null;
    // Windows' own labels list cities ("Brussels, Copenhagen, Madrid, Paris"): the first a zone is named after.
    if (!zone) {
      const at = (iana: string) =>
        ` ${stripped.replace(/[^\p{L}]+/gu, ' ')} `.indexOf(` ${cityOf(iana).toLowerCase()} `);
      zone = zones.filter((iana) => at(iana) >= 0).sort((a, b) => at(a) - at(b))[0] ?? null;
    }
  }
  resolved.set(name, zone);
  return zone;
}

/** RFC 8984 §4.7.2, the parts read: a zone an event defines itself, as iCalendar's VTIMEZONE. */
export interface CustomZone {
  tzId?: string;
  standard?: { offsetTo?: string }[] | null;
  daylight?: { offsetTo?: string }[] | null;
}

/**
 * The IANA zone a zone an event defines means: the one it names, else one at its standard offset
 * (its summer time, if it has one, is not followed). null when neither is found.
 */
export function zoneOfDefinition(custom: CustomZone): string | null {
  const named = custom.tzId ? ianaZone(custom.tzId) : null;
  if (named) {
    return named;
  }
  const offset = /^([+-])(\d{2}):?(\d{2})/.exec(custom.standard?.[0]?.offsetTo ?? '');
  if (!offset) {
    return null;
  }
  const [, sign, hours, minutes] = offset;
  // Etc/GMT zones count the other way: Etc/GMT-1 is an hour ahead of UTC.
  if (minutes === '00') {
    return Number(hours) === 0 ? 'Etc/UTC' : `Etc/GMT${sign === '+' ? '-' : '+'}${Number(hours)}`;
  }
  const fixed = `${sign}${hours}:${minutes}`;
  return isZone(fixed) ? fixed : null;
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

/**
 * The instant a wall-clock time ("YYYY-MM-DDTHH:mm") names in `zone`. Across a clock change, as
 * RFC 5545 §3.3.5 reads it: a time the clocks go through twice is the first, one they skip is
 * read with the offset before the change (02:30 on a night the clocks go from 02:00 to 03:00 is 03:30).
 */
export function instantOf(local: string, zone: string): Date {
  const wall = wallMinutes(local);
  const guess = wall * 60_000;
  // The offsets a day either side: the same but on the night of a change.
  const before = offsetMinutes(zone, new Date(guess - 864e5));
  const after = offsetMinutes(zone, new Date(guess + 864e5));
  const instants = [...new Set([before, after])]
    .map((offset) => guess - offset * 60_000)
    .filter((instant) => wallMinutesAt(new Date(instant), zone) === wall)
    .sort((a, b) => a - b);
  return new Date(instants[0] ?? guess - before * 60_000);
}

/** Minutes since the epoch of the wall-clock time in `zone` at `instant`, as if in UTC: DST-proof arithmetic. */
export function wallMinutesAt(instant: Date, zone: string): number {
  // From the fields themselves: a local Date would shift a time the device's own clock change skips.
  const w = wallParts(instant, zone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) / 60_000;
}
