import type { ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { locale, t } from '../i18n';
import { themed } from '../shared/theme';
import { Icon } from '../shared/ui';
import { addDays, isoDate, sameDay, weekOf } from './dates';
import { boundsOf, eventsOn, inBand, isToday, minutesBetween } from './layout';
import { capitalized, EventCard, isOff, lengthText, time, useSwipe } from './parts';
import { c, cs } from './theme';
import type { Calendar, CalendarEvent } from './types';
import { shownAt } from './zone';

const weekdayShort = new Intl.DateTimeFormat(locale, { weekday: 'short' });
const dayLabel = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' });

/** A free stretch between two events is said when it is at least this long, in minutes. */
const SHOWN_GAP = 30;

/**
 * A day as a timeline of cards: whole days first, then each event at its time with how long it
 * lasts, the free time between them, and what the next day holds once the day's are done.
 */
export function DayView({
  day,
  events,
  calendarOf,
  openEvent,
  select,
  previous,
  next,
}: {
  day: Date;
  events: CalendarEvent[];
  calendarOf: (e: CalendarEvent) => Calendar | undefined;
  openEvent: (e: CalendarEvent) => void;
  /** Another day of the week chosen in the strip. */
  select: (day: Date) => void;
  previous: () => void;
  next: () => void;
}) {
  const swipe = useSwipe(previous, next);
  const week = Array.from({ length: 7 }, (_, i) => addDays(weekOf(day), i));
  const list = eventsOn(events, day);
  const tomorrow = eventsOn(events, addDays(day, 1)).filter((e) => !isOff(e));
  const firstTomorrow = tomorrow.find((e) => !inBand(e));
  const today = isToday(day);

  const rows: ReactNode[] = [];
  let lastEnd = null as Date | null;
  for (const e of list) {
    if (!inBand(e) && !isOff(e)) {
      const { start, end } = boundsOf(e);
      // The time free since the previous event ended, when there is enough to say.
      if (lastEnd && minutesBetween(lastEnd, start) >= SHOWN_GAP) {
        rows.push(
          <View key={`gap/${e.id}/${e.occurrence ?? ''}`} style={day_.gap}>
            <View style={day_.gapLine} />
            <Text style={day_.gapText}>{t.freeTime(lengthText(minutesBetween(lastEnd, start)))}</Text>
            <View style={day_.gapLine} />
          </View>,
        );
      }
      lastEnd = !lastEnd || end > lastEnd ? end : lastEnd;
    }
    rows.push(
      <EventCard
        key={`${e.id}/${e.occurrence ?? ''}`}
        event={e}
        day={day}
        calendar={calendarOf(e)}
        onPress={() => openEvent(e)}
        showLength
      />,
    );
  }

  return (
    <View style={{ flex: 1 }} {...swipe}>
      <View accessibilityRole="tablist" style={day_.strip}>
        {week.map((d) => {
          const chosen = sameDay(d, day);
          const busy = eventsOn(events, d).length > 0;
          return (
            <Pressable
              key={isoDate(d)}
              accessibilityRole="tab"
              accessibilityLabel={capitalized(dayLabel.format(d))}
              accessibilityState={{ selected: chosen }}
              aria-selected={chosen}
              onPress={() => select(d)}
              style={({ pressed }) => [day_.chip, chosen && day_.chipOn, pressed && !chosen && { opacity: 0.6 }]}
            >
              <Text style={[day_.chipDay, chosen && { color: c.faint }]}>
                {weekdayShort.format(d).replace('.', '')}
              </Text>
              <Text style={[day_.chipDate, isToday(d) && { color: c.accentText }, chosen && { color: c.canvas }]}>
                {d.getDate()}
              </Text>
              <View style={[day_.chipDot, { opacity: busy ? 1 : 0 }, chosen && { backgroundColor: c.canvas }]} />
            </Pressable>
          );
        })}
      </View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 10, paddingBottom: 96, gap: 12 }}>
        {rows}
        <View style={day_.end}>
          <Icon name="moon" size={20} color={c.accentText} />
          <Text style={[cs.cardMeta, { color: c.ink, fontWeight: '600', textAlign: 'center' }]}>
            {list.length === 0 ? t.dayEmpty : today ? t.dayDone : t.dayDoneOther}
          </Text>
          <Text style={[cs.cardMeta, { textAlign: 'center' }]}>
            {tomorrow.length
              ? t.nextDaySummary(
                  today,
                  tomorrow.length,
                  firstTomorrow ? time.format(shownAt(firstTomorrow.start)) : t.allDayShort,
                )
              : t.nextDayFree(today)}
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

const day_ = themed(() => ({
  strip: { flexDirection: 'row', gap: 6, paddingHorizontal: 14, paddingBottom: 6 },
  chip: { flex: 1, alignItems: 'center', gap: 2, paddingTop: 8, paddingBottom: 7, borderRadius: 16 },
  chipOn: { backgroundColor: c.ink },
  chipDay: { fontSize: 11, fontWeight: '600', color: c.muted, textTransform: 'capitalize' },
  chipDate: { fontSize: 17, fontWeight: '700', color: c.ink, fontVariant: ['tabular-nums'] },
  chipDot: { width: 4, height: 4, borderRadius: 2, backgroundColor: c.accent },
  gap: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingLeft: 64, paddingVertical: 2 },
  gapLine: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: c.line },
  gapText: { fontSize: 11, fontWeight: '600', letterSpacing: 0.6, textTransform: 'uppercase', color: c.muted },
  end: {
    marginTop: 8,
    alignItems: 'center',
    gap: 6,
    padding: 20,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
    backgroundColor: c.fill,
  },
}));
