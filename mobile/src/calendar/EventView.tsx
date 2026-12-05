import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { locale, t } from '../i18n';
import { themed } from '../shared/theme';
import { Action, errorText, Icon, IconButton, type IconName } from '../shared/ui';
import type { CalendarSource, Scope } from './calendar';
import { addDays, sameDay } from './dates';
import { dateOf } from './layout';
import { calendarLabel, capitalized, initialsOf, myStatus, time } from './parts';
import { c, colorOf, cs } from './theme';
import type { Calendar, CalendarEvent, ParticipationStatus } from './types';
import { shownAt } from './zone';

const dayTitle = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

const STATUS_ICONS: Record<ParticipationStatus, IconName> = {
  accepted: 'check',
  declined: 'x',
  tentative: 'help-circle',
  'needs-action': 'clock',
  delegated: 'share',
};
const STATUS_COLORS: Record<ParticipationStatus, string> = {
  accepted: c.success,
  declined: c.danger,
  tentative: c.warning,
  'needs-action': c.muted,
  delegated: c.muted,
};

/** "15 min", "1 h", "1 day": a reminder in minutes before the start, as a person says it. */
export function reminderText(minutes: number) {
  if (minutes <= 0) {
    return t.reminderAtStart;
  }
  if (minutes % 1440 === 0) {
    return t.reminderDays(minutes / 1440);
  }
  if (minutes % 60 === 0) {
    return t.reminderHours(minutes / 60);
  }
  return t.reminderMinutes(minutes);
}

/**
 * An event on its own: its colour and title, when and where, who comes, and the person's answer in
 * a bar kept at the bottom when they are invited.
 */
