import { cleanUp, expect, PREFIX, signedIn, signIn, test } from './stack';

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

test('signing out goes back to sign-in, and stays signed out', async ({ page }) => {
  await signIn(page, 'moi');
  await page.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
});
