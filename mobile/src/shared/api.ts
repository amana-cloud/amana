import { t } from '../i18n';
import type { Session } from './auth';
import { inExpoGo } from './expoGo';
import { type Instance, instance } from './instance';
import { metroBase, relayed, relayOrigin } from './relay';

/**
 * Where Amana's backend answers: the instance of the account in use (or `chosen`), through Metro on
 * the web and in Expo Go (relay.ts), directly in an installed app; the local development stack
 * without one.
 */
export function apiOrigin(chosen: Instance | null = instance()) {
  if (process.env.EXPO_PUBLIC_API_ORIGIN) {
    return process.env.EXPO_PUBLIC_API_ORIGIN;
  }
  if (chosen) {
    return relayed ? relayOrigin(chosen.origin) : chosen.origin;
  }
  // The local development stack: the page's origin, Metro for Expo Go, the relay's port otherwise.
  return relayed || inExpoGo ? metroBase() : 'http://127.0.0.1:8590';
}

export type Api = (path: string, init?: RequestInit) => Promise<Response>;

/**
 * Requests to Amana's backend with the session's token, failing on a refusal or an unavailable
 * server: the instance of the account in use's, or `chosen`'s.
 */
export function connectApi(session: Session, service = t.server, chosen: Instance | null = instance()): Api {
  const origin = apiOrigin(chosen);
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
