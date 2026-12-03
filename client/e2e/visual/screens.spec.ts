import type { Page } from '@playwright/test';
import { expect, test } from '../demo/fixtures';

/**
 * The pointer moved out of the way first (no hover state left from the last
 * click), and fonts loaded (under load, a screen right after navigation can be
 * captured in the fallback font).
 */
async function screenshot(page: Page, name: string) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  await expect(page).toHaveScreenshot(name);
}

/**
 * Reference screenshots of the main screens, in both themes: a style change that
 * moves pixels shows up here. Refresh them on purpose with --update-snapshots.
 */
for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(colorScheme, () => {
    test.use({ colorScheme });
    test.beforeEach(async ({ page }) => {
      await page.clock.setFixedTime(new Date('2026-11-20T10:00:00+01:00'));
    });

    test('sign-in', async ({ page }) => {
      await page.goto('/');
      await screenshot(page, `${colorScheme}-sign-in.png`);
    });

    test('inbox', async ({ mailbox, page }) => {
      await expect(mailbox.list).toBeVisible();
      await screenshot(page, `${colorScheme}-inbox.png`);
    });

    test('conversation', async ({ mailbox, page }) => {
      await mailbox.openConversation("Point d'équipe de jeudi");
      await screenshot(page, `${colorScheme}-conversation.png`);
    });

    test('html message', async ({ mailbox, page }) => {
      await mailbox.openConversation('Votre relevé de novembre est disponible');
      await expect(
        mailbox.reader.frameLocator('iframe').getByRole('heading', { name: 'Votre relevé de novembre est disponible' }),
      ).toBeVisible();
      await screenshot(page, `${colorScheme}-html-message.png`);
    });

    test('selection', async ({ mailbox, page }) => {
      await mailbox.list.getByRole('checkbox', { name: /Point d'équipe de jeudi/ }).check();
      await screenshot(page, `${colorScheme}-selection.png`);
    });

    test.describe('with a pointer', () => {
      // Before the mailbox fixture builds the demo, as in e2e/demo.
      test.skip(({ isMobile }) => isMobile, 'no hover on touch screens');

      test('row actions on hover', async ({ mailbox }) => {
        await mailbox.row("Point d'équipe de jeudi").hover();
        await expect(mailbox.list).toHaveScreenshot(`${colorScheme}-row-actions.png`);
      });
    });

    test('search results', async ({ mailbox, page }) => {
      await mailbox.search.fill('budget');
      await mailbox.search.press('Enter');
      await expect(mailbox.list.getByRole('heading', { name: 'Résultats de recherche' })).toBeVisible();
      await screenshot(page, `${colorScheme}-search.png`);
    });

    test('no results', async ({ mailbox, page }) => {
      await mailbox.search.fill('introuvable');
      await mailbox.search.press('Enter');
      await expect(mailbox.list.getByText('Effacer la recherche')).toBeVisible();
      await screenshot(page, `${colorScheme}-no-results.png`);
    });

    test('empty label', async ({ mailbox, page }) => {
      await (await mailbox.sidebarButton('Nouveau libellé')).click();
      await page.getByRole('dialog').getByLabel('Nom').fill('Associations');
      await page.getByRole('dialog').getByRole('button', { name: 'Créer' }).click();
      await mailbox.goTo('Associations');
      await screenshot(page, `${colorScheme}-empty-label.png`);
    });

    test('undo notification', async ({ mailbox, page }) => {
      await mailbox.list.getByRole('checkbox', { name: /Point d'équipe de jeudi/ }).check();
      // The bulk action (title with its shortcut), not the archive button of the hovered row.
      await mailbox.list.getByTitle('Archiver (E)').click();
      await expect(mailbox.toast).toBeVisible();
      await screenshot(page, `${colorScheme}-toast.png`);
    });

    test('account panel', async ({ mailbox, page }) => {
      await mailbox.openAccount();
      // Details load when the panel opens: wait for them before the screenshot.
      await expect(page.getByRole('dialog', { name: 'Compte' })).toContainText('Admin');
      await screenshot(page, `${colorScheme}-account.png`);
    });

    test('administration', async ({ mailbox, page }) => {
      const panel = await mailbox.openAccount();
      await panel.getByRole('button', { name: /^Administration/ }).click();
      await expect(page.getByRole('cell', { name: 'Désactivé' })).toBeVisible();
      await screenshot(page, `${colorScheme}-administration.png`);
    });

    test('administration-groups', async ({ mailbox, page }) => {
      const panel = await mailbox.openAccount();
      await panel.getByRole('button', { name: /^Administration/ }).click();
      await page.getByRole('button', { name: /Groupes/ }).click();
      await page.getByRole('button', { name: 'Supprimer le groupe equipe' }).click();
      await expect(page.getByRole('dialog', { name: 'Supprimer le groupe equipe' })).toBeVisible();
      await screenshot(page, `${colorScheme}-administration-groups.png`);
    });

    test('administration-domain', async ({ mailbox, page }) => {
      const panel = await mailbox.openAccount();
      await panel.getByRole('button', { name: /^Administration/ }).click();
      await page.getByRole('button', { name: /Domaines/ }).click();
      await page.getByRole('button', { name: 'Gérer amana.test' }).click();
      await expect(page.getByRole('dialog', { name: 'Gérer amana.test' })).toContainText('Différent');
      await screenshot(page, `${colorScheme}-administration-domain.png`);
    });

    test('administration-user', async ({ mailbox, page }) => {
      const panel = await mailbox.openAccount();
      await panel.getByRole('button', { name: /^Administration/ }).click();
      await page.getByRole('button', { name: 'Gérer Camille Laurent' }).click();
      // Generated at random: a fixed one for the picture.
      await page.getByRole('textbox', { name: 'Mot de passe temporaire' }).fill('Kx7m-Pq2r-Vn4t');
      await screenshot(page, `${colorScheme}-administration-user.png`);
    });

    test('composer', async ({ mailbox, page }) => {
      await (await mailbox.sidebarButton('Nouveau message')).click();
      await page.getByRole('dialog', { name: 'Nouveau message' }).getByRole('combobox', { name: 'À' }).fill('cam');
      await screenshot(page, `${colorScheme}-composer.png`);
    });

    test('settings', async ({ mailbox, page }) => {
      await (await mailbox.sidebarButton('Paramètres')).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await screenshot(page, `${colorScheme}-settings.png`);
    });

    test('new label', async ({ mailbox, page }) => {
      await (await mailbox.sidebarButton('Nouveau libellé')).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await screenshot(page, `${colorScheme}-new-label.png`);
    });

    test('command palette', async ({ mailbox, page }) => {
      await expect(mailbox.list).toBeVisible();
      await page.keyboard.press('Control+k');
      await expect(page.getByRole('dialog')).toBeVisible();
      await screenshot(page, `${colorScheme}-command-palette.png`);
    });

    test('shortcuts', async ({ mailbox, page }) => {
      await expect(mailbox.list).toBeVisible();
      await page.keyboard.press('?');
      await expect(page.getByRole('dialog')).toBeVisible();
      await screenshot(page, `${colorScheme}-shortcuts.png`);
    });
  });
}
