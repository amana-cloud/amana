import { expect, test } from './test';

test('mail and calendar manage the same account devices when Timu is offline', async ({ mailbox, page }) => {
  await page.route(
    (url) => url.pathname.startsWith('/timu/'),
    (route) => route.fulfill({ status: 503 }),
  );
  const name = `Portable ${Date.now()}`;
  // Registration happens in the mail before the device page is ever opened.
  await expect
    .poll(() =>
      page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('amana.device.registered.'))),
    )
    .toBe(true);
  const fingerprint = await page.evaluate(() => {
    const marker = Object.keys(localStorage).find((key) => key.startsWith('amana.device.registered.'));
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
