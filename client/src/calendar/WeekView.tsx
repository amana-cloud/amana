import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import { daysOfWeek, isoDate, sameDay } from './dates';

interface Props {
  day: Date;
  today: Date;
}

/** Height of an hour, in px: the grid and the line marking the time share it. */
const HOUR = 48;
const HOURS = Array.from({ length: 24 }, (_, h) => h);

/** The time now, refreshed every minute: the line marking it moves on its own. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(tick);
  }, []);
  return now;
}

/** A week, hour by hour. It opens scrolled to the morning, the night above. */
export function WeekView({ day, today }: Props) {
  const { lang } = useI18n();
  const now = useNow();
  const days = daysOfWeek(day);
  const scrollRef = useRef<HTMLDivElement>(null);
  const weekday = new Intl.DateTimeFormat(lang, { weekday: 'short' });
  const fullDate = new Intl.DateTimeFormat(lang, { dateStyle: 'full' });
  const hour = new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' });
  const offset =
    new Intl.DateTimeFormat(lang, { timeZoneName: 'shortOffset' })
      .formatToParts(now)
      .find((p) => p.type === 'timeZoneName')?.value ?? '';

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 7 * HOUR;
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Both rows keep room for the scrollbar, so the days line up with their columns. */}
      <div className="border-line grid [scrollbar-gutter:stable] grid-cols-[3.5rem_repeat(7,minmax(0,1fr))] overflow-hidden border-b">
        <span className="text-fg-muted self-end px-1 pb-1 text-[10px]">{offset}</span>
        {days.map((d) => {
          const isToday = sameDay(d, today);
          return (
            <h2
              key={isoDate(d)}
              aria-current={isToday ? 'date' : undefined}
              className="flex items-baseline justify-center gap-1.5 py-2 text-sm font-normal max-sm:flex-col max-sm:items-center max-sm:gap-0.5"
            >
              <span aria-hidden="true" className={cx('text-fg-muted', isToday && 'text-fg font-medium')}>
                {weekday.format(d)}
              </span>
              <span
                aria-hidden="true"
                className={cx(
                  'grid min-w-7 place-items-center rounded-md px-1 py-0.5 font-semibold tabular-nums',
                  isToday && 'bg-primary text-on-primary',
                )}
              >
                {d.getDate()}
              </span>
              <span className="sr-only">{fullDate.format(d)}</span>
            </h2>
          );
        })}
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto">
        <div className="relative grid grid-cols-[3.5rem_repeat(7,minmax(0,1fr))]" style={{ height: 24 * HOUR }}>
          <div aria-hidden="true" className="relative">
            {HOURS.slice(1).map((h) => (
              <span
                key={h}
                className="text-fg-muted absolute right-2 -translate-y-1/2 text-[11px] tabular-nums"
                style={{ top: h * HOUR }}
              >
                {hour.format(new Date(2000, 0, 1, h))}
              </span>
            ))}
          </div>
          {days.map((d) => (
            <div
              key={isoDate(d)}
              className="border-line relative border-l"
              style={{
                backgroundImage: 'linear-gradient(to bottom, var(--color-line) 1px, transparent 1px)',
                backgroundSize: `100% ${HOUR}px`,
              }}
            >
              {sameDay(d, now) && (
                <div
                  aria-hidden="true"
                  data-testid="now"
                  className="bg-danger-emphasis absolute inset-x-0 z-10 h-0.5 before:absolute before:-top-1 before:-left-1 before:size-2.5 before:rounded-full before:bg-inherit"
                  style={{ top: ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR }}
                />
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
