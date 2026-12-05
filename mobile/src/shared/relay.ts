import { Platform } from 'react-native';
import { metroOrigin } from './expoGo';

/**
 * In the browser, another instance is reached through Metro, which relays the requests: a page can't
 * call another server unless that server allows it (CORS), and Amana's servers don't. Expo Go and
 * the installed app have no such rule and reach each instance directly; Expo Go only goes through
 * Metro for the local development stack, which the phone can't reach.
 */
export const relayed = Platform.OS === 'web';

/** Metro: the page's own origin on the web, the computer's address in Expo Go. */
export const metroBase = () => (Platform.OS === 'web' ? '' : metroOrigin());

/** An origin's text as a path segment: base64url, so that no slash or colon is left in it. */
function segment(origin: string) {
  const bytes = new TextEncoder().encode(origin);
  let binary = '';
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Where to reach `origin` through Metro: its paths go after this. */
export const relayOrigin = (origin: string) => `${metroBase()}/relay/${segment(origin)}`;

/** A URL of another server, reached through Metro when the app is relayed, as it is otherwise. */
export function throughRelay(url: string) {
  if (!relayed) {
    return url;
  }
  const parsed = new URL(url);
  return relayOrigin(parsed.origin) + parsed.pathname + parsed.search;
}

/** The server the app is served from, as shown: the page's host, or Metro's in Expo Go. */
export const servingHost = () =>
  Platform.OS === 'web' ? window.location.host : metroOrigin().replace(/^https?:\/\//, '');
