import { type ComponentRef, useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { locale, t } from '../i18n';
import { themed } from '../shared/theme';
import { isoDate } from './dates';
import { bandBars, isToday, placeDay } from './layout';
import { capitalized, isOff, myStatus, Tint, time, useSwipe } from './parts';
import { c, colorOf, cs, HOUR } from './theme';
import type { Calendar, CalendarEvent } from './types';
import { shownAt, shownNow } from './zone';

const weekdayShort = new Intl.DateTimeFormat(locale, { weekday: 'short' });
const dayLabel = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' });
const GUTTER = 44;
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const BAR = 22;

/** Minutes since midnight now, kept current while the grid shows. */
function useNow() {
  const [now, setNow] = useState(shownNow);
  useEffect(() => {
    const timer = setInterval(() => setNow(shownNow()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * Days side by side on their hours: events as tinted blocks where they fall, whole days and longer
 * events in a band above, the time now as a line across today. A tap on an empty hour starts an
 * event there; one on a day's name opens that day.
 */
export function WeekView({
  days,
  events,
  calendarOf,
  openEvent,
  openDay,
  createAt,
  previous,
  next,
}: {
  days: Date[];
  events: CalendarEvent[];
  calendarOf: (e: CalendarEvent) => Calendar | undefined;
  openEvent: (e: CalendarEvent) => void;
  openDay: (day: Date) => void;
  createAt?: (start: Date) => void;
  previous: () => void;
  next: () => void;
}) {
  const swipe = useSwipe(previous, next);
  const now = useNow();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [width, setWidth] = useState(0);
  const column = width ? (width - GUTTER) / days.length : 0;
  const bars = bandBars(events, days);
  const rows = bars.length ? Math.max(...bars.map((b) => b.row)) + 1 : 0;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();

  // Opens on the working day: an hour before now when today shows, else from eight.
  const first = isoDate(days[0]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: placed again when other days show, not each minute.
  useEffect(() => {
    const showsToday = days.some(isToday);
    const hour = showsToday ? Math.max(0, now.getHours() - 1) : 8;
    scroll.current?.scrollTo({ y: hour * HOUR, animated: false });
  }, [first, days.length]);

  return (
    <View style={{ flex: 1 }} {...swipe} onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      <View style={week.head}>
        <View style={{ width: GUTTER }} />
        {days.map((day) => {
          const today = isToday(day);
          return (
            <Pressable
              key={isoDate(day)}
              accessibilityRole="button"
              accessibilityLabel={capitalized(dayLabel.format(day))}
              onPress={() => openDay(day)}
              style={({ pressed }) => [{ flex: 1, alignItems: 'center', gap: 2 }, pressed && { opacity: 0.6 }]}
            >
              <Text style={[cs.weekday, today && { color: c.accentText }]}>
                {weekdayShort.format(day).replace('.', '').slice(0, 2)}
              </Text>
              <View style={[week.date, today && { backgroundColor: c.accent }]}>
                <Text style={[week.dateText, today && { color: c.onAccent }]}>{day.getDate()}</Text>
              </View>
            </Pressable>
          );
        })}
      </View>
      {rows > 0 && (
        <View style={[week.band, { height: rows * (BAR + 3) + 6 }]}>
          {bars.map((bar) => {
            const color = colorOf(calendarOf(bar.event));
            return (
              <Pressable
                key={`${bar.event.id}/${bar.event.occurrence ?? ''}`}
                accessibilityRole="button"
                accessibilityLabel={bar.event.title || t.untitled}
                onPress={() => openEvent(bar.event)}
                style={[
                  week.bar,
                  {
                    left: GUTTER + bar.from * column + 2,
                    width: (bar.to - bar.from + 1) * column - 4,
                    top: 3 + bar.row * (BAR + 3),
                    opacity: isOff(bar.event) ? 0.5 : 1,
                  },
                ]}
              >
                <Tint color={color} opacity={0.22} />
                <Text numberOfLines={1} style={week.barText}>
                  {bar.event.title || t.untitled}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
      <ScrollView ref={scroll} contentContainerStyle={{ paddingBottom: 96 }}>
        <View style={{ height: 24 * HOUR, flexDirection: 'row' }}>
          <View style={{ width: GUTTER }}>
            {HOURS.slice(1).map((h) => (
              <Text key={h} style={[cs.hour, { position: 'absolute', top: h * HOUR - 7, right: 8 }]}>
                {`${String(h).padStart(2, '0')}:00`}
              </Text>
            ))}
          </View>
          {days.map((day) => {
            const today = isToday(day);
            return (
              <Pressable
                key={isoDate(day)}
                accessible={false}
                onPress={(e) => {
                  const hour = Math.floor(e.nativeEvent.locationY / HOUR);
                  createAt?.(new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour));
                }}
                style={[week.column, today && { backgroundColor: c.tint }]}
              >
                {HOURS.map((h) => (
                  <View key={h} style={[week.hourLine, { top: h * HOUR }]} />
                ))}
                {placeDay(events, day).map((p) => {
                  const color = colorOf(calendarOf(p.event));
                  const pending = myStatus(p.event) === 'needs-action' && !p.event.cancelled;
                  const tall = (p.height / 60) * HOUR >= 40;
                  return (
                    <Pressable
                      key={`${p.event.id}/${p.event.occurrence ?? ''}`}
                      accessibilityRole="button"
                      accessibilityLabel={`${p.event.title || t.untitled}, ${time.format(shownAt(p.event.start))}`}
                      onPress={() => openEvent(p.event)}
                      style={[
                        week.block,
                        {
                          top: (p.top / 60) * HOUR + 1,
                          height: Math.max(18, (p.height / 60) * HOUR - 2),
                          left: `${(p.column / p.columns) * 100}%`,
                          width: `${100 / p.columns}%`,
                          opacity: isOff(p.event) ? 0.5 : 1,
                        },
                        pending && { borderStyle: 'dashed', borderWidth: 1, borderColor: color },
                      ]}
                    >
                      <Tint color={color} opacity={0.24} />
                      <Text
                        // As many lines as the block holds, as Google Calendar wraps a title.
                        numberOfLines={Math.max(
                          1,
                          Math.floor(((p.height / 60) * HOUR - 6) / 14) - (tall && days.length === 1 ? 1 : 0),
                        )}
                        style={[week.blockTitle, isOff(p.event) && { textDecorationLine: 'line-through' }]}
                      >
                        {p.event.title || t.untitled}
                      </Text>
                      {tall && days.length === 1 && (
                        <Text numberOfLines={1} style={week.blockTime}>
                          {`${time.format(shownAt(p.event.start))} – ${time.format(shownAt(p.event.end))}`}
                        </Text>
                      )}
                    </Pressable>
                  );
                })}
                {today && (
                  <View pointerEvents="none" style={[week.now, { top: (nowMinutes / 60) * HOUR }]}>
                    <View style={week.nowDot} />
                  </View>
                )}
              </Pressable>
            );
          })}
        </View>
      </ScrollView>
    </View>
  );
}

const week = themed(() => ({
  head: {
    flexDirection: 'row',
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
  },
  date: { width: 28, height: 28, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  dateText: { fontSize: 15, fontWeight: '700', color: c.ink, fontVariant: ['tabular-nums'] },
  band: { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: c.line },
  bar: {
    position: 'absolute',
    height: BAR,
    borderRadius: 6,
    overflow: 'hidden',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  barText: { fontSize: 11, fontWeight: '600', color: c.ink },
  column: { flex: 1, borderLeftWidth: StyleSheet.hairlineWidth, borderColor: c.line },
  hourLine: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: StyleSheet.hairlineWidth,
    backgroundColor: c.line,
  },
  block: {
    position: 'absolute',
    borderRadius: 8,
    overflow: 'hidden',
    paddingHorizontal: 3,
    paddingVertical: 3,
    marginHorizontal: 1,
  },
  blockTitle: { fontSize: 11, lineHeight: 14, fontWeight: '700', color: c.ink },
  blockTime: { fontSize: 11, color: c.soft, fontVariant: ['tabular-nums'] },
  now: { position: 'absolute', left: 0, right: 0, height: 2, backgroundColor: c.now },
  nowDot: {
    position: 'absolute',
    left: -5,
    top: -4,
    width: 10,
    height: 10,
    borderRadius: 5,
    backgroundColor: c.now,
  },
}));
