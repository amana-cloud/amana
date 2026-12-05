import type { Page } from '@playwright/test';
import { expect, test } from './calendar';

/**
 * The fixtures' repeating events: "Point d’équipe" every Monday (shared with the person, not theirs
 * to change), "Course à pied" on Mondays, Wednesdays and Fridays (theirs, a rule the app's choices
 * do not name).
 */
test.beforeEach(async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
});

const grid = (page: Page) => page.getByRole('main');
const runs = (page: Page) => grid(page).getByRole('button', { name: /^Course à pied/ });

test('a repeating event shows every week, before and after its first', async ({ page }) => {
  // At the series' time, every week.
  await expect(grid(page).getByRole('button', { name: /^Point d’équipe/ })).toContainText('09:30');
  await expect(runs(page).first()).toContainText('07:00');
  await expect(runs(page)).toHaveCount(3);
  await grid(page).getByRole('button', { name: 'Semaine suivante' }).click();
  await expect(grid(page).getByRole('button', { name: /^Point d’équipe/ })).toContainText('09:30');
  await expect(grid(page).getByText('Point d’équipe')).toBeVisible();
  await expect(runs(page)).toHaveCount(3);
  for (let i = 0; i < 3; i++) {
    await grid(page).getByRole('button', { name: 'Semaine précédente' }).click();
  }
  await expect(grid(page).getByText('Point d’équipe')).toBeVisible();
  await expect(runs(page)).toHaveCount(0);
});

test('an event made to repeat every week shows the next week too', async ({ page }) => {
  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('Cours de piano');
  await dialog.getByLabel('Heure de début').fill('18:00');
  await dialog.getByLabel('Répétition', { exact: true }).selectOption('weekly');
  await dialog.getByRole('button', { name: 'Créer' }).click();
  await expect(grid(page).getByText('Cours de piano')).toBeVisible();

  await grid(page).getByRole('button', { name: 'Semaine suivante' }).click();
  await grid(page)
    .getByRole('button', { name: /^Cours de piano/ })
    .click();
  await expect(page.getByRole('dialog', { name: 'Cours de piano' }).getByText('Chaque semaine')).toBeVisible();
});

test('one occurrence is deleted, the others stay', async ({ page }) => {
  await runs(page).first().click();
  const details = page.getByRole('dialog', { name: 'Course à pied' });
  await details.getByRole('button', { name: 'Supprimer' }).click();
  await expect(details.getByRole('alert')).toContainText('Supprimer cet événement seulement, ou toute la série ?');
  await details.getByRole('button', { name: 'Cet événement' }).click();
  await expect(runs(page)).toHaveCount(2);
});

test('the whole series is deleted', async ({ page }) => {
  await runs(page).first().click();
  const details = page.getByRole('dialog', { name: 'Course à pied' });
  await details.getByRole('button', { name: 'Supprimer' }).click();
  await details.getByRole('button', { name: 'Toute la série' }).click();
  await expect(runs(page)).toHaveCount(0);
  await grid(page).getByRole('button', { name: 'Semaine suivante' }).click();
  await expect(runs(page)).toHaveCount(0);
});

