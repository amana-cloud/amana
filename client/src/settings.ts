import { type Dispatch, type SetStateAction, useCallback, useEffect, useState } from 'react';
import { CATEGORIES, type SenderRules } from './categories';
import type { MenuMode } from './components/AppRail';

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
  /** Lists show conversations, a row each; off, each message has a row of its own. */
  conversations: boolean;
  /** A browser notification for each message arriving while the app is not in front. */
  notifyNewMail: boolean;
  /** A browser notification for each Timu message for the person (mention, direct) while the app is not in front. */
  notifyChat: boolean;
  /** Seconds a message waits before it leaves, for "Undo" to take it back; 0 sends it at once. */
  undoSend: UndoSend;
  /** New messages are written with formats (bold, lists, links) rather than as plain text. */
  richText: boolean;
  /** The mail's menu, in full or reduced to a rail of icons. */
  mailMenu: MenuMode;
  /** Timu's menu: a rail of icons, or in full like the mail's. */
  timuMenu: MenuMode;
}

export const UNDO_SEND = [0, 5, 10, 20, 30] as const;
export type UndoSend = (typeof UNDO_SEND)[number];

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
    conversations: oneOf(stored.conversations, [true, false], true),
    notifyNewMail: oneOf(stored.notifyNewMail, [true, false], false),
    notifyChat: oneOf(stored.notifyChat, [true, false], false),
    undoSend: oneOf(stored.undoSend, UNDO_SEND, 5),
    richText: oneOf(stored.richText, [true, false], false),
    mailMenu: oneOf(stored.mailMenu, ['full', 'rail'], 'full'),
    timuMenu: oneOf(stored.timuMenu, ['full', 'rail'], 'rail'),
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

const RULES_KEY = 'amana-sender-rules';

/** Rules saved for this account only: the same sender can be sorted differently elsewhere. */
function loadSenderRules(account: string): SenderRules {
  try {
    const stored = JSON.parse(localStorage.getItem(`${RULES_KEY}:${account}`) ?? '{}');
    const ids: string[] = CATEGORIES.map((c) => c.id);
    return Object.fromEntries(
      Object.entries(stored ?? {}).filter(([, category]) => ids.includes(category as string)),
    ) as SenderRules;
  } catch {
    // Storage unavailable or corrupted: no rules.
    return {};
  }
}

/** The "this sender goes to …" choices of the user, kept across visits. */
export function useSenderRules(account: string): [SenderRules, Dispatch<SetStateAction<SenderRules>>] {
  const [rules, setRules] = useState(() => loadSenderRules(account));

  useEffect(() => {
    try {
      localStorage.setItem(`${RULES_KEY}:${account}`, JSON.stringify(rules));
    } catch {
      // Ignore: the rules last until the page is closed.
    }
  }, [account, rules]);

  return [rules, setRules];
}

export function useRecentSearches(account: string) {
  const key = `amana-recent-searches:${account}`;
  const [recent, setRecent] = useState<string[]>(() => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
      return Array.isArray(stored) ? stored.filter((q): q is string => typeof q === 'string').slice(0, 10) : [];
    } catch {
      return [];
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(recent));
    } catch {
      /* Storage is optional. */
    }
  }, [key, recent]);
  const remember = (query: string) => {
    const q = query.trim();
    if (q) {
      setRecent((items) => (items[0] === q ? items : [q, ...items.filter((item) => item !== q)].slice(0, 10)));
    }
  };
  return { recent, remember, remove: (q: string) => setRecent((items) => items.filter((item) => item !== q)) };
}
