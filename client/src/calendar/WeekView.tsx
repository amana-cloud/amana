import { useLayoutEffect, useRef, useState } from 'react';
import { Modal, ModalHeader } from '../components/Modal';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import type { CalendarEvent } from '../types';
import { isoDate, sameDay } from './dates';
import { EventChip, eventStyle } from './EventChip';
import { eventKey, type Overflow, placeDay, placeWeek } from './events';
import { offsetOf } from './zone';

interface Props {
  /** The days shown side by side: a week, or one day. */
  days: Date[];
  /** The time now, in the zone shown. */
  now: Date;
  zone: string;
  events: CalendarEvent[];
  colorOf: (event: CalendarEvent) => string;
  /** A click on an empty hour: a new event there (the button does it from the keyboard). */
  onCreateAt: (day: Date, hour: number) => void;
  onOpen: (event: CalendarEvent) => void;
}

/**
 * Overlapping events side by side, at most: narrower, a title no longer reads. Those past it are
 * counted in the last lane ("+3"), and listed from there.
 */
const WEEK_LANES = 3;
const DAY_LANES = 6;

/** Height of an hour, in px: the grid and the line marking the time share it. */
const HOUR = 48;
const HOURS = Array.from({ length: 24 }, (_, h) => h);

/**
 * The hours down the side of the grid: "08:00" on a 24-hour clock, "8 AM" on a
 * 12-hour one, whose minutes would not fit the column.
 */
function hourLabel(lang: string): Intl.DateTimeFormat {
  const { hourCycle } = new Intl.DateTimeFormat(lang, { hour: 'numeric' }).resolvedOptions();
  const twelveHour = hourCycle === 'h11' || hourCycle === 'h12';
  return new Intl.DateTimeFormat(lang, twelveHour ? { hour: 'numeric' } : { hour: '2-digit', minute: '2-digit' });
}

