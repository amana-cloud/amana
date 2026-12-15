import Constants from 'expo-constants';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import {
  BackHandler,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  type TextStyle,
  View,
} from 'react-native';
import { ZonePicker, zoneLabel } from '../calendar/ZonePicker';
import { deviceZone } from '../calendar/zone';
import { lang, t } from '../i18n';
import { AccountFace, onSeveralServers, serverOf, useAccounts } from '../shared/AccountSwitcher';
import type { Session } from '../shared/auth';
import { encryptsHere } from '../shared/device';
import type { Module } from '../shared/modules';
import { c, currentScheme, schemeOf, themed } from '../shared/theme';
import { Avatar, errorText, Icon, IconButton, type IconName, Loading, type Notice, Toast, useLoad } from '../shared/ui';
import { connectQuiet, type DoNotDisturb } from '../timu/timu';
import { type Account, connectAccount, type Profile } from './account';
import { Encryption, identitySummary, useIdentity } from './Encryption';
import { loadPreferences, type Preferences, savePreferences } from './prefs';

const plain = (Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) as TextStyle;
const LANGUAGES = { fr: 'Français', en: 'English' };

type Screen = 'home' | 'profile' | 'signature' | 'calendarView' | 'timeZone' | 'theme' | 'quiet' | 'encryption';

export function SettingsScreen({
  session,
  signOut,
  modules,
}: {
  session: Session;
  signOut: () => void;
  /** The apps the instance offers: the settings of the others are left out. */
  modules: Module[];
}) {
  const mail = modules.includes('mail');
  const load = useCallback(() => connectAccount(session, mail), [session, mail]);
  const account = useLoad(load);
  if (!account.value) {
    return (
      <View style={styles.screen}>
        <Loading {...account} />
      </View>
    );
  }
  return (
    <Settings
      account={account.value}
      signOut={signOut}
      session={session}
      calendar={modules.includes('calendar')}
      timu={modules.includes('timu')}
    />
  );
}

/** The screen to open again once the app is drawn anew in the theme just chosen. */
let reopen: Screen = 'home';

