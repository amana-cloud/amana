import { store } from '../shared/store';
import type { ThemeChoice } from '../shared/theme';

/** The person's preferences on this device, kept between launches. */
const KEY = 'amana-preferences';

export interface Preferences {
  /** The calendar view shown when the calendar opens. */
  calendarView: 'month' | 'week' | 'list' | 'day';
  /** The time zone the calendar shows (IANA name); null follows the device's. */
  timeZone: string | null;
  /** Light or dark: the phone's choice, or one always. */
  theme: ThemeChoice;
}

const DEFAULTS: Preferences = { calendarView: 'month', timeZone: null, theme: 'system' };

/** Those told of a change, as the calendar is, which stays open under the settings. */
const listeners = new Set<(prefs: Preferences) => void>();

export function onPreferencesChange(listener: (prefs: Preferences) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const read = () => store.get(KEY).catch(() => null);
const write = (value: string) => store.set(KEY, value);

export async function loadPreferences(): Promise<Preferences> {
  try {
    return { ...DEFAULTS, ...JSON.parse((await read()) ?? '{}') };
  } catch {
    return DEFAULTS;
  }
}

export async function savePreferences(change: Partial<Preferences>) {
  const next = { ...(await loadPreferences()), ...change };
  await write(JSON.stringify(next));
  for (const listener of listeners) {
    listener(next);
  }
  return next;
}
