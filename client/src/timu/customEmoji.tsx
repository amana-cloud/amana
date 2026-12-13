import { useQuery } from '@tanstack/react-query';
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';
import type { TimuApi } from './api';

/** The organization's own emojis: each name with its image, as an address the page can show. */
export interface CustomEmojis {
  names: string[];
  /** Its image's address, once read; none for a name nobody gave an emoji. */
  url: (name: string) => string | undefined;
  /** Who added it, to know who may take it off. */
  uploader: (name: string) => string | undefined;
  refresh: () => void;
  api: TimuApi | null;
}

export const CustomEmojiContext = createContext<CustomEmojis>({
  names: [],
  url: () => undefined,
  uploader: () => undefined,
  refresh: () => {},
  api: null,
});

export const useCustomEmoji = () => useContext(CustomEmojiContext);

/** The organization's emojis, their images read with the person's session, for the Timu below. */
export function CustomEmojiFeed({ api, children }: { api: TimuApi; children: ReactNode }) {
  const list = useQuery({ queryKey: ['customEmoji'], queryFn: () => api.customEmoji(), staleTime: 60_000 });
  const [urls, setUrls] = useState<Map<string, string>>(new Map());
  const names = (list.data ?? []).map((e) => e.name);
  const key = names.join(' ');
  useEffect(() => {
    let current = true;
    const made: string[] = [];
    void Promise.all(
      key
        .split(' ')
        .filter(Boolean)
        .map(async (name) => {
          try {
            const url = URL.createObjectURL(await api.emojiImage(name));
            made.push(url);
            return [name, url] as const;
          } catch {
            return null;
          }
        }),
    ).then((pairs) => {
      if (current) {
        setUrls(new Map(pairs.filter((p): p is readonly [string, string] => !!p)));
      }
    });
    return () => {
      current = false;
      for (const url of made) {
        URL.revokeObjectURL(url);
      }
    };
  }, [api, key]);
  const value: CustomEmojis = {
    names,
    url: (name) => urls.get(name),
    uploader: (name) => list.data?.find((e) => e.name === name)?.uploader_subject,
    refresh: () => void list.refetch(),
    api,
  };
  return <CustomEmojiContext.Provider value={value}>{children}</CustomEmojiContext.Provider>;
}

/** An emoji as text shows it: Unicode's as it is, the organization's `:name:` as its image. */
export function EmojiText({ emoji, size = 20 }: { emoji: string; size?: number }) {
  const { url } = useCustomEmoji();
  const named = /^:([a-z0-9_+-]{1,32}):$/.exec(emoji);
  const src = named ? url(named[1]) : undefined;
  if (!src) {
    return <>{emoji}</>;
  }
  return <img src={src} alt={emoji} title={emoji} width={size} height={size} className="timu-custom-emoji" />;
}
