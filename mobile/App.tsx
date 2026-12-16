import { StatusBar } from 'expo-status-bar';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Appearance,
  Image,
  Keyboard,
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
import { loadPreferences, onPreferencesChange } from './src/settings/prefs';
import { SettingsScreen } from './src/settings/Settings';
import { AccountButton, type Accounts, AccountsProvider } from './src/shared/AccountSwitcher';
import {
  activeAccount,
  cancelNewAccount,
  currentAccount,
  describeServer,
  loadAccounts,
  prepareNewAccount,
  remember,
  removeAccount,
  removeOtherAccount,
  type SavedAccount,
  savedAccounts,
  switchTo,
} from './src/shared/accounts';
import { forgetSession, restoreSession, type Session } from './src/shared/auth';
import { keepDevice } from './src/shared/device';
import { FullScreenRoot, Shown } from './src/shared/fullScreen';
import { InstanceForm } from './src/shared/InstanceForm';
import { choosesInstance, type Instance, instance, setInstance } from './src/shared/instance';
import { describeInstance, type Module, readModules } from './src/shared/modules';
import { PasswordLogin } from './src/shared/PasswordLogin';
import { applyScheme, c, currentScheme, schemeOf, type ThemeChoice } from './src/shared/theme';
import { Action, errorText, Icon, type IconName, s, Wordmark } from './src/shared/ui';
import { TimuServers } from './src/timu/Servers';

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
            backgroundColor: c.sky,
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
  cancel,
}: {
  onSession: (session: Session) => void;
  notice?: string;
  /** Adding an account: back to the one in use. */
  cancel?: () => void;
}) {
  return (
    <Welcome title={cancel ? t.addAccount : t.loginTitle} intro={t.loginIntro}>
      {!!notice && (
        <Text accessibilityRole="alert" style={s.error}>
          {notice}
        </Text>
      )}
      <PasswordLogin onSession={onSession} />
      {cancel && <Action label={t.cancel} onPress={cancel} />}
    </Welcome>
  );
}

type AppId = 'mail' | 'timu' | 'calendar' | 'settings';

/** The tab shown, kept when the apps are drawn anew in another theme. */
let lastApp: AppId = 'mail';

/** The apps the instance offers, read once the account is open, then a tab each. */
function Apps({ session, accounts }: { session: Session; accounts: Omit<Accounts, 'manage'> }) {
  const [modules, setModules] = useState<Module[] | null>(null);
  useEffect(() => {
    void readModules().then(setModules);
  }, []);
  if (!modules) {
    return <ActivityIndicator accessibilityLabel={t.loading} color={c.accentText} style={{ flex: 1 }} />;
  }
  return <Tabs session={session} accounts={accounts} modules={modules} />;
}

/**
 * Mail, Timu, the calendar and the settings, a tab each, those the instance offers; each stays as
 * it was while another is shown.
 */
