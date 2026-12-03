import { ChevronDown, History, Mail, SlidersHorizontal, X } from 'lucide-react';
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { hasToken, normalize, OPERATORS, QUICK_FILTERS, toggleToken } from '../search';
import { quoteValue } from '../searchForm';
import { useRecentSearches } from '../settings';
import type { Conversation } from '../threads';
import type { Contact, Label } from '../types';
import { type AdvancedField, AdvancedSearch } from './AdvancedSearch';
import { IconButton } from './IconButton';
import { type ChipField, SearchChipPicker } from './SearchChipPicker';
import { SearchField } from './SearchField';

interface Props {
  account: string;
  query: string;
  onQuery: (q: string) => void;
  onCommit: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
  contacts: Contact[];
  labels: Label[];
  matches: Conversation[];
  onOpen: (id: string) => void;
  onFilter?: (q: string) => void;
  onFocus: () => void;
}
export function MailSearch({
  account,
  query,
  onQuery,
  onCommit,
  inputRef,
  contacts,
  labels,
  matches,
  onOpen,
  onFilter,
  onFocus,
}: Props) {
  const { t } = useI18n();
  const [show, setShow] = useState(false);
  const [picker, setPicker] = useState<ChipField | null>(null);
  const closePicker = useCallback(() => setPicker(null), []);
  const [advanced, setAdvanced] = useState<AdvancedField | null>(null);
  const { recent, remember, remove } = useRecentSearches(account);
  const root = useRef<HTMLElement>(null);
  const pointerOutside = useRef(false);
  useEffect(() => {
    if (!show) return;
    function outside(e: Event) {
      return e.target instanceof Node && !root.current?.contains(e.target);
    }
    function down(e: PointerEvent) {
      pointerOutside.current = outside(e);
    }
    function click(e: MouseEvent) {
      pointerOutside.current = false;
      if (outside(e)) finish(query);
    }
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('click', click, true);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('click', click, true);
    };
  });
  const panel = useRef<HTMLFieldSetElement>(null);
  const finish = (q: string) => {
    remember(q);
    onCommit();
    setShow(false);
  };
  const submit = (q: string) => {
    onQuery(q);
    finish(q);
  };
  const fragment = query.match(/(?:^|\s)(-?)([^\s"(){}]*)$/)?.[0].trimStart() ?? '';
  const prefix = query.slice(0, query.length - fragment.length);
  const negative = fragment.startsWith('-') ? '-' : '';
  const typed = normalize(fragment.slice(negative.length));
  const colon = typed.indexOf(':');
  const op = colon < 0 ? '' : typed.slice(0, colon);
  const needle = typed.slice(colon + 1);
  const options: { id?: string; text: string; run: () => void; recent?: boolean; message?: boolean }[] = [];
  const completion = (value: string, text = value) =>
    options.push({
      text,
      run: () => {
        onQuery(prefix + negative + value);
        inputRef.current?.focus();
        if (!value.endsWith(':')) {
          finish(prefix + negative + value);
        } else setShow(true);
      },
    });
  if (show && !query.trim()) {
    for (const q of recent) options.push({ text: q, recent: true, run: () => submit(q) });
  } else if (show) {
    if (typed && !op)
      for (const name of OPERATORS.filter((name) => name.startsWith(typed)).slice(0, 4)) completion(`${name}:`);
    if (typed && (!op || op === 'from' || op === 'to')) {
      for (const c of contacts.filter((c) => normalize(`${c.name} ${c.email}`).includes(needle)).slice(0, 2)) {
        for (const field of op ? [op] : ['from', 'to'])
          completion(`${field}:${quoteValue(c.email)}`, `${field}:${c.email} · ${c.name}`);
      }
    }
    if (typed && (!op || op === 'label'))
      for (const l of labels.filter((l) => normalize(l.name).includes(needle)).slice(0, 3))
        completion(`label:${quoteValue(l.name)}`);
    for (const c of matches.slice(0, 3))
      options.push({
        text: c.subject || t.noSubject,
        id: c.id,
        message: true,
        run: () => {
          finish(query);
          onOpen(c.id);
        },
      });
  }
  const quickLabels = {
    'is:unread': t.filterUnread,
    'is:starred': t.filterStarred,
    'has:attachment': t.filterAttachments,
  };
  const chip =
    'border-line text-fg-muted hover:bg-hover inline-flex h-7 shrink-0 items-center gap-1 rounded-full border px-3 text-xs aria-pressed:bg-accent-muted aria-pressed:text-fg-accent';
  const openPanel = (focus: AdvancedField) => {
    setShow(false);
    closePicker();
    setAdvanced(focus);
  };
  return (
    <search
      ref={root}
      className="border-line relative z-10 shrink-0 border-b px-4 py-2"
      onKeyDown={(e) => {
        if (picker && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          root.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')?.focus();
          closePicker();
        }
      }}
      onBlur={(e) => {
        if (!pointerOutside.current && !e.currentTarget.contains(e.relatedTarget)) {
          setShow(false);
          closePicker();
          if (show) finish(query);
        }
      }}
    >
      <SearchField
        label={t.searchPlaceholder}
        query={query}
        onChange={(q) => {
          onQuery(q);
          setShow(true);
        }}
        inputRef={inputRef}
        onFocus={() => {
          onFocus();
          closePicker();
          setShow(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            submit(query);
            inputRef.current?.blur();
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            setShow(false);
          }
          if (e.key === 'ArrowDown' && options.length) {
            e.preventDefault();
            panel.current?.querySelector('button')?.focus();
          }
        }}
      >
        <IconButton icon={SlidersHorizontal} label={t.advancedSearch} onClick={() => openPanel('words')} />
      </SearchField>
      {show && options.length > 0 && (
        <fieldset
          ref={panel}
          className="border-line bg-canvas max-h-[32dvh] max-w-3xl overflow-auto rounded-md border p-1 shadow-sm"
          aria-label={query.trim() ? t.searchSuggestions : t.recentSearches}
        >
          {options.map((option) => (
            <div key={option.id ?? option.text} className="flex items-center">
              <button
                type="button"
                className="hover:bg-hover flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1 text-left text-sm"
                onClick={option.run}
              >
                {option.recent && <History size={14} />} {option.message && <Mail size={14} />}
                <span className="truncate">{option.text}</span>
              </button>
              {option.recent && (
                <IconButton
                  icon={X}
                  className="size-7"
                  label={t.removeValue(option.text)}
                  onClick={() => remove(option.text)}
                />
              )}
            </div>
          ))}
        </fieldset>
      )}
      <fieldset className="mt-2 flex min-w-0 gap-1 overflow-x-auto" aria-label={t.filters}>
        {(['from', 'to', 'within'] as const).map((field) => (
          <button
            key={field}
            type="button"
            className={chip}
            aria-controls="search-chip-picker"
            aria-expanded={picker === field}
            onClick={() => {
              onFocus();
              setShow(false);
              setPicker(picker === field ? null : field);
            }}
          >
            {{ from: t.from, to: t.to, within: t.anyTime }[field]}
            <ChevronDown size={12} />
          </button>
        ))}
        {QUICK_FILTERS.map((token) => (
          <button
            key={token}
            type="button"
            className={chip}
            aria-pressed={hasToken(query, token)}
            title={token}
            onClick={() => submit(toggleToken(query, token))}
          >
            {quickLabels[token]}
          </button>
        ))}
        <button type="button" className={chip} onClick={() => openPanel('words')}>
          {t.advancedSearch}
        </button>
        {query.trim() && onFilter && (
          <button type="button" className={chip} onClick={() => onFilter(query)}>
            {t.filterFromSearch}
          </button>
        )}
      </fieldset>
      {picker && (
        <SearchChipPicker
          key={picker}
          query={query}
          field={picker}
          contacts={contacts}
          onClose={closePicker}
          onCustom={() => openPanel('within')}
          onApply={(q) => {
            closePicker();
            submit(q);
          }}
        />
      )}
      {advanced && (
        <AdvancedSearch
          focus={advanced}
          query={query}
          labels={labels}
          onClose={() => setAdvanced(null)}
          onSearch={(q) => {
            setAdvanced(null);
            submit(q);
          }}
          onFilter={
            onFilter &&
            ((q) => {
              setAdvanced(null);
              onFilter(q);
            })
          }
        />
      )}
    </search>
  );
}
