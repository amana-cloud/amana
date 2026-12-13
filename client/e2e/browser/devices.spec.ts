import { expect, type Page, test } from '@playwright/test';

function identifier(page: Page, subject: string) {
  return page.evaluate(async (subject) => {
    const path = '/src/account/browserId.ts';
    const { browserId } = await import(/* @vite-ignore */ path);
    return browserId(subject) as Promise<string>;
  }, subject);
}

test('device registration shares a browser identifier across tabs only for the same account', async ({
  context,
  page,
}) => {
  const tab = await context.newPage();
  await Promise.all([page.goto('/'), tab.goto('/')]);
  const [first, second] = await Promise.all([identifier(page, 'alice'), identifier(tab, 'alice')]);
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(second).toBe(first);
  await page.reload();
  expect(await identifier(page, 'alice')).toBe(first);
  expect(await identifier(page, 'lea')).not.toBe(first);
});

test('an existing Timu browser is recognized by the account registry', async ({ page }) => {
  await page.goto('/');
  const id = await page.evaluate(() => {
    const id = crypto.randomUUID();
    localStorage.setItem('amana.timu.device.alice', id);
    return id;
  });
  expect(await identifier(page, 'alice')).toBe(id);
  expect(await identifier(page, 'lea')).not.toBe(id);
});

type Row = { id: string; name: string; ed25519?: string; curve25519?: string; userId?: string; oneTimeKeys?: number };

const USER_ID = '@2bd806c97f0e00af1a1fc3328fa763a9269723c8db8fac4f93af71db186d6e90:amana.test';

/** The secret the registry gives each device it creates, and asks for when the device publishes keys. */
const secretOf = (id: string) => `secret-${id}`;

/**
 * Registers the page's browser against a registry kept here, which refuses forgotten IDs. A device
 * in `forgottenAtUpload` is forgotten by another session when it publishes its keys; one in
 * `unforgettable` cannot be forgotten for now.
 */
function enrollment(
  registry: Map<string, Row>,
  subject = 'alice',
  forgotten = new Set<string>(),
  forgottenAtUpload = new Set<string>(),
  unforgettable = new Set<string>(),
) {
  return async (tab: Page, signedIn = false) => {
    await tab.route('**/registry', async (route) => {
      const request = route.request();
      if (request.method() === 'DELETE') {
        const { id } = request.postDataJSON();
        if (unforgettable.has(id)) {
          return route.fulfill({ status: 503 });
        }
        if (registry.delete(id)) {
          forgotten.add(id);
        }
        return route.fulfill({ status: 204 });
      }
      if (request.method() !== 'PUT') {
        return route.fulfill({ json: [...registry.values()] });
      }
      const { id, name, upload, secret } = request.postDataJSON();
      if (upload && forgottenAtUpload.has(id)) {
        registry.delete(id);
        forgotten.add(id);
      }
      if (forgotten.has(id) || (upload && secret !== secretOf(id))) {
        return route.fulfill({ status: 410, json: {} });
      }
      if (!registry.has(id)) {
        registry.set(id, { id, name });
        return route.fulfill({ status: 201, json: { secret: secretOf(id) } });
      }
      const row: Row = { ...registry.get(id), id, ...(name && { name }) } as Row;
      if (upload?.device_keys) {
        const { keys, user_id } = upload.device_keys;
        Object.assign(row, { ed25519: keys[`ed25519:${id}`], curve25519: keys[`curve25519:${id}`], userId: user_id });
      }
      if (upload) {
        row.oneTimeKeys = (row.oneTimeKeys ?? 0) + Object.keys(upload.one_time_keys ?? {}).length;
      }
      registry.set(id, row);
      await route.fulfill({ json: { one_time_key_counts: { signed_curve25519: row.oneTimeKeys ?? 0 } } });
    });
    return tab.evaluate(
      async ({ subject, signedIn, userId }) => {
        const modules = ['/src/account/registerBrowser.ts', '/src/mail/source.ts'];
        const [{ registerBrowser }, { AdminError }] = await Promise.all(
          modules.map((path) => import(/* @vite-ignore */ path)),
        );
        const put = async (data: unknown) => {
          const response = await fetch('/registry', { method: 'PUT', body: JSON.stringify(data) });
          if (response.status === 410) {
            throw new AdminError('gone', 'forgotten');
          }
          return response.json();
        };
        return registerBrowser(
          {
            settings: () => ({ id: subject }),
            cryptoIdentity: async () => ({ user_id: userId }),
            devices: () => fetch('/registry').then((r) => r.json()),
            registerDevice: async (id: string, name: string) => (await put({ id, name })).secret ?? null,
            publishDeviceKeys: (id: string, secret: string, upload: unknown) => put({ id, secret, upload }),
            forgetDevice: async (id: string) => {
              const response = await fetch('/registry', { method: 'DELETE', body: JSON.stringify({ id }) });
              if (!response.ok) {
                throw new Error('unavailable');
              }
            },
          },
          'Browser',
          signedIn,
        );
      },
      { subject, signedIn, userId: USER_ID },
    );
  };
}

