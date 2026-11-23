import { useCallback, useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';
export type Density = 'comfortable' | 'compact';
/** "off" shows the list full width and opens conversations in its place. */
export type ReadingPane = 'right' | 'off';

export interface Settings {
  theme: Theme;
  density: Density;
  readingPane: ReadingPane;
  /** Inbox split into Primary / Social / Promotions / Newsletters tabs. */
  categories: boolean;
}

const STORAGE_KEY = 'amana-settings';

function oneOf<T>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

export function loadSettings(): Settings {
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  let stored: Partial<Record<keyof Settings, unknown>> = {};
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
  } catch {
    // Storage unavailable or corrupted: defaults below.
  }
  // Before settings were grouped, the theme had its own key.
  let legacyTheme: string | null = null;
  try {
    legacyTheme = localStorage.getItem('amana-theme');
  } catch {
    // Storage unavailable.
  }
  return {
    theme: oneOf(stored.theme ?? legacyTheme, ['light', 'dark'], systemDark ? 'dark' : 'light'),
    density: oneOf(stored.density, ['comfortable', 'compact'], 'comfortable'),
    readingPane: oneOf(stored.readingPane, ['right', 'off'], 'right'),
    categories: oneOf(stored.categories, [true, false], true),
  };
}

export function useSettings(): [Settings, (patch: Partial<Settings>) => void] {
  const [settings, setSettings] = useState(loadSettings);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // Ignore: settings simply won't persist.
    }
  }, [settings]);

  const update = useCallback((patch: Partial<Settings>) => setSettings((s) => ({ ...s, ...patch })), []);
  return [settings, update];
}
