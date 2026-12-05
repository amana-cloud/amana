import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { CalendarScreen } from './src/calendar/Calendar';
import { t } from './src/i18n';
import { Mailbox } from './src/mail/Mailbox';
import { forgetSession, prepareSignIn, restoreSession, type Session } from './src/shared/auth';
import { DeviceLogin } from './src/shared/DeviceLogin';
import { inExpoGo } from './src/shared/expoGo';
import { Action, errorText, Icon, type IconName, Loading, s, useLoad, violet, Wordmark } from './src/shared/ui';

function BrowserLogin({ onSession }: { onSession: (session: Session) => void }) {
  const request = useLoad(prepareSignIn);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function signIn() {
    if (!request.value || busy) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      const session = await request.value();
      if (session) {
        onSession(session);
      } else {
        request.retry();
      }
    } catch (e) {
      setError(errorText(e));
      request.retry();
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {request.value ? (
        <Action primary icon="log-in" label={t.signIn} onPress={signIn} disabled={busy} />
      ) : (
        <Loading {...request} />
      )}
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
    </>
  );
}

function Login({ onSession, notice }: { onSession: (session: Session) => void; notice?: string }) {
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 22 }}
    >
      <View style={[s.card, { width: '100%', maxWidth: 450, alignSelf: 'center' }]}>
        <View
          style={{
            height: 130,
            backgroundColor: '#bdeacf',
            overflow: 'hidden',
            alignItems: 'flex-end',
            justifyContent: 'center',
          }}
        >
          <Image accessible={false} source={require('./public/timu-sunrise.png')} style={{ width: 194, height: 194 }} />
        </View>
        <View style={[s.content, { paddingVertical: 26 }]}>
          <Text accessibilityRole="header" style={s.title}>
            {t.loginTitle}
          </Text>
          <Text style={s.muted}>{t.loginIntro}</Text>
          {!!notice && (
            <Text accessibilityRole="alert" style={s.error}>
              {notice}
            </Text>
          )}
          {inExpoGo ? <DeviceLogin onSession={onSession} /> : <BrowserLogin onSession={onSession} />}
        </View>
      </View>
    </ScrollView>
  );
}

type AppId = 'mail' | 'calendar';

/** Mail and the calendar, a tab each; both stay as they were while the other is shown. */
function Apps({ session, signOut }: { session: Session; signOut: () => void }) {
  const [app, setApp] = useState<AppId>('mail');
  // The calendar opens the first time it is asked for, then stays.
  const [calendarOpened, setCalendarOpened] = useState(false);
  const tabs: { id: AppId; label: string; icon: IconName }[] = [
    { id: 'mail', label: t.mailTab, icon: 'mail' },
    { id: 'calendar', label: t.agenda, icon: 'calendar' },
  ];
  return (
    <View style={{ flex: 1 }}>
      <View style={[{ flex: 1 }, app !== 'mail' && { display: 'none' }]}>
        <View style={s.bar}>
          <Wordmark />
        </View>
        <Mailbox session={session} signOut={signOut} />
      </View>
      {calendarOpened && (
        <View style={[{ flex: 1 }, app !== 'calendar' && { display: 'none' }]}>
          <CalendarScreen session={session} />
        </View>
      )}
      <View accessibilityRole="tablist" style={s.tabBar}>
        {tabs.map((tab) => {
          const active = app === tab.id;
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              aria-selected={active}
              onPress={() => {
                setApp(tab.id);
                if (tab.id === 'calendar') {
                  setCalendarOpened(true);
                }
              }}
              style={s.tabItem}
            >
              <Icon name={tab.icon} size={22} color={active ? violet : '#716a80'} />
              <Text style={[s.tabLabel, active && { color: violet }]}>{tab.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export default function App() {
  // undefined while the session kept from the last launch is being renewed.
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    restoreSession().then(setSession, (e) => {
      // Provider unreachable: signing in is offered, the kept session stays for the next launch.
      setNotice(errorText(e));
      setSession(null);
    });
  }, []);
  function signOut() {
    void session?.close().catch(() => undefined);
    void forgetSession();
    setSession(null);
  }
  return (
    <SafeAreaProvider>
      <SafeAreaView style={s.screen}>
        <StatusBar style="dark" />
        <KeyboardAvoidingView style={s.page} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          {!session && (
            <View style={s.bar}>
              <Wordmark />
            </View>
          )}
          {session === undefined ? (
            <ActivityIndicator accessibilityLabel={t.loading} color="#6142b6" style={{ flex: 1 }} />
          ) : session ? (
            <Apps session={session} signOut={signOut} />
          ) : (
            <Login onSession={setSession} notice={notice} />
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
