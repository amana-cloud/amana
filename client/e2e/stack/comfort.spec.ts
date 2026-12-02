import type { Page } from '@playwright/test';
import { activeScript, deliver, expect, PREFIX, signIn, test } from './stack';

const openSettings = async (page: Page) => {
  await page.getByRole('complementary').getByRole('button', { name: 'Paramètres' }).click();
  return page.getByRole('dialog', { name: 'Paramètres' });
};

test('a signature is kept by the mail server and signs a new message', async ({ page }) => {
  await signIn(page, 'camille');
  const signature = `Camille Laurent\n${PREFIX} ${Date.now()}`;
  const save = async (text: string) => {
    const settings = await openSettings(page);
    const field = settings.getByRole('group', { name: 'Signature pour camille@amana.test' });
    await field.getByRole('textbox').fill(text);
    await field.getByRole('button', { name: 'Enregistrer' }).click();
    await expect(field.getByRole('status')).toHaveText('Signature enregistrée.');
    await settings.getByRole('button', { name: 'Fermer' }).click();
  };
  await save(signature);
  try {
    // Read back from the server.
    await page.reload();
    await page.getByRole('complementary').getByRole('button', { name: 'Nouveau message' }).click();
    const composer = page
      .getByRole('dialog')
      .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
    await expect(composer.getByPlaceholder('Votre message…')).toHaveValue(`\n\n-- \n${signature}`);
    await composer.getByRole('button', { name: 'Supprimer le brouillon' }).click();
  } finally {
    await save('');
  }
});

test('the automatic reply set in the settings is the one the mail server runs', async ({ page }) => {
  await signIn(page, 'camille');
  const text = `${PREFIX} absente ${Date.now()}`;
  const settings = await openSettings(page);
  const section = settings.getByRole('region', { name: 'Réponse automatique' });
  const toggle = section.getByRole('switch', { name: /Répondre automatiquement/ });
  try {
    await toggle.check();
    await section.getByLabel('Message').fill(text);
    await section.getByRole('button', { name: 'Enregistrer' }).click();
    await expect(section.getByRole('status')).toHaveText('Réponse automatique enregistrée.');
    // In Amana's own Sieve script, the one that runs.
    const script = await activeScript('camille');
    expect(script?.name).toBe('amana');
    expect(script?.text).toContain(`vacation :days 1 "${text}";`);
  } finally {
    if (await toggle.isChecked()) {
      await toggle.uncheck();
      await section.getByRole('button', { name: 'Enregistrer' }).click();
      await expect(section.getByRole('status')).toBeVisible();
    }
  }
  expect(await activeScript('camille')).toBeNull();
});

test('a message arriving while the page is in the background is notified; the notification opens it', async ({
  page,
}) => {
  // The page in the background, and the browser's notifications recorded.
  await page.addInitScript(() => {
    Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
    const shown: { title: string; body: string; click: () => void }[] = [];
    (window as unknown as { shown: typeof shown }).shown = shown;
    class FakeNotification {
      static permission: NotificationPermission = 'granted';
      static requestPermission = async () => 'granted' as NotificationPermission;
      onclick: (() => void) | null = null;
      constructor(title: string, options?: NotificationOptions) {
        shown.push({ title, body: options?.body ?? '', click: () => this.onclick?.() });
      }
      close() {}
    }
    Object.defineProperty(window, 'Notification', { value: FakeNotification, configurable: true });
  });
  await signIn(page, 'camille');
  const settings = await openSettings(page);
  await settings.getByRole('switch', { name: /Nouveaux messages/ }).check();
  await settings.getByRole('button', { name: 'Fermer' }).click();

  const subject = `${PREFIX} notifié ${Date.now()}`;
  await deliver(
    'camille',
    [
      'From: Nora Chevalier <nora@client.example>',
      'To: camille@amana.test',
      `Subject: ${subject}`,
      `Message-ID: <notified-${Date.now()}@client.example>`,
      '',
      'Un message à ne pas manquer.',
    ].join('\n'),
  );
  const shown = () => page.evaluate(() => (window as unknown as { shown: { title: string; body: string }[] }).shown);
  await expect
    .poll(async () => (await shown()).map((n) => [n.title, n.body]), { timeout: 15_000 })
    .toContainEqual(['Nora Chevalier', subject]);

  await page.evaluate((s) => {
    const all = (window as unknown as { shown: { body: string; click: () => void }[] }).shown;
    all.find((n) => n.body === s)?.click();
  }, subject);
  await expect(page.getByRole('heading', { level: 1, name: subject })).toBeVisible();
});
