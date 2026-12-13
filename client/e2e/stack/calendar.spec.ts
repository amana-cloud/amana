import type { Page } from '@playwright/test';
import {
  arrived,
  calendarPartOf,
  cleanUpEvents,
  deliver,
  eventUid,
  expect,
  PREFIX,
  signedIn,
  signIn,
  test,
} from './stack';

// Events of tests that failed would pile up on the same hours, too narrow to click.
test.afterAll(() => cleanUpEvents(['moi', 'camille']));

const pad = (n: number) => String(n).padStart(2, '0');
const escapeRegex = (text: string) => text.replace(/[[\]]/g, '\\$&');
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const monday = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));

/** Late on a Sunday, an event a few hours ahead is in the next week: the week view is moved to it. */
const showWeekOf = async (page: Page, day: Date) => {
  const weeks = Math.round((monday(day).getTime() - monday(new Date()).getTime()) / (7 * 86_400_000));
  for (let i = 0; i < weeks; i++) {
    await page.getByRole('button', { name: 'Semaine suivante' }).click();
  }
};

test('an event’s reminders are kept by the mail server, and the one due shows once', async ({ page }) => {
  await signIn(page, 'moi');
  await page.getByRole('button', { name: 'Applications' }).filter({ visible: true }).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();

  // Ten minutes from now, reminded fifteen minutes before (due already) and the day before.
  const title = `${PREFIX} rappel ${Date.now()}`;
  const start = new Date(Date.now() + 10 * 60_000);
  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill(title);
  await dialog.getByLabel('Date de début').fill(isoDay(start));
  await dialog.getByLabel('Heure de début').fill(`${pad(start.getHours())}:${pad(start.getMinutes())}`);
  await dialog.getByLabel('Rappel 1').selectOption({ label: '15 minutes avant' });
  await dialog.getByRole('button', { name: 'Ajouter un rappel' }).click();
  await dialog.getByLabel('Rappel 2').selectOption({ label: '1 jour avant' });
  await dialog.getByRole('button', { name: 'Créer' }).click();

  const reminder = page.getByRole('region', { name: 'Rappels' }).getByRole('alert', { name: title });
  await expect(reminder).toBeVisible();

  // Read back from the server: both reminders; the one shown is not shown again.
  await page.reload();
  await showWeekOf(page, start);
  // Late in the evening it runs past midnight: shown on both days, either opens it.
  await page
    .getByRole('main')
    .getByRole('button', { name: new RegExp(`^${title.replace(/[[\]]/g, '\\$&')}`) })
    .first()
    .click();
  const details = page.getByRole('dialog', { name: title });
  await expect(details.getByText('15 minutes avant')).toBeVisible();
  await expect(details.getByText('1 jour avant')).toBeVisible();
  await expect(reminder).toBeHidden();

  await details.getByRole('button', { name: 'Supprimer' }).click();
  await details.getByRole('alert').getByRole('button', { name: 'Supprimer' }).click();
  await expect(details).toBeHidden();
});

const openCalendar = async (page: Page) => {
  await page.getByRole('button', { name: 'Applications' }).filter({ visible: true }).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
};

