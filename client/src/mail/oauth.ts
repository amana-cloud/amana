import { AuthError } from './source';

/**
 * OpenID Connect sign-in with the identity provider (issuerd): authorization
 * code + PKCE (RFC 7636) for a public client declared in the realm. The
 * password only ever goes to the provider's sign-in page; the app keeps a
 * refresh token and holds the access token in memory. Signing out revokes the
 * refresh token and ends the provider's session too (RP-initiated logout), so
 * the next sign-in asks for the password again.
 * The mail server accepts the provider's access tokens as bearer tokens.
 *
 * Configuration comes from the sync service's /api/instance endpoint. Optionally,
 * VITE_OIDC_ACCOUNT_URL links to the provider's
 * account page). The provider must allow this app's origin (CORS).
 */

let clientId: string | null = null;
/**
 * The mail server's scopes come on top of the usual ones: it refuses a token without them
 * (urn:ietf:params:oauth:scope:mail covers mail, sending and filters).
 */
const SCOPE = [
  'openid profile email offline_access',
  'urn:ietf:params:oauth:scope:mail',
  'urn:ietf:params:oauth:scope:calendars',
  'urn:ietf:params:oauth:scope:contacts',
].join(' ');
/** The provider's page where people manage their own account, if configured. */
export const ACCOUNT_URL = import.meta.env.VITE_OIDC_ACCOUNT_URL || null;
/** Realm role of the organization's administrators (see config/issuerd/provision.yaml). */
const ADMIN_ROLE = 'amana-admin';
const STORAGE_KEY = 'amana-oidc';
const PENDING_KEY = 'amana-oidc-pending';
/** Held by the tab using the refresh token (Web Locks): one tab at a time, among the app's. */
const TOKEN_LOCK = 'amana-oidc-refresh';

/**
 * Runs `task` alone among the app's tabs. The provider rotates refresh tokens: two tabs renewing
 * with the same one at once, the second would be refused and signed out.
 */
const alone = <T>(task: () => Promise<T>): Promise<T> =>
  typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request(TOKEN_LOCK, task) : task();

interface Metadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
  revocation_endpoint?: string;
  end_session_endpoint?: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
}

/** Kept between visits: the refresh token, and which provider issued it. */
interface Stored {
  issuer: string;
  refreshToken: string;
}

const redirectUri = () => `${location.origin}/`;

function read<T>(storage: Storage, key: string): T | null {
  try {
    return JSON.parse(storage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

function write(storage: Storage, key: string, value: unknown) {
  try {
    if (value === null) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(value));
    }
  } catch {
    // Storage unavailable: the user signs in again next time.
  }
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

const randomString = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

async function challengeOf(verifier: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

let metadata: Promise<Metadata> | null = null;

function discover(): Promise<Metadata> {
  metadata ??= fetch('/api/instance')
    .then((res) => {
      if (!res.ok) {
        throw new Error(`Sign-in configuration: ${res.status}`);
      }
      return res.json();
    })
    .then(async ({ issuer, clientId: configuredClientId }: { issuer: string; clientId: string }) => {
      if (!issuer || !configuredClientId) {
        throw new Error('Sync returned incomplete sign-in configuration');
      }
      clientId = configuredClientId;
      const res = await fetch(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
      if (!res.ok) {
        throw new Error(`OIDC discovery: ${res.status}`);
      }
      return res.json() as Promise<Metadata>;
    })
    .catch((error) => {
      // Not kept: the provider may just be starting, the next call tries again.
      metadata = null;
      throw error;
    });
  return metadata;
}

async function token(params: Record<string, string>): Promise<TokenResponse> {
  const { token_endpoint } = await discover();
  const res = await fetch(token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId ?? '', ...params }),
  });
  if (res.status === 400 || res.status === 401) {
    throw new AuthError();
  }
  if (!res.ok) {
    throw new Error(`OIDC token: ${res.status}`);
  }
  return res.json();
}

/** Leaves the app for the provider's sign-in page, shown in the app's language. */
export async function startSignIn(lang: string): Promise<void> {
  const { authorization_endpoint } = await discover();
  const verifier = randomString();
  const state = randomString();
  // Back where the person was, such as the administration, once signed in.
  write(sessionStorage, PENDING_KEY, {
    verifier,
    state,
    returnTo: location.pathname + location.search + location.hash,
  });

  const url = new URL(authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId ?? '',
    redirect_uri: redirectUri(),
    scope: SCOPE,
    state,
    code_challenge: await challengeOf(verifier),
    code_challenge_method: 'S256',
    ui_locales: lang,
  }).toString();
  location.assign(url);
}

/** Access token holder: refreshes it when expired, or when the server says so. */
export interface Session {
  authorization(): Promise<string>;
  /** Called after a 401: gets a new access token, or throws AuthError. */
  renew(): Promise<void>;
  /** Claims about the signed-in person, read from the provider's userinfo endpoint. */
  userInfo(): Promise<UserInfo>;
  /**
   * Revokes the refresh token. With `endSession`, then leaves for the provider's
   * logout, which ends its own session and comes back to the app signed out.
   */
  signOut(options?: { endSession?: boolean }): Promise<void>;
}

/** The userinfo claims the app reads; the sync service adds roles and groups to them. */
interface UserInfo {
  admin: boolean;
}

