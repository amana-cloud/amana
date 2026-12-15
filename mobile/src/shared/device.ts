import { AppState, Platform } from 'react-native';
import type { SavedAccount } from './accounts';
import type { Session } from './auth';
import { inExpoGo } from './expoGo';
import { store } from './store';

/**
 * This phone as a device of each account, as the web client's browser and the desktop app's
 * computer are one: registered with the server, its keys (Olm, made by the encryption the native
 * clients share, crates/client-crypto) published and kept in the app's folder, encrypted, its
 * secret in the phone's keychain or keystore, and kept in step with the server while the app is in
 * front. What end-to-end encryption needs before anything is encrypted.
 */

type Crypto = typeof import('amana-crypto');

/** Whether this app encrypts: the installed app alone, the native module being there. */
export const encryptsHere = Platform.OS !== 'web' && !inExpoGo;

let loaded: Crypto | null | undefined;
/** The native module, loaded when first needed: never on the web or in Expo Go. */
function crypto(): Crypto | null {
  if (loaded === undefined) {
    loaded = encryptsHere ? (require('amana-crypto') as Crypto) : null;
  }
  return loaded;
}

/** How long the server holds a sync, waiting for something, in ms. */
const WAIT_MS = 30_000;
/** The longest wait before syncing again after failures, in ms. */
const MOST_DELAY_MS = 60_000;

/** Where the keychain keeps an account's device. */
const keptKey = (account: SavedAccount) => `amana-device-${account.id}`;

/** How the person's devices page names this phone, the first time. */
function deviceName() {
  const model = (Platform.constants as { Model?: string }).Model;
  return `Amana · ${model || (Platform.OS === 'ios' ? 'iPhone' : 'Android')}`;
}

/** The app's own folder, where each device's keys are kept: a path, not an address. */
function folder() {
  const { Paths } = require('expo-file-system') as typeof import('expo-file-system');
  return decodeURIComponent(Paths.document.uri.replace(/^file:\/\//, '')).replace(/\/$/, '');
}

type Device = import('amana-crypto').AccountDeviceLike;

/** The devices open, by account. */
const open = new Map<string, Device>();
/** The accounts whose device is being kept in step: one sync at a time for each. */
const kept = new Map<string, () => void>();

/** Who hears that a device opened or closed. */
const watchers = new Set<() => void>();
function opened(account: SavedAccount, device: Device | null) {
  if (device) {
    open.set(account.id, device);
  } else {
    open.delete(account.id);
  }
  for (const watcher of watchers) {
    watcher();
  }
}

/** The account's device on this phone, once open. */
export const deviceOf = (account: SavedAccount) => open.get(account.id) ?? null;

/** Calls `watcher` each time a device opens or closes; returns how to stop. */
export function watchDevices(watcher: () => void) {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

/** The session's access token, without its scheme, as the native module takes it. */
const tokenOf = async (session: Session) => (await session.authorization()).replace(/^Bearer /, '');

/**
 * Registers this phone as a device of `account`, or finds it registered, and keeps it in step
 * with the server while the app is in front; `signedIn` when the person just signed in, which
 * brings back a device they forgot from elsewhere. Returns how to stop.
 */
export function keepDevice(account: SavedAccount, session: Session, signedIn: boolean): () => void {
  const native = crypto();
  const origin = account.instance?.origin;
  if (!native || !origin || !account.email) {
    return () => undefined;
  }
  // Already kept in step: drawn anew (another theme), the app asks again.
  const running = kept.get(account.id);
  if (running) {
    return running;
  }
  let stopped = false;
  const stop = () => {
    stopped = true;
    kept.delete(account.id);
  };
  kept.set(account.id, stop);
  const token = () => tokenOf(session);
  const is = (error: unknown, tag: string) => native.CryptoError.instanceOf(error) && error.tag === tag;
  void (async () => {
    let device = open.get(account.id);
    if (!device) {
      const secrets = (await store.get(keptKey(account)).catch(() => null)) ?? undefined;
      const enrolling = await native
        .enroll(origin, account.email, folder(), await token(), deviceName(), signedIn, secrets)
        .catch((error) => {
          console.warn('device: not enrolled', String(error));
          return null;
        });
      if (!enrolling) {
        return;
      }
      if (enrolling.keptChanged) {
        await (enrolling.kept === undefined
          ? store.remove(keptKey(account))
          : store.set(keptKey(account), enrolling.kept)
        ).catch(() => undefined);
      }
      if (enrolling.enrollment.tag !== native.Enrollment_Tags.Open) {
        // Forgotten from another device, or kept by another process of the app.
        return;
      }
      device = enrolling.enrollment.inner.device;
      opened(account, device);
    }
    let failures = 0;
    while (!stopped) {
      if (AppState.currentState !== 'active') {
        await new Promise((resume) => setTimeout(resume, 1000));
        continue;
      }
      try {
        await device.step(await token(), WAIT_MS);
        failures = 0;
      } catch (error) {
        if (is(error, native.CryptoError_Tags.SessionOver) || is(error, native.CryptoError_Tags.Forgotten)) {
          opened(account, null);
          stop();
          return;
        }
        failures += 1;
        await new Promise((resume) => setTimeout(resume, Math.min(MOST_DELAY_MS, 1000 * 2 ** failures)));
      }
    }
  })();
  return stop;
}

/** The account's identity, as the server and this phone's device have it. */
export type IdentityState = import('amana-crypto').IdentityState;

/** A new recovery key, shown once to the person: its text, and the key itself to use. */
export type RecoveryKey = import('amana-crypto').RecoveryKeyLike;

/** Why something asked of the identity was not done, as the person is told. */
export type Refusal =
  | 'otherKey'
  | 'notAKey'
  | 'storageElsewhere'
  | 'notStored'
  | 'wrongPassword'
  | 'noPassword'
  | 'tooMany'
  | 'failed';

/** A new recovery key, made on this phone. */
export function newRecoveryKey(): RecoveryKey {
  const native = crypto();
  if (!native) {
    throw new Error('no encryption here');
  }
  return new native.RecoveryKey();
}

/**
 * Asks the account's identity something through this phone's device: what it is now, or a change
 * to it. Refused, says why, as the person is told.
 */
export async function askIdentity(
  account: SavedAccount,
  session: Session,
  ask: (device: Device, token: string) => Promise<IdentityState>,
): Promise<IdentityState> {
  const native = crypto();
  const device = deviceOf(account);
  if (!native || !device) {
    throw 'failed' satisfies Refusal;
  }
  try {
    return await ask(device, await tokenOf(session));
  } catch (error) {
    const tags = native.IdentityError_Tags;
    const said: Partial<Record<string, Refusal>> = {
      [tags.OtherKey]: 'otherKey',
      [tags.NotAKey]: 'notAKey',
      [tags.StorageElsewhere]: 'storageElsewhere',
      [tags.NotStored]: 'notStored',
      [tags.WrongPassword]: 'wrongPassword',
      [tags.NoPassword]: 'noPassword',
      [tags.TooMany]: 'tooMany',
    };
    if (!native.IdentityError.instanceOf(error)) {
      console.warn('identity:', String(error));
    }
    throw (native.IdentityError.instanceOf(error) && said[error.tag]) || ('failed' satisfies Refusal);
  }
}
