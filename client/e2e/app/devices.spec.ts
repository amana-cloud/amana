import type { Page } from '@playwright/test';
import { api, signedIn, token } from '../stack/stack';
import { expect, test } from './test';

test('mail and calendar manage the same account devices when Timu is offline', async ({ mailbox, page }) => {
  await page.route(
    (url) => url.pathname.startsWith('/timu/'),
    (route) => route.fulfill({ status: 503 }),
  );
  const name = `Portable ${Date.now()}`;
  // Registration happens in the mail before the device page is ever opened.
  await expect
    .poll(() => page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('amana.device.v2.'))))
    .toBe(true);
  const fingerprint = await page.evaluate(() => {
    const marker = Object.keys(localStorage).find((key) => key.startsWith('amana.device.v2.'));
    return marker && localStorage.getItem(marker);
  });
  expect(fingerprint).toMatch(/^[A-Za-z0-9+/]{43}$/);
  const account = await mailbox.openAccount();
  const listed = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/api/me/devices' && response.request().method() === 'GET',
  );
  await account.getByRole('link', { name: 'Mes appareils' }).click();
  expect(await (await listed).json()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ed25519: fingerprint, curve25519: expect.stringMatching(/^[A-Za-z0-9+/]{43}$/) }),
    ]),
  );
  await expect(page).toHaveURL(/\/account\/devices$/);
  const devicesPage = page.getByRole('main', { name: 'Mes appareils' });
  await expect(devicesPage.getByText(/^Chrome · .+ \(ce navigateur\)$/)).toBeVisible();
  await devicesPage.getByRole('button', { name: 'Renommer' }).click();
  await devicesPage.getByLabel('Nom de cet appareil').fill(name);
  await devicesPage.getByRole('button', { name: 'Enregistrer', exact: true }).click();
  await expect(devicesPage.getByText(`${name} (ce navigateur)`)).toBeVisible();
  await page.reload();
  await expect(devicesPage.getByText(`${name} (ce navigateur)`)).toBeVisible();
  await page.goBack();

  await (await mailbox.sidebarButton('Applications')).click();
  const apps = page.getByRole('dialog', { name: 'Applications' });
  await apps.getByRole('link', { name: 'Agenda' }).click();
  await page.getByRole('button', { name: 'Applications', exact: true }).filter({ visible: true }).click();
  await apps.getByRole('link', { name: 'Mes appareils' }).click();
  await expect(devicesPage.getByText(`${name} (ce navigateur)`)).toBeVisible();
  await devicesPage.getByRole('button', { name: `Oublier ${name}` }).click();
  await expect(devicesPage.getByText(`${name} (ce navigateur)`)).toHaveCount(0);
  await page.reload();
  await expect(devicesPage.getByRole('button', { name: 'Renommer' })).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/calendar$/);
  await page.goto('/account/devices');
  await expect(devicesPage.getByRole('heading', { name: 'Mes appareils' })).toBeVisible();
  await expect(devicesPage.getByRole('button', { name: 'Retour' })).toHaveCount(0);
  const navigation = page.getByRole('navigation', { name: 'Applications' }).filter({ visible: true });
  await expect(navigation.getByRole('link', { name: 'Agenda' })).toBeVisible();
  await navigation.getByRole('link', { name: 'Mail', exact: true }).click();
  await expect(mailbox.list).toBeVisible();
});

/** This browser's device ID once registered with its keys, and its account's crypto user ID. */
async function thisDevice(page: Page, username: string) {
  await expect
    // Registered once the crypto SDK has loaded and the keys are published: a while, on a busy stack.
    .poll(() => page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('amana.device.v2.'))), {
      timeout: 30_000,
    })
    .toBe(true);
  const marker = await page.evaluate(() => Object.keys(localStorage).find((key) => key.startsWith('amana.device.v2.')));
  const id = (marker as string).split('.').at(-1) as string;
  const { body } = await api(username, '/api/me/crypto');
  return { id, user: (body as { user_id: string }).user_id };
}

/** A one-time key of the device, claimed as any colleague would: whether it was its fallback key. */
async function claim(username: string, user: string, id: string): Promise<'one-time' | 'fallback' | null> {
  const { body } = await api(username, '/api/me/crypto/keys/claim', {
    method: 'POST',
    body: { one_time_keys: { [user]: { [id]: 'signed_curve25519' } } },
  });
  const keys = (body as { one_time_keys: Record<string, Record<string, Record<string, { fallback?: boolean }>>> })
    .one_time_keys[user]?.[id];
  const [key] = Object.values(keys ?? {});
  return key ? (key.fallback ? 'fallback' : 'one-time') : null;
}