const marker = (page: Page, id: string) =>
  page.evaluate((id) => localStorage.getItem(`amana.device.v2.alice.${id}`), id);

const stores = (page: Page) =>
  page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name ?? '').filter(Boolean));

test('a browser that cannot run the crypto SDK is registered without keys', async ({ page }) => {
  const registry = new Map<string, Row>();
  const enroll = enrollment(registry);
  await page.route('**/*.wasm', (route) => route.abort());
  await page.goto('/');
  const id = await enroll(page);
  expect(registry.get(id)).toEqual({ id, name: expect.any(String) });
  expect(await marker(page, id)).toBe('1');
  await page.unroute('**/*.wasm');
  await page.reload();
  expect(await enroll(page)).toBe(id);
  expect(registry.get(id)).toMatchObject({ ed25519: expect.stringMatching(/^.{43}$/), userId: USER_ID });
  expect(registry.get(id)?.oneTimeKeys).toBeGreaterThan(0);
});

test('device keys survive a reload, upgrade a legacy device and replace it after key loss', async ({
  page,
  browser,
}) => {
  const legacy = '550e8400-e29b-41d4-a716-446655440000';
  const registry = new Map<string, Row>([[legacy, { id: legacy, name: 'Portable' }]]);
  const enroll = enrollment(registry);
  await page.goto('/');
  // Registered under the former crypto user ID, with its store and the secret it was given.
  await page.evaluate(
    async ({ id, secret }) => {
      localStorage.setItem('amana.device.alice', id);
      localStorage.setItem(`amana.device.secret.alice.${id}`, secret);
      localStorage.setItem(`amana.device.registered.alice.${id}`, '1');
      await new Promise<void>((resolve, reject) => {
        const opening = indexedDB.open(`amana.crypto.alice.${id}::matrix-sdk-crypto`);
        opening.onsuccess = () => {
          opening.result.close();
          resolve();
        };
        opening.onerror = () => reject(opening.error);
      });
    },
    { id: legacy, secret: secretOf(legacy) },
  );
  expect(await enroll(page)).toBe(legacy);
  expect(await stores(page)).not.toContain(`amana.crypto.alice.${legacy}::matrix-sdk-crypto`);
  expect(await stores(page)).toContain(`amana.crypto.v2.alice.${legacy}::matrix-sdk-crypto`);
  expect(await page.evaluate((id) => localStorage.getItem(`amana.device.registered.alice.${id}`), legacy)).toBeNull();
  const original = { ...registry.get(legacy) };
  expect(original).toMatchObject({
    name: 'Portable',
    ed25519: expect.stringMatching(/^.{43}$/),
    curve25519: expect.stringMatching(/^.{43}$/),
  });
  await page.reload();
  const wasm: string[] = [];
  page.on('request', (request) => request.url().includes('.wasm') && wasm.push(request.url()));
  expect(await enroll(page)).toBe(legacy);
  // Published keys whose store is still here do not load the crypto SDK.
  expect(wasm).toEqual([]);
  const other = await browser.newContext({ baseURL: page.url() });
  const second = await other.newPage();
  await second.goto('/');
  const secondId = await enroll(second);
  expect(secondId).not.toBe(legacy);
  expect(registry.get(secondId)?.ed25519).not.toBe(original.ed25519);
  await other.close();
  await dropStores(page);
  const replacement = await enroll(page);
  expect(replacement).not.toBe(legacy);
  expect(registry.get(replacement)?.ed25519).not.toBe(original.ed25519);
  // The device it replaces, its keys lost, is forgotten; its name goes on.
  expect(registry.has(legacy)).toBe(false);
  expect(registry.get(replacement)?.name).toBe('Portable');
  expect((await stores(page)).filter((name) => name.includes(legacy))).toEqual([]);
  expect(await marker(page, legacy)).toBeNull();
});

