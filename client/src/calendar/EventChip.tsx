import type { CSSProperties } from 'react';
import type { CalendarEvent } from '../types';

/** An event in its calendar's colour: a tint of it, readable in both themes. */
export function eventStyle(color: string): CSSProperties {
  return { backgroundColor: `color-mix(in srgb, ${color} 32%, var(--color-canvas))` };
}

/** One line: a whole-day event, or a timed one in a month's cell (its time first). */
export function EventChip({
  event,
  color,
  time,
  onOpen,
}: {
  event: CalendarEvent;
  color: string;
  time?: string;
  onOpen: (event: CalendarEvent) => void;
}) {
  return (
    <button
      type="button"
      className="block w-full truncate rounded-[4px] px-1.5 py-px text-left text-xs leading-tight font-medium hover:brightness-110"
      style={eventStyle(color)}
      onClick={() => onOpen(event)}
    >
      {time && <span className="text-fg-muted mr-1 font-normal tabular-nums">{time}</span>}
      {event.title || '—'}
    </button>
  );
}
