import { lazy, Suspense, useCallback, useState } from 'react';
import { useAdminRoute } from './admin/route';
import { useApp } from './apps';
import { navigate } from './location';
import type { AccountSource } from './mail/source';
import { type Notice, NotificationProvider } from './notifications/Notifications';
import { OtherApps, type TimuFocus } from './OtherApps';
import { useSettings } from './settings';
import { chatPath } from './timu/route';
import type { Contact } from './types';

/** Only admins download it, when they open it. */
const AdminConsole = lazy(() => import('./admin/AdminConsole'));

/** No mail, so nothing of it in the notification center. */
const NO_MAIL: Notice[] = [];

interface Props {
  source: AccountSource;
  me: Contact;
  onSignOut: () => void;
}

/**
 * Amana on an instance without mail: Timu, the person's devices and the administration, each
 * where the mail app would otherwise host them.
 */
export default function Workspace({ source, me, onSignOut }: Props) {
  const [app, goApp] = useApp();
  const [adminRoute, goAdmin] = useAdminRoute();
  const [settings, updateSettings] = useSettings();
  const [timuFocus, setTimuFocus] = useState<TimuFocus>();
  const openTimu = useCallback((id: string, thread?: string, callId?: string) => {
    navigate(chatPath(id, thread));
    setTimuFocus({ id, thread, callId, at: Date.now() });
  }, []);
  const colleagueNames = useCallback(
    () =>
      source.personal
        .settings()
        .then(
          (s) =>
            new Map(s.colleagues.map((p) => [p.id, [p.firstName, p.lastName].filter(Boolean).join(' ') || p.username])),
        ),
    [source],
  );
  return (
    <NotificationProvider
      timu={source.timu}
      names={colleagueNames}
      mail={NO_MAIL}
      notifyChat={settings.notifyChat}
      onOpenTimu={openTimu}
      onOpenCalendar={() => {}}
    >
      <OtherApps
        app={app}
        source={source}
        me={me}
        accounts={[]}
        settings={settings}
        updateSettings={updateSettings}
        contacts={[]}
        goApp={goApp}
        goAdmin={goAdmin}
        onSignOut={onSignOut}
        timuFocus={timuFocus}
        onAnswerConsumed={() => setTimuFocus((f) => f && { ...f, callId: undefined })}
        onWrite={() => {}}
      />
      {adminRoute && (
        <Suspense fallback={null}>
          <AdminConsole
            admin={source.admin}
            me={me}
            route={adminRoute}
            onNavigate={goAdmin}
            onClose={() => goAdmin(null)}
          />
        </Suspense>
      )}
    </NotificationProvider>
  );
}
