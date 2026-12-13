import { AdminError, type PersonalApi } from '../mail/source';
import { browserId } from './browserId';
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

/** Null when the crypto SDK cannot run here: the browser is then registered without keys. */
async function openKeys(api: PersonalApi, subject: string, id: string) {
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

/** A forgotten browser stays forgotten until the next explicit sign-in, then comes back as a new device. */
export async function registerBrowser(api: PersonalApi, fallback: string, signedIn = false) {
  const { id: subject } = await api.settings();
  return navigator.locks.request(`amana.device.keys.${subject}`, async () => {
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
    // Published keys whose store is still here: no need to load the crypto SDK.
    if (!signedIn && published && !secretless && (await hasDeviceStore(subject, id))) {
      return id;
    }
    let keys = await openKeys(api, subject, id);
    try {
      if (!signedIn && registered && !secretless && (!keys || registered === keys.ed25519)) {
        return id;
      }
      const rows = await api.devices();
      let known = rows.find((device) => device.id === id);
      if (!known && registered && !signedIn) {
        return id;
      }
      // Starts again as a new device, with new keys: the server refuses a forgotten ID.
      const renew = async () => {
        keys?.close();
        localStorage.removeItem(marker(subject, id));
        localStorage.removeItem(secretKey(subject, id));
        deleteDeviceStore(subject, id);
        id = crypto.randomUUID();
        localStorage.setItem(`amana.device.${subject}`, id);
        registered = null;
        known = undefined;
        keys = await openKeys(api, subject, id);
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
          const secret = await api.registerDevice(id, suggestedName(fallback));
          if (secret) {
            localStorage.setItem(secretKey(subject, id), secret);
          }
        }
        if (keys && (known?.id !== id || !known.ed25519)) {
          const current = id;
          // Registered before devices had a secret, or its answer lost: it starts again as a new device.
          const secret = localStorage.getItem(secretKey(subject, current));
          if (!secret) {
            throw new AdminError('gone', 'This browser has no device secret');
          }
          await keys.publish((upload) => api.publishDeviceKeys(current, secret, upload));
        }
      };
      try {
        await enroll();
      } catch (error) {
        if (!(error instanceof AdminError && error.refusal === 'gone')) {
          throw error;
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
