import { FileText, Maximize2, Minus, Paperclip, Send, Trash2, X } from 'lucide-react';
import { type DragEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { isValidEmail, parseAddresses } from '../contacts';
import { cx } from '../cx';
import { sameAddress } from '../format';
import { useI18n } from '../i18n';
import { resigned, signed } from '../signature';
import type { Contact, Draft, Identity } from '../types';
import { IconButton } from './IconButton';
import { RecipientField } from './RecipientField';

/** Header buttons, on the sidebar's green. */
const ON_GREEN = 'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active';

interface Props {
  initial: Draft;
  /** A message just begun (new, reply, forward): it gets the sender's signature. */
  fresh: boolean;
  /** Addresses the message can be sent as, the user's own first: a choice when there are several. */
  identities: Identity[];
  /** Known contacts, most frequent first, for recipient suggestions. */
  contacts: Contact[];
  /** What the message holds, on every change (addresses being typed included). */
  onChange: (draft: Draft) => void;
  onSend: (draft: Draft) => void;
  onClose: (draft: Draft) => void;
  onDiscard: (draft: Draft) => void;
}

type RecipientKind = 'to' | 'cc' | 'bcc';

const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files');

export function Composer({ initial, fresh, identities, contacts, onChange, onSend, onClose, onDiscard }: Props) {
  const { t, formatSize } = useI18n();
  /** The signature of the address a draft is sent from (the person's own when it names none). */
  const signatureOf = (from: Contact | undefined) =>
    (from ? identities.find((i) => sameAddress(i, from)) : identities[0])?.signature ?? '';
  // A new message, reply or forward gets the sender's signature; a draft has it already.
  const [draft, setDraft] = useState(() =>
    fresh ? { ...initial, body: signed(initial.body, signatureOf(initial.from)) } : initial,
  );
  const [pending, setPending] = useState<Record<RecipientKind, string>>({ to: '', cc: '', bcc: '' });
  const [minimized, setMinimized] = useState(false);
  /** Cc and Bcc show once asked for, or when the draft has some. */
  const [shownFields, setShownFields] = useState({ cc: initial.cc.length > 0, bcc: initial.bcc.length > 0 });
  const [dragging, setDragging] = useState(false);
  const toRef = useRef<HTMLInputElement>(null);
  const refs = {
    to: toRef,
    cc: useRef<HTMLInputElement>(null),
    bcc: useRef<HTMLInputElement>(null),
  };
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initial.to.length > 0) {
      const body = bodyRef.current;
      body?.focus();
      body?.setSelectionRange(0, 0);
    } else {
      toRef.current?.focus();
    }
  }, [initial.to.length]);

  const showField = (kind: 'cc' | 'bcc') => {
    flushSync(() => setShownFields((shown) => ({ ...shown, [kind]: true })));
    refs[kind].current?.focus();
  };

  /** The draft including addresses still being typed. */
  const withPending = (kind: RecipientKind): Contact[] => {
    const added = parseAddresses(pending[kind], contacts).filter((c) => !draft[kind].some((d) => sameAddress(d, c)));
    return [...draft[kind], ...added];
  };
  const complete: Draft = { ...draft, to: withPending('to'), cc: withPending('cc'), bcc: withPending('bcc') };
  const recipients = [...complete.to, ...complete.cc, ...complete.bcc];
  const invalid = recipients.some((c) => !isValidEmail(c.email));
  const canSend = recipients.length > 0 && !invalid;

  // Whoever keeps the draft knows it as it is, should the composer give way to something else.
  const changed = useRef(onChange);
  changed.current = onChange;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `complete` is derived from these.
  useEffect(() => changed.current(complete), [draft, pending]);

  const set = <K extends keyof Draft>(field: K, value: Draft[K]) => setDraft((d) => ({ ...d, [field]: value }));

  const attach = (files: FileList | null) => {
    if (!files?.length) return;
    const added = [...files].map((file) => ({ name: file.name, size: file.size, type: file.type, file }));
    setDraft((d) => ({ ...d, attachments: [...d.attachments, ...added] }));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && canSend) {
      e.preventDefault();
      onSend(complete);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose(complete);
    }
  };

  const recipientField = (kind: RecipientKind) => (
    <RecipientField
      label={t[kind]}
      value={draft[kind]}
      text={pending[kind]}
      contacts={contacts}
      placeholder={kind === 'to' ? t.addressPlaceholder : undefined}
      inputRef={refs[kind]}
      onChange={(value) => set(kind, value)}
      onText={(text) => setPending((p) => ({ ...p, [kind]: text }))}
      trailing={
        kind === 'to' &&
        (['cc', 'bcc'] as const)
          .filter((field) => !shownFields[field])
          .map((field) => (
            <button
              key={field}
              type="button"
              className="text-fg-muted hover:bg-hover hover:text-fg mt-[9px] h-6 flex-none rounded-sm border-0 bg-transparent px-2 text-sm"
              aria-label={t.addField(t[field])}
              onClick={() => showField(field)}
            >
              {t[field]}
            </button>
          ))
      }
    />
  );

  return (
    <section
      className={cx(
        'fixed right-6 bottom-0 z-20 flex flex-col overflow-hidden rounded-t-xl bg-canvas shadow-lg ring-1 ring-line',
        minimized
          ? 'h-auto w-80 max-md:right-4 max-md:w-[calc(100%-2rem)]'
          : 'h-[min(600px,calc(100dvh-48px))] w-[560px] max-md:inset-0 max-md:h-auto max-md:w-auto max-md:rounded-none',
      )}
      role="dialog"
      aria-label={t.newMessage}
      onKeyDown={onKeyDown}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        // Minimized too: a file let go here is attached, not opened by the browser in place of the app.
        e.preventDefault();
        if (!minimized) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        setDragging(false);
        setMinimized(false);
        attach(e.dataTransfer.files);
      }}
    >
      <header className="bg-sidebar text-sidebar-fg-active flex h-12 items-center gap-1 pr-2 pl-4">
        <button
          type="button"
          className="h-full min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left font-semibold"
          onClick={() => setMinimized((m) => !m)}
        >
          {draft.subject.trim() || t.newMessage}
        </button>
        <IconButton
          icon={minimized ? Maximize2 : Minus}
          label={minimized ? t.expand : t.collapse}
          className={ON_GREEN}
          onClick={() => setMinimized((m) => !m)}
        />
        <IconButton
          icon={X}
          label={t.closeAndSave}
          shortcut={t.escapeKey}
          className={ON_GREEN}
          onClick={() => onClose(complete)}
        />
      </header>

      {!minimized && (
        <>
          {identities.length > 1 && (
            <label className="border-line focus-within:border-b-accent-emphasis mx-4 flex min-h-11 flex-none items-center gap-3 border-b">
              <span className="text-fg-muted w-10 flex-none text-sm">{t.from}</span>
              <select
                className="h-[43px] min-w-0 flex-1 cursor-pointer border-0 bg-transparent outline-none"
                value={(draft.from ?? identities[0]).email}
                onChange={(e) => {
                  const from = identities.find((i) => i.email === e.target.value);
                  setDraft((d) => ({
                    ...d,
                    from,
                    body: resigned(d.body, signatureOf(d.from), signatureOf(from)),
                  }));
                }}
              >
                {identities.map((identity) => (
                  <option key={identity.email} value={identity.email}>
                    {identity.name} &lt;{identity.email}&gt;
                  </option>
                ))}
              </select>
            </label>
          )}
          {recipientField('to')}
          {shownFields.cc && recipientField('cc')}
          {shownFields.bcc && recipientField('bcc')}
          <label className="border-line focus-within:border-b-accent-emphasis mx-4 flex min-h-11 flex-none items-start gap-3 border-b">
            <span className="text-fg-muted w-10 flex-none pt-[11px] text-sm">{t.subject}</span>
            <input
              type="text"
              className="h-[43px] min-w-0 flex-1 border-0 bg-transparent outline-none"
              value={draft.subject}
              onChange={(e) => set('subject', e.target.value)}
            />
          </label>
          <textarea
            ref={bodyRef}
            className="min-h-[120px] flex-1 resize-none border-0 bg-transparent px-4 py-5 text-[15px] leading-[1.7] outline-none"
            value={draft.body}
            placeholder={t.bodyPlaceholder}
            onChange={(e) => set('body', e.target.value)}
          />

          {draft.attachments.length > 0 && (
            <ul
              className="m-0 flex max-h-24 list-none flex-wrap gap-2 overflow-y-auto px-4 py-2"
              aria-label={t.attachmentList}
            >
              {draft.attachments.map((file, i) => (
                <li
                  // biome-ignore lint/suspicious/noArrayIndexKey: the same file can be attached twice.
                  key={i}
                  className="border-line bg-canvas-muted text-fg-muted flex h-8 max-w-[260px] items-center gap-2 rounded-md border pr-1 pl-2 text-sm"
                >
                  <FileText size={16} strokeWidth={1.5} />
                  <span className="text-fg truncate">{file.name}</span>
                  <span className="text-fg-muted flex-none text-xs">{formatSize(file.size)}</span>
                  <button
                    type="button"
                    className="text-fg-muted hover:bg-hover hover:text-fg grid size-6 flex-none place-items-center rounded-sm border-0 bg-transparent p-0"
                    aria-label={t.removeAttachment(file.name)}
                    onClick={() => set('attachments', draft.attachments.toSpliced(i, 1))}
                  >
                    <X size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <footer className="border-line flex items-center gap-3 border-t px-4 py-3">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canSend}
              title={invalid ? t.fixInvalidAddresses : undefined}
              onClick={() => onSend(complete)}
            >
              <Send size={16} />
              {t.send}
            </button>
            <span className="text-fg-muted flex items-center gap-1 text-xs max-md:hidden">
              <kbd>Ctrl</kbd> + <kbd>{t.enterKey}</kbd>
            </span>
            <IconButton
              icon={Paperclip}
              label={t.attach}
              className="ml-auto"
              onClick={() => fileRef.current?.click()}
            />
            <input
              ref={fileRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                attach(e.target.files);
                e.target.value = '';
              }}
            />
            <IconButton
              icon={Trash2}
              label={t.discardDraft}
              className="hover:text-fg-danger"
              onClick={() => onDiscard(draft)}
            />
          </footer>

          {dragging && (
            // Shown while files are dragged over the composer.
            <div
              className="border-accent-emphasis bg-accent-muted/92 text-fg-accent pointer-events-none absolute inset-x-0 top-12 bottom-0 flex flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed font-medium"
              aria-hidden="true"
            >
              <Paperclip size={28} />
              {t.dropFiles}
            </div>
          )}
        </>
      )}
    </section>
  );
}
