import { StatusBar } from 'expo-status-bar';
import { type ReactNode, useEffect, useState } from 'react';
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
import { SettingsScreen } from './src/settings/Settings';
import { forgetSession, restoreSession, type Session } from './src/shared/auth';
import { BrowserLogin } from './src/shared/BrowserLogin';
import { InstanceForm } from './src/shared/InstanceForm';
import { choosesInstance, type Instance, instance, instanceHost, loadInstance } from './src/shared/instance';
import { PasswordLogin } from './src/shared/PasswordLogin';
import { errorText, Icon, type IconName, s, violet, Wordmark } from './src/shared/ui';
import { TimuScreen } from './src/timu/Timu';

/** The card the person signs in on, under the Timu sunrise. */
function Welcome({ title, intro, children }: { title: string; intro: string; children: ReactNode }) {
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
            {title}
          </Text>
          <Text style={s.muted}>{intro}</Text>
          {children}
        </View>
      </View>
    </ScrollView>
  );
}

function Login({
  onSession,
  notice,
  changeInstance,
}: {
  onSession: (session: Session) => void;
  notice?: string;
  changeInstance: () => void;
}) {
  const chosen = instance();
  return (
    <Welcome title={t.loginTitle} intro={t.loginIntro}>
      {chosen && (
        <View style={s.between}>
          <Text style={[s.muted, { flexShrink: 1 }]} numberOfLines={1}>
            {t.labelled(t.instance, instanceHost(chosen))}
          </Text>
          <Pressable accessibilityRole="button" onPress={changeInstance} hitSlop={10}>
            <Text style={[s.muted, { color: violet, fontWeight: '600' }]}>{t.instanceChange}</Text>
          </Pressable>
        </View>
      )}
      {!!notice && (
        <Text accessibilityRole="alert" style={s.error}>
          {notice}
        </Text>
      )}
      {Platform.OS === 'web' ? <BrowserLogin onSession={onSession} /> : <PasswordLogin onSession={onSession} />}
    </Welcome>
  );
}

type AppId = 'mail' | 'timu' | 'calendar' | 'settings';

/** Mail, Timu, the calendar and the settings, a tab each; each stays as it was while another is shown. */
function Apps({ session, signOut, changeServer }: { session: Session; signOut: () => void; changeServer: () => void }) {
  const [app, setApp] = useState<AppId>('mail');
  // Timu opens at once: its calls ring whichever tab is shown. The calendar opens the first time it
  // is asked for. Each then stays.
  const [opened, setOpened] = useState<Set<AppId>>(() => new Set(['mail', 'timu']));
  const tabs: { id: AppId; label: string; icon: IconName }[] = [
    { id: 'mail', label: t.mailTab, icon: 'mail' },
    { id: 'timu', label: t.timuTab, icon: 'message-circle' },
    { id: 'calendar', label: t.agenda, icon: 'calendar' },
    { id: 'settings', label: t.settingsTab, icon: 'settings' },
  ];
  return (
    <View style={{ flex: 1 }}>
      <View style={[{ flex: 1 }, app !== 'mail' && { display: 'none' }]}>
        <View style={s.bar}>
          <Wordmark />
        </View>
        <Mailbox session={session} signOut={signOut} />
      </View>
      {opened.has('timu') && (
        <View style={[{ flex: 1 }, app !== 'timu' && { display: 'none' }]}>
          <TimuScreen session={session} />
        </View>
      )}
      {opened.has('calendar') && (
        <View style={[{ flex: 1 }, app !== 'calendar' && { display: 'none' }]}>
          <CalendarScreen session={session} />
        </View>
      )}
      {opened.has('settings') && (
        <View style={[{ flex: 1 }, app !== 'settings' && { display: 'none' }]}>
          <SettingsScreen session={session} signOut={signOut} changeServer={changeServer} />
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
                setOpened((all) => (all.has(tab.id) ? all : new Set([...all, tab.id])));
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
  // Asking which Amana server to use: at the first launch of an installed app, or when changing it.
  const [askingInstance, setAskingInstance] = useState(false);
  function restore() {
    restoreSession().then(setSession, (e) => {
      // Provider unreachable: signing in is offered, the kept session stays for the next launch.
      setNotice(errorText(e));
      setSession(null);
    });
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, at launch.
  useEffect(() => {
    if (!choosesInstance) {
      restore();
      return;
    }
    void loadInstance().then((chosen) => {
      if (chosen) {
        restore();
      } else {
        setAskingInstance(true);
        setSession(null);
      }
    });
  }, []);
  function chosen(_: Instance) {
    setNotice('');
    setAskingInstance(false);
  }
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
            <Apps
              session={session}
              signOut={signOut}
              changeServer={() => {
                signOut();
                setAskingInstance(true);
              }}
            />
          ) : askingInstance ? (
            <Welcome title={t.instanceTitle} intro={t.instanceIntro}>
              <InstanceForm
                initial={instance()?.origin ?? process.env.EXPO_PUBLIC_API_ORIGIN ?? ''}
                onChosen={chosen}
              />
            </Welcome>
          ) : (
            <Login onSession={setSession} notice={notice} changeInstance={() => setAskingInstance(true)} />
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
