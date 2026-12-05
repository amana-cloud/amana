import { expect, test } from '@playwright/test';

/** A calendar's own alerts remind the events that use them (those the form cannot show stay: sync/src/event.rs). */
test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('an event using its calendar’s alerts is reminded by them', async ({ page }) => {
  const reminders = await page.evaluate(async () => {
    const path = '/src/calendar/jscalendar.ts';
    const { seriesOf } = await import(/* @vite-ignore */ path);
    const recurrence = '/src/calendar/recurrence.ts';
    const { occurrences } = await import(/* @vite-ignore */ recurrence);
    const defaults = {
      defaultAlertsWithTime: {
        a: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT15M' }, action: 'display' },
      },
      defaultAlertsWithoutTime: null,
    };
    const event = {
      id: 'e',
      start: '2030-01-07T10:00:00',
      timeZone: 'Europe/Paris',
      duration: 'PT1H',
      useDefaultAlerts: true,
      alerts: { b: { '@type': 'Alert', trigger: { '@type': 'OffsetTrigger', offset: '-PT1H' } } },
    };
    const series = seriesOf(event, { id: 'c', accountId: 'a' }, [], defaults);
    const [shown] = occurrences(
      series,
      new Date('2030-01-07T00:00:00Z'),
      new Date('2030-01-08T00:00:00Z'),
      'Europe/Paris',
    );
    return shown.reminders as number[];
  });
  expect(reminders).toEqual([15]);
});
