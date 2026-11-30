import { expect, test } from './fixtures';

test.skip(({ isMobile }) => isMobile, 'the calendar list sits in the sidebar, not shown on small screens');

test.beforeEach(async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
});

test('the sidebar lists the person’s calendars, then those shared with them', async ({ page }) => {
  const mine = page.getByRole('region', { name: 'Mes calendriers' });
  const others = page.getByRole('region', { name: 'Autres calendriers' });
  await expect(mine.getByRole('checkbox')).toHaveCount(2);
  await expect(mine.getByRole('checkbox', { name: 'Personnel' })).toBeChecked();
  await expect(others.getByRole('checkbox', { name: /^Équipe/ })).toBeChecked();
  // Shared with the person: theirs to show or hide, not to rename.
  await expect(others.getByRole('button', { name: /Modifier/ })).toHaveCount(0);
});

test('a calendar is hidden and shown again with its box, kept across the visit', async ({ page }) => {
  const work = page.getByRole('checkbox', { name: 'Travail' });
  await work.uncheck({ force: true });
  await expect(work).not.toBeChecked();

  // Through the mail and back: the server (the demo's) kept it.
  await page.goBack();
  await page.goForward();
  await expect(page.getByRole('checkbox', { name: 'Travail' })).not.toBeChecked();
  await page.getByText('Travail', { exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Travail' })).toBeChecked();
});

test('a calendar is created, then renamed', async ({ page }) => {
  const mine = page.getByRole('region', { name: 'Mes calendriers' });
  await mine.getByRole('button', { name: 'Nouveau calendrier' }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouveau calendrier' });
  await expect(dialog.getByLabel('Nom')).toBeFocused();
  await expect(dialog.getByRole('button', { name: 'Créer' })).toBeDisabled();
  await dialog.getByLabel('Nom').fill('Sport');
  await dialog.getByRole('radio', { name: 'Couleur 4' }).check({ force: true });
  await dialog.getByRole('button', { name: 'Créer' }).click();
  await expect(dialog).toBeHidden();
  await expect(mine.getByRole('checkbox')).toHaveCount(3);
  await expect(mine.getByRole('checkbox', { name: 'Sport' })).toBeChecked();

  await mine.getByRole('button', { name: 'Modifier « Sport »' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier « Sport »' });
  await expect(edit.getByRole('radio', { name: 'Couleur 4' })).toBeChecked();
  await edit.getByLabel('Nom').fill('Course à pied');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(mine.getByRole('checkbox', { name: 'Course à pied' })).toBeVisible();
  await expect(mine.getByRole('checkbox', { name: 'Sport' })).toHaveCount(0);
});
