import { getLocales } from 'expo-localization';
import type { Labels } from '../mail/compose';
import { en } from './en';
import { type Forms, fr, type Messages } from './fr';

export type Lang = 'fr' | 'en';

const MESSAGES: Record<Lang, Messages> = { fr, en };
const LOCALES: Record<Lang, string> = { fr: 'fr-FR', en: 'en-US' };

/** The device's language when the app speaks it, English otherwise. Read once, at start. */
export const lang: Lang = getLocales()[0]?.languageCode === 'fr' ? 'fr' : 'en';
export const locale = LOCALES[lang];
export const t = MESSAGES[lang];

const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
const dayMonth = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' });
const monthYear = new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' });
const full = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' });

/** "samedi 5 décembre 2026 à 06:15". */
export const fullDate = (iso: string) => full.format(new Date(iso));

/** Where a message sits in a list: its group (today, yesterday, a month) and its time or day. */
export function listDate(date: Date, now = new Date()) {
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === now.toDateString()) {
    return { group: t.today, stamp: time.format(date) };
  }
  if (date.toDateString() === yesterday.toDateString()) {
    return { group: t.yesterday, stamp: time.format(date) };
  }
  const month = monthYear.format(date);
  return { group: month[0].toUpperCase() + month.slice(1), stamp: dayMonth.format(date) };
}

/** "3 pièces jointes": the form the language's rules ask for, `{n}` replaced by the count. */
export function plural(count: number, forms: Forms) {
  // Not Intl.PluralRules: Hermes, the engine on Android and iOS, doesn't have it.
  const one = lang === 'fr' ? Math.abs(count) < 2 : count === 1;
  return forms[one ? 0 : 1].replace('{n}', count.toLocaleString(locale));
}

/** Bytes as a person reads them: "820 o", "14 Ko", "2,3 Mo". */
export function formatSize(bytes: number) {
  if (bytes < 1000) {
    return `${bytes} ${t.sizeUnits[0]}`;
  }
  let value = bytes / 1000;
  let unit = 1;
  while (value >= 1000 && unit < t.sizeUnits.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value.toLocaleString(locale, { maximumFractionDigits: value < 10 ? 1 : 0 })} ${t.sizeUnits[unit]}`;
}

/** What a reply or a forward writes above the message it quotes. */
export const composeLabels: Labels = {
  date: fullDate,
  wrote: t.wrote,
  forwarded: t.forwardedHeader,
  noSubject: t.noSubject,
  header: (name, value) =>
    t.labelled({ from: t.from, date: 'Date', subject: t.subject, to: t.to, cc: t.cc }[name], value),
};
