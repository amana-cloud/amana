import { type ComponentRef, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { t } from '../i18n';
import { BrowserNeeded, type Session, signInWithPassword } from './auth';
import { BrowserLogin } from './BrowserLogin';
import { DeviceLogin } from './DeviceLogin';
import { inExpoGo } from './expoGo';
import { c, themed } from './theme';
import { Action, errorText, IconButton, s } from './ui';

/**
 * Username and password, typed in the app: no browser in between. The provider's page in the
 * browser stays one tap away, and takes over when the account or the provider needs it. Expo Go
 * can't come back from the browser: a code typed on the computer takes its place there.
 */
export function PasswordLogin({ onSession }: { onSession: (session: Session) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Signing in in the browser: asked for, or needed (with why).
  const [browser, setBrowser] = useState<{ why?: string } | null>(null);
  const passwordInput = useRef<ComponentRef<typeof TextInput>>(null);
  const ready = !!username.trim() && !!password && !busy;

  async function submit() {
    if (!ready) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      onSession(await signInWithPassword(username.trim(), password));
    } catch (e) {
      if (e instanceof BrowserNeeded) {
        setBrowser({ why: e.message });
      } else {
        setError(errorText(e));
      }
      setBusy(false);
    }
  }

  if (browser) {
    return (
      <>
        {!!browser.why && <Text style={s.text}>{browser.why}</Text>}
        {inExpoGo ? (
          <DeviceLogin onSession={onSession} />
        ) : (
          <BrowserLogin onSession={onSession} label={browser.why ? t.continueInBrowser : t.signIn} />
        )}
        <Pressable accessibilityRole="button" onPress={() => setBrowser(null)} hitSlop={8} style={form.link}>
          <Text style={form.linkText}>{t.cancel}</Text>
        </Pressable>
      </>
    );
  }

  return (
    <>
      <TextInput
        accessibilityLabel={t.username}
        placeholder={t.username}
        placeholderTextColor={c.muted}
        value={username}
        onChangeText={setUsername}
        onSubmitEditing={() => passwordInput.current?.focus()}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="username"
        textContentType="username"
        returnKeyType="next"
        submitBehavior="submit"
        editable={!busy}
        style={[s.input, form.input]}
      />
      <View>
        <TextInput
          ref={passwordInput}
          accessibilityLabel={t.password}
          placeholder={t.password}
          placeholderTextColor={c.muted}
          value={password}
          onChangeText={setPassword}
          onSubmitEditing={submit}
          secureTextEntry={!shown}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="current-password"
          textContentType="password"
          returnKeyType="go"
          editable={!busy}
          style={[s.input, form.input, { paddingRight: 52 }]}
        />
        <View style={form.eye}>
          <IconButton
            icon={shown ? 'eye-off' : 'eye'}
            label={shown ? t.hidePassword : t.showPassword}
            color={c.subtle}
            onPress={() => setShown((v) => !v)}
          />
        </View>
      </View>
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      {busy ? (
        <ActivityIndicator accessibilityLabel={t.loading} color={c.accentText} style={form.busy} />
      ) : (
        <Action primary icon="log-in" label={t.signIn} onPress={submit} disabled={!ready} />
      )}
      <Pressable accessibilityRole="button" onPress={() => setBrowser({})} hitSlop={8} style={form.link}>
        <Text style={form.linkText}>{inExpoGo ? t.signInWithCode : t.signInWithBrowser}</Text>
      </Pressable>
    </>
  );
}

const form = themed(() => ({
  input: { minHeight: 0, height: 52, paddingVertical: 0, textAlignVertical: 'center' },
  eye: { position: 'absolute', right: 4, top: 0, bottom: 0, justifyContent: 'center' },
  busy: { height: 48 },
  link: { alignSelf: 'center', paddingVertical: 4 },
  linkText: { fontSize: 15, color: c.accentText, fontWeight: '600' },
}));
