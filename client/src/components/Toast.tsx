import { useEffect, useRef, useState } from 'react';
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
    if (paused) return;
    const start = Date.now();
    const timer = window.setTimeout(onDismiss, remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current -= Date.now() - start;
    };
  }, [paused, onDismiss]);

  return (
    <div
      className="animate-toast-enter bg-fg text-canvas fixed bottom-6 left-1/2 z-40 flex max-w-[calc(100%-2rem)] [transform:translateX(-50%)] items-center gap-4 rounded-md py-2 pr-2 pl-4 text-sm shadow-lg"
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
          className="h-[30px] rounded-sm border-0 bg-transparent px-3 font-semibold text-inherit hover:bg-current/14"
          onClick={onUndo}
          title={`${t.undo} (Z)`}
        >
          {t.undo}
        </button>
      )}
    </div>
  );
}
