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
