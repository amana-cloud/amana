import { activeAccount } from './accounts';
import { apiOrigin } from './api';
import { type Instance, instance } from './instance';

/** The apps an instance may offer (`modules` in /api/instance). */
export type Module = 'mail' | 'calendar' | 'contacts' | 'timu';

const KNOWN: Module[] = ['mail', 'calendar', 'contacts', 'timu'];

/** What the instance of the account in use says of itself, as its administrators set it. */
export interface Described {
  modules: Module[];
  /** What the apps call the server in place of its address; null when not given. */
  name: string | null;
  /** The organization's logo, an HTTPS address; null when not given. */
  logoUrl: string | null;
}

/**
 * What the instance of the account in use (or `chosen`) offers and is called. A server from before the modules
 * names none: all of them, as it offered then. Unreadable: all of them too, the apps saying for
 * themselves what does not answer, and no name, the one kept staying.
 */
export async function describeInstance(chosen: Instance | null = instance()): Promise<Described & { read: boolean }> {
  try {
    const res = await fetch(`${apiOrigin(chosen)}/api/instance`, { headers: { accept: 'application/json' } });
    const body = res.ok ? await res.json() : null;
    if (!body) {
      return { modules: KNOWN, name: null, logoUrl: null, read: false };
    }
    const modules: unknown = body.modules;
    return {
      modules: Array.isArray(modules) ? KNOWN.filter((m) => modules.includes(m)) : KNOWN,
      name: typeof body.name === 'string' && body.name.trim() ? body.name.trim() : null,
      logoUrl: typeof body.logoUrl === 'string' && body.logoUrl.startsWith('https://') ? body.logoUrl : null,
      read: true,
    };
  } catch {
    return { modules: KNOWN, name: null, logoUrl: null, read: false };
  }
}

/**
 * The apps the instance of the account in use offers: out of reach, those it offered when last
 * read, kept with the account.
 */
export async function readModules() {
  const described = await describeInstance();
  return (!described.read && activeAccount()?.modules) || described.modules;
}
