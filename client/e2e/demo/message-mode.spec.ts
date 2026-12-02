import type { Page } from '@playwright/test';
import { expect, Mailbox, test } from './fixtures';

/**
 * Two messages in the inbox, both unread: Thomas's report, then Camille's answer. Its subject, as the
 * demo data has it, joins its two halves with a long dash (U+2014).
 */
const REPORT = [
  'Compte rendu du comité de pilotage du 17 novembre',
  'décisions, planning révisé, arbitrages budgétaires et prochaines étapes pour chaque lot',
].join(` ${String.fromCharCode(0x2014)} `);
const TEAM_MEETING = "Point d'équipe de jeudi";
/** Four messages in the inbox, and the person's own answer in Sent. */
const DINNER = 'Dîner samedi ?';

/** The demo with "Group by conversation" off, as the settings keep it. */
async function byMessage(page: Page): Promise<Mailbox> {
  await page.addInitScript(() => localStorage.setItem('amana-settings', JSON.stringify({ conversations: false })));
  const mailbox = new Mailbox(page, 'Messages');
  await mailbox.open();
  return mailbox;
}

const foldersOf = (page: Page, subject: string) =>
  page.evaluate((s) => window.amanaDemo.find(s).map((e) => e.folder), subject);

test('turning "Group by conversation" off lists each message on a row of its own, and back', async ({
  mailbox,
  page,
}) => {
  await expect(mailbox.row(REPORT)).toHaveCount(1);

  const toggle = async (on: boolean) => {
    // The list is named after its rows: the menu it opens from on small screens too.
    await (await new Mailbox(page, on ? 'Messages' : 'Conversations').sidebarButton('Paramètres')).click();
    const settings = page.getByRole('dialog', { name: 'Paramètres' });
    const group = settings.getByRole('switch', { name: /Regrouper par conversation/ });
    await expect(group).toBeChecked({ checked: !on });
    await group.setChecked(on);
    await settings.getByRole('button', { name: 'Fermer' }).click();
    const backdrop = page.getByRole('button', { name: 'Fermer le menu' });
    const box = (await backdrop.isVisible()) ? await backdrop.boundingBox() : null;
    if (box) await backdrop.click({ position: { x: box.width - 8, y: box.height / 2 } });
  };

  await toggle(false);
  const messages = page.getByRole('region', { name: 'Messages' });
  await expect(messages.getByRole('listitem').filter({ has: page.getByText(REPORT, { exact: true }) })).toHaveCount(2);

  await toggle(true);
  await expect(mailbox.row(REPORT)).toHaveCount(1);
});

test('a message opens alone, its whole conversation a click away', async ({ page }) => {
  const mailbox = await byMessage(page);
  // The newest first: Camille's answer.
  await mailbox.row(REPORT).first().getByRole('button').first().click();
  await expect(mailbox.reader.getByRole('heading', { level: 1, name: REPORT })).toBeVisible();
  await expect(mailbox.reader).toContainText('Merci Thomas pour ce compte rendu très complet');
  await expect(mailbox.reader.getByText('2 messages', { exact: true })).toHaveCount(0);

  await mailbox.reader.getByRole('button', { name: 'Afficher toute la conversation (2 messages)' }).click();
  await expect(mailbox.reader.getByText('2 messages', { exact: true })).toBeVisible();
  await expect(mailbox.reader.getByRole('button', { name: /Thomas Petit/ })).toBeVisible();

  await mailbox.reader.getByRole('button', { name: 'Afficher ce message seul' }).click();
  await expect(mailbox.reader.getByText('2 messages', { exact: true })).toHaveCount(0);
});

test('archiving one message of a conversation leaves the others where they are, and can be undone', async ({
  page,
}) => {
  const mailbox = await byMessage(page);
  await mailbox.row(REPORT).first().getByRole('button').first().click();
  await mailbox.reader.getByTitle('Archiver (E)').click();
  await expect(mailbox.toast).toContainText('Message archivé');
  // On small screens, a message opened takes the list's place: back to it.
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  const toList = async () => {
    if (await back.isVisible()) await back.click();
  };
  await toList();
  await expect(mailbox.row(REPORT)).toHaveCount(1);
  await expect.poll(() => foldersOf(page, REPORT)).toEqual(['inbox']);
  await expect.poll(() => foldersOf(page, `Re: ${REPORT}`)).toEqual(['archive']);

  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await toList();
  await expect(mailbox.row(REPORT)).toHaveCount(2);
  await expect.poll(() => foldersOf(page, `Re: ${REPORT}`)).toEqual(['inbox']);
});

