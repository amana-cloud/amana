import { expect, test } from './fixtures';

/** A message's own menu: its source as received, and printing it alone (MessageMenu). */

const STATEMENT = 'Votre relevé de novembre est disponible';

test('shows a message as it was received, headers included', async ({ mailbox, page }) => {
  await mailbox.openConversation(STATEMENT);
  await mailbox.reader.getByRole('button', { name: 'Autres actions sur le message' }).click();
  await page.getByRole('menuitem', { name: 'Afficher l’original' }).click();
  const dialog = page.getByRole('dialog', { name: 'Message original' });
  const source = dialog.locator('pre');
  await expect(source).toContainText('From: Banque Horizon <notifications@banque-horizon.example>');
  await expect(source).toContainText(`Subject: ${STATEMENT}`);
  // The source as text: its markup is not rendered.
  await expect(source).toContainText('<a class="cta"');
});

test('prints a message alone, under its header, from a frame of its own', async ({ mailbox, page }) => {
  await mailbox.openConversation(STATEMENT);
  await mailbox.reader.getByRole('button', { name: 'Autres actions sur le message' }).click();
  await page.getByRole('menuitem', { name: 'Imprimer' }).click();
  const frame = page.locator('iframe#amana-print');
  await expect(frame).toHaveAttribute('sandbox', 'allow-same-origin allow-modals');
  const printed = page.frameLocator('iframe#amana-print');
  await expect(printed.locator('.amana-print-header h1')).toHaveText(STATEMENT);
  await expect(printed.locator('.amana-print-header')).toContainText('notifications@banque-horizon.example');
  await expect(printed.getByText('Solde au 30 novembre')).toBeAttached();
  // The same sanitizing as on screen: no remote image in print either.
  await expect(printed.locator('img[alt="Banque Horizon"]')).not.toHaveAttribute('src');
});

test('prints a plain text message with its lines', async ({ mailbox, page }) => {
  await mailbox.openConversation("Point d'équipe de jeudi");
  await mailbox.reader.getByRole('button', { name: 'Autres actions sur le message' }).click();
  await page.getByRole('menuitem', { name: 'Imprimer' }).click();
  const printed = page.frameLocator('iframe#amana-print');
  await expect(printed.getByText('- planning du sprint suivant', { exact: false })).toBeAttached();
});
