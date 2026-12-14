import { expect, type Page } from '@playwright/test';
import { api } from '../stack/stack';

// The account's encryption, as the tests set it up through the web app.

/** This browser's device ID once registered with its keys, and its account's crypto user ID. */
export async function thisDevice(page: Page, username: string) {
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

/** Makes the account's identity from this browser's devices page: its recovery key. */
export async function makeIdentity(page: Page): Promise<string> {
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
