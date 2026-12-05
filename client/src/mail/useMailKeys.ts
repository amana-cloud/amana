import { type RefObject, useEffect } from 'react';

interface Options {
  /** The mail is shown, the administration closed: its keys apply. */
  active: boolean;
  /** A dialog of the mail is open: it handles its own keys. */
  dialogOpen: boolean;
  /** Ctrl+K, or ⌘K: opens or closes the command palette. */
  togglePalette: () => void;
  /** The search field: Escape leaves it. */
  searchRef: RefObject<HTMLInputElement | null>;
  /** Action bound to a key, given what is on screen. */
  shortcut: (key: string) => (() => void) | undefined;
}

/** The mail's keyboard shortcuts. Re-bound on each render so handlers see fresh state. */
export function useMailKeys({ active, dialogOpen, togglePalette, searchRef, shortcut }: Options) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // The administration has keys of its own; the mail's wait until it closes, and while another
      // app is shown.
      if (!active) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        togglePalette();
        return;
      }
      // Dialogs handle their own keys (Escape closes them natively).
      if (dialogOpen || document.querySelector('dialog[open]')) {
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) {
        if (e.key === 'Escape' && target === searchRef.current) {
          searchRef.current.blur();
        }
        return;
      }
      // The composer has keys of its own; out of it, the mail's still apply.
      if (e.ctrlKey || e.metaKey || e.altKey || target?.closest('[data-composer]')) {
        return;
      }

      const action = shortcut(e.key);
      if (action) {
        e.preventDefault();
        action();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });
}
