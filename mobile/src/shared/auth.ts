import { AuthRequest } from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import { Platform } from 'react-native';
import { t } from '../i18n';
import { apiOrigin } from './api';
import { inExpoGo } from './expoGo';
import { instance } from './instance';
import { store } from './store';

WebBrowser.maybeCompleteAuthSession();

/*
 * The app signs in through Amana's sync service alone (`/api/auth`): with the password typed in it,
 * or on the provider's page in the browser. The service keeps the provider's tokens and gives a
 * session token, which the app sends as its bearer token. It never talks to the provider itself.
 */

/**
 * Where the sync service sends the browser back to the installed app: its own scheme, the reverse
 * of a domain name (RFC 8252 §7.1), the one address the service takes for the mobile app.
 */
const REDIRECT = 'test.amana.mobile:/auth';

/**
 * Whether the person may sign in on the provider's page: in the installed app alone, which the
 * browser can send back to. The web build and Expo Go sign in with a password only.
 */
export const signsInWithBrowser = Platform.OS !== 'web' && !inExpoGo;

/**
 * Where each account's session is kept between launches. The first account keeps the key sessions
 * had before there were several.
 */
let account = 'main';
const sessionKey = (id = account) => (id === 'main' ? 'amana-session' : `amana-session-${id}`);

/** The account whose session is read, kept and forgotten from now on. */
export function selectAccount(id: string) {
  account = id;
}

/**
 * Another account's kept session token, to read what waits there without switching to it; null when
 * it has none.
 */
export async function keptAuthorization(id: string): Promise<string | null> {
  try {
    const stored: Stored | null = JSON.parse((await store.get(sessionKey(id))) ?? 'null');
    return stored?.origin === 'sync' && stored.sessionToken ? `Bearer ${stored.sessionToken}` : null;
  } catch {
    return null;
  }
}

/**
 * Another account's kept session, as is: for its Timu, open beside the account in use's. Null when
 * it has none; the sync service says when it is over.
 */
export async function keptSession(id: string): Promise<Session | null> {
  try {
    const stored: Stored | null = JSON.parse((await store.get(sessionKey(id))) ?? 'null');
    return stored?.origin === 'sync' && stored.sessionToken ? syncSession(stored.through, stored.sessionToken) : null;
  } catch {
    return null;
  }
}

/** Forgets another account's kept session, as when it is removed from the app. */
export const forgetAccountSession = (id: string) => store.remove(sessionKey(id));

/**
 * A session the sync service keeps: `through` its `/api/auth`, under its session token, opened on
 * `server` (where the app reached Amana then). Sessions from before have no `server`.
 */
type Stored = { origin: 'sync'; server?: string; through: string; sessionToken: string };

export interface Session {
  authorization(): Promise<string>;
  close(): Promise<void>;
}

/** Signing in can't happen in the app for this account or provider: it goes on in the browser. */
export class BrowserNeeded extends Error {}

/** Checks that the account and server a sign-in started for are still those in use. */
function started() {
  const at = { account, instance: instance() };
  return () => {
    if (account !== at.account || instance() !== at.instance) {
      throw new Error(t.signInRefused);
    }
  };
}

/**
 * Where the server of the account in use signs people in (`signIn` in /api/instance, the version
 * this app speaks), and whether it takes passwords. Throws when it signs nobody in.
 */
async function signInAt(): Promise<{ through: string; password: boolean }> {
  const origin = apiOrigin();
  let signIn: { version?: unknown; path?: unknown; password?: unknown } | undefined;
  try {
    const res = await fetch(`${origin}/api/instance`, { headers: { accept: 'application/json' } });
    signIn = res.ok ? (await res.json())?.signIn : undefined;
  } catch {
    throw new Error(t.signInUnreachable);
  }
  if (signIn?.version !== 1 || typeof signIn.path !== 'string' || !signIn.path.startsWith('/')) {
    throw new Error(t.noSignIn);
  }
  return { through: origin + signIn.path, password: signIn.password === true };
}

/** Why the provider's page is needed, as said where it can open and where it can't. */
const needed = (why: 'provider' | 'account') =>
  new BrowserNeeded(
    why === 'provider'
      ? signsInWithBrowser
        ? t.browserNeededProvider
        : t.webAppNeededProvider
      : signsInWithBrowser
        ? t.browserNeededAccount
        : t.webAppNeededAccount,
  );

/**
 * Signs in with the username and password typed in the app, through the sync service. Throws
 * BrowserNeeded when the provider doesn't take passwords or the account has something to do first
 * (a temporary password to change, a second factor to set up): the provider's own pages handle those.
 */
