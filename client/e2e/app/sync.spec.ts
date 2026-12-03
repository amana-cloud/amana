import type { Page } from '@playwright/test';
import { MailServer, otherClient } from './sync-server';
import { expect, type Mailbox, test } from './test';

const TEAM_MEETING = "Point d'équipe de jeudi";

const archive = async (mailbox: Mailbox, subject: string) => {
  await mailbox.list.getByRole('checkbox', { name: new RegExp(subject) }).check();
  await mailbox.list.getByTitle('Archiver (E)').click();
  await expect(mailbox.row(subject)).toHaveCount(0);
};

/** Where the conversation's messages are on the server. */
const foldersOnServer = async (client: Awaited<ReturnType<typeof otherClient>>, subject: string) =>
  (await client.find(subject)).map((e) => e.folder);

/** The inbox's unread badge, once the app sorted the fixtures into tabs and counted them again. */
async function settledBadge(mailbox: Mailbox, client: Awaited<ReturnType<typeof otherClient>>) {
  const badge = async () =>
    Number((await (await mailbox.sidebarButton(/^Boîte de réception/)).textContent())?.replace(/\D/g, ''));
  await expect.poll(client.unsorted, { timeout: 15_000 }).toBe(0);
  const unread = await client.primaryUnread();
  expect(unread).toBeGreaterThan(0);
  await expect.poll(badge, { timeout: 10_000 }).toBe(unread);
  return { badge, before: unread };
}

/**
 * A conversation's "Mark as read" or "Mark as unread": on its row, shown on hover; small screens
 * show none there, it is the selection's then (checked for it, unchecked after).
 */
async function readAction(mailbox: Mailbox, subject: string, name: string, isMobile: boolean) {
  const row = mailbox.row(subject);
  if (!isMobile) {
    await row.hover();
    return { button: row.getByRole('button', { name, exact: true }), done: async () => {} };
  }
  // The sidebar, opened to read a badge, covers the list: closed from its backdrop's edge, beside it.
  const close = mailbox.page.getByRole('button', { name: 'Fermer le menu' });
  const backdrop = (await close.isVisible()) && (await close.boundingBox());
  if (backdrop) await close.click({ position: { x: backdrop.width - 5, y: backdrop.height / 2 } });
  const box = row.getByRole('checkbox');
  await box.check();
  return { button: mailbox.list.getByTitle(new RegExp(`^${name} \\(`)), done: () => box.uncheck() };
}

async function markRead(mailbox: Mailbox, subject: string, name: string, isMobile: boolean) {
  const { button, done } = await readAction(mailbox, subject, name, isMobile);
  await button.click();
  if (await mailbox.row(subject).getByRole('checkbox').isChecked()) await done();
}

/** The push down: the app is never told of changes, until it reads the server state again on its own. */
async function pushDown(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith('/jmap/eventsource'),
    (route) => route.abort('connectionfailed'),
  );
  // The stream open already is closed with the page.
  await page.reload();
  await expect(page.getByRole('heading', { level: 2, name: 'Boîte de réception' })).toBeVisible();
}

/** Archives the conversation while another client stars it, unseen here, then undoes it. */
async function archiveAndUndoWhileStarredElsewhere(mailbox: Mailbox) {
  const server = await MailServer.of(mailbox.page);
  const client = await otherClient(mailbox.person.username);
  const onServer = async () => (await client.find(TEAM_MEETING)).map((e) => [e.folder, e.starred]);
  // Starred in another client: this one does not read it meanwhile, its copy is stale.
  server.hold('load');
  await client.change(TEAM_MEETING, { starred: true });

  await archive(mailbox, TEAM_MEETING);
  await expect(mailbox.toast).toContainText('Conversation archivée');
  // Only the move is written: the star stays.
  await expect.poll(onServer).toEqual([['archive', true]]);

  await server.release('load');
  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect.poll(onServer).toEqual([['inbox', true]]);
}

test('archiving and its undo keep a star another client added meanwhile', async ({ mailbox }) => {
  await archiveAndUndoWhileStarredElsewhere(mailbox);
});

