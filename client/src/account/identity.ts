import type { PersonalApi } from '../mail/source';
import type { IdentityState } from './deviceCommands';
import type { DeviceKeys, PrivateKeys } from './deviceKeys';
import { type Bytes, describeKey, type Encrypted, encrypt, isKey, type KeyDescription, keyIdOf } from './secretStorage';

/** The secrets the account keeps under its recovery key, by the name Matrix gives them. */
const SECRETS: [keyof PrivateKeys, string][] = [
  ['master', 'm.cross_signing.master'],
  ['self_signing', 'm.cross_signing.self_signing'],
  ['user_signing', 'm.cross_signing.user_signing'],
];

/** Why the identity was not made, as the tab that asked shows it. */
export const IDENTITY_ELSEWHERE = 'identity-elsewhere';
export const OTHER_RECOVERY_KEY = 'other-recovery-key';

/** The device the leading tab keeps: its ID, its secret, its keys, and the account's crypto user ID. */
export interface KeptDevice {
  api: PersonalApi;
  id: string;
  secret: string;
  keys: DeviceKeys;
  userId: string;
}

/** What the server answers about the account's keys, as far as the identity goes. */
interface Published {
  master_keys?: Record<string, { keys?: Record<string, string> }>;
  self_signing_keys?: Record<string, { keys?: Record<string, string> }>;
  device_keys?: Record<string, Record<string, { signatures?: Record<string, Record<string, string>> }>>;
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
  const { api, id, keys, userId } = device;
  const found = (await api.queryDeviceKeys({ device_keys: { [userId]: [] } })) as Published;
  const [published] = Object.values(found.master_keys?.[userId]?.keys ?? {});
  const selfSigning = Object.keys(found.self_signing_keys?.[userId]?.keys ?? {});
  const signatures = found.device_keys?.[userId]?.[id]?.signatures?.[userId] ?? {};
  const own = await keys.ownMaster();
  const { defaultKey, secrets } = await kept(device);
  // Kept: every secret under the key the account uses. Begun: some of it, the key chosen already.
  const stored = defaultKey !== null && secrets.every((secret) => secret?.[defaultKey] !== undefined);
  return {
    published: published !== undefined,
    ours: own !== null && own === published,
    signed: selfSigning.some((key) => key in signatures),
    stored,
    started: !stored && (defaultKey !== null || secrets.some((secret) => secret !== null)),
  };
}

/**
 * Makes the account's identity, signs this browser with it, and keeps its private keys under the
 * recovery key: what a first device does. Done again after a failure, with the same recovery key,
 * it goes on where it stopped, as long as this browser holds the keys it made: the same key
 * encrypts the same secrets the same way, which the server takes as nothing new.
 */
export async function createIdentity(device: KeptDevice, recoveryKey: Bytes): Promise<IdentityState> {
  const { api, id, secret, keys } = device;
  const state = await identityState(device);
  if (state.published && !state.ours) {
    throw new Error(IDENTITY_ELSEWHERE);
  }
  // A recovery key chosen already, by another tab or an attempt that stopped: only it goes on.
  const keyId = await keyIdOf(recoveryKey);
  const { defaultKey, secrets } = await kept(device);
  const description = (await api.accountData(id, secret, `m.secret_storage.key.${keyId}`)) as KeyDescription | null;
  if (
    (defaultKey !== null && defaultKey !== keyId) ||
    secrets.some((secret) => secret !== null && secret[keyId] === undefined) ||
    (description !== null && !(await isKey(recoveryKey, description)))
  ) {
    throw new Error(OTHER_RECOVERY_KEY);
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
  if (!state.stored) {
    const privateKeys = await keys.privateKeys();
    if (!privateKeys) {
      throw new Error('This browser holds no private key of the identity');
    }
    if (description === null) {
      await api.keepAccountData(id, secret, `m.secret_storage.key.${keyId}`, await describeKey(recoveryKey));
    }
    for (const [key, name] of SECRETS) {
      const encrypted = await encrypt(recoveryKey, name, privateKeys[key]);
      await api.keepAccountData(id, secret, name, { encrypted: { [keyId]: encrypted } });
    }
    // Last: what points to a key whose secrets are all kept.
    await api.keepAccountData(id, secret, 'm.secret_storage.default_key', { key: keyId });
  }
  return identityState(device);
}
