import type { PersonalApi } from '../mail/source';
import type { IdentityState } from './deviceCommands';
import type { DeviceKeys, PrivateKeys } from './deviceKeys';
import { type Bytes, describeKey, encrypt, keyIdOf } from './secretStorage';

/** The secrets the account keeps under its recovery key, by the name Matrix gives them. */
const SECRETS: [keyof PrivateKeys, string][] = [
  ['master', 'm.cross_signing.master'],
  ['self_signing', 'm.cross_signing.self_signing'],
  ['user_signing', 'm.cross_signing.user_signing'],
];

/** The device the leading tab keeps: its ID, its secret, its keys, and the account's crypto user ID. */
export interface KeptDevice {
  api: PersonalApi;
  id: string;
  secret: string;
  keys: DeviceKeys;
  userId: string;
}

/** The account's identity as the server and this browser have it. */
export async function identityState({ api, id, secret, keys, userId }: KeptDevice): Promise<IdentityState> {
  const found = (await api.queryDeviceKeys({ device_keys: { [userId]: [] } })) as {
    master_keys?: Record<string, { keys?: Record<string, string> }>;
  };
  const [published] = Object.values(found.master_keys?.[userId]?.keys ?? {});
  const own = await keys.ownMaster();
  const stored = (await api.accountData(id, secret, 'm.secret_storage.default_key')) !== null;
  return { published: published !== undefined, ours: own !== null && own === published, stored };
}

/**
 * Makes the account's identity, signs this browser with it, and keeps its private keys under the
 * recovery key: what a first device does. Done again after a failure, it goes on where it stopped,
 * as long as this browser holds the keys it made.
 */
export async function createIdentity(device: KeptDevice, recoveryKey: Bytes): Promise<IdentityState> {
  const { api, id, secret, keys } = device;
  let state = await identityState(device);
  if (state.published && !state.ours) {
    throw new Error('The account has an identity already');
  }
  if (!state.published) {
    await keys.createIdentity({
      upload: (body) => api.publishDeviceKeys(id, secret, body),
      signingKeys: (body) => api.uploadSigningKeys(body),
      signatures: (body) => api.uploadSignatures(body),
    });
  }
  if (!state.stored) {
    const privateKeys = await keys.privateKeys();
    if (!privateKeys) {
      throw new Error('This browser holds no private key of the identity');
    }
    const keyId = await keyIdOf(recoveryKey);
    await api.keepAccountData(id, secret, `m.secret_storage.key.${keyId}`, await describeKey(recoveryKey));
    for (const [key, name] of SECRETS) {
      const encrypted = await encrypt(recoveryKey, name, privateKeys[key]);
      await api.keepAccountData(id, secret, name, { encrypted: { [keyId]: encrypted } });
    }
    // Last: what points to a key whose secrets are all kept.
    await api.keepAccountData(id, secret, 'm.secret_storage.default_key', { key: keyId });
  }
  state = await identityState(device);
  return state;
}
