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
  const id = await browserId(subject);
  const marker = `amana.device.registered.${subject}.${id}`;
  await navigator.locks.request(marker, async () => {
    if (signedIn) {
      localStorage.removeItem(marker);
    }
    if (!localStorage.getItem(marker)) {
      const known = await api.devices();
      if (!known.some((device) => device.id === id)) {
        await api.registerDevice(id, suggestedName(fallback));
      }
      localStorage.setItem(marker, '1');
    }
  });
  return id;
}
