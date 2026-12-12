import { DeviceId, initAsync, OlmMachine, RequestType, UserId } from '@matrix-org/matrix-sdk-crypto-wasm';
import { deviceStoreName } from './deviceStore';

/** The answer of the server to a key upload, as the SDK reads it. */
export type PublishKeys = (upload: unknown) => Promise<unknown>;

/**
 * Open under the account's registration lock: the SDK store has one writer at a time.
 * `userId` is the account's crypto user ID, as the server gives it.
 */
export async function deviceKeys(subject: string, id: string, userId: string) {
  await initAsync();
  const machine = await OlmMachine.initialize(new UserId(userId), new DeviceId(id), deviceStoreName(subject, id));
  const keys = machine.identityKeys;
  return {
    ed25519: keys.ed25519.toBase64(),
    curve25519: keys.curve25519.toBase64(),
    /** Publishes what the SDK has not yet: signed device keys, one-time keys, fallback key. */
    async publish(send: PublishKeys) {
      for (const request of await machine.outgoingRequests()) {
        if (request.type === RequestType.KeysUpload && request.id) {
          const answer = await send(JSON.parse(request.body));
          await machine.markRequestAsSent(request.id, request.type, JSON.stringify(answer));
        }
      }
    },
    close() {
      machine.close();
    },
  };
}
