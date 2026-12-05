import { useMemo, useRef } from 'react';
import { PanResponder, Pressable, Text, View } from 'react-native';
import { locale, t } from '../i18n';
import { Icon } from '../shared/ui';
import { addDays, sameDay } from './dates';
import { boundsOf, dayOfEvent, inBand } from './layout';
import { c, colorOf, cs } from './theme';
import type { Calendar, CalendarEvent, ParticipationStatus } from './types';
import { shownAt } from './zone';

export const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
export const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A calendar's name; the server's own default for the person's first one says "My calendar". */
export const calendarLabel = (calendar: Calendar) =>
  calendar.own && /^Stalwart Calendar\b/i.test(calendar.name) ? t.myCalendar : calendar.name;

/** "45 min", "1 h 30": a length in minutes, as a person says it. */
export const lengthText = (minutes: number) => t.duration(Math.floor(minutes / 60), minutes % 60);

/** The person's own answer to an event someone else organizes, when they were invited. */
export const myStatus = (e: CalendarEvent): ParticipationStatus | null =>
  e.me ? (e.participants.find((p) => p.key === e.me)?.status ?? 'needs-action') : null;

/** Called off, or declined by the person: shown faded and struck through. */
export const isOff = (e: CalendarEvent) => e.cancelled || myStatus(e) === 'declined';

/** Initials of a name, or of an address's local part. */
export function initialsOf(name: string, email: string) {
  const words = (name.trim() || email.split('@')[0]).split(/[\s._-]+/).filter(Boolean);
  return ((words[0]?.[0] ?? '?') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
}

const FACE_COLORS = [
  ['#e8e1fb', '#4b3591'],
  ['#dcefe7', '#245b46'],
  ['#fbe6d8', '#8a4318'],
  ['#dde9f8', '#22548c'],
  ['#f8dfe6', '#8f2944'],
];

/** A few of those invited, as small overlapping initials, and how many more. */
export function Faces({ people, size = 26 }: { people: { name: string; email: string }[]; size?: number }) {
  const shown = people.slice(0, 3);
  const more = people.length - shown.length;
  return (
    <View accessible={false} style={{ flexDirection: 'row', alignItems: 'center' }}>
      {shown.map((p, i) => {
        const hash = Array.from(p.email).reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 0);
        const [bg, fg] = FACE_COLORS[hash % FACE_COLORS.length];
        return (
          <View
            key={p.email}
            style={{
              width: size,
              height: size,
              borderRadius: size / 2,
              marginLeft: i ? -size / 4 : 0,
              backgroundColor: bg,
              borderWidth: 2,
              borderColor: c.card,
              alignItems: 'center',
              justifyContent: 'center',
            }}
          >
            <Text style={{ fontSize: size * 0.38, fontWeight: '700', color: fg }}>{initialsOf(p.name, p.email)}</Text>
          </View>
        );
      })}
      {more > 0 && <Text style={[cs.cardMeta, { marginLeft: 4, fontSize: 12 }]}>{`+${more}`}</Text>}
    </View>
  );
}

/** The two times a card shows on its left, for this day: start and end, or what it is of a longer event. */
export function timesOn(e: CalendarEvent, day: Date): { top: string; bottom: string } {
  if (inBand(e)) {
    const part = dayOfEvent(e, day);
    return {
      top: e.allDay ? t.allDayShort : time.format(shownAt(e.start)),
      bottom: part ? t.dayPart(part.index, part.count) : '',
    };
  }
  const { start, end } = boundsOf(e);
  const from = sameDay(start, day) ? time.format(start) : '00:00';
  const to = sameDay(end, day) || end <= addDays(day, 1) ? time.format(end) : '24:00';
  return { top: from, bottom: to };
}

/** An event as a card of a day's list: its times on the left, its colour, title, place and people. */
export function EventCard({
  event: e,
  day,
  calendar,
  onPress,
  showLength,
}: {
  event: CalendarEvent;
  day: Date;
  calendar: Calendar | undefined;
  onPress: () => void;
  /** The day view says how long it lasts under its start; lists show its end. */
  showLength?: boolean;
}) {
  const { top, bottom } = timesOn(e, day);
  const off = isOff(e);
  const pending = myStatus(e) === 'needs-action' && !e.cancelled;
  const { start, end } = boundsOf(e);
  const below = showLength && !inBand(e) ? lengthText(Math.round((end.getTime() - start.getTime()) / 60_000)) : bottom;
  const people = e.participants.filter((p) => p.key !== e.me);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[e.title || t.untitled, top, bottom, e.location].filter(Boolean).join(', ')}
      onPress={onPress}
      style={({ pressed }) => [{ flexDirection: 'row', gap: 12 }, pressed && { opacity: 0.7 }]}
    >
      <View style={{ width: 52, paddingTop: 14 }}>
        <Text style={[{ fontSize: 13, fontWeight: '700', color: c.ink }, cs.tabular]}>{top}</Text>
        {!!below && <Text style={[{ fontSize: 11, color: c.muted, marginTop: 2 }, cs.tabular]}>{below}</Text>}
      </View>
      <View
        style={[
          cs.eventCard,
          { flex: 1, opacity: off ? 0.55 : 1 },
          pending && { borderStyle: 'dashed', borderWidth: 1.5, borderColor: colorOf(calendar) },
        ]}
      >
        <Tint color={colorOf(calendar)} opacity={0.17} />
        <View style={{ flex: 1, paddingHorizontal: 18, paddingVertical: showLength ? 18 : 14, gap: 6 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text
              numberOfLines={2}
              style={[cs.cardTitle, { flex: 1 }, off && { textDecorationLine: 'line-through', color: c.muted }]}
            >
              {e.title || t.untitled}
            </Text>
            {people.length > 0 && <Faces people={people} />}
          </View>
          {!!e.location && (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Icon name="map-pin" size={13} color={c.soft} />
              <Text numberOfLines={1} style={[cs.cardMeta, { flex: 1 }]}>
                {e.location}
              </Text>
            </View>
          )}
          {showLength && !!e.description.trim() && (
            <Text numberOfLines={2} style={[cs.cardMeta, { color: c.muted }]}>
              {e.description.trim()}
            </Text>
          )}
          {e.cancelled ? (
            <Text style={[cs.cardMeta, { color: c.danger, fontWeight: '600' }]}>{t.cancelledEvent}</Text>
          ) : (
            pending && <Text style={[cs.cardMeta, { color: c.accent, fontWeight: '700' }]}>{t.invitationPending}</Text>
          )}
        </View>
      </View>
    </Pressable>
  );
}

/** A soft tint of a calendar's colour behind an event, whatever form the colour takes. */
export function Tint({ color, opacity = 0.16 }: { color: string; opacity?: number }) {
  return (
    <View
      pointerEvents="none"
      style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: color, opacity }}
    />
  );
}

/** Horizontal swipes on a view: the previous period to the right, the next to the left. */
export function useSwipe(previous: () => void, next: () => void) {
  const handlers = useRef({ previous, next });
  handlers.current = { previous, next };
  return useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 24 && Math.abs(g.dx) > Math.abs(g.dy) * 2,
        onPanResponderRelease: (_, g) => {
          if (g.dx > 60) {
            handlers.current.previous();
          } else if (g.dx < -60) {
            handlers.current.next();
          }
        },
      }).panHandlers,
    [],
  );
}
