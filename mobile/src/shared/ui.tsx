import Feather from '@expo/vector-icons/Feather';
import { type ComponentProps, useEffect, useState } from 'react';
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { t } from '../i18n';

export const ink = '#241f37';
export const violet = '#6142b6';
export type IconName = ComponentProps<typeof Feather>['name'];
export function Icon({ name, size = 20, color = ink }: { name: IconName; size?: number; color?: string }) {
  return (
    <Feather accessible={false} aria-hidden importantForAccessibility="no" name={name} size={size} color={color} />
  );
}

export function Wordmark() {
  return (
    <View style={s.inline}>
      <Image accessible={false} source={require('../../assets/amana-mark.png')} style={{ width: 30, height: 30 }} />
      <Text style={s.brand}>amana</Text>
    </View>
  );
}

export function IconButton({
  icon,
  label,
  onPress,
  disabled,
  color = ink,
  active,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  color?: string;
  active?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, ...(active !== undefined && { selected: active }) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [s.iconButton, active && { backgroundColor: '#e6def8' }, (pressed || disabled) && s.dim]}
    >
      <Icon name={icon} color={color} />
    </Pressable>
  );
}

export type Notice = { text: string; undo?: () => void };

/** A short confirmation at the bottom of the screen, with an optional undo. */
export function Toast({ notice, dismiss }: { notice: Notice | null; dismiss: () => void }) {
  useEffect(() => {
    if (!notice) {
      return;
    }
    const timer = setTimeout(dismiss, notice.undo ? 6000 : 3500);
    return () => clearTimeout(timer);
  }, [notice, dismiss]);
  if (!notice) {
    return null;
  }
  return (
    <View pointerEvents="box-none" style={s.toastWrap}>
      <View accessibilityLiveRegion="polite" accessibilityRole="alert" style={s.toast}>
        <Text style={[s.white, { flex: 1, fontSize: 15 }]}>{notice.text}</Text>
        {notice.undo && (
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              notice.undo?.();
              dismiss();
            }}
            style={({ pressed }) => [
              { minHeight: 40, justifyContent: 'center', paddingHorizontal: 8 },
              pressed && s.pressed,
            ]}
          >
            <Text style={{ color: '#d7c8ff', fontWeight: '700', fontSize: 15 }}>{t.undo}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

const avatarColors = [
  ['#eee8ff', '#5a389e'],
  ['#e0efe9', '#27654e'],
  ['#ffe7dc', '#91492a'],
  ['#e2edf9', '#386089'],
  ['#f6e2eb', '#883c60'],
];

export function Avatar({ name, address }: { name?: string | null; address?: string }) {
  const title = name?.trim() || address?.split('@')[0] || '?';
  const words = title.split(/[\s._-]+/).filter(Boolean);
  const initials = ((words[0]?.[0] ?? '?') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
  const hash = Array.from(address || title).reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
  const [backgroundColor, color] = avatarColors[hash % avatarColors.length];
  return (
    <View
      accessible={false}
      importantForAccessibility="no-hide-descendants"
      aria-hidden
      style={[s.avatar, { backgroundColor }]}
    >
      <Text style={{ color, fontSize: 15, fontWeight: '700' }}>{initials}</Text>
    </View>
  );
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : t.unknownError;
}

type Load<T> = { value?: T; error?: string };
export function useLoad<T>(load: () => Promise<T>) {
  const [state, setState] = useState<Load<T>>({});
  const [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt is the retry.
  useEffect(() => {
    let active = true;
    setState({});
    load()
      .then((value) => {
        if (active) {
          setState({ value });
        }
      })
      .catch((error) => {
        if (active) {
          setState({ error: errorText(error) });
        }
      });
    return () => {
      active = false;
    };
  }, [load, attempt]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}

export function Action({
  label,
  onPress,
  primary,
  disabled,
  icon,
  danger,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
  icon?: IconName;
  danger?: boolean;
}) {
  const color = primary ? '#fff' : danger ? '#a32d43' : violet;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [s.action, primary && s.primary, danger && s.danger, (pressed || disabled) && s.dim]}
    >
      {icon && <Icon name={icon} size={17} color={color} />}
      <Text style={[s.actionText, { color }]}>{label}</Text>
    </Pressable>
  );
}

export function Loading({ error, retry }: { error?: string; retry: () => void }) {
  if (error) {
    return (
      <View style={s.content}>
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
        <Action label={t.retry} icon="refresh-cw" onPress={retry} />
      </View>
    );
  }
  return (
    <View style={[s.content, s.inline]}>
      <ActivityIndicator color={violet} />
      <Text style={s.muted}>{t.loading}</Text>
    </View>
  );
}

export const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#f0edf8' },
  page: { width: '100%', maxWidth: 760, alignSelf: 'center', flex: 1, backgroundColor: '#fff' },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 19,
    paddingVertical: 6,
    backgroundColor: '#f2eefb',
  },
  brand: { fontWeight: '700', fontSize: 23, letterSpacing: -1.2, color: ink },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  content: { padding: 22, gap: 14 },
  title: { fontSize: 32, lineHeight: 39, letterSpacing: -1.15, fontWeight: '700', color: ink },
  text: { fontSize: 16, lineHeight: 25, color: '#332e41' },
  muted: { fontSize: 14, lineHeight: 20, color: '#686376' },
  error: { fontSize: 15, color: '#a32d43' },
  card2: {
    marginHorizontal: 14,
    marginVertical: 5,
    padding: 14,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: '#eeebf1',
    backgroundColor: '#fff',
  },
  suggestions: { borderBottomWidth: 1, borderColor: '#eeebf1', backgroundColor: '#faf8fd', paddingVertical: 4 },
  suggestion: { paddingHorizontal: 22, paddingVertical: 8, minHeight: 56 },
  subTab: { minHeight: 34, paddingHorizontal: 12, borderRadius: 17, justifyContent: 'center' },
  subTabActive: { backgroundColor: '#fff' },
  subTabText: { fontSize: 14, fontWeight: '600', color: '#5d5670' },
  labelChip: {
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
    overflow: 'hidden',
  },
  sheetBackdrop: { flex: 1, backgroundColor: 'rgba(25,18,42,0.38)', justifyContent: 'flex-end' },
  sheet: {
    gap: 14,
    width: '100%',
    maxWidth: 620,
    alignSelf: 'center',
    padding: 22,
    paddingBottom: 32,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    backgroundColor: '#fff',
  },
  url: {
    fontFamily: 'monospace',
    fontSize: 12,
    color: '#5d5670',
    backgroundColor: '#f6f4fa',
    padding: 10,
    borderRadius: 10,
  },
  recipient: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: '100%',
    minHeight: 32,
    paddingLeft: 12,
    paddingRight: 8,
    borderRadius: 16,
    backgroundColor: '#f0ebfa',
  },
  recipientText: { fontSize: 15, color: ink, flexShrink: 1 },
  dayChip: { flex: 1, alignItems: 'center', gap: 2, paddingVertical: 8, borderRadius: 14 },
  dayChipToday: { backgroundColor: violet },
  dayChipWeekday: { fontSize: 12, fontWeight: '600', color: '#716a80', textTransform: 'uppercase' },
  dayChipDate: { fontSize: 17, fontWeight: '700', color: ink },
  dayDot: { width: 5, height: 5, borderRadius: 3, backgroundColor: violet },
  answer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: '#dcd3ec',
    backgroundColor: '#fff',
  },
  answerChosen: { backgroundColor: violet, borderColor: violet },
  tabBar: { flexDirection: 'row', borderTopWidth: 1, borderColor: '#eeebf1', backgroundColor: '#fff' },
  tabItem: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 2, minHeight: 56 },
  tabLabel: { fontSize: 12, fontWeight: '600', color: '#716a80' },
  pickerDay: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 40, borderRadius: 20 },
  chosen: { backgroundColor: '#efe9fb' },
  badge: {
    minWidth: 22,
    paddingHorizontal: 6,
    borderRadius: 11,
    overflow: 'hidden',
    textAlign: 'center',
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 22,
    color: '#fff',
    backgroundColor: violet,
  },
  badgeActive: { color: violet, backgroundColor: '#fff' },
  warning: { alignItems: 'flex-start', padding: 12, borderRadius: 12, backgroundColor: '#fbeef0' },
  bold: { color: ink, fontWeight: '600', fontSize: 17 },
  action: {
    gap: 9,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'flex-start',
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: '#f2eefb',
  },
  primary: { backgroundColor: violet },
  danger: { backgroundColor: '#fbe9ec' },
  dim: { opacity: 0.55 },
  actionText: { color: violet, fontSize: 15, fontWeight: '600' },
  white: { color: '#fff' },
  pressed: { opacity: 0.65 },
  iconButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 22 },
  avatar: { width: 41, height: 41, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  masthead: { backgroundColor: '#f2eefb', paddingHorizontal: 22, paddingTop: 16, paddingBottom: 22, gap: 10 },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10 },
  chip: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    maxWidth: '100%',
    minHeight: 44,
    paddingHorizontal: 13,
    borderRadius: 22,
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#dfd8ec',
  },
  chipText: { color: '#4b405e', fontSize: 14, fontWeight: '600', flexShrink: 1 },
  section: {
    paddingHorizontal: 22,
    paddingTop: 21,
    paddingBottom: 5,
    fontSize: 13,
    fontWeight: '600',
    color: '#736b84',
  },
  entry: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 20, paddingTop: 14 },
  entryBody: { flex: 1, gap: 3, paddingBottom: 14, borderBottomWidth: 1, borderColor: '#eeebf1' },
  sender: { flex: 1, color: ink, fontSize: 14, lineHeight: 20 },
  subject: { fontSize: 16, lineHeight: 21, color: ink },
  snippet: { color: '#696576', fontSize: 14, lineHeight: 20 },
  time: { color: '#716a80', fontSize: 12, fontVariant: ['tabular-nums'] },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: violet },
  card: {
    borderWidth: 1,
    borderColor: '#e6e1ed',
    borderRadius: 18,
    overflow: 'hidden',
    backgroundColor: '#fff',
  },
  reply: {
    backgroundColor: '#f6f3fb',
    borderColor: '#e5dff0',
    borderWidth: 1,
    padding: 18,
    gap: 10,
    borderRadius: 18,
    marginTop: 10,
  },
  input: {
    backgroundColor: '#fff',
    borderColor: '#d8d1e4',
    borderWidth: 1,
    borderRadius: 12,
    minHeight: 106,
    textAlignVertical: 'top',
    padding: 14,
    fontSize: 16,
    color: ink,
  },
  attachment: {
    minHeight: 48,
    paddingLeft: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#e5dff0',
    backgroundColor: '#faf8fd',
  },
  quote: { borderLeftWidth: 3, borderColor: '#dcd3ec', paddingLeft: 12, lineHeight: 21 },
  toastWrap: { position: 'absolute', left: 0, right: 0, bottom: 18, alignItems: 'center', paddingHorizontal: 16 },
  toast: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    width: '100%',
    maxWidth: 520,
    minHeight: 52,
    paddingLeft: 18,
    paddingRight: 8,
    borderRadius: 16,
    backgroundColor: '#2c2540',
  },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 50,
    paddingHorizontal: 22,
    borderBottomWidth: 1,
    borderColor: '#eeebf1',
  },
  fieldLabel: { width: 42, color: '#686376', fontSize: 15 },
  fieldInput: { flex: 1, minHeight: 48, fontSize: 16, color: ink, paddingVertical: 10 },
  fab: {
    position: 'absolute',
    right: 20,
    bottom: 22,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    minHeight: 54,
    paddingHorizontal: 20,
    borderRadius: 18,
    backgroundColor: violet,
    shadowColor: '#2c1d5c',
    shadowOpacity: 0.25,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 5,
  },
  tab: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minHeight: 40,
    paddingHorizontal: 13,
    borderRadius: 20,
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#dfd8ec',
  },
  tabActive: { backgroundColor: violet, borderColor: violet },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 46,
    paddingHorizontal: 13,
    borderRadius: 14,
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: '#dfd8ec',
  },
  code: {
    color: '#493584',
    backgroundColor: '#ede7fb',
    borderRadius: 10,
    overflow: 'hidden',
    padding: 12,
    textAlign: 'center',
    fontWeight: '700',
    fontSize: 26,
    letterSpacing: 3,
    fontVariant: ['tabular-nums'],
  },
});
