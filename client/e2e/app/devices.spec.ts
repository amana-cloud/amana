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
  const account = await mailbox.openAccount();
  await account.getByRole('link', { name: 'Mes appareils' }).click();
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
