import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { Scope } from '../calendar/calendar';
import type { CalendarEvent, ParticipationStatus } from '../calendar/types';
import { shownZone } from '../calendar/zone';
import { locale, t } from '../i18n';
import { c, themed } from '../shared/theme';
import { Icon, s } from '../shared/ui';
import type { Attachment } from './compose';
import type { Inbox } from './mail';

/** The answers, as Gmail's invitation card offers them. */
const ANSWERS = ['accepted', 'tentative', 'declined'] as const;

/** When an event is, as the person's calendar shows it. */
function whenOf(e: CalendarEvent) {
  if (e.allDay) {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone: 'UTC' }).format(
      new Date(`${e.start}T00:00Z`),
    );
  }
  const zone = shownZone();
  const day = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeZone: zone }).format(new Date(e.start));
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', timeZone: zone });
  return `${day[0].toUpperCase()}${day.slice(1)}, ${time.format(new Date(e.start))} – ${time.format(new Date(e.end))}`;
}

/**
 * The event a message invites the person to, as their calendar keeps it, answered from the message
 * as in Gmail: the same answer as in the calendar, sent to its organizer by the mail server. Shown
 * once the calendar has it; nothing otherwise.
 */
export function InvitationCard({ inbox, part }: { inbox: Inbox; part: Attachment }) {
  const [found, setFound] = useState<{
    event: CalendarEvent;
    scope: Scope;
    respond: (event: CalendarEvent, status: ParticipationStatus, scope: Scope) => Promise<void>;
  } | null>(null);
  const [answer, setAnswer] = useState<ParticipationStatus | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    inbox.invitation(part).then(
      (got) => current && setFound(got),
      (e) => console.warn('invitation unavailable', String(e)),
    );
    return () => {
      current = false;
    };
  }, [inbox, part]);
  if (!found || found.event.cancelled) {
    return null;
  }
  const { event, scope, respond } = found;
  const mine = event.participants.find((p) => p.key === event.me);
  if (!mine) {
    return null;
  }
  const shown = answer ?? mine.status;
  const choose = (value: ParticipationStatus) => {
    setSending(true);
    setError('');
    setAnswer(value);
    respond(event, value, scope).then(
      () => setSending(false),
      () => {
        setAnswer(null);
        setError(t.answerNotSent);
        setSending(false);
      },
    );
  };
  return (
    <View style={styles.card}>
      <View style={[s.inline, { alignItems: 'flex-start' }]}>
        <Icon name="calendar" size={18} color={c.accentText} />
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={[s.text, { fontWeight: '700' }]}>{event.title || t.untitled}</Text>
          <Text style={s.muted}>{whenOf(event)}</Text>
          {!!event.location && <Text style={s.muted}>{event.location}</Text>}
        </View>
      </View>
      <Text style={[s.muted, { fontWeight: '600' }]}>{shown === 'needs-action' ? t.areYouComing : t.yourAnswer}</Text>
      <View style={styles.answers}>
        {ANSWERS.map((value) => {
          const on = shown === value;
          return (
            <Pressable
              key={value}
              accessibilityRole="button"
              accessibilityState={{ selected: on, disabled: sending }}
              aria-selected={on}
              disabled={sending}
              onPress={() => choose(value)}
              style={({ pressed }) => [styles.answer, on && styles.answerOn, pressed && { opacity: 0.7 }]}
            >
              <Text style={[styles.answerText, on && { color: c.onAccent }]}>{t.answers[value]}</Text>
            </Pressable>
          );
        })}
      </View>
      {!!error && <Text style={s.error}>{error}</Text>}
    </View>
  );
}

const styles = themed(() => ({
  card: { gap: 10, padding: 14, borderRadius: 14, borderWidth: 1, borderColor: c.line, backgroundColor: c.fill },
  answers: { flexDirection: 'row', gap: 8 },
  answer: {
    flex: 1,
    minHeight: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.card,
    borderWidth: 1,
    borderColor: c.line,
  },
  answerOn: { backgroundColor: c.accent, borderColor: c.accent },
  answerText: { fontSize: 15, fontWeight: '700', color: c.ink },
}));
