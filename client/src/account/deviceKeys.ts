import { DeviceId, DeviceLists, initAsync, OlmMachine, RequestType, UserId } from '@matrix-org/matrix-sdk-crypto-wasm';
import { deviceStoreName } from './deviceStore';

/** The answer of the server to a key upload, as the SDK reads it. */
export type PublishKeys = (upload: unknown) => Promise<unknown>;

/** What the server answers a device's sync, as Matrix's sync has it. */
export interface DeviceSync {
  next_batch: string;
  to_device?: { events?: unknown[] };
  device_lists?: { changed?: string[]; left?: string[] };
  device_one_time_keys_count?: Record<string, number>;
  device_unused_fallback_key_types?: string[];
}

/** The calls the SDK asks for, made as the device. */
export interface DeviceCalls {
  upload(body: unknown): Promise<unknown>;
  query(body: unknown): Promise<unknown>;
  claim(body: unknown): Promise<unknown>;
  send(type: string, txn: string, body: unknown): Promise<unknown>;
  signatures(body: unknown): Promise<unknown>;
}

/** The private keys of the account's identity, each seed in unpadded base64. */
export interface PrivateKeys {
  master: string;
  self_signing: string;
  user_signing: string;
}

/**
 * Open under the account's registration lock: the SDK store has one writer at a time.
 * `userId` is the account's crypto user ID, as the server gives it.
 */