test('reading one message counts one less unread, its conversation’s other message still unread', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'the badge is in the menu, over the list');
  const mailbox = await byMessage(page);
  const inbox = await mailbox.sidebarButton(/^Boîte de réception/);
  const badge = async () => Number((await inbox.textContent())?.replace(/\D/g, ''));
  // Counted again by the server, now that the first page is loaded: the badge stays as it is.
  await page.evaluate(() => window.amanaDemo.notify());
  let last = -1;
  await expect
    .poll(
      async () => {
        const [previous, now] = [last, await badge()];
        last = now;
        return now > 1 && now === previous;
      },
      { intervals: [500] },
    )
    .toBe(true);
  const before = last;

  const [answer, report] = [mailbox.row(REPORT).first(), mailbox.row(REPORT).last()];
  await answer.hover();
  await answer.getByRole('button', { name: 'Marquer comme lu' }).click();
  await expect(mailbox.toast).toContainText('Message marqué comme lu');
  await expect.poll(badge).toBe(before - 1);
  await expect(report.getByRole('button').first()).toHaveAccessibleName(/^Non lu/);
  await expect(answer.getByRole('button').first()).not.toHaveAccessibleName(/Non lu/);

  await report.hover();
  await report.getByRole('button', { name: 'Marquer comme lu' }).click();
  await expect.poll(badge).toBe(before - 2);
});

test('keys act on the open message alone', async ({ page, isMobile }) => {
  test.skip(isMobile, 'keyboard shortcuts');
  const mailbox = await byMessage(page);
  await mailbox.row(REPORT).last().getByRole('button').first().click();
  await expect(mailbox.reader).toContainText('Voici le compte rendu complet');
  // Up the list, past the team meeting, to the answer: a row of its own.
  await page.keyboard.press('k');
  await expect(mailbox.reader.getByRole('heading', { level: 1 })).toHaveText(TEAM_MEETING);
  await page.keyboard.press('k');
  await expect(mailbox.reader).toContainText('Merci Thomas pour ce compte rendu très complet');
  await page.keyboard.press('s');
  await expect(mailbox.toast).toContainText('Message ajouté aux favoris');
  const starred = (subject: string) => page.evaluate((s) => window.amanaDemo.find(s).map((e) => e.starred), subject);
  await expect.poll(() => starred(`Re: ${REPORT}`)).toEqual([true]);
  expect(await starred(REPORT)).toEqual([false]);
});

test('a search lists every message that matches, each on its row', async ({ page }) => {
  const mailbox = await byMessage(page);
  await mailbox.list.getByRole('searchbox').fill('dîner');
  // Four in the inbox, and the answer sent.
  await expect(mailbox.row(DINNER)).toHaveCount(5);
});

test('every message of a folder can be selected and moved, those not loaded too', async ({ page }) => {
  const mailbox = await byMessage(page);
  const archived = () => page.evaluate(() => window.amanaDemo.count('archive'));
  const before = await archived();
  await mailbox.goTo('Archives');
  await mailbox.list.getByRole('listitem').first().getByRole('checkbox').check();
  await expect(mailbox.list).toContainText('1 sélectionné');
  await mailbox.list.getByRole('checkbox', { name: 'Tout sélectionner' }).click();
  // The folder's messages, those not loaded too.
  await mailbox.list.getByRole('button', { name: /^Sélectionner les .+ messages du dossier$/ }).click();
  await mailbox.list.getByTitle('Supprimer').first().click();
  await expect(mailbox.toast).toContainText(/messages déplacés dans la corbeille/);
  await expect.poll(archived).toBe(0);

  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect.poll(archived).toBe(before);
});