test('the browser publishes a fallback key and new one-time keys once its own are claimed', async ({
  mailbox,
  page,
}) => {
  test.setTimeout(150_000);
  const { username } = mailbox.person;
  const { id, user } = await thisDevice(page, username);
  // New one-time keys held back for now: the browser would publish them as soon as some are claimed.
  const uploads = `**/api/me/devices/${id}/keys`;
  await page.route(uploads, (route) => {
    const upload = route.request().postDataJSON() as { one_time_keys?: Record<string, unknown> };
    return Object.keys(upload.one_time_keys ?? {}).length ? route.fulfill({ status: 503 }) : route.fallback();
  });
  // Its one-time keys all claimed, the fallback key it published when it synced is handed out.
  await expect
    .poll(async () => await claim(username, user, id), { timeout: 60_000, intervals: [100] })
    .toBe('fallback');
  await page.unroute(uploads);
  await expect
    .poll(async () => await claim(username, user, id), { timeout: 75_000, intervals: [1_000] })
    .toBe('one-time');
});

test('one tab syncs the device at a time, and another takes over when it closes', async ({ mailbox, page }) => {
  const { id } = await thisDevice(page, mailbox.person.username);
  const syncs = new Map<Page, number>();
  const count = (tab: Page) =>
    tab.on('request', (request) => {
      if (new URL(request.url()).pathname === `/api/me/devices/${id}/sync`) {
        syncs.set(tab, (syncs.get(tab) ?? 0) + 1);
      }
    });
  count(page);
  const other = await page.context().newPage();
  count(other);
  await other.goto('/');
  await expect(other.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
  // Each long wait of the first tab ends with a sync of its own; the other tab waits its turn.
  await page.waitForTimeout(3_000);
  expect(syncs.get(other) ?? 0).toBe(0);
  await page.close();
  await expect.poll(() => syncs.get(other) ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
});

test('the devices page shows this browser once it is registered, opened before it was', async ({ mailbox, page }) => {
  await thisDevice(page, mailbox.person.username);
  // A browser seen for the first time: nothing of the device kept, the devices page opened first.
  await page.evaluate(async () => {
    for (const key of Object.keys(localStorage).filter((key) => key.startsWith('amana.device.'))) {
      localStorage.removeItem(key);
    }
    for (const { name } of await indexedDB.databases()) {
      if (name?.includes('amana.crypto.')) {
        indexedDB.deleteDatabase(name);
      }
    }
  });
  await page.goto('/account/devices');
  const devicesPage = page.getByRole('main', { name: 'Mes appareils' });
  await expect(devicesPage.getByText(/\(ce navigateur\)$/)).toBeVisible({ timeout: 30_000 });
});

/** Reads the account's data as this browser's device. */
async function accountData(page: Page, username: string, id: string) {
  const secret = await page.evaluate(
    (id) =>
      localStorage.getItem(
        Object.keys(localStorage).find((key) => key.endsWith(`.${id}`) && key.startsWith('amana.device.secret.')) ?? '',
      ) as string,
    id,
  );
  const headers = async () => ({
    authorization: `Bearer ${await token(username)}`,
    'x-amana-device': `${id} ${secret}`,
    'content-type': 'application/json',
  });
  const read = async (type: string) => {
    const response = await fetch(`http://127.0.0.1:5317/api/me/crypto/account_data/${type}`, {
      headers: await headers(),
    });
    return ((await response.json()) as { content: Record<string, unknown> }).content;
  };
  read.keep = async (type: string, content: unknown) => {
    const response = await fetch(`http://127.0.0.1:5317/api/me/crypto/account_data/${type}`, {
      method: 'PUT',
      headers: await headers(),
      body: JSON.stringify({ content }),
    });
    expect(response.ok).toBe(true);
  };
  return read;
}

test('the account gets its encryption identity from the devices page, its private keys kept under the recovery key', async ({
  mailbox,
  page,
}) => {
  // Signed in, the device registered, then the identity: more than the default on a busy stack.
  test.setTimeout(60_000);
  const { username } = mailbox.person;
  const { id, user } = await thisDevice(page, username);
  await page.goto('/account/devices');
  const panel = page.getByRole('region', { name: 'Chiffrement de bout en bout' });
  await panel.getByRole('button', { name: 'Créer l’identité de chiffrement' }).click();
  const recoveryKey = (await panel.getByTestId('recovery-key').textContent()) as string;
  expect(recoveryKey).toMatch(/^E[1-9A-HJ-NP-Za-km-z]{3}( [1-9A-HJ-NP-Za-km-z]{4}){11}$/);
  // Nothing made before the key is said kept.
  const finish = panel.getByRole('button', { name: 'Terminer' });
  await expect(finish).toBeDisabled();
  await panel.getByLabel('J’ai conservé ma clé de récupération en lieu sûr').check();
  await finish.click();
  await expect(panel.getByText('L’identité de chiffrement de votre compte est en place.')).toBeVisible({
    timeout: 30_000,
  });
  // Published, and this browser signed by its self-signing key.
  const { body } = await api(username, '/api/me/crypto/keys/query', {
    method: 'POST',
    body: { device_keys: { [user]: [id] } },
  });
  const found = body as {
    master_keys: Record<string, unknown>;
    self_signing_keys: Record<string, { keys: Record<string, string> }>;
    device_keys: Record<string, Record<string, { signatures: Record<string, Record<string, string>> }>>;
  };
  expect(found.master_keys[user]).toBeTruthy();
  const [selfSigning] = Object.keys(found.self_signing_keys[user].keys);
  expect(found.device_keys[user][id].signatures[user][selfSigning]).toBeTruthy();
  // The master key's private seed comes back from the server with the recovery key alone.
  const read = await accountData(page, username, id);
  const { key: keyId } = (await read('m.secret_storage.default_key')) as { key: string };
  const description = await read(`m.secret_storage.key.${keyId}`);
  const master = (await read('m.cross_signing.master')) as { encrypted: Record<string, unknown> };
  const opened = await page.evaluate(
    async ({ recoveryKey, description, encrypted }) => {
      const path = '/src/account/secretStorage.ts';
      const storage = await import(/* @vite-ignore */ path);
      const key = storage.decodeRecoveryKey(recoveryKey);
      return {
        isKey: await storage.isKey(key, description),
        seed: await storage.decrypt(key, 'm.cross_signing.master', encrypted),
      };
    },
    { recoveryKey, description, encrypted: master.encrypted[keyId] },
  );
  expect(opened.isKey).toBe(true);
  expect(opened.seed).toMatch(/^[A-Za-z0-9+/]{43}$/);
});

test('a recovery key chosen already is the only one that finishes the identity, and nothing is made before it is given', async ({
  mailbox,
  page,
}) => {
  // Signed in, the device registered, then the identity: more than the default on a busy stack.
  test.setTimeout(60_000);
  const { username } = mailbox.person;
  const { id, user } = await thisDevice(page, username);
  // As an attempt that stopped leaves it: the key chosen, the identity not made.
  const keep = (await accountData(page, username, id)).keep;
  await keep('m.secret_storage.default_key', { key: 'chosen-elsewhere' });
  await page.goto('/account/devices');
  const panel = page.getByRole('region', { name: 'Chiffrement de bout en bout' });
  await expect(panel.getByText('L’identité a été commencée avec une clé de récupération')).toBeVisible({
    timeout: 30_000,
  });
  await expect(panel.getByRole('button', { name: 'Créer l’identité de chiffrement' })).toHaveCount(0);
  const typed = panel.getByLabel('Clé de récupération');
  await typed.fill('not a key');
  await panel.getByRole('button', { name: 'Terminer' }).click();
  await expect(panel.getByRole('alert')).toHaveText('Ce n’est pas une clé de récupération : vérifiez la saisie.');
  const another = await page.evaluate(async () => {
    const path = '/src/account/secretStorage.ts';
    const storage = await import(/* @vite-ignore */ path);
    return storage.encodeRecoveryKey(storage.newKey()) as string;
  });
  await typed.fill(another);
  await panel.getByRole('button', { name: 'Terminer' }).click();
  await expect(panel.getByRole('alert')).toHaveText('Ce n’est pas la clé de récupération de votre compte.', {
    timeout: 30_000,
  });
  const { body } = await api(username, '/api/me/crypto/keys/query', {
    method: 'POST',
    body: { device_keys: { [user]: [] } },
  });
  expect((body as { master_keys?: Record<string, unknown> }).master_keys?.[user]).toBeUndefined();
});

/** Makes the account's identity from this browser's devices page: its recovery key. */
async function makeIdentity(page: Page): Promise<string> {
  await page.goto('/account/devices');
  const panel = page.getByRole('region', { name: 'Chiffrement de bout en bout' });
  await panel.getByRole('button', { name: 'Créer l’identité de chiffrement' }).click();
  const recoveryKey = (await panel.getByTestId('recovery-key').textContent()) as string;
  await panel.getByLabel('J’ai conservé ma clé de récupération en lieu sûr').check();
  await panel.getByRole('button', { name: 'Terminer' }).click();
  await expect(panel.getByText('L’identité de chiffrement de votre compte est en place.')).toBeVisible({
    timeout: 30_000,
  });
  return recoveryKey;
}

/** The account's master key and the devices its self-signing key signed, as the server has them. */
async function published(username: string, user: string) {
  const { body } = await api(username, '/api/me/crypto/keys/query', {
    method: 'POST',
    body: { device_keys: { [user]: [] } },
  });
  const found = body as {
    master_keys: Record<string, { keys: Record<string, string> }>;
    self_signing_keys: Record<string, { keys: Record<string, string> }>;
    device_keys: Record<string, Record<string, { signatures?: Record<string, Record<string, string>> }>>;
  };
  const [selfSigning] = Object.keys(found.self_signing_keys[user].keys);
  return {
    master: Object.values(found.master_keys[user].keys)[0],
    signed: Object.entries(found.device_keys[user])
      .filter(([, device]) => device.signatures?.[user]?.[selfSigning])
      .map(([id]) => id),
  };
}

test('another browser is verified with the recovery key, and the devices page says which are', async ({
  browser,
  mailbox,
  page,
}) => {
  test.setTimeout(120_000);
  const { username } = mailbox.person;
  const first = await thisDevice(page, username);
  const recoveryKey = await makeIdentity(page);
  const other = await signedIn(browser, username);
  const second = await thisDevice(other, username);
  await other.goto('/account/devices');
  const verify = other.getByRole('region', { name: 'Vérifier ce navigateur' });
  await expect(verify).toBeVisible({ timeout: 30_000 });
  const typed = verify.getByLabel('Clé de récupération');
  // Another key opens nothing.
  const another = await other.evaluate(async () => {
    const path = '/src/account/secretStorage.ts';
    const storage = await import(/* @vite-ignore */ path);
    return storage.encodeRecoveryKey(storage.newKey()) as string;
  });
  await typed.fill(another);
  await verify.getByRole('button', { name: 'Vérifier' }).click();
  await expect(verify.getByRole('alert')).toHaveText('Ce n’est pas la clé de récupération de votre compte.', {
    timeout: 30_000,
  });
  await typed.fill(recoveryKey);
  await verify.getByRole('button', { name: 'Vérifier' }).click();
  const panel = other.getByRole('region', { name: 'Chiffrement de bout en bout' });
  await expect(panel.getByText('L’identité de chiffrement de votre compte est en place.')).toBeVisible({
    timeout: 30_000,
  });
  await expect(verify).toHaveCount(0);
  expect((await published(username, first.user)).signed.sort()).toEqual([first.id, second.id].sort());
  // Both said verified, once the page reads the identity again.
  await other.reload();
  await expect(other.getByRole('main', { name: 'Mes appareils' }).getByText('vérifié', { exact: true })).toHaveCount(
    2,
    { timeout: 30_000 },
  );
});

test('a browser without the recovery key makes the account a new identity with its password', async ({
  browser,
  mailbox,
  page,
}) => {
  test.setTimeout(120_000);
  const { username } = mailbox.person;
  const first = await thisDevice(page, username);
  await makeIdentity(page);
  const before = await published(username, first.user);
  const other = await signedIn(browser, username);
  const second = await thisDevice(other, username);
  await other.goto('/account/devices');
  const verify = other.getByRole('region', { name: 'Vérifier ce navigateur' });
  await verify.getByRole('button', { name: 'Je n’ai plus ma clé de récupération' }).click({ timeout: 30_000 });
  await verify.getByRole('button', { name: 'Afficher la nouvelle clé de récupération' }).click();
  await verify.getByLabel('J’ai conservé ma clé de récupération en lieu sûr').check();
  const password = verify.getByLabel('Mot de passe de votre compte');
  await password.fill('not-the-password');
  await verify.getByRole('button', { name: 'Réinitialiser l’identité' }).click();
  await expect(verify.getByRole('alert')).toHaveText('Ce n’est pas le mot de passe de votre compte.', {
    timeout: 30_000,
  });
  // Nothing replaced by a wrong password.
  expect((await published(username, first.user)).master).toBe(before.master);
  await password.fill('amana-dev');
  await verify.getByRole('button', { name: 'Réinitialiser l’identité' }).click();
  const panel = other.getByRole('region', { name: 'Chiffrement de bout en bout' });
  await expect(panel.getByText('L’identité de chiffrement de votre compte est en place.')).toBeVisible({
    timeout: 30_000,
  });
  // A new identity, which signs this browser alone: the first one has to be verified again.
  const after = await published(username, first.user);
  expect(after.master).not.toBe(before.master);
  expect(after.signed).toEqual([second.id]);
  // The first browser, whose keys are no longer the account's, is asked to verify itself.
  await page.goto('/account/devices');
  await expect(page.getByRole('region', { name: 'Vérifier ce navigateur' })).toBeVisible({ timeout: 30_000 });
});
