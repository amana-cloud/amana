import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { fold } from './mentions';

/** An emoji as the picker offers it: what it is, its name and the words it is found by. */
interface Emoji {
  unicode: string;
  label: string;
  tags?: string[];
  group?: number;
  order?: number;
}

/** The emojis the person picked last, most recent first, kept in this browser. */
const RECENT_KEY = 'amana:timu:emoji-recent';
const RECENT_COUNT = 24;

function recent(): string[] {
  try {
    const kept = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(kept) ? kept.filter((e) => typeof e === 'string').slice(0, RECENT_COUNT) : [];
  } catch {
    return [];
  }
}

function remember(emoji: string) {
  try {
    localStorage.setItem(
      RECENT_KEY,
      JSON.stringify([emoji, ...recent().filter((e) => e !== emoji)].slice(0, RECENT_COUNT)),
    );
  } catch {
    // Storage refused: nothing is remembered, nothing else changes.
  }
}

/** Unicode's emojis, named in the app's language, by group; downloaded when the picker first opens. */
async function load(lang: string) {
  const [data, messages] = await Promise.all(
    lang === 'fr'
      ? [import('emojibase-data/fr/compact.json'), import('emojibase-data/fr/messages.json')]
      : [import('emojibase-data/en/compact.json'), import('emojibase-data/en/messages.json')],
  );
  const emojis = (data.default as Emoji[]).filter((e) => e.group !== undefined && e.group !== 2);
  emojis.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const groups = (messages.default.groups as { key: string; message: string; order: number }[]).filter(
    (g) => g.order !== 2,
  );
  return { emojis, groups };
}

/**
 * Every emoji, found by its name or its words in the app's language, the person's recent ones first;
 * as Slack's picker offers them, for a message or a reaction.
 */
export function EmojiPicker({ onPick }: { onPick: (emoji: string) => void }) {
  const { t, lang } = useI18n();
  const [query, setQuery] = useState('');
  const set = useQuery({ queryKey: ['emoji', lang], queryFn: () => load(lang), staleTime: Number.POSITIVE_INFINITY });
  const [lately] = useState(recent);
  const found = useMemo(() => {
    const words = fold(query.trim());
    if (!words || !set.data) {
      return null;
    }
    return set.data.emojis.filter(
      (e) => fold(e.label).includes(words) || e.tags?.some((tag) => fold(tag).startsWith(words)),
    );
  }, [query, set.data]);
  const pick = (emoji: string) => {
    remember(emoji);
    onPick(emoji);
  };
  const grid = (list: { unicode: string; label: string }[]) => (
    <div className="timu-emoji-grid">
      {list.map((e) => (
        <button key={e.unicode} type="button" aria-label={e.label} title={e.label} onClick={() => pick(e.unicode)}>
          {e.unicode}
        </button>
      ))}
    </div>
  );
  const named = (unicode: string) => set.data?.emojis.find((e) => e.unicode === unicode)?.label ?? unicode;
  return (
    <div className="timu-emoji-picker">
      <input
        type="search"
        data-autofocus
        // biome-ignore lint/a11y/noAutofocus: the picker opens to be searched.
        autoFocus
        aria-label={t.timuFindEmoji}
        placeholder={t.timuFindEmoji}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        className="border-line-emphasis bg-canvas w-full rounded-md border px-3 py-1.5 text-sm"
      />
      <div className="timu-emoji-scroll">
        {set.isPending && (
          <p role="status" className="text-fg-muted p-2 text-sm">
            {t.loadingList}
          </p>
        )}
        {found ? (
          found.length ? (
            grid(found)
          ) : (
            <p className="text-fg-muted p-2 text-sm">{t.noResults(query)}</p>
          )
        ) : (
          <>
            {lately.length > 0 && (
              <section aria-label={t.timuRecentEmoji}>
                <h4>{t.timuRecentEmoji}</h4>
                {grid(lately.map((unicode) => ({ unicode, label: named(unicode) })))}
              </section>
            )}
            {set.data?.groups.map((group) => (
              <section key={group.key} aria-label={group.message}>
                <h4>{group.message}</h4>
                {grid(set.data.emojis.filter((e) => e.group === group.order))}
              </section>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
