import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import { sameAddress } from '../format';
import type { Contact } from '../types';
import { en } from './en';
import { type Forms, fr, type Messages } from './fr';

export type Lang = 'fr' | 'en';

/** Each language is listed under its own name. */
export const LANGUAGES: Record<Lang, string> = { fr: 'Français', en: 'English' };

const MESSAGES: Record<Lang, Messages> = { fr, en };
const LOCALES: Record<Lang, string> = { fr: 'fr-FR', en: 'en-US' };
const STORAGE_KEY = 'amana-lang';

export interface I18n {
  lang: Lang;
  t: Messages;
  /** Time today, "Yesterday", day and month this year, numeric date before. */
  formatShort(iso: string): string;
  formatFull(iso: string): string;
  /** "1 234 conversations": the right form, with `{n}` replaced by the formatted count. */
  plural(count: number, forms: Forms): string;
  /** "Camille, Hugo and 48 others": keeps one-line recipient lists readable. */
  summarizeContacts(contacts: { name: string }[], visible?: number): string;
  /** The account owner is always shown as "Me". */
  displayName(contact: Contact, me: Contact): string;
  /** File size in the largest fitting unit: "248 ko", "2,1 Mo". */
  formatSize(bytes: number): string;
}

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

export function createI18n(lang: Lang): I18n {
  const t = MESSAGES[lang];
  const locale = LOCALES[lang];
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
  const dayMonth = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' });
  const numeric = new Intl.DateTimeFormat(locale, { dateStyle: 'short' });
  const full = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' });
  const number = new Intl.NumberFormat(locale);
  const rules = new Intl.PluralRules(locale);

  return {
    lang,
    t,
    formatShort(iso) {
      const date = new Date(iso);
      const now = new Date();
      if (sameDay(date, now)) {
        return time.format(date);
      }
      const yesterday = new Date(now);
      yesterday.setDate(now.getDate() - 1);
      if (sameDay(date, yesterday)) {
        return t.yesterday;
      }
      if (date.getFullYear() === now.getFullYear()) {
        return dayMonth.format(date);
      }
      return numeric.format(date);
    },
    formatFull: (iso) => full.format(new Date(iso)),
    plural: (count, [one, other]) => (rules.select(count) === 'one' ? one : other).replace('{n}', number.format(count)),
    summarizeContacts(contacts, visible = 2) {
      const names = (list: { name: string }[]) => list.map((c) => c.name).join(', ');
      if (contacts.length <= visible + 1) {
        return names(contacts);
      }
      return t.andOthers(names(contacts.slice(0, visible)), number.format(contacts.length - visible));
    },
    displayName: (contact, me) => (sameAddress(contact, me) ? t.me : contact.name),
    formatSize(bytes) {
      const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte'];
      const power = Math.min(Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)), units.length - 1);
      return new Intl.NumberFormat(locale, {
        style: 'unit',
        unit: units[power],
        unitDisplay: 'short',
        maximumFractionDigits: power < 2 ? 0 : 1,
      }).format(bytes / 1024 ** power);
    },
  };
}

function initialLang(): Lang {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'fr' || stored === 'en') {
      return stored;
    }
  } catch {
    // Storage unavailable: fall back to the browser language.
  }
  return navigator.language.toLowerCase().startsWith('fr') ? 'fr' : 'en';
}

const I18nContext = createContext<(I18n & { setLang: (lang: Lang) => void }) | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLang] = useState<Lang>(initialLang);
  const i18n = useMemo(() => ({ ...createI18n(lang), setLang }), [lang]);

  useEffect(() => {
    document.documentElement.lang = lang;
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch {
      // Ignore: the language simply won't persist.
    }
  }, [lang]);

  return <I18nContext.Provider value={i18n}>{children}</I18nContext.Provider>;
}

/** The same language, with some texts replaced: the mail's when its rows are messages (Messages.byMessage). */
export function I18nOverride({ t, children }: { t: Messages; children: ReactNode }) {
  const i18n = useI18n();
  const value = useMemo(() => ({ ...i18n, t }), [i18n, t]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  const i18n = useContext(I18nContext);
  if (!i18n) {
    throw new Error('useI18n must be used inside <I18nProvider>');
  }
  return i18n;
}
