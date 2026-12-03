import { expect, test } from '@playwright/test';

/** The device's own clock change: New York skips 02:00 to 03:00 on 8 March 2026. */
test.use({ timezoneId: 'America/New_York' });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('a zone’s offset is its own, whatever clock change the device has', async ({ page }) => {
  const offset = await page.evaluate(async () => {
    // A variable path: resolved by the dev server in the page, not by the test's TypeScript.
    const path = '/src/calendar/zone.ts';
    const { offsetMinutes } = await import(/* @vite-ignore */ path);
    // 10:00 in Tokyo, 01:00 in UTC: on either side of New York's change, read as local times.
    return offsetMinutes('Asia/Tokyo', new Date('2026-03-08T01:00:00Z')) as number;
  });
  expect(offset).toBe(9 * 60);
});
