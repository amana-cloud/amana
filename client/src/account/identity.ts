import type { PersonalApi } from '../mail/source';
import type { IdentityState } from './deviceCommands';
import type { DeviceKeys, PrivateKeys } from './deviceKeys';
import {
  type Bytes,
  decrypt,
  describeKey,
  type Encrypted,
  encrypt,
  isKey,
  type KeyDescription,
  keyIdOf,
} from './secretStorage';

/** The secrets the account keeps under its recovery key, by the name Matrix gives them. */
const SECRETS: [keyof PrivateKeys, string][] = [
  ['master', 'm.cross_signing.master'],
  ['self_signing', 'm.cross_signing.self_signing'],
  ['user_signing', 'm.cross_signing.user_signing'],
];

/** Why the identity was not made, as the tab that asked shows it. */
export const IDENTITY_ELSEWHERE = 'identity-elsewhere';
export const OTHER_RECOVERY_KEY = 'other-recovery-key';
export const STORAGE_ELSEWHERE = 'storage-elsewhere';
export const NOT_STORED = 'not-stored';

/** The device the leading tab keeps: its ID, its secret, its keys, and the account's crypto user ID. */
export interface KeptDevice {
  api: PersonalApi;
  id: string;
  secret: string;
  keys: DeviceKeys;
  userId: string;
}

/** What the account keeps of its secret storage: the key it uses, and each secret, by key ID. */
interface Kept {
  defaultKey: string | null;
  secrets: (Record<string, Encrypted> | null)[];
}

async function kept({ api, id, secret }: KeptDevice): Promise<Kept> {
  const defaultKey = (await api.accountData(id, secret, 'm.secret_storage.default_key')) as { key?: unknown } | null;
  const secrets = await Promise.all(
    SECRETS.map(async ([, name]) => {
      const content = (await api.accountData(id, secret, name)) as { encrypted?: Record<string, Encrypted> } | null;
      return content?.encrypted ?? null;
    }),
  );
  return { defaultKey: typeof defaultKey?.key === 'string' ? defaultKey.key : null, secrets };
}

/** The account's identity as the server and this browser have it. */
export async function identityState(device: KeptDevice): Promise<IdentityState> {
  const { api, id, keys } = device;
  // Through the SDK, which checks what the server publishes: a signature it cannot verify is none.
  const { master: published, signed } = await keys.published((body) => api.queryDeviceKeys(body));
  const own = await keys.ownMaster();
  const { defaultKey, secrets } = await kept(device);
  // Kept: every secret under the key the account uses. Begun: the key chosen, or some of it kept.
  const stored = defaultKey !== null && secrets.every((secret) => secret?.[defaultKey] !== undefined);
  return {
    published: published !== null,
    ours: own !== null && own === published,
    signed: signed.includes(id),
    verified: signed,
    stored,
    started: !stored && (defaultKey !== null || secrets.some((secret) => secret !== null)),
  };
}

/**
 * Makes the account's identity, signs this browser with it, and keeps its private keys under the
 * recovery key: what a first device does. The recovery key is bound to the account first, before
 * anything is made: done again after a failure, only that key goes on, from where it stopped, as
 * long as this browser holds the keys it made.
 */
export async function createIdentity(device: KeptDevice, recoveryKey: Bytes): Promise<IdentityState> {
  const { api, id, secret, keys } = device;
  const state = await identityState(device);
  if (state.published && !state.ours) {
    throw new Error(IDENTITY_ELSEWHERE);
  }
  const { defaultKey, secrets } = await kept(device);
  // Secrets kept with no key chosen, or for no identity published: not this setup's to replace.
  if ((defaultKey === null || !state.published) && secrets.some((secret) => secret !== null)) {
    throw new Error(STORAGE_ELSEWHERE);
  }
  // The recovery key chosen already, under the ID it was given, or this one, bound now.
  const keyId = defaultKey ?? (await keyIdOf(recoveryKey));
  const describedAs = `m.secret_storage.key.${keyId}`;
  const description = (await api.accountData(id, secret, describedAs)) as KeyDescription | null;
  if ((defaultKey !== null && description === null) || (description && !(await isKey(recoveryKey, description)))) {
    throw new Error(OTHER_RECOVERY_KEY);
  }
  if (description === null) {
    await api.keepAccountData(id, secret, describedAs, await describeKey(recoveryKey));
  }
  if (defaultKey === null) {
    await api.keepAccountData(id, secret, 'm.secret_storage.default_key', { key: keyId });
  }
  if (!state.published) {
    await keys.createIdentity({
      upload: (body) => api.publishDeviceKeys(id, secret, body),
      signingKeys: (body) => api.uploadSigningKeys(body),
      signatures: (body) => api.uploadSignatures(body),
    });
  } else if (!state.signed) {
    await keys.signDevice((body) => api.uploadSignatures(body));
  }
  const privateKeys = await keys.privateKeys();
  if (!privateKeys) {
    throw new Error('This browser holds no private key of the identity');
  }
  // Every secret kept checked first: one of another identity stops it before anything is added.
  for (const [index, [key, name]] of SECRETS.entries()) {
    const existing = secrets[index];
    if (existing) {
      const opened = existing[keyId] && (await decrypt(recoveryKey, name, existing[keyId]));
      if (opened !== privateKeys[key]) {
        throw new Error(STORAGE_ELSEWHERE);
      }
    }
  }
  for (const [index, [key, name]] of SECRETS.entries()) {
    if (!secrets[index]) {
      const encrypted = await encrypt(recoveryKey, name, privateKeys[key]);
      await api.keepAccountData(id, secret, name, { encrypted: { [keyId]: encrypted } });
    }
  }
  return identityState(device);
}

