import { expect, test } from '@playwright/test';
import { idOf, timu } from '../fixtures/timu';
import { api, signedIn } from './stack';

test.use({ launchOptions: { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } });

test('members of a direct conversation share audio and video until the last member leaves', async ({ browser }) => {
  test.setTimeout(120_000);
  const dm = await timu('moi', '/conversations', { kind: 'direct', members: [await idOf('camille')] });
  const base = `/timu/conversations/${dm.id}/call`;
  const caller = await signedIn(browser, 'moi');
  const peer = await signedIn(browser, 'camille');
  try {
    await Promise.all([caller.goto('/chat'), peer.goto('/chat')]);
    await caller.locator('.timu-room').filter({ hasText: 'Camille Laurent' }).first().click();
    await peer.locator('.timu-room').filter({ hasText: 'Moi' }).first().click();
    await caller.getByRole('button', { name: 'Appeler', exact: true }).click();
    const join = peer.getByRole('button', { name: 'Rejoindre', exact: true });
    await expect(join).toBeVisible();
    await peer.reload();
    await peer.locator('.timu-room').filter({ hasText: 'Moi' }).first().click();
    await join.click();
    const state = (await api('moi', base)).body as { id: string };
    expect((await api('hugo', `${base}/${state.id}/join`, { method: 'POST' })).status).toBe(404);

    const room = peer.locator('.timu-call');
    await expect(room.locator('li')).toHaveCount(2);
    await expect
      .poll(() =>
        room
          .locator('audio')
          .evaluateAll((els) => els.some((el) => el instanceof HTMLAudioElement && el.currentTime > 0)),
      )
      .toBe(true);
    const mic = caller.getByRole('button', { name: 'Micro', exact: true });
    await expect(mic).toHaveAttribute('data-lk-enabled', 'true');
    await mic.click();
    await expect(mic).toHaveAttribute('data-lk-enabled', 'false');
    await mic.click();
    await expect(room.locator('video')).toHaveCount(0);
    const camera = caller.getByRole('button', { name: 'Caméra', exact: true });
    await caller.evaluate(() => {
      const devices = navigator.mediaDevices;
      const capture = devices.getUserMedia.bind(devices);
      devices.getUserMedia = (constraints) => {
        if (!constraints?.video) return capture(constraints);
        devices.getUserMedia = capture;
        return Promise.reject(new DOMException('Camera permission denied', 'NotAllowedError'));
      };
    });
    await camera.click();
    await expect(caller.getByRole('alert')).toContainText('autorisations');
    await expect(mic).toHaveAttribute('aria-pressed', 'true');
    await expect(room.locator('li')).toHaveCount(2);
    await camera.click();
    await expect
      .poll(() =>
        room
          .locator('video')
          .evaluateAll((els) => els.some((el) => el instanceof HTMLVideoElement && el.videoWidth > 0)),
      )
      .toBe(true);
    await caller.getByRole('button', { name: 'Raccrocher' }).click();
    await expect(room.locator('li')).toHaveCount(1);
    await peer.getByRole('button', { name: 'Raccrocher' }).click();
    await expect(peer.getByRole('button', { name: 'Appeler', exact: true })).toBeVisible({ timeout: 15_000 });
    expect((await api('moi', `${base}/${state.id}/join`, { method: 'POST' })).status).toBe(404);
  } finally {
    await Promise.all([caller.context().close(), peer.context().close()]);
  }
});
