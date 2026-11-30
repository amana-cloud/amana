import type { Messages } from '../i18n/fr';
import { type CustomRule, nthOf, WEEK } from './recurrence';

/** A weekday's name: 2024-01-01 was a Monday. */
export const weekdayName = (lang: string, index: number, width: 'long' | 'narrow' = 'long') =>
  new Intl.DateTimeFormat(lang, { weekday: width, timeZone: 'UTC' }).format(new Date(Date.UTC(2024, 0, 1 + index)));

/** "Every 2 weeks on Monday and Thursday, 10 times": a rule the form edits, said. */
export function describeRule(t: Messages, lang: string, rule: CustomRule, base: Date): string {
  const weekday = weekdayName(lang, (base.getUTCDay() + 6) % 7);
  let on = '';
  if (rule.frequency === 'weekly') {
    const days = rule.weekdays.map((d) => weekdayName(lang, WEEK.indexOf(d)));
    on = t.ruleOn(new Intl.ListFormat(lang, { type: 'conjunction' }).format(days));
  } else if (rule.frequency === 'monthly') {
    on = t.ruleOn(
      rule.monthly === 'nth'
        ? t.ruleNth(nthOf(base).nth, weekday)
        : rule.monthly === 'last'
          ? t.ruleLast(weekday)
          : String(base.getUTCDate()),
    );
  }
  const end =
    rule.end.kind === 'until'
      ? t.ruleUntil(
          new Intl.DateTimeFormat(lang, { dateStyle: 'long', timeZone: 'UTC' }).format(
            new Date(`${rule.end.date}T00:00:00Z`),
          ),
        )
      : rule.end.kind === 'count'
        ? t.ruleTimes(rule.end.count)
        : '';
  return `${t.ruleEvery(rule.interval, rule.frequency)}${on}${end}`;
}
