import {
  AuthRequest,
  type DiscoveryDocument,
  exchangeCodeAsync,
  fetchDiscoveryAsync,
  Prompt,
  revokeAsync,
  TokenError,
  TokenResponse,
} from 'expo-auth-session';
import * as WebBrowser from 'expo-web-browser';
import { Platform } from 'react-native';
import { lang, t } from '../i18n';
import { apiOrigin } from './api';
import { deviceEndpoints, inExpoGo } from './expoGo';
import { instance } from './instance';
import { relayed, throughRelay } from './relay';
import { store } from './store';

WebBrowser.maybeCompleteAuthSession();

/** The provider and client to sign in with: as set for development, or as the chosen server tells. */
const issuer = () =>
  process.env.EXPO_PUBLIC_OIDC_ISSUER || instance()?.issuer || 'http://issuerd.localhost:8592/realms/amana';
const clientId = () => process.env.EXPO_PUBLIC_OIDC_CLIENT_ID || instance()?.clientId || 'amana-web';

/**
 * Where each account's session is kept between launches, and a mark left by signing out. The first
 * account keeps the key sessions had before there were several.
 */
const SIGNED_OUT_KEY = 'amana-signed-out';
let account = 'main';
const sessionKey = (id = account) => (id === 'main' ? 'amana-session' : `amana-session-${id}`);

/** The account whose session is read, kept and forgotten from now on. */
export function selectAccount(id: string) {
  account = id;
}

/** Forgets another account's kept session, as when it is removed from the app. */
export const forgetAccountSession = (id: string) => store.remove(sessionKey(id));

/**
 * How the session was opened: in the browser (OIDC), with the password typed in the app, or with a
 * code typed on a computer (Expo Go); `sync`: with the password typed in the app, through Amana's
 * sync service, which keeps the provider's tokens and gave a session token.
 */
export type Origin = 'browser' | 'password' | 'device' | 'relay';
type Stored =
  | { issuer: string; origin: Origin; refreshToken: string }
  | { issuer: string; origin: 'sync'; through: string; sessionToken: string };
type Endpoints = Pick<DiscoveryDocument, 'tokenEndpoint' | 'revocationEndpoint'>;

export interface Session {
  authorization(): Promise<string>;
  close(): Promise<void>;
}

export async function prepareSignIn() {
  if (Platform.OS === 'web' && !window.isSecureContext) {
    throw new Error(t.insecureContext);
  }
  const discovery = await fetchDiscoveryAsync(issuer());
  if (
    !discovery.authorizationEndpoint ||
    !discovery.tokenEndpoint ||
    discovery.discoveryDocument?.issuer !== issuer()
  ) {
    throw new Error(t.badSignInConfig);
  }
  const redirectUri = Platform.OS === 'web' ? `${location.origin}/` : 'amana://auth';
  // Signed in at the provider already, the person isn't asked again; after signing out here, they
  // are, so that another account can sign in.
  const signedOut = (await store.get(SIGNED_OUT_KEY)) !== null;
  const request = new AuthRequest({
    clientId: clientId(),
    redirectUri,
    scopes: SCOPES,
    usePKCE: true,
    ...(signedOut && { prompt: Prompt.Login }),
    extraParams: { ui_locales: lang },
  });
  await request.makeAuthUrlAsync(discovery);
  return async (): Promise<Session | null> => {
    const result = await request.promptAsync(discovery);
    if (result.type === 'cancel' || result.type === 'dismiss') {
      return null;
    }
    if (result.type !== 'success' || !result.params.code || !request.codeVerifier) {
      throw new Error(t.signInRefused);
    }
    const tokens = await exchangeCodeAsync(
      {
        clientId: clientId(),
        redirectUri,
        code: result.params.code,
        extraParams: { code_verifier: request.codeVerifier },
      },
      discovery,
    );
    await signedIn();
    return createSession(tokens, discovery, 'browser');
  };
}

/** Signing in can't happen in the app for this account or provider: it goes on in the browser. */
export class BrowserNeeded extends Error {}

/**
 * The scopes asked for. offline_access: a refresh token that outlives the provider's session, kept between launches.
 * The mail server's own scopes come last: it refuses a token without them.
 */
const SCOPES = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'urn:ietf:params:oauth:scope:mail',
  'urn:ietf:params:oauth:scope:calendars',
  'urn:ietf:params:oauth:scope:contacts',
];

/**
 * Signs in with the username and password typed in the app (the OAuth password grant), without
 * leaving it. Throws BrowserNeeded when the provider doesn't take passwords from apps (a Keycloak
 * client without direct access grants) or the account has something to do first (a temporary
 * password to change, a second factor to set up): the provider's own pages handle those.
 */
