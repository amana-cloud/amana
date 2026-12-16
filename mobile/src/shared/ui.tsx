import Feather from '@expo/vector-icons/Feather';
import { type ComponentProps, useEffect, useState } from 'react';
import { ActivityIndicator, Image, Pressable, Text, View } from 'react-native';
import { t } from '../i18n';
import { c, themed } from './theme';

export type IconName = ComponentProps<typeof Feather>['name'];
export function Icon({ name, size = 20, color = c.ink }: { name: IconName; size?: number; color?: string }) {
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
  color = c.ink,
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
      style={({ pressed }) => [
        s.iconButton,
        active && { backgroundColor: c.accentSoft },
        (pressed || disabled) && s.dim,
      ]}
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
        <Text style={{ color: c.onInverse, flex: 1, fontSize: 15 }}>{notice.text}</Text>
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
            <Text style={{ color: c.inverseAccent, fontWeight: '700', fontSize: 15 }}>{t.undo}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

export function Avatar({ name, address }: { name?: string | null; address?: string }) {
  const title = name?.trim() || address?.split('@')[0] || '?';
  const words = title.split(/[\s._-]+/).filter(Boolean);
  const initials = ((words[0]?.[0] ?? '?') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
  const hash = Array.from(address || title).reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
  const [backgroundColor, color] = c.avatars[hash % c.avatars.length];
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

/** What the person is told of an error: a failed request said plainly, not as the engine says it. */
export function errorText(error: unknown) {
  if (!(error instanceof Error)) {
    return t.unknownError;
  }
  const unreached = /^(fetch failed|Network request failed|Failed to fetch)/i.test(error.message);
  return unreached ? t.serverUnreachable : error.message;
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
  const color = primary ? c.onAccent : danger ? c.danger : c.accentText;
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
      <ActivityIndicator color={c.accentText} />
      <Text style={s.muted}>{t.loading}</Text>
    </View>
  );
}

export const s = themed(() => ({
  screen: { flex: 1, backgroundColor: c.screen },
  page: { width: '100%', maxWidth: 760, alignSelf: 'center', flex: 1, backgroundColor: c.card },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 19,
    paddingVertical: 6,
    backgroundColor: c.tint,
  },
  brand: { fontWeight: '700', fontSize: 23, letterSpacing: -1.2, color: c.ink },
  inline: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  content: { padding: 22, gap: 14 },
  title: { fontSize: 32, lineHeight: 39, letterSpacing: -1.15, fontWeight: '700', color: c.ink },
  text: { fontSize: 16, lineHeight: 25, color: c.text },
  muted: { fontSize: 14, lineHeight: 20, color: c.subtle },
  error: { fontSize: 15, color: c.danger },
  card2: {
    marginHorizontal: 14,
    marginVertical: 5,
    padding: 14,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: c.line,
    backgroundColor: c.card,
  },
  suggestions: { borderBottomWidth: 1, borderColor: c.line, backgroundColor: c.fill, paddingVertical: 4 },
  suggestion: { paddingHorizontal: 22, paddingVertical: 8, minHeight: 56 },
  subTab: { minHeight: 34, paddingHorizontal: 12, borderRadius: 17, justifyContent: 'center' },
  subTabActive: { backgroundColor: c.card },
  subTabText: { fontSize: 14, fontWeight: '600', color: c.subtle },
  labelChip: {
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
    overflow: 'hidden',
  },
  sheetBackdrop: { flex: 1, backgroundColor: c.backdrop, justifyContent: 'flex-end' },
  sheet: {
    gap: 14,
    width: '100%',
    maxWidth: 620,
    alignSelf: 'center',
    padding: 22,
    paddingBottom: 32,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    backgroundColor: c.card,
  },
  url: {
    fontFamily: 'monospace',
    fontSize: 12,
    color: c.subtle,
    backgroundColor: c.fill,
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
    backgroundColor: c.accentSoft,
  },
  recipientText: { fontSize: 15, color: c.ink, flexShrink: 1 },
  tabBar: { flexDirection: 'row', borderTopWidth: 1, borderColor: c.line, backgroundColor: c.card },
  tabItem: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 2, minHeight: 56 },
  tabLabel: { fontSize: 12, fontWeight: '600', color: c.subtle },
  pickerDay: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 40, borderRadius: 20 },
  chosen: { backgroundColor: c.accentSoft },
  badge: {
    minWidth: 22,
    paddingHorizontal: 6,
    borderRadius: 11,
    overflow: 'hidden',
    textAlign: 'center',
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 22,
    color: c.onAccent,
    backgroundColor: c.accent,
  },
  badgeActive: { color: c.accentText, backgroundColor: c.onAccent },
  warning: { alignItems: 'flex-start', padding: 12, borderRadius: 12, backgroundColor: c.dangerSoft },
  bold: { color: c.ink, fontWeight: '600', fontSize: 17 },
  action: {
    gap: 9,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'flex-start',
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: c.tint,
  },
  primary: { backgroundColor: c.accent },
  danger: { backgroundColor: c.dangerSoft },
  dim: { opacity: 0.55 },
  actionText: { color: c.accentText, fontSize: 15, fontWeight: '600' },
  white: { color: c.onAccent },
  pressed: { opacity: 0.65 },
  iconButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 22 },
  avatar: { width: 41, height: 41, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  masthead: { backgroundColor: c.tint, paddingHorizontal: 22, paddingTop: 16, paddingBottom: 22, gap: 10 },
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
    backgroundColor: c.card,
    borderWidth: 1,
    borderColor: c.edge,
  },
  chipText: { color: c.soft, fontSize: 14, fontWeight: '600', flexShrink: 1 },
  section: {
    paddingHorizontal: 22,
    paddingTop: 21,
    paddingBottom: 5,
    fontSize: 13,
    fontWeight: '600',
    color: c.subtle,
  },
  entry: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 20, paddingTop: 14 },
  entryBody: { flex: 1, gap: 3, paddingBottom: 14, borderBottomWidth: 1, borderColor: c.line },
  sender: { flex: 1, color: c.ink, fontSize: 14, lineHeight: 20 },
  subject: { fontSize: 16, lineHeight: 21, color: c.ink },
  snippet: { color: c.subtle, fontSize: 14, lineHeight: 20 },
  time: { color: c.subtle, fontSize: 12, fontVariant: ['tabular-nums'] },
  dot: { width: 7, height: 7, borderRadius: 4, backgroundColor: c.accent },
  card: {
    borderWidth: 1,
    borderColor: c.line,
    borderRadius: 18,
    overflow: 'hidden',
    backgroundColor: c.card,
  },
  reply: {
    backgroundColor: c.tint,
    borderColor: c.edge,
    borderWidth: 1,
    padding: 18,
    gap: 10,
    borderRadius: 18,
    marginTop: 10,
  },
  input: {
    backgroundColor: c.card,
    borderColor: c.edge,
    borderWidth: 1,
    borderRadius: 12,
    minHeight: 106,
    textAlignVertical: 'top',
    padding: 14,
    fontSize: 16,
    color: c.ink,
  },
  attachment: {
    minHeight: 48,
    paddingLeft: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: c.edge,
    backgroundColor: c.fill,
  },
  quote: { borderLeftWidth: 3, borderColor: c.edge, paddingLeft: 12, lineHeight: 21 },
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
    backgroundColor: c.inverse,
  },
  field: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 50,
    paddingHorizontal: 22,
    borderBottomWidth: 1,
    borderColor: c.line,
  },
  fieldLabel: { width: 42, color: c.subtle, fontSize: 15 },
  fieldInput: { flex: 1, minHeight: 48, fontSize: 16, color: c.ink, paddingVertical: 10 },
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
    backgroundColor: c.accent,
    shadowColor: c.shadow,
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
    backgroundColor: c.card,
    borderWidth: 1,
    borderColor: c.edge,
  },
  tabActive: { backgroundColor: c.accent, borderColor: c.accent },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 46,
    paddingHorizontal: 13,
    borderRadius: 14,
    backgroundColor: c.card,
    borderWidth: 1,
    borderColor: c.edge,
  },
  code: {
    color: c.accentText,
    backgroundColor: c.accentSoft,
    borderRadius: 10,
    overflow: 'hidden',
    padding: 12,
    textAlign: 'center',
    fontWeight: '700',
    fontSize: 26,
    letterSpacing: 3,
    fontVariant: ['tabular-nums'],
  },
}));
