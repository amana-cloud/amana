import { useState } from 'react';
import { Text, TextInput } from 'react-native';
import { t } from '../i18n';
import { inExpoGo } from './expoGo';
import { connectInstance, type Instance } from './instance';
import { relayed, servingHost } from './relay';
import { c } from './theme';
import { Action, errorText, s } from './ui';

/**
 * The address of an Amana server, the one way to choose one: at the installed app's first launch,
 * and for each account added. Where the app is served by a server (the web app, Expo Go), its
 * address is offered: kept as it is, the account stays on it (null), with no address of its own.
 */
export function InstanceForm({ onChosen }: { onChosen: (chosen: Instance | null) => void }) {
  const served = relayed || inExpoGo ? servingHost() : '';
  const [address, setAddress] = useState(served);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    if (!address.trim() || busy) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      onChosen(
        served &&
          address
            .trim()
            .replace(/^https?:\/\//, '')
            .replace(/\/+$/, '') === served
          ? null
          : await connectInstance(address),
      );
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  return (
    <>
      <TextInput
        accessibilityLabel={t.instance}
        placeholder={t.instancePlaceholder}
        placeholderTextColor={c.muted}
        value={address}
        onChangeText={setAddress}
        onSubmitEditing={submit}
        autoFocus={!served}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="url"
        inputMode="url"
        keyboardType="url"
        returnKeyType="go"
        editable={!busy}
        style={[s.input, { minHeight: 0 }]}
      />
      {!!error && (
        <Text accessibilityRole="alert" style={s.error}>
          {error}
        </Text>
      )}
      <Action
        primary
        icon="arrow-right"
        label={t.instanceContinue}
        onPress={submit}
        disabled={busy || !address.trim()}
      />
    </>
  );
}