export async function deviceKeys(subject: string, id: string, userId: string) {
  await initAsync();
  const machine = await OlmMachine.initialize(new UserId(userId), new DeviceId(id), deviceStoreName(subject, id));
  const keys = machine.identityKeys;
  /** Sends what the SDK asks for, those of `types` only, and tells it the answers. */
  const answer = async (calls: Partial<DeviceCalls>, types: RequestType[]) => {
    for (const request of await machine.outgoingRequests()) {
      if (!types.includes(request.type) || !request.id) {
        continue;
      }
      const body = JSON.parse(request.body);
      let reply: unknown;
      if (request.type === RequestType.KeysUpload && calls.upload) {
        reply = await calls.upload(body);
      } else if (request.type === RequestType.KeysQuery && calls.query) {
        reply = await calls.query(body);
      } else if (request.type === RequestType.KeysClaim && calls.claim) {
        reply = await calls.claim(body);
      } else if (request.type === RequestType.ToDevice && calls.send && 'event_type' in request) {
        reply = await calls.send(request.event_type, request.txn_id, body);
      } else if (request.type === RequestType.SignatureUpload && calls.signatures) {
        reply = await calls.signatures(body);
      } else {
        continue;
      }
      await machine.markRequestAsSent(request.id, request.type, JSON.stringify(reply));
    }
  };
  /** Asks the server for the account's keys now: what the SDK knows of its own identity and devices. */
  const refresh = async (query: DeviceCalls['query']) => {
    const request = machine.queryKeysForUsers([new UserId(userId)]);
    await machine.markRequestAsSent(request.id, request.type, JSON.stringify(await query(JSON.parse(request.body))));
  };
  return {
    ed25519: keys.ed25519.toBase64(),
    curve25519: keys.curve25519.toBase64(),
    /** Publishes what the SDK has not yet: signed device keys, one-time keys, fallback key. */
    publish: (send: PublishKeys) => answer({ upload: send }, [RequestType.KeysUpload]),
    /**
     * Takes in what a sync brought: messages from other devices, whose devices changed, and how
     * many of its keys are left to claim, from which the SDK knows what to publish again.
     */
    async receive(sync: DeviceSync) {
      const users = (ids: string[] | undefined) => (ids ?? []).map((user) => new UserId(user));
      await machine.receiveSyncChanges(
        JSON.stringify(sync.to_device?.events ?? []),
        new DeviceLists(users(sync.device_lists?.changed), users(sync.device_lists?.left)),
        new Map(Object.entries(sync.device_one_time_keys_count ?? {})),
        new Set(sync.device_unused_fallback_key_types ?? []),
      );
    },
    /** Sends what the SDK asks for: keys to publish, devices to ask for, keys to claim, messages, signatures. */
    send: (calls: DeviceCalls) =>
      answer(calls, [
        RequestType.KeysUpload,
        RequestType.KeysQuery,
        RequestType.KeysClaim,
        RequestType.ToDevice,
        RequestType.SignatureUpload,
      ]),
    /** The public master key of the account's identity this browser holds the private keys of, if any. */
    async ownMaster(): Promise<string | null> {
      const status = await machine.crossSigningStatus();
      if (!status.hasMaster) {
        return null;
      }
      const identity = await machine.getIdentity(new UserId(userId));
      const master = identity && 'masterKey' in identity ? JSON.parse(identity.masterKey) : null;
      const [key] = Object.values((master?.keys ?? {}) as Record<string, string>);
      return key ?? null;
    },
    /**
     * Makes the account's identity, its three keys, signs this browser with it, and publishes both:
     * first the keys, then the signatures.
     */
    async createIdentity(
      calls: Pick<DeviceCalls, 'upload' | 'signatures'> & { signingKeys(body: unknown): Promise<unknown> },
    ) {
      const requests = await machine.bootstrapCrossSigning(true);
      const upload = requests.uploadKeysRequest;
      if (upload) {
        const reply = await calls.upload(JSON.parse(upload.body));
        await machine.markRequestAsSent(upload.id, upload.type, JSON.stringify(reply));
      }
      await calls.signingKeys(JSON.parse(requests.uploadSigningKeysRequest.body));
      await calls.signatures(JSON.parse(requests.uploadSignaturesRequest.body));
    },
    /** Signs this browser with the identity this browser holds the keys of, and publishes the signature. */
    async signDevice(signatures: DeviceCalls['signatures']) {
      const device = await machine.getDevice(new UserId(userId), new DeviceId(id));
      if (!device) {
        throw new Error('This browser is not known to its own keys');
      }
      const request = await device.verify();
      const reply = await signatures(JSON.parse(request.body));
      if (request.id) {
        await machine.markRequestAsSent(request.id, request.type, JSON.stringify(reply));
      }
    },
    /**
     * Takes up the account's identity from its private keys, as kept under the recovery key: once
     * the identity the server publishes is known, which they must match.
     */
    async importIdentity(privateKeys: PrivateKeys, query: DeviceCalls['query']) {
      await refresh(query);
      const status = await machine.importCrossSigningKeys(
        privateKeys.master,
        privateKeys.self_signing,
        privateKeys.user_signing,
      );
      return status.hasMaster && status.hasSelfSigning && status.hasUserSigning;
    },
    /**
     * The account's identity as the server publishes it now: its master key, and the devices it
     * signed, their signatures checked by the SDK.
     */
    async published(query: DeviceCalls['query']): Promise<{ master: string | null; signed: string[] }> {
      await refresh(query);
      const identity = await machine.getIdentity(new UserId(userId));
      const master = identity && 'masterKey' in identity ? JSON.parse(identity.masterKey) : null;
      const [key] = Object.values((master?.keys ?? {}) as Record<string, string>);
      const devices = (await machine.getUserDevices(new UserId(userId))).devices();
      const signed = devices
        .filter((device) => device.isCrossSignedByOwner())
        .map((device) => device.deviceId.toString());
      return { master: key ?? null, signed };
    },
    /** The private keys of the account's identity this browser holds, to keep under the recovery key. */
    async privateKeys(): Promise<PrivateKeys | null> {
      const exported = await machine.exportCrossSigningKeys();
      const { masterKey, self_signing_key, userSigningKey } = exported ?? {};
      return masterKey && self_signing_key && userSigningKey
        ? { master: masterKey, self_signing: self_signing_key, user_signing: userSigningKey }
        : null;
    },
    close() {
      machine.close();
    },
  };
}

export type DeviceKeys = Awaited<ReturnType<typeof deviceKeys>>;