export async function signInWithPassword(username: string, password: string): Promise<Session> {
  // The account and server this sign-in is for: another may be chosen while it waits.
  const started = { account, instance: instance() };
  const stillOurs = () => {
    if (account !== started.account || instance() !== started.instance) {
      throw new Error(t.signInRefused);
    }
  };
  const offered = await passwordSignIn();
  stillOurs();
  if (offered === 'browser') {
    throw new BrowserNeeded(t.browserNeededProvider);
  }
  if (offered) {
    return signInThroughSync(offered, username, password, stillOurs);
  }
  // Expo Go reaches the local provider through Metro, which relays the grant (dev/deviceAuth.js);
  // the web app and Expo Go reach another instance's provider through Metro's relay.
  let discovery: Endpoints;
  const viaRelay = relayed && !!instance();
  if (viaRelay) {
    discovery = await relayEndpoints();
  } else if (inExpoGo && !instance()) {
    discovery = deviceEndpoints();
  } else {
    let found: Awaited<ReturnType<typeof fetchDiscoveryAsync>>;
    try {
      found = await fetchDiscoveryAsync(issuer());
    } catch {
      throw new Error(t.signInUnreachable);
    }
    if (!found.tokenEndpoint || found.discoveryDocument?.issuer !== issuer()) {
      throw new Error(t.badSignInConfig);
    }
    discovery = found;
  }
  const form = new URLSearchParams({
    grant_type: 'password',
    client_id: clientId(),
    username,
    password,
    scope: SCOPES.join(' '),
  });
  let res: Response;
  try {
    res = await fetch(discovery.tokenEndpoint as string, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });
  } catch {
    throw new Error(t.signInUnreachable);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    const error: string = body.error ?? '';
    const description: string = body.error_description ?? '';
    if (error === 'unauthorized_client' || error === 'unsupported_grant_type') {
      throw new BrowserNeeded(t.browserNeededProvider);
    }
    // issuerd and Keycloak alike, for required actions (a temporary password, a second factor).
    if (error === 'invalid_grant' && /not fully set up/i.test(description)) {
      throw new BrowserNeeded(t.browserNeededAccount);
    }
    if (error === 'invalid_grant') {
      throw new Error(/disabled/i.test(description) ? t.accountDisabled : t.wrongCredentials);
    }
    throw new Error(t.signInRefused);
  }
  await signedIn();
  return createSession(
    TokenResponse.fromQueryParams(body),
    discovery,
    viaRelay ? 'relay' : inExpoGo && !instance() ? 'device' : 'password',
  );
}

/**
 * Where Amana's sync service signs people in with a password (`signIn` in /api/instance, the
 * version this app speaks); `browser` when it says passwords go to the provider's page only;
 * null for a server from before, which leaves the password to the provider as it did. Only for
 * the installed app: the web build and Expo Go on the development stack keep their own ways.
 */
async function passwordSignIn(): Promise<string | 'browser' | null> {
  if (Platform.OS === 'web' || (inExpoGo && !instance())) {
    return null;
  }
  const origin = apiOrigin();
  let signIn: { version?: unknown; path?: unknown; password?: unknown } | undefined;
  try {
    const res = await fetch(`${origin}/api/instance`, { headers: { accept: 'application/json' } });
    signIn = res.ok ? (await res.json())?.signIn : undefined;
  } catch {
    return null;
  }
  if (signIn?.version !== 1 || typeof signIn.path !== 'string' || !signIn.path.startsWith('/')) {
    return null;
  }
  if (signIn.password === false) {
    return 'browser';
  }
  return signIn.password === true ? origin + signIn.path : null;
}

/**
 * Signs in with the password through the sync service: it asks the provider and gives a session
 * token, which this app sends as its bearer token and never renews. The provider's tokens stay there.
 */
async function signInThroughSync(
  through: string,
  username: string,
  password: string,
  stillOurs: () => void,
): Promise<Session> {
  const key = sessionKey();
  const kept = issuer();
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
    try {
      stillOurs();
    } catch (error) {
      // Signed in for an account the person left: the session ends there, kept nowhere.
      const authorization = `Bearer ${body.access_token}`;
      await fetch(`${through}/logout`, { method: 'POST', headers: { authorization } }).catch(() => undefined);
      throw error;
    }
    await signedIn();
    return syncSession(through, body.access_token, key, kept);
  }
  switch (body.error) {
    case 'invalid_grant':
      throw new Error(t.wrongCredentials);
    case 'account_disabled':
      throw new Error(t.accountDisabled);
    case 'interaction_required':
      throw new BrowserNeeded(t.browserNeededAccount);
    case 'unsupported_grant_type':
      throw new BrowserNeeded(t.browserNeededProvider);
    case 'slow_down':
      throw new Error(t.tooManyAttempts);
    case 'temporarily_unavailable':
      throw new Error(t.signInUnreachable);
  }
  throw new Error(t.signInRefused);
}

