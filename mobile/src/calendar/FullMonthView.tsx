import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { locale, t } from '../i18n';
import { isoDate, sameMonth, weeksOf } from './dates';
import { inBand, isToday, monthBars } from './layout';
import { capitalized, isOff, Tint, useSwipe } from './parts';
import { c, colorOf, cs } from './theme';
import type { Calendar, CalendarEvent } from './types';

const weekdayShort = new Intl.DateTimeFormat(locale, { weekday: 'short' });
const dayLabel = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' });

/** Room above a day's events for its date, and the height of each event's line. */
const DATE = 24;
const LINE = 17;

/**
 * The month on the whole screen: each day with its events' titles, those over several days as
 * bars across them, and how many more a day holds than it can show. A tap opens the day.
 */
export function FullMonthView({
  month,
  events,
  calendarOf,
  openDay,
  previous,
  next,
}: {
  month: Date;
  events: CalendarEvent[];
  calendarOf: (e: CalendarEvent) => Calendar | undefined;
  openDay: (day: Date) => void;
  previous: () => void;
  next: () => void;
}) {
  const swipe = useSwipe(previous, next);
  const weeks = weeksOf(month);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const column = size.width / 7;
  const rowHeight = size.height ? (size.height - 30) / weeks.length : 0;
  // Lines a day has room for; the last is kept for "+n" when there are more.
  const lines = Math.max(1, Math.floor((rowHeight - DATE - 4) / LINE));

  return (
    <View
      {...swipe}
      style={{ flex: 1, marginHorizontal: 8, marginBottom: 8 }}
      onLayout={(e) => setSize({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
    >
      <View style={{ flexDirection: 'row', height: 30, alignItems: 'center' }}>
        {weeks[0].map((day) => (
          <Text key={isoDate(day)} style={[cs.weekday, { flex: 1, textAlign: 'center' }]}>
            {weekdayShort.format(day).replace('.', '').slice(0, 2)}
          </Text>
        ))}
      </View>
      {rowHeight > 0 &&
        weeks.map((week) => {
          const bars = monthBars(events, week);
          const crowded = (i: number) => bars.filter((o) => o.from <= i && i <= o.to).length > lines;
          // On a crowded day the last line says how many more; elsewhere every line shows an event.
          const shown = new Set(
            bars.filter((b) => {
              const days = Array.from({ length: b.to - b.from + 1 }, (_, i) => b.from + i);
              return b.row < (days.some(crowded) ? lines - 1 : lines);
            }),
          );
          return (
            <View key={isoDate(week[0])} style={[full.week, { height: rowHeight }]}>
              {week.map((day, d) => {
                const today = isToday(day);
                const all = bars.filter((b) => b.from <= d && d <= b.to);
                const more = all.filter((b) => !shown.has(b)).length;
                return (
                  <Pressable
                    key={isoDate(day)}
                    accessibilityRole="button"
                    accessibilityLabel={`${capitalized(dayLabel.format(day))}${all.length ? `, ${all.length}` : ''}`}
                    onPress={() => openDay(day)}
                    style={({ pressed }) => [
                      full.day,
                      d > 0 && full.dayLine,
                      pressed && { backgroundColor: '#f1eff5' },
                    ]}
                  >
                    <View style={[full.date, today && { backgroundColor: c.accent }]}>
                      <Text
                        style={[
                          full.dateText,
                          !sameMonth(day, month) && { color: c.faint },
                          today && { color: '#fff', fontWeight: '700' },
                        ]}
                      >
                        {day.getDate()}
                      </Text>
                    </View>
                    {more > 0 && (
                      <Text style={[full.more, { top: DATE + (lines - 1) * LINE }]}>{t.moreEvents(more)}</Text>
                    )}
                  </Pressable>
                );
              })}
              {[...shown].map((b) => {
                const color = colorOf(calendarOf(b.event));
                const band = inBand(b.event);
                return (
                  <View
                    key={`${b.event.id}/${b.event.occurrence ?? ''}/${b.from}`}
                    pointerEvents="none"
                    style={[
                      full.bar,
                      {
                        top: DATE + b.row * LINE,
                        left: b.from * column + 2,
                        width: (b.to - b.from + 1) * column - 4,
                        opacity: isOff(b.event) ? 0.45 : 1,
                      },
                      !band && { borderLeftWidth: 2, borderLeftColor: color },
                    ]}
                  >
                    <Tint color={color} opacity={band ? 0.28 : 0.16} />
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="clip"
                      style={[full.barText, isOff(b.event) && { textDecorationLine: 'line-through' }]}
                    >
                      {b.event.title || t.untitled}
                    </Text>
                  </View>
                );
              })}
            </View>
          );
        })}
    </View>
  );
}

const full = StyleSheet.create({
  week: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.line },
  day: { flex: 1, alignItems: 'center', paddingTop: 3 },
  dayLine: { borderLeftWidth: StyleSheet.hairlineWidth, borderColor: c.line },
  date: { width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  dateText: { fontSize: 12, fontWeight: '600', color: c.ink, fontVariant: ['tabular-nums'] },
  bar: {
    position: 'absolute',
    height: LINE - 2,
    borderRadius: 4,
    overflow: 'hidden',
    justifyContent: 'center',
    paddingHorizontal: 3,
  },
  barText: { fontSize: 10, lineHeight: 13, fontWeight: '600', color: c.ink },
  more: { position: 'absolute', left: 4, fontSize: 10, fontWeight: '700', color: c.muted },
});
