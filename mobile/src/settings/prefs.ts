import { Platform } from 'react-native';
import { store } from '../shared/store';

/**
 * The person's preferences on this device: in the browser's storage on the web, where the device's
 * keychain is not there, in the app's secure storage otherwise.
 */
const KEY = 'amana-preferences';

export interface Preferences {
  /** The calendar view shown when the calendar opens. */
  calendarView: 'month' | 'week' | 'list' | 'day';
}

const DEFAULTS: Preferences = { calendarView: 'month' };

async function read(): Promise<string | null> {
  if (Platform.OS === 'web') {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(KEY);
  }
  return store.get(KEY).catch(() => null);
}

async function write(value: string) {
  if (Platform.OS === 'web') {
    localStorage.setItem(KEY, value);
  } else {
    await store.set(KEY, value);
  }
}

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
  return next;
}
