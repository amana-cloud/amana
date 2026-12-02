import { expect, test } from '@playwright/test';

/**
 * Repeating events made by other calendar apps: their rules (RFC 5545 §3.3.10, as JSCalendar keeps
 * them) give the occurrences those apps show. Computed in the page, as the calendar does.
 */
test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

/** The wall-clock starts (YYYY-MM-DDTHH:mm, in UTC) of an event at `start` with these rules, over [from, to). */
async function startsOf(
  page: import('@playwright/test').Page,
  rules: object[],
  start: string,
  from: string,
  to: string,
): Promise<string[]> {
  return page.evaluate(
    async ({ rules, start, from, to }) => {
      // A variable path: resolved by the dev server in the page, not by the test's TypeScript.
      const path = '/src/calendar/recurrence.ts';
      const { occurrences } = await import(/* @vite-ignore */ path);
      const series = {
        id: 'e',
        accountId: 'a',
        calendarId: 'c',
        title: '',
        locations: null,
        description: '',
        allDay: false,
        start,
        timeZone: 'UTC',
        duration: 'PT1H',
        rules,
        overrides: {},
        alerts: {},
        participants: null,
        organizer: null,
        me: null,
        organizedElsewhere: false,
        cancelled: false,
      };
      return (occurrences(series, new Date(`${from}Z`), new Date(`${to}Z`), 'UTC') as { start: string }[]).map((e) =>
        e.start.slice(0, 16),
      );
    },
    { rules, start, from, to },
  );
}

const days = (...list: string[]) => list.map((day) => ({ '@type': 'NDay', day }));

test('the last weekday of every month', async ({ page }) => {
  const rule = { frequency: 'monthly', byDay: days('mo', 'tu', 'we', 'th', 'fr'), bySetPosition: [-1] };
  expect(await startsOf(page, [rule], '2026-01-30T10:00:00', '2026-01-01T00:00', '2026-07-01T00:00')).toEqual([
    '2026-01-30T10:00',
    '2026-02-27T10:00',
    '2026-03-31T10:00',
    '2026-04-30T10:00',
    '2026-05-29T10:00',
    '2026-06-30T10:00',
  ]);
});

test('every Friday the 13th', async ({ page }) => {
  const rule = { frequency: 'monthly', byDay: days('fr'), byMonthDay: [13] };
  expect(await startsOf(page, [rule], '2026-02-13T10:00:00', '2026-01-01T00:00', '2027-12-31T00:00')).toEqual([
    '2026-02-13T10:00',
    '2026-03-13T10:00',
    '2026-11-13T10:00',
    '2027-08-13T10:00',
  ]);
});

test('every quarter: a monthly rule limited to four months', async ({ page }) => {
  const rule = { frequency: 'monthly', byMonth: ['1', '4', '7', '10'] };
  expect(await startsOf(page, [rule], '2026-01-15T10:00:00', '2026-01-01T00:00', '2027-01-01T00:00')).toEqual([
    '2026-01-15T10:00',
    '2026-04-15T10:00',
    '2026-07-15T10:00',
    '2026-10-15T10:00',
  ]);
});

test('a yearly rule on a weekday of the year, no month named', async ({ page }) => {
  // The 20th Monday of each year.
  const rule = { frequency: 'yearly', byDay: [{ '@type': 'NDay', day: 'mo', nthOfPeriod: 20 }] };
  expect(await startsOf(page, [rule], '2026-05-18T10:00:00', '2026-01-01T00:00', '2029-01-01T00:00')).toEqual([
    '2026-05-18T10:00',
    '2027-05-17T10:00',
    '2028-05-15T10:00',
  ]);
});

test('every two hours', async ({ page }) => {
  const rule = { frequency: 'hourly', interval: 2 };
  expect(await startsOf(page, [rule], '2026-01-13T10:00:00', '2026-01-13T00:00', '2026-01-13T17:00')).toEqual([
    '2026-01-13T10:00',
    '2026-01-13T12:00',
    '2026-01-13T14:00',
    '2026-01-13T16:00',
  ]);
});

test('a start the rule would not give is the first of its count', async ({ page }) => {
  // Mondays, twice, from a Tuesday: that Tuesday, then one Monday.
  const rule = { frequency: 'weekly', byDay: days('mo'), count: 2 };
  expect(await startsOf(page, [rule], '2026-01-13T10:00:00', '2026-01-01T00:00', '2026-03-01T00:00')).toEqual([
    '2026-01-13T10:00',
    '2026-01-19T10:00',
  ]);
});

test('weeks start on the day the rule says', async ({ page }) => {
  // RFC 5545's own example: every other week on Tuesday and Sunday, four times, weeks from Sunday.
  const rule = { frequency: 'weekly', interval: 2, count: 4, byDay: days('tu', 'su'), firstDayOfWeek: 'su' };
  expect(await startsOf(page, [rule], '1997-08-05T09:00:00', '1997-08-01T00:00', '1997-10-01T00:00')).toEqual([
    '1997-08-05T09:00',
    '1997-08-17T09:00',
    '1997-08-19T09:00',
    '1997-08-31T09:00',
  ]);
});

test('an event read from iCalendar, its one rule under its own name, repeats too', async ({ page }) => {
  const starts = await page.evaluate(async () => {
    const path = '/src/calendar/jscalendar.ts';
    const { seriesOf } = await import(/* @vite-ignore */ path);
    const recurrence = '/src/calendar/recurrence.ts';
    const { occurrences } = await import(/* @vite-ignore */ recurrence);
    // As Stalwart serves an event a CalDAV app or an invitation made: recurrenceRule, not recurrenceRules.
    const event = {
      id: 'e',
      start: '2026-01-05T10:00:00',
      timeZone: 'UTC',
      duration: 'PT1H',
      recurrenceRule: { frequency: 'weekly', count: 3 },
    };
    const series = seriesOf(event, { id: 'c', accountId: 'a' }, []);
    return (
      occurrences(series, new Date('2026-01-01T00:00:00Z'), new Date('2026-03-01T00:00:00Z'), 'UTC') as {
        start: string;
      }[]
    ).map((e) => e.start.slice(0, 10));
  });
  expect(starts).toEqual(['2026-01-05', '2026-01-12', '2026-01-19']);
});

test('a 29 February comes back in leap years, a 31st in long months', async ({ page }) => {
  expect(
    await startsOf(page, [{ frequency: 'yearly' }], '2024-02-29T10:00:00', '2024-01-01T00:00', '2029-01-01T00:00'),
  ).toEqual(['2024-02-29T10:00', '2028-02-29T10:00']);
  expect(
    await startsOf(page, [{ frequency: 'monthly' }], '2026-01-31T10:00:00', '2026-01-01T00:00', '2026-06-01T00:00'),
  ).toEqual(['2026-01-31T10:00', '2026-03-31T10:00', '2026-05-31T10:00']);
});
