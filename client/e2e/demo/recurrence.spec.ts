import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

/**
 * The demo's repeating events: "Point d’équipe" every Monday (shared with the person, not theirs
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
  for (let i = 0; i < 3; i++) await grid(page).getByRole('button', { name: 'Semaine précédente' }).click();
  await expect(grid(page).getByText('Point d’équipe')).toBeVisible();
  await expect(runs(page)).toHaveCount(0);
});

test('an event made to repeat every week shows the next week too', async ({ page }) => {
  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('Cours de piano');
  await dialog.getByLabel('Heure de début').fill('18:00');
  await dialog.getByLabel('Répétition').selectOption('weekly');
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
  // An occurrence follows its series' rule: no repeat to choose.
  await expect(edit.getByLabel('Répétition')).toHaveCount(0);
  await edit.getByLabel('Titre').fill('Course au parc');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(grid(page).getByRole('button', { name: /^Course au parc/ })).toHaveCount(1);
  await expect(runs(page)).toHaveCount(2);
});

test('the series is renamed, its rule made elsewhere kept as it is', async ({ page }) => {
  await runs(page).first().click();
  await page.getByRole('dialog', { name: 'Course à pied' }).getByRole('button', { name: 'Modifier' }).click();
  await page.getByRole('button', { name: 'Toute la série' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  await expect(edit.getByLabel('Répétition')).toHaveValue('custom');
  await edit.getByLabel('Titre').fill('Footing');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(grid(page).getByRole('button', { name: /^Footing/ })).toHaveCount(3);
});
