import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useState } from 'react';
import { Platform, Text, TextInput, type TextStyle, View } from 'react-native';
import { t } from '../i18n';
import type { SavedAccount } from '../shared/accounts';
import type { Session } from '../shared/auth';
import {
  askIdentity,
  deviceOf,
  type IdentityState,
  newRecoveryKey,
  type RecoveryKey,
  type Refusal,
  watchDevices,
} from '../shared/device';
import { c, themed } from '../shared/theme';
import { Action, Icon, s } from '../shared/ui';

/**
 * The account's encryption identity, as the person sees it on this phone: made here the first
 * time, its recovery key shown once and said kept before anything is made; this phone verified
 * with that key; or a new identity made with the password when the key is lost. What the web
 * client's devices page and the desktop app's encryption dialog offer, for this phone's device.
 */

const plain = (Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) as TextStyle;

/** Where the identity is, as this screen knows it. */
export type IdentityStep =
  | { kind: 'reading' }
  /** This phone's device is not registered yet. */
  | { kind: 'notReady' }
  /** The identity could not be read. */
  | { kind: 'unavailable' }
  | { kind: 'shown'; state: IdentityState };

/** The account's identity, read once its device is open, and again each time it opens. */
export function useIdentity(account: SavedAccount | null, session: Session) {
  const [step, setStep] = useState<IdentityStep>({ kind: 'reading' });
  const read = useCallback(() => {
    if (!account || !deviceOf(account)) {
      setStep({ kind: 'notReady' });
      return;
    }
    askIdentity(account, session, (device, token) => device.identity(token)).then(
      (state) => setStep({ kind: 'shown', state }),
      () => setStep({ kind: 'unavailable' }),
    );
  }, [account, session]);
  useEffect(() => {
    read();
    return watchDevices(read);
  }, [read]);
  return [step, setStep] as const;
}

const ready = (state: IdentityState) => state.published && state.signed && state.stored;

/** What the settings' row says of the identity. */
export function identitySummary(step: IdentityStep) {
  if (step.kind !== 'shown') {
    return '';
  }
  if (ready(step.state)) {
    return t.encryptionReadyShort;
  }
  return step.state.published && !step.state.started ? t.encryptionToVerify : t.encryptionToSetUp;
}

/** What the person is told of a refusal. */
const said: Record<Refusal, string> = {
  otherKey: t.identityOtherKey,
  notAKey: t.identityNotAKey,
  storageElsewhere: t.identityStorageElsewhere,
  notStored: t.identityIncomplete,
  wrongPassword: t.identityPasswordWrong,
  noPassword: t.identityPasswordUnavailable,
  tooMany: t.identityTooMany,
  failed: t.identityFailed,
};

