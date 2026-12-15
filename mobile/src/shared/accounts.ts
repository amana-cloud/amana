import { forgetAccountSession, selectAccount } from './auth';
import { type Instance, loadInstance, setInstance } from './instance';
import type { Module } from './modules';
import { store } from './store';

/**
 * The accounts signed in on this device, as Google's apps keep them: each with its server (in the
 * installed app), its address and name to show, and its own kept session (auth.ts). One is in use.
 */
export interface SavedAccount {
  id: string;
  /** Its Amana server; null on the web and in Expo Go, served by theirs. */
  instance: Instance | null;
  email: string;
  name: string;
  /** What its server is called, as its administrators named it; its address shows otherwise. */
  serverName?: string | null;
  /** Its server's logo, an HTTPS address. */
  serverLogo?: string | null;
  /** The apps its server offers, as it said when the account was last open; unknown before. */
  modules?: Module[];
}

const LIST_KEY = 'amana-accounts';
const ACTIVE_KEY = 'amana-active-account';

let accounts: SavedAccount[] = [];
let active: string | null = null;

/** The accounts, the one in use first. */
export const savedAccounts = () => [...accounts].sort((a, b) => Number(b.id === active) - Number(a.id === active));
export const activeAccount = () => accounts.find((a) => a.id === active) ?? null;
/** The account in use, or being signed in: its id. */
export const currentAccount = () => active ?? 'main';

async function persist() {
  await store.set(LIST_KEY, JSON.stringify(accounts));
  if (active) {
    await store.set(ACTIVE_KEY, active);
  } else {
    await store.remove(ACTIVE_KEY);
  }
}

/** Makes an account the one in use: its server, and its session read and kept from now on. */
function use(account: SavedAccount | null, id = account?.id) {
  active = id ?? null;
  selectAccount(id ?? 'main');
  setInstance(account?.instance ?? null);
}

/**
 * The accounts kept from earlier launches, the one in use selected. The single session of before
 * there were several becomes the first account, named once it is open again.
 */
export async function loadAccounts() {
  try {
    const kept = JSON.parse((await store.get(LIST_KEY)) ?? 'null');
    accounts = Array.isArray(kept) ? kept : [];
  } catch {
    accounts = [];
  }
  active = await store.get(ACTIVE_KEY).catch(() => null);
  if (!accounts.length) {
    // Before several accounts: one session under the first account's key, and its chosen server.
    accounts = [{ id: 'main', instance: await loadInstance(), email: '', name: '' }];
    active = 'main';
  }
  use(activeAccount() ?? accounts[0]);
  return savedAccounts();
}

/** Switches to another of the accounts. */
export async function switchTo(id: string) {
  const account = accounts.find((a) => a.id === id);
  if (!account) {
    return;
  }
  use(account);
  await persist();
}

/**
 * Gets ready to sign in another account (on `instance`, in the installed app): it is kept once
 * signed in, with `remember`. Until then, the accounts stay as they were.
 */
export function prepareNewAccount(instance: Instance | null) {
  const id = Math.random().toString(36).slice(2, 10);
  use({ id, instance, email: '', name: '' });
  return id;
}

/** The account signed in is kept and used, named; another entry of the same person is let go. */
export async function remember(id: string, instance: Instance | null, email: string, name: string) {
  const same = accounts.filter(
    (a) => a.id !== id && a.email.toLowerCase() === email.toLowerCase() && a.instance?.origin === instance?.origin,
  );
  for (const old of same) {
    await forgetAccountSession(old.id);
  }
  const kept = accounts.find((a) => a.id === id);
  accounts = [...accounts.filter((a) => a.id !== id && !same.includes(a)), { ...kept, id, instance, email, name }];
  use(accounts.at(-1) ?? null);
  await persist();
}

/**
 * What the server of the account in use is called, its logo and its apps, as it said when opened:
 * kept for every account on that server, so that the switcher tells the servers apart and Timu
 * opens theirs before they are opened.
 */
export async function describeServer(
  serverName: string | null,
  serverLogo: string | null,
  modules: Module[],
  of: SavedAccount | null = activeAccount(),
) {
  if (!of) {
    return false;
  }
  const origin = of.instance?.origin;
  let changed = false;
  accounts = accounts.map((a) => {
    const same = a.serverName === serverName && a.serverLogo === serverLogo && a.modules?.join() === modules.join();
    if (a.instance?.origin !== origin || same) {
      return a;
    }
    changed = true;
    return { ...a, serverName, serverLogo, modules };
  });
  if (changed) {
    await persist();
  }
  return changed;
}

/** Back to the account in use before an account was being added, if any. */
export async function cancelNewAccount(previous: string | null) {
  const account = accounts.find((a) => a.id === previous) ?? accounts[0] ?? null;
  use(account);
}

/** Removes another account than the one in use from this device: its session forgotten. */
export async function removeOtherAccount(id: string) {
  if (id === active) {
    return;
  }
  await forgetAccountSession(id);
  accounts = accounts.filter((a) => a.id !== id);
  await persist();
}

/** Removes an account from this device (its session forgotten); the next one is used, if any. */
export async function removeAccount(id: string) {
  await forgetAccountSession(id);
  accounts = accounts.filter((a) => a.id !== id);
  use(accounts[0] ?? null);
  await persist();
  return activeAccount();
}
