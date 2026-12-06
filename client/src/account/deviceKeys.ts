import { DeviceId, initAsync, OlmMachine, UserId } from '@matrix-org/matrix-sdk-crypto-wasm';

/** Open under the account's registration lock: the SDK store has one writer at a time. */
export async function deviceKeys(subject: string, id: string) {
  await initAsync();
  const localpart = Array.from(new TextEncoder().encode(subject), (byte) => byte.toString(16).padStart(2, '0')).join(
    '',
  );
  const user = new UserId(`@${localpart}:${location.host}`);
  const machine = await OlmMachine.initialize(user, new DeviceId(id), `amana.crypto.${subject}.${id}`);
  try {
    const keys = machine.identityKeys;
    return { ed25519: keys.ed25519.toBase64(), curve25519: keys.curve25519.toBase64() };
  } finally {
    machine.close();
  }
}
