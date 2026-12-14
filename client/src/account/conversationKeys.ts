// The encrypted conversations of Timu, as the tab that keeps the device encrypts and decrypts them:
// in Matrix's terms, a conversation is a room, a person a crypto user, a message an event.

import type { DeviceCalls, DeviceKeys, Readiness } from './deviceKeys';
import { IdentityChanged } from './deviceKeys';

/** A message of an encrypted conversation, as Timu gives it. */
export interface SealedMessage {
  id: string;
  author_subject: string;
  created_at_ms: number;
  /** Matrix's `m.room.encrypted` content. */
  encrypted: unknown;
}

/** What came of decrypting a message: its content, from a device its author's identity signed or not; or why not. */
export type Opened = { content: Record<string, unknown>; trusted: boolean } | { unreadable: true };

/** What came of encrypting a message: its encrypted content, and who cannot read it; or whose identity changed. */
export type Sealed = { encrypted: unknown; unreadable: string[] } | { changed: string[] };

/** The deployment's name in crypto user IDs, from the account's own. */
function serverOf(userId: string): string {
  return userId.slice(userId.indexOf(':') + 1);
}

/** A person's crypto user ID, as sync makes it: `@<SHA-256 of the subject, hex>:<server>`. */
async function userIdOf(subject: string, server: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subject)));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `@${hex}:${server}`;
}

const roomIdOf = (conversation: string, server: string) => `!${conversation}:${server}`;
const eventIdOf = (message: string, server: string) => `$${message}:${server}`;

/**
 * Encrypts a message's content for a conversation's members, by subject: shared with the devices
 * their identities signed alone. Nothing is shared while one's identity changed unaccepted.
 */
export async function seal(
  keys: DeviceKeys,
  userId: string,
  calls: Pick<DeviceCalls, 'query' | 'claim' | 'send'>,
  conversation: string,
  members: string[],
  content: Record<string, unknown>,
): Promise<Sealed> {
  const server = serverOf(userId);
  const ids = new Map<string, string>();
  for (const member of members) {
    ids.set(await userIdOf(member, server), member);
  }
  const subjects = (users: string[]) => users.map((user) => ids.get(user) ?? user);
  try {
    const room = roomIdOf(conversation, server);
    const sealed = await keys.encryptEvent(room, [...ids.keys()], 'm.room.message', content, calls);
    return { encrypted: sealed.content, unreadable: subjects(sealed.unreadable) };
  } catch (error) {
    if (error instanceof IdentityChanged) {
      return { changed: subjects(error.users) };
    }
    throw error;
  }
}

/** Decrypts a conversation's messages: each by its ID. One that cannot be read yet is said so. */
export async function open(
  keys: DeviceKeys,
  userId: string,
  calls: Pick<DeviceCalls, 'query'>,
  conversation: string,
  messages: SealedMessage[],
): Promise<Record<string, Opened>> {
  const server = serverOf(userId);
  const room = roomIdOf(conversation, server);
  // Their authors' devices known first: whether the one that wrote is theirs is told by them.
  const authors = [...new Set(messages.map((message) => message.author_subject))];
  await keys.track(await Promise.all(authors.map((author) => userIdOf(author, server))), calls);
  const opened: Record<string, Opened> = {};
  for (const message of messages) {
    try {
      const { event, trusted } = await keys.decryptEvent(room, {
        event_id: eventIdOf(message.id, server),
        sender: await userIdOf(message.author_subject, server),
        origin_server_ts: message.created_at_ms,
        content: message.encrypted,
      });
      const content = (event as { content?: Record<string, unknown> }).content ?? {};
      opened[message.id] = { content, trusted };
    } catch {
      // Its key not given to this browser, yet or ever.
      opened[message.id] = { unreadable: true };
    }
  }
  return opened;
}

/** Accepts a person's new identity, by subject: their devices are given the keys again. */
export async function accept(keys: DeviceKeys, userId: string, subject: string) {
  await keys.acceptIdentity(await userIdOf(subject, serverOf(userId)));
}

/** Whether each of these people, by subject, reads what is encrypted for them. */
export async function readiness(
  keys: DeviceKeys,
  userId: string,
  calls: Pick<DeviceCalls, 'query'>,
  members: string[],
): Promise<Record<string, Readiness>> {
  const server = serverOf(userId);
  const ids = new Map<string, string>();
  for (const member of members) {
    ids.set(await userIdOf(member, server), member);
  }
  const found = await keys.readiness([...ids.keys()], calls);
  return Object.fromEntries(Object.entries(found).map(([user, state]) => [ids.get(user) ?? user, state]));
}
