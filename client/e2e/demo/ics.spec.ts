import { readFile } from 'node:fs/promises';
import { expect, test } from './fixtures';

/** Calendars in and out as iCalendar files (.ics), as other calendar apps give and take them. */
test.beforeEach(async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
});

const pad = (n: number) => String(n).padStart(2, '0');
/** This week's Wednesday, as iCalendar writes a date: the demo opens on this week. */
function wednesday(): string {
  const day = new Date();
  day.setDate(day.getDate() - ((day.getDay() + 6) % 7) + 2);
  return `${day.getFullYear()}${pad(day.getMonth() + 1)}${pad(day.getDate())}`;
}

test('an .ics file’s events are imported into the calendar chosen', async ({ page }) => {
  const menu = page.getByRole('button', { name: 'Menu' });
  if (await menu.isVisible()) await menu.click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Importer un fichier .ics' }).click();
  await (await chooser).setFiles({
    name: 'yoga.ics',
    mimeType: 'text/calendar',
    buffer: Buffer.from(
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Example//Test//EN',
        'BEGIN:VEVENT',
        'UID:yoga@example.org',
        'DTSTAMP:20260101T000000Z',
        `DTSTART;TZID=Europe/Paris:${wednesday()}T183000`,
        'DURATION:PT1H',
        'RRULE:FREQ=WEEKLY;COUNT=4',
        'SUMMARY:Yoga',
        'LOCATION:Salle Jaune',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'DESCRIPTION:Not the event’s own',
        'TRIGGER:-PT15M',
        'END:VALARM',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    ),
  });
  const dialog = page.getByRole('dialog', { name: 'Importer un fichier .ics' });
  await dialog.getByLabel('Dans le calendrier').selectOption({ label: 'Personnel' });
  await dialog.getByRole('button', { name: 'Importer' }).click();
  await expect(page.getByRole('status').last()).toContainText('1 événement importé');

  const yoga = page.getByRole('main').getByRole('button', { name: /^Yoga/ });
  await expect(yoga).toContainText('18:30');
  await page.getByRole('main').getByRole('button', { name: 'Semaine suivante' }).click();
  await yoga.click();
  await expect(page.getByRole('dialog', { name: 'Yoga' }).getByText('Salle Jaune')).toBeVisible();
});

test('a calendar is exported as an .ics file other apps read', async ({ page }) => {
  const menu = page.getByRole('button', { name: 'Menu' });
  if (await menu.isVisible()) await menu.click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Exporter « Personnel » (.ics)' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('Personnel.ics');
  const text = await readFile(await file.path(), 'utf8');
  expect(text).toMatch(/^BEGIN:VCALENDAR\r\n/);
  expect(text).toContain('SUMMARY:Déjeuner avec Camille');
  // The run every Monday, Wednesday and Friday, as a rule other apps read.
  expect(text).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR');
  expect(text).toMatch(/DTSTART;TZID=Europe\/Paris:\d{8}T070000/);
});