function Tabs({
  session,
  accounts,
  modules,
}: {
  session: Session;
  accounts: Omit<Accounts, 'manage'>;
  modules: Module[];
}) {
  const tabs = (
    [
      { id: 'mail', label: t.mailTab, icon: 'mail' },
      { id: 'timu', label: t.timuTab, icon: 'message-circle' },
      { id: 'calendar', label: t.agenda, icon: 'calendar' },
      { id: 'settings', label: t.settingsTab, icon: 'settings' },
    ] satisfies { id: AppId; label: string; icon: IconName }[]
  ).filter(
    ({ id }) =>
      id === 'settings' ||
      modules.includes(id) ||
      // Timu opens the device's other accounts' too, as Discord its servers.
      (id === 'timu' && accounts.list.some((a) => a.id !== accounts.current?.id && a.modules?.includes('timu'))),
  );
  const offered = (id: AppId) => tabs.some((tab) => tab.id === id);
  const typing = useKeyboardShown();
  // The tab shown last, or the first the instance offers.
  const [app, setAppState] = useState<AppId>(() => (offered(lastApp) ? lastApp : tabs[0].id));
  const setApp = (next: AppId) => {
    lastApp = next;
    setAppState(next);
  };
  // Timu opens at once: its calls ring whichever tab is shown. The calendar opens the first time it
  // is asked for. Each then stays.
  const [opened, setOpened] = useState<Set<AppId>>(() => new Set((['mail', 'timu', app] as AppId[]).filter(offered)));
  // Pages that take the whole screen, as a Timu conversation: the bar and the tabs step aside.
  const [whole, setWhole] = useState<ReadonlySet<string>>(new Set());
  const ask = useCallback((id: string, on: boolean) => {
    setWhole((all) => {
      if (all.has(id) === on) {
        return all;
      }
      const next = new Set(all);
      if (on) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, []);
  const bare = whole.size > 0;
  const manage = () => {
    setApp('settings');
    setOpened((all) => new Set([...all, 'settings']));
  };
  return (
    <AccountsProvider value={{ ...accounts, manage }}>
      <FullScreenRoot ask={ask}>
        <View style={{ flex: 1 }}>
          {/* The same bar over every app, as in Google's: the mark, and the account in use to switch. */}
          <View style={[s.bar, s.between, bare && { display: 'none' }]}>
            <Wordmark />
            <AccountButton />
          </View>
          {opened.has('mail') && (
            <View style={[{ flex: 1 }, app !== 'mail' && { display: 'none' }]}>
              <Mailbox session={session} signOut={accounts.signOut} />
            </View>
          )}
          {opened.has('timu') && (
            <View style={[{ flex: 1 }, app !== 'timu' && { display: 'none' }]}>
              <Shown shown={app === 'timu'}>
                <TimuServers session={session} />
              </Shown>
            </View>
          )}
          {opened.has('calendar') && (
            <View style={[{ flex: 1 }, app !== 'calendar' && { display: 'none' }]}>
              <CalendarScreen session={session} />
            </View>
          )}
          {opened.has('settings') && (
            <View style={[{ flex: 1 }, app !== 'settings' && { display: 'none' }]}>
              <SettingsScreen session={session} signOut={accounts.signOut} modules={modules} />
            </View>
          )}
          <View accessibilityRole="tablist" style={[s.tabBar, (bare || typing) && { display: 'none' }]}>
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
                  <Icon name={tab.icon} size={22} color={active ? c.accentText : c.subtle} />
                  <Text style={[s.tabLabel, active && { color: c.accentText }]}>{tab.label}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </FullScreenRoot>
    </AccountsProvider>
  );
}

/** Whether the keyboard is shown. */
function useKeyboardShown() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (Platform.OS === 'web') {
      return;
    }
    const subs = [
      Keyboard.addListener('keyboardDidShow', () => setShown(true)),
      Keyboard.addListener('keyboardDidHide', () => setShown(false)),
    ];
    return () => {
      for (const sub of subs) {
        sub.remove();
      }
    };
  }, []);
  return shown;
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
  // Light or dark, as chosen in the settings: the apps are drawn anew when it changes.
  const [scheme, setScheme] = useState(currentScheme);
  const theme = useRef<ThemeChoice>('system');
  function applyTheme(choice: ThemeChoice) {
    theme.current = choice;
    const next = schemeOf(choice);
    applyScheme(next);
    setScheme(next);
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: once; applyTheme only sets state.
  useEffect(() => {
    const stop = onPreferencesChange((prefs) => prefs.theme !== theme.current && applyTheme(prefs.theme));
    // The phone's own choice, followed when the settings say so.
    const sub = Appearance.addChangeListener(() => theme.current === 'system' && applyTheme('system'));
    return () => {
      stop();
      sub.remove();
    };
  }, []);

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
  /**
   * The account signed in is kept under its address and name, for the switcher, with what its
   * server is called.
   */
  async function name(open: Session) {
    const id = currentAccount();
    const described = await describeInstance();
    try {
      const account = await connectAccount(open, described.modules.includes('mail'));
      const profile = await account.profile().catch(() => null);
      const shown = [profile?.firstName, profile?.lastName].filter(Boolean).join(' ');
      await remember(id, instance(), account.email, shown);
    } catch {
      // Named next time: the account works all the same.
    }
    if (described.read && currentAccount() === id) {
      await describeServer(described.name, described.logoUrl, described.modules).catch(() => undefined);
    }
    setList(savedAccounts());
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, at launch.
  useEffect(() => {
    // The theme first, so that nothing shows in the other one.
    void Promise.all([loadAccounts(), loadPreferences()]).then(([accounts, prefs]) => {
      applyTheme(prefs.theme);
      setList(accounts);
      restore();
      // What every other account's server is called and offers, read again: the switcher and
      // Timu's column of servers show it before they are opened.
      for (const other of accounts.slice(1)) {
        void describeInstance(other.instance).then(async (d) => {
          if (d.read && (await describeServer(d.name, d.logoUrl, d.modules, other).catch(() => false))) {
            setList(savedAccounts());
          }
        });
      }
    });
  }, []);

  // Signed in just now, here: a device forgotten from elsewhere is brought back.
  const freshSignIn = useRef(false);
  // This phone as a device of the account in use, once it is named, kept in step with the server.
  const inUse = activeAccount();
  // biome-ignore lint/correctness/useExhaustiveDependencies: by account and session.
  useEffect(() => {
    if (!session || !inUse?.email) {
      return;
    }
    const signedInNow = freshSignIn.current;
    freshSignIn.current = false;
    return keepDevice(inUse, session, signedInNow);
  }, [session, inUse?.id, inUse?.email]);
  function signedIn(open: Session) {
    freshSignIn.current = true;
    setAdding(undefined);
    setSession(open);
    void name(open);
  }
  function chosen(picked: Instance | null) {
    setInstance(picked);
    setNotice('');
    setAskingInstance(false);
  }
  async function switchAccount(id: string) {
    lastApp = 'mail';
    await switchTo(id);
    setList(savedAccounts());
    restore();
  }
  function addAccount() {
    setAdding(activeAccount()?.id ?? null);
    prepareNewAccount(null);
    setNotice('');
    setSession(null);
    // Each account has its instance: asked for in every version, the local stack kept on offer
    // where Metro relays (the web app, Expo Go).
    setAskingInstance(true);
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
        <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
        {/* The keyboard pushes the page up on Android too: drawn under the system bars, the app is
            not resized for it. */}
        <KeyboardAvoidingView style={s.page} behavior={Platform.OS === 'web' ? undefined : 'padding'}>
          {!session && (
            <View style={s.bar}>
              <Wordmark />
            </View>
          )}
          {session === undefined ? (
            <ActivityIndicator accessibilityLabel={t.loading} color={c.accentText} style={{ flex: 1 }} />
          ) : session ? (
            <Apps
              key={`${currentAccount()}/${scheme}`}
              session={session}
              accounts={{
                list,
                current: activeAccount(),
                switchTo: (id) => void switchAccount(id),
                add: addAccount,
                signOut: () => void signOut(),
                remove: (id) =>
                  id === activeAccount()?.id
                    ? void signOut()
                    : void removeOtherAccount(id).then(() => setList(savedAccounts())),
              }}
            />
          ) : askingInstance ? (
            <Welcome title={cancel ? t.addAccount : t.instanceTitle} intro={t.instanceIntro}>
              <InstanceForm onChosen={chosen} />
              {cancel && <Action label={t.cancel} onPress={cancel} />}
            </Welcome>
          ) : (
            <Login onSession={signedIn} notice={notice} cancel={cancel} />
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}
