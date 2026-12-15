import { useState } from 'react';
import { Text } from 'react-native';
import { t } from '../i18n';
import { prepareSignIn, type Session } from './auth';
import { Action, errorText, Loading, s, useLoad } from './ui';

/**
 * Signing in on the provider's own page, in the system's browser, through the sync service, which
 * sends it back to the app (auth.ts). Installed app only.
 */
export function BrowserLogin({
  onSession,
  label = t.signIn,
}: {
  onSession: (session: Session) => void;
  label?: string;
}) {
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
        <Action primary icon="log-in" label={label} onPress={signIn} disabled={busy} />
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
