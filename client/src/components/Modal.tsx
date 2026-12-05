import { X } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import { IconButton } from './IconButton';

interface Props {
  label: string;
  onClose: () => void;
  children: ReactNode;
  /** "top" suits the command palette, which grows downwards as you type. */
  placement?: 'center' | 'top';
  className?: string;
}

/**
 * Native <dialog> opened as a modal: focus trapping, Escape and the inert
 * background come from the browser. Clicking the backdrop closes it too.
 */
export function Modal({ label, onClose, children, placement = 'center', className }: Props) {
  const ref = useRef<HTMLDialogElement>(null);

  // No close() on cleanup: unmounting removes the dialog from the top layer,
  // and a programmatic close() would fire "close" (and onClose) once more.
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
    }
    // showModal() focuses the first focusable element (often the close button):
    // a field marked data-autofocus takes precedence.
    dialog?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  }, []);

  return (
    // Escape is handled natively by the dialog ("close" event).
    // biome-ignore lint/a11y/useKeyWithClickEvents: see above.
    <dialog
      ref={ref}
      aria-label={label}
      className={cx(
        // Width with no specificity (:where): a className passed in sets its own.
        'm-auto max-h-[min(640px,calc(100dvh-32px))] rounded-xl bg-canvas p-0 text-fg shadow-lg ring-1 ring-line backdrop:bg-backdrop backdrop:backdrop-blur-[2px] motion-safe:animate-dialog-enter [:where(&)]:w-[min(520px,calc(100vw-32px))]',
        placement === 'top' && 'mt-[12vh]',
        className,
      )}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[inherit] flex-col">{children}</div>
    </dialog>
  );
}

export function ModalHeader({ title, onClose }: { title: string; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <header className="flex items-center gap-2 pt-4 pr-3 pb-1 pl-6">
      <h2 className="m-0 flex-1 text-xl font-semibold tracking-[-0.02em]">{title}</h2>
      <IconButton icon={X} label={t.close} shortcut={t.escapeKey} onClick={onClose} />
    </header>
  );
}
