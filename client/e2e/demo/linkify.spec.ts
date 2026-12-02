import { expect, test } from './fixtures';

/** Addresses in a plain text message are links, opened like those of an HTML one (LinkGuard). */

test('web and email addresses of a plain text message are links, behind the same confirmation', async ({
  mailbox,
  page,
}) => {
  await mailbox.goTo('Archives');
  await mailbox.openConversation("Confirmation d'inscription");

  // The sentence's full stop stays out of the link.
  await mailbox.reader.getByRole('link', { name: 'www.club-lecture.example/programme', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Ouvrir ce lien ?' });
  await expect(dialog).toContainText('https://www.club-lecture.example/programme');
  await dialog.getByRole('button', { name: 'Annuler' }).click();

  await mailbox.reader.getByRole('link', { name: 'contact@club-lecture.example', exact: true }).click();
  const composer = page.getByRole('dialog', { name: 'Nouveau message' });
  await expect(composer.getByTitle('contact@club-lecture.example')).toBeVisible();
});

test('finds addresses in text, leaving out the punctuation around them', async ({ page }) => {
  await page.goto('/');
  const parts = await page.evaluate(async () => {
    const path = '/src/links.ts';
    const { findLinks } = await import(/* @vite-ignore */ path);
    return findLinks('Voir https://a.example/x?y=1, (www.b.example) ou https://w.example/A_(b). Mail : c@d.example.');
  });
  expect(parts).toEqual([
    'Voir ',
    { text: 'https://a.example/x?y=1', href: 'https://a.example/x?y=1' },
    ', (',
    { text: 'www.b.example', href: 'https://www.b.example' },
    ') ou ',
    { text: 'https://w.example/A_(b)', href: 'https://w.example/A_(b)' },
    '. Mail : ',
    { text: 'c@d.example', href: 'mailto:c@d.example' },
    '.',
  ]);
});
