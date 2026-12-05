import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { locale, t } from '../i18n';
import { themed } from '../shared/theme';
import { isoDate, sameDay, sameMonth, weeksOf } from './dates';
import { eventsOn, isToday } from './layout';
import { capitalized, EventCard, useSwipe } from './parts';
import { c, colorOf, cs } from './theme';
import type { Calendar, CalendarEvent } from './types';

const weekdayShort = new Intl.DateTimeFormat(locale, { weekday: 'short' });
const dayTitle = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' });
const dayLabel = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

/**
 * A month as a grid, a dot per calendar with events each day, and under it the day chosen as a
 * list: a second tap on a day opens it on its own.
 */
export function MonthView({
  month,
  selected,
  events,
  calendarOf,
  select,
  openDay,
  openEvent,
  previous,
  next,
}: {
  month: Date;
  selected: Date;
  events: CalendarEvent[];
  calendarOf: (e: CalendarEvent) => Calendar | undefined;
  select: (day: Date) => void;
  openDay: (day: Date) => void;
  openEvent: (e: CalendarEvent) => void;
  previous: () => void;
  next: () => void;
}) {
  const swipe = useSwipe(previous, next);
  const weeks = weeksOf(month);
  const chosen = eventsOn(events, selected);
  return (
    <ScrollView contentContainerStyle={{ paddingBottom: 96 }}>
      <View {...swipe} style={grid.card}>
        <View style={{ flexDirection: 'row' }}>
          {weeks[0].map((day) => (
            <Text key={isoDate(day)} style={[cs.weekday, grid.head]}>
              {weekdayShort.format(day).replace('.', '').slice(0, 2)}
            </Text>
          ))}
        </View>
        {weeks.map((week, w) => (
          <View key={isoDate(week[0])} style={[{ flexDirection: 'row' }, w > 0 && grid.rowLine]}>
            {week.map((day, d) => {
              const inMonth = sameMonth(day, month);
              const today = isToday(day);
              const isChosen = sameDay(day, selected);
              // One dot per calendar with events that day, up to three.
              const colors = [...new Set(eventsOn(events, day).map((e) => colorOf(calendarOf(e))))].slice(0, 3);
              return (
                <Pressable
                  key={isoDate(day)}
                  accessibilityRole="button"
                  accessibilityLabel={capitalized(dayLabel.format(day))}
                  accessibilityState={{ selected: isChosen }}
                  onPress={() => (isChosen ? openDay(day) : select(day))}
                  style={({ pressed }) => [
                    grid.cell,
                    d > 0 && grid.colLine,
                    isChosen && !today && { backgroundColor: c.accentSoft },
                    pressed && { opacity: 0.6 },
                  ]}
                >
                  <View style={[grid.date, today && { backgroundColor: c.accent }]}>
                    <Text
                      style={[
                        grid.dateText,
                        !inMonth && { color: c.faint },
                        isChosen && { color: c.accentText, fontWeight: '700' },
                        today && { color: c.onAccent, fontWeight: '700' },
                      ]}
                    >
                      {day.getDate()}
                    </Text>
                  </View>
                  <View style={grid.dots}>
                    {colors.map((color) => (
                      <View key={color} style={[grid.dot, { backgroundColor: color, opacity: inMonth ? 1 : 0.4 }]} />
                    ))}
                  </View>
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
      <View style={{ paddingHorizontal: 18, paddingTop: 22, gap: 12 }}>
        <Pressable accessibilityRole="button" onPress={() => openDay(selected)}>
          <Text accessibilityRole="header" style={{ fontSize: 18, fontWeight: '700', color: c.ink }}>
            {capitalized(dayTitle.format(selected))}
          </Text>
        </Pressable>
        {chosen.length === 0 ? (
          <Text style={cs.cardMeta}>{t.dayEmpty}</Text>
        ) : (
          chosen.map((e) => (
            <EventCard
              key={`${e.id}/${e.occurrence ?? ''}`}
              event={e}
              day={selected}
              calendar={calendarOf(e)}
              onPress={() => openEvent(e)}
            />
          ))
        )}
      </View>
    </ScrollView>
  );
}

const grid = themed(() => ({
  card: {
    marginHorizontal: 14,
    borderRadius: 18,
    backgroundColor: c.card,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
    overflow: 'hidden',
  },
  head: { flex: 1, textAlign: 'center', paddingVertical: 10 },
  rowLine: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.line },
  colLine: { borderLeftWidth: StyleSheet.hairlineWidth, borderColor: c.line },
  cell: { flex: 1, minHeight: 56, alignItems: 'center', paddingTop: 6, gap: 4 },
  date: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  dateText: { fontSize: 14, color: c.ink, fontVariant: ['tabular-nums'] },
  dots: { flexDirection: 'row', gap: 3, height: 6 },
  dot: { width: 5, height: 5, borderRadius: 3 },
}));
