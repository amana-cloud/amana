/**
 * Amana's address, as a person types it and as a server gives it: plain functions, tested on their
 * own (tests/instance-address.test.mjs).
 */

/**
 * The address typed, as an origin: `https://` when no scheme is given, lowercase, without the
 * trailing slash. Null when it can't be one.
 */
export function originOf(address: string): string | null {
  const typed = address.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
  const parts = /^(https?):\/\/([^/?#\s@]+)(\/[^?#\s]*)?$/i.exec(withScheme);
  if (!parts) {
    return null;
  }
  const [, scheme, host, path = ''] = parts;
  return `${scheme.toLowerCase()}://${host.toLowerCase()}${path.replace(/\/+$/, '')}`;
}

/** Hosts that are this device: plain HTTP is taken there alone, for development. */
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/;

/**
 * Amana's public address, as a server gives it (`publicUrl` in /api/instance): an origin as one
 * typed, and never plain HTTP away from this device, as the password and the session go over it.
 * Null when it can't be one.
 */
export function publicAddress(url: unknown): string | null {
  if (typeof url !== 'string') {
    return null;
  }
  const origin = originOf(url);
  if (!origin) {
    return null;
  }
  const host = origin.replace(/^https?:\/\//, '').split('/')[0];
  return origin.startsWith('https://') || LOOPBACK.test(host) ? origin : null;
}

/** What a server says of itself at /api/instance, as far as choosing it goes. */
export interface Described {
  publicUrl?: unknown;
}

/**
 * Where to go, given the server at `origin` and what it said of itself: the public address it
 * gives, when the same Amana answers there (it gives the same address), else `origin`.
 * `describe` asks a server; it gives null, or throws, when that one does not answer as Amana.
 */
export async function follow<D extends Described>(
  origin: string,
  described: D,
  describe: (origin: string) => Promise<D | null>,
): Promise<{ origin: string; described: D }> {
  const there = publicAddress(described.publicUrl);
  if (!there || there === origin) {
    return { origin, described };
  }
  try {
    const answer = await describe(there);
    if (answer && publicAddress(answer.publicUrl) === there) {
      return { origin: there, described: answer };
    }
  } catch {
    // Not reachable from here: the address given works.
  }
  return { origin, described };
}
