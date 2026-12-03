import type { Page } from '@playwright/test';
import { shareCalendar } from '../fixtures/calendar';
import { ensurePerson } from '../fixtures/load';
import { signedIn } from '../stack/stack';
import { expect, test } from './calendar';

/** The side panel, where the calendars are listed: opened from the menu on small screens. */
async function openPanel(page: Page, isMobile: boolean) {
  if (isMobile) await page.getByRole('main').getByRole('button', { name: 'Menu' }).click();
  await expect(page.getByRole('region', { name: 'Mes calendriers' })).toBeVisible();
}

test.beforeEach(async ({ mailbox, page, isMobile }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
  await openPanel(page, isMobile);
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

test('a calendar is hidden and shown again with its box, kept across the visit', async ({ page, isMobile }) => {
  const work = page.getByRole('checkbox', { name: 'Travail' });
  // Its name, a label: the box itself is drawn over a hidden input.
  await page.getByRole('complementary').getByText('Travail', { exact: true }).click();
  await expect(work).not.toBeChecked();

  // Through the mail and back: the mail server kept it.
  await page.goBack();
  await page.goForward();
  await openPanel(page, isMobile);
  await expect(page.getByRole('checkbox', { name: 'Travail' })).not.toBeChecked();
  await page.getByRole('complementary').getByText('Travail', { exact: true }).click();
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

// Fixme: the app does not open for someone a colleague shared only a calendar with ("Impossible de
// joindre le serveur mail"): it reads the mailboxes of every account with mail in the session, and
// the mail server refuses that for this one (accountNotSupportedByMethod).
test.fixme('a calendar shared alone, without any mail, is listed with the others', async ({ browser, person }) => {
  const reader = await ensurePerson(`${person.username}-reader`);
  await shareCalendar(`${person.username}-team`, reader.username, 'Équipe', '#ea580c');
  const page = await signedIn(browser, reader.username);
  await page.getByRole('button', { name: 'Applications' }).filter({ visible: true }).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
  const menu = page.getByRole('main').getByRole('button', { name: 'Menu' });
  if (await menu.isVisible()) await menu.click();
  await expect(
    page.getByRole('region', { name: 'Autres calendriers' }).getByRole('checkbox', { name: /^Équipe/ }),
  ).toBeChecked();
  await page.context().close();
});
