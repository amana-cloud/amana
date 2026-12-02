import { expect, test } from '@playwright/test';

/** Zones as other calendar apps name them, read as the IANA zones the browser knows. */
test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('Windows, prefixed and path-like zone names are known zones', async ({ page }) => {
  const zones = await page.evaluate(async () => {
    // A variable path: resolved by the dev server in the page, not by the test's TypeScript.
    const path = '/src/calendar/zone.ts';
    const { ianaZone } = await import(/* @vite-ignore */ path);
    return [
      'Europe/Paris',
      'Romance Standard Time',
      '(UTC+01:00) Brussels, Copenhagen, Madrid, Paris',
      'Romance Standard Time (UTC+01:00)',
      'W. Europe Standard Time 1',
      '/example.org/20250101_1/America/New_York',
      '/Customized Time Zone',
    ].map((name) => ianaZone(name)) as (string | null)[];
  });
  expect(zones).toEqual([
    'Europe/Paris',
    'Europe/Paris',
    'Europe/Brussels',
    'Europe/Paris',
    'Europe/Berlin',
    'America/New_York',
    null,
  ]);
});

test('a time the clocks go through twice is the first, one they skip is read before the change', async ({ page }) => {
  const instants = await page.evaluate(async () => {
    const path = '/src/calendar/zone.ts';
    const { instantOf } = await import(/* @vite-ignore */ path);
    return ['2026-10-25T02:30', '2026-03-29T02:30', '2026-07-01T12:00'].map((local) =>
      (instantOf(local, 'Europe/Paris') as Date).toISOString(),
    );
  });
  // 02:30 summer time, not winter; 03:30 summer time for the skipped 02:30; an ordinary noon.
  expect(instants).toEqual(['2026-10-25T00:30:00.000Z', '2026-03-29T01:30:00.000Z', '2026-07-01T10:00:00.000Z']);
});

test('a zone an event defines is read from its name, else its offset', async ({ page }) => {
  const zones = await page.evaluate(async () => {
    const path = '/src/calendar/zone.ts';
    const { zoneOfDefinition } = await import(/* @vite-ignore */ path);
    return [
      { tzId: 'Tokyo Standard Time', standard: [{ offsetTo: '+0900' }] },
      { tzId: 'Customized Time Zone', standard: [{ offsetTo: '+0100' }], daylight: [{ offsetTo: '+0200' }] },
      { tzId: 'Nowhere', standard: [{ offsetTo: '-0500' }] },
      { tzId: 'Nowhere' },
    ].map((zone) => zoneOfDefinition(zone)) as (string | null)[];
  });
  expect(zones).toEqual(['Asia/Tokyo', 'Etc/GMT-1', 'Etc/GMT+5', null]);
});