test('an invitation reaches who is invited, their answer the organizer; cancelled, it shows so', async ({
  browser,
}) => {
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);
  await Promise.all([openCalendar(moi), openCalendar(camille)]);

  const title = `${PREFIX} invitation ${Date.now()}`;
  await moi.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = moi.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill(title);
  // Ahead: the mail server sends no invitation to what is over.
  const start = new Date(Date.now() + 2 * 3600_000);
  await dialog.getByLabel('Date de début').fill(isoDay(start));
  await dialog.getByLabel('Heure de début').fill(`${pad(start.getHours())}:00`);
  await dialog.getByRole('combobox', { name: 'Participants' }).fill('camille@amana.test');
  await dialog.getByRole('button', { name: 'Créer' }).click();
  await expect(dialog).toBeHidden();

  // Delivered by the mail server into Camille's calendar: hers to answer.
  const event = (page: Page) =>
    page.getByRole('main').getByRole('button', { name: new RegExp(`^${escapeRegex(title)}`) });
  await expect(async () => {
    await camille.reload();
    await showWeekOf(camille, start);
    await expect(event(camille)).toBeVisible({ timeout: 2000 });
  }).toPass();
  await event(camille).click();
  const invitation = camille.getByRole('dialog', { name: title });
  await expect(invitation.getByText(/^Invitation de /)).toBeVisible();
  await invitation.getByRole('button', { name: 'Oui' }).click();
  await expect(invitation.getByRole('button', { name: 'Oui' })).toHaveAttribute('aria-pressed', 'true');

  // The organizer's copy carries the answer.
  await expect(async () => {
    await moi.reload();
    await showWeekOf(moi, start);
    await event(moi).click();
    await expect(
      moi
        .getByRole('dialog', { name: title })
        .getByRole('list', { name: 'Participants' })
        .getByText(/· participe$/),
    ).toBeVisible({ timeout: 2000 });
  }).toPass();

  // Deleted by its organizer: called off for Camille, who can then remove it.
  const details = moi.getByRole('dialog', { name: title });
  await details.getByRole('button', { name: 'Supprimer' }).click();
  await details.getByRole('alert').getByRole('button', { name: 'Supprimer' }).click();
  await expect(details).toBeHidden();
  await expect(async () => {
    await camille.reload();
    await showWeekOf(camille, start);
    await event(camille).click();
    await expect(camille.getByRole('dialog', { name: title }).getByText('Annulé par l’organisateur')).toBeVisible({
      timeout: 2000,
    });
  }).toPass();
  const cancelled = camille.getByRole('dialog', { name: title });
  await cancelled.getByRole('button', { name: 'Supprimer' }).click();
  await cancelled.getByRole('alert').getByRole('button', { name: 'Supprimer' }).click();
  await expect(event(camille)).toBeHidden();
});

test('an event the mail server refuses comes back in its form, as it was filled in', async ({ page }) => {
  await signIn(page, 'moi');
  await openCalendar(page);
  // The new event refused, as Amana's server says when the mail server refuses one over a quota.
  await page.route('**/api/calendar/events', async (route) => {
    if (route.request().method() !== 'POST') {
      return route.continue();
    }
    await route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"refused"}' });
  });

  const title = `${PREFIX} refusé ${Date.now()}`;
  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill(title);
  await dialog.getByLabel('Lieu').fill('Salle B');
  await dialog.getByRole('button', { name: 'Créer' }).click();

  await expect(dialog.getByLabel('Titre')).toHaveValue(title);
  await expect(dialog.getByLabel('Lieu')).toHaveValue('Salle B');
});

test('an invitation is answered from its message, and the organizer gets the answer', async ({ browser }) => {
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);
  await openCalendar(moi);

  const title = `${PREFIX} depuis le mail ${Date.now()}`;
  await moi.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = moi.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill(title);
  const start = new Date(Date.now() + 3 * 3600_000);
  await dialog.getByLabel('Date de début').fill(isoDay(start));
  await dialog.getByLabel('Heure de début').fill(`${pad(start.getHours())}:00`);
  await dialog.getByRole('combobox', { name: 'Participants' }).fill('camille@amana.test');
  await dialog.getByRole('button', { name: 'Créer' }).click();
  await expect(dialog).toBeHidden();

  // The invitation's message, in Camille's inbox: answered there.
  const message = camille.getByRole('region', { name: 'Conversations' }).getByText(new RegExp(escapeRegex(title)));
  await expect(async () => {
    await camille.reload();
    await expect(message.first()).toBeVisible({ timeout: 2000 });
  }).toPass();
  await message.first().click();
  const card = camille.getByRole('region', { name: title });
  await card.getByRole('button', { name: 'Peut-être' }).click();
  await expect(card.getByRole('button', { name: 'Peut-être' })).toHaveAttribute('aria-pressed', 'true');

  // The organizer's copy carries the answer.
  const event = moi.getByRole('main').getByRole('button', { name: new RegExp(`^${escapeRegex(title)}`) });
  await expect(async () => {
    await moi.reload();
    await showWeekOf(moi, start);
    await event.click();
    await expect(
      moi
        .getByRole('dialog', { name: title })
        .getByRole('list', { name: 'Participants' })
        .getByText(/· peut-être$/),
    ).toBeVisible({ timeout: 2000 });
  }).toPass();

  const details = moi.getByRole('dialog', { name: title });
  await details.getByRole('button', { name: 'Supprimer' }).click();
  await details.getByRole('alert').getByRole('button', { name: 'Supprimer' }).click();
  await expect(details).toBeHidden();
});

