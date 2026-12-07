import type { PersonalApi } from '../mail/source';
import { browserId } from './browserId';
import { deleteDeviceStore, hasDeviceStore } from './deviceStore';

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
async function loadKeys(subject: string, id: string) {
  try {
    const { deviceKeys } = await import('./deviceKeys');
    return await deviceKeys(subject, id);
  } catch (error) {
    console.warn('Device keys are unavailable', error);
    return null;
  }
}

/** A forgotten browser stays forgotten until the next explicit sign-in. */
export async function registerBrowser(api: PersonalApi, fallback: string, signedIn = false) {
  const { id: subject } = await api.settings();
  return navigator.locks.request(`amana.device.keys.${subject}`, async () => {
    let id = await browserId(subject);
    const marker = (id: string) => `amana.device.registered.${subject}.${id}`;
    const registered = localStorage.getItem(marker(id));
    const published = registered && registered !== '1';
    // Published keys whose store is still here: no need to load the crypto SDK.
    if (!signedIn && published && (await hasDeviceStore(subject, id))) {
      return id;
    }
    let keys = await loadKeys(subject, id);
    if (!signedIn && registered && (!keys || registered === keys.ed25519)) {
      return id;
    }
    const rows = await api.devices();
    const known = rows.find((device) => device.id === id);
    if (!known && registered && !signedIn) {
      return id;
    }
    // A missing IndexedDB store can leave the old identifier in localStorage.
    // Both the last published fingerprint and the registry bind it to its original keys.
    let rotated = false;
    if (
      keys &&
      ((published && registered !== keys.ed25519) ||
        (known?.ed25519 && (known.ed25519 !== keys.ed25519 || known.curve25519 !== keys.curve25519)))
    ) {
      const previous = id;
      id = crypto.randomUUID();
      rotated = true;
      localStorage.setItem(`amana.device.${subject}`, id);
      // The keys just opened under the old identifier match nothing published.
      localStorage.removeItem(marker(previous));
      deleteDeviceStore(subject, previous);
      keys = await loadKeys(subject, id);
    }
    if (known?.id !== id) {
      await api.registerDevice(id, suggestedName(fallback));
    }
    if (keys && (known?.id !== id || !known.ed25519)) {
      await api.publishDeviceKeys(id, keys);
    }
    localStorage.setItem(marker(id), keys?.ed25519 ?? ((!rotated && registered) || '1'));
    return id;
  });
}
