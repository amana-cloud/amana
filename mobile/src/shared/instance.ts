import { Platform } from 'react-native';
import { t } from '../i18n';
import { inExpoGo } from './expoGo';
import { throughRelay } from './relay';
import { store } from './store';

/** The Amana server the app talks to, and where its people sign in, as it describes itself. */
export interface Instance {
  /** Where Amana answers, as the person opens it in a browser: `/api`, `/jmap` and `/timu` under it. */
  origin: string;
  issuer: string;
  clientId: string;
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
  const typed = address.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
  const parts = /^(https?):\/\/([^/?#\s@]+)(\/[^?#\s]*)?$/i.exec(withScheme);
  if (!parts) {
    throw new Error(t.instanceInvalid);
  }
  const [, scheme, host, path = ''] = parts;
  return `${scheme.toLowerCase()}://${host.toLowerCase()}${path.replace(/\/+$/, '')}`;
}

/** Asks the server at this address how to sign in to it, and keeps it as the app's server. */
export async function connectInstance(address: string): Promise<Instance> {
  const origin = instanceOrigin(address);
  let res: Response;
  try {
    res = await fetch(throughRelay(`${origin}/api/instance`), { headers: { accept: 'application/json' } });
  } catch {
    throw new Error(t.instanceUnreachable);
  }
  const described = res.ok ? await res.json().catch(() => null) : null;
  const chosen = { origin, issuer: described?.issuer, clientId: described?.clientId };
  if (!isInstance(chosen)) {
    throw new Error(t.instanceNotAmana);
  }
  current = chosen;
  return chosen;
}

/** The address as shown to the person: no scheme. */
export const instanceHost = (chosen: Instance) => chosen.origin.replace(/^https?:\/\//, '');

function isInstance(value: unknown): value is Instance {
  const v = value as Instance | null;
  return (
    typeof v?.origin === 'string' &&
    typeof v.issuer === 'string' &&
    /^https?:\/\//.test(v.issuer) &&
    typeof v.clientId === 'string' &&
    v.clientId !== ''
  );
}
