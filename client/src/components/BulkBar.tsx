import { type ReactNode, useEffect, useRef } from 'react';
import { useI18n } from '../i18n';

interface Props {
  count: number;
  total: number;
  loadingPage?: boolean;
  /** Partial selection: select everything. Full selection: clear it. */
  onToggleAll: () => void;
  /**
   * The folder holds more conversations than are loaded: once all loaded ones are checked, every
   * one of the folder can be (`selected`), actions then going to all of them.
   */
  every?: {
    loading?: boolean;
    retry?: () => void;
    search?: boolean;
    total: number;
    selected: boolean;
    onSelect: () => void;
  };
  children: ReactNode;
}

/** Replaces the list title while conversations are checked. */
export function BulkBar({ count, total, loadingPage, onToggleAll, every, children }: Props) {
  const { t, plural } = useI18n();
  const all = count === total;
  const boxRef = useRef<HTMLInputElement>(null);
  const shown = every?.selected ? every.total : count;

  // "Mixed" state only exists as a DOM property.
  useEffect(() => {
    if (boxRef.current) {
      boxRef.current.indeterminate = !all;
    }
  }, [all]);

  return (
    <>
      <div className="-my-1 -ml-1 flex min-h-[34px] items-center gap-2">
        <input
          ref={boxRef}
          type="checkbox"
          disabled={loadingPage}
          checked={all}
          readOnly
          aria-label={all ? t.clearSelection : t.selectAll}
          title={all ? t.clearSelection : t.selectAll}
          className="bg-accent-emphasis checked:after:border-fg-on-emphasis indeterminate:after:border-fg-on-emphasis mx-[7px] grid size-5 flex-none cursor-pointer appearance-none place-items-center rounded-[5px] checked:after:-mt-0.5 checked:after:h-[10px] checked:after:w-[5px] checked:after:rotate-45 checked:after:border-r-[2.5px] checked:after:border-b-[2.5px] indeterminate:after:w-[10px] indeterminate:after:border-b-[2.5px]"
          onClick={onToggleAll}
        />
        <span className="text-fg-muted min-w-0 flex-1 truncate text-sm" aria-live="polite">
          <strong className="text-fg">{shown}</strong>{' '}
          <span className="@max-[380px]/messages:hidden">{plural(shown, t.selected)}</span>
        </span>
        <div className="flex flex-none items-center">{children}</div>
      </div>
      {/* Under the bar: the offer to go past what is loaded, or what is chosen. */}
      {all && every && (
        <div className="bg-canvas-muted text-fg-muted rounded-md px-3 py-2 text-xs" aria-live="polite">
          {every.retry ? (
            <button type="button" className="text-fg-accent font-medium hover:underline" onClick={every.retry}>
              {t.moreFailed} · {t.retry}
            </button>
          ) : every.loading ? (
            <span>
              {t.loadingMore} ({count} / {every.total})
            </span>
          ) : every.selected ? (
            plural(every.total, every.search ? t.matchingSelected : t.everySelected)
          ) : (
            <button type="button" className="text-fg-accent font-medium hover:underline" onClick={every.onSelect}>
              {plural(every.total, every.search ? t.selectMatching : t.selectEvery)}
            </button>
          )}
        </div>
      )}
    </>
  );
}
