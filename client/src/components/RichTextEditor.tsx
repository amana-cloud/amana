import { Bold, Italic, Link, List, ListOrdered, type LucideIcon } from 'lucide-react';
import { type ClipboardEvent, useEffect, useRef, useState } from 'react';
import { cx } from '../cx';
import { useI18n } from '../i18n';
import { cleanHtml, htmlToPlain } from '../richText';

interface Props {
  /** The HTML it starts with; later changes come from the person only. */
  initial: string;
  label: string;
  placeholder: string;
  autoFocus: boolean;
  /** On every change: the HTML (cleaned) and its plain text version. */
  onChange: (html: string, plain: string) => void;
  /** Files pasted (pictures): attached rather than put in the text. */
  onPasteFiles: (files: File[]) => void;
}

type Command = 'bold' | 'italic' | 'insertUnorderedList' | 'insertOrderedList';

/**
 * Formatted text, written in place: the browser's own editing (contentEditable), kept to a few
 * formats a message needs. Its content is only set once: React re-rendering it would move the caret.
 */
export function RichTextEditor({ initial, label, placeholder, autoFocus, onChange, onPasteFiles }: Props) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  /** The formats of the text at the caret, for the buttons to show them on. */
  const [active, setActive] = useState<Record<Command, boolean>>({
    bold: false,
    italic: false,
    insertUnorderedList: false,
    insertOrderedList: false,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: set once, see above.
  useEffect(() => {
    const editor = ref.current;
    if (!editor) {
      return;
    }
    editor.innerHTML = cleanHtml(initial);
    if (autoFocus) {
      editor.focus();
    }
  }, []);

  useEffect(() => {
    const follow = () => {
      const editor = ref.current;
      if (!editor?.contains(document.getSelection()?.anchorNode ?? null)) {
        return;
      }
      setActive({
        bold: document.queryCommandState('bold'),
        italic: document.queryCommandState('italic'),
        insertUnorderedList: document.queryCommandState('insertUnorderedList'),
        insertOrderedList: document.queryCommandState('insertOrderedList'),
      });
    };
    document.addEventListener('selectionchange', follow);
    return () => document.removeEventListener('selectionchange', follow);
  }, []);

  const changed = () => {
    const html = cleanHtml(ref.current?.innerHTML ?? '');
    onChange(html, htmlToPlain(html));
  };

  // execCommand is deprecated but the one way to edit with the browser's undo and caret; no
  // replacement is standard yet.
  const run = (command: Command | 'createLink', value?: string) => {
    ref.current?.focus();
    document.execCommand(command, false, value);
    changed();
  };

  const link = () => {
    const address = window.prompt(t.linkPrompt, 'https://')?.trim();
    if (!address) {
      return;
    }
    const href = /^(https?:|mailto:)/i.test(address) ? address : address.includes('@') ? `mailto:${address}` : null;
    if (href) {
      run('createLink', href);
    }
  };

  const paste = (e: ClipboardEvent) => {
    const files = [...e.clipboardData.files].filter((file) => file.type.startsWith('image/'));
    e.preventDefault();
    if (files.length > 0) {
      return onPasteFiles(files);
    }
    // Text from elsewhere comes in cleaned: its formats, not its styles.
    const html = e.clipboardData.getData('text/html');
    if (html) {
      document.execCommand('insertHTML', false, cleanHtml(html));
    } else {
      document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
    }
    changed();
  };

  const button = (Icon: LucideIcon, name: string, onClick: () => void, pressed?: boolean) => (
    <button
      type="button"
      className={cx('icon-btn size-8', pressed && 'bg-accent-muted text-fg-accent')}
      aria-label={name}
      title={name}
      aria-pressed={pressed}
      // Keeps the selection in the text.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      <Icon size={16} strokeWidth={1.75} />
    </button>
  );

  return (
    <>
      <div role="toolbar" aria-label={t.formatting} className="border-line flex flex-none gap-0.5 border-b px-3 py-1">
        {button(Bold, t.bold, () => run('bold'), active.bold)}
        {button(Italic, t.italic, () => run('italic'), active.italic)}
        {button(Link, t.insertLink, link)}
        {button(List, t.bulletList, () => run('insertUnorderedList'), active.insertUnorderedList)}
        {button(ListOrdered, t.numberedList, () => run('insertOrderedList'), active.insertOrderedList)}
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: a text that holds formats is not a textarea. */}
      <div
        ref={ref}
        role="textbox"
        tabIndex={0}
        aria-multiline="true"
        aria-label={label}
        aria-placeholder={placeholder}
        contentEditable
        suppressContentEditableWarning
        dir="auto"
        className="[&_a]:text-fg-accent min-h-[120px] flex-1 overflow-y-auto px-4 py-5 text-[15px] leading-[1.7] outline-none empty:before:text-(--control-fgColor-placeholder) empty:before:content-[attr(aria-placeholder)] [&_a]:underline [&_ol]:list-decimal [&_ol]:pl-6 [&_ul]:list-disc [&_ul]:pl-6"
        onInput={changed}
        onPaste={paste}
      />
    </>
  );
}
