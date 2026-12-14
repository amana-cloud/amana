import {
  CollectStrategy,
  DecryptionSettings,
  DeviceId,
  DeviceLists,
  EncryptionAlgorithm,
  EncryptionSettings,
  initAsync,
  OlmMachine,
  RequestType,
  RoomId,
  RoomSettings,
  ShieldColor,
  TrustRequirement,
  UserId,
} from '@matrix-org/matrix-sdk-crypto-wasm';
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

/** An encrypted conversation's event, as a device sent it and the server keeps it. */
export interface RoomEvent {
  /** The event's ID: the message's, as Matrix writes one. */
  event_id: string;
  /** Its author's crypto user ID. */
  sender: string;
  origin_server_ts: number;
  /** Matrix's `m.room.encrypted` content. */
  content: unknown;
}

/** Whether someone reads what is encrypted for them, and why not. */
export type Readiness = 'ready' | 'no-identity' | 'no-verified-device';

/** People whose identity changed since this browser last saw it: nothing is shared with them before the person accepts it. */
export class IdentityChanged extends Error {
  constructor(readonly users: string[]) {
    super('identity-changed');
  }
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
    /**
     * Encrypts an event for a conversation's members (crypto user IDs, the account's own included):
     * their devices asked for, sessions opened with those that have none, the room key shared with
     * the devices their identities signed alone, then the event encrypted with it. Nothing is
     * shared while a member's identity changed unaccepted: `IdentityChanged`. Returns the encrypted
     * content, and those of the members who have no identity yet, who cannot read it.
     */
    async encryptEvent(
      roomId: string,
      members: string[],
      type: string,
      content: object,
      calls: Pick<DeviceCalls, 'query' | 'claim' | 'send'>,
    ): Promise<{ content: object; unreadable: string[] }> {
      const room = new RoomId(roomId);
      const users = () => members.map((member) => new UserId(member));
      await machine.updateTrackedUsers(users());
      await answer(calls, [RequestType.KeysQuery]);
      const changed: string[] = [];
      const unreadable: string[] = [];
      for (const member of members) {
        const identity = await machine.getIdentity(new UserId(member));
        if (!identity) {
          unreadable.push(member);
        } else if (
          // The account's own changes as the person makes it; another's, behind their back maybe.
          ('identityNeedsUserApproval' in identity && identity.identityNeedsUserApproval()) ||
          identity.hasVerificationViolation()
        ) {
          changed.push(member);
        }
      }
      if (changed.length > 0) {
        throw new IdentityChanged(changed);
      }
      const settings = new RoomSettings();
      settings.algorithm = EncryptionAlgorithm.MegolmV1AesSha2;
      await machine.setRoomSettings(room, settings);
      const claim = await machine.getMissingSessions(users());
      if (claim) {
        const reply = await calls.claim(JSON.parse(claim.body));
        await machine.markRequestAsSent(claim.id, claim.type, JSON.stringify(reply));
      }
      const encryption = new EncryptionSettings();
      encryption.sharingStrategy = CollectStrategy.identityBasedStrategy();
      for (const request of await machine.shareRoomKey(room, users(), encryption)) {
        const reply = await calls.send(request.event_type, request.txn_id, JSON.parse(request.body));
        await machine.markRequestAsSent(request.id, request.type, JSON.stringify(reply));
      }
      const encrypted = await machine.encryptRoomEvent(room, type, JSON.stringify(content));
      return { content: JSON.parse(encrypted), unreadable };
    },
    /**
     * Whether each of these people reads what is encrypted for them: with an identity and a device
     * it signed; with an identity and no such device; or with no identity at all.
     */
    async readiness(users: string[], calls: Pick<DeviceCalls, 'query'>) {
      await machine.updateTrackedUsers(users.map((user) => new UserId(user)));
      await answer(calls, [RequestType.KeysQuery]);
      const found: Record<string, Readiness> = {};
      for (const user of users) {
        const id = new UserId(user);
        if (!(await machine.getIdentity(id))) {
          found[user] = 'no-identity';
          continue;
        }
        const devices = (await machine.getUserDevices(id)).devices();
        found[user] = devices.some((device) => device.isCrossSignedByOwner()) ? 'ready' : 'no-verified-device';
      }
      return found;
    },
    /** Follows these people's devices, and asks the server for those not known yet or changed. */
    async track(users: string[], calls: Pick<DeviceCalls, 'query'>) {
      await machine.updateTrackedUsers(users.map((user) => new UserId(user)));
      await answer(calls, [RequestType.KeysQuery]);
    },
    /**
     * Decrypts an encrypted conversation's event: the event as its author's device made it, and
     * whether that device is one their identity signed. Throws when this browser has not been
     * given its key, or it is not what it claims to be.
     */
    async decryptEvent(roomId: string, event: RoomEvent): Promise<{ event: unknown; trusted: boolean }> {
      const sent = { type: 'm.room.encrypted', room_id: roomId, ...event };
      const settings = new DecryptionSettings(TrustRequirement.Untrusted);
      const decrypted = await machine.decryptRoomEvent(JSON.stringify(sent), new RoomId(roomId), settings);
      // Trusted: sent by a device its owner's identity signed, the one whose key the session came
      // from. That the person has not verified its owner themselves is no warning on each message.
      const sender = decrypted.senderDevice && (await machine.getDevice(decrypted.sender, decrypted.senderDevice));
      const trusted =
        !!sender &&
        sender.curve25519Key?.toBase64() === decrypted.senderCurve25519Key &&
        sender.isCrossSignedByOwner() &&
        decrypted.shieldState(false).color !== ShieldColor.Red;
      return { event: JSON.parse(decrypted.event), trusted };
    },
    /** Accepts a person's new identity: keys are shared with them again. */
    async acceptIdentity(member: string) {
      const identity = await machine.getIdentity(new UserId(member));
      if (identity && 'pinCurrentMasterKey' in identity) {
        if (identity.hasVerificationViolation()) {
          await identity.withdrawVerification();
        }
        await identity.pinCurrentMasterKey();
      }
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
