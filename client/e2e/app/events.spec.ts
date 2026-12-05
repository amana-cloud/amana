import type { Page } from '@playwright/test';
import { expect, test } from './calendar';

/** The fixture events are this week's (e2e/fixtures/calendar.ts): the calendar opens on them. */
test.beforeEach(async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
});

const newEvent = (page: Page) => page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true });
const pad = (n: number) => String(n).padStart(2, '0');
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

test('the week shows the events of the calendars ticked', async ({ page, isMobile }) => {
  const grid = page.getByRole('main');
  await expect(grid.getByText('Point d’équipe')).toBeVisible();
  await expect(grid.getByText('Revue de la maquette avec Léa')).toBeVisible();
  await expect(page.getByTestId('all-day').getByText('Salon du numérique')).toBeVisible();

  // On small screens, the calendars are in the side panel, opened from the menu.
  if (isMobile) {
    await grid.getByRole('button', { name: 'Menu' }).click();
  }
  // Its name, a label: the box itself is drawn over a hidden input.
  await page.getByRole('complementary').getByText('Équipe', { exact: true }).click();
  await expect(page.getByRole('checkbox', { name: /^Équipe/ })).not.toBeChecked();
  if (isMobile) {
    await page.getByRole('button', { name: 'Fermer le menu' }).click({ position: { x: 340, y: 400 } });
  }
  await expect(grid.getByText('Point d’équipe')).toBeHidden();
  await expect(grid.getByText('Revue de la maquette avec Léa')).toBeVisible();
});

test('events kept in zones under other apps’ names are shown, at their time', async ({ page }) => {
  const grid = page.getByRole('main');
  // "Eastern Standard Time", as Outlook names New York's zone: 09:00 there, 15:00 in Paris.
  await expect(grid.getByRole('button', { name: /^Appel avec Montréal/ })).toContainText('15:00');
  // A zone no app knows: in the calendar's zone, and the other events still there.
  await expect(grid.getByRole('button', { name: /^Rendez-vous importé/ })).toContainText('11:00');
  await expect(grid.getByText('Point d’équipe')).toBeVisible();
});

test('an event kept in no zone stays so once changed, at its time in any zone shown', async ({ page }) => {
  const grid = page.getByRole('main');
  await grid.getByRole('button', { name: /^Méditation/ }).click();
  await page.getByRole('dialog', { name: 'Méditation' }).getByRole('button', { name: 'Modifier' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  await edit.getByLabel('Titre').fill('Méditation du matin');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(edit).toBeHidden();

  // Shown from Tokyo: still 07:30, where an event kept in Paris' zone would be at 14:30 or 15:30.
  await page.getByRole('button', { name: /^Fuseau horaire/ }).click();
  await page.getByRole('combobox', { name: 'Rechercher une ville, un fuseau' }).fill('tokyo');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: /^Fuseau horaire/ })).toContainText('UTC+9');
  await expect(grid.getByRole('button', { name: /^Méditation du matin/ })).toContainText('07:30');
});

test('the month shows them too, by day', async ({ page }) => {
  await page.getByRole('main').getByRole('button', { name: 'Mois', exact: true }).click();
  await expect(page.getByRole('main').getByText('Déjeuner avec Camille')).toBeVisible();
});

test('an event is created with the button, at the next hour, and shown', async ({ page }) => {
  await newEvent(page).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await expect(dialog.getByLabel('Titre')).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Créer' })).toBeDisabled();
  await dialog.getByLabel('Titre').fill('Atelier accessibilité');
  await dialog.getByLabel('Date de début').fill(isoDay(new Date()));
  await dialog.getByLabel('Heure de début').fill('10:00');
  await expect(dialog.getByLabel('Heure de fin')).toHaveValue('11:00');
  await dialog.getByLabel('Calendrier').selectOption({ label: 'Travail' });
  await dialog.getByRole('button', { name: 'Créer' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('main').getByText('Atelier accessibilité')).toBeVisible();
});

test('an end before the start is refused', async ({ page }) => {
  await newEvent(page).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('À l’envers');
  await dialog.getByLabel('Heure de début').fill('15:00');
  await dialog.getByLabel('Heure de fin').fill('14:00');
  await expect(dialog.getByText('La fin doit venir après le début.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Créer' })).toBeDisabled();
});

