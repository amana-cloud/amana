import type { Page } from '@playwright/test';
import { cleanUp, expect, PREFIX, setStorageLimit, signedIn, signIn, test } from './stack';

test.afterAll(() => cleanUp(['moi', 'camille']));

test('signs in through the identity provider and shows the seeded mail', async ({ page }) => {
  await signIn(page, 'moi');
  const list = page.getByRole('region', { name: 'Conversations' });
  await expect(list.getByText('Bienvenue sur Amana', { exact: true })).toBeVisible();
});

test('a message sent by one user reaches another, live', async ({ browser }) => {
  const subject = `${PREFIX} ${Date.now()}`;
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);

  await moi.getByRole('button', { name: 'Nouveau message' }).click();
  const composer = moi.getByRole('dialog', { name: 'Nouveau message' });
  await composer.getByRole('combobox').fill('camille@amana.test');
  await composer.getByRole('combobox').press('Enter');
  await composer.getByLabel('Objet').fill(subject);
  await composer.getByPlaceholder('Votre message…').fill('Envoyé par un test de bout en bout.');
  await composer.getByRole('button', { name: 'Envoyer' }).click();

  // No reload: the push from the mail server brings it in.
  const inbox = camille.getByRole('region', { name: 'Conversations' });
  await expect(inbox.getByText(subject, { exact: true })).toBeVisible({ timeout: 15_000 });
});

/** Opens the account panel of the signed-in user. */
async function openAccount(page: Page, address: string) {
  await page
    .getByRole('complementary')
    .getByRole('button', { name: new RegExp(address) })
    .click();
  const panel = page.getByRole('dialog', { name: 'Compte' });
  await expect(panel).toBeVisible();
  return panel;
}

test('the account panel shows the role and shared mailboxes from the stack', async ({ browser }) => {
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);

  // moi: amana-admin, in the "direction" group (issuerd/provision.yaml).
  const moiPanel = await openAccount(moi, 'moi@amana.test');
  await expect(moiPanel).toContainText('Admin');
  await expect(moiPanel.getByRole('region', { name: 'Boîtes partagées' })).toContainText('direction@amana.test');

  // camille: no role, in the "support" group.
  const camillePanel = await openAccount(camille, 'camille@amana.test');
  await expect(camillePanel.getByRole('region', { name: 'Boîtes partagées' })).toContainText('support@amana.test');
  await expect(camillePanel).not.toContainText('Admin');
});

test('the account panel shows the storage limit set on the mail server', async ({ page }) => {
  const limit = 5 * 1024 ** 3;
  await setStorageLimit('moi', limit);
  try {
    await signIn(page, 'moi');
    const panel = await openAccount(page, 'moi@amana.test');
    await expect(panel.getByRole('meter', { name: 'Stockage' })).toHaveAttribute('max', String(limit));
    await expect(panel).toContainText('sur 5 Go');
  } finally {
    await setStorageLimit('moi', null);
  }
});

test('signing out goes back to sign-in, and stays signed out', async ({ page }) => {
  await signIn(page, 'moi');
  const panel = await openAccount(page, 'moi@amana.test');
  await panel.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
});
