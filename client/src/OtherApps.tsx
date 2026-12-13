import { lazy, Suspense } from 'react';
import type { AdminRoute } from './admin/route';
import type { AppId, AppPage } from './apps';
import { Reminders } from './calendar/Reminders';
import { AccountMenu } from './components/AccountMenu';
import { AppMenu, AppRail } from './components/AppRail';
import type { AccountSource, MailSource } from './mail/source';
import type { Settings } from './settings';
import type { Contact, MailAccount } from './types';

/** Downloaded when the calendar is first opened. */
const DevicesPage = lazy(() => import('./account/DevicesPage'));
const CalendarApp = lazy(() => import('./calendar/CalendarApp'));
const TimuApp = lazy(() => import('./timu/TimuApp'));
/** Downloaded when the address book is first opened. */
const ContactsApp = lazy(() => import('./addressbook/ContactsApp'));

/** A conversation of Timu to show: from a notification, a call to answer with it. */
export interface TimuFocus {
  id: string;
  thread?: string;
  callId?: string;
  at: number;
}

interface Props {
  app: AppPage;
  /** The mail's calendars and address book come with it: absent on an instance without mail. */
  source: AccountSource & Partial<Pick<MailSource, 'calendars' | 'contacts'>>;
  me: Contact;
  accounts: MailAccount[];
  settings: Settings;
  updateSettings: (patch: Partial<Settings>) => void;
  /** Who to suggest while writing an invitation. */
  contacts: Contact[];
  goApp: (app: AppId) => void;
  goAdmin: (route: AdminRoute | null) => void;
  onSignOut: () => void;
  timuFocus: TimuFocus | undefined;
  onAnswerConsumed: () => void;
  /** Writes to these people, in the mail. */
  onWrite: (to: Contact[]) => void;
}

/** Amana's apps beside the mail, each downloaded when first opened, and the calendar's reminders. */
export function OtherApps({ app, source, me, accounts, settings, updateSettings, contacts, ...props }: Props) {
  const { goApp, goAdmin, onSignOut } = props;
  const openAdmin = () => goAdmin({ section: 'users', dialog: null });
  const own = accounts.find((a) => !a.shared);
  const account = (compact: boolean) => (
    <AccountMenu
      compact={compact}
      me={own ? { name: own.name, email: own.email } : me}
      loadDetails={source.account}
      onOpenAdmin={openAdmin}
      onSignOut={onSignOut}
    />
  );
  return (
    <>
      {app === 'devices' && (
        <div className="flex h-dvh overflow-hidden">
          {settings.mailMenu === 'full' && (
            <AppMenu
              className="max-lg:hidden"
              current={app}
              onSwitch={goApp}
              loadAccount={source.account}
              onOpenAdmin={openAdmin}
              onCollapse={() => updateSettings({ mailMenu: 'rail' })}
              account={account(false)}
            />
          )}
          <AppRail
            className={settings.mailMenu === 'full' ? 'lg:hidden' : undefined}
            current={app}
            onSwitch={goApp}
            loadAccount={source.account}
            onOpenAdmin={openAdmin}
            onExpand={() => updateSettings({ mailMenu: 'full' })}
            account={account(true)}
          />
          <Suspense fallback={null}>
            <DevicesPage api={source.personal} />
          </Suspense>
        </div>
      )}
      {app === 'timu' && (
        <Suspense fallback={null}>
          <TimuApp
            me={me}
            source={source}
            onSwitch={goApp}
            onOpenAdmin={openAdmin}
            focus={props.timuFocus}
            onAnswerConsumed={props.onAnswerConsumed}
            menu={settings.timuMenu}
            onMenu={(timuMenu) => updateSettings({ timuMenu })}
            account={account}
          />
        </Suspense>
      )}
      {app === 'calendar' && (
        <Suspense fallback={null}>
          <CalendarApp
            onSwitchApp={goApp}
            loadAccount={source.account}
            onOpenAdmin={openAdmin}
            calendars={source.calendars}
            contacts={contacts}
          />
        </Suspense>
      )}
      {app === 'contacts' && (
        <Suspense fallback={null}>
          <ContactsApp
            onSwitchApp={goApp}
            loadAccount={source.account}
            onOpenAdmin={openAdmin}
            contacts={source.contacts}
            onWrite={(to) => props.onWrite(Array.isArray(to) ? to : [to])}
          />
        </Suspense>
      )}
      {/* Outside the mail, hidden while the calendar shows: due wherever the person is. */}
      {source.calendars && <Reminders api={source.calendars} />}
    </>
  );
}