/** A session the sync service keeps: kept between launches, it lasts until the service ends it. */
function syncSession(through: string, sessionToken: string, key = sessionKey(), kept = issuer()): Session {
  const stored: Stored = { issuer: kept, origin: 'sync', through, sessionToken };
  void store.set(key, JSON.stringify(stored)).catch(() => undefined);
  const authorization = `Bearer ${sessionToken}`;
  return {
    authorization: async () => authorization,
    async close() {
      await fetch(`${through}/logout`, { method: 'POST', headers: { authorization } });
    },
  };
}

/** The provider of the instance in use, its endpoints reached through Metro's relay. */
async function relayEndpoints(): Promise<Endpoints> {
  let found: { issuer?: string; token_endpoint?: string; revocation_endpoint?: string };
  try {
    found = await (await fetch(throughRelay(`${issuer()}/.well-known/openid-configuration`))).json();
  } catch {
    throw new Error(t.signInUnreachable);
  }
  if (!found.token_endpoint || found.issuer !== issuer()) {
    throw new Error(t.badSignInConfig);
  }
  return {
    tokenEndpoint: throughRelay(found.token_endpoint),
    revocationEndpoint: found.revocation_endpoint ? throughRelay(found.revocation_endpoint) : undefined,
  };
}

/** The endpoints a kept session is renewed and revoked at, found again on each launch. */
async function endpoints(origin: Origin): Promise<Endpoints> {
  if (origin === 'device') {
    return deviceEndpoints();
  }
  if (origin === 'relay') {
    return relayEndpoints();
  }
  const discovery = await fetchDiscoveryAsync(issuer());
  return { tokenEndpoint: discovery.tokenEndpoint, revocationEndpoint: discovery.revocationEndpoint };
}

/**
 * The session kept from an earlier launch, renewed, or null when there is none or the provider
 * no longer accepts it (expired, revoked). Throws when the provider can't be reached: the kept
 * session stays for the next try.
 */
export async function restoreSession(): Promise<Session | null> {
  let stored: Stored;
  try {
    stored = JSON.parse((await store.get(sessionKey())) ?? 'null');
  } catch {
    stored = null as unknown as Stored;
  }
  if (stored?.origin === 'sync' && stored.issuer === issuer()) {
    // Still open, as the sync service says; unreachable, it stays for the next try.
    const res = await fetch(`${stored.through}/session`, {
      headers: { authorization: `Bearer ${stored.sessionToken}` },
    });
    if (res.status === 401) {
      await store.remove(sessionKey());
      return null;
    }
    if (!res.ok) {
      throw new Error(t.unavailable(t.server, res.status));
    }
    return syncSession(stored.through, stored.sessionToken);
  }
  if (!stored || stored.origin === 'sync' || !stored.refreshToken || stored.issuer !== issuer()) {
    if (stored) {
      await store.remove(sessionKey());
    }
    return null;
  }
  const discovery = await endpoints(stored.origin);
  try {
    const kept = new TokenResponse({ accessToken: '', refreshToken: stored.refreshToken, issuedAt: 0, expiresIn: 0 });
    return createSession(await kept.refreshAsync({ clientId: clientId() }, discovery), discovery, stored.origin);
  } catch (e) {
    if (!(e instanceof TokenError)) {
      throw e;
    }
    await store.remove(sessionKey());
    return null;
  }
}

/** The next sign-in asks for credentials, even at a provider still signed in: another account comes. */
export const askCredentialsNext = () => store.set(SIGNED_OUT_KEY, '1');

/** Signed in again: the next sign-in after this one needn't ask for credentials. */
export const signedIn = () => store.remove(SIGNED_OUT_KEY);

/** Forgets the kept session, and asks for credentials at the next sign-in. */
export async function forgetSession() {
  await store.remove(sessionKey());
  await store.set(SIGNED_OUT_KEY, '1');
}

export function createSession(tokens: TokenResponse, discovery: Endpoints, origin: Origin): Session {
  let renewing: Promise<TokenResponse> | undefined;
  // The account's own place: another account may be in use when this session renews its tokens.
  const key = sessionKey();
  /** Keeps the refresh token for the next launch; a provider may hand out a new one at each renewal. */
  const keep = () => {
    if (!tokens.refreshToken) {
      return;
    }
    const stored: Stored = { issuer: issuer(), origin, refreshToken: tokens.refreshToken };
    void store.set(key, JSON.stringify(stored)).catch(() => undefined);
  };
  keep();
  return {
    async authorization() {
      if (!TokenResponse.isTokenFresh(tokens, 20)) {
        if (!tokens.refreshToken) {
          throw new Error(t.sessionExpired);
        }
        renewing ??= tokens.refreshAsync({ clientId: clientId() }, discovery).finally(() => {
          renewing = undefined;
        });
        tokens = await renewing;
        keep();
      }
      return `Bearer ${tokens.accessToken}`;
    },
    async close() {
      if (discovery.revocationEndpoint) {
        await revokeAsync({ clientId: clientId(), token: tokens.refreshToken || tokens.accessToken }, discovery);
      }
    },
  };
}
