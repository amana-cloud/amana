import { fileURLToPath } from 'node:url';
import { expect, type Page, test } from '@playwright/test';
import { en } from '../../src/i18n/en';
import { fr } from '../../src/i18n/fr';

/**
 * The screenshots of the presentation site (website/), taken from the demo in each
 * language the site has, on a desktop and a phone. Not a test: run it on purpose
 * with `bun run site:screenshots`, then look at the images before committing them.
 */
const assets = fileURLToPath(new URL('../../../website/dist/assets/', import.meta.url));

const languages = [
  { lang: 'fr', locale: 'fr-FR', t: fr },
  { lang: 'en', locale: 'en-GB', t: en },
] as const;

// The first pages wait for the development server to compile the app.
test.describe.configure({ timeout: 60_000 });

/** The demo's generated mail is French in both languages: its subjects do not change. */
const conversation = "Point d'équipe de jeudi";

for (const { lang, locale, t } of languages) {
  test.describe(lang, () => {
    test.use({ locale, timezoneId: 'Europe/Paris', colorScheme: 'light' });

    test.beforeEach(async ({ page }) => {
      await page.clock.setFixedTime(new Date('2026-11-20T10:00:00+01:00'));
      await page.goto('/');
      await page.getByRole('button', { name: t.tryDemo }).click();
      await expect(list(page).getByRole('heading', { name: t.folders.inbox })).toBeVisible();
    });

    test('inbox', async ({ page }) => {
      await shoot(page, lang, 'inbox');
    });

    test('reading', async ({ page }) => {
      await list(page)
        .getByRole('listitem')
        .filter({ has: page.getByText(conversation, { exact: true }) })
        .getByRole('button')
        .first()
        .click();
      await expect(page.getByRole('region', { name: t.reader }).getByRole('heading', { level: 1 })).toBeVisible();
      await shoot(page, lang, 'reading');
    });

    test('calendar', async ({ page }) => {
      await (await sidebarButton(page, t, t.apps)).click();
      await page.getByRole('dialog', { name: t.apps }).getByRole('link', { name: t.appNames.calendar }).click();
      // The demo's events are this week's: the calendar opens on them.
      await expect(page.getByRole('main').getByText('Revue de la maquette avec Léa')).toBeVisible();
      await shoot(page, lang, 'calendar');
    });

    test('admin', async ({ page }) => {
      await (await sidebarButton(page, t, /moi@amana\.local/)).click();
      await page
        .getByRole('dialog', { name: t.account })
        .getByRole('button', { name: new RegExp(`^${t.administration}`) })
        .click();
      await expect(page.getByRole('cell', { name: t.adminDisabled })).toBeVisible();
      await shoot(page, lang, 'admin');
    });
  });
}

const list = (page: Page) => page.getByRole('region', { name: 'Conversations' });

/** A sidebar button; on a phone, the sidebar opens from the menu first. */
async function sidebarButton(page: Page, t: typeof fr, name: string | RegExp) {
  const sidebar = page.getByRole('complementary');
  if (!(await sidebar.isVisible())) await list(page).getByRole('button', { name: t.menu }).click();
  return sidebar.getByRole('button', { name });
}

/** No hover left from the last click, fonts loaded: then `assets/<lang>/<name>[-mobile].png`. */
async function shoot(page: Page, lang: string, name: string) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  const suffix = test.info().project.name.endsWith('mobile') ? '-mobile' : '';
  await page.screenshot({ path: `${assets}${lang}/${name}${suffix}.png`, animations: 'disabled', caret: 'hide' });
}
