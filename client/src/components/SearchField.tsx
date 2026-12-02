import { Search, X } from 'lucide-react';
import { type KeyboardEventHandler, type ReactNode, type RefObject, useRef } from 'react';
import { useI18n } from '../i18n';
import { IconButton } from './IconButton';

export function SearchField({
  query,
  onChange,
  label,
  inputRef,
  onFocus,
  onKeyDown,
  children,
}: {
  query: string;
  onChange: (q: string) => void;
  label: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  onFocus?: () => void;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const fallback = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? fallback;
  return (
    <div className="bg-canvas-inset text-fg-muted focus-within:ring-accent-emphasis flex h-10 max-w-3xl items-center gap-2 rounded-lg px-3 focus-within:ring-2">
      <Search size={17} aria-hidden="true" />
      <input
        type="search"
        ref={ref}
        aria-label={label}
        placeholder={label}
        className="text-fg placeholder:text-fg-muted min-w-0 flex-1 bg-transparent outline-0 [&::-webkit-search-cancel-button]:appearance-none"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onFocus={onFocus}
        onKeyDown={onKeyDown}
      />
      {query && (
        <IconButton
          icon={X}
          label={t.clearSearch}
          className="size-8"
          onClick={() => {
            onChange('');
            ref.current?.focus();
          }}
        />
      )}
      {children}
    </div>
  );
}