test('a forgotten browser stays forgotten, then comes back as a new device with a new store at sign-in', async ({
  page,
}) => {
  const registry = new Map<string, Row>();
  const forgotten = new Set<string>();
  const enroll = enrollment(registry, 'alice', forgotten);
  await page.goto('/');
  const id = await enroll(page);
  const original = { ...registry.get(id) };
  expect(original.ed25519).toMatch(/^.{43}$/);
  registry.delete(id);
  forgotten.add(id);
  expect(await enroll(page)).toBe(id);
  expect(registry.size).toBe(0);
  // The server refuses the forgotten ID: a new one, with new keys in a new store.
  const renewed = await enroll(page, true);
  expect(renewed).not.toBe(id);
  expect(registry.get(renewed)).toMatchObject({ name: expect.any(String), userId: USER_ID });
  expect(registry.get(renewed)?.ed25519).not.toBe(original.ed25519);
  const names = await stores(page);
  expect(names.filter((name) => name.includes(id))).toEqual([]);
  expect(names).toContain(`amana.crypto.v2.alice.${renewed}::matrix-sdk-crypto`);
  expect(await marker(page, id)).toBeNull();
  expect(await marker(page, renewed)).toBe(registry.get(renewed)?.ed25519);
  expect(await page.evaluate(() => localStorage.getItem('amana.device.alice'))).toBe(renewed);
});

test('a browser registered before devices had a secret starts again as a new device to publish its keys', async ({
  page,
}) => {
  const old = '550e8400-e29b-41d4-a716-446655440001';
  const registry = new Map<string, Row>([[old, { id: old, name: 'Portable' }]]);
  const enroll = enrollment(registry);
  await page.goto('/');
  await page.evaluate((id) => {
    localStorage.setItem('amana.device.alice', id);
    localStorage.setItem(`amana.device.v2.alice.${id}`, '1');
  }, old);
  const renewed = await enroll(page);
  expect(renewed).not.toBe(old);
  expect(registry.get(renewed)).toMatchObject({
    name: 'Portable',
    ed25519: expect.stringMatching(/^.{43}$/),
    userId: USER_ID,
  });
  expect(registry.has(old)).toBe(false);
  expect(await page.evaluate((id) => localStorage.getItem(`amana.device.secret.alice.${id}`), renewed)).toBe(
    `secret-${renewed}`,
  );
});

test('a browser that published its keys before devices had a secret starts again as a new device', async ({ page }) => {
  const registry = new Map<string, Row>();
  const enroll = enrollment(registry);
  await page.goto('/');
  const old = await enroll(page);
  const original = { ...registry.get(old) };
  expect(original.ed25519).toMatch(/^.{43}$/);
  await page.evaluate((id) => localStorage.removeItem(`amana.device.secret.alice.${id}`), old);
  const renewed = await enroll(page);
  expect(renewed).not.toBe(old);
  expect(registry.get(renewed)?.ed25519).not.toBe(original.ed25519);
  expect(registry.has(old)).toBe(false);
  expect(await enroll(page)).toBe(renewed);
});

const dropStores = (page: Page) =>
  page.evaluate(async () => {
    for (const { name } of await indexedDB.databases()) {
      if (name?.includes('amana.crypto.')) {
        await new Promise<void>((resolve, reject) => {
          const deletion = indexedDB.deleteDatabase(name);
          deletion.onsuccess = () => resolve();
          deletion.onerror = () => reject(deletion.error);
        });
      }
    }
  });

