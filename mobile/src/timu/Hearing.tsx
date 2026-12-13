import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { t } from '../i18n';
import { c, themed } from '../shared/theme';
import { Action, errorText, Icon, IconButton } from '../shared/ui';
import type { Conversation, Notify, TimuSource } from './timu';

/** How the person hears a conversation: every message, mentions and replies, or nothing; and muted. */
export function Hearing({
  source,
  conversation,
  title,
  back,
  changed,
}: {
  source: TimuSource;
  conversation: Conversation;
  title: string;
  back: () => void;
  changed: () => void;
}) {
  const own: Notify = conversation.name ? 'mentions' : 'all';
  const [notify, setNotify] = useState<Notify>(conversation.notify ?? own);
  const [muted, setMuted] = useState(!!conversation.muted);
  const [error, setError] = useState('');
  const levels: { value: Notify; label: string; hint: string }[] = [
    { value: 'all', label: t.notifyAll, hint: t.notifyAllHint },
    { value: 'mentions', label: t.notifyMentions, hint: t.notifyMentionsHint },
    { value: 'none', label: t.notifyNone, hint: t.notifyNoneHint },
  ];
  async function save() {
    try {
      await source.setPreferences(conversation.id, { notify: notify === own ? 'default' : notify, muted });
      changed();
      back();
    } catch (e) {
      setError(errorText(e));
    }
  }
  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <IconButton label={t.timuTab} icon="arrow-left" onPress={back} color={c.ink} />
        <Text accessibilityRole="header" numberOfLines={1} style={styles.title}>
          {t.notifyFor(title)}
        </Text>
      </View>
      <View style={{ padding: 16, gap: 10 }}>
        {levels.map((level) => {
          const on = notify === level.value;
          return (
            <Pressable
              key={level.value}
              accessibilityRole="radio"
              accessibilityState={{ selected: on }}
              aria-checked={on}
              onPress={() => setNotify(level.value)}
              style={[styles.choice, on && { borderColor: c.accent, backgroundColor: c.accentSoft }]}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={styles.label}>
                  {level.label}
                  {level.value === own ? ` · ${t.notifyDefault}` : ''}
                </Text>
                <Text style={styles.hint}>{level.hint}</Text>
              </View>
              {on && <Icon name="check" size={18} color={c.accentText} />}
            </Pressable>
          );
        })}
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: muted }}
          aria-checked={muted}
          onPress={() => setMuted(!muted)}
          style={[styles.choice, muted && { borderColor: c.accent, backgroundColor: c.accentSoft }]}
        >
          <Icon name={muted ? 'bell-off' : 'bell'} size={18} color={c.soft} />
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={styles.label}>{t.mute}</Text>
            <Text style={styles.hint}>{t.muteHint}</Text>
          </View>
        </Pressable>
        <Action label={t.channelSave} primary onPress={() => void save()} />
        {!!error && (
          <Text accessibilityRole="alert" style={{ color: c.danger }}>
            {error}
          </Text>
        )}
      </View>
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
  choice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: c.edge,
    backgroundColor: c.card,
  },
  label: { fontSize: 16, fontWeight: '600', color: c.ink },
  hint: { fontSize: 13, color: c.muted },
}));
