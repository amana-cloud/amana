import { Platform } from 'react-native';
import { t } from '../i18n';
import { inExpoGo } from './expoGo';
import { follow, originOf, publicAddress } from './instanceAddress';
import { throughRelay } from './relay';
import { store } from './store';

/** The Amana server the app talks to, its people signing in through it. */
export interface Instance {
  /** Where Amana answers, as the person opens it in a browser: `/api`, `/jmap` and `/timu` under it. */
  origin: string;
  /** Where Timu answers, when the server says it is elsewhere than under `origin` (`timuUrl`). */
  timu?: string;
}

const INSTANCE_KEY = 'amana-instance';

let current: Instance | null = null;

/**
 * Whether the person tells the app which server to use: an installed app does, the web app and
 * Expo Go are served by theirs already.
 */
export const choosesInstance = Platform.OS !== 'web' && !inExpoGo;

/** The server chosen, once loaded or chosen; null before, and on the web and in Expo Go. */
export const instance = () => current;

/** The server of the account in use: its own, or none on the web and in Expo Go. */
export function setInstance(chosen: Instance | null) {
  current = chosen;
}

/** The server chosen at an earlier launch, before there were several accounts, if any. */
export async function loadInstance() {
  try {
    const kept = JSON.parse((await store.get(INSTANCE_KEY)) ?? 'null');
    current = isInstance(kept) ? kept : null;
  } catch {
    current = null;
  }
  return current;
}

/**
 * The address typed, as an origin: `https://` when no scheme is given, without the trailing slash.
 * Throws when it can't be one.
 */
export function instanceOrigin(address: string) {
  const origin = originOf(address);
  if (!origin) {
    throw new Error(t.instanceInvalid);
  }
  return origin;
}

/** How long the public address a server gives is tried: the address typed works meanwhile. */
const PUBLIC_WAIT_MS = 3000;

type Described = { signIn?: { version?: unknown }; publicUrl?: unknown; timuUrl?: unknown };

/** What the server at `origin` says of itself; null when it does not answer as Amana. */
async function describe(origin: string, waitMs?: number): Promise<Described | null> {
  const res = await fetch(throughRelay(`${origin}/api/instance`), {
    headers: { accept: 'application/json' },
    ...(waitMs && { signal: AbortSignal.timeout(waitMs) }),
  });
  return res.ok ? await res.json().catch(() => null) : null;
}

/**
 * Asks the server at this address how to sign in to it, and keeps it as the app's server. A server
 * that says Amana is opened at another address, such as the sync service on its own port behind
 * the proxy, is left for that one, where every route and TLS are, when the same Amana answers there.
 */
export async function connectInstance(address: string): Promise<Instance> {
  const typed = instanceOrigin(address);
  let described: Described | null;
  try {
    described = await describe(typed);
  } catch {
    throw new Error(t.instanceUnreachable);
  }
  if (!described || typeof described !== 'object') {
    throw new Error(t.instanceNotAmana);
  }
  const { origin, described: there } = await follow(typed, described, (at) => describe(at, PUBLIC_WAIT_MS));
  // The app signs in through the sync service alone (auth.ts).
  if (there.signIn?.version !== 1) {
    throw new Error(t.noSignIn);
  }
  const timu = publicAddress(there.timuUrl);
  const chosen: Instance = timu ? { origin, timu } : { origin };
  current = chosen;
  return chosen;
}

/** The address as shown to the person: no scheme. */
export const instanceHost = (chosen: Instance) => chosen.origin.replace(/^https?:\/\//, '');

function isInstance(value: unknown): value is Instance {
  const v = value as Instance | null;
  const address = (a: unknown) => typeof a === 'string' && /^https?:\/\//.test(a);
  return address(v?.origin) && (v?.timu === undefined || address(v.timu));
}
