import { expect, test } from '@playwright/test';
import { ensurePerson } from '../fixtures/load';
import { idOf, timu } from '../fixtures/timu';
import { api, signedIn } from './stack';

test.use({
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    firefoxUserPrefs: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true },
  },
});

test('members of a direct conversation share audio and video until the last member leaves', async ({ browser }) => {
  test.setTimeout(120_000);
  const first = await ensurePerson('e2e-call-first', 'Alex Test');
  const second = await ensurePerson('e2e-call-second', 'Sam Test');
  // Some identity providers expose only the username for provisioned test accounts.
  const callerName = new RegExp(`${first.name}|${first.username}`);
  const peerName = new RegExp(`${second.name}|${second.username}`);
  const dm = await timu(first.username, '/conversations', { kind: 'direct', members: [await idOf(second.username)] });
  const base = `/timu/conversations/${dm.id}/call`;
  const caller = await signedIn(browser, first.username);
  const peer = await signedIn(browser, second.username);
  try {
    // The recipient is using Mail. A gesture allows audio playback in this tab.
    await peer.getByRole('heading', { name: 'Boîte de réception', exact: true }).click();
    await peer.evaluate(() => {
      const start = OscillatorNode.prototype.start;
      OscillatorNode.prototype.start = function (when) {
        if (this.context.state === 'running') {
          document.documentElement.dataset.callTone = 'true';
        }
        return start.call(this, when);
      };
    });
    await caller.goto('/chat');
    await caller.locator('.timu-room').filter({ hasText: peerName }).first().click();
    const callButton = caller.getByRole('button', { name: 'Appeler', exact: true });
    const participants = caller.getByRole('button', { name: 'Participants', exact: true });
    const callBounds = await callButton.boundingBox();
    const memberBounds = await participants.boundingBox();
    if (!callBounds || !memberBounds) {
      throw new Error('Missing conversation controls');
    }
    const gap = memberBounds.x - callBounds.x - callBounds.width;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(24);
    await callButton.click();
    const alert = peer.getByRole('complementary', { name: 'Appel entrant' });
    await expect(alert).toContainText(callerName);
    await expect(peer.locator('html')).toHaveAttribute('data-call-tone', 'true');
    await expect(caller.getByRole('complementary', { name: 'Appel entrant' })).toHaveCount(0);
    await alert.getByRole('button', { name: 'Répondre' }).click();
    const state = (await api(first.username, base)).body as { id: string };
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
        if (!constraints?.video) {
          return capture(constraints);
        }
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
    expect((await api(first.username, `${base}/${state.id}/join`, { method: 'POST' })).status).toBe(404);
  } finally {
    await Promise.all([caller.context().close(), peer.context().close()]);
  }
});
