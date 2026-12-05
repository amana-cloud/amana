import { isRunningInExpoGo } from 'expo';
import Constants from 'expo-constants';
import { t } from '../i18n';

export const inExpoGo = isRunningInExpoGo();

export function metroOrigin() {
  const host = Constants.expoConfig?.hostUri;
  if (!host) {
    throw new Error(t.openFromExpoGo);
  }
  const secure = Constants.experienceUrl?.startsWith('exps://');
  return `${secure ? 'https' : 'http'}://${host}`;
}

/** Where Expo Go renews and revokes its session: the project's Metro server, which relays to the provider. */
export function deviceEndpoints() {
  const base = `${metroOrigin()}/expo-go`;
  return { tokenEndpoint: `${base}/token`, revocationEndpoint: `${base}/revoke` };
}
