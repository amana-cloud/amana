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
 * code typed on a computer (Expo Go).
 */
export type Origin = 'browser' | 'password' | 'device' | 'relay';
type Stored = { issuer: string; origin: Origin; refreshToken: string };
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
  if (!stored?.refreshToken || stored.issuer !== issuer()) {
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
