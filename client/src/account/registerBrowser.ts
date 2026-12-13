import { AdminError, type PersonalApi } from '../mail/source';
import { alone, browserId, sharedLocks } from './browserId';
import { deleteDeviceStore, deleteLegacyDeviceStore, hasDeviceStore } from './deviceStore';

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
  try {
    const [{ deviceKeys }, { user_id }] = await Promise.all([import('./deviceKeys'), api.cryptoIdentity()]);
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

const gone = (error: unknown) => error instanceof AdminError && error.refusal === 'gone';

/** A forgotten browser stays forgotten until the next explicit sign-in, then comes back as a new device. */
export async function registerBrowser(api: PersonalApi, fallback: string, signedIn = false) {
  const { id: subject } = await api.settings();
  return alone(`amana.device.keys.${subject}`, async () => {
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
      } else if (store && !signedIn) {
        // Published keys whose store is still here: no need to load the crypto SDK.
        return id;
      }
    }
    let keys = await openKeys(api, subject, id);
    try {
      if (!signedIn && registered && !secretless && (!keys || registered === keys.ed25519)) {
        return id;
      }
      let known = (await api.devices()).find((device) => device.id === id);
      if (!known && registered && !signedIn) {
        return id;
      }
      // The name the person gave this browser, kept by the device that replaces it.
      const name = known?.name ?? suggestedName(fallback);
      // Starts again as a new device, with new keys: the server refuses a forgotten ID. The one it
      // replaces, if registered, is forgotten: no one shares keys with it anymore.
      const renew = async () => {
        const replaced = known && id;
        keys?.close();
        localStorage.removeItem(marker(subject, id));
        localStorage.removeItem(secretKey(subject, id));
        deleteDeviceStore(subject, id);
        id = crypto.randomUUID();
        localStorage.setItem(`amana.device.${subject}`, id);
        registered = null;
        known = undefined;
        keys = await openKeys(api, subject, id);
        if (replaced) {
          await api.forgetDevice(replaced).catch((error) => console.warn('The replaced device stays listed', error));
        }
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
          return id;
        }
        await renew();
        await enroll();
      }
      localStorage.setItem(marker(subject, id), keys?.ed25519 ?? (registered || '1'));
      return id;
    } finally {
      keys?.close();
    }
  });
}