export function EventView({
  event: e,
  calendar,
  source,
  back,
  answered,
  edit,
  removed,
}: {
  event: CalendarEvent;
  calendar: Calendar | undefined;
  source: CalendarSource;
  back: () => void;
  answered: (text: string) => void;
  /** Opens the form: the occurrence alone, or the whole series. */
  edit: (scope: Scope) => void;
  removed: (text: string) => void;
}) {
  const status = myStatus(e);
  const [asking, setAsking] = useState<ParticipationStatus | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [shown, setShown] = useState<ParticipationStatus | null>(status);
  useEffect(() => setShown(status), [status]);

  async function answer(value: ParticipationStatus, scope: Scope) {
    setAsking(null);
    setSending(true);
    setError('');
    const before = shown;
    setShown(value);
    try {
      await source.respond(e, value, scope);
      answered(t.answerSent);
    } catch (err) {
      setShown(before);
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  }
  // Asked before changing or removing an occurrence of a repeating event: it alone, or the series.
  const [scoping, setScoping] = useState<'edit' | 'remove' | null>(null);
  const [confirm, setConfirm] = useState<Scope | null>(null);
  const editable = !e.organizedElsewhere && !!calendar?.own;
  async function remove(scope: Scope) {
    setConfirm(null);
    setSending(true);
    setError('');
    try {
      await source.remove(e, scope);
      removed(scope === 'occurrence' ? t.occurrenceDeleted : t.eventDeleted);
    } catch (err) {
      setError(errorText(err));
      setSending(false);
    }
  }
  const startEdit = () => (e.occurrence ? setScoping('edit') : edit('series'));
  const startRemove = () => (e.occurrence ? setScoping('remove') : setConfirm('series'));
  // An occurrence of a repeating event: answered alone, or with the whole series.
  const choose = (value: ParticipationStatus) => (e.occurrence ? setAsking(value) : void answer(value, 'series'));

  const start = e.allDay ? dateOf(e.start) : shownAt(e.start);
  const end = e.allDay ? addDays(dateOf(e.end), -1) : shownAt(e.end);
  const oneDay = sameDay(start, end);
  const dateLine = oneDay
    ? capitalized(dayTitle.format(start))
    : t.fromTo(capitalized(dayTitle.format(start)), dayTitle.format(end));
  const timeLine = e.allDay ? t.allDay : `${time.format(start)} – ${time.format(end)}`;
  const color = colorOf(calendar);
  const organizer = e.participants.find((p) => p.organizer);
  const others = e.participants.filter((p) => !p.organizer);
  const statusOf = (p: { key: string; status: ParticipationStatus }) => (p.key === e.me && shown ? shown : p.status);
  const yes = e.participants.filter((p) => statusOf(p) === 'accepted').length;
  const waiting = e.participants.filter((p) => statusOf(p) === 'needs-action').length;
  const answering = !!status && !e.cancelled;

  return (
    <View style={cs.screen}>
      <View style={[cs.headerRow, { paddingHorizontal: 8, paddingTop: 6 }]}>
        <IconButton label={t.agenda} icon="arrow-left" onPress={back} />
        <View style={{ flex: 1 }} />
        {editable && !e.cancelled && (
          <IconButton label={t.editEvent} icon="edit-2" onPress={startEdit} disabled={sending} />
        )}
        {calendar?.own && <IconButton label={t.deleteEvent} icon="trash-2" onPress={startRemove} disabled={sending} />}
      </View>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: answering ? 140 : 48, gap: 14 }}>
        <View style={{ flexDirection: 'row', gap: 14, paddingTop: 4, paddingBottom: 6 }}>
          <View style={[view.swatch, { backgroundColor: color }]} />
          <View style={{ flex: 1, gap: 4 }}>
            <Text
              selectable
              accessibilityRole="header"
              style={[view.title, e.cancelled && { textDecorationLine: 'line-through', color: c.muted }]}
            >
              {e.title || t.untitled}
            </Text>
            {calendar && (
              <Text style={cs.cardMeta}>
                {calendar.own ? calendarLabel(calendar) : `${calendarLabel(calendar)} · ${calendar.owner}`}
              </Text>
            )}
          </View>
        </View>

        {scoping && (
          <View style={[view.card, { gap: 10 }]}>
            <Text style={view.cardTitle}>{scoping === 'edit' ? t.editWhich : t.deleteWhich}</Text>
            <View style={view.actions}>
              {(['occurrence', 'series'] as const).map((scope) => (
                <Action
                  key={scope}
                  primary={scope === 'occurrence'}
                  label={scope === 'occurrence' ? t.thisOccurrence : t.wholeSeries}
                  onPress={() => {
                    setScoping(null);
                    if (scoping === 'edit') {
                      edit(scope);
                    } else {
                      setConfirm(scope);
                    }
                  }}
                />
              ))}
              <Action label={t.cancel} onPress={() => setScoping(null)} />
            </View>
          </View>
        )}
        {confirm && (
          <View style={[view.card, { gap: 10, borderColor: c.dangerSoft }]}>
            <Text style={view.cardTitle}>
              {confirm === 'occurrence'
                ? t.confirmDeleteOccurrence
                : e.participants.length && !e.organizedElsewhere
                  ? t.confirmDeleteInvited
                  : t.confirmDeleteEvent}
            </Text>
            <View style={view.actions}>
              <Action danger icon="trash-2" label={t.delete} onPress={() => void remove(confirm)} disabled={sending} />
              <Action label={t.cancel} onPress={() => setConfirm(null)} />
            </View>
          </View>
        )}
        {!!error && !answering && <Text style={{ color: c.danger }}>{error}</Text>}
        {e.cancelled && (
          <View
            accessibilityRole="alert"
            style={[view.card, view.row, { backgroundColor: c.dangerSoft, borderColor: c.dangerSoft }]}
          >
            <Icon name="slash" size={16} color={c.danger} />
            <Text style={{ flex: 1, color: c.danger, fontSize: 15 }}>{t.cancelledByOrganizer}</Text>
          </View>
        )}

        <View style={view.card}>
          <View style={view.row}>
            <Icon name="clock" size={18} color={c.muted} />
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={view.strong}>{dateLine}</Text>
              <Text style={[view.soft, cs.tabular]}>{timeLine}</Text>
              {e.repeat !== 'none' && <Text style={view.soft}>{t.repeats[e.repeat]}</Text>}
            </View>
          </View>
          {!!e.location && (
            <View style={[view.row, view.divided]}>
              <Icon name="map-pin" size={18} color={c.muted} />
              <Text selectable style={[view.strong, { flex: 1, fontWeight: '500' }]}>
                {e.location}
              </Text>
            </View>
          )}
          {e.reminders.length > 0 && (
            <View style={[view.row, view.divided]}>
              <Icon name="bell" size={18} color={c.muted} />
              <Text style={[view.soft, { flex: 1 }]}>{e.reminders.map(reminderText).join(', ')}</Text>
            </View>
          )}
        </View>

        {!!e.description && (
          <View style={view.card}>
            <Text selectable style={{ fontSize: 15, lineHeight: 22, color: c.soft }}>
              {e.description}
            </Text>
          </View>
        )}

        {e.participants.length > 0 && (
          <View style={[view.card, { gap: 12 }]}>
            <View style={{ gap: 2 }}>
              <Text style={view.cardTitle}>{t.participantsCount(e.participants.length)}</Text>
              <Text style={view.soft}>{t.participantsSummary(yes, waiting)}</Text>
            </View>
            {organizer && (
              <Person name={organizer.name} email={organizer.email} note={t.organizer} status={statusOf(organizer)} />
            )}
            {others.map((p) => (
              <Person
                key={p.key}
                name={p.name}
                email={p.email}
                status={statusOf(p)}
                note={p.key === e.me ? t.you : undefined}
              />
            ))}
          </View>
        )}
      </ScrollView>

      {answering && (
        <View style={view.answerBar}>
          <Text style={view.cardTitle}>{shown === 'needs-action' ? t.areYouComing : t.yourAnswer}</Text>
          <View style={view.answers}>
            {(['accepted', 'tentative', 'declined'] as const).map((value) => {
              const on = shown === value;
              return (
                <Pressable
                  key={value}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on, disabled: sending }}
                  aria-selected={on}
                  disabled={sending}
                  onPress={() => choose(value)}
                  style={({ pressed }) => [view.answer, on && view.answerOn, pressed && { opacity: 0.7 }]}
                >
                  <Text style={[view.answerText, on && { color: c.onAccent }]}>{t.answers[value]}</Text>
                </Pressable>
              );
            })}
          </View>
          {asking && (
            <View style={{ gap: 8 }}>
              <Text style={view.soft}>{t.answerFor}</Text>
              <View style={view.actions}>
                <Action primary label={t.thisOccurrence} onPress={() => void answer(asking, 'occurrence')} />
                <Action label={t.wholeSeries} onPress={() => void answer(asking, 'series')} />
                <Action label={t.cancel} onPress={() => setAsking(null)} />
              </View>
            </View>
          )}
          {!!error && <Text style={{ color: c.danger }}>{error}</Text>}
        </View>
      )}
    </View>
  );
}

