import type { Page } from '@playwright/test';
import { expect, type Mailbox, test } from './fixtures';

const TEAM_MEETING = "Point d'équipe de jeudi";

/** Where the conversation's messages are on the demo's server. */
const foldersOnServer = (page: Page, subject: string) =>
  page.evaluate((s) => window.amanaDemo.find(s).map((e) => e.folder), subject);

const archive = async (mailbox: Mailbox, subject: string) => {
  await mailbox.list.getByRole('checkbox', { name: new RegExp(subject) }).check();
  await mailbox.list.getByTitle('Archiver (E)').click();
  await expect(mailbox.row(subject)).toHaveCount(0);
};

test('archiving and its undo keep a star another client added meanwhile', async ({ mailbox, page }) => {
  const onServer = () => page.evaluate((s) => window.amanaDemo.find(s).map((e) => [e.folder, e.starred]), TEAM_MEETING);
  // Starred in another tab: this one is not told, its copy is stale.
  await page.evaluate((s) => window.amanaDemo.change(s, { starred: true }, { notify: false }), TEAM_MEETING);

  await archive(mailbox, TEAM_MEETING);
  await expect(mailbox.toast).toContainText('Conversation archivée');
  // Only the move is written: the star stays.
  await expect.poll(onServer).toEqual([['archive', true]]);

  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
  await expect.poll(onServer).toEqual([['inbox', true]]);
});

test('a change the server could not take for a moment is sent again', async ({ mailbox, page }) => {
  await page.evaluate(() => window.amanaDemo.failPushes(2));
  await archive(mailbox, TEAM_MEETING);
  // Tried again after a second, then two: through on the third try, and still archived here.
  await expect.poll(() => foldersOnServer(page, TEAM_MEETING), { timeout: 10_000 }).toEqual(['archive']);
  expect(await page.evaluate(() => window.amanaDemo.pushes())).toBe(3);
  await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);
});

test('a change waiting for the server goes as soon as the connection is back', async ({ mailbox, page }) => {
  await page.evaluate(() => window.amanaDemo.failPushes(100));
  await archive(mailbox, TEAM_MEETING);
  await expect.poll(() => page.evaluate(() => window.amanaDemo.pushes()), { timeout: 5_000 }).toBe(2);

  // The next try is two seconds away: the connection coming back sends it now.
  await page.evaluate(() => {
    window.amanaDemo.failPushes(0);
    window.dispatchEvent(new Event('online'));
  });
  await expect.poll(() => foldersOnServer(page, TEAM_MEETING), { timeout: 1_000 }).toEqual(['archive']);
});

test('a change the server refuses is undone, and the person told', async ({ mailbox, page }) => {
  await page.evaluate(() => window.amanaDemo.failPushes(1, { refuse: true }));
  await mailbox.list.getByRole('checkbox', { name: new RegExp(TEAM_MEETING) }).check();
  await mailbox.list.getByTitle('Archiver (E)').click();
  await expect(mailbox.toast).toContainText(
    'La modification n’a pas pu être enregistrée sur le serveur : elle a été annulée',
  );
  await expect(mailbox.row(TEAM_MEETING)).toBeVisible();
  expect(await foldersOnServer(page, TEAM_MEETING)).toEqual(['inbox']);
});

test('a list page that fails is tried again a little later', async ({ mailbox, page }) => {
  await page.evaluate(() => window.amanaDemo.failPages(1));
  await mailbox.goTo('Archives');
  await expect(mailbox.list.getByRole('listitem').first()).toBeVisible();
  // The inbox's first page, then Archives': failed once, through on the next try.
  expect(await page.evaluate(() => window.amanaDemo.pages())).toBeGreaterThanOrEqual(3);
});

test('a list that keeps failing stops asking, until the person tries again', async ({ mailbox, page }) => {
  await page.evaluate(() => window.amanaDemo.failPages(100));
  await mailbox.goTo('Archives');
  await expect(mailbox.list.getByRole('button', { name: 'Réessayer' })).toBeVisible();
  // Three tries in all, then nothing more on its own.
  const asked = await page.evaluate(() => window.amanaDemo.pages());
  await page.waitForTimeout(2_000);
  expect(await page.evaluate(() => window.amanaDemo.pages())).toBe(asked);

  await page.evaluate(() => window.amanaDemo.failPages(0));
  await mailbox.list.getByRole('button', { name: 'Réessayer' }).click();
  await expect(mailbox.list.getByRole('listitem').first()).toBeVisible();
});

test('a list that failed loads again when the connection comes back', async ({ mailbox, page }) => {
  await page.evaluate(() => window.amanaDemo.failPages(100));
  await mailbox.goTo('Archives');
  await expect(mailbox.list.getByRole('button', { name: 'Réessayer' })).toBeVisible();
  await page.evaluate(() => {
    window.amanaDemo.failPages(0);
    window.dispatchEvent(new Event('online'));
  });
  await expect(mailbox.list.getByRole('listitem').first()).toBeVisible();
});
