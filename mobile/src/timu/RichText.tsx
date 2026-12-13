import type { ReactNode } from 'react';
import { Linking, Platform, Text, View } from 'react-native';
import { c, themed } from '../shared/theme';
import { EmojiText } from './customEmoji';
import { type Block, type Inline, parse } from './markup';

const MONO = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

/** A message's text with its formatting (markup.ts), drawn as native text; `after` ends its last line. */
export function RichText({ body, after }: { body: string; after?: ReactNode }) {
  const blocks = parse(body);
  return (
    <View style={{ gap: 4 }}>
      {blocks.map((block, i) => blockOf(block, i, i === blocks.length - 1 ? after : undefined))}
    </View>
  );
}

function blockOf(block: Block, key: number, after: ReactNode): ReactNode {
  switch (block.kind) {
    case 'paragraph':
      return (
        <Text key={key} selectable style={styles.body}>
          {block.lines.map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one fixed text.
            <Text key={i}>
              {i > 0 && '\n'}
              {line.map(inlineOf)}
            </Text>
          ))}
          {after}
        </Text>
      );
    case 'code':
      return (
        <View key={key} style={styles.codeBlock}>
          <Text selectable style={[styles.body, { fontFamily: MONO, fontSize: 14 }]}>
            {block.text}
          </Text>
          {after}
        </View>
      );
    case 'quote':
      return (
        <View key={key} style={styles.quote}>
          {block.blocks.map((inner, i) => blockOf(inner, i, i === block.blocks.length - 1 ? after : undefined))}
        </View>
      );
    case 'list':
      return (
        <View key={key} style={{ gap: 2 }}>
          {block.items.map((item, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the items of one fixed text.
            <View key={i} style={{ flexDirection: 'row', gap: 6 }}>
              <Text style={styles.body}>{block.ordered ? `${block.start + i}.` : '•'}</Text>
              <Text selectable style={[styles.body, { flex: 1 }]}>
                {item.map(inlineOf)}
                {i === block.items.length - 1 && after}
              </Text>
            </View>
          ))}
        </View>
      );
  }
}

function inlineOf(item: Inline, key: number): ReactNode {
  switch (item.kind) {
    case 'text':
      return item.text;
    case 'bold':
      return (
        <Text key={key} style={{ fontWeight: '700' }}>
          {item.children.map(inlineOf)}
        </Text>
      );
    case 'italic':
      return (
        <Text key={key} style={{ fontStyle: 'italic' }}>
          {item.children.map(inlineOf)}
        </Text>
      );
    case 'strike':
      return (
        <Text key={key} style={{ textDecorationLine: 'line-through' }}>
          {item.children.map(inlineOf)}
        </Text>
      );
    case 'code':
      return (
        <Text key={key} style={styles.code}>
          {item.text}
        </Text>
      );
    case 'custom':
      return <EmojiText key={key} emoji={`:${item.name}:`} />;
    case 'link':
      return (
        <Text
          key={key}
          accessibilityRole="link"
          style={styles.link}
          onPress={() => void Linking.openURL(item.href).catch(() => undefined)}
        >
          {item.text}
        </Text>
      );
  }
}

const styles = themed(() => ({
  body: { fontSize: 16, lineHeight: 23, color: c.ink },
  code: { fontFamily: MONO, fontSize: 14, backgroundColor: c.fill, color: c.ink },
  codeBlock: { backgroundColor: c.fill, borderRadius: 8, padding: 10 },
  quote: { borderLeftWidth: 3, borderColor: c.edge, paddingLeft: 10, gap: 4 },
  link: { color: c.accentText, textDecorationLine: 'underline' },
}));
