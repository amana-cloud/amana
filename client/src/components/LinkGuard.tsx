import { TriangleAlert } from 'lucide-react';
import { createContext, type ReactNode, useContext, useState } from 'react';
import { useI18n } from '../i18n';
import { linkTarget, misleadingText } from '../links';
import type { Draft } from '../types';
import { Modal, ModalHeader } from './Modal';

/**
 * Opens a link found in a message: `text` is what the reader saw, compared with where it leads.
 * A `blocked` link (spam, an unverified sender) only explains why it does not open.
 */
export type OpenLink = (href: string, text: string, blocked?: boolean) => void;

const LinkContext = createContext<OpenLink | null>(null);

/** How links of received mail open; null outside a LinkGuard (they are then left as they are). */
export function useOpenLink(): OpenLink | null {
  return useContext(LinkContext);
}

interface Props {
  /** Writes the message a mailto: link describes, in Amana's own editor. */
  onCompose: (draft: Partial<Draft>) => void;
  children: ReactNode;
}

/**
 * Links of received mail open only once the reader has seen where they lead: the real host, as the
 * browser reads it (punycode for a name in another script, so "раypal" cannot pass for "paypal"),
 * and a warning when the link's text names another site. A mailto: link opens the editor instead.
 */
export function LinkGuard({ onCompose, children }: Props) {
  const { t } = useI18n();
  const [pending, setPending] = useState<{ url: string; host: string; text: string } | null>(null);
  const [blocked, setBlocked] = useState(false);

  const open: OpenLink = (href, text, refused) => {
    if (refused) {
      return setBlocked(true);
    }
    const target = linkTarget(href);
    if (target.kind === 'mail') {
      onCompose(target.draft);
    } else if (target.kind === 'web') {
      setPending({ url: target.url, host: target.host, text });
    }
  };

  const close = () => setPending(null);
  const mismatch = pending && misleadingText(pending.text, pending.host);

  return (
    <LinkContext.Provider value={open}>
      {children}
      {blocked && (
        <Modal label={t.linkBlockedTitle} onClose={() => setBlocked(false)}>
          <ModalHeader title={t.linkBlockedTitle} onClose={() => setBlocked(false)} />
          <div className="flex flex-col gap-4 px-6 pt-2 pb-6">
            <p className="m-0">{t.linkBlocked}</p>
            <footer className="flex justify-end">
              <button type="button" className="btn btn-primary" data-autofocus onClick={() => setBlocked(false)}>
                {t.understood}
              </button>
            </footer>
          </div>
        </Modal>
      )}
      {pending && (
        <Modal label={t.openLinkTitle} onClose={close}>
          <ModalHeader title={t.openLinkTitle} onClose={close} />
          <div className="flex flex-col gap-4 px-6 pt-2 pb-6">
            <p className="m-0">
              {t.linkLeadsTo} <strong className="text-lg break-all">{pending.host}</strong>
            </p>
            <p className="bg-canvas-muted text-fg-muted m-0 max-h-32 overflow-y-auto rounded-md p-3 font-mono text-xs break-all">
              {pending.url}
            </p>
            {mismatch && (
              <p
                role="alert"
                className="bg-danger-muted text-fg-danger m-0 flex items-start gap-2 rounded-md p-3 text-sm"
              >
                <TriangleAlert size={16} className="mt-0.5 flex-none" />
                {t.linkMismatch(pending.text.trim())}
              </p>
            )}
            <footer className="flex justify-end gap-2">
              <button type="button" className="btn btn-secondary" data-autofocus onClick={close}>
                {t.cancel}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  window.open(pending.url, '_blank', 'noopener,noreferrer');
                  close();
                }}
              >
                {t.openLink}
              </button>
            </footer>
          </div>
        </Modal>
      )}
    </LinkContext.Provider>
  );
}
