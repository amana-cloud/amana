import type { Page } from '@playwright/test';
import { expect, test } from './calendar';

test.beforeEach(async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
});

/** The page's day and time, in its time zone (playwright.config.ts), whatever the runner's: CI runs in UTC. */
const zone = 'Europe/Paris';
const isoDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(d);
const time = (d: Date) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
/** The Monday of the page's week holding `d`, as a day count. */
const weekOf = (d: Date) => {
  const day = new Date(`${isoDay(d)}T00:00:00Z`);
  return day.getTime() / 86_400_000 - ((day.getUTCDay() + 6) % 7);
};
/** Late on a Sunday, an event minutes ahead is in the next week: the week view is moved to it. */
const showWeekOf = async (page: Page, d: Date) => {
  for (let i = 0; i < Math.round((weekOf(d) - weekOf(new Date())) / 7); i++) {
    await page.getByRole('button', { name: 'Semaine suivante' }).click();
  }
};
const newEvent = async (page: Page) => {
  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  return page.getByRole('dialog', { name: 'Nouvel événement' });
};

test('a new event is reminded half an hour before; its reminders changed are kept', async ({ page }) => {
  const dialog = await newEvent(page);
  await expect(dialog.getByLabel('Rappel 1')).toHaveValue('30');
  await dialog.getByLabel('Titre').fill('Atelier rappels');
  await dialog.getByLabel('Date de début').fill(isoDay(new Date()));
  await dialog.getByLabel('Heure de début').fill('11:00');
  await dialog.getByRole('button', { name: 'Ajouter un rappel' }).click();
  await dialog.getByLabel('Rappel 2').selectOption({ label: '1 jour avant' });
  await dialog.getByRole('button', { name: 'Retirer le rappel « 30 minutes avant »' }).click();
  await expect(dialog.getByLabel('Rappel 2')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Créer' }).click();

  await page
    .getByRole('main')
    .getByRole('button', { name: /^Atelier rappels/ })
    .click();
  const details = page.getByRole('dialog', { name: 'Atelier rappels' });
  await expect(details.getByText('1 jour avant')).toBeVisible();
  await details.getByRole('button', { name: 'Modifier' }).click();
  await expect(page.getByRole('dialog', { name: 'Modifier' }).getByLabel('Rappel 1')).toHaveValue('1440');
});

test('a whole day is reminded at a time of a day before it', async ({ page }) => {
  const dialog = await newEvent(page);
  await dialog.getByLabel('Toute la journée').check();
  await expect(dialog.getByLabel('Rappel 1')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Ajouter un rappel' }).click();
  await expect(dialog.getByLabel('Rappel 1')).toHaveValue('900');
  await expect(dialog.getByLabel('Rappel 1').locator('option:checked')).toHaveText('La veille à 09:00');
});

test('a reminder due shows in the page, until dismissed', async ({ page }) => {
  // Ten minutes from now, reminded fifteen minutes before: due already.
  const start = new Date(Date.now() + 10 * 60_000);
  const dialog = await newEvent(page);
  await dialog.getByLabel('Titre').fill('Appel imminent');
  await dialog.getByLabel('Date de début').fill(isoDay(start));
  await dialog.getByLabel('Heure de début').fill(time(start));
  await dialog.getByLabel('Rappel 1').selectOption({ label: '15 minutes avant' });
  await dialog.getByRole('button', { name: 'Créer' }).click();

  const reminder = page.getByRole('region', { name: 'Rappels' }).getByRole('alert', { name: 'Appel imminent' });
  await expect(reminder).toContainText(/dans \d+ minutes/);
  await reminder.getByRole('button', { name: 'Fermer le rappel de « Appel imminent »' }).click();
  await expect(reminder).toBeHidden();
});

test('a meeting moved after its reminder showed is reminded again at its new time', async ({ page }) => {
  const start = new Date(Date.now() + 10 * 60_000);
  const dialog = await newEvent(page);
  await dialog.getByLabel('Titre').fill('Appel décalé');
  await dialog.getByLabel('Date de début').fill(isoDay(start));
  await dialog.getByLabel('Heure de début').fill(time(start));
  await dialog.getByLabel('Rappel 1').selectOption({ label: '15 minutes avant' });
  await dialog.getByRole('button', { name: 'Créer' }).click();
  const reminders = page.getByRole('region', { name: 'Rappels' });
  const reminder = reminders.getByRole('alert', { name: 'Appel décalé' });
  await reminder.getByRole('button', { name: 'Fermer le rappel de « Appel décalé »' }).click();
  await expect(reminder).toBeHidden();

  // Two minutes later: due again, at another time.
  const later = new Date(start.getTime() + 2 * 60_000);
  // Late in the evening it runs past midnight, in two pieces: either opens it.
  await showWeekOf(page, start);
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Appel décalé/ })
    .first()
    .click();
  await page.getByRole('dialog', { name: 'Appel décalé' }).getByRole('button', { name: 'Modifier' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  await edit.getByLabel('Date de début').fill(isoDay(later));
  await edit.getByLabel('Heure de début').fill(time(later));
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(reminder).toBeVisible();
});
