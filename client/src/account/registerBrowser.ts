import type { PersonalApi } from '../mail/source';
import { browserId } from './browserId';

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

/** A forgotten browser stays forgotten until the next explicit sign-in. */
export async function registerBrowser(api: PersonalApi, fallback: string, signedIn = false) {
  const { id: subject } = await api.settings();
  return navigator.locks.request(`amana.device.keys.${subject}`, async () => {
    let id = await browserId(subject);
    const marker = () => `amana.device.registered.${subject}.${id}`;
    const registered = localStorage.getItem(marker());
    const { deviceKeys } = await import('./deviceKeys');
    let keys = await deviceKeys(subject, id);
    if (!signedIn && registered === keys.ed25519) {
      return id;
    }
    const rows = await api.devices();
    const known = rows.find((device) => device.id === id);
    if (!known && registered && !signedIn) {
      return id;
    }
    // A missing IndexedDB store can leave the old identifier in localStorage.
    // Both the last published fingerprint and the registry bind it to its original keys.
    if (
      (registered && registered !== '1' && registered !== keys.ed25519) ||
      (known?.ed25519 && (known.ed25519 !== keys.ed25519 || known.curve25519 !== keys.curve25519))
    ) {
      id = crypto.randomUUID();
      localStorage.setItem(`amana.device.${subject}`, id);
      keys = await deviceKeys(subject, id);
    }
    if (known?.id !== id) {
      await api.registerDevice(id, suggestedName(fallback));
    }
    if (known?.id !== id || !known.ed25519) {
      await api.publishDeviceKeys(id, keys);
    }
    localStorage.setItem(marker(), keys.ed25519);
    return id;
  });
}
