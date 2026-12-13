import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';
import { Image, Text } from 'react-native';
import type { TimuSource } from './timu';

interface CustomEmojis {
  names: string[];
  source: TimuSource | null;
}

const Context = createContext<CustomEmojis>({ names: [], source: null });

export const useCustomEmoji = () => useContext(Context);

/** The organization's own emojis, read once Timu opens, for the screens below. */
export function CustomEmojiFeed({ source, children }: { source: TimuSource; children: ReactNode }) {
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    source.customEmoji().then(
      (all) => setNames(all.map((e) => e.name)),
      () => undefined,
    );
  }, [source]);
  return <Context.Provider value={{ names, source }}>{children}</Context.Provider>;
}

/** An emoji as text shows it: Unicode's as it is, the organization's `:name:` as its image. */
export function EmojiText({ emoji, size = 20 }: { emoji: string; size?: number }) {
  const { names, source } = useCustomEmoji();
  const named = /^:([a-z0-9_+-]{1,32}):$/.exec(emoji)?.[1];
  const known = !!named && names.includes(named);
  const [image, setImage] = useState<{ uri: string; headers: Record<string, string> } | null>(null);
  useEffect(() => {
    if (known && named && source) {
      source.emojiImage(named).then(setImage, () => undefined);
    }
  }, [known, named, source]);
  if (!known || !image) {
    return <Text>{emoji}</Text>;
  }
  return <Image accessibilityLabel={emoji} source={image} style={{ width: size, height: size }} />;
}