// App bug: after the undo the row often stays unstarred, though the server has the star, until
// something else makes the app read the server again (showing the tab again does).
test.fixme('the star another client added shows after archiving and its undo', async ({ mailbox }) => {
  await archiveAndUndoWhileStarredElsewhere(mailbox);
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
});

test('a change the server could not take for a moment is sent again', async ({ mailbox, page }) => {
  const server = await MailServer.of(page);
  const client = await otherClient(mailbox.person.username);
  server.fail('push', 2);
  await archive(mailbox, TEAM_MEETING);
  // Tried again after a second, then two: through on the third try, and still archived here.
  await expect.poll(() => foldersOnServer(client, TEAM_MEETING), { timeout: 10_000 }).toEqual(['archive']);
  expect(server.count('push')).toBe(3);
  await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);
});

test('a change waiting for the server goes as soon as the connection is back', async ({ mailbox, page }) => {
  const server = await MailServer.of(page);
  const client = await otherClient(mailbox.person.username);
  server.fail('push', 100);
  await archive(mailbox, TEAM_MEETING);
  await expect.poll(() => server.count('push'), { timeout: 5_000 }).toBe(2);

  // The next try is two seconds away: the connection coming back sends it now.
  server.fail('push', 0);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => server.count('push'), { timeout: 1_000 }).toBe(3);
  await expect.poll(() => foldersOnServer(client, TEAM_MEETING)).toEqual(['archive']);
});

test('a change the server refuses is undone, and the person told', async ({ mailbox, page }) => {
  const server = await MailServer.of(page);
  const client = await otherClient(mailbox.person.username);
  server.refuse(1);
  await mailbox.list.getByRole('checkbox', { name: new RegExp(TEAM_MEETING) }).check();
  await mailbox.list.getByTitle('Archiver (E)').click();
  await expect(mailbox.toast).toContainText(
    'La modification n’a pas pu être enregistrée sur le serveur : elle a été annulée',
  );
  await expect(mailbox.row(TEAM_MEETING)).toBeVisible();
  expect(await foldersOnServer(client, TEAM_MEETING)).toEqual(['inbox']);
});

test('a list page that fails is tried again a little later', async ({ mailbox, page }) => {
  const server = await MailServer.of(page);
  server.fail('page', 1);
  await mailbox.goTo('Archives');
  await expect(mailbox.list.getByRole('listitem').first()).toBeVisible();
  // Archives' first page: failed once, through on the next try.
  expect(server.count('page')).toBeGreaterThanOrEqual(2);
});

test('a list that keeps failing stops asking, until the person tries again', async ({ mailbox, page }) => {
  const server = await MailServer.of(page);
  server.fail('page', 1000);
  await mailbox.goTo('Archives');
  // Each try is asked again a few times by the connection itself, waiting longer each time.
  await expect(mailbox.list.getByRole('button', { name: 'Réessayer' })).toBeVisible({ timeout: 30_000 });
  // Then nothing more on its own.
  const asked = server.count('page');
  await page.waitForTimeout(2_000);
  expect(server.count('page')).toBe(asked);

  server.fail('page', 0);
  await mailbox.list.getByRole('button', { name: 'Réessayer' }).click();
  await expect(mailbox.list.getByRole('listitem').first()).toBeVisible();
});

test('a list that failed loads again when the connection comes back', async ({ mailbox, page }) => {
  const server = await MailServer.of(page);
  server.fail('page', 1000);
  await mailbox.goTo('Archives');
  await expect(mailbox.list.getByRole('button', { name: 'Réessayer' })).toBeVisible({ timeout: 30_000 });
  server.fail('page', 0);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(mailbox.list.getByRole('listitem').first()).toBeVisible();
});

test('a reload that read the server before a star does not take it back', async ({ mailbox, page }) => {
  const server = await MailServer.of(page);
  // The server state is read again, slowly: its answer is from before the star.
  server.hold('load');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => server.waiting('load')).toBe(1);

  await mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Ajouter aux favoris' }).click();
  await expect.poll(() => server.count('push')).toBe(1);

  // The late answer given: the star stays. The star went through, which asks for another read, held too.
  await server.release('load', 1);
  await expect.poll(() => server.waiting('load')).toBe(1);
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
  await server.release('load');
  await page.waitForTimeout(500);
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
});

