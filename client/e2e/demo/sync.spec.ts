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

test('a reload that read the server before a star does not take it back', async ({ mailbox, page }) => {
  // The server state is read again, slowly: its answer is from before the star.
  await page.evaluate(() => {
    window.amanaDemo.hold('load');
    window.amanaDemo.notify();
  });
  await expect.poll(() => page.evaluate(() => window.amanaDemo.held('load'))).toBe(1);

  await mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Ajouter aux favoris' }).click();
  // The star went through, which asks for another reload, held too.
  await expect.poll(() => page.evaluate(() => window.amanaDemo.held('load'))).toBe(2);

  await page.evaluate(() => window.amanaDemo.release('load', 1));
  await page.waitForTimeout(500);
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
  await page.evaluate(() => window.amanaDemo.release('load'));
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
});

test('a search page read before a star does not take it back', async ({ mailbox, page }) => {
  // Reloads held too: what shows is what the page does to the list.
  await page.evaluate(() => {
    window.amanaDemo.hold('page');
    window.amanaDemo.hold('load');
  });
  // Found at once among what is loaded, while the server's answer waits.
  await mailbox.list.getByRole('searchbox').fill('jeudi');
  await expect.poll(() => page.evaluate(() => window.amanaDemo.held('page'))).toBe(1);
  await mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Ajouter aux favoris' }).click();
  await expect.poll(() => page.evaluate(() => window.amanaDemo.pushes())).toBe(1);

  await page.evaluate(() => window.amanaDemo.release('page'));
  await page.waitForTimeout(500);
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
  await page.evaluate(() => window.amanaDemo.release('load'));
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
});

for (const [when, event] of [
  ['the connection comes back', 'online'],
  ['the tab is shown again', 'visibilitychange'],
] as const) {
  test(`what changed while the push was down shows when ${when}`, async ({ mailbox, page }) => {
    // Starred elsewhere, and never told: the push was down.
    await page.evaluate((s) => window.amanaDemo.change(s, { starred: true }, { notify: false }), TEAM_MEETING);
    await page.waitForTimeout(500);
    await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Ajouter aux favoris' })).toBeVisible();

    await page.evaluate((type) => (type === 'online' ? window : document).dispatchEvent(new Event(type)), event);
    await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
  });
}

test('every conversation of a folder can be selected and deleted, those not loaded too', async ({ mailbox, page }) => {
  const archived = () => page.evaluate(() => window.amanaDemo.count('archive'));
  const before = await archived();
  await mailbox.goTo('Archives');
  await mailbox.list.getByRole('listitem').first().getByRole('checkbox').check();
  await mailbox.list.getByRole('checkbox', { name: 'Tout sélectionner' }).click();
  // Only the loaded ones are checked: the folder holds more.
  await mailbox.list.getByRole('button', { name: /^Sélectionner les .+ conversations du dossier$/ }).click();
  // The bar's, above the rows' own.
  await mailbox.list.getByTitle('Supprimer').first().click();
  await expect(mailbox.toast).toContainText(/conversations déplacées dans la corbeille/);
  await expect.poll(archived).toBe(0);
  await expect(mailbox.list.getByRole('listitem')).toHaveCount(0);

  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect.poll(archived).toBe(before);
  await expect(mailbox.list.getByRole('listitem').first()).toBeVisible();
});

test('a change the server refuses for one conversation still goes through for the others', async ({
  mailbox,
  page,
}) => {
  const BUDGET = 'Budget prévisionnel';
  await page.evaluate((s) => window.amanaDemo.refuse(s), BUDGET);
  await mailbox.list.getByRole('checkbox', { name: new RegExp(TEAM_MEETING) }).check();
  await mailbox.list.getByRole('checkbox', { name: new RegExp(BUDGET) }).check();
  await mailbox.list.getByTitle('Archiver (E)').click();
  await expect(mailbox.toast).toContainText('La modification n’a pas pu être enregistrée sur le serveur');
  await expect(mailbox.row(BUDGET)).toBeVisible();
  await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);
  expect(await foldersOnServer(page, TEAM_MEETING)).toEqual(['archive']);
});

test('the unread badge moves as soon as a conversation is read, before the server counts again', async ({
  mailbox,
  page,
}) => {
  const inbox = await mailbox.sidebarButton(/^Boîte de réception/);
  const badge = async () => Number((await inbox.textContent())?.replace(/\D/g, ''));
  await expect.poll(badge).toBeGreaterThan(0);
  const before = await badge();
  // The server state is not read again meanwhile: what moves the badge is the local change.
  await page.evaluate(() => window.amanaDemo.hold('load'));
  const row = mailbox.row(TEAM_MEETING);

  await row.hover();
  await row.getByRole('button', { name: 'Marquer comme lu' }).click();
  await expect.poll(badge).toBe(before - 1);
  await row.hover();
  await row.getByRole('button', { name: 'Marquer comme non lu' }).click();
  await expect.poll(badge).toBe(before);
});

