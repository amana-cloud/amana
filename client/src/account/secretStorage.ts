// The account's secrets, kept on the server encrypted by its recovery key, as Matrix's secret
// storage has it (`m.secret_storage.v1.aes-hmac-sha2`): the crypto SDK does not do it, WebCrypto
// does. The recovery key never leaves the person: the server keeps what it cannot read.

export const ALGORITHM = 'm.secret_storage.v1.aes-hmac-sha2';

/** Bytes WebCrypto takes. */
export type Bytes = Uint8Array<ArrayBuffer>;

/** A secret, encrypted for one key: base64, padded. */
export interface Encrypted {
  iv: string;
  ciphertext: string;
  mac: string;
}

/** What says which key the secrets are for, and lets a key typed in be checked against it. */
export interface KeyDescription {
  algorithm: typeof ALGORITHM;
  iv: string;
  mac: string;
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** What a recovery key starts with, before its 32 bytes. */
const PREFIX = [0x8b, 0x01];

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unbase64 = (text: string): Bytes => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

function base58(bytes: Uint8Array): string {
  let number = 0n;
  for (const byte of bytes) {
    number = number * 256n + BigInt(byte);
  }
  let text = '';
  while (number > 0n) {
    text = BASE58[Number(number % 58n)] + text;
    number /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) {
      break;
    }
    text = `1${text}`;
  }
  return text;
}

function unbase58(text: string): Bytes | null {
  let number = 0n;
  for (const char of text) {
    const digit = BASE58.indexOf(char);
    if (digit < 0) {
      return null;
    }
    number = number * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (number > 0n) {
    bytes.unshift(Number(number % 256n));
    number /= 256n;
  }
  for (const char of text) {
    if (char !== '1') {
      break;
    }
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** A new recovery key: 32 random bytes. */
export function newKey(): Bytes {
  return crypto.getRandomValues(new Uint8Array(32));
}

/** The recovery key as the person keeps it: base58, its prefix and parity byte, in groups of four. */
export function encodeRecoveryKey(key: Uint8Array): string {
  const bytes = [...PREFIX, ...key];
  const parity = bytes.reduce((xor, byte) => xor ^ byte, 0);
  return base58(Uint8Array.from([...bytes, parity]))
    .replace(/(.{4})/g, '$1 ')
    .trim();
}

/** The key a recovery key the person typed holds; null when it is not one. */
export function decodeRecoveryKey(typed: string): Bytes | null {
  const bytes = unbase58(typed.replace(/\s+/g, ''));
  if (!bytes || bytes.length !== PREFIX.length + 32 + 1) {
    return null;
  }
  if (bytes.reduce((xor, byte) => xor ^ byte, 0) !== 0 || bytes[0] !== PREFIX[0] || bytes[1] !== PREFIX[1]) {
    return null;
  }
  return bytes.slice(PREFIX.length, PREFIX.length + 32);
}

/** The AES and HMAC keys for one secret, by its name. */
async function keysFor(key: Bytes, name: string) {
  const base = await crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveBits']);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new TextEncoder().encode(name) },
      base,
      512,
    ),
  );
  const aes = await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-CTR', false, ['encrypt', 'decrypt']);
  const hmac = await crypto.subtle.importKey('raw', bits.slice(32), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
  return { aes, hmac };
}

/**
 * Encrypts a secret named `name` for the key. Its IV comes from the secret itself, as in SIV: the
 * same secret gives the same result, so that writing it again changes nothing, and two secrets never
 * share an IV.
 */
export async function encrypt(key: Bytes, name: string, secret: string, iv?: Bytes): Promise<Encrypted> {
  const { aes, hmac } = await keysFor(key, name);
  const plain = new TextEncoder().encode(secret);
  const counter =
    iv ??
    new Uint8Array(
      await crypto.subtle.sign('HMAC', hmac, new Uint8Array([...new TextEncoder().encode('iv'), ...plain])),
    ).slice(0, 16);
  // Bit 63 cleared: the counter cannot wrap within a message.
  counter[8] &= 0x7f;
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter, length: 64 }, aes, plain));
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, ciphertext));
  return { iv: base64(counter), ciphertext: base64(ciphertext), mac: base64(mac) };
}

/** The secret named `name`, encrypted for the key; null when the key or the secret is not the right one. */
export async function decrypt(key: Bytes, name: string, encrypted: Encrypted): Promise<string | null> {
  try {
    const { aes, hmac } = await keysFor(key, name);
    const ciphertext = unbase64(encrypted.ciphertext);
    if (!(await crypto.subtle.verify('HMAC', hmac, unbase64(encrypted.mac), ciphertext))) {
      return null;
    }
    const counter = unbase64(encrypted.iv);
    const plain = await crypto.subtle.decrypt({ name: 'AES-CTR', counter, length: 64 }, aes, ciphertext);
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

const ZEROS = '\0'.repeat(32);

/** What describes the key: 32 zero bytes encrypted under an empty name, whose MAC a key is checked by. */
export async function describeKey(key: Bytes): Promise<KeyDescription> {
  const { iv, mac } = await encrypt(key, '', ZEROS);
  return { algorithm: ALGORITHM, iv, mac };
}

/** Whether a key is the one the description describes. */
export async function isKey(key: Bytes, description: KeyDescription): Promise<boolean> {
  if (description.algorithm !== ALGORITHM) {
    return false;
  }
  const { mac } = await encrypt(key, '', ZEROS, unbase64(description.iv));
  return mac.replace(/=+$/, '') === description.mac.replace(/=+$/, '');
}

/** The key's ID, as secret storage names it: from the key, so that the same key keeps its name. */
export async function keyIdOf(key: Bytes): Promise<string> {
  const label = new TextEncoder().encode('amana secret storage key id');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array([...label, ...key])));
  return base64(digest).replace(/[+/=]/g, '').slice(0, 24);
}
