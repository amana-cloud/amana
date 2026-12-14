// What a tab asks of the device, which only the tab that leads (runDevice) has open: the account's
// identity, made there. Across the browser profile's tabs, the leading one's included.

import { AdminError } from '../mail/source';
import type { SealedMessage } from './conversationKeys';

/** The account's identity, as the device sees it. */
export interface IdentityState {
  /** The account has an identity: its keys are published. */
  published: boolean;
  /** This browser holds its private keys. */
  ours: boolean;
  /** This browser is signed by it, as the server has it. */
  signed: boolean;
  /** Its private keys are all kept under the recovery key the account uses. */
  stored: boolean;
  /** Some of them are, or the recovery key is chosen: only that key finishes. */
  started: boolean;
  /** The account's devices its identity signed, this browser's included when it is. */
  verified: string[];
}

export type Command =
  | { kind: 'identity' }
  | { kind: 'createIdentity'; recoveryKey: number[] }
  | { kind: 'recoverIdentity'; recoveryKey: number[] }
  | { kind: 'resetIdentity'; recoveryKey: number[]; password: string }
  /** Encrypts a message's content for a conversation's members, by subject. */
  | { kind: 'seal'; conversation: string; members: string[]; content: Record<string, unknown> }
  /** Decrypts a conversation's messages. */
  | { kind: 'open'; conversation: string; messages: SealedMessage[] }
  /** Accepts a person's new identity. */
  | { kind: 'acceptIdentity'; subject: string }
  /** Whether these people, by subject, read what is encrypted for them. */
  | { kind: 'readiness'; members: string[] };

type Answer = { id: string; result?: unknown; error?: string };

const channelName = (subject: string) => `amana.device.commands.${subject}`;

/**
 * Asks the leading tab: its answer, or an error when none answers in time. Asked again when a tab
 * starts answering: what it was asked before it listened went unheard.
 */
export function ask<T>(subject: string, command: Command, timeout = 30_000): Promise<T> {
  const channel = new BroadcastChannel(channelName(subject));
  const id = crypto.randomUUID();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      channel.close();
      reject(new Error('No tab keeps this device'));
    }, timeout);
    channel.onmessage = (event: MessageEvent<Answer | { ready: true }>) => {
      if (typeof event.data === 'object' && event.data !== null && 'ready' in event.data) {
        channel.postMessage({ id, command });
        return;
      }
      if (event.data?.id !== id || !('result' in event.data || 'error' in event.data)) {
        return;
      }
      clearTimeout(timer);
      channel.close();
      if (event.data.error !== undefined) {
        reject(new Error(event.data.error));
      } else {
        resolve(event.data.result as T);
      }
    };
    channel.postMessage({ id, command });
  });
}

/**
 * Answers what the tabs ask, for as long as the leading tab keeps the device: stop with the result.
 * One command at a time, in the order they came: two tabs making the identity at once would each
 * make its own keys.
 */
export function answer(subject: string, handle: (command: Command) => Promise<unknown>): () => void {
  const channel = new BroadcastChannel(channelName(subject));
  let last: Promise<void> = Promise.resolve();
  channel.onmessage = (event: MessageEvent<{ id?: string; command?: Command }>) => {
    const { id, command } = event.data ?? {};
    if (!id || !command) {
      return;
    }
    last = last.then(async () => {
      try {
        channel.postMessage({ id, result: (await handle(command)) ?? null });
      } catch (error) {
        // A refusal of the server by its reason, which the asking tab tells the person.
        const message =
          error instanceof AdminError ? error.refusal : error instanceof Error ? error.message : String(error);
        channel.postMessage({ id, error: message });
      }
    });
  };
  // What was asked before it listened is asked again on this.
  channel.postMessage({ ready: true });
  return () => channel.close();
}

const keysName = (subject: string) => `amana.device.keys.${subject}`;

/** Tells the tabs that keys came for the device: messages that could not be read may be now. */
export function keysCame(subject: string) {
  const channel = new BroadcastChannel(keysName(subject));
  channel.postMessage(true);
  channel.close();
}

/** Calls back each time keys come for the device, until the returned function is called. */
export function onKeys(subject: string, came: () => void): () => void {
  const channel = new BroadcastChannel(keysName(subject));
  channel.onmessage = () => came();
  return () => channel.close();
}