/** A week, or a day, hour by hour. It opens scrolled to the morning, the night above. */
export function WeekView({ days, now, zone, events, colorOf, onCreateAt, onOpen }: Props) {
  const { t, lang } = useI18n();
  const maxLanes = days.length === 1 ? DAY_LANES : WEEK_LANES;
  /** The events a "+N" counts, listed once it is clicked, with their day. */
  const [listed, setListed] = useState<{ day: Date; overflow: Overflow } | null>(null);
  const columns = { gridTemplateColumns: `3.5rem repeat(${days.length}, minmax(0, 1fr))` };
  const scrollRef = useRef<HTMLDivElement>(null);
  const weekday = new Intl.DateTimeFormat(lang, { weekday: 'short' });
  const fullDate = new Intl.DateTimeFormat(lang, { dateStyle: 'full' });
  const hour = hourLabel(lang);
  const offset = offsetOf(zone, lang);
  const time = new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', timeZone: zone });
  const allDay = placeWeek(events, days);
  const layouts = new Map(days.map((d) => [isoDate(d), placeDay(events, d, zone, maxLanes)]));
  const allDayRows = allDay.reduce((rows, p) => Math.max(rows, p.row + 1), 0);

  useLayoutEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 7 * HOUR;
    }
  }, []);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Both rows keep room for the scrollbar, so the days line up with their columns. */}
      <div className="border-line grid [scrollbar-gutter:stable] overflow-hidden border-b" style={columns}>
        <span className="text-fg-muted self-end px-1 pb-1 text-[10px]">{offset}</span>
        {days.map((d) => {
          const isToday = sameDay(d, now);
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

      {allDayRows > 0 && (
        <div
          data-testid="all-day"
          className="border-line grid [scrollbar-gutter:stable] gap-y-0.5 overflow-hidden border-b py-1"
          style={columns}
        >
          {allDay.map(({ event, from, to, row }) => (
            <div
              key={eventKey(event)}
              className="px-0.5"
              style={{ gridColumn: `${from + 2} / ${to + 3}`, gridRow: row + 1 }}
            >
              <EventChip event={event} color={colorOf(event)} onOpen={onOpen} />
            </div>
          ))}
        </div>
      )}

      <div ref={scrollRef} className="min-h-0 flex-1 [scrollbar-gutter:stable] overflow-y-auto">
        <div className="relative grid" style={{ ...columns, height: 24 * HOUR }}>
          <div aria-hidden="true" className="relative">
            {HOURS.slice(1).map((h) => (
              <span
                key={h}
                className="text-fg-muted absolute right-2 -translate-y-1/2 text-[11px] whitespace-nowrap tabular-nums"
                style={{ top: h * HOUR }}
              >
                {hour.format(new Date(2000, 0, 1, h))}
              </span>
            ))}
          </div>
          {days.map((d) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: a shortcut for the pointer; the "New event" button does it from the keyboard.
            <div
              key={isoDate(d)}
              data-testid={`day-${isoDate(d)}`}
              className="border-line relative border-l"
              style={{
                backgroundImage: 'linear-gradient(to bottom, var(--color-line) 1px, transparent 1px)',
                backgroundSize: `100% ${HOUR}px`,
              }}
              onClick={(e) => {
                if (e.target !== e.currentTarget) {
                  return;
                }
                const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
                onCreateAt(d, Math.min(23, Math.max(0, Math.floor(y / HOUR))));
              }}
            >
              {layouts.get(isoDate(d))?.overflows.map((o) => (
                <button
                  type="button"
                  key={`more-${o.top}`}
                  aria-label={t.moreEventsAt(o.events.length, time.format(new Date(o.events[0].start)))}
                  onClick={() => setListed({ day: d, overflow: o })}
                  className="bg-canvas-muted border-line text-fg absolute flex items-start justify-center overflow-hidden rounded-md border px-1 py-0.5 text-xs font-semibold hover:brightness-110"
                  style={{
                    top: (o.top / 60) * HOUR + 1,
                    height: ((o.bottom - o.top) / 60) * HOUR - 2,
                    left: `calc(${(o.lane / o.lanes) * 100}% + 2px)`,
                    width: `calc(${100 / o.lanes}% - 4px)`,
                  }}
                >
                  +{o.events.length}
                </button>
              ))}
              {layouts.get(isoDate(d))?.placed.map((p) => (
                <button
                  type="button"
                  key={eventKey(p.event)}
                  onClick={() => onOpen(p.event)}
                  className={cx(
                    'absolute flex flex-col items-stretch overflow-hidden rounded-md px-1.5 py-0.5 text-left text-xs leading-tight hover:brightness-110',
                    p.continued.before && 'rounded-t-none',
                    p.continued.after && 'rounded-b-none',
                  )}
                  style={{
                    ...eventStyle(colorOf(p.event), p.event),
                    top: (p.top / 60) * HOUR + 1,
                    height: ((p.bottom - p.top) / 60) * HOUR - 2,
                    left: `calc(${(p.lane / p.lanes) * 100}% + 2px)`,
                    width: `calc(${100 / p.lanes}% - 4px)`,
                  }}
                >
                  {p.bottom - p.top < 45 ? (
                    // Too short for two lines: the title, then when it starts.
                    <p className="truncate">
                      <span className="font-medium">{p.event.title || '—'}</span>
                      <span className="text-fg-muted ml-1 tabular-nums">{time.format(new Date(p.event.start))}</span>
                    </p>
                  ) : (
                    <>
                      <p className="truncate font-medium">{p.event.title || '—'}</p>
                      <p className="text-fg-muted truncate tabular-nums">
                        {time.formatRange(new Date(p.event.start), new Date(p.event.end))}
                      </p>
                    </>
                  )}
                </button>
              ))}
              {sameDay(d, now) && (
                <div
                  aria-hidden="true"
                  data-testid="now"
                  className="bg-danger-emphasis pointer-events-none absolute inset-x-0 z-10 h-0.5 before:absolute before:-top-1 before:-left-1 before:size-2.5 before:rounded-full before:bg-inherit"
                  style={{ top: ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR }}
                />
              )}
            </div>
          ))}
        </div>
      </div>
      {listed && (
        <Modal
          label={t.moreEventsTitle(fullDate.format(listed.day))}
          onClose={() => setListed(null)}
          className="w-[min(400px,calc(100vw-32px))]"
        >
          <ModalHeader title={t.moreEventsTitle(fullDate.format(listed.day))} onClose={() => setListed(null)} />
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {listed.overflow.events.map((e) => (
              <li key={eventKey(e)}>
                <button
                  type="button"
                  onClick={() => {
                    setListed(null);
                    onOpen(e);
                  }}
                  className="flex w-full flex-col rounded-md px-2 py-1.5 text-left text-sm hover:brightness-110"
                  style={eventStyle(colorOf(e), e)}
                >
                  <span className="truncate font-medium">{e.title || t.untitledEvent}</span>
                  <span className="text-fg-muted tabular-nums">
                    {time.formatRange(new Date(e.start), new Date(e.end))}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Modal>
      )}
    </div>
  );
}
