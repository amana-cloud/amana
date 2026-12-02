import type { Page } from '@playwright/test';
import { cleanUpCards, expect, PREFIX, signIn, test } from './stack';

const openContacts = async (page: Page) => {
  await page.getByRole('button', { name: 'Applications' }).filter({ visible: true }).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Contacts' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Mes contacts' })).toBeVisible();
};

test('a contact is kept by the mail server, changed, then deleted', async ({ page }) => {
  await signIn(page, 'camille');
  await openContacts(page);

  const surname = `${PREFIX} ${Date.now()}`;
  const name = `Zoé ${surname}`;
  await page.getByRole('button', { name: 'Nouveau contact' }).filter({ visible: true }).click();
  const form = page.getByRole('dialog', { name: 'Nouveau contact' });
  await form.getByLabel('Prénom').fill('Zoé');
  await form.getByLabel('Nom', { exact: true }).fill(surname);
  await form.getByLabel('Adresse e-mail 1').fill('zoe@exemple.test');
  await form.getByLabel('Téléphone 1').fill('06 11 22 33 44');
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(page.getByRole('article', { name })).toBeVisible();

  // Read back from the server.
  await page.reload();
  const list = page.getByRole('list', { name: 'Mes contacts' });
  await list.getByRole('button', { name: new RegExp(name.replace(/[[\]]/g, '\\$&')) }).click();
  const card = page.getByRole('article', { name });
  await expect(card.getByRole('button', { name: 'zoe@exemple.test' })).toBeVisible();
  await expect(card.getByRole('link', { name: '06 11 22 33 44' })).toBeVisible();

  // A second address and a company; the first address stays as it was.
  await card.getByRole('button', { name: 'Modifier' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier le contact' });
  await edit.getByRole('button', { name: 'Ajouter une adresse' }).click();
  await edit.getByLabel('Adresse e-mail 2').fill('zoe@durand.test');
  await edit.getByLabel('Société').fill('Durand Conseil');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await page.reload();
  await list.getByRole('button', { name: /Durand Conseil/ }).click();
  await expect(card.getByRole('button', { name: 'zoe@durand.test' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'zoe@exemple.test' })).toBeVisible();

  // Suggested when writing a message.
  await card.getByRole('button', { name: 'Écrire' }).click();
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await composer.getByRole('combobox', { name: 'À' }).fill('durand.test');
  await expect(composer.getByRole('option', { name: /zoe@durand\.test/ })).toBeVisible();
  await composer.getByRole('button', { name: 'Supprimer le brouillon' }).click();

  await openContacts(page);
  await list.getByRole('button', { name: /Durand Conseil/ }).click();
  await card.getByRole('button', { name: 'Supprimer' }).click();
  await card.getByRole('alert').getByRole('button', { name: 'Supprimer' }).click();
  await page.reload();
  await expect(list.getByRole('button', { name: /Durand Conseil/ })).toBeHidden();
});

test('everyone sees the organization’s people and shared mailboxes', async ({ page }) => {
  await signIn(page, 'camille');
  await openContacts(page);
  await page
    .getByRole('navigation', { name: 'Contacts' })
    .getByRole('button', { name: /^Collègues/ })
    .click();
  const list = page.getByRole('list', { name: 'Collègues' });
  await expect(list.getByRole('button', { name: /moi@amana\.test/ })).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Contacts' })
    .getByRole('button', { name: /^Boîtes partagées/ })
    .click();
  await expect(
    page.getByRole('list', { name: 'Boîtes partagées' }).getByRole('button', { name: /direction@amana\.test/ }),
  ).toBeVisible();
});

test('a group of contacts is kept by the mail server with its members', async ({ page }) => {
  await signIn(page, 'hugo');
  try {
    await openContacts(page);
    const stamp = Date.now();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Importer (vCard, CSV)' }).click();
    await (await chooser).setFiles({
      name: 'contacts.vcf',
      mimeType: 'text/vcard',
      buffer: Buffer.from(
        [
          'BEGIN:VCARD',
          'VERSION:4.0',
          `FN:Ana ${PREFIX} ${stamp}`,
          `N:${PREFIX} ${stamp};Ana;;;`,
          `EMAIL:ana-${stamp}@example.org`,
          'END:VCARD',
          'BEGIN:VCARD',
          'VERSION:3.0',
          `FN:Ben ${PREFIX} ${stamp}`,
          `N:${PREFIX} ${stamp};Ben;;;`,
          `EMAIL;TYPE=INTERNET:ben-${stamp}@example.org`,
          'END:VCARD',
          '',
        ].join('\r\n'),
      ),
    });
    await expect(page.getByRole('status').last()).toContainText('2 contacts ajoutés');

    const group = `Équipe ${PREFIX} ${stamp}`;
    await page.getByRole('button', { name: 'Groupes' }).click();
    await page.getByRole('button', { name: 'Nouveau groupe' }).click();
    const form = page.getByRole('dialog', { name: 'Nouveau groupe' });
    await form.getByLabel('Nom du groupe').fill(group);
    await form.getByRole('checkbox', { name: `Ana ${PREFIX} ${stamp}` }).check();
    await form.getByRole('checkbox', { name: `Ben ${PREFIX} ${stamp}` }).check();
    await form.getByRole('button', { name: 'Créer' }).click();

    // Read back from the server: the group and both its members.
    await page.reload();
    await page.getByRole('button', { name: 'Groupes' }).click();
    await page.getByRole('button', { name: new RegExp(group.replace(/[[\]]/g, '\\$&')) }).click();
    const card = page.getByRole('article', { name: group });
    await expect(card.getByRole('list', { name: 'Membres (2)' })).toContainText(`Ana ${PREFIX} ${stamp}`);
    await expect(card.getByRole('list', { name: 'Membres (2)' })).toContainText(`Ben ${PREFIX} ${stamp}`);
  } finally {
    await cleanUpCards('hugo');
  }
});
