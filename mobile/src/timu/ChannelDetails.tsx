import { useState } from 'react';
import { Platform, ScrollView, StyleSheet, Text, TextInput, type TextStyle, View } from 'react-native';
import { t } from '../i18n';
import { c, themed } from '../shared/theme';
import { Action, Avatar, errorText, IconButton } from '../shared/ui';
import type { ChannelChanges, Conversation, TimuSource } from './timu';

const plain = (Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) as TextStyle;

/**
 * A channel's details, to every member: its name, topic and members, and leaving it. Its managers
 * and the organization's administrators also change it, take people out, name managers and
 * archive it; administrators delete it.
 */
export function ChannelDetails({
  source,
  channel,
  back,
  changed,
  gone,
}: {
  source: TimuSource;
  channel: Conversation;
  back: () => void;
  /** The channel changed: the list is read again. */
  changed: () => void;
  /** The person left it, or it was deleted. */
  gone: () => void;
}) {
  const manages = source.manages(channel);
  const editable = manages && !channel.archived;
  const member = channel.members.includes(source.me);
  const [name, setName] = useState(channel.name ?? '');
  const [description, setDescription] = useState(channel.description);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [deleting, setDeleting] = useState(false);

  async function run(action: () => Promise<unknown>, after: () => void = changed) {
    setBusy(true);
    setError('');
    try {
      await action();
      after();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const apply = (changes: ChannelChanges) => run(() => source.manageChannel(channel.id, changes));
  const renamed = name.trim() !== channel.name || description.trim() !== channel.description;

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <IconButton label={t.timuTab} icon="arrow-left" onPress={back} color={c.ink} />
        <Text accessibilityRole="header" numberOfLines={1} style={styles.title}>
          {t.channelDetails}
        </Text>
      </View>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 18, paddingBottom: 40 }}>
        {channel.archived && <Text style={styles.notice}>{t.channelArchived}</Text>}
        <View style={{ gap: 6 }}>
          <Text style={styles.label}>{t.channelName}</Text>
          {editable ? (
            <TextInput
              accessibilityLabel={t.channelName}
              value={name}
              onChangeText={setName}
              style={[styles.input, plain]}
            />
          ) : (
            <Text style={styles.value}>#{channel.name}</Text>
          )}
        </View>
        {(editable || !!channel.description) && (
          <View style={{ gap: 6 }}>
            <Text style={styles.label}>{t.channelDescription}</Text>
            {editable ? (
              <TextInput
                accessibilityLabel={t.channelDescription}
                value={description}
                onChangeText={setDescription}
                multiline
                style={[styles.input, { minHeight: 64 }, plain]}
              />
            ) : (
              <Text style={styles.value}>{channel.description}</Text>
            )}
          </View>
        )}
        {editable && (
          <Action
            label={t.channelSave}
            primary
            disabled={busy || !name.trim() || !renamed}
            onPress={() => void apply({ name: name.trim(), description: description.trim() })}
          />
        )}
        <View style={{ gap: 4 }}>
          <Text style={styles.label}>
            {t.channelMembers} · {channel.members.length}
          </Text>
          {channel.members.map((id) => {
            const who = source.personOf(id);
            const manager = (channel.managers ?? []).includes(id);
            return (
              <View key={id} style={styles.member}>
                <Avatar name={who.name} address={who.username} />
                <View style={{ flex: 1 }}>
                  <Text numberOfLines={1} style={styles.value}>
                    {who.name}
                  </Text>
                  {manager && <Text style={styles.badge}>{t.channelManager}</Text>}
                </View>
                {editable && (
                  <IconButton
                    label={manager ? t.channelUnmakeManager(who.name) : t.channelMakeManager(who.name)}
                    icon={manager ? 'shield-off' : 'shield'}
                    color={c.muted}
                    disabled={busy}
                    onPress={() => void apply(manager ? { remove_managers: [id] } : { add_managers: [id] })}
                  />
                )}
                {editable && id !== source.me && (
                  <IconButton
                    label={t.channelRemove(who.name)}
                    icon="user-minus"
                    color={c.muted}
                    disabled={busy}
                    onPress={() => void apply({ remove_members: [id] })}
                  />
                )}
              </View>
            );
          })}
        </View>
        {editable && (
          <Action
            label={channel.posting === 'managers' ? t.channelPostingEveryone : t.channelPostingManagers}
            icon="volume-2"
            disabled={busy}
            onPress={() => void apply({ posting: channel.posting === 'managers' ? 'everyone' : 'managers' })}
          />
        )}
        {manages && (
          <Action
            label={channel.archived ? t.channelRestore : t.channelArchive}
            icon="archive"
            disabled={busy}
            onPress={() => void apply({ archived: !channel.archived })}
          />
        )}
        {member && (
          <Action
            label={t.channelLeave}
            icon="log-out"
            disabled={busy}
            onPress={() => void run(() => source.leaveChannel(channel.id), gone)}
          />
        )}
        {source.admin &&
          (deleting ? (
            <View style={styles.confirm}>
              <Text style={styles.value}>{t.channelDeleteConfirm(channel.name ?? '')}</Text>
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <Action label={t.cancel} onPress={() => setDeleting(false)} />
                <Action
                  label={t.channelDeleteForGood}
                  danger
                  disabled={busy}
                  onPress={() => void run(() => source.deleteChannel(channel.id), gone)}
                />
              </View>
            </View>
          ) : (
            <Action label={t.channelDelete} icon="trash-2" danger onPress={() => setDeleting(true)} />
          ))}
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
  label: { fontSize: 13, fontWeight: '700', color: c.muted },
  value: { fontSize: 16, color: c.ink },
  notice: { fontSize: 14, color: c.muted, backgroundColor: c.fill, padding: 12, borderRadius: 10 },
  input: {
    fontSize: 16,
    color: c.ink,
    borderWidth: 1,
    borderColor: c.edge,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  member: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 },
  badge: { fontSize: 12, color: c.accentText, fontWeight: '700' },
  confirm: { gap: 10, padding: 12, borderRadius: 10, borderWidth: 1, borderColor: c.danger },
}));