test('a search page read before a star does not take it back', async ({ mailbox, page }) => {
  const server = await MailServer.of(page);
  // Reloads held too: what shows is what the page does to the list.
  server.hold('page');
  server.hold('load');
  // Found at once among what is loaded, while the server's answer waits.
  await mailbox.search.fill('jeudi');
  await expect.poll(() => server.waiting('page')).toBe(1);
  await mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Ajouter aux favoris' }).click();
  await expect.poll(() => server.count('push')).toBe(1);

  await server.release('page');
  await page.waitForTimeout(500);
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
  await server.release('load');
  await page.waitForTimeout(500);
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
});

for (const [when, event] of [
  ['the connection comes back', 'online'],
  ['the tab is shown again', 'visibilitychange'],
] as const) {
  test(`what changed while the push was down shows when ${when}`, async ({ mailbox, page }) => {
    const client = await otherClient(mailbox.person.username);
    await pushDown(page);
    await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Ajouter aux favoris' })).toBeVisible();
    // Starred elsewhere, and never told.
    await client.change(TEAM_MEETING, { starred: true });
    await page.waitForTimeout(1_000);
    await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Ajouter aux favoris' })).toBeVisible();

    await page.evaluate((type) => (type === 'online' ? window : document).dispatchEvent(new Event(type)), event);
    await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
  });
}

// App bug: the change of the loaded conversations and the one of the whole folder (bulk) are sent at
// once; the mail server turns the later one down ("Another process modified this message"), and the
// app drops it with a console warning, neither tried again nor told: the conversations never loaded
// stay in the folder, and the undo leaves the loaded ones in the trash.
test.fixme('every conversation of a folder can be selected and deleted, those not loaded too', async ({ mailbox }) => {
  const client = await otherClient(mailbox.person.username);
  // More than a page: the folder holds conversations the list never loads.
  await client.add('archive', 60);
  const archived = () => client.countIn('archive');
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
  const BILL = "Votre facture d'électricité";
  const server = await MailServer.of(page);
  const client = await otherClient(mailbox.person.username);
  server.refuse(
    1,
    (await client.find(BILL)).map((e) => e.id),
  );
  await mailbox.list.getByRole('checkbox', { name: new RegExp(TEAM_MEETING) }).check();
  await mailbox.list.getByRole('checkbox', { name: new RegExp(BILL) }).check();
  await mailbox.list.getByTitle('Archiver (E)').click();
  await expect(mailbox.toast).toContainText('La modification n’a pas pu être enregistrée sur le serveur');
  await expect(mailbox.row(BILL)).toBeVisible();
  await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);
  expect(await foldersOnServer(client, TEAM_MEETING)).toEqual(['archive']);
  expect(await foldersOnServer(client, BILL)).toEqual(['inbox']);
});

test('the unread badge moves as soon as a conversation is read, before the server counts again', async ({
  mailbox,
  page,
  isMobile,
}) => {
  const client = await otherClient(mailbox.person.username);
  const { badge, before } = await settledBadge(mailbox, client);
  const server = await MailServer.of(page);
  // The server state is not read again meanwhile: what moves the badge is the local change.
  server.hold('load');

  await markRead(mailbox, TEAM_MEETING, 'Marquer comme lu', isMobile);
  await expect.poll(badge).toBe(before - 1);
  await markRead(mailbox, TEAM_MEETING, 'Marquer comme non lu', isMobile);
  await expect.poll(badge).toBe(before);
});

test('the unread badge stays as the server counts it while the list loads its pages', async ({ mailbox, page }) => {
  const client = await otherClient(mailbox.person.username);
  // Older than the fixtures, some unread: more than a page.
  await client.add('inbox', 60, { unreadEvery: 3 });
  await page.reload();
  await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
  const { badge, before } = await settledBadge(mailbox, client);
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
  const server = await MailServer.of(page);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => server.count('load')).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  expect(await badge()).toBe(before);
});

