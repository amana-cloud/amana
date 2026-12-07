import { DeviceId, initAsync, OlmMachine, UserId } from '@matrix-org/matrix-sdk-crypto-wasm';
import { deviceStoreName } from './deviceStore';

/** Open under the account's registration lock: the SDK store has one writer at a time. */
export async function deviceKeys(subject: string, id: string) {
  await initAsync();
  // A digest keeps the user ID within Matrix's 255 bytes whatever the length of the subject.
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subject)));
  const localpart = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const user = new UserId(`@${localpart}:${location.host}`);
  const machine = await OlmMachine.initialize(user, new DeviceId(id), deviceStoreName(subject, id));
  try {
    const keys = machine.identityKeys;
    return { ed25519: keys.ed25519.toBase64(), curve25519: keys.curve25519.toBase64() };
  } finally {
    machine.close();
  }
}
