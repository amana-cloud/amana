import { useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, type TextStyle, View } from 'react-native';
import { t } from '../i18n';
import { c, themed } from '../shared/theme';
import { Action, errorText, Icon, IconButton } from '../shared/ui';
import type { Presence, TimuSource } from './timu';

const plain = (Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) as TextStyle;

/** The end of today, local time. */
function tonight() {
  const end = new Date();
  end.setHours(23, 59, 59, 0);
  return end.getTime();
}

/** The person's status, cleared after a while or not, and appearing away; as Slack sets them. */
export function StatusScreen({
  source,
  current,
  back,
  changed,
}: {
  source: TimuSource;
  current: Presence | undefined;
  back: () => void;
  changed: () => void;
}) {
  const [emoji, setEmoji] = useState(current?.status?.emoji ?? '');
  const [text, setText] = useState(current?.status?.text ?? '');
  const [clearAfter, setClearAfter] = useState<number | 'today' | null>(null);
  const [away, setAway] = useState(!!current?.away);
  const [error, setError] = useState('');
  const clearChoices: { label: string; value: number | 'today' | null }[] = [
    { label: t.statusNever, value: null },
    { label: t.quietFor(60), value: 60 },
    { label: t.quietFor(240), value: 240 },
    { label: t.statusToday, value: 'today' },
  ];
  async function run(action: () => Promise<unknown>) {
    try {
      await action();
      changed();
      back();
    } catch (e) {
      setError(errorText(e));
    }
  }
  const save = () =>
    run(async () => {
      if (emoji.trim() || text.trim()) {
        const until =
          clearAfter === null ? null : clearAfter === 'today' ? tonight() : Date.now() + clearAfter * 60_000;
        await source.setStatus({ emoji: emoji.trim(), text: text.trim(), until_ms: until });
      } else if (current?.status) {
        await source.clearStatus();
      }
      if (away !== !!current?.away) {
        await source.setAway(away);
      }
    });
  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <IconButton label={t.timuTab} icon="arrow-left" onPress={back} color={c.ink} />
        <Text accessibilityRole="header" numberOfLines={1} style={styles.title}>
          {t.statusSet}
        </Text>
      </View>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 14, paddingBottom: 40 }}>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <TextInput
            accessibilityLabel={t.statusEmoji}
            value={emoji}
            onChangeText={(next) => setEmoji(next.replace(/\s/g, ''))}
            maxLength={16}
            style={[styles.input, { width: 56, textAlign: 'center', fontSize: 20 }, plain]}
          />
          <TextInput
            accessibilityLabel={t.statusText}
            placeholder={t.statusText}
            placeholderTextColor={c.faint}
            value={text}
            onChangeText={setText}
            maxLength={100}
            style={[styles.input, { flex: 1 }, plain]}
          />
        </View>
        <View style={{ gap: 2 }}>
          {t.statusPresets.map((preset) => (
            <Pressable
              key={preset.text}
              accessibilityRole="button"
              onPress={() => {
                setEmoji(preset.emoji);
                setText(preset.text);
              }}
              style={({ pressed }) => [styles.preset, pressed && { backgroundColor: c.fill }]}
            >
              <Text style={{ fontSize: 18 }}>{preset.emoji}</Text>
              <Text style={styles.value}>{preset.text}</Text>
            </Pressable>
          ))}
        </View>
        <Text style={styles.label}>{t.statusClearAfter}</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {clearChoices.map((choice) => {
            const on = clearAfter === choice.value;
            return (
              <Pressable
                key={choice.label}
                accessibilityRole="radio"
                accessibilityState={{ selected: on }}
                aria-checked={on}
                onPress={() => setClearAfter(choice.value)}
                style={[styles.chip, on && { borderColor: c.accent, backgroundColor: c.accentSoft }]}
              >
                <Text style={[styles.value, { fontSize: 14 }]}>{choice.label}</Text>
              </Pressable>
            );
          })}
        </View>
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: away }}
          aria-checked={away}
          onPress={() => setAway(!away)}
          style={[styles.preset, styles.toggle, away && { borderColor: c.accent, backgroundColor: c.accentSoft }]}
        >
          <Icon name="moon" size={18} color={c.soft} />
          <View style={{ flex: 1 }}>
            <Text style={styles.value}>{t.statusAppearAway}</Text>
            <Text style={styles.hint}>{t.statusAppearAwayHint}</Text>
          </View>
        </Pressable>
        <Action label={t.channelSave} primary onPress={() => void save()} />
        {current?.status && <Action label={t.statusClear} onPress={() => void run(() => source.clearStatus())} />}
        {!!error && (
          <Text accessibilityRole="alert" style={{ color: c.danger }}>
            {error}
          </Text>
        )}
      </ScrollView>
    </View>
  );
}

const styles = themed(() => ({
  screen: { flex: 1, backgroundColor: c.canvas },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
  },
  title: { fontSize: 18, fontWeight: '700', color: c.ink, flexShrink: 1 },
  input: {
    fontSize: 16,
    color: c.ink,
    borderWidth: 1,
    borderColor: c.edge,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  preset: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderRadius: 8,
  },
  toggle: { borderWidth: 1, borderColor: c.edge, padding: 12, borderRadius: 12 },
  chip: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 16, borderWidth: 1, borderColor: c.edge },
  label: { fontSize: 13, fontWeight: '700', color: c.muted },
  value: { fontSize: 16, color: c.ink },
  hint: { fontSize: 13, color: c.muted },
}));
