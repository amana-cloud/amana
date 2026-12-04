import { ensurePerson } from '../fixtures/load';
import { idOf, timu } from '../fixtures/timu';
import { api, expect, signedIn, test } from './stack';

test('a member edits their profile in Amana and their peer sees the photo and typing indicator', async ({
  browser,
}) => {
  test.setTimeout(90000);
  const a = await ensurePerson('e2e-profile-first', 'Alex Test');
  const b = await ensurePerson('e2e-profile-peer', 'Sam Test');
  await timu(a.username, '/conversations', { kind: 'direct', members: [await idOf(b.username)] });
  const page = await signedIn(browser, a.username);
  const peer = await signedIn(browser, b.username);
  const original = await api(a.username, '/api/me/profile');
  expect(original.status).toBe(200);
  try {
    await page
      .getByRole('button', { name: new RegExp(`${a.username}@`) })
      .filter({ visible: true })
      .click();
    await page.getByRole('button', { name: 'Modifier mon profil' }).click();
    const modal = page.getByRole('dialog', { name: 'Modifier mon profil' });
    await modal.getByLabel('Prénom', { exact: true }).fill('Alexandra');
    const data = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ff8800';
        ctx.fillRect(0, 0, 64, 64);
      }
      return c.toDataURL('image/png').split(',')[1];
    });
    await modal
      .getByLabel('Photo de profil', { exact: true })
      .setInputFiles({ name: 'portrait.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') });
    await expect(modal.getByRole('img')).toBeVisible();
    await modal.getByRole('button', { name: 'Enregistrer', exact: false }).click();
    await expect(modal).toBeHidden();
    const otherProfile = await api(b.username, `/api/profiles/${await idOf(a.username)}`);
    expect(otherProfile.body).toMatchObject({
      firstName: 'Alexandra',
      photo: expect.stringMatching(/^data:image\/jpeg;base64,/),
    });
    expect(
      (await api(b.username, `/api/profiles/${await idOf(a.username)}`, { method: 'PUT', body: original.body })).status,
    ).toBe(405);
    await Promise.all([page.goto('/chat'), peer.goto('/chat')]);
    await page
      .locator('.timu-room')
      .filter({ hasText: new RegExp(`${b.name}|${b.username}`) })
      .first()
      .click();
    const room = peer.locator('.timu-room').filter({ hasText: 'Alexandra' }).first();
    await expect(room.locator('img')).toBeVisible();
    await room.click();
    const input = page.getByRole('textbox', { name: 'Écrire un message…' });
    await input.fill('message privé non envoyé');
    await expect(peer.getByText(/Alexandra.*est en train d’écrire/)).toBeVisible();
    await expect(peer.getByText('message privé non envoyé')).toHaveCount(0);
    await expect(peer.getByText(/Alexandra.*est en train d’écrire/)).toHaveCount(0, { timeout: 8000 });
    await input.fill('Reprise de la saisie');
    await expect(peer.getByText(/Alexandra.*est en train d’écrire/)).toBeVisible();
    await input.fill('');
    await expect(peer.getByText(/Alexandra.*est en train d’écrire/)).toHaveCount(0);
  } finally {
    await api(a.username, '/api/me/profile', { method: 'PUT', body: original.body });
    await Promise.all([page.context().close(), peer.context().close()]);
  }
});
