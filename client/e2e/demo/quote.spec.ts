import { expect, test } from './fixtures';

/** The message an HTML reply quotes hides behind "…", as in a plain text one. */

test('the quoted message of an HTML reply shows on demand', async ({ mailbox }) => {
  await mailbox.goTo('Archives');
  await mailbox.openConversation('Devis pour le site');
  const frame = mailbox.reader.frameLocator('iframe');
  await expect(frame.getByText('Parfait, je lance la maquette lundi.')).toBeVisible();
  await expect(frame.getByText('le devis nous convient', { exact: false })).toHaveCount(0);

  await mailbox.reader.getByRole('button', { name: 'Afficher le texte cité' }).click();
  await expect(frame.getByText('le devis nous convient', { exact: false })).toBeVisible();
  await mailbox.reader.getByRole('button', { name: 'Masquer le texte cité' }).click();
  await expect(frame.getByText('le devis nous convient', { exact: false })).toHaveCount(0);
});