export function Encryption({
  account,
  session,
  step,
  setStep,
  busy,
  setBusy,
}: {
  account: SavedAccount;
  session: Session;
  step: IdentityStep;
  setStep: (step: IdentityStep) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
}) {
  // The recovery key shown, for a new identity or one made anew.
  const [key, setKey] = useState<RecoveryKey | null>(null);
  const [resetting, setResetting] = useState(false);
  // The new recovery key of a reset, said kept: nothing is replaced before.
  const [kept, setKept] = useState(false);
  const [typed, setTyped] = useState('');
  const [password, setPassword] = useState('');
  const [refusal, setRefusal] = useState<string | null>(null);

  /** Runs one of the identity's calls, the screen waiting on it; done, shows the identity anew. */
  const run = (ask: Parameters<typeof askIdentity>[2]) => {
    setBusy(true);
    setRefusal(null);
    askIdentity(account, session, ask)
      .then(
        (state) => {
          setKey(null);
          setResetting(false);
          setKept(false);
          setPassword('');
          setTyped('');
          setStep({ kind: 'shown', state });
        },
        (refused: Refusal) => setRefusal(said[refused] ?? t.identityFailed),
      )
      .finally(() => setBusy(false));
  };
  const loseKey = () => {
    setRefusal(null);
    setResetting(true);
    setKey(newRecoveryKey());
  };

  const recoveryField = (
    <TextInput
      accessibilityLabel={t.identityRecoveryKeyLabel}
      placeholder={t.identityRecoveryKeyLabel}
      placeholderTextColor={c.muted}
      value={typed}
      onChangeText={setTyped}
      autoCapitalize="none"
      autoCorrect={false}
      autoComplete="off"
      editable={!busy}
      style={[s.input, styles.field, styles.key, plain]}
    />
  );

  let body: React.ReactNode;
  if (step.kind === 'reading') {
    body = <Text style={s.muted}>{t.loading}</Text>;
  } else if (step.kind === 'notReady') {
    body = <Text style={s.text}>{t.identityNotReady}</Text>;
  } else if (step.kind === 'unavailable') {
    body = <Text style={s.text}>{t.identityUnavailable}</Text>;
  } else if (ready(step.state)) {
    body = (
      <View style={[s.inline, { alignItems: 'flex-start' }]}>
        <Icon name="check-circle" size={20} color={c.accentText} />
        <Text style={[s.text, { flex: 1 }]}>{t.identityReady}</Text>
      </View>
    );
  } else if (step.state.started && (step.state.ours || !step.state.published) && !resetting) {
    // Begun here with a recovery key: only that key finishes it, typed again.
    body = (
      <>
        <Text style={s.text}>{t.identityResume}</Text>
        {recoveryField}
        <Action
          primary
          label={busy ? t.identityCreating : t.identityFinish}
          disabled={busy || !typed.trim()}
          onPress={() => run((device, token) => device.resumeIdentity(token, typed.trim()))}
        />
        {step.state.published && <Action label={t.identityLostKey} disabled={busy} onPress={loseKey} />}
      </>
    );
  } else if (!step.state.published) {
    // None yet: made here, once its recovery key is said kept.
    body = (
      <>
        <Text style={s.text}>{t.identityNone}</Text>
        {key ? (
          <>
            <Shown recoveryKey={key} />
            <Action
              primary
              label={busy ? t.identityCreating : t.identityKept}
              disabled={busy}
              onPress={() => run((device, token) => device.createIdentity(token, key))}
            />
          </>
        ) : (
          <Action primary icon="lock" label={t.identityCreate} onPress={() => setKey(newRecoveryKey())} />
        )}
      </>
    );
  } else if (!resetting) {
    // This phone is not part of it yet: verified with the recovery key, or a new one made.
    body = (
      <>
        <Text accessibilityRole="header" style={styles.heading}>
          {t.identityVerifyHeading}
        </Text>
        <Text style={s.text}>{t.identityVerifyExplained}</Text>
        {step.state.stored ? (
          <>
            {recoveryField}
            <Action
              primary
              label={busy ? t.identityVerifying : t.identityVerify}
              disabled={busy || !typed.trim()}
              onPress={() => run((device, token) => device.recoverIdentity(token, typed.trim()))}
            />
          </>
        ) : (
          <Text style={s.text}>{t.identityIncomplete}</Text>
        )}
        <Action label={t.identityLostKey} disabled={busy} onPress={loseKey} />
      </>
    );
  } else {
    body = (
      <>
        <Text style={s.text}>{t.identityResetWarning}</Text>
        {key && <Shown recoveryKey={key} />}
        <Action
          icon={kept ? 'check' : undefined}
          label={kept ? t.identitySaidKept : t.identityKept}
          disabled={kept || busy}
          onPress={() => setKept(true)}
        />
        <TextInput
          accessibilityLabel={t.identityPassword}
          placeholder={t.identityPassword}
          placeholderTextColor={c.muted}
          value={password}
          onChangeText={setPassword}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="current-password"
          textContentType="password"
          editable={!busy}
          style={[s.input, styles.field, plain]}
        />
        <View style={[s.inline, { justifyContent: 'flex-end' }]}>
          <Action
            label={t.cancel}
            // Sent, it goes on: nothing left to cancel.
            disabled={busy}
            onPress={() => {
              setResetting(false);
              setKept(false);
              setKey(null);
              setPassword('');
              setRefusal(null);
            }}
          />
          <Action
            primary
            danger
            label={busy ? t.identityResetting : t.identityReset}
            // The new key said kept first: it is the only way back once done.
            disabled={busy || !kept || !password || !key}
            onPress={() => key && run((device, token) => device.resetIdentity(token, key, password))}
          />
        </View>
      </>
    );
  }

  return (
    <View style={{ gap: 14, paddingHorizontal: 4 }}>
      {body}
      {!!refusal && (
        <Text accessibilityRole="alert" style={s.error}>
          {refusal}
        </Text>
      )}
    </View>
  );
}

/** A new recovery key, shown once, to copy into a password manager. */
function Shown({ recoveryKey }: { recoveryKey: RecoveryKey }) {
  const text = recoveryKey.text();
  const [copied, setCopied] = useState(false);
  return (
    <>
      <Text style={s.text}>{t.identityRecoveryKey}</Text>
      <Text selectable style={styles.shown}>
        {text}
      </Text>
      <Action
        icon={copied ? 'check' : 'copy'}
        label={copied ? t.identityCopied : t.identityCopy}
        onPress={() => void Clipboard.setStringAsync(text).then(() => setCopied(true))}
      />
    </>
  );
}

const styles = themed(() => ({
  heading: { fontSize: 18, fontWeight: '700', color: c.ink },
  /** One line, as the sign-in form's. */
  field: { minHeight: 0, height: 52, paddingVertical: 0, textAlignVertical: 'center' },
  key: { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }) },
  shown: {
    fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }),
    fontSize: 17,
    lineHeight: 26,
    letterSpacing: 0.5,
    color: c.ink,
    padding: 16,
    borderRadius: 14,
    backgroundColor: c.fill,
    textAlign: 'center',
  },
}));
