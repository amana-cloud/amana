import { Clock, FileText, Maximize2, Minus, Paperclip, Send, Trash2, Type, X } from 'lucide-react';
import { type DragEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { MOD_KEY, mentionsAttachment } from '../compose';
import { isValidEmail, parseAddresses } from '../contacts';
import { cx } from '../cx';
import { sameAddress } from '../format';
import { useI18n } from '../i18n';
import type { MailSource } from '../mail/source';
import { plainToHtml } from '../richText';
import { resigned, signed } from '../signature';
import type { Contact, Draft, Identity } from '../types';
import { IconButton } from './IconButton';
import { Modal, ModalHeader } from './Modal';
import { RecipientField } from './RecipientField';
import { RichTextEditor } from './RichTextEditor';

/** Header buttons, on the sidebar's green. */
const ON_GREEN = 'text-sidebar-fg hover:bg-sidebar-hover hover:text-sidebar-fg-active';

interface Props {
  initial: Draft;
  /** A message just begun (new, reply, forward): it gets the sender's signature. */
  fresh: boolean;
  /** A message begun is written with formats, rather than as plain text (a setting). */
  rich: boolean;
  /** Addresses the message can be sent as, the user's own first: a choice when there are several. */
  identities: Identity[];
  /** Known contacts, most frequent first, for recipient suggestions. */
  contacts: Contact[];
  /** What the message holds, on every change (addresses being typed included). */
  onChange: (draft: Draft) => void;
  onSend: (draft: Draft) => void;
  /** Puts a file attached on the server at once; absent when attachments carry no content. */
  upload?: MailSource['upload'];
  /** What the server takes, in bytes: a file, and all the files of a message. */
  limits: MailSource['limits'];
  /** Sending at a time chosen (ISO 8601), no further ahead than `maxDelay` seconds; absent when the server cannot. */
  schedule?: { maxDelay: number; send: (draft: Draft, at: string) => void };
  /** Keeps the draft on the server now (Ctrl+S), the composer staying open. */
  onSave: (draft: Draft) => void;
  onClose: (draft: Draft) => void;
  onDiscard: (draft: Draft) => void;
}

type RecipientKind = 'to' | 'cc' | 'bcc';

const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files');

/** Below Tailwind's md breakpoint, where the composer takes the whole screen. */
function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia('(width < 48rem)').matches);
  useEffect(() => {
    const query = window.matchMedia('(width < 48rem)');
    const change = () => setNarrow(query.matches);
    query.addEventListener('change', change);
    return () => query.removeEventListener('change', change);
  }, []);
  return narrow;
}

/** Tomorrow at 8:00, where the person is: the first time "Send later" offers. */
function tomorrowMorning(): Date {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(8, 0, 0, 0);
  return date;
}

/** A time as a datetime-local field shows it (local, to the minute). */
const localInput = (date: Date) =>
  new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

/** When a message is held back until: a time ahead, within what the server allows. */
function SendLater({
  value,
  maxDelay,
  onChange,
  onSchedule,
}: {
  value: string;
  maxDelay: number;
  onChange: (value: string) => void;
  onSchedule: (at: string) => void;
}) {
  const { t, formatFull } = useI18n();
  const id = useId();
  const at = new Date(value);
  const latest = new Date(Date.now() + maxDelay * 1000);
  const valid = !Number.isNaN(at.getTime()) && at.getTime() > Date.now() + 60_000 && at <= latest;
  return (
    <div className="border-line bg-canvas-muted flex flex-wrap items-center gap-3 border-t px-4 py-3">
      <label htmlFor={id} className="text-sm font-medium">
        {t.sendAt}
      </label>
      <input
        id={id}
        type="datetime-local"
        className="border-line-emphasis bg-canvas text-fg h-8 rounded-md border px-2"
        value={value}
        min={localInput(new Date())}
        max={localInput(latest)}
        aria-invalid={!valid}
        aria-describedby={valid ? undefined : `${id}-error`}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="button"
        className="btn btn-primary btn-sm"
        disabled={!valid}
        onClick={() => onSchedule(at.toISOString())}
      >
        {t.schedule}
      </button>
      {!valid && (
        <p id={`${id}-error`} className="text-fg-danger m-0 w-full text-sm">
          {t.scheduleRange(formatFull(latest.toISOString()))}
        </p>
      )}
    </div>
  );
}

