import { AdminError, AuthError, ForbiddenError, type PersonalApi } from '../mail/source';
import { alone, browserId, sharedLocks } from './browserId';
import { accept, open, readiness, seal } from './conversationKeys';
import { answer, keysCame } from './deviceCommands';
import type { DeviceCalls, DeviceKeys, DeviceSync } from './deviceKeys';
import { deleteDeviceStore, deleteLegacyDeviceStore, hasDeviceStore } from './deviceStore';
import { createIdentity, identityState, recoverIdentity, resetIdentity } from './identity';

function suggestedName(fallback: string) {
  const agent = navigator.userAgent;
  const browsers: [RegExp, string][] = [
    [/Edg(?:A|iOS)?\//, 'Edge'],
    [/Firefox\/|FxiOS\//, 'Firefox'],
    [/CriOS\/|Chrome\//, 'Chrome'],
    [/Safari\//, 'Safari'],
  ];
  const platforms: [RegExp, string][] = [
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Android/, 'Android'],
    [/Windows/, 'Windows'],
    [/CrOS/, 'ChromeOS'],
    [/Macintosh/, 'Mac'],
    [/Linux/, 'Linux'],
  ];
  const browser = browsers.find(([pattern]) => pattern.test(agent))?.[1] ?? fallback;
  const platform = platforms.find(([pattern]) => pattern.test(agent))?.[1];
  return platform ? `${browser} · ${platform}` : browser;
}

/**
 * Null when the crypto SDK cannot run here: the browser is then registered without keys. So it is
 * when the tabs cannot take turns: the SDK's store has one writer at a time.
 */
async function openKeys(api: PersonalApi, subject: string, id: string) {
  if (!sharedLocks()) {
    return null;
  }
  // The server unreachable is no reason to go without keys: the caller tries again.
  const { user_id } = await api.cryptoIdentity();
  try {
    const { deviceKeys } = await import('./deviceKeys');
    return await deviceKeys(subject, id, user_id);
  } catch (error) {
    console.warn('Device keys are unavailable', error);
    return null;
  }
}

/** The fingerprint this browser last published under an ID, or '1' when registered without keys. */
const marker = (subject: string, id: string) => `amana.device.v2.${subject}.${id}`;

/** The secret the server gave this browser when it registered it: the device acts as itself with it. */
const secretKey = (subject: string, id: string) => `amana.device.secret.${subject}.${id}`;

/** The devices this browser replaced, to forget until the registry has: they keep keys no one has. */
const replacedKey = (subject: string) => `amana.device.replaced.${subject}`;

function replaced(subject: string): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(replacedKey(subject)) ?? '[]');
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function setReplaced(subject: string, ids: string[]) {
  if (ids.length) {
    localStorage.setItem(replacedKey(subject), JSON.stringify(ids));
  } else {
    localStorage.removeItem(replacedKey(subject));
  }
}

/** Forgets the devices this browser replaced; those it cannot, it tries again at a later load. */
async function forgetReplaced(api: PersonalApi, subject: string) {
  for (const id of replaced(subject)) {
    try {
      await api.forgetDevice(id);
      setReplaced(
        subject,
        replaced(subject).filter((other) => other !== id),
      );
    } catch (error) {
      console.warn('The replaced device stays listed for now', error);
    }
  }
}

const gone = (error: unknown) => error instanceof AdminError && error.refusal === 'gone';

/** The session is over, or the person refused: the tab can do nothing more for the device. */
const ended = (error: unknown) => error instanceof AuthError || error instanceof ForbiddenError;

/** The lock the device's writer holds: the SDK's store has one at a time, among the app's tabs. */
const lockName = (subject: string) => `amana.device.keys.${subject}`;

/** The browser as a device of the account: its ID, and its keys, open, when it can use them. */
interface Enrolled {
  id: string;
  keys: DeviceKeys | null;
}

/**
 * Registers the browser and publishes its keys, holding the account's device lock. A forgotten
 * browser stays forgotten until the next explicit sign-in, then comes back as a new device.
 */
async function enroll(api: PersonalApi, subject: string, fallback: string, signedIn: boolean): Promise<Enrolled> {
  {
    let id = await browserId(subject);
    // Registered under the former crypto user ID: the registration stays, the keys are made again.
    const legacy = `amana.device.registered.${subject}.${id}`;
    if (localStorage.getItem(legacy) !== null) {
      localStorage.removeItem(legacy);
      deleteLegacyDeviceStore(subject, id);
      if (localStorage.getItem(marker(subject, id)) === null) {
        localStorage.setItem(marker(subject, id), '1');
      }
    }
    await forgetReplaced(api, subject);
    let registered = localStorage.getItem(marker(subject, id));
    const published = registered && registered !== '1';
    // Keys published before devices had a secret: the server no longer serves them, and the device
    // can read no message. It starts again as a new device.
    const secretless = published && localStorage.getItem(secretKey(subject, id)) === null;
    if (published && !secretless) {
      const store = await hasDeviceStore(subject, id);
      if (store === false) {
        // Its keys lost: the SDK makes others. Until the registry holds them, no fingerprint is known
        // published, and a reload does not take them for the published ones.
        registered = '1';
        localStorage.setItem(marker(subject, id), registered);
      }
    }
    let keys = await openKeys(api, subject, id);
    let kept = false;
    try {
      if (!signedIn && registered && !secretless && (!keys || registered === keys.ed25519)) {
        kept = true;
        return { id, keys };
      }
      let known = (await api.devices()).find((device) => device.id === id);
      // Forgotten: it has nothing to sync.
      if (!known && registered && !signedIn) {
        return { id, keys: null };
      }
      // The name the person gave this browser, kept by the device that replaces it.
      const name = known?.name ?? suggestedName(fallback);
      // Starts again as a new device, with new keys: the server refuses a forgotten ID. The one it
      // replaces, if registered, is forgotten: no one shares keys with it anymore.
      const renew = async () => {
        if (known) {
          setReplaced(subject, [...replaced(subject), id]);
        }
        keys?.close();
        localStorage.removeItem(marker(subject, id));
        localStorage.removeItem(secretKey(subject, id));
        localStorage.removeItem(cursorKey(subject, id));
        deleteDeviceStore(subject, id);
        id = crypto.randomUUID();
        localStorage.setItem(`amana.device.${subject}`, id);
        registered = null;
        known = undefined;
        keys = await openKeys(api, subject, id);
        await forgetReplaced(api, subject);
      };
      // A missing IndexedDB store can leave the old identifier in localStorage. Both the last published
      // fingerprint and the registry bind it to its original keys, which the registry must hold.
      if (
        secretless ||
        (keys &&
          ((published && (registered !== keys.ed25519 || (known && !known.ed25519))) ||
            (known?.ed25519 && (known.ed25519 !== keys.ed25519 || known.curve25519 !== keys.curve25519))))
      ) {
        await renew();
      }
      const enroll = async () => {
        if (known?.id !== id) {
          const secret = await api.registerDevice(id, name);
          if (secret) {
            localStorage.setItem(secretKey(subject, id), secret);
          }
        }
        if (keys) {
          const current = id;
          // Registered before devices had a secret, or its answer lost: it starts again as a new device.
          const secret = localStorage.getItem(secretKey(subject, current));
          if (!secret) {
            throw new AdminError('gone', 'This browser has no device secret');
          }
          // Sent again when an answer was lost, though the registry already has the keys: the SDK
          // sends nothing once it had them acknowledged.
          await keys.publish((upload) => api.publishDeviceKeys(current, secret, upload));
          if (known?.ed25519 !== keys.ed25519) {
            // An SDK that had its keys acknowledged sends none: the registry must hold them.
            const row = (await api.devices()).find((device) => device.id === current);
            if (row?.ed25519 !== keys.ed25519) {
              throw new AdminError('gone', "The registry does not hold this browser's keys");
            }
          }
        }
      };
      try {
        await enroll();
      } catch (error) {
        if (!gone(error)) {
          throw error;
        }
        known = (await api.devices()).find((device) => device.id === id);
        // Forgotten by another session meanwhile: it stays forgotten until the next explicit sign-in.
        if (!known && !signedIn) {
          return { id, keys: null };
        }
        await renew();
        await enroll();
      }
      localStorage.setItem(marker(subject, id), keys?.ed25519 ?? (registered || '1'));
      kept = true;
      return { id, keys };
    } finally {
      if (!kept) {
        keys?.close();
      }
    }
  }
}

/** Registers the browser and publishes its keys, then lets go of them: its ID. */
export async function registerBrowser(api: PersonalApi, fallback: string, signedIn = false) {
  const { id: subject } = await api.settings();
  return alone(lockName(subject), async () => {
    const { id, keys } = await enroll(api, subject, fallback, signedIn);
    keys?.close();
    return id;
  });
}

/**
 * Dispatched on the window once the browser is registered: what lists the account's devices reads
 * them again. Other tabs hear of it from the storage it changed (`amana.device.` keys).
 */
export const ENROLLED = 'amana:device-enrolled';

/** Set by a tab the person signed in again in: whoever leads takes it as an explicit sign-in. */
const signInKey = (subject: string) => `amana.device.signin.${subject}`;

/** The sync's position, for the device: what it read and acknowledged so far. */
const cursorKey = (subject: string, id: string) => `amana.device.since.${subject}.${id}`;

/** How long the server may hold a sync with nothing new, in ms. */
const WAIT = 30_000;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Keeps the device's keys and messages in step with the server: reads what came (messages from
 * other devices, whose devices changed, how many of its keys are left) and sends what the SDK asks
 * for (keys to publish again, devices to ask for, keys to claim, messages). Until the device is
 * forgotten or refused: then it returns; or the session is over: then it throws.
 */
/** The calls the SDK asks for, made as the device. */
function calls(api: PersonalApi, id: string, secret: string): DeviceCalls {
  return {
    upload: (body) => api.publishDeviceKeys(id, secret, body),
    query: (body) => api.queryDeviceKeys(body),
    claim: (body) => api.claimDeviceKeys(body),
    send: (type, txn, body) => api.sendToDevices(id, secret, type, txn, body),
    signatures: (body) => api.uploadSignatures(body),
  };
}

async function syncDevice(api: PersonalApi, subject: string, id: string, secret: string, keys: DeviceKeys) {
  const made = calls(api, id, secret);
  for (let failures = 0; ; ) {
    try {
      await keys.send(made);
      const since = localStorage.getItem(cursorKey(subject, id));
      // The first one at once: it starts the device off.
      const sync = (await api.syncDevice(id, secret, since, since === null ? 0 : WAIT)) as DeviceSync;
      await keys.receive(sync);
      // Kept once the SDK has what came: asking past it acknowledges it.
      localStorage.setItem(cursorKey(subject, id), sync.next_batch);
      // Keys for conversations come as messages between devices: the tabs read again what they could not.
      if (sync.to_device?.events?.length) {
        keysCame(subject);
      }
      await keys.send(made);
      failures = 0;
    } catch (error) {
      if (gone(error)) {
        return;
      }
      if (ended(error)) {
        throw error;
      }
      console.warn('Device sync failed', error);
      failures++;
      await pause(Math.min(60_000, 1_000 * 2 ** failures));
    }
  }
}

/** Something to wait for, which may have come already. */
class Signal {
  private come = false;
  private resolve?: () => void;

  give() {
    this.come = true;
    this.resolve?.();
  }

  /** Resolves once given, then waits for the next. */
  async taken() {
    if (!this.come) {
      await new Promise<void>((resolve) => {
        this.resolve = resolve;
      });
    }
    this.come = false;
    this.resolve = undefined;
  }
}

/** Tries `task` again, waiting longer each time, until it succeeds or the session is over. */
async function persist<T>(what: string, task: () => Promise<T>): Promise<T> {
  for (let failures = 1; ; failures++) {
    try {
      return await task();
    } catch (error) {
      if (ended(error)) {
        throw error;
      }
      console.warn(what, error);
      await pause(Math.min(60_000, 1_000 * 2 ** failures));
    }
  }
}

/**
 * The browser as a device of the account, for as long as the tab lives and its session lasts: the
 * tab that holds the account's device lock registers the browser and keeps its keys and messages in
 * step; the others wait, and one takes over when it closes or its session ends. Where tabs cannot
 * take turns, the browser is registered without keys.
 */
export async function runDevice(api: PersonalApi, fallback: string, signedIn = false) {
  const { id: subject } = await persist('Account unavailable', () => api.settings());
  if (signedIn) {
    localStorage.setItem(signInKey(subject), Date.now().toString());
  }
  if (!sharedLocks()) {
    await registerBrowser(api, fallback, signedIn);
    return;
  }
  await navigator.locks.request(lockName(subject), async () => {
    // A sign-in in another tab before the device is forgotten or refused changes nothing: it is let
    // go. Once it is, a sign-in brings it back.
    let busy = true;
    const signedInAgain = new Signal();
    const heard = (event: StorageEvent) => {
      if (event.key !== signInKey(subject) || !event.newValue) {
        return;
      }
      if (busy) {
        localStorage.removeItem(signInKey(subject));
      } else {
        signedInAgain.give();
      }
    };
    window.addEventListener('storage', heard);
    try {
      for (;;) {
        const asked = localStorage.getItem(signInKey(subject)) !== null;
        const { id, keys } = await persist('Device registration failed', () => enroll(api, subject, fallback, asked));
        if (asked) {
          localStorage.removeItem(signInKey(subject));
        }
        window.dispatchEvent(new Event(ENROLLED));
        const secret = localStorage.getItem(secretKey(subject, id));
        if (keys && secret) {
          // What the other tabs ask of the device, answered while this one keeps it.
          const { user_id: userId } = await persist('Account unavailable', () => api.cryptoIdentity());
          const device = { api, id, secret, keys, userId };
          const stop = answer(subject, (command) => {
            switch (command.kind) {
              case 'identity':
                return identityState(device);
              case 'createIdentity':
                return createIdentity(device, Uint8Array.from(command.recoveryKey));
              case 'recoverIdentity':
                return recoverIdentity(device, Uint8Array.from(command.recoveryKey));
              case 'resetIdentity':
                return resetIdentity(device, Uint8Array.from(command.recoveryKey), command.password);
              case 'seal':
                return seal(
                  keys,
                  userId,
                  calls(api, id, secret),
                  command.conversation,
                  command.members,
                  command.content,
                );
              case 'open':
                return open(keys, userId, calls(api, id, secret), command.conversation, command.messages);
              case 'acceptIdentity':
                return accept(keys, userId, command.subject);
              case 'readiness':
                return readiness(keys, userId, calls(api, id, secret), command.members);
            }
          });
          try {
            await syncDevice(api, subject, id, secret, keys);
          } finally {
            stop();
            keys.close();
          }
        } else {
          keys?.close();
        }
        // Forgotten, refused, or without keys: nothing until the person signs in again. A sign-in
        // from before is no reason.
        localStorage.removeItem(signInKey(subject));
        busy = false;
        await signedInAgain.taken();
        busy = true;
      }
    } catch (error) {
      // The session is over: another tab, signed in again, takes over.
      if (!ended(error)) {
        throw error;
      }
    } finally {
      window.removeEventListener('storage', heard);
    }
  });
}
