import { useEffect, useMemo, useState } from 'react';
import {
  BackHandler,
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  type TextStyle,
  View,
} from 'react-native';
import { t } from '../i18n';
import { c, themed } from '../shared/theme';
import { Icon, IconButton } from '../shared/ui';
import { allZones, cityOf, deviceZone, offsetMinutes, offsetOf } from './zone';

const plain = (Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) as TextStyle;

/** "Paris · UTC+1": a zone as a row's value says it. */
export const zoneLabel = (zone: string) => `${cityOf(zone)} · ${offsetOf(zone)}`;

/** A word typed matches a zone by its city, its full name or its offset ("utc+1"). */
const normalize = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[_\s/]+/g, ' ')
    .replace('−', '-')
    .toLowerCase();

/**
 * Every zone, west to east, to pick one, as Google Calendar's: searched by city or offset, the one
 * chosen ticked. With `device`, a switch first follows the phone's zone instead (value null).
 */
export function ZonePicker({
  title,
  value,
  device,
  back,
  backLabel,
  pick,
}: {
  title: string;
  /** null: the phone's, when `device` offers it. */
  value: string | null;
  device?: boolean;
  back: () => void;
  /** What going back leads to (the settings), said to screen readers. */
  backLabel: string;
  pick: (zone: string | null) => void;
}) {
  const [search, setSearch] = useState('');
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      back();
      return true;
    });
    return () => sub.remove();
  }, [back]);

  const zones = useMemo(() => {
    const now = new Date();
    return allZones()
      .map((id) => ({ id, offset: offsetMinutes(id, now), label: offsetOf(id, now) }))
      .sort((a, b) => a.offset - b.offset || cityOf(a.id).localeCompare(cityOf(b.id)));
  }, []);
  const shown = useMemo(() => {
    const words = normalize(search).split(' ').filter(Boolean);
    return words.length
      ? zones.filter((z) => {
          const text = normalize(`${z.id} ${z.label}`);
          return words.every((w) => text.includes(w));
        })
      : zones;
  }, [zones, search]);
  const followsDevice = device && value === null;
  const phone = deviceZone();

  return (
    <View style={{ flex: 1, backgroundColor: c.canvas }}>
      <View style={z.bar}>
        <IconButton label={backLabel} icon="arrow-left" onPress={back} color={c.ink} />
        <Text accessibilityRole="header" numberOfLines={1} style={z.title}>
          {title}
        </Text>
      </View>
      {device && (
        <View style={{ paddingHorizontal: 16, gap: 8, paddingBottom: 12 }}>
          <View style={[z.group, z.row]}>
            <Text style={z.label}>{t.useDeviceZone}</Text>
            <Switch
              accessibilityLabel={t.useDeviceZone}
              value={followsDevice}
              onValueChange={(on) => pick(on ? null : phone)}
              trackColor={{ true: c.accent, false: c.edge }}
              thumbColor="#fff"
            />
          </View>
          <Text style={z.hint}>{followsDevice ? t.deviceZoneHint(zoneLabel(phone)) : t.chosenZoneHint}</Text>
        </View>
      )}
      {!followsDevice && (
        <>
          <View style={[z.group, z.search]}>
            <Icon name="search" size={18} color={c.muted} />
            <TextInput
              accessibilityLabel={t.searchTimeZone}
              placeholder={t.searchTimeZone}
              placeholderTextColor={c.faint}
              value={search}
              onChangeText={setSearch}
              autoCorrect={false}
              autoCapitalize="none"
              style={[z.label, { minHeight: 46 }, plain]}
            />
          </View>
          <FlatList
            data={shown}
            keyExtractor={(item) => item.id}
            keyboardShouldPersistTaps="handled"
            initialScrollIndex={search ? undefined : Math.max(0, shown.findIndex((item) => item.id === value) - 3)}
            getItemLayout={(_, index) => ({ length: ROW, offset: ROW * index, index })}
            contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 40 }}
            ListEmptyComponent={<Text style={[z.hint, { paddingTop: 12 }]}>{t.noTimeZone}</Text>}
            renderItem={({ item }) => {
              const on = item.id === value;
              return (
                <Pressable
                  accessibilityRole="radio"
                  accessibilityState={{ selected: on }}
                  aria-checked={on}
                  accessibilityLabel={`${cityOf(item.id)}, ${item.label}`}
                  onPress={() => pick(item.id)}
                  style={({ pressed }) => [z.zone, on && { backgroundColor: c.accentSoft }, pressed && z.pressed]}
                >
                  <Text style={[z.offset, on && { color: c.accentText }]}>{item.label}</Text>
                  <View style={{ flex: 1 }}>
                    <Text numberOfLines={1} style={[z.label, on && { color: c.accentText, fontWeight: '700' }]}>
                      {cityOf(item.id)}
                    </Text>
                    <Text numberOfLines={1} style={z.region}>
                      {item.id.replaceAll('_', ' ')}
                      {item.id === phone ? ` · ${t.phoneZone}` : ''}
                    </Text>
                  </View>
                  {on && <Icon name="check" size={18} color={c.accentText} />}
                </Pressable>
              );
            }}
          />
        </>
      )}
    </View>
  );
}

const ROW = 60;

const z = themed(() => ({
  bar: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 8 },
  title: { flex: 1, fontSize: 19, fontWeight: '700', color: c.ink },
  group: {
    backgroundColor: c.card,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 56, paddingHorizontal: 16 },
  search: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    marginHorizontal: 16,
    marginBottom: 8,
  },
  label: { flex: 1, fontSize: 16, lineHeight: 22, color: c.ink },
  hint: { fontSize: 13, lineHeight: 18, color: c.muted, paddingHorizontal: 16 },
  zone: { height: ROW, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12, borderRadius: 12 },
  offset: { width: 76, fontSize: 13, color: c.muted, fontVariant: ['tabular-nums'] },
  region: { fontSize: 12, lineHeight: 16, color: c.muted },
  pressed: { backgroundColor: c.fill },
}));
