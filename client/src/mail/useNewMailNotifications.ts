import { useEffect, useRef } from 'react';
import type { Email } from '../types';

/** Past these at once, one notification counts them instead. */
const MAX_SHOWN = 3;
/** A message dated this long before the app opened was there already (clocks differ a little). */
const SKEW = 5 * 60_000;

interface Options {
  emails: Email[];
  /** The person turned them on, in the settings. */
  enabled: boolean;
  /** Sent by the person (or as one of their shared mailboxes): never news to them. */
  isMine: (email: Email) => boolean;
  /** Title and text of a message's notification. */
  textOf: (email: Email) => { title: string; body: string };
  /** Title of the one counting many. */
  many: (count: number) => string;
  /** Shows a message's conversation, when its notification is clicked. */
  onOpen: (email: Email) => void;
}

/**
 * A browser notification for each unread message arriving in the inbox while the page is not in
 * front (hidden, or its window behind another). Messages known when the app opened, older ones loaded by scrolling, and those sent from
 * another of the person's devices are not news.
 */
export function useNewMailNotifications({ emails, enabled, isMine, textOf, many, onOpen }: Options) {
  const openedAt = useRef(Date.now());
  const seen = useRef<Set<string> | null>(null);
  const latest = useRef({ enabled, isMine, textOf, many, onOpen });
  latest.current = { enabled, isMine, textOf, many, onOpen };

  useEffect(() => {
    if (!seen.current) {
      seen.current = new Set(emails.map((e) => e.id));
      return;
    }
    const known = seen.current;
    const fresh = emails.filter((e) => !known.has(e.id));
    for (const e of fresh) {
      known.add(e.id);
    }
    const { enabled, isMine, textOf, many, onOpen } = latest.current;
    const arrived = fresh.filter(
      (e) => e.folder === 'inbox' && !e.read && !isMine(e) && Date.parse(e.date) >= openedAt.current - SKEW,
    );
    if (
      arrived.length === 0 ||
      !enabled ||
      !('Notification' in window) ||
      Notification.permission !== 'granted' ||
      // In front: the list shows it. A window behind another app is still "visible", but has no focus.
      (document.visibilityState === 'visible' && document.hasFocus())
    ) {
      return;
    }
    const show = (title: string, body: string, tag: string, email: Email | null) => {
      const notification = new Notification(title, { body, tag });
      notification.onclick = () => {
        window.focus();
        if (email) {
          onOpen(email);
        }
        notification.close();
      };
    };
    if (arrived.length > MAX_SHOWN) {
      show(many(arrived.length), '', 'amana:new-mail', null);
      return;
    }
    for (const email of arrived) {
      const { title, body } = textOf(email);
      show(title, body, `amana:mail:${email.id}`, email);
    }
  }, [emails]);
}
