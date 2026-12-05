import { store } from '../shared/store';

/** The person's preferences on this device, kept between launches. */
const KEY = 'amana-preferences';

export interface Preferences {
  /** The calendar view shown when the calendar opens. */
  calendarView: 'month' | 'week' | 'list' | 'day';
}

const DEFAULTS: Preferences = { calendarView: 'month' };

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
  return next;
}
