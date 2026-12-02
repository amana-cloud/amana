import { expect, test } from './fixtures';

/** Links of received mail open once the reader has seen where they lead (LinkGuard). */

const PARCEL = 'Votre colis est en route';

test.beforeEach(async ({ mailbox }) => {
  await mailbox.goTo('Archives');
  await mailbox.openConversation(PARCEL);
});

test('a link shows its real host before it opens, in a new tab', async ({ mailbox, page }) => {
  const frame = mailbox.reader.frameLocator('iframe');
  await frame.getByRole('link', { name: 'Suivre mon colis' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ouvrir ce lien ?' });
  await expect(dialog).toContainText('colis-express.example');
  // Its campaign and recipient tags are gone.
  await expect(dialog).toContainText('https://colis-express.example/suivi/42');
  await expect(dialog).not.toContainText('utm_');
  await expect(dialog.getByRole('alert')).toHaveCount(0);

  // Cancelled: nothing opens.
  await dialog.getByRole('button', { name: 'Annuler' }).click();
  await expect(dialog).toHaveCount(0);

  // The reserved domain resolves nowhere: answered here.
  await page.context().route('https://colis-express.example/**', (route) => route.fulfill({ body: 'Suivi' }));
  await frame.getByRole('link', { name: 'Suivre mon colis' }).click();
  const popup = page.waitForEvent('popup');
  await dialog.getByRole('button', { name: 'Ouvrir le lien' }).click();
  await (await popup).waitForURL('https://colis-express.example/suivi/42');
});

test('a link whose text names another site, in look-alike letters, is shown in punycode with a warning', async ({
  mailbox,
  page,
}) => {
  const frame = mailbox.reader.frameLocator('iframe');
  await frame.getByRole('link', { name: 'www.colis-express.example/payer' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ouvrir ce lien ?' });
  await expect(dialog.getByText('xn--clis-express-4fk.example', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('alert')).toContainText('www.colis-express.example');
});

test('a mailto link opens the editor, filled in from the link', async ({ mailbox, page }) => {
  await mailbox.reader.frameLocator('iframe').getByRole('link', { name: 'Écrire au service client' }).click();
  // The editor is named after its subject.
  const composer = page.getByRole('dialog', { name: 'Mon colis 42' });
  await expect(composer.getByTitle('aide@colis-express.example')).toBeVisible();
  await expect(composer.getByLabel('Objet')).toHaveValue('Mon colis 42');
  await expect(page.getByRole('dialog', { name: 'Ouvrir ce lien ?' })).toHaveCount(0);
});

test('an anchor of the message scrolls within it, with no confirmation', async ({ mailbox, page }) => {
  await mailbox.reader.frameLocator('iframe').getByRole('link', { name: 'Aller en bas' }).click();
  await expect(page.getByRole('dialog', { name: 'Ouvrir ce lien ?' })).toHaveCount(0);
});
