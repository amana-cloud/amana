import { expect, test } from '@playwright/test';
import { ensurePerson } from '../fixtures/load';
import { idOf, timu, unique } from '../fixtures/timu';
import { signedIn } from './stack';

test.use({ launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });

test('a recipient can play a voice-only message recorded in the composer', async ({ browser }) => {
  const author = await ensurePerson('e2e-chat-first', 'Alex Chat');
  const recipient = await ensurePerson('e2e-chat-second', 'Sam Chat');
  const name = unique('voice');
  await timu(author.username, '/conversations', {
    kind: 'channel',
    name,
    visibility: 'private',
    members: [await idOf(recipient.username)],
  });
  const caller = await signedIn(browser, author.username);
  const peer = await signedIn(browser, recipient.username);
  try {
    for (const page of [caller, peer]) {
      await page.goto('/chat');
      await page.locator('.timu-room').filter({ hasText: name }).click();
    }
    await caller.getByRole('button', { name: 'Enregistrer un message vocal' }).click();
    await expect(caller.getByText('Enregistrement…', { exact: true })).toBeVisible();
    // Give the synthetic microphone time to produce audio samples.
    await caller.waitForTimeout(1000);
    await caller.getByRole('button', { name: 'Envoyer', exact: true }).click();
    await peer.getByRole('button', { name: 'Écouter le message vocal' }).click();
    await expect
      .poll(() => peer.locator('audio').evaluate((audio: HTMLAudioElement) => audio.currentTime))
      .toBeGreaterThan(0);
  } finally {
    await Promise.all([caller.context().close(), peer.context().close()]);
  }
});