export function Composer({
  initial,
  fresh,
  rich,
  identities,
  contacts,
  onChange,
  onSend,
  upload,
  limits,
  schedule,
  onSave,
  onClose,
  onDiscard,
}: Props) {
  const { t, formatSize } = useI18n();
  /** The signature of the address a draft is sent from (the person's own when it names none). */
  const signatureOf = (from: Contact | undefined) =>
    (from ? identities.find((i) => sameAddress(i, from)) : identities[0])?.signature ?? '';
  // A new message, reply or forward gets the sender's signature; a draft has it already.
  const [draft, setDraft] = useState<Draft>(() => {
    if (!fresh) {
      return initial;
    }
    const body = signed(initial.body, signatureOf(initial.from));
    return { ...initial, body, ...(rich && { html: plainToHtml(body) }) };
  });
  /** Bumped when the formatted text is set anew (formats turned on, another signature): the editor starts over. */
  const [editorKey, setEditorKey] = useState(0);
  const [pending, setPending] = useState<Record<RecipientKind, string>>({ to: '', cc: '', bcc: '' });
  const [minimized, setMinimized] = useState(false);
  /** What had the focus when the composer opened: it gets it back when the composer closes. */
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  const sectionRef = useRef<HTMLElement>(null);
  const titleId = useId();
  /** Small screens: the composer covers the page, which is out of reach meanwhile. */
  const narrow = useNarrow();
  const covering = narrow && !minimized;
  /** Cc and Bcc show once asked for, or when the draft has some. */
  const [shownFields, setShownFields] = useState({ cc: initial.cc.length > 0, bcc: initial.bcc.length > 0 });
  const [dragging, setDragging] = useState(false);
  /** Files being put on the server: how far each got (0 to 1). */
  const [uploads, setUploads] = useState<Map<File, number>>(() => new Map());
  const aborts = useRef(new Map<File, AbortController>());
  /** A file refused or that failed to upload, said under the message. */
  const [notice, setNotice] = useState<string | null>(null);
  /** Closed while files were still uploading: it closes once they are on the server. */
  const [closing, setClosing] = useState(false);
  /** What to ask before sending ("Send anyway?"), and how it then goes. */
  const [confirm, setConfirm] = useState<{ issues: string[]; go: () => void } | null>(null);
  /** "Send later" open: the time picked, as a datetime-local value. */
  const [later, setLater] = useState<string | null>(null);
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

  // Covering the page, the composer is the only thing within reach (and read): the rest is inert.
  useEffect(() => {
    const section = sectionRef.current;
    if (!covering || !section?.parentElement) {
      return;
    }
    const others = [...section.parentElement.children].filter(
      (element): element is HTMLElement =>
        element instanceof HTMLElement &&
        element !== section &&
        !element.inert &&
        element.getAttribute('role') !== 'status' &&
        element.tagName !== 'DIALOG',
    );
    for (const element of others) {
      element.inert = true;
    }
    return () => {
      for (const element of others) {
        element.inert = false;
      }
    };
  }, [covering]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: on close only.
  useEffect(
    () => () => {
      // Once the page is within reach again (cleanups run in order). Its button gone (a list moved
      // on), the focus stays where the page puts it.
      const active = document.activeElement;
      if (opener?.isConnected && (!active || active === document.body)) {
        opener.focus();
      }
    },
    [],
  );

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
  const uploading = uploads.size > 0;
  const canSend = recipients.length > 0 && !invalid && !uploading;

  // Whoever keeps the draft knows it as it is, should the composer give way to something else.
  const changed = useRef(onChange);
  changed.current = onChange;
  // A file still uploading is left out until it is on the server: saved, the draft refers to it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `complete` is derived from these.
  useEffect(
    () =>
      changed.current({
        ...complete,
        attachments: complete.attachments.filter((a) => !(a.file && uploads.has(a.file))),
      }),
    [draft, pending, uploads],
  );

  // Uploads stop with the composer (what it held is saved without them).
  useEffect(() => {
    const running = aborts.current;
    return () => {
      for (const controller of running.values()) {
        controller.abort();
      }
    };
  }, []);

  const close = () => (uploading ? setClosing(true) : onClose(complete));
  // biome-ignore lint/correctness/useExhaustiveDependencies: closes once, when the last upload ends.
  useEffect(() => {
    if (closing && !uploading) {
      onClose(complete);
    }
  }, [closing, uploading]);

  const set = <K extends keyof Draft>(field: K, value: Draft[K]) => setDraft((d) => ({ ...d, [field]: value }));

  /** Puts a file on the server, its progress shown on its chip; one that fails is taken off. */
  const start = (send: NonNullable<typeof upload>, file: File) => {
    const controller = new AbortController();
    aborts.current.set(file, controller);
    setUploads((map) => new Map(map).set(file, 0));
    const progress = (done: number) => setUploads((map) => (map.has(file) ? new Map(map).set(file, done) : map));
    send(file, progress, controller.signal)
      .then(
        ({ blobId, type }) =>
          setDraft((d) => ({
            ...d,
            attachments: d.attachments.map((a) => (a.file === file ? { ...a, blobId, type: type || a.type } : a)),
          })),
        (error) => {
          if (controller.signal.aborted) {
            return;
          }
          console.error(error);
          setNotice(t.uploadFailed(file.name));
          setDraft((d) => ({ ...d, attachments: d.attachments.filter((a) => a.file !== file) }));
        },
      )
      .finally(() => {
        aborts.current.delete(file);
        setUploads((map) => {
          const next = new Map(map);
          next.delete(file);
          return next;
        });
      });
  };

  /** Attaches files within the server's limits, said at once for those past them. */
  const attach = (list: FileList | File[] | null) => {
    const files = [...(list ?? [])];
    if (files.length === 0) {
      return;
    }
    setNotice(null);
    let total = draft.attachments.reduce((sum, a) => sum + a.size, 0);
    const accepted: File[] = [];
    for (const file of files) {
      if (file.size > limits.file) {
        setNotice(t.fileTooLarge(file.name, formatSize(limits.file)));
      } else if (total + file.size > limits.message) {
        setNotice(t.attachmentsTooLarge(formatSize(limits.message)));
      } else {
        total += file.size;
        accepted.push(file);
      }
    }
    if (accepted.length === 0) {
      return;
    }
    const added = accepted.map((file) => ({ name: file.name, size: file.size, type: file.type, file }));
    setDraft((d) => ({ ...d, attachments: [...d.attachments, ...added] }));
    if (upload) {
      for (const file of accepted) {
        start(upload, file);
      }
    }
  };

  const removeAttachment = (index: number) => {
    const file = draft.attachments[index].file;
    if (file) {
      aborts.current.get(file)?.abort();
    }
    set('attachments', draft.attachments.toSpliced(index, 1));
  };

  /** Sends, once the person confirmed what looks like an oversight: no subject, a file mentioned but missing. */
  const checked = (go: (draft: Draft) => void) => () => {
    const issues = [
      ...(complete.subject.trim() ? [] : [t.noSubjectWarning]),
      ...(complete.attachments.length === 0 && mentionsAttachment(complete.body) ? [t.noAttachmentWarning] : []),
    ];
    if (issues.length === 0) {
      go(complete);
    } else {
      setConfirm({ issues, go: () => go(complete) });
    }
  };
  const send = checked(onSend);

  const onKeyDown = (e: KeyboardEvent) => {
    // The question asked before sending handles its own keys.
    if (e.target instanceof Element && e.target.closest('dialog')) {
      return;
    }
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && canSend) {
      e.preventDefault();
      send();
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 's') {
      // The page's "Save as" is of no use here.
      e.preventDefault();
      onSave(complete);
    } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      fileRef.current?.click();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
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
      ref={sectionRef}
      data-composer
      role="dialog"
      aria-labelledby={titleId}
      aria-modal={covering || undefined}
      onKeyDown={onKeyDown}
      onDragOver={(e) => {
        if (!hasFiles(e)) {
          return;
        }
        // Minimized too: a file let go here is attached, not opened by the browser in place of the app.
        e.preventDefault();
        if (!minimized) {
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragging(false);
        }
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) {
          return;
        }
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
          id={titleId}
          dir="auto"
          aria-expanded={!minimized}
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
        <IconButton icon={X} label={t.closeAndSave} shortcut={t.escapeKey} className={ON_GREEN} onClick={close} />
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
                  setDraft((d) => {
                    const body = resigned(d.body, signatureOf(d.from), signatureOf(from));
                    // Formatted, the text starts over from its plain version: the formats go.
                    const html = d.html !== undefined && body !== d.body ? plainToHtml(body) : d.html;
                    return { ...d, from, body, html };
                  });
                  if (draft.html !== undefined) {
                    setEditorKey((key) => key + 1);
                  }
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
              // Written in Arabic or Hebrew, it reads right to left, whatever the interface.
              dir="auto"
              value={draft.subject}
              onChange={(e) => set('subject', e.target.value)}
            />
          </label>
          {draft.html !== undefined ? (
            <RichTextEditor
              key={editorKey}
              initial={draft.html}
              label={t.messageText}
              placeholder={t.bodyPlaceholder}
              autoFocus={editorKey > 0 || initial.to.length > 0}
              onChange={(html, body) => setDraft((d) => ({ ...d, html, body }))}
              onPasteFiles={attach}
            />
          ) : (
            <textarea
              ref={bodyRef}
              className="min-h-[120px] flex-1 resize-none border-0 bg-transparent px-4 py-5 text-[15px] leading-[1.7] outline-none"
              value={draft.body}
              dir="auto"
              placeholder={t.bodyPlaceholder}
              onChange={(e) => set('body', e.target.value)}
              onPaste={(e) => {
                // A picture pasted in the text comes along as an attachment.
                const images = [...e.clipboardData.files].filter((file) => file.type.startsWith('image/'));
                if (images.length === 0) {
                  return;
                }
                e.preventDefault();
                attach(images);
              }}
            />
          )}

          {(notice || closing) && (
            <p
              role={notice ? 'alert' : 'status'}
              className={cx('mx-4 my-1 text-sm', notice ? 'text-fg-danger' : 'text-fg-muted')}
            >
              {notice ?? t.closingAfterUploads}
            </p>
          )}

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
                  {file.file && uploads.has(file.file) ? (
                    <progress
                      className="accent-accent-emphasis h-1.5 w-14 flex-none"
                      value={uploads.get(file.file)}
                      max={1}
                      aria-label={t.uploadProgress(file.name)}
                    />
                  ) : (
                    <span className="text-fg-muted flex-none text-xs">{formatSize(file.size)}</span>
                  )}
                  <button
                    type="button"
                    className="text-fg-muted hover:bg-hover hover:text-fg grid size-6 flex-none place-items-center rounded-sm border-0 bg-transparent p-0"
                    aria-label={t.removeAttachment(file.name)}
                    onClick={() => removeAttachment(i)}
                  >
                    <X size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {schedule && later !== null && (
            <SendLater
              value={later}
              maxDelay={schedule.maxDelay}
              onChange={setLater}
              onSchedule={(at) => checked((draft) => schedule.send(draft, at))()}
            />
          )}
          <footer className="border-line flex items-center gap-3 border-t px-4 py-3">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!canSend}
              title={invalid ? t.fixInvalidAddresses : uploading ? t.uploadingFiles : undefined}
              onClick={send}
            >
              <Send size={16} />
              {t.send}
            </button>
            {schedule && (
              <IconButton
                icon={Clock}
                label={t.sendLater}
                disabled={!canSend}
                aria-expanded={later !== null}
                onClick={() => setLater((open) => (open === null ? localInput(tomorrowMorning()) : null))}
              />
            )}
            <span className="text-fg-muted flex items-center gap-1 text-xs max-md:hidden">
              <kbd>{MOD_KEY}</kbd> + <kbd>{t.enterKey}</kbd>
            </span>
            <IconButton
              icon={Type}
              label={t.formatting}
              aria-pressed={draft.html !== undefined}
              className="ml-auto"
              onClick={() => {
                // Back to plain text, the text stays and its formats go.
                setDraft((d) =>
                  d.html === undefined ? { ...d, html: plainToHtml(d.body) } : { ...d, html: undefined },
                );
                setEditorKey((key) => key + 1);
              }}
            />
            <IconButton
              icon={Paperclip}
              label={t.attach}
              shortcut={`${MOD_KEY}+Shift+A`}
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

          {confirm && (
            <Modal label={t.sendAnywayTitle} onClose={() => setConfirm(null)}>
              <ModalHeader title={t.sendAnywayTitle} onClose={() => setConfirm(null)} />
              <div className="flex flex-col gap-4 px-6 pt-2 pb-6">
                {confirm.issues.map((issue) => (
                  <p key={issue} className="m-0">
                    {issue}
                  </p>
                ))}
                <div className="flex justify-end gap-2">
                  <button type="button" className="btn btn-secondary" onClick={() => setConfirm(null)}>
                    {t.backToMessage}
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    data-autofocus
                    onClick={() => {
                      setConfirm(null);
                      confirm.go();
                    }}
                  >
                    {t.sendAnyway}
                  </button>
                </div>
              </div>
            </Modal>
          )}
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
