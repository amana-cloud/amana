import { expect, test } from '@playwright/test';

/** The secret storage module, as the page loads it. */
type Storage = typeof import('../../src/account/secretStorage');
const MODULE = '/src/account/secretStorage.ts';

test('a recovery key is read back as typed, and a mistyped one is refused', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async (path) => {
    const storage: Storage = await import(/* @vite-ignore */ path);
    // A fixed key: a character changed can keep the parity of some keys, not of this one.
    const key = Uint8Array.from({ length: 32 }, (_, i) => i * 7);
    const typed = storage.encodeRecoveryKey(key);
    const back = storage.decodeRecoveryKey(typed);
    // One character changed: its parity byte refuses it.
    const last = typed.at(-1) === 'a' ? 'b' : 'a';
    return {
      typed,
      same: back?.every((byte, i) => byte === key[i]) ?? false,
      spaced: storage.decodeRecoveryKey(typed.replaceAll(' ', '')) !== null,
      mistyped: storage.decodeRecoveryKey(typed.slice(0, -1) + last),
    };
  }, MODULE);
  expect(result.typed).toMatch(/^E[1-9A-HJ-NP-Za-km-z]{3}( [1-9A-HJ-NP-Za-km-z]{4}){11}$/);
  expect(result.same).toBe(true);
  expect(result.spaced).toBe(true);
  expect(result.mistyped).toBeNull();
});

test('a secret opens with its key and name alone, and the key is told by its description', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async (path) => {
    const storage: Storage = await import(/* @vite-ignore */ path);
    const key = storage.newKey();
    const other = storage.newKey();
    const name = 'm.cross_signing.master';
    const sealed = await storage.encrypt(key, name, 'the secret');
    const again = await storage.encrypt(key, name, 'the secret');
    const another = await storage.encrypt(key, name, 'another secret');
    const description = await storage.describeKey(key);
    // Made from the key again, as on another device.
    const copy = Uint8Array.from(key);
    return {
      opened: await storage.decrypt(key, name, sealed),
      wrongKey: await storage.decrypt(other, name, sealed),
      wrongName: await storage.decrypt(key, 'm.cross_signing.self_signing', sealed),
      sameAgain: JSON.stringify(sealed) === JSON.stringify(again),
      ivShared: sealed.iv === another.iv,
      bit63: atob(sealed.iv).charCodeAt(8) & 0x80,
      isKey: await storage.isKey(key, description),
      isOther: await storage.isKey(other, description),
      sameId: (await storage.keyIdOf(key)) === (await storage.keyIdOf(copy)),
      otherId: (await storage.keyIdOf(key)) === (await storage.keyIdOf(other)),
    };
  }, MODULE);
  expect(result).toEqual({
    opened: 'the secret',
    wrongKey: null,
    wrongName: null,
    sameAgain: true,
    ivShared: false,
    bit63: 0,
    isKey: true,
    isOther: false,
    sameId: true,
    otherId: false,
  });
});