function Person({
  name,
  email,
  status,
  note,
}: {
  name: string;
  email: string;
  status: ParticipationStatus;
  note?: string;
}) {
  return (
    <View style={view.row} accessible accessibilityLabel={`${name}, ${t.answers[status]}${note ? `, ${note}` : ''}`}>
      <View>
        <View style={view.face}>
          <Text style={{ fontSize: 13, fontWeight: '700', color: c.accentText }}>{initialsOf(name, email)}</Text>
        </View>
        <View style={[view.status, { backgroundColor: STATUS_COLORS[status] }]}>
          <Icon name={STATUS_ICONS[status]} size={10} color={c.onAccent} />
        </View>
      </View>
      <View style={{ flex: 1 }}>
        <Text numberOfLines={1} style={[view.strong, { fontWeight: '600' }]}>
          {name}
          {note ? <Text style={view.soft}>{`  ${note}`}</Text> : null}
        </Text>
        {name !== email && (
          <Text numberOfLines={1} style={[view.soft, { fontSize: 13 }]}>
            {email}
          </Text>
        )}
      </View>
    </View>
  );
}

const view = themed(() => ({
  swatch: { width: 16, height: 16, borderRadius: 5, marginTop: 8 },
  title: { fontSize: 26, lineHeight: 32, fontWeight: '700', letterSpacing: -0.6, color: c.ink },
  card: {
    backgroundColor: c.card,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  cardTitle: { fontSize: 16, fontWeight: '700', color: c.ink },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  divided: { marginTop: 12, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.line },
  strong: { fontSize: 16, lineHeight: 22, color: c.ink, fontWeight: '600' },
  soft: { fontSize: 14, lineHeight: 20, color: c.soft },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  face: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: c.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  status: {
    position: 'absolute',
    right: -2,
    bottom: -2,
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: c.card,
    alignItems: 'center',
    justifyContent: 'center',
  },
  answerBar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    gap: 10,
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 18,
    backgroundColor: c.card,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
    shadowColor: c.shadow,
    shadowOpacity: 0.08,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: -2 },
    elevation: 8,
  },
  answers: { flexDirection: 'row', gap: 8 },
  answer: {
    flex: 1,
    minHeight: 44,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.fill,
  },
  answerOn: { backgroundColor: c.accent },
  answerText: { fontSize: 15, fontWeight: '700', color: c.ink },
}));
