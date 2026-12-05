import { Platform } from 'react-native';
import { t } from '../i18n';
import type { Session } from './auth';
import { inExpoGo, metroOrigin } from './expoGo';
import { instance } from './instance';

/**
 * Where Amana's backend answers: same origin on the web, Metro in Expo Go, the server the person
 * chose in an installed app (the local relay until then).
 */
export function apiOrigin() {
  if (process.env.EXPO_PUBLIC_API_ORIGIN) {
    return process.env.EXPO_PUBLIC_API_ORIGIN;
  }
  if (inExpoGo) {
    return metroOrigin();
  }
  return Platform.OS === 'web' ? '' : (instance()?.origin ?? 'http://127.0.0.1:8590');
}

export type Api = (path: string, init?: RequestInit) => Promise<Response>;

/** Requests to Amana's backend with the session's token, failing on a refusal or an unavailable server. */
export function connectApi(session: Session, service = t.server): Api {
  const origin = apiOrigin();
  return async (path, init) => {
    const res = await fetch(origin + path, {
      ...init,
      headers: {
        authorization: await session.authorization(),
        ...(typeof init?.body === 'string' && { 'content-type': 'application/json' }),
        ...init?.headers,
      },
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error(t.sessionRefused);
    }
    if (!res.ok) {
      throw new Error(t.unavailable(service, res.status));
    }
    return res;
  };
}
