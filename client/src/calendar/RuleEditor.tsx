import { useId } from 'react';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import { type CustomRule, nthOf, WEEK } from './recurrence';
import { weekdayName } from './ruleText';

interface Props {
  rule: CustomRule;
  /** The first occurrence's day (wall-clock, read in UTC): its weekday and date name the monthly choices. */
  base: Date;
  /** The first occurrence's date: a repeat cannot end before it. */
  startDate: string;
  onChange: (rule: CustomRule) => void;
}

const FIELD = 'border-line-emphasis bg-canvas text-fg h-8 rounded-md border px-2 text-sm';
const FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'] as const;

/** A repeat beyond the usual ones: every N days, weeks on some days, months, years; until a date, or N times. */
export function RuleEditor({ rule, base, startDate, onChange }: Props) {
  const { t, lang } = useI18n();
  const endName = useId();
  const set = (change: Partial<CustomRule>) => onChange({ ...rule, ...change });
  const weekday = weekdayName(lang, (base.getUTCDay() + 6) % 7);
  const { nth, last } = nthOf(base);
  const untilDate = rule.end.kind === 'until' ? rule.end.date : startDate;
  const count = rule.end.kind === 'count' ? rule.end.count : 10;

  return (
    <div className="bg-canvas-muted col-span-2 flex flex-col gap-3 rounded-md p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span>{t.repeatEvery}</span>
        <input
          type="number"
          min={1}
          max={99}
          className={`${FIELD} w-16`}
          aria-label={t.repeatInterval}
          value={rule.interval}
          onChange={(e) => set({ interval: Math.min(99, Math.max(1, Number(e.target.value) || 1)) })}
        />
        <select
          className={FIELD}
          aria-label={t.repeatUnit}
          value={rule.frequency}
          onChange={(e) => set({ frequency: e.target.value as CustomRule['frequency'] })}
        >
          {FREQUENCIES.map((f) => (
            <option key={f} value={f}>
              {t.repeatUnits(rule.interval)[f]}
            </option>
          ))}
        </select>
      </div>

      {rule.frequency === 'weekly' && (
        <fieldset className="m-0 flex flex-wrap gap-1 border-0 p-0">
          <legend className="sr-only">{t.repeatOnWeekdays}</legend>
          {WEEK.map((day, i) => {
            const on = rule.weekdays.includes(day);
            return (
              <button
                key={day}
                type="button"
                aria-pressed={on}
                aria-label={weekdayName(lang, i)}
                title={weekdayName(lang, i)}
                className={cx(
                  'grid size-8 place-items-center rounded-full border text-xs font-semibold',
                  on ? 'bg-accent-emphasis border-accent-emphasis text-canvas' : 'border-line-emphasis bg-canvas',
                )}
                // At least one day: the last one stays.
                onClick={() =>
                  set({
                    weekdays: on
                      ? rule.weekdays.length > 1
                        ? rule.weekdays.filter((d) => d !== day)
                        : rule.weekdays
                      : WEEK.filter((d) => d === day || rule.weekdays.includes(d)),
                  })
                }
              >
                {weekdayName(lang, i, 'narrow')}
              </button>
            );
          })}
        </fieldset>
      )}

      {rule.frequency === 'monthly' && (
        <select
          className={`${FIELD} self-start`}
          aria-label={t.repeatMonthDay}
          value={rule.monthly}
          onChange={(e) => set({ monthly: e.target.value as CustomRule['monthly'] })}
        >
          <option value="date">{t.repeatMonthDate(base.getUTCDate())}</option>
          {nth <= 4 && <option value="nth">{t.repeatMonthNth(nth, weekday)}</option>}
          {last && <option value="last">{t.repeatMonthLast(weekday)}</option>}
        </select>
      )}

      <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
        <legend className="mb-1 font-semibold">{t.repeatEnds}</legend>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name={endName}
            checked={rule.end.kind === 'never'}
            onChange={() => set({ end: { kind: 'never' } })}
          />
          {t.repeatNever}
        </label>
        <span className="flex items-center gap-2">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={endName}
              checked={rule.end.kind === 'until'}
              onChange={() => set({ end: { kind: 'until', date: untilDate } })}
            />
            {t.repeatOnDate}
          </label>
          <input
            type="date"
            className={FIELD}
            aria-label={t.repeatUntilDate}
            min={startDate}
            value={untilDate}
            onChange={(e) => e.target.value && set({ end: { kind: 'until', date: e.target.value } })}
          />
        </span>
        <span className="flex items-center gap-2">
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name={endName}
              checked={rule.end.kind === 'count'}
              onChange={() => set({ end: { kind: 'count', count } })}
            />
            {t.repeatAfter}
          </label>
          <input
            type="number"
            min={1}
            max={999}
            className={`${FIELD} w-16`}
            aria-label={t.repeatCount}
            value={count}
            onChange={(e) =>
              set({ end: { kind: 'count', count: Math.min(999, Math.max(1, Number(e.target.value) || 1)) } })
            }
          />
          <span>{t.repeatTimesUnit}</span>
        </span>
      </fieldset>
    </div>
  );
}
