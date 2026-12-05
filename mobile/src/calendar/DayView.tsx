import type { ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { t } from '../i18n';
import { Icon } from '../shared/ui';
import { addDays } from './dates';
import { boundsOf, eventsOn, inBand, isToday, minutesBetween } from './layout';
import { EventCard, isOff, lengthText, time, useSwipe } from './parts';
import { c, cs } from './theme';
import type { Calendar, CalendarEvent } from './types';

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
  previous,
  next,
}: {
  day: Date;
  events: CalendarEvent[];
  calendarOf: (e: CalendarEvent) => Calendar | undefined;
  openEvent: (e: CalendarEvent) => void;
  previous: () => void;
  next: () => void;
}) {
  const swipe = useSwipe(previous, next);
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
    <ScrollView {...swipe} contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 6, paddingBottom: 96, gap: 12 }}>
      {rows}
      <View style={day_.end}>
        <Icon name="moon" size={20} color={c.accent} />
        <Text style={[cs.cardMeta, { color: c.ink, fontWeight: '600', textAlign: 'center' }]}>
          {list.length === 0 ? t.dayEmpty : today ? t.dayDone : t.dayDoneOther}
        </Text>
        <Text style={[cs.cardMeta, { textAlign: 'center' }]}>
          {tomorrow.length
            ? t.nextDaySummary(
                today,
                tomorrow.length,
                firstTomorrow ? time.format(new Date(firstTomorrow.start)) : t.allDayShort,
              )
            : t.nextDayFree(today)}
        </Text>
      </View>
    </ScrollView>
  );
}

const day_ = StyleSheet.create({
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
    backgroundColor: '#fbfafd',
  },
});
