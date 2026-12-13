import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useI18n } from '../i18n';
import { EmojiText, useCustomEmoji } from './customEmoji';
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
  const custom = useCustomEmoji();
  const [adding, setAdding] = useState(false);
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
          <EmojiText emoji={e.unicode} size={24} />
        </button>
      ))}
    </div>
  );
  const ours = custom.names
    .filter((name) => !query.trim() || name.includes(fold(query.trim())))
    .map((name) => ({ unicode: `:${name}:`, label: `:${name}:` }));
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
          found.length || ours.length ? (
            grid([...ours, ...found])
          ) : (
            <p className="text-fg-muted p-2 text-sm">{t.noResults(query)}</p>
          )
        ) : (
          <>
            <section aria-label={t.timuOurEmoji}>
              <h4>{t.timuOurEmoji}</h4>
              {grid(ours)}
              {adding ? (
                <AddEmoji
                  onDone={() => {
                    setAdding(false);
                    custom.refresh();
                  }}
                />
              ) : (
                <button type="button" className="text-fg-accent px-1 text-xs underline" onClick={() => setAdding(true)}>
                  {t.timuAddEmoji}
                </button>
              )}
            </section>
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

/** Adds one of the organization's emojis: a small image under a name of its own. */
function AddEmoji({ onDone }: { onDone: () => void }) {
  const { t } = useI18n();
  const { api } = useCustomEmoji();
  const [name, setName] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState('');
  const valid = /^[a-z0-9_+-]{1,32}$/.test(name) && !!file;
  return (
    // Not a form: the picker sits in the composer's own.
    <div className="flex flex-col gap-2 py-2">
      <label className="flex items-center gap-2 text-sm">
        {t.timuEmojiName}
        <input
          value={name}
          onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9_+-]/g, ''))}
          maxLength={32}
          placeholder="shipit"
          className="border-line-emphasis bg-canvas min-w-0 flex-1 rounded-md border px-2 py-1"
        />
      </label>
      <label className="flex items-center gap-2 text-sm">
        {t.timuEmojiImage}
        <input
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          className="min-w-0 flex-1 text-xs"
        />
      </label>
      <p className="text-fg-muted text-xs">{t.timuEmojiHint}</p>
      {error && (
        <p role="alert" className="text-fg-danger text-xs">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn btn-secondary btn-sm" onClick={onDone}>
          {t.cancel}
        </button>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!valid}
          onClick={() => {
            if (!valid || !api || !file) {
              return;
            }
            api
              .addEmoji(name, file)
              .then(onDone, (failure: Error) =>
                setError(
                  failure.message.endsWith('409')
                    ? t.timuEmojiTaken
                    : failure.message.endsWith('413')
                      ? t.timuEmojiTooBig
                      : t.timuEmojiFailed,
                ),
              );
          }}
        >
          {t.timuAddEmoji}
        </button>
      </div>
    </div>
  );
}
