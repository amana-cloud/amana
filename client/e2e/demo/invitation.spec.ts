import { expect, test } from './fixtures';

const SUBJECT = 'Invitation : Atelier design system';

test('an invitation is answered from its message, and the calendar has the answer', async ({ mailbox, page }) => {
  await mailbox.list.getByRole('searchbox').fill('atelier design');
  await mailbox.openConversation(SUBJECT);
  const card = mailbox.reader.getByRole('region', { name: 'Atelier design system' });
  await expect(card.getByText(/jeudi/i)).toBeVisible();
  const yes = card.getByRole('button', { name: 'Oui' });
  await expect(yes).toHaveAttribute('aria-pressed', 'false');
  await yes.click();
  await expect(yes).toHaveAttribute('aria-pressed', 'true');

  // The calendar's event has the same answer. (Within the app: a reload would start the demo over.)
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) await back.click();
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Atelier design system/ })
    .first()
    .click();
  const details = page.getByRole('dialog', { name: 'Atelier design system' });
  await expect(details.getByRole('button', { name: 'Oui' })).toHaveAttribute('aria-pressed', 'true');
});

test('a message without an invitation shows none', async ({ mailbox }) => {
  await mailbox.openConversation("Point d'équipe de jeudi");
  await expect(mailbox.reader.getByText('Vous participez ?')).toHaveCount(0);
});