export async function signInWithPassword(username: string, password: string): Promise<Session> {
  const stillOurs = started();
  const { through, password: offered } = await signInAt();
  stillOurs();
  if (!offered) {
    throw needed('provider');
  }
  let res: Response;
  try {
    res = await fetch(`${through}/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ username, password, app: 'mobile' }).toString(),
    });
  } catch {
    throw new Error(t.signInUnreachable);
  }
  const body = await res.json().catch(() => ({}));
  if (res.ok && typeof body.access_token === 'string' && body.access_token) {
    return opened(through, body.access_token, stillOurs);
  }
  switch (body.error) {
    case 'invalid_grant':
      throw new Error(t.wrongCredentials);
    case 'interaction_required':
      throw needed('account');
    case 'unsupported_grant_type':
      throw needed('provider');
    case 'slow_down':
      throw new Error(t.tooManyAttempts);
    case 'temporarily_unavailable':
      throw new Error(t.signInUnreachable);
  }
  throw new Error(t.signInRefused);
}

/**
 * Gets a sign-in on the provider's page ready, in the system's browser: the sync service sends the
 * browser back through the app's scheme with a code, good once and only with this sign-in's PKCE
 * verifier, for which the app claims its session token. Installed app only.
 */
export async function prepareSignIn() {
  const stillOurs = started();
  const { through } = await signInAt();
  const discovery = { authorizationEndpoint: `${through}/authorize`, tokenEndpoint: `${through}/token` };
  // The service knows the app by its way back: it reads no client id nor scopes.
  const request = new AuthRequest({ clientId: 'amana-mobile', redirectUri: REDIRECT, scopes: [], usePKCE: true });
  await request.makeAuthUrlAsync(discovery);
  return async (): Promise<Session | null> => {
    const result = await request.promptAsync(discovery);
    if (result.type === 'cancel' || result.type === 'dismiss') {
      return null;
    }
    if (result.type !== 'success' || !result.params.code || !request.codeVerifier) {
      throw new Error(t.signInRefused);
    }
    let res: Response;
    try {
      res = await fetch(discovery.tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: result.params.code,
          code_verifier: request.codeVerifier,
          redirect_uri: REDIRECT,
        }).toString(),
      });
    } catch {
      throw new Error(t.signInUnreachable);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body.access_token !== 'string' || !body.access_token) {
      throw new Error(body.error === 'temporarily_unavailable' ? t.signInUnreachable : t.signInRefused);
    }
    return opened(through, body.access_token, stillOurs);
  };
}

/** The session opened, kept for its account; ended at once when the person left that account. */
async function opened(through: string, sessionToken: string, stillOurs: () => void) {
  const key = sessionKey();
  try {
    stillOurs();
  } catch (error) {
    const authorization = `Bearer ${sessionToken}`;
    await fetch(`${through}/logout`, { method: 'POST', headers: { authorization } }).catch(() => undefined);
    throw error;
  }
  const stored: Stored = { origin: 'sync', server: apiOrigin(), through, sessionToken };
  await store.set(key, JSON.stringify(stored)).catch(() => undefined);
  return syncSession(through, sessionToken);
}

/** A session the sync service keeps: it lasts until the service ends it. */
function syncSession(through: string, sessionToken: string): Session {
  const authorization = `Bearer ${sessionToken}`;
  return {
    authorization: async () => authorization,
    async close() {
      await fetch(`${through}/logout`, { method: 'POST', headers: { authorization } });
    },
  };
}

/**
 * The session kept from an earlier launch, or null when there is none, it is another server's, or
 * the sync service ended it. Kept as it is while the service can't be reached. A session from before,
 * held with the provider's own tokens, is let go.
 */
export async function restoreSession(): Promise<Session | null> {
  let stored: Stored | null;
  try {
    stored = JSON.parse((await store.get(sessionKey())) ?? 'null');
  } catch {
    stored = null;
  }
  if (!stored) {
    return null;
  }
  const server = apiOrigin();
  const ours = stored.server === undefined ? stored.through?.startsWith(`${server}/`) : stored.server === server;
  if (stored.origin !== 'sync' || !stored.sessionToken || !ours) {
    await store.remove(sessionKey());
    return null;
  }
  // The server out of reach, or failing: the session is not known to be over, the apps open with it
  // and say what they cannot reach, as Gmail opens offline.
  const res = await fetch(`${stored.through}/session`, {
    headers: { authorization: `Bearer ${stored.sessionToken}` },
  }).catch(() => null);
  if (res?.status === 401) {
    await store.remove(sessionKey());
    return null;
  }
  return syncSession(stored.through, stored.sessionToken);
}

/** Forgets the kept session. */
export const forgetSession = () => store.remove(sessionKey());
