import { expect, test } from '@playwright/test';
import { ensurePerson } from '../fixtures/load';
import { idOf, timu } from '../fixtures/timu';
import { signedIn } from './stack';

test('a slow send appears immediately, preserves the next draft and reaches the peer once', async ({ browser }) => {
  const first = await ensurePerson('e2e-chat-first', 'Alex Chat');
  const second = await ensurePerson('e2e-chat-second', 'Sam Chat');
  const dm = await timu(first.username, '/conversations', { kind: 'direct', members: [await idOf(second.username)] });
  const caller = await signedIn(browser, first.username);
  const peer = await signedIn(browser, second.username);
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await Promise.all([caller.goto('/chat'), peer.goto('/chat')]);
    await caller
      .locator('.timu-room')
      .filter({ hasText: new RegExp(`${second.name}|${second.username}`) })
      .first()
      .click();
    await peer
      .locator('.timu-room')
      .filter({ hasText: new RegExp(`${first.name}|${first.username}`) })
      .first()
      .click();
    await caller.route(`**/conversations/${dm.id}/messages`, async (route) => {
      if (route.request().method() === 'POST') {
        await gate;
      }
      await route.continue();
    });
    const text = `Test de latence ${Date.now()}`;
    const input = caller.getByRole('textbox', { name: 'Écrire un message…' });
    await input.fill(text);
    await input.press('Enter');
    await expect(caller.getByText(text, { exact: true })).toBeVisible({ timeout: 1000 });
    await input.fill('Mon prochain message');
    release();
    await expect(peer.getByText(text, { exact: true })).toBeVisible();
    await expect(caller.getByText('Envoi…', { exact: true })).toHaveCount(0);
    await expect(caller.getByText(text, { exact: true })).toHaveCount(1);
    await expect(input).toHaveValue('Mon prochain message');
  } finally {
    release();
    await Promise.all([caller.context().close(), peer.context().close()]);
  }
});