test('a whole-day event goes in the band above the hours', async ({ page }) => {
  await newEvent(page).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('Congé');
  await dialog.getByLabel('Toute la journée').check();
  await expect(dialog.getByLabel('Heure de début')).toBeHidden();
  await dialog.getByLabel('Date de début').fill(isoDay(new Date()));
  await dialog.getByRole('button', { name: 'Créer' }).click();
  await expect(page.getByTestId('all-day').getByText('Congé')).toBeVisible();
});

test('a click on an empty hour starts an event there', async ({ page }) => {
  // Once the week's events are read: the band of whole days above the hours moves them down.
  await expect(page.getByTestId('all-day').getByText('Salon du numérique')).toBeVisible();
  const today = page.getByTestId(`day-${isoDay(new Date())}`);
  await today.click({ position: { x: 5, y: 20 * 48 + 10 } });
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await expect(dialog.getByLabel('Heure de début')).toHaveValue('20:00');
  await expect(dialog.getByLabel('Heure de fin')).toHaveValue('21:00');
  await expect(dialog.getByLabel('Date de début')).toHaveValue(isoDay(new Date()));
});

test('an event opens on a click: when, where, what about, in which calendar', async ({ page }) => {
  await page
    .getByRole('main')
    .getByRole('button', { name: /Revue de la maquette avec Léa/ })
    .click();
  const details = page.getByRole('dialog', { name: 'Revue de la maquette avec Léa' });
  await expect(details.getByText('Studio Martin, 12 rue des Arts')).toBeVisible();
  await expect(details.getByText('Relire ensemble la maquette')).toBeVisible();
  await expect(details.getByText('Travail')).toBeVisible();
  await expect(details.getByText(/14:00/)).toBeVisible();
});

test('an event shared with the person is shown, not changed', async ({ page }) => {
  await page
    .getByRole('main')
    .getByRole('button', { name: /Point d’équipe/ })
    .click();
  const details = page.getByRole('dialog', { name: 'Point d’équipe' });
  await expect(details.getByText(/Équipe ·/)).toBeVisible();
  await expect(details.getByRole('button', { name: 'Modifier' })).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Supprimer' })).toHaveCount(0);
});

