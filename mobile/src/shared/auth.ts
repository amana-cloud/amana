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
import { deviceEndpoints } from './expoGo';
import { store } from './store';

WebBrowser.maybeCompleteAuthSession();

const issuer = process.env.EXPO_PUBLIC_OIDC_ISSUER || 'http://issuerd.localhost:8080/realms/amana';
const clientId = process.env.EXPO_PUBLIC_OIDC_CLIENT_ID || 'amana-web';

/** Where the session is kept between launches, and a mark left by signing out. */
const SESSION_KEY = 'amana-session';
const SIGNED_OUT_KEY = 'amana-signed-out';

/** How the session was opened: in the browser (OIDC) or with a code typed on a computer (Expo Go). */
export type Origin = 'browser' | 'device';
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
  const discovery = await fetchDiscoveryAsync(issuer);
  if (!discovery.authorizationEndpoint || !discovery.tokenEndpoint || discovery.discoveryDocument?.issuer !== issuer) {
    throw new Error(t.badSignInConfig);
  }
  const redirectUri = Platform.OS === 'web' ? `${location.origin}/` : 'amana://auth';
  // Signed in at the provider already, the person isn't asked again; after signing out here, they
  // are, so that another account can sign in.
  const signedOut = (await store.get(SIGNED_OUT_KEY)) !== null;
  const request = new AuthRequest({
    clientId,
    redirectUri,
    // offline_access: a refresh token that outlives the provider's own session, kept between launches.
    scopes: ['openid', 'profile', 'email', 'offline_access'],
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
        clientId,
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

/** The endpoints a kept session is renewed and revoked at, found again on each launch. */
async function endpoints(origin: Origin): Promise<Endpoints> {
  if (origin === 'device') {
    return deviceEndpoints();
  }
  const discovery = await fetchDiscoveryAsync(issuer);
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
    stored = JSON.parse((await store.get(SESSION_KEY)) ?? 'null');
  } catch {
    stored = null as unknown as Stored;
  }
  if (!stored?.refreshToken || stored.issuer !== issuer) {
    if (stored) {
      await store.remove(SESSION_KEY);
    }
    return null;
  }
  const discovery = await endpoints(stored.origin);
  try {
    const kept = new TokenResponse({ accessToken: '', refreshToken: stored.refreshToken, issuedAt: 0, expiresIn: 0 });
    return createSession(await kept.refreshAsync({ clientId }, discovery), discovery, stored.origin);
  } catch (e) {
    if (!(e instanceof TokenError)) {
      throw e;
    }
    await store.remove(SESSION_KEY);
    return null;
  }
}

/** Signed in again: the next sign-in after this one needn't ask for credentials. */
export const signedIn = () => store.remove(SIGNED_OUT_KEY);

/** Forgets the kept session, and asks for credentials at the next sign-in. */
export async function forgetSession() {
  await store.remove(SESSION_KEY);
  await store.set(SIGNED_OUT_KEY, '1');
}

export function createSession(tokens: TokenResponse, discovery: Endpoints, origin: Origin): Session {
  let renewing: Promise<TokenResponse> | undefined;
  /** Keeps the refresh token for the next launch; a provider may hand out a new one at each renewal. */
  const keep = () => {
    if (!tokens.refreshToken) {
      return;
    }
    const stored: Stored = { issuer, origin, refreshToken: tokens.refreshToken };
    void store.set(SESSION_KEY, JSON.stringify(stored)).catch(() => undefined);
  };
  keep();
  return {
    async authorization() {
      if (!TokenResponse.isTokenFresh(tokens, 20)) {
        if (!tokens.refreshToken) {
          throw new Error(t.sessionExpired);
        }
        renewing ??= tokens.refreshAsync({ clientId }, discovery).finally(() => {
          renewing = undefined;
        });
        tokens = await renewing;
        keep();
      }
      return `Bearer ${tokens.accessToken}`;
    },
    async close() {
      if (discovery.revocationEndpoint) {
        await revokeAsync({ clientId, token: tokens.refreshToken || tokens.accessToken }, discovery);
      }
    },
  };
}
