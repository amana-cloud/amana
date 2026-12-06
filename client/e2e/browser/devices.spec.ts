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

test('device keys survive a reload, upgrade a legacy device and rotate its ID after key loss', async ({
  page,
  browser,
}) => {
  const subject = 'alice';
  const legacy = '550e8400-e29b-41d4-a716-446655440000';
  type Row = { id: string; name: string; ed25519?: string; curve25519?: string };
  const registry = new Map<string, Row>([[legacy, { id: legacy, name: 'Portable' }]]);
  const enroll = async (tab: Page) => {
    await tab.route('**/registry', async (route) => {
      const request = route.request();
      if (request.method() === 'PUT') {
        const { id, ...fields } = request.postDataJSON();
        registry.set(id, { ...registry.get(id), ...fields, id });
      }
      await route.fulfill({ json: [...registry.values()] });
    });
    return tab.evaluate(async (subject) => {
      const path = '/src/account/registerBrowser.ts';
      const { registerBrowser } = await import(/* @vite-ignore */ path);
      const put = (data: unknown) => fetch('/registry', { method: 'PUT', body: JSON.stringify(data) });
      return registerBrowser(
        {
          settings: () => ({ id: subject }),
          devices: () => fetch('/registry').then((r) => r.json()),
          registerDevice: (id: string, name: string) => put({ id, name }),
          publishDeviceKeys: (id: string, keys: object) => put({ id, ...keys }),
        },
        'Browser',
      );
    }, subject);
  };
  await page.goto('/');
  await page.evaluate((id) => {
    localStorage.setItem('amana.device.alice', id);
    localStorage.setItem(`amana.device.registered.alice.${id}`, '1');
  }, legacy);
  expect(await enroll(page)).toBe(legacy);
  const original = { ...registry.get(legacy) };
  expect(original).toMatchObject({
    name: 'Portable',
    ed25519: expect.stringMatching(/^.{43}$/),
    curve25519: expect.stringMatching(/^.{43}$/),
  });
  await page.reload();
  expect(await enroll(page)).toBe(legacy);
  const other = await browser.newContext({ baseURL: page.url() });
  const second = await other.newPage();
  await second.goto('/');
  const secondId = await enroll(second);
  expect(secondId).not.toBe(legacy);
  expect(registry.get(secondId)?.ed25519).not.toBe(original.ed25519);
  await other.close();
  await page.evaluate(async () => {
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
  const replacement = await enroll(page);
  expect(replacement).not.toBe(legacy);
  expect(registry.get(replacement)?.ed25519).not.toBe(original.ed25519);
  expect(registry.get(legacy)).toEqual(original);
});
