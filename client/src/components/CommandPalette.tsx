import { type LucideIcon, Search } from 'lucide-react';
import { Fragment, type KeyboardEvent, useEffect, useId, useMemo, useState } from 'react';
import { stripAccents } from '../format';
import { useI18n } from '../i18n';
import { Modal } from './Modal';

export interface Command {
  id: string;
  group: string;
  label: string;
  icon: LucideIcon;
  shortcut?: string;
  run: () => void;
}

interface Props {
  commands: Command[];
  label?: string;
  /** Fallback entry: search the mailbox for what was typed. */
  onSearch?: (text: string) => void;
  onClose: () => void;
}

const normalize = (value: string) => stripAccents(value).toLowerCase();

export function CommandPalette({ commands, label, onSearch, onClose }: Props) {
  const { t } = useI18n();
  const listId = useId();
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);

  const results = useMemo(() => {
    const words = normalize(text).split(/\s+/).filter(Boolean);
    const matches = commands.filter((c) => {
      const haystack = normalize(`${c.group} ${c.label}`);
      return words.every((w) => haystack.includes(w));
    });
    const query = text.trim();
    if (!query || !onSearch) {
      return matches;
    }
    const search: Command = {
      id: 'search',
      group: t.searchGroup,
      label: t.searchFor(query),
      icon: Search,
      run: () => onSearch(query),
    };
    return [...matches, search];
  }, [commands, text, t, onSearch]);

  useEffect(() => {
    document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [listId, active]);

  const run = (command: Command) => {
    onClose();
    command.run();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (results.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (i + step + results.length) % results.length);
    } else if (e.key === 'Enter' && results[active]) {
      e.preventDefault();
      run(results[active]);
    }
  };

  return (
    <Modal
      label={label ?? t.commandPalette}
      onClose={onClose}
      placement="top"
      className="w-[min(600px,calc(100vw-32px))]"
    >
      <div className="border-line text-fg-muted flex items-center gap-3 border-b px-4">
        <Search size={18} />
        <input
          type="text"
          className="text-fg placeholder:text-fg-disabled h-[52px] flex-1 border-0 bg-transparent text-lg outline-0"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={results.length ? `${listId}-${active}` : undefined}
          aria-label={label ?? t.commandPalette}
          placeholder={label ?? t.paletteHint}
          autoComplete="off"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div id={listId} role="listbox" className="m-0 max-h-[380px] list-none overflow-y-auto px-2 pt-1 pb-2">
        {results.map((command, i) => {
          const Icon = command.icon;
          const groupStart = i === 0 || results[i - 1].group !== command.group;
          return (
            <Fragment key={command.id}>
              {groupStart && (
                <div role="presentation" className="text-fg-muted px-3 pt-3 pb-1 text-xs font-medium">
                  {command.group}
                </div>
              )}
              {/* Keyboard selection goes through the combobox (arrows + Enter). */}
              {/* biome-ignore lint/a11y/useKeyWithClickEvents: see above. */}
              <div
                id={`${listId}-${i}`}
                role="option"
                tabIndex={-1}
                aria-selected={i === active}
                className="text-fg aria-selected:bg-accent-muted aria-selected:text-fg-accent [&_svg]:text-fg-muted aria-selected:[&_svg]:text-fg-accent flex h-10 cursor-pointer items-center gap-3 rounded-md px-3"
                onMouseMove={() => setActive(i)}
                onClick={() => run(command)}
              >
                <Icon size={16} strokeWidth={1.75} />
                <span className="flex-1 truncate">{command.label}</span>
                {command.shortcut && <kbd>{command.shortcut}</kbd>}
              </div>
            </Fragment>
          );
        })}
        {results.length === 0 && <div className="text-fg-muted px-3 py-4">{t.noCommand}</div>}
      </div>
      <footer className="border-line text-fg-muted flex flex-wrap items-center gap-x-5 gap-y-1 border-t px-4 py-2.5 text-xs max-sm:hidden">
        <span className="flex items-center gap-1">
          <kbd>↑</kbd>
          <kbd>↓</kbd> {t.hintMove}
        </span>
        <span className="flex items-center gap-1">
          <kbd>{t.enterKey}</kbd> {t.hintRun}
        </span>
        <span className="flex items-center gap-1">
          <kbd>{t.escapeKey}</kbd> {t.hintClose}
        </span>
      </footer>
    </Modal>
  );
}
