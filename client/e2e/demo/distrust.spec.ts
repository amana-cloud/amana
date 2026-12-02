import { expect, test } from './fixtures';

/** Spam, and mail whose sender failed authentication: a warning, links disabled, images kept hidden. */

test('a message in spam warns, keeps its images hidden and explains why its links do not open', async ({
  mailbox,
  page,
}) => {
  await mailbox.goTo('Spam');
  await mailbox.openConversation('Félicitations, vous avez gagné un smartphone !!!');
  await expect(mailbox.reader.getByRole('note')).toContainText('classé comme spam');
  const frame = mailbox.reader.frameLocator('iframe');
  await expect(frame.getByRole('heading', { name: 'Vous avez gagné !' })).toBeVisible();
  await expect(mailbox.reader.getByRole('button', { name: 'Afficher les images' })).toHaveCount(0);

  await frame.getByRole('link', { name: 'Récupérer mon lot' }).click();
  const dialog = page.getByRole('dialog', { name: 'Lien désactivé' });
  await expect(dialog).toContainText('hameçonnage');
  await expect(page.getByRole('dialog', { name: 'Ouvrir ce lien ?' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Compris' }).click();
  await expect(dialog).toHaveCount(0);
});

test('a message whose sender failed authentication warns and disables its links', async ({ mailbox, page }) => {
  await mailbox.goTo('Archives');
  await mailbox.openConversation('Confirmez vos coordonnées bancaires');
  await expect(mailbox.reader.getByRole('note')).toContainText('n’a pas pu être vérifié');
  await mailbox.reader.frameLocator('iframe').getByRole('link', { name: 'Confirmer mes coordonnées' }).click();
  await expect(page.getByRole('dialog', { name: 'Lien désactivé' })).toBeVisible();
});

test('a message cannot pin a banner over the reader, nor grow its frame without end', async ({ mailbox }) => {
  await mailbox.goTo('Archives');
  await mailbox.openConversation('Confirmez vos coordonnées bancaires');
  const banner = mailbox.reader.frameLocator('iframe').locator('#banner');
  // Written "fi\78 ed" in the message: a CSS escape for "fixed".
  await expect(banner).toHaveCSS('position', 'static');
  // Its page takes the frame's height plus a margin: the frame would grow forever.
  const iframe = mailbox.reader.locator('iframe');
  await expect.poll(() => iframe.evaluate((frame) => frame.getBoundingClientRect().height)).toBeGreaterThan(0);
  await iframe.page().waitForTimeout(1500);
  const height = await iframe.evaluate((frame) => frame.getBoundingClientRect().height);
  expect(height).toBeLessThan(1000);
});

test('only the receiving server’s own authentication results count', async ({ page }) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const path = '/src/mail/authentication.ts';
    const { failedAuthentication } = await import(/* @vite-ignore */ path);
    return [
      failedAuthentication(['mx.amana.test; spf=pass smtp.mailfrom=a.example; dmarc=fail header.from=bank.example']),
      failedAuthentication(['mx.amana.test; spf=fail smtp.mailfrom=a.example']),
      failedAuthentication(['mx.amana.test; spf=pass; dkim=pass; dmarc=pass']),
      // A header the sender wrote below ours does not count.
      failedAuthentication(['mx.amana.test; dmarc=pass', 'forged; dmarc=fail']),
      failedAuthentication(null),
    ];
  });
  expect(result).toEqual([true, true, false, false, false]);
});