function createSession(issuer: string, initial: TokenResponse): Session {
  let access = initial.access_token;
  let refreshToken = initial.refresh_token;
  /** Tells the provider's logout which session to end, without asking. */
  let idToken = initial.id_token;
  let expiresAt = Date.now() + (initial.expires_in ?? 300) * 1000;
  let renewing: Promise<void> | null = null;

  const remember = () =>
    write(localStorage, STORAGE_KEY, refreshToken ? ({ issuer, refreshToken } satisfies Stored) : null);
  remember();

  const renew = () => {
    renewing ??= alone(async () => {
      // Another tab may have renewed meanwhile: the one it kept replaced ours, no longer valid.
      const stored = read<Stored>(localStorage, STORAGE_KEY);
      if (stored?.issuer === issuer && stored.refreshToken) {
        refreshToken = stored.refreshToken;
      }
      if (!refreshToken) {
        throw new AuthError();
      }
      const next = await token({ grant_type: 'refresh_token', refresh_token: refreshToken });
      access = next.access_token;
      refreshToken = next.refresh_token ?? refreshToken;
      idToken = next.id_token ?? idToken;
      expiresAt = Date.now() + (next.expires_in ?? 300) * 1000;
      remember();
    }).finally(() => {
      renewing = null;
    });
    return renewing;
  };

  const authorization = async () => {
    // Some margin: a token about to expire is renewed first.
    if (Date.now() > expiresAt - 30_000) {
      await renew();
    }
    return `Bearer ${access}`;
  };

  return {
    authorization,
    renew,
    async userInfo() {
      const { userinfo_endpoint } = await discover();
      if (!userinfo_endpoint) {
        throw new Error('OIDC discovery: no userinfo endpoint');
      }
      const get = async () => fetch(userinfo_endpoint, { headers: { authorization: await authorization() } });
      let res = await get();
      if (res.status === 401) {
        await renew();
        res = await get();
      }
      if (!res.ok) {
        throw new Error(`OIDC userinfo: ${res.status}`);
      }
      const claims = (await res.json()) as { realm_access?: { roles?: string[] } };
      return { admin: claims.realm_access?.roles?.includes(ADMIN_ROLE) ?? false };
    },
    async signOut({ endSession = false } = {}) {
      write(localStorage, STORAGE_KEY, null);
      let endSessionEndpoint: string | undefined;
      try {
        const { revocation_endpoint, end_session_endpoint } = await discover();
        endSessionEndpoint = end_session_endpoint;
        if (revocation_endpoint && refreshToken) {
          await fetch(revocation_endpoint, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              token: refreshToken,
              token_type_hint: 'refresh_token',
              client_id: clientId ?? '',
            }),
          });
        }
      } catch {
        // Signed out locally anyway; the token expires on its own.
      }
      if (!endSession || !endSessionEndpoint) {
        return;
      }
      const url = new URL(endSessionEndpoint);
      url.search = new URLSearchParams({
        client_id: clientId ?? '',
        post_logout_redirect_uri: redirectUri(),
        ...(idToken && { id_token_hint: idToken }),
      }).toString();
      location.assign(url);
    },
  };
}

/** Back from the sign-in page (`?code=…&state=…`): exchanges the code. Null when not a callback. */
export async function completeSignIn(): Promise<Session | null> {
  const params = new URLSearchParams(location.search);
  if (!params.has('code') && !params.has('error')) {
    return null;
  }

  const pending = read<{ verifier: string; state: string; returnTo?: string }>(sessionStorage, PENDING_KEY);
  write(sessionStorage, PENDING_KEY, null);
  // Only a path of this app: never another origin.
  const returnTo = pending?.returnTo?.startsWith('/') && !pending.returnTo.startsWith('//') ? pending.returnTo : '/';
  history.replaceState(null, '', returnTo);
  const code = params.get('code');
  if (!code || !pending || params.get('state') !== pending.state) {
    console.warn(
      'Sign-in refused',
      JSON.stringify({ error: params.get('error'), description: params.get('error_description') }),
    );
    throw new AuthError();
  }

  const { issuer } = await discover();
  const tokens = await token({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(),
    code_verifier: pending.verifier,
  });
  return createSession(issuer, tokens);
}

/** Session from a refresh token kept by a previous sign-in, if still valid. */
export async function resumeSession(): Promise<Session | null> {
  const stored = read<Stored>(localStorage, STORAGE_KEY);
  if (!stored) {
    return null;
  }
  const { issuer } = await discover();
  // Issued by another provider (configuration changed): sign in again.
  if (stored.issuer !== issuer) {
    write(localStorage, STORAGE_KEY, null);
    return null;
  }
  return alone(async () => {
    // Read again once alone: another tab opening at the same time may have renewed it.
    const current = read<Stored>(localStorage, STORAGE_KEY);
    if (!current || current.issuer !== issuer) {
      return null;
    }
    try {
      const tokens = await token({ grant_type: 'refresh_token', refresh_token: current.refreshToken });
      return createSession(issuer, { ...tokens, refresh_token: tokens.refresh_token ?? current.refreshToken });
    } catch (error) {
      // Refused: signed out, unless another tab renewed it meanwhile (a browser without Web Locks).
      if (
        error instanceof AuthError &&
        read<Stored>(localStorage, STORAGE_KEY)?.refreshToken === current.refreshToken
      ) {
        write(localStorage, STORAGE_KEY, null);
      }
      throw error;
    }
  });
}
