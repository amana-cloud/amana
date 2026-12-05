import { EllipsisVertical, FileCode, Printer } from 'lucide-react';
import { useState } from 'react';
import { prepareHtml } from '../html';
import { useI18n } from '../i18n';
import type { MessageHtml } from '../mail/source';
import { contactLine, printDocument, printFrame } from '../print';
import type { Email } from '../types';
import { Menu } from './Menu';
import { Modal, ModalHeader } from './Modal';

interface Props {
  email: Email;
  /** The message as received, headers included. */
  loadOriginal: (email: Email) => Promise<string>;
  loadHtml: (email: Email) => Promise<MessageHtml>;
  /** Its whole text, for a plain text message (or the preview until loaded). */
  text: string;
}

/** A message's own actions: its source as received, and printing it alone. */
export function MessageMenu({ email, loadOriginal, loadHtml, text }: Props) {
  const { t, formatFull } = useI18n();
  const [original, setOriginal] = useState<string | 'loading' | 'failed' | null>(null);

  const showOriginal = () => {
    setOriginal('loading');
    loadOriginal(email).then(setOriginal, (error) => {
      console.warn(`Original of message ${email.id} unavailable`, error);
      setOriginal('failed');
    });
  };

  const print = async () => {
    const header = {
      subject: email.subject,
      fields: [
        [t.from, contactLine([email.from])],
        [t.to, contactLine(email.to)],
        ...(email.cc?.length ? [[t.cc, contactLine(email.cc)] as [string, string]] : []),
        [t.printDate, formatFull(email.date)],
      ] as [string, string][],
    };
    if (!email.hasHtml) {
      printFrame(printDocument(prepareHtml('', { remoteImages: false }).document, header, text), email.subject);
      return;
    }
    try {
      const content = await loadHtml(email);
      const prepared = prepareHtml(content.html, { remoteImages: false, inline: content.inline, showQuote: true });
      printFrame(printDocument(prepared.document, header), email.subject);
      // Inline images stay while the print dialog may still read them.
      window.setTimeout(() => {
        for (const url of Object.values(content.inline)) {
          URL.revokeObjectURL(url);
        }
      }, 60_000);
    } catch (error) {
      console.warn(`HTML of message ${email.id} unavailable for printing`, error);
      printFrame(printDocument(prepareHtml('', { remoteImages: false }).document, header, text), email.subject);
    }
  };

  const close = () => setOriginal(null);

  return (
    <>
      <Menu
        icon={EllipsisVertical}
        label={t.messageActions}
        align="end"
        items={[
          { id: 'original', label: t.showOriginal, icon: FileCode, onSelect: showOriginal },
          { id: 'print', label: t.print, icon: Printer, onSelect: () => void print() },
        ]}
      />
      {original !== null && (
        <Modal label={t.originalTitle} onClose={close} className="w-[min(900px,calc(100vw-32px))]">
          <ModalHeader title={t.originalTitle} onClose={close} />
          <div className="min-h-0 px-6 pt-2 pb-6" aria-busy={original === 'loading'}>
            {original === 'failed' ? (
              <p className="text-fg-muted m-0">{t.originalUnavailable}</p>
            ) : (
              <pre className="bg-canvas-muted m-0 max-h-[calc(100dvh-200px)] overflow-auto rounded-md p-3 font-mono text-xs break-all whitespace-pre-wrap">
                {original === 'loading' ? '' : original}
              </pre>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
