import { useMemo, useState } from 'react';
import { FlatList, Platform, Pressable, StyleSheet, Text, TextInput, type TextStyle, View } from 'react-native';
import { lang, t } from '../i18n';
import { c, themed } from '../shared/theme';
import { IconButton } from '../shared/ui';

interface Emoji {
  unicode: string;
  label: string;
  tags?: string[];
  group?: number;
  order?: number;
}

const plain = (Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) as TextStyle;

/** Unicode's emojis, named in the app's language, components left out. */
const EMOJIS: Emoji[] = (
  (lang === 'fr' ? require('emojibase-data/fr/compact.json') : require('emojibase-data/en/compact.json')) as Emoji[]
)
  .filter((e) => e.group !== undefined && e.group !== 2)
  .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

/** Case and accents ignored: "fusee" finds "fusée". */
const fold = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleLowerCase();

/** Picked lately, most recent first, for as long as the app runs. */
let recent: string[] = [];

/** Every emoji, found by its name or its words in the app's language, the recent ones first. */
export function EmojiPicker({ pick, back }: { pick: (emoji: string) => void; back: () => void }) {
  const [query, setQuery] = useState('');
  const shown = useMemo(() => {
    const words = fold(query.trim());
    if (!words) {
      const lately = recent.map((u) => EMOJIS.find((e) => e.unicode === u)).filter((e): e is Emoji => !!e);
      return [...lately, ...EMOJIS.filter((e) => !recent.includes(e.unicode))];
    }
    return EMOJIS.filter((e) => fold(e.label).includes(words) || e.tags?.some((tag) => fold(tag).startsWith(words)));
  }, [query]);
  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <IconButton label={t.timuTab} icon="arrow-left" onPress={back} color={c.ink} />
        <TextInput
          accessibilityLabel={t.emojiSearch}
          placeholder={t.emojiSearch}
          placeholderTextColor={c.faint}
          autoFocus
          value={query}
          onChangeText={setQuery}
          style={[styles.search, plain]}
        />
      </View>
      <FlatList
        data={shown}
        keyExtractor={(e) => e.unicode}
        numColumns={8}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: 8 }}
        ListEmptyComponent={<Text style={styles.empty}>{t.emojiNone}</Text>}
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={item.label}
            onPress={() => {
              recent = [item.unicode, ...recent.filter((u) => u !== item.unicode)].slice(0, 24);
              pick(item.unicode);
            }}
            style={({ pressed }) => [styles.cell, pressed && { backgroundColor: c.fill }]}
          >
            <Text style={{ fontSize: 26 }}>{item.unicode}</Text>
          </Pressable>
        )}
      />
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
  search: { flex: 1, fontSize: 16, color: c.ink, paddingVertical: 8 },
  cell: { flex: 1, aspectRatio: 1, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  empty: { padding: 16, color: c.muted },
}));