test('the unread badge stays as the server counts it while the list loads its pages', async ({ mailbox, page }) => {
  const inbox = await mailbox.sidebarButton(/^Boîte de réception/);
  const badge = async () => Number((await inbox.textContent())?.replace(/\D/g, ''));
  await expect.poll(badge).toBeGreaterThan(0);
  const before = await badge();
  // Pages loaded are messages the server counted already: they add nothing.
  const rows = mailbox.list.getByRole('list');
  const lastRow = () =>
    rows.evaluate((ul) => {
      ul.parentElement?.scrollTo({ top: ul.scrollHeight });
      return Math.max(...[...ul.querySelectorAll('[data-index]')].map((li) => Number(li.getAttribute('data-index'))));
    });
  await expect.poll(lastRow, { timeout: 15_000 }).toBeGreaterThan(60);
  expect(await badge()).toBe(before);
  // Counted again: the same.
  await page.evaluate(() => window.amanaDemo.notify());
  await page.waitForTimeout(500);
  expect(await badge()).toBe(before);
});

test('starring, reading and labelling can be undone, keeping what changed elsewhere', async ({ mailbox, page }) => {
  const onServer = () =>
    page.evaluate(
      (s) => window.amanaDemo.find(s).map(({ starred, read, labels }) => ({ starred, read, labels })),
      TEAM_MEETING,
    );
  const [initial] = await onServer();
  const row = mailbox.row(TEAM_MEETING);

  await row.getByRole('button', { name: 'Ajouter aux favoris' }).click();
  await expect(mailbox.toast).toContainText('Conversation ajoutée aux favoris');
  // Read in another tab meanwhile: the undo leaves that.
  await page.evaluate((s) => window.amanaDemo.change(s, { read: true }), TEAM_MEETING);
  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect(row.getByRole('button', { name: 'Ajouter aux favoris' })).toBeVisible();
  await expect.poll(onServer).toEqual([{ ...initial, starred: false, read: true }]);

  await row.hover();
  await row.getByRole('button', { name: 'Marquer comme non lu' }).click();
  await expect(mailbox.toast).toContainText('Conversation marquée comme non lue');
  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect.poll(onServer).toEqual([{ ...initial, starred: false, read: true }]);

  await row.getByRole('checkbox').check();
  await mailbox.list.getByRole('button', { name: 'Libellés' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Factures' }).click();
  await expect(mailbox.toast).toContainText('Libellé ajouté à la conversation');
  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect.poll(onServer).toEqual([{ ...initial, starred: false, read: true }]);
});

test('lists not shown for a while are let go, with their messages, and load again when shown', async ({
  mailbox,
  page,
}) => {
  const STATEMENT = 'Votre relevé de novembre est disponible';
  const loaded = () => page.evaluate((s) => window.amanaDemo.isLoaded(s), STATEMENT);
  await expect(mailbox.row(STATEMENT)).toBeVisible();
  expect(await loaded()).toBe(true);

  // Eight other lists: the inbox is the one shown longest ago, let go.
  for (const folder of ['Envoyés', 'Favoris', 'Archives', 'Personnel', 'Spam', 'Corbeille', 'Brouillons']) {
    await mailbox.goTo(folder);
  }
  expect(await loaded()).toBe(true);
  await mailbox.list.getByRole('searchbox').fill('introuvable');
  await expect(mailbox.list).toContainText('Aucun résultat');
  await expect.poll(loaded).toBe(false);

  const pages = await page.evaluate(() => window.amanaDemo.pages());
  await mailbox.goTo('Boîte de réception');
  await expect(mailbox.row(STATEMENT)).toBeVisible();
  expect(await page.evaluate(() => window.amanaDemo.pages())).toBeGreaterThan(pages);
});

test('a deletion for good not sent yet when the page closes is sent on the next visit', async ({ mailbox, page }) => {
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('amana-pending-destroy:own') ?? '[]'));
  await mailbox.goTo('Corbeille');
  const box = mailbox.list.getByRole('listitem').first().getByRole('checkbox');
  const subject = (await box.getAttribute('aria-label'))?.match(/« (.*) »/)?.[1] ?? '';
  expect(subject).not.toBe('');

  // Kept in the browser while its "Undo" waits, let go when undone.
  await box.check();
  await mailbox.list.getByTitle('Supprimer définitivement').first().click();
  await expect.poll(stored).not.toEqual([]);
  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect.poll(stored).toEqual([]);

  await mailbox.row(subject).getByRole('checkbox').check();
  await mailbox.list.getByTitle('Supprimer définitivement').first().click();
  await expect.poll(stored).not.toEqual([]);
  const ids: string[] = await stored();
  // Closed before the delay: the demo starts over from its data, and the deletion is sent again.
  await page.reload();
  await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
  const left = () =>
    page.evaluate(([s, ids]) => window.amanaDemo.find(s).filter((e) => ids.includes(e.id)).length, [
      subject,
      ids,
    ] as const);
  await expect.poll(left).toBe(0);
  await expect.poll(stored).toEqual([]);
});
