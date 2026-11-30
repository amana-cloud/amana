import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { AppId } from '../apps';
import { AppSwitcher } from '../components/AppSwitcher';
import { IconButton } from '../components/IconButton';
import { Wordmark } from '../components/Logo';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { AccountDetails } from '../types';
import { addDays, isoDate, monthOf, sameDay, sameMonth, weekOf, weeksOf } from './dates';
import { MiniMonth } from './MiniMonth';
import { WeekView } from './WeekView';

interface Props {
  onSwitchApp: (app: AppId) => void;
  loadAccount: () => Promise<AccountDetails>;
  onOpenAdmin: () => void;
}

type View = 'week' | 'month';
const VIEW_KEY = 'amana:calendar-view';

function savedView(): View {
  try {
    return localStorage.getItem(VIEW_KEY) === 'month' ? 'month' : 'week';
  } catch {
    return 'week';
  }
}

/** The calendar: a week hour by hour, or a month. Events come next; for now it is there to find a day. */
export default function CalendarApp({ onSwitchApp, loadAccount, onOpenAdmin }: Props) {
  const { t, lang } = useI18n();
  const today = useMemo(() => new Date(), []);
  const [view, setViewState] = useState<View>(savedView);
  /** The day shown: its week, or its month. */
  const [day, setDay] = useState(today);

  const setView = (next: View) => {
    setViewState(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      // Private browsing: the choice lasts for the visit.
    }
  };

  const step = (direction: 1 | -1) =>
    setDay((d) => (view === 'week' ? addDays(d, 7 * direction) : monthOf(d, direction)));

  const monday = weekOf(day);
  const title =
    view === 'week'
      ? new Intl.DateTimeFormat(lang, { month: 'short', year: 'numeric' }).formatRange(monday, addDays(monday, 6))
      : new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' }).format(day);

  const switcher = (
    <AppSwitcher current="calendar" onSwitch={onSwitchApp} loadAccount={loadAccount} onOpenAdmin={onOpenAdmin} />
  );

  return (
    <div className="bg-sidebar grid h-dvh grid-cols-[var(--sidebar-width)_minmax(0,1fr)] max-lg:grid-cols-[minmax(0,1fr)]">
      <aside className="bg-sidebar text-sidebar-fg flex min-h-0 flex-col p-3 max-lg:hidden">
        <div className="mt-1 mb-5 flex items-center justify-between gap-2">
          <Wordmark className="text-sidebar-fg-active h-10 px-2" />
          {switcher}
        </div>
        <MiniMonth today={today} selected={day} week={view === 'week'} onPick={setDay} />
      </aside>

      <main className="bg-canvas mt-2 flex min-h-0 flex-col overflow-hidden rounded-tl-xl max-lg:m-0 max-lg:rounded-none">
        <header className="border-line flex flex-wrap items-center gap-2 border-b px-4 py-3">
          <div className="hidden max-lg:block">{switcher}</div>
          <button type="button" className="btn btn-secondary h-8" onClick={() => setDay(today)}>
            {t.today}
          </button>
          <IconButton
            icon={ChevronLeft}
            label={view === 'week' ? t.previousWeek : t.previousMonth}
            onClick={() => step(-1)}
          />
          <IconButton icon={ChevronRight} label={view === 'week' ? t.nextWeek : t.nextMonth} onClick={() => step(1)} />
          <h1 className="mr-auto text-xl font-semibold tracking-[-0.01em] first-letter:uppercase">{title}</h1>
          <fieldset className="ring-line flex rounded-md p-0.5 ring-1">
            <legend className="sr-only">{t.calendarViews}</legend>
            {(['week', 'month'] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => setView(v)}
                className={cx(
                  'h-7 rounded-[5px] px-3 text-sm transition-colors',
                  view === v ? 'bg-canvas-inset text-fg font-medium' : 'text-fg-muted hover:text-fg',
                )}
              >
                {v === 'week' ? t.weekView : t.monthView}
              </button>
            ))}
          </fieldset>
        </header>

        {view === 'week' ? (
          <WeekView key={isoDate(weekOf(day))} day={day} today={today} />
        ) : (
          <MonthView
            day={day}
            today={today}
            onOpenDay={(d) => {
              setDay(d);
              setView('week');
            }}
          />
        )}
      </main>
    </div>
  );
}

function MonthView({ day, today, onOpenDay }: { day: Date; today: Date; onOpenDay: (day: Date) => void }) {
  const { lang } = useI18n();
  const weeks = weeksOf(day);
  const title = new Intl.DateTimeFormat(lang, { month: 'long', year: 'numeric' }).format(day);
  const weekday = new Intl.DateTimeFormat(lang, { weekday: 'short' });
  const fullDate = new Intl.DateTimeFormat(lang, { dateStyle: 'full' });

  return (
    <table className="grid min-h-0 flex-1 grid-rows-[auto_1fr] text-sm">
      <caption className="sr-only">{title}</caption>
      <thead className="border-line grid grid-cols-7 border-b">
        <tr className="contents">
          {weeks[0].map((d) => (
            <th key={d.getDay()} scope="col" className="text-fg-muted px-2 py-1.5 text-left text-xs font-medium">
              {weekday.format(d)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="grid auto-rows-fr">
        {weeks.map((week) => (
          <tr key={isoDate(week[0])} className="border-line grid grid-cols-7 border-b last:border-b-0">
            {week.map((d) => {
              const isToday = sameDay(d, today);
              return (
                <td
                  key={isoDate(d)}
                  aria-current={isToday ? 'date' : undefined}
                  className={cx(
                    'border-line border-r p-1.5 align-top last:border-r-0',
                    !sameMonth(d, day) && 'bg-canvas-muted text-fg-muted',
                  )}
                >
                  <button
                    type="button"
                    onClick={() => onOpenDay(d)}
                    className={cx(
                      'grid size-7 place-items-center rounded-full text-[13px] tabular-nums transition-colors',
                      isToday ? 'bg-primary text-on-primary font-semibold' : 'hover:bg-hover',
                    )}
                  >
                    <time dateTime={isoDate(d)} aria-hidden="true">
                      {d.getDate()}
                    </time>
                    <span className="sr-only">{fullDate.format(d)}</span>
                  </button>
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