test('the organizer declines a time proposed by someone invited, who gets the answer', async ({ browser }) => {
  const moi = await signedIn(browser, 'moi');
  await openCalendar(moi);
  const title = `${PREFIX} contre-proposition ${Date.now()}`;
  await moi.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = moi.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill(title);
  const start = new Date(Date.now() + 26 * 3600_000);
  await dialog.getByLabel('Date de début').fill(isoDay(start));
  await dialog.getByLabel('Heure de début').fill('10:00');
  await dialog.getByRole('combobox', { name: 'Participants' }).fill('camille@amana.test');
  await dialog.getByRole('button', { name: 'Créer' }).click();
  await expect(dialog).toBeHidden();
  const uid = await eventUid('moi', title);

  // Camille proposes the afternoon instead (iTIP COUNTER), as her calendar app would.
  const day = isoDay(start).replaceAll('-', '');
  await deliver(
    'moi',
    [
      'From: Camille Laurent <camille@amana.test>',
      'To: moi@amana.test',
      `Subject: ${title} (nouvel horaire proposé)`,
      `Message-ID: <counter-${Date.now()}@amana.test>`,
      'MIME-Version: 1.0',
      'Content-Type: text/calendar; method=COUNTER; charset=utf-8',
      '',
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Test//EN',
      'METHOD:COUNTER',
      'BEGIN:VEVENT',
      `UID:${uid}`,
      'DTSTAMP:20260101T000000Z',
      'SEQUENCE:0',
      `DTSTART;TZID=Europe/Paris:${day}T160000`,
      `DTEND;TZID=Europe/Paris:${day}T170000`,
      `SUMMARY:${title}`,
      'ORGANIZER:mailto:moi@amana.test',
      'ATTENDEE;CN=Camille Laurent;PARTSTAT=TENTATIVE:mailto:camille@amana.test',
      'END:VEVENT',
      'END:VCALENDAR',
      '',
    ].join('\n'),
  );

  await moi.goto('/');
  const message = moi
    .getByRole('region', { name: 'Conversations' })
    .getByText(new RegExp(escapeRegex(`${title} (nouvel horaire proposé)`).replace(/[()]/g, '\\$&')));
  await expect(async () => {
    await moi.reload();
    await expect(message.first()).toBeVisible({ timeout: 2000 });
  }).toPass();
  await message.first().click();
  const card = moi.getByRole('region', { name: title });
  await expect(card.getByText('Camille Laurent propose un autre horaire :')).toBeVisible();
  await card.getByRole('button', { name: 'Refuser' }).click();
  await expect(card.getByText('Horaire refusé : un message le dit à Camille Laurent.')).toBeVisible();

  // Camille gets it: an iTIP DECLINECOUNTER for the event, which keeps its time.
  const answer = await arrived('camille', `Horaire refusé : ${title}`);
  const ics = await calendarPartOf('camille', answer);
  expect(ics).toContain('METHOD:DECLINECOUNTER');
  expect(ics).toContain(`UID:${uid}`);
});

test('an .ics file is imported into a calendar the mail server keeps, then exported with it', async ({ page }) => {
  await signIn(page, 'moi');
  await openCalendar(page);
  const title = `${PREFIX} importé ${Date.now()}`;
  const day = isoDay(new Date(Date.now() + 2 * 86_400_000)).replaceAll('-', '');
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Importer un fichier .ics' }).click();
  await (await chooser).setFiles({
    name: 'import.ics',
    mimeType: 'text/calendar',
    buffer: Buffer.from(
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Test//EN',
        'BEGIN:VEVENT',
        `UID:import-${Date.now()}@example.org`,
        'DTSTAMP:20260101T000000Z',
        `DTSTART;TZID=Europe/Paris:${day}T183000`,
        'DURATION:PT1H',
        'RRULE:FREQ=WEEKLY;COUNT=3',
        `SUMMARY:${title}`,
        'LOCATION:Salle Jaune',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    ),
  });
  const dialog = page.getByRole('dialog', { name: 'Importer un fichier .ics' });
  await dialog.getByRole('button', { name: 'Importer' }).click();
  await expect(page.getByRole('status').last()).toContainText('1 événement importé');
  await eventUid('moi', title);

  // Exported from the server: the event and its rule, as other apps read them.
  const download = page.waitForEvent('download');
  await page
    .getByRole('button', { name: /^Exporter « .* » \(\.ics\)$/ })
    .first()
    .click();
  const text = await (await import('node:fs/promises')).readFile(await (await download).path(), 'utf8');
  expect(text).toContain(`SUMMARY:${title}`);
  expect(text).toContain('RRULE:FREQ=WEEKLY;COUNT=3');
  expect(text).toMatch(new RegExp(`DTSTART;TZID=Europe/Paris:${day}T183000`));
});