test('an event is changed from its details', async ({ page }) => {
  await page
    .getByRole('main')
    .getByRole('button', { name: /Dentiste/ })
    .click();
  await page.getByRole('dialog', { name: 'Dentiste' }).getByRole('button', { name: 'Modifier' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  await expect(edit.getByLabel('Heure de début')).toHaveValue('08:30');
  await expect(edit.getByLabel('Heure de fin')).toHaveValue('09:15');
  await edit.getByLabel('Titre').fill('Dentiste (contrôle)');
  await edit.getByLabel('Lieu').fill('Cabinet du Dr Roux');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();

  await page
    .getByRole('main')
    .getByRole('button', { name: /Dentiste \(contrôle\)/ })
    .click();
  await expect(page.getByRole('dialog', { name: 'Dentiste (contrôle)' }).getByText('Cabinet du Dr Roux')).toBeVisible();
});

test('an event is deleted once confirmed', async ({ page }) => {
  const main = page.getByRole('main');
  await main.getByRole('button', { name: /Déjeuner avec Camille/ }).click();
  const details = page.getByRole('dialog', { name: 'Déjeuner avec Camille' });
  await details.getByRole('button', { name: 'Supprimer' }).click();
  await expect(details.getByRole('alert')).toContainText('Supprimer cet événement ?');
  await details.getByRole('button', { name: 'Annuler' }).click();
  await details.getByRole('button', { name: 'Supprimer' }).click();
  await details.getByRole('alert').getByRole('button', { name: 'Supprimer' }).click();
  await expect(details).toBeHidden();
  await expect(main.getByText('Déjeuner avec Camille')).toBeHidden();
});

test('an event is kept in its own time zone, shown in the calendar’s', async ({ page }) => {
  await newEvent(page).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('Appel avec Tokyo');
  await dialog.getByLabel('Date de début').fill(isoDay(new Date()));
  await dialog.getByLabel('Heure de début').fill('10:00');
  await dialog.getByRole('button', { name: /changer$/ }).click();
  await dialog.getByRole('button', { name: /^Fuseau de l’événement/ }).click();
  await dialog.getByRole('combobox', { name: 'Rechercher une ville, un fuseau' }).fill('tokyo');
  await page.keyboard.press('Enter');
  await expect(dialog.getByRole('button', { name: /^Fuseau de l’événement/ })).toContainText('Asia/Tokyo');
  await dialog.getByRole('button', { name: 'Créer' }).click();

  // 10:00 in Tokyo (UTC+9) is 02:00 in Paris (UTC+1), the zone the calendar shows.
  const event = page.getByRole('main').getByRole('button', { name: /^Appel avec Tokyo/ });
  await expect(event).toContainText('02:00');
  await event.click();
  const details = page.getByRole('dialog', { name: 'Appel avec Tokyo' });
  await expect(details.getByText('10:00 – 11:00, heure de Tokyo')).toBeVisible();

  await details.getByRole('button', { name: 'Modifier' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  await expect(edit.getByLabel('Heure de début')).toHaveValue('10:00');
  await expect(edit.getByRole('button', { name: /^Fuseau de l’événement/ })).toContainText('Asia/Tokyo');
});

test('a time cleared in the form refuses the event, without breaking the form', async ({ page }) => {
  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  await newEvent(page).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('Sans heure');
  await dialog.getByLabel('Heure de fin').fill('');
  await expect(dialog.getByRole('button', { name: 'Créer' })).toBeDisabled();
  await dialog.getByLabel('Heure de début').fill('');
  await expect(dialog.getByRole('button', { name: 'Créer' })).toBeDisabled();
  // Typed again: the event can be made.
  await dialog.getByLabel('Heure de début').fill('10:00');
  await dialog.getByLabel('Heure de fin').fill('11:00');
  await expect(dialog.getByRole('button', { name: 'Créer' })).toBeEnabled();
  expect(errors).toEqual([]);
});

test('past three events side by side, the week counts the others, listed from there; the day shows six', async ({
  page,
}) => {
  for (const n of [1, 2, 3, 4]) {
    await newEvent(page).click();
    const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
    await dialog.getByLabel('Titre').fill(`Créneau ${n}`);
    await dialog.getByLabel('Date de début').fill(isoDay(new Date()));
    await dialog.getByLabel('Heure de début').fill('22:00');
    await dialog.getByRole('button', { name: 'Créer' }).click();
    await expect(dialog).toBeHidden();
  }
  const main = page.getByRole('main');
  await expect(main.getByRole('button', { name: /^Créneau/ })).toHaveCount(2);
  await main.getByRole('button', { name: '2 autres événements à partir de 22:00' }).click();
  const more = page.getByRole('dialog', { name: /^Autres événements du / });
  await expect(more.getByRole('button', { name: /^Créneau/ })).toHaveCount(2);
  await more.getByRole('button', { name: /^Créneau 4/ }).click();
  await expect(page.getByRole('dialog', { name: 'Créneau 4' })).toBeVisible();
  await page.keyboard.press('Escape');

  // A day has room for them all.
  await main.getByRole('button', { name: 'Jour', exact: true }).click();
  await expect(main.getByRole('button', { name: /^Créneau/ })).toHaveCount(4);
  await expect(main.getByRole('button', { name: /autres événements/ })).toHaveCount(0);

  // In the month, the count opens the day.
  await main.getByRole('button', { name: 'Mois', exact: true }).click();
  await main
    .getByRole('button', { name: /de plus$/ })
    .first()
    .click();
  await expect(main.getByRole('button', { name: 'Jour', exact: true })).toHaveAttribute('aria-pressed', 'true');
});