test('starring, reading and labelling can be undone, keeping what changed elsewhere', async ({ mailbox, isMobile }) => {
  const client = await otherClient(mailbox.person.username);
  const onServer = async () =>
    (await client.find(TEAM_MEETING)).map(({ starred, read, labels }) => ({ starred, read, labels }));
  const [initial] = await onServer();
  const row = mailbox.row(TEAM_MEETING);

  await row.getByRole('button', { name: 'Ajouter aux favoris' }).click();
  await expect(mailbox.toast).toContainText('Conversation ajoutée aux favoris');
  // Read in another client meanwhile, and told: the undo leaves that.
  await client.change(TEAM_MEETING, { read: true });
  const told = await readAction(mailbox, TEAM_MEETING, 'Marquer comme non lu', isMobile);
  await expect(told.button).toBeVisible();
  await told.done();
  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect(row.getByRole('button', { name: 'Ajouter aux favoris' })).toBeVisible();
  await expect.poll(onServer).toEqual([{ ...initial, starred: false, read: true }]);

  await markRead(mailbox, TEAM_MEETING, 'Marquer comme non lu', isMobile);
  await expect(mailbox.toast).toContainText('Conversation marquée comme non lue');
  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect.poll(onServer).toEqual([{ ...initial, starred: false, read: true }]);

  await row.getByRole('checkbox').check();
  await mailbox.list.getByRole('button', { name: 'Libellés' }).click();
  await mailbox.page.getByRole('menuitemcheckbox', { name: 'Factures' }).click();
  await expect(mailbox.toast).toContainText('Libellé ajouté à la conversation');
  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect.poll(onServer).toEqual([{ ...initial, starred: false, read: true }]);
});

test('lists not shown for a while are let go, with their messages, and load again when shown', async ({
  mailbox,
  page,
}) => {
  const STATEMENT = 'Votre relevé de novembre est disponible';
  const server = await MailServer.of(page);
  await expect(mailbox.row(STATEMENT)).toBeVisible();

  // Eight other lists: the inbox is the one shown longest ago, let go.
  for (const folder of ['Envoyés', 'Favoris', 'Archives', 'Personnel', 'Spam', 'Corbeille', 'Brouillons']) {
    await mailbox.goTo(folder);
  }
  await mailbox.search.fill('introuvable');
  await expect(mailbox.list).toContainText('Aucun résultat');

  // Its messages are gone too: nothing shows until its page is asked of the server again.
  const pages = server.count('page');
  server.hold('page');
  await mailbox.search.fill('');
  await mailbox.goTo('Boîte de réception');
  await expect.poll(() => server.waiting('page')).toBeGreaterThan(0);
  await expect(mailbox.row(STATEMENT)).toHaveCount(0);
  await server.release('page');
  await expect(mailbox.row(STATEMENT)).toBeVisible();
  expect(server.count('page')).toBeGreaterThan(pages);
});

test('a deletion for good not sent yet when the page closes is sent on the next visit', async ({ mailbox, page }) => {
  const client = await otherClient(mailbox.person.username);
  const stored = () =>
    page.evaluate(() =>
      Object.keys(localStorage)
        .filter((key) => key.startsWith('amana-pending-destroy:'))
        .flatMap((key) => JSON.parse(localStorage.getItem(key) ?? '[]')),
    );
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
  // Closed before the delay, and what it sends as it closes does not make it (the browser may
  // not manage): the requests that outlive the page fail.
  await page.evaluate(() => {
    const send = window.fetch;
    window.fetch = (input, init) => (init?.keepalive ? Promise.reject(new TypeError('closed')) : send(input, init));
  });
  // Nor does the next visit's first try, until it is checked that the server still has it.
  const server = await MailServer.of(page);
  server.fail('push', 1000);
  await page.reload();
  await expect(page.getByRole('heading', { level: 2, name: 'Boîte de réception' })).toBeVisible();
  expect(await client.existing(ids)).toEqual(ids);

  // Sent again on this visit.
  server.fail('push', 0);
  await expect.poll(() => client.existing(ids), { timeout: 10_000 }).toEqual([]);
  await expect.poll(stored).toEqual([]);
});
