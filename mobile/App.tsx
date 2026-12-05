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
import { connectAccount } from './src/settings/account';
import { SettingsScreen } from './src/settings/Settings';
import { AccountButton, type Accounts, AccountsProvider } from './src/shared/AccountSwitcher';
import {
  activeAccount,
  cancelNewAccount,
  currentAccount,
  loadAccounts,
  prepareNewAccount,
  remember,
  removeAccount,
  type SavedAccount,
  savedAccounts,
  switchTo,
} from './src/shared/accounts';
import { askCredentialsNext, forgetSession, restoreSession, type Session } from './src/shared/auth';
import { BrowserLogin } from './src/shared/BrowserLogin';
import { InstanceForm } from './src/shared/InstanceForm';
import { choosesInstance, type Instance, instance, instanceHost } from './src/shared/instance';
import { PasswordLogin } from './src/shared/PasswordLogin';
import { Action, errorText, Icon, type IconName, s, violet, Wordmark } from './src/shared/ui';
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
  cancel,
}: {
  onSession: (session: Session) => void;
  notice?: string;
  changeInstance: () => void;
  /** Adding an account: back to the one in use. */
  cancel?: () => void;
}) {
  const chosen = instance();
  return (
    <Welcome title={cancel ? t.addAccount : t.loginTitle} intro={t.loginIntro}>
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
      {cancel && <Action label={t.cancel} onPress={cancel} />}
    </Welcome>
  );
}

type AppId = 'mail' | 'timu' | 'calendar' | 'settings';

/** Mail, Timu, the calendar and the settings, a tab each; each stays as it was while another is shown. */
function Apps({ session, accounts }: { session: Session; accounts: Omit<Accounts, 'manage'> }) {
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
  const manage = () => {
    setApp('settings');
    setOpened((all) => new Set([...all, 'settings']));
  };
  return (
    <AccountsProvider value={{ ...accounts, manage }}>
      <View style={{ flex: 1 }}>
        {/* The same bar over every app, as in Google's: the mark, and the account in use to switch. */}
        <View style={[s.bar, s.between]}>
          <Wordmark />
          <AccountButton />
        </View>
        <View style={[{ flex: 1 }, app !== 'mail' && { display: 'none' }]}>
          <Mailbox session={session} signOut={accounts.signOut} />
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
            <SettingsScreen session={session} signOut={accounts.signOut} />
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
    </AccountsProvider>
  );
}

export default function App() {
  // undefined while the session kept from the last launch is being renewed.
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [notice, setNotice] = useState('');
  // Asking which Amana server to use: for an installed app's first account, or one added.
  const [askingInstance, setAskingInstance] = useState(false);
  const [list, setList] = useState<SavedAccount[]>([]);
  // Adding an account: the one that was in use, to go back to.
  const [adding, setAdding] = useState<string | null | undefined>(undefined);

  /** The session of the account in use, renewed; signing in when there is none. */
  function restore() {
    setSession(undefined);
    setNotice('');
    restoreSession().then(
      (kept) => {
        setSession(kept);
        if (kept) {
          void name(kept);
        } else if (choosesInstance && !instance()) {
          setAskingInstance(true);
        }
      },
      (e) => {
        // Provider unreachable: signing in is offered, the kept session stays for the next try.
        setNotice(errorText(e));
        setSession(null);
      },
    );
  }
  /** The account signed in is kept under its address and name, for the switcher. */
  async function name(open: Session) {
    const id = currentAccount();
    try {
      const account = await connectAccount(open);
      const profile = await account.profile().catch(() => null);
      const shown = [profile?.firstName, profile?.lastName].filter(Boolean).join(' ');
      await remember(id, instance(), account.email, shown);
    } catch {
      // Named next time: the account works all the same.
    }
    setList(savedAccounts());
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, at launch.
  useEffect(() => {
    void loadAccounts().then((accounts) => {
      setList(accounts);
      restore();
    });
  }, []);

  function signedIn(open: Session) {
    setAdding(undefined);
    setSession(open);
    void name(open);
  }
  function chosen(_: Instance) {
    setNotice('');
    setAskingInstance(false);
  }
  async function switchAccount(id: string) {
    await switchTo(id);
    setList(savedAccounts());
    restore();
  }
  function addAccount() {
    setAdding(activeAccount()?.id ?? null);
    prepareNewAccount(null);
    void askCredentialsNext();
    setNotice('');
    setSession(null);
    setAskingInstance(choosesInstance);
  }
  async function cancelAdding() {
    await cancelNewAccount(adding ?? null);
    setAdding(undefined);
    setAskingInstance(false);
    restore();
  }
  async function signOut() {
    const current = activeAccount();
    void session?.close().catch(() => undefined);
    await forgetSession();
    const next = current ? await removeAccount(current.id) : null;
    setList(savedAccounts());
    if (next) {
      restore();
    } else {
      prepareNewAccount(null);
      setSession(null);
      setAskingInstance(choosesInstance);
    }
  }
  const cancel = adding !== undefined && list.length > 0 ? () => void cancelAdding() : undefined;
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
              key={currentAccount()}
              session={session}
              accounts={{
                list,
                current: activeAccount(),
                switchTo: (id) => void switchAccount(id),
                add: addAccount,
                signOut: () => void signOut(),
              }}
            />
          ) : askingInstance ? (
            <Welcome title={cancel ? t.addAccount : t.instanceTitle} intro={t.instanceIntro}>
              <InstanceForm
                initial={adding !== undefined ? '' : (instance()?.origin ?? process.env.EXPO_PUBLIC_API_ORIGIN ?? '')}
                onChosen={chosen}
              />
              {cancel && <Action label={t.cancel} onPress={cancel} />}
            </Welcome>
          ) : (
            <Login
              onSession={signedIn}
              notice={notice}
              changeInstance={() => setAskingInstance(true)}
              cancel={cancel}
            />
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