function Settings({
  account,
  signOut,
  session,
  calendar,
  timu,
}: {
  account: Account;
  signOut: () => void;
  session: Session;
  calendar: boolean;
  /** Whether the server offers Timu, whose notifications are paused here. */
  timu: boolean;
}) {
  const quietApi = useMemo(() => connectQuiet(session), [session]);
  const [quiet, setQuiet] = useState<DoNotDisturb | null>(null);
  useEffect(() => {
    if (timu) {
      quietApi.read().then(setQuiet, () => undefined);
    }
  }, [quietApi, timu]);
  const pause = (until: number | null) => {
    const next = { schedule: quiet?.schedule ?? null, paused_until_ms: until };
    setQuiet(next);
    quietApi.write(next).catch(() => quietApi.read().then(setQuiet, () => undefined));
  };
  const pausedUntil = quiet?.paused_until_ms && quiet.paused_until_ms > Date.now() ? quiet.paused_until_ms : null;
  const [screen, setScreen] = useState<Screen>(() => {
    const first = reopen;
    reopen = 'home';
    return first;
  });
  const [profile, setProfile] = useState<Profile | null>(null);
  const [signature, setSignature] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<Preferences | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const inUse = useAccounts()?.current ?? null;
  // The encryption of Timu's conversations, by this phone's device: the installed app alone.
  const encrypts = encryptsHere && timu && !!inUse;
  const [identity, setIdentity] = useIdentity(encrypts ? inUse : null, session);
  const [identityBusy, setIdentityBusy] = useState(false);
  const dismiss = useCallback(() => setNotice(null), []);
  useEffect(() => {
    account.profile().then(setProfile, () => setProfile({ firstName: '', lastName: '', photo: null }));
    account.signature?.().then(setSignature, () => setSignature(''));
    void loadPreferences().then(setPrefs);
  }, [account]);
  useEffect(() => {
    if (screen === 'home') {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setScreen('home');
      return true;
    });
    return () => sub.remove();
  }, [screen]);

  const name = profile ? [profile.firstName, profile.lastName].filter(Boolean).join(' ') : '';
  const views = [
    { value: 'month', label: t.viewMonth },
    { value: 'week', label: t.viewWeek },
    { value: 'list', label: t.viewList },
    { value: 'day', label: t.viewDay },
  ] as const;
  const themes = [
    { value: 'system', label: t.themeSystem },
    { value: 'light', label: t.themeLight },
    { value: 'dark', label: t.themeDark },
  ] as const;
  const saved = (text = t.settingsSaved) => {
    setScreen('home');
    setNotice({ text });
  };

  if (screen === 'profile' && profile) {
    return (
      <ProfileForm
        initial={profile}
        back={() => setScreen('home')}
        save={async (next) => {
          await account.saveProfile(next);
          setProfile(next);
          saved();
        }}
      />
    );
  }
  if (screen === 'signature' && signature !== null && account.saveSignature) {
    const saveSignature = account.saveSignature;
    return (
      <SignatureForm
        initial={signature}
        back={() => setScreen('home')}
        save={async (next) => {
          await saveSignature(next);
          setSignature(next);
          saved();
        }}
      />
    );
  }
  if (screen === 'timeZone' && prefs) {
    return (
      <ZonePicker
        title={t.timeZone}
        backLabel={t.settingsTab}
        value={prefs.timeZone}
        device
        back={() => setScreen('home')}
        pick={(timeZone) =>
          void savePreferences({ timeZone }).then((next) => {
            setPrefs(next);
            // The switch keeps its screen open, to pick a zone next; a zone picked is done.
            if (timeZone !== null && prefs.timeZone !== null) {
              saved();
            }
          })
        }
      />
    );
  }
  if (screen === 'encryption' && encrypts && inUse) {
    return (
      <SubScreen title={t.encryption} back={() => setScreen('home')} busy={identityBusy}>
        <Encryption
          account={inUse}
          session={session}
          step={identity}
          setStep={setIdentity}
          busy={identityBusy}
          setBusy={setIdentityBusy}
        />
      </SubScreen>
    );
  }
  if (screen === 'quiet') {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(8, 0, 0, 0);
    const choices: { label: string; until: number | null }[] = [
      ...(pausedUntil ? [{ label: t.quietResume, until: null }] : []),
      { label: t.quietFor(30), until: Date.now() + 30 * 60_000 },
      { label: t.quietFor(60), until: Date.now() + 60 * 60_000 },
      { label: t.quietFor(120), until: Date.now() + 120 * 60_000 },
      { label: t.quietUntilTomorrow, until: tomorrow.getTime() },
    ];
    return (
      <SubScreen title={t.quietPause} back={() => setScreen('home')}>
        <View style={styles.group}>
          {choices.map((choice, i) => (
            <Pressable
              key={choice.label}
              accessibilityRole="button"
              onPress={() => {
                pause(choice.until);
                setScreen('home');
              }}
              style={({ pressed }) => [styles.row, i > 0 && styles.divided, pressed && styles.pressed]}
            >
              <Text style={styles.label}>{choice.label}</Text>
            </Pressable>
          ))}
        </View>
        <Text style={styles.hint}>{t.quietHint}</Text>
      </SubScreen>
    );
  }
  if (screen === 'theme' && prefs) {
    return (
      <SubScreen title={t.themeLabel} back={() => setScreen('home')}>
        <View style={styles.group}>
          {themes.map((theme, i) => {
            const on = prefs.theme === theme.value;
            return (
              <Pressable
                key={theme.value}
                accessibilityRole="radio"
                accessibilityState={{ selected: on }}
                aria-checked={on}
                // The app is drawn anew in the theme chosen: this list opens again, to compare.
                onPress={() => {
                  if (schemeOf(theme.value) !== currentScheme()) {
                    reopen = 'theme';
                  }
                  void savePreferences({ theme: theme.value }).then(setPrefs);
                }}
                style={({ pressed }) => [styles.row, i > 0 && styles.divided, pressed && styles.pressed]}
              >
                <Text style={[styles.label, on && { color: c.accentText, fontWeight: '700' }]}>{theme.label}</Text>
                {on && <Icon name="check" size={18} color={c.accentText} />}
              </Pressable>
            );
          })}
        </View>
        <Text style={styles.hint}>{t.themeHint}</Text>
      </SubScreen>
    );
  }
  if (screen === 'calendarView' && prefs) {
    return (
      <SubScreen title={t.calendarStartView} back={() => setScreen('home')}>
        <View style={styles.group}>
          {views.map((view, i) => {
            const on = prefs.calendarView === view.value;
            return (
              <Pressable
                key={view.value}
                accessibilityRole="radio"
                accessibilityState={{ selected: on }}
                aria-checked={on}
                onPress={() =>
                  void savePreferences({ calendarView: view.value }).then((next) => {
                    setPrefs(next);
                    saved();
                  })
                }
                style={({ pressed }) => [styles.row, i > 0 && styles.divided, pressed && styles.pressed]}
              >
                <Text style={[styles.label, on && { color: c.accentText, fontWeight: '700' }]}>{view.label}</Text>
                {on && <Icon name="check" size={18} color={c.accentText} />}
              </Pressable>
            );
          })}
        </View>
        <Text style={styles.hint}>{t.calendarStartViewHint}</Text>
      </SubScreen>
    );
  }

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40, gap: 22 }}>
        <Text accessibilityRole="header" style={styles.title}>
          {t.settingsTab}
        </Text>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${name || account.email}, ${t.editProfile}`}
          disabled={!profile}
          onPress={() => setScreen('profile')}
          style={({ pressed }) => [styles.group, styles.profile, pressed && styles.pressed]}
        >
          <View style={{ transform: [{ scale: 1.3 }], margin: 6 }}>
            <Avatar name={name} address={account.email} />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <Text numberOfLines={1} style={styles.name}>
              {name || account.email.split('@')[0]}
            </Text>
            <Text numberOfLines={1} style={styles.value}>
              {account.email}
            </Text>
          </View>
          <Icon name="chevron-right" size={18} color={c.faint} />
        </Pressable>

        {account.signature && (
          <Section title={t.mailTab}>
            <Row
              icon="edit-3"
              label={t.signatureLabel}
              value={signature === null ? '' : signature.trim().split('\n')[0] || t.signatureEmpty}
              onPress={signature === null ? undefined : () => setScreen('signature')}
            />
          </Section>
        )}

        {calendar && (
          <Section title={t.agenda}>
            <Row
              icon="calendar"
              label={t.calendarStartView}
              value={views.find((v) => v.value === prefs?.calendarView)?.label ?? ''}
              onPress={prefs ? () => setScreen('calendarView') : undefined}
            />
            <Row
              icon="globe"
              label={t.timeZone}
              value={prefs ? zoneLabel(prefs.timeZone ?? deviceZone()) : ''}
              hint={prefs && !prefs.timeZone ? t.useDeviceZone : undefined}
              onPress={prefs ? () => setScreen('timeZone') : undefined}
              divided
            />
          </Section>
        )}

        {timu && (
          <Section title={t.notificationsSection}>
            <Row
              icon={pausedUntil ? 'bell-off' : 'bell'}
              label={t.quietPause}
              value={
                pausedUntil
                  ? t.quietPausedUntil(
                      new Date(pausedUntil).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' }),
                    )
                  : t.quietOff
              }
              onPress={() => setScreen('quiet')}
            />
          </Section>
        )}

        {encrypts && (
          <Section title={t.encryptionSection}>
            <Row
              icon="lock"
              label={t.encryption}
              value={identitySummary(identity)}
              onPress={() => setScreen('encryption')}
            />
          </Section>
        )}

        <AccountsSection />

        <Section title={t.settingsGeneral}>
          <Row
            icon="moon"
            label={t.themeLabel}
            value={themes.find((v) => v.value === prefs?.theme)?.label ?? ''}
            onPress={prefs ? () => setScreen('theme') : undefined}
          />
          <Row divided icon="globe" label={t.languageLabel} hint={t.languageFromDevice} value={LANGUAGES[lang]} />
          <Row icon="info" label={t.versionLabel} value={Constants.expoConfig?.version ?? ''} divided />
        </Section>

        <View style={styles.group}>
          <Pressable
            accessibilityRole="button"
            onPress={signOut}
            style={({ pressed }) => [styles.row, { justifyContent: 'center' }, pressed && styles.pressed]}
          >
            <Icon name="log-out" size={18} color={c.danger} />
            <Text style={{ fontSize: 16, color: c.danger, fontWeight: '700' }}>{t.signOutAccount}</Text>
          </Pressable>
        </View>
      </ScrollView>
      <Toast notice={notice} dismiss={dismiss} />
    </View>
  );
}

/**
 * The accounts of this device, each with its Amana instance: the one in use marked, a tap on another
 * to switch to it, one added from an instance's address, one removed.
 */
function AccountsSection() {
  const accounts = useAccounts();
  const [removing, setRemoving] = useState<string | null>(null);
  if (!accounts) {
    return null;
  }
  return (
    <Section title={t.accountsAndServers}>
      {accounts.list.map((a, i) => {
        const inUse = a.id === accounts.current?.id;
        const server = serverOf(a);
        return (
          <View key={a.id} style={i > 0 && styles.divided}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: inUse }}
              accessibilityLabel={[a.name || a.email, a.email, server, inUse ? t.accountInUse : '']
                .filter(Boolean)
                .join(', ')}
              disabled={inUse}
              onPress={() => accounts.switchTo(a.id)}
              style={({ pressed }) => [styles.row, pressed && styles.pressed]}
            >
              <View style={{ transform: [{ scale: 0.78 }], margin: -5 }}>
                <AccountFace account={a} server={onSeveralServers(accounts.list)} />
              </View>
              <View style={{ flex: 1 }}>
                <Text numberOfLines={1} style={[styles.label, { flex: 0 }]}>
                  {a.name || a.email}
                </Text>
                <Text numberOfLines={1} style={[styles.value, { fontSize: 13, lineHeight: 18 }]}>
                  {[a.email, server].filter(Boolean).join(' · ')}
                </Text>
              </View>
              {inUse ? (
                <Text style={[styles.value, { color: c.accentText, fontWeight: '700' }]}>{t.accountInUse}</Text>
              ) : (
                <IconButton
                  label={t.removeAccount(a.name || a.email)}
                  icon="x"
                  color={c.muted}
                  onPress={() => setRemoving(a.id)}
                />
              )}
            </Pressable>
            {removing === a.id && (
              <View style={[styles.row, { gap: 8, justifyContent: 'flex-end' }]}>
                <Text style={[styles.value, { flex: 1 }]}>{t.removeAccountConfirm}</Text>
                <Pressable accessibilityRole="button" onPress={() => setRemoving(null)} style={styles.smallButton}>
                  <Text style={{ color: c.ink, fontWeight: '600' }}>{t.cancel}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setRemoving(null);
                    accounts.remove(a.id);
                  }}
                  style={[styles.smallButton, { backgroundColor: c.dangerSoft }]}
                >
                  <Text style={{ color: c.danger, fontWeight: '700' }}>{t.removeAccountShort}</Text>
                </Pressable>
              </View>
            )}
          </View>
        );
      })}
      <Row icon="user-plus" label={t.addAccount} hint={t.addAccountHint} onPress={accounts.add} divided />
    </Section>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ gap: 8 }}>
      <Text accessibilityRole="header" style={styles.section}>
        {title}
      </Text>
      <View style={styles.group}>{children}</View>
    </View>
  );
}

function Row({
  icon,
  label,
  value,
  hint,
  divided,
  onPress,
}: {
  icon: IconName;
  label: string;
  value?: string;
  hint?: string;
  divided?: boolean;
  onPress?: () => void;
}) {
  const content = (
    <>
      <View style={styles.icon}>
        <Icon name={icon} size={16} color={c.accentText} />
      </View>
      <View style={{ flex: 1 }}>
        {/* The label and its value on one line of text: same size, same baseline. */}
        <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 12 }}>
          <Text style={styles.label}>{label}</Text>
          {!!value && (
            <Text numberOfLines={1} style={[styles.rowValue, { maxWidth: '55%' }]}>
              {value}
            </Text>
          )}
        </View>
        {!!hint && <Text style={[styles.value, { fontSize: 13, lineHeight: 18 }]}>{hint}</Text>}
      </View>
      {/* The chevron's place is kept on every row: their values end on one line. */}
      <View style={{ width: 18, alignItems: 'flex-end' }}>
        {onPress && <Icon name="chevron-right" size={18} color={c.faint} />}
      </View>
    </>
  );
  if (!onPress) {
    return (
      <View
        accessible
        accessibilityLabel={[label, value].filter(Boolean).join(', ')}
        style={[styles.row, divided && styles.divided]}
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[label, value].filter(Boolean).join(', ')}
      onPress={onPress}
      style={({ pressed }) => [styles.row, divided && styles.divided, pressed && styles.pressed]}
    >
      {content}
    </Pressable>
  );
}

/** A screen of the settings, with its way back and, when it edits something, its save button. */
function SubScreen({
  title,
  back,
  save,
  busy,
  children,
}: {
  title: string;
  back: () => void;
  save?: () => void;
  busy?: boolean;
  children: ReactNode;
}) {
  return (
    <View style={styles.screen}>
      <View style={styles.bar}>
        <IconButton label={t.settingsTab} icon="arrow-left" onPress={back} color={c.ink} disabled={busy} />
        <Text accessibilityRole="header" numberOfLines={1} style={[styles.name, { flex: 1 }]}>
          {title}
        </Text>
        {save && (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={save}
            style={({ pressed }) => [styles.save, (pressed || busy) && { opacity: 0.6 }]}
          >
            <Text style={{ color: c.onAccent, fontWeight: '700', fontSize: 15 }}>{busy ? t.saving : t.save}</Text>
          </Pressable>
        )}
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 16, gap: 10 }}>
        {children}
      </ScrollView>
    </View>
  );
}

/** Saves through `save`, showing why it failed. */
function useSave<T>(save: (value: T) => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (value: T) => {
    setBusy(true);
    setError('');
    try {
      await save(value);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function ProfileForm({
  initial,
  back,
  save,
}: {
  initial: Profile;
  back: () => void;
  save: (profile: Profile) => Promise<void>;
}) {
  const [first, setFirst] = useState(initial.firstName);
  const [last, setLast] = useState(initial.lastName);
  const saving = useSave(save);
  return (
    <SubScreen
      title={t.editProfile}
      back={back}
      busy={saving.busy}
      save={() => void saving.run({ ...initial, firstName: first.trim(), lastName: last.trim() })}
    >
      {!!saving.error && <Text style={{ color: c.danger }}>{saving.error}</Text>}
      <View style={styles.group}>
        <Field label={t.firstName} value={first} onChange={setFirst} />
        <Field label={t.lastName} value={last} onChange={setLast} divided />
      </View>
      <Text style={styles.hint}>{t.profileHint}</Text>
    </SubScreen>
  );
}

function SignatureForm({
  initial,
  back,
  save,
}: {
  initial: string;
  back: () => void;
  save: (signature: string) => Promise<void>;
}) {
  const [text, setText] = useState(initial);
  const saving = useSave(save);
  return (
    <SubScreen title={t.signatureLabel} back={back} busy={saving.busy} save={() => void saving.run(text)}>
      {!!saving.error && <Text style={{ color: c.danger }}>{saving.error}</Text>}
      <View style={styles.group}>
        <TextInput
          accessibilityLabel={t.signatureLabel}
          placeholder={t.signatureEmpty}
          placeholderTextColor={c.faint}
          value={text}
          onChangeText={setText}
          multiline
          autoFocus
          style={[styles.label, { minHeight: 140, padding: 16, textAlignVertical: 'top' }, plain]}
        />
      </View>
      <Text style={styles.hint}>{t.signatureHint}</Text>
    </SubScreen>
  );
}

function Field({
  label,
  value,
  onChange,
  divided,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  divided?: boolean;
}) {
  return (
    <View style={[styles.row, divided && styles.divided]}>
      <Text style={[styles.value, { width: 90 }]}>{label}</Text>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChange}
        autoCapitalize="words"
        style={[styles.label, { paddingVertical: 4 }, plain]}
      />
    </View>
  );
}

const styles = themed(() => ({
  screen: { flex: 1, backgroundColor: c.canvas },
  title: { fontSize: 32, lineHeight: 38, fontWeight: '800', letterSpacing: -1, color: c.ink, paddingHorizontal: 16 },
  section: {
    paddingHorizontal: 16,
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    color: c.muted,
  },
  group: {
    backgroundColor: c.card,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
    overflow: 'hidden',
  },
  profile: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: 16 },
  name: { fontSize: 19, fontWeight: '700', color: c.ink },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 56,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  divided: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.line },
  icon: {
    width: 30,
    height: 30,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.accentSoft,
  },
  label: { flex: 1, fontSize: 16, lineHeight: 22, color: c.ink },
  value: { fontSize: 14, lineHeight: 20, color: c.muted },
  /** A row's value: the label's size, so that both sit on one line of text. */
  rowValue: { fontSize: 16, lineHeight: 22, color: c.muted, textAlign: 'right' },
  hint: { fontSize: 13, lineHeight: 18, color: c.muted, paddingHorizontal: 16 },
  pressed: { backgroundColor: c.fill },
  smallButton: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 16, backgroundColor: c.fill },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 8,
  },
  save: { minHeight: 38, paddingHorizontal: 18, borderRadius: 19, justifyContent: 'center', backgroundColor: c.accent },
}));
