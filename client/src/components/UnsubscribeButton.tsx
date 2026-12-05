import { MailMinus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import type { Unsubscribe } from '../mail/unsubscribe';
import type { Email } from '../types';
import { useOpenLink } from './LinkGuard';
import { Modal, ModalHeader } from './Modal';

/** Reading and acting on a message's List-Unsubscribe. */
export interface Unsubscribing {
  options: (email: Email) => Promise<Unsubscribe | null>;
  /** One-click unsubscribing (RFC 8058), made by Amana's server: the reader's address stays hidden. */
  oneClick: (url: string) => Promise<void>;
}

interface Props extends Unsubscribing {
  email: Email;
  /** The list's name, as the reader knows it. */
  sender: string;
}

/**
 * Leaves the mailing list a message came from, the best way it offers: in one click, made by
 * Amana's server; by a message, prepared in the editor; or on the list's page, opened like any link.
 */
export function UnsubscribeButton({ email, sender, options: load, oneClick }: Props) {
  const { t } = useI18n();
  const openLink = useOpenLink();
  const [options, setOptions] = useState<Unsubscribe | null>(null);
  const [asking, setAsking] = useState(false);
  const [state, setState] = useState<'idle' | 'sending' | 'done' | 'failed'>('idle');

  const request = useRef({ email, load });
  request.current = { email, load };
  const { id } = email;
  useEffect(() => {
    let current = true;
    request.current
      .load(request.current.email)
      .then((found) => current && setOptions(found))
      .catch((error) => console.warn(`Unsubscribe options of ${id} unavailable`, error));
    return () => {
      current = false;
    };
  }, [id]);

  if (!options) {
    return null;
  }
  if (state === 'done') {
    return <span className="text-fg-muted flex-none text-xs">{t.unsubscribed}</span>;
  }

  const start = () => {
    if (options.oneClick || options.mail) {
      setAsking(true);
    } else if (options.web) {
      openLink?.(options.web, '');
    }
  };

  const confirm = async () => {
    if (options.oneClick) {
      setState('sending');
      try {
        await oneClick(options.oneClick);
        setState('done');
        setAsking(false);
      } catch (error) {
        console.warn('Unsubscribing failed', error);
        setState('failed');
      }
    } else if (options.mail) {
      setAsking(false);
      openLink?.(options.mail, '');
    }
  };

  const close = () => {
    setAsking(false);
    if (state === 'failed') {
      setState('idle');
    }
  };

  return (
    <>
      <button
        type="button"
        className="text-fg-accent inline-flex flex-none items-center gap-1 text-xs hover:underline"
        onClick={start}
      >
        <MailMinus size={14} aria-hidden="true" />
        {t.unsubscribe}
      </button>
      {asking && (
        <Modal label={t.unsubscribeTitle} onClose={close}>
          <ModalHeader title={t.unsubscribeTitle} onClose={close} />
          <div className="flex flex-col gap-4 px-6 pt-2 pb-6">
            <p className="m-0">{options.oneClick ? t.unsubscribeOneClick(sender) : t.unsubscribeByMail(sender)}</p>
            {state === 'failed' && (
              <p role="alert" className="bg-danger-muted text-fg-danger m-0 rounded-md p-3 text-sm">
                {t.unsubscribeFailed}
              </p>
            )}
            <footer className="flex justify-end gap-2">
              <button type="button" className="btn btn-secondary" data-autofocus onClick={close}>
                {t.cancel}
              </button>
              <button type="button" className="btn btn-primary" disabled={state === 'sending'} onClick={confirm}>
                {t.unsubscribe}
              </button>
            </footer>
          </div>
        </Modal>
      )}
    </>
  );
}