test('one occurrence is renamed, the others keep their name', async ({ page }) => {
  await runs(page).first().click();
  await page.getByRole('dialog', { name: 'Course à pied' }).getByRole('button', { name: 'Modifier' }).click();
  await page.getByRole('button', { name: 'Cet événement' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  // An occurrence follows its series' rule: no repeat to choose; nor a whole day, nor another calendar.
  await expect(edit.getByLabel('Répétition', { exact: true })).toHaveCount(0);
  await expect(edit.getByLabel('Toute la journée')).toHaveCount(0);
  await expect(edit.getByLabel('Calendrier')).toBeDisabled();
  await edit.getByLabel('Titre').fill('Course au parc');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(grid(page).getByRole('button', { name: /^Course au parc/ })).toHaveCount(1);
  await expect(runs(page)).toHaveCount(2);
});

test('the series edited from an occurrence renamed on its own keeps the series’ name', async ({ page }) => {
  await runs(page).first().click();
  await page.getByRole('dialog', { name: 'Course à pied' }).getByRole('button', { name: 'Modifier' }).click();
  await page.getByRole('button', { name: 'Cet événement' }).click();
  let edit = page.getByRole('dialog', { name: 'Modifier' });
  await edit.getByLabel('Titre').fill('Course au parc');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(edit).toBeHidden();

  // From that occurrence, the whole series: its own name, not the occurrence's.
  await grid(page)
    .getByRole('button', { name: /^Course au parc/ })
    .click();
  await page.getByRole('dialog', { name: 'Course au parc' }).getByRole('button', { name: 'Modifier' }).click();
  await page.getByRole('button', { name: 'Toute la série' }).click();
  edit = page.getByRole('dialog', { name: 'Modifier' });
  await expect(edit.getByLabel('Titre')).toHaveValue('Course à pied');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(runs(page)).toHaveCount(2);
  await expect(grid(page).getByRole('button', { name: /^Course au parc/ })).toHaveCount(1);
});

test('the series is renamed, its custom rule kept', async ({ page }) => {
  await runs(page).first().click();
  const details = page.getByRole('dialog', { name: 'Course à pied' });
  await expect(details.getByText('Toutes les semaines le lundi, mercredi et vendredi')).toBeVisible();
  await details.getByRole('button', { name: 'Modifier' }).click();
  await page.getByRole('button', { name: 'Toute la série' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  await expect(edit.getByLabel('Répétition', { exact: true })).toHaveValue('custom');
  for (const day of ['lundi', 'mercredi', 'vendredi']) {
    await expect(edit.getByRole('button', { name: day, exact: true })).toHaveAttribute('aria-pressed', 'true');
  }
  await expect(edit.getByRole('button', { name: 'mardi', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await edit.getByLabel('Titre').fill('Footing');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(grid(page).getByRole('button', { name: /^Footing/ })).toHaveCount(3);
});

test('a custom repeat: every two days, three times', async ({ page }) => {
  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('Arrosage');
  await dialog.getByLabel('Heure de début').fill('19:00');
  await dialog.getByLabel('Répétition', { exact: true }).selectOption('custom');
  await dialog.getByLabel('Unité').selectOption('daily');
  await dialog.getByLabel('Intervalle').fill('2');
  await dialog.getByLabel('Après').check();
  await dialog.getByLabel('Nombre de fois').fill('3');
  await expect(dialog.getByLabel('Répétition', { exact: true }).locator('option:checked')).toHaveText(
    'Tous les 2 jours, 3 fois',
  );
  await dialog.getByRole('button', { name: 'Créer' }).click();

  // Three, over this week and the next; none after.
  const watering = grid(page).getByRole('button', { name: /^Arrosage/ });
  await expect(watering.first()).toBeVisible();
  const thisWeek = await watering.count();
  await grid(page).getByRole('button', { name: 'Semaine suivante' }).click();
  await expect(watering).toHaveCount(3 - thisWeek);
  await grid(page).getByRole('button', { name: 'Semaine suivante' }).click();
  await expect(watering).toHaveCount(0);
});

test('a repeat ends on a date, not before the start', async ({ page }) => {
  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('Stage');
  await dialog.getByLabel('Date de début').fill('2030-03-04');
  await dialog.getByLabel('Répétition', { exact: true }).selectOption('custom');
  await dialog.getByLabel('Le', { exact: true }).check();
  await dialog.getByLabel('Date de fin de la répétition').fill('2030-03-01');
  await expect(dialog.getByRole('button', { name: 'Créer' })).toBeDisabled();
  await dialog.getByLabel('Date de fin de la répétition').fill('2030-03-25');
  await expect(dialog.getByLabel('Répétition', { exact: true }).locator('option:checked')).toHaveText(
    'Toutes les semaines le lundi, jusqu’au 25 mars 2030',
  );
  await expect(dialog.getByRole('button', { name: 'Créer' })).toBeEnabled();
});

test('an occurrence moved into an earlier week shows there', async ({ page }) => {
  // The Monday run two weeks on, moved eight days earlier: its first date is past the week shown.
  await grid(page).getByRole('button', { name: 'Semaine suivante' }).click();
  await grid(page).getByRole('button', { name: 'Semaine suivante' }).click();
  await runs(page).first().click();
  await page.getByRole('dialog', { name: 'Course à pied' }).getByRole('button', { name: 'Modifier' }).click();
  await page.getByRole('button', { name: 'Cet événement' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  const monday = await edit.getByLabel('Date de début').inputValue();
  const sunday = new Date(`${monday}T12:00:00Z`);
  sunday.setUTCDate(sunday.getUTCDate() - 8);
  await edit.getByLabel('Titre').fill('Course avancée');
  await edit.getByLabel('Date de début').fill(sunday.toISOString().slice(0, 10));
  await edit.getByRole('button', { name: 'Enregistrer' }).click();

  await grid(page).getByRole('button', { name: 'Semaine précédente' }).click();
  await grid(page).getByRole('button', { name: 'Semaine précédente' }).click();
  await expect(grid(page).getByRole('button', { name: /^Course avancée/ })).toHaveCount(1);
});

test('an event repeated every day for years still shows this week', async ({ page }) => {
  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('Relevé quotidien');
  // More than 5,000 days ago: the occurrences before this week are not counted against the cap.
  await dialog.getByLabel('Date de début').fill('2010-01-04');
  await dialog.getByLabel('Heure de début').fill('08:00');
  await dialog.getByLabel('Répétition', { exact: true }).selectOption('daily');
  await dialog.getByRole('button', { name: 'Créer' }).click();
  await expect(dialog).toBeHidden();

  await grid(page).getByRole('button', { name: 'Aujourd’hui' }).click();
  await expect(
    grid(page)
      .getByRole('button', { name: /^Relevé quotidien/ })
      .first(),
  ).toBeVisible();
});

test('the series moved to another time takes its renamed occurrence along, shown once', async ({ page }) => {
  await runs(page).first().click();
  await page.getByRole('dialog', { name: 'Course à pied' }).getByRole('button', { name: 'Modifier' }).click();
  await page.getByRole('button', { name: 'Cet événement' }).click();
  let edit = page.getByRole('dialog', { name: 'Modifier' });
  await edit.getByLabel('Titre').fill('Course au parc');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  // Saved on the mail server, then shown: the runs left are the series'.
  await expect(grid(page).getByRole('button', { name: /^Course au parc/ })).toHaveCount(1);

  await runs(page).first().click();
  await page.getByRole('dialog', { name: 'Course à pied' }).getByRole('button', { name: 'Modifier' }).click();
  await page.getByRole('button', { name: 'Toute la série' }).click();
  edit = page.getByRole('dialog', { name: 'Modifier' });
  await edit.getByLabel('Heure de début').fill('08:00');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();

  const renamed = grid(page).getByRole('button', { name: /^Course au parc/ });
  await expect(renamed).toHaveCount(1);
  await expect(renamed).toContainText('08:00');
  await expect(runs(page)).toHaveCount(2);
  await expect(runs(page).first()).toContainText('08:00');
});

test('one occurrence renamed keeps the answers given for it', async ({ page }) => {
  // This week's, which Léa declined; the series she accepted.
  const meeting = grid(page).getByRole('button', { name: /^Point hebdo avec Léa/ });
  const lea = (name: string) =>
    page
      .getByRole('dialog', { name })
      .getByRole('list', { name: 'Participants' })
      .getByRole('listitem')
      .filter({ hasText: 'Léa Martin' });
  await meeting.click();
  await expect(lea('Point hebdo avec Léa')).toHaveText('Léa Martin · ne participe pas');
  await page.getByRole('dialog', { name: 'Point hebdo avec Léa' }).getByRole('button', { name: 'Modifier' }).click();
  await page.getByRole('button', { name: 'Cet événement' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  await edit.getByLabel('Titre').fill('Point hebdo sans Léa');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(edit).toBeHidden();

  await grid(page)
    .getByRole('button', { name: /^Point hebdo sans Léa/ })
    .click();
  await expect(lea('Point hebdo sans Léa')).toHaveText('Léa Martin · ne participe pas');
});

test('the series moved to another time keeps its deleted occurrence deleted', async ({ page }) => {
  await runs(page).first().click();
  const details = page.getByRole('dialog', { name: 'Course à pied' });
  await details.getByRole('button', { name: 'Supprimer' }).click();
  await details.getByRole('button', { name: 'Cet événement' }).click();
  await expect(runs(page)).toHaveCount(2);

  await runs(page).first().click();
  await page.getByRole('dialog', { name: 'Course à pied' }).getByRole('button', { name: 'Modifier' }).click();
  await page.getByRole('button', { name: 'Toute la série' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  await edit.getByLabel('Heure de début').fill('08:00');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(runs(page).first()).toContainText('08:00');
  await expect(runs(page)).toHaveCount(2);
});
