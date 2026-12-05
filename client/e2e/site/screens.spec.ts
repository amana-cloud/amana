import { fileURLToPath } from 'node:url';
import type { Browser, Page } from '@playwright/test';
import { en } from '../../src/i18n/en';
import { fr } from '../../src/i18n/fr';
import { expect, mailTest as test } from '../app/calendar';
import { signIn } from '../stack/stack';

/**
 * The screenshots of the presentation site (website/), taken from the app on the running stack and
 * its fixtures (e2e/fixtures), in each language the site has, on a desktop and a phone. Not a test:
 * run it on purpose with `bun run site:screenshots`, then look at the images before committing them.
 */
const assets = fileURLToPath(new URL('../../../website/dist/assets/', import.meta.url));

const languages = [
  { lang: 'fr', locale: 'fr-FR', t: fr },
  { lang: 'en', locale: 'en-GB', t: en },
] as const;

// The first pages wait for the development server to compile the app.
test.describe.configure({ timeout: 90_000 });

/** The fixture mail is French in both languages: its subjects do not change. */
const conversation = "Point d'équipe de jeudi";

/** The app in this language: signed in in French (the identity provider's page), then switched. */
async function inLanguage(page: Page, lang: string, t: typeof fr) {
  await page.evaluate((l) => localStorage.setItem('amana-lang', l), lang);
  await page.reload();
  await expect(list(page).getByRole('heading', { name: t.folders.inbox })).toBeVisible();
}

for (const { lang, locale, t } of languages) {
  test.describe(lang, () => {
    test.use({ locale, timezoneId: 'Europe/Paris', colorScheme: 'light' });

    test.beforeEach(async ({ mailbox, page }) => {
      await expect(mailbox.list).toBeVisible();
      await inLanguage(page, lang, t);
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
      // The fixture events are this week's: the calendar opens on them.
      await expect(page.getByRole('main').getByText('Revue de la maquette avec Léa')).toBeVisible();
      await shoot(page, lang, 'calendar');
    });

    test('admin', async ({ browser }) => {
      // The test accounts are no administrators: the stack's own is.
      const page = await adminPage(browser, locale);
      await inLanguage(page, lang, t);
      await (await sidebarButton(page, t, /moi@amana\.test/)).click();
      await page
        .getByRole('dialog', { name: t.account })
        .getByRole('button', { name: new RegExp(`^${t.administration}`) })
        .click();
      await expect(page.getByRole('row').nth(1)).toBeVisible();
      await shoot(page, lang, 'admin');
      await page.context().close();
    });
  });
}

/** A page signed in as the stack's administrator, in a context of its own, as the project's device. */
async function adminPage(browser: Browser, locale: string): Promise<Page> {
  const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = test.info().project.use;
  const context = await browser.newContext({
    viewport,
    userAgent,
    deviceScaleFactor,
    isMobile,
    hasTouch,
    locale,
    timezoneId: 'Europe/Paris',
    colorScheme: 'light',
  });
  const page = await context.newPage();
  await signIn(page, 'moi');
  return page;
}

const list = (page: Page) => page.getByRole('region', { name: 'Conversations' });

/** A sidebar button; on a phone, the sidebar opens from the menu first. */
async function sidebarButton(page: Page, t: typeof fr, name: string | RegExp) {
  const sidebar = page.getByRole('complementary');
  if (!(await sidebar.isVisible())) {
    await list(page).getByRole('button', { name: t.menu }).click();
  }
  return sidebar.getByRole('button', { name });
}

/** No hover left from the last click, fonts loaded: then `assets/<lang>/<name>[-mobile].png`. */
async function shoot(page: Page, lang: string, name: string) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => document.fonts.ready);
  const suffix = test.info().project.name.endsWith('mobile') ? '-mobile' : '';
  await page.screenshot({ path: `${assets}${lang}/${name}${suffix}.png`, animations: 'disabled', caret: 'hide' });
}
