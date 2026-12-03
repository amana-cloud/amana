import { expect, test } from '@playwright/test';

/** Alerts made by other apps: those the form cannot show stay, a calendar's own ones remind. */
test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('reminders changed in the form keep the alerts the form cannot show', async ({ page }) => {
  const alerts = await page.evaluate(async () => {
    // A variable path: resolved by the dev server in the page, not by the test's TypeScript.
    const path = '/src/calendar/recurrence.ts';
    const { alertsFor } = await import(/* @vite-ignore */ path);
    const offset = (offset: string) => ({ '@type': 'OffsetTrigger', offset, relativeTo: 'start' });
    return alertsFor([10, 60], {
      // At a fixed time, and by email: not the form's.
      fixed: { '@type': 'Alert', trigger: { '@type': 'AbsoluteTrigger', when: '2030-01-01T08:00:00Z' } },
      mail: { '@type': 'Alert', trigger: offset('-PT1H'), action: 'email' },
      // Kept, with what another app put on it; and one removed.
      kept: { '@type': 'Alert', trigger: offset('-PT10M'), action: 'display', acknowledged: '2029-12-31T00:00:00Z' },
      gone: { '@type': 'Alert', trigger: offset('-PT30M'), action: 'display' },
    }) as Record<string, { trigger: { offset?: string }; action?: string; acknowledged?: string }>;
  });
  expect(Object.keys(alerts).sort()).toEqual(['fixed', 'kept', 'mail', 'r1']);
  expect(alerts.kept.acknowledged).toBe('2029-12-31T00:00:00Z');
  expect(alerts.r1.trigger.offset).toBe('-PT1H');
  expect(alerts.r1.action).toBe('display');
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