test('a browser whose keys were lost is replaced at a later load when the registry could not be read', async ({
  page,
}) => {
  const registry = new Map<string, Row>();
  const enroll = enrollment(registry);
  await page.goto('/');
  const old = await enroll(page);
  await dropStores(page);
  // The SDK makes new keys, then the registry cannot be read.
  await page.evaluate(async (userId) => {
    const path = '/src/account/registerBrowser.ts';
    const { registerBrowser } = await import(/* @vite-ignore */ path);
    const api = {
      settings: () => ({ id: 'alice' }),
      cryptoIdentity: async () => ({ user_id: userId }),
      devices: async () => {
        throw new Error('unavailable');
      },
    };
    await registerBrowser(api, 'Browser').catch(() => undefined);
  }, USER_ID);
  await page.reload();
  const renewed = await enroll(page);
  expect(renewed).not.toBe(old);
  expect(registry.has(old)).toBe(false);
  expect(await marker(page, renewed)).toBe(registry.get(renewed)?.ed25519);
});

test('a device replaced but not forgotten then is forgotten at a later load', async ({ page }) => {
  const registry = new Map<string, Row>();
  const unforgettable = new Set<string>();
  const enroll = enrollment(registry, 'alice', new Set(), new Set(), unforgettable);
  await page.goto('/');
  const old = await enroll(page);
  await dropStores(page);
  unforgettable.add(old);
  const renewed = await enroll(page);
  expect(renewed).not.toBe(old);
  expect(registry.has(old)).toBe(true);
  unforgettable.clear();
  await page.reload();
  expect(await enroll(page)).toBe(renewed);
  expect(registry.has(old)).toBe(false);
  expect(await page.evaluate(() => localStorage.getItem('amana.device.replaced.alice'))).toBeNull();
});

test('a browser whose row the registry lost, its keys already acknowledged, starts again at sign-in', async ({
  page,
}) => {
  const registry = new Map<string, Row>();
  const enroll = enrollment(registry);
  await page.goto('/');
  const old = await enroll(page);
  // Restored from before this browser registered.
  registry.delete(old);
  const renewed = await enroll(page, true);
  expect(renewed).not.toBe(old);
  expect(registry.get(renewed)?.ed25519).toMatch(/^.{43}$/);
  expect(await marker(page, renewed)).toBe(registry.get(renewed)?.ed25519);
  expect(registry.size).toBe(1);
});

test('a browser forgotten while it publishes its keys stays forgotten until sign-in', async ({ page }) => {
  const registry = new Map<string, Row>();
  const forgotten = new Set<string>();
  const forgottenAtUpload = new Set<string>();
  const enroll = enrollment(registry, 'alice', forgotten, forgottenAtUpload);
  await page.goto('/');
  const id = await identifier(page, 'alice');
  forgottenAtUpload.add(id);
  expect(await enroll(page)).toBe(id);
  expect(registry.size).toBe(0);
  forgottenAtUpload.clear();
  const renewed = await enroll(page, true);
  expect(renewed).not.toBe(id);
  expect(registry.get(renewed)?.ed25519).toMatch(/^.{43}$/);
});

test('a browser without storage nor locks is still registered, without keys, one enrollment at a time', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', { value: undefined });
    Object.defineProperty(navigator, 'locks', { value: undefined });
  });
  const registry = new Map<string, Row>();
  const enroll = enrollment(registry);
  await page.goto('/');
  const id = await enroll(page);
  expect(registry.get(id)).toEqual({ id, name: expect.any(String) });
  await page.evaluate((id) => localStorage.setItem(`amana.device.v2.alice.${id}`, 'some-fingerprint'), id);
  expect(await enroll(page)).toBeTruthy();
  // Within the tab, tasks under one name take turns.
  const order = await page.evaluate(async () => {
    const path = '/src/account/browserId.ts';
    const { alone } = await import(/* @vite-ignore */ path);
    const seen: string[] = [];
    const task = (name: string) => async () => {
      seen.push(`${name} in`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      seen.push(`${name} out`);
    };
    await Promise.all([alone('k', task('a')), alone('k', task('b'))]);
    return seen;
  });
  expect(order).toEqual(['a in', 'a out', 'b in', 'b out']);
});
