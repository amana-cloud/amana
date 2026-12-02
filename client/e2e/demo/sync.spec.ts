import { expect, test } from './fixtures';

const TEAM_MEETING = "Point d'équipe de jeudi";

test('archiving and its undo keep a star another client added meanwhile', async ({ mailbox, page }) => {
  const onServer = () => page.evaluate((s) => window.amanaDemo.find(s).map((e) => [e.folder, e.starred]), TEAM_MEETING);
  // Starred in another tab: this one is not told, its copy is stale.
  await page.evaluate((s) => window.amanaDemo.change(s, { starred: true }, { notify: false }), TEAM_MEETING);

  await mailbox.list.getByRole('checkbox', { name: new RegExp(TEAM_MEETING) }).check();
  await mailbox.list.getByTitle('Archiver (E)').click();
  await expect(mailbox.toast).toContainText('Conversation archivée');
  // Only the move is written: the star stays.
  await expect.poll(onServer).toEqual([['archive', true]]);

  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toBeVisible();
  await expect.poll(onServer).toEqual([['inbox', true]]);
});
