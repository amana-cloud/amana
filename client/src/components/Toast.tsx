import { useEffect, useRef, useState } from 'react';
import { cx } from '../cx';
import { useI18n } from '../i18n';

interface Props {
  text: string;
  onUndo?: () => void;
  onDismiss: () => void;
}

/** Undoable toasts stay longer, and pause while hovered or focused so "Undo" never slips away. */
const DURATION = { plain: 4000, undoable: 10000 };

export function Toast({ text, onUndo, onDismiss }: Props) {
  const { t } = useI18n();
  const [paused, setPaused] = useState(false);
  const remaining = useRef(onUndo ? DURATION.undoable : DURATION.plain);

  useEffect(() => {
    if (paused) {
      return;
    }
    const start = Date.now();
    const timer = window.setTimeout(onDismiss, remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current -= Date.now() - start;
    };
  }, [paused, onDismiss]);

  return (
    <div
      className={cx(
        'fixed z-40 flex min-h-12 w-fit items-center gap-4 rounded-lg bg-sidebar py-2 pr-2 pl-4 text-sidebar-fg-active text-sm shadow-lg ring-1 ring-sidebar-line motion-safe:animate-toast-enter',
        // Bottom left of the mail, past the sidebar; on small screens, centered above the compose button.
        'bottom-6 left-[calc(var(--sidebar-width)+--spacing(4))] max-lg:inset-x-4 max-lg:bottom-22 max-lg:mx-auto',
      )}
      role="status"
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span>{text}</span>
      {onUndo && (
        <button
          type="button"
          className="text-sidebar-button hover:bg-sidebar-hover h-8 rounded-md border-0 bg-transparent px-3 font-semibold"
          onClick={onUndo}
          title={`${t.undo} (Z)`}
        >
          {t.undo}
        </button>
      )}
    </div>
  );
}
