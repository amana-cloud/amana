import { type ComponentRef, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { t } from '../i18n';
import { BrowserNeeded, type Session, signInWithPassword, signsInWithBrowser } from './auth';
import { BrowserLogin } from './BrowserLogin';
import { c, themed } from './theme';
import { Action, errorText, IconButton, s } from './ui';

/**
 * Username and password, typed in the app: no browser in between. In the installed app, the
 * provider's page in the browser stays one tap away, and takes over when the account or the
 * provider needs it. The web build and Expo Go can't be sent back from it: they say to finish in
 * Amana's web app first.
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
        {signsInWithBrowser && (
          <BrowserLogin onSession={onSession} label={browser.why ? t.continueInBrowser : t.signIn} />
        )}
        {/* Back to the form: named apart from the screen's own Annuler, which leaves adding an account. */}
        <Pressable accessibilityRole="button" onPress={() => setBrowser(null)} hitSlop={8} style={form.link}>
          <Text style={form.linkText}>{t.signInWithPassword}</Text>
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
      {signsInWithBrowser && (
        <Pressable accessibilityRole="button" onPress={() => setBrowser({})} hitSlop={8} style={form.link}>
          <Text style={form.linkText}>{t.signInWithBrowser}</Text>
        </Pressable>
      )}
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
