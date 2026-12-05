import { useState } from 'react';
import { Text, TextInput } from 'react-native';
import { t } from '../i18n';
import { connectInstance, type Instance } from './instance';
import { Action, errorText, s } from './ui';

/** The address of the person's Amana server, asked once and checked with the server itself. */
export function InstanceForm({ initial, onChosen }: { initial: string; onChosen: (chosen: Instance) => void }) {
  const [address, setAddress] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    if (!address.trim() || busy) {
      return;
    }
    setBusy(true);
    setError('');
    try {
      onChosen(await connectInstance(address));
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
        placeholderTextColor="#8d879a"
        value={address}
        onChangeText={setAddress}
        onSubmitEditing={submit}
        autoFocus={!initial}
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
