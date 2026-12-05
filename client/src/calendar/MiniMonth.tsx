import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import { isoDate, isoWeek, monthOf, sameDay, sameMonth, weekOf, weeksOf } from './dates';

interface Props {
  today: Date;
  /** The day shown; its week is outlined when the week is what is shown. */
  selected: Date;
  week: boolean;
  onPick: (day: Date) => void;
}

const NAV =
  'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active grid size-6 place-items-center rounded-sm';

/** The sidebar's month, to jump to a day: it browses on its own, and follows the day shown. */
export function MiniMonth({ today, selected, week, onPick }: Props) {
  const { t, lang } = useI18n();
  const [month, setMonth] = useState(() => monthOf(selected));
  // Moving the main view elsewhere brings this month along.
  const [followed, setFollowed] = useState(selected);
  if (!sameDay(followed, selected)) {
    setFollowed(selected);
    if (!sameMonth(month, selected)) {
      setMonth(monthOf(selected));
    }
  }

  const title = new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' }).format(month);
  const initial = new Intl.DateTimeFormat(lang, { weekday: 'narrow' });
  const weekday = new Intl.DateTimeFormat(lang, { weekday: 'long' });
  const fullDate = new Intl.DateTimeFormat(lang, { dateStyle: 'full' });
  const weeks = weeksOf(month);
  const selectedWeek = isoDate(weekOf(selected));

  return (
    <nav aria-label={t.pickDay} className="text-sidebar-fg mb-5 px-1">
      <div className="mb-1 flex items-center gap-1 pl-1">
        <h2 className="text-sidebar-fg-active mr-auto text-[13px] font-semibold first-letter:uppercase">{title}</h2>
        <button
          type="button"
          className={NAV}
          aria-label={t.previousMonth}
          onClick={() => setMonth((m) => monthOf(m, -1))}
        >
          <ChevronLeft size={16} />
        </button>
        <button type="button" className={NAV} aria-label={t.nextMonth} onClick={() => setMonth((m) => monthOf(m, 1))}>
          <ChevronRight size={16} />
        </button>
      </div>
      <table className="w-full table-fixed text-center text-xs tabular-nums">
        <thead>
          <tr>
            <th scope="col" className="w-7 py-1 font-normal opacity-60">
              <span className="sr-only">{t.weekNumber}</span>
            </th>
            {weeks[0].map((day) => (
              <th key={day.getDay()} scope="col" className="py-1 font-medium">
                <abbr title={weekday.format(day)} className="no-underline">
                  {initial.format(day).toUpperCase()}
                </abbr>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((days) => {
            const current = week && isoDate(days[0]) === selectedWeek;
            return (
              <tr key={isoDate(days[0])} className={cx(current && '[&>td]:bg-sidebar-active')}>
                <th scope="row" className="border-sidebar-line border-r py-0.5 font-normal opacity-60">
                  {isoWeek(days[0])}
                </th>
                {days.map((day) => {
                  const isToday = sameDay(day, today);
                  return (
                    <td key={isoDate(day)} className="p-0.5 last:rounded-r-md first-of-type:rounded-l-md">
                      <button
                        type="button"
                        aria-label={fullDate.format(day)}
                        aria-current={isToday ? 'date' : undefined}
                        aria-pressed={sameDay(day, selected)}
                        onClick={() => onPick(day)}
                        className={cx(
                          'grid h-7 w-full place-items-center rounded-md transition-colors',
                          isToday
                            ? 'bg-sidebar-button text-sidebar-button-fg font-semibold'
                            : 'hover:bg-sidebar-hover hover:text-sidebar-fg-active',
                          !isToday && sameDay(day, selected) && 'ring-sidebar-fg ring-1',
                          !sameMonth(day, month) && !isToday && 'opacity-50',
                        )}
                      >
                        {day.getDate()}
                      </button>
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </nav>
  );
}