/** The identity's private keys, as kept under the recovery key, which must be the one they are kept under. */
async function opened(device: KeptDevice, recoveryKey: Bytes): Promise<PrivateKeys> {
  const { api, id, secret } = device;
  const { defaultKey, secrets } = await kept(device);
  if (defaultKey === null || secrets.some((secret) => secret?.[defaultKey] === undefined)) {
    throw new Error(NOT_STORED);
  }
  const description = (await api.accountData(
    id,
    secret,
    `m.secret_storage.key.${defaultKey}`,
  )) as KeyDescription | null;
  if (!description || !(await isKey(recoveryKey, description))) {
    throw new Error(OTHER_RECOVERY_KEY);
  }
  const [master, self_signing, user_signing] = await Promise.all(
    SECRETS.map(([, name], index) => decrypt(recoveryKey, name, secrets[index]?.[defaultKey] as Encrypted)),
  );
  if (!master || !self_signing || !user_signing) {
    throw new Error(STORAGE_ELSEWHERE);
  }
  return { master, self_signing, user_signing };
}

/**
 * Verifies this browser with the recovery key: takes up the account's identity from its private
 * keys, kept under that key, and signs this browser with it.
 */
export async function recoverIdentity(device: KeptDevice, recoveryKey: Bytes): Promise<IdentityState> {
  const { api, keys } = device;
  const state = await identityState(device);
  if (!state.published) {
    throw new Error(NOT_STORED);
  }
  if (!state.ours) {
    const privateKeys = await opened(device, recoveryKey);
    // The SDK takes them only if they are those of the identity the server publishes.
    const taken = await keys.importIdentity(privateKeys, (body) => api.queryDeviceKeys(body)).catch(() => false);
    if (!taken || !(await identityState(device)).ours) {
      throw new Error(STORAGE_ELSEWHERE);
    }
  }
  await keys.signDevice((body) => api.uploadSignatures(body));
  return identityState(device);
}

/**
 * Makes the account a new identity in place of the one it had, with the person's password: this
 * browser signed by it, its private keys kept under a new recovery key. The other devices, and the
 * people who verified the account, have to verify it again. Interrupted, it is done again whole.
 */
export async function resetIdentity(device: KeptDevice, recoveryKey: Bytes, password: string): Promise<IdentityState> {
  const { api, id, secret, keys } = device;
  const auth = { type: 'm.login.password', password };
  const keyId = await keyIdOf(recoveryKey);
  const describedAs = `m.secret_storage.key.${keyId}`;
  const description = (await api.accountData(id, secret, describedAs)) as KeyDescription | null;
  if (description && !(await isKey(recoveryKey, description))) {
    throw new Error(OTHER_RECOVERY_KEY);
  }
  // The new keys first: the password is checked there, before anything is kept for them.
  await keys.createIdentity({
    upload: (body) => api.publishDeviceKeys(id, secret, body),
    signingKeys: (body) => api.uploadSigningKeys({ ...(body as object), auth }),
    signatures: (body) => api.uploadSignatures(body),
  });
  const privateKeys = await keys.privateKeys();
  if (!privateKeys) {
    throw new Error('This browser holds no private key of the identity');
  }
  if (!description) {
    await api.keepAccountData(id, secret, describedAs, await describeKey(recoveryKey));
  }
  await api.keepAccountData(id, secret, 'm.secret_storage.default_key', { key: keyId }, auth);
  for (const [key, name] of SECRETS) {
    const encrypted = await encrypt(recoveryKey, name, privateKeys[key]);
    await api.keepAccountData(id, secret, name, { encrypted: { [keyId]: encrypted } }, auth);
  }
  // Another reset at once, from another browser, may have replaced some of it: said, not hidden.
  const state = await identityState(device);
  const now = await kept(device);
  const ownKept = await Promise.all(
    SECRETS.map(async ([key, name], index) => {
      const encrypted = now.secrets[index]?.[keyId];
      return encrypted !== undefined && (await decrypt(recoveryKey, name, encrypted)) === privateKeys[key];
    }),
  );
  if (!state.ours || now.defaultKey !== keyId || ownKept.includes(false)) {
    throw new Error(STORAGE_ELSEWHERE);
  }
  return state;
}
