import { isCalendarPart } from '../calendar/jscalendar';
import { sameAddress } from '../format';
import type { I18n } from '../i18n';
import type { Messages } from '../i18n/fr';
import type { Notice } from '../notifications/Notifications';
import type { Contact, Email } from '../types';

/** How many messages the notification center lists, and how far back. */
const SHOWN = 15;
const WEEK = 7 * 864e5;

/**
 * The mail's part of the notification center: unread messages of the last week in the inbox, an
 * invitation told apart. Reading the message clears it.
 */
export function mailNotices(
  emails: Email[],
  identities: Contact[],
  {
    t,
    me,
    displayName,
    open,
  }: { t: Messages; me: Contact; displayName: I18n['displayName']; open: (email: Email) => void },
): Notice[] {
  return emails
    .filter(
      (e) =>
        e.folder === 'inbox' &&
        !e.read &&
        !identities.some((i) => sameAddress(i, e.from)) &&
        Date.parse(e.date) > Date.now() - WEEK,
    )
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
    .slice(0, SHOWN)
    .map((e) => {
      const invitation = !!e.attachments?.some(isCalendarPart);
      return {
        id: `mail:${e.id}`,
        kind: invitation ? 'invitation' : 'mail',
        title: invitation ? t.notifInvitation(displayName(e.from, me)) : displayName(e.from, me),
        body: e.subject || t.noSubject,
        at: Date.parse(e.date),
        unread: true,
        open: () => open(e),
      };
    });
}
