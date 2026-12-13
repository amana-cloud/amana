import { apiOrigin } from './api';

/** The apps an instance may offer (`modules` in /api/instance). */
export type Module = 'mail' | 'calendar' | 'contacts' | 'timu';

const KNOWN: Module[] = ['mail', 'calendar', 'contacts', 'timu'];

/**
 * The apps the instance of the account in use offers. A server from before the modules names
 * none: all of them, as it offered then. Unreadable: all of them too, the apps saying for
 * themselves what does not answer.
 */
export async function readModules(): Promise<Module[]> {
  try {
    const res = await fetch(`${apiOrigin()}/api/instance`, { headers: { accept: 'application/json' } });
    const modules: unknown = res.ok ? (await res.json())?.modules : undefined;
    return Array.isArray(modules) ? KNOWN.filter((m) => modules.includes(m)) : KNOWN;
  } catch {
    return KNOWN;
  }
}
