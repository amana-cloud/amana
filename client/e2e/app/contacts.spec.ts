import type { Page } from '@playwright/test';
import { loadContacts, PHOTO } from '../fixtures/contacts';
import { test as base, expect, type Mailbox } from './signed-in';

/** The fixture address book, loaded before the app opens on it. */
const test = base.extend<{ addressBook: undefined }>({
  addressBook: [
    async ({ person }, use) => {
      await loadContacts(person);
      await use(undefined);
    },
    { auto: true },
  ],
});

/** The address book, opened from the app switcher. */
async function openContacts(mailbox: Mailbox) {
  await (await mailbox.sidebarButton('Applications')).click();
  await mailbox.page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Contacts' }).click();
  await expect(mailbox.page.getByRole('heading', { level: 1, name: 'Mes contacts' })).toBeVisible();
}

/** On small screens, from a card back to the list: the menu is only there. */
async function backToList(page: Page) {
  const back = page.getByRole('button', { name: 'Retour à la liste' });
  if (await back.isVisible()) {
    await back.click();
  }
}

/** Closes the side panel on small screens, from its backdrop's right edge (the panel lies over the rest). */
async function closeMenu(page: Page) {
  const backdrop = page.getByRole('button', { name: 'Fermer le menu' });
  const box = (await backdrop.isVisible()) ? await backdrop.boundingBox() : null;
  if (box) {
    await backdrop.click({ position: { x: box.width - 8, y: box.height / 2 } });
  }
}

/** A section of the side panel; on small screens, the panel opens from the menu first. */
async function goTo(page: Page, name: string) {
  await backToList(page);
  const menu = page.getByRole('button', { name: 'Menu' });
  if (await menu.isVisible()) {
    await menu.click();
  }
  await page
    .getByRole('navigation', { name: 'Contacts' })
    .getByRole('button', { name: new RegExp(`^${name}`) })
    .click();
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
}

const list = (page: Page) => page.getByRole('list', { name: /contacts|Collègues|Boîtes partagées/i });
const newContact = (page: Page) => page.getByRole('button', { name: 'Nouveau contact' }).filter({ visible: true });

test('the app switcher opens the address book, a reload stays there', async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Contacts' }).click();
  await expect(page).toHaveURL(/\/contacts$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Mes contacts' })).toBeVisible();
  await page.reload();
  await expect(list(page).getByRole('button', { name: /Nora Chevalier/ })).toBeVisible();
});

test('contacts are found by name, company, address or phone number', async ({ mailbox, page }) => {
  await openContacts(mailbox);
  const search = page.getByRole('searchbox', { name: 'Rechercher' });
  const names = list(page).getByRole('button');
  await expect(names).toHaveCount(4);

  await search.fill('associés');
  await expect(names).toHaveText([/Nora Chevalier/]);
  await search.fill('0478');
  await expect(names).toHaveText([/Librairie du Coin/]);
  await search.fill('studio-martin');
  await expect(names).toHaveText([/Léa Martin/]);
  await search.fill('personne');
  await expect(page.getByText('Aucun résultat.')).toBeVisible();
});

test('a contact is created, changed, then deleted', async ({ mailbox, page }) => {
  await openContacts(mailbox);
  await newContact(page).click();
  const form = page.getByRole('dialog', { name: 'Nouveau contact' });
  await form.getByLabel('Prénom').fill('Zoé');
  await form.getByLabel('Nom', { exact: true }).fill('Durand');
  await form.getByLabel('Adresse e-mail 1').fill('zoe@exemple.test');
  await form.getByRole('button', { name: 'Ajouter une adresse' }).click();
  await form.getByLabel('Adresse e-mail 2').fill('pas une adresse');
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(form.getByRole('alert')).toHaveText('« pas une adresse » n’est pas une adresse e-mail valide.');
  await form.getByRole('button', { name: 'Retirer pas une adresse' }).click();
  await form.getByLabel('Téléphone 1').fill('06 11 22 33 44');
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(form).toBeHidden();

  const card = page.getByRole('article', { name: 'Zoé Durand' });
  await expect(card.getByRole('button', { name: 'zoe@exemple.test' })).toBeVisible();
  await expect(card.getByRole('link', { name: '06 11 22 33 44' })).toHaveAttribute('href', 'tel:0611223344');

  await card.getByRole('button', { name: 'Modifier' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier le contact' });
  await expect(edit.getByLabel('Prénom')).toHaveValue('Zoé');
  await edit.getByLabel('Société').fill('Durand Conseil');
  await edit.getByLabel('Fonction').fill('Associée');
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(card.getByText('Associée · Durand Conseil')).toBeVisible();

  await card.getByRole('button', { name: 'Supprimer' }).click();
  await card.getByRole('alert').getByRole('button', { name: 'Supprimer' }).click();
  await expect(card).toBeHidden();
  await expect(list(page).getByRole('button', { name: /Zoé Durand/ })).toBeHidden();
});

test('a card needs a name, a company or an address', async ({ mailbox, page }) => {
  await openContacts(mailbox);
  await newContact(page).click();
  const form = page.getByRole('dialog', { name: 'Nouveau contact' });
  await form.getByLabel('Téléphone 1').fill('06 11 22 33 44');
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(form.getByRole('alert')).toHaveText('Indiquez au moins un nom, une société ou une adresse.');
});

test('the organization’s colleagues and shared mailboxes are listed; one is added to the contacts', async ({
  mailbox,
  page,
}) => {
  await openContacts(mailbox);
  await goTo(page, 'Collègues');
  // Everyone of the directory, the person too; the test accounts of other runs as well.
  for (const name of [/^Camille Laurent/, /^Hugo Bernard/, /moi@amana\.test/, new RegExp(mailbox.person.email)]) {
    await expect(list(page).getByRole('button', { name })).toBeVisible();
  }

  await list(page)
    .getByRole('button', { name: /Hugo Bernard/ })
    .click();
  const hugo = page.getByRole('article', { name: 'Hugo Bernard' });
  await expect(hugo.getByText('hugo@amana.test')).toBeVisible();
  await hugo.getByRole('button', { name: 'Ajouter à mes contacts' }).click();
  const form = page.getByRole('dialog', { name: 'Nouveau contact' });
  await expect(form.getByLabel('Prénom')).toHaveValue('Hugo');
  await expect(form.getByLabel('Nom', { exact: true })).toHaveValue('Bernard');
  await expect(form.getByLabel('Adresse e-mail 1')).toHaveValue('hugo@amana.test');
  await form.getByRole('button', { name: 'Créer' }).click();
  // Now one of the person's own cards: open in their contacts.
  await expect(page.getByRole('article', { name: 'Hugo Bernard' })).toBeVisible();
  const back = page.getByRole('button', { name: 'Retour à la liste' });
  if (await back.isVisible()) {
    await back.click();
  }
  await expect(page.getByRole('heading', { level: 1, name: 'Mes contacts' })).toBeVisible();
  await expect(list(page).getByRole('button', { name: /Hugo Bernard/ })).toBeVisible();

  await goTo(page, 'Boîtes partagées');
  await expect(list(page).getByRole('button', { name: /^Direction/ })).toBeVisible();
  await expect(list(page).getByRole('button', { name: /^Support/ })).toBeVisible();
});

test('writing to a contact opens a message to them, and the composer suggests the address book', async ({
  mailbox,
  page,
}) => {
  await openContacts(mailbox);
  await list(page)
    .getByRole('button', { name: /Nora Chevalier/ })
    .click();
  await page.getByRole('article', { name: 'Nora Chevalier' }).getByRole('button', { name: 'Écrire' }).click();

  await expect(page).toHaveURL(/\/$/);
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await expect(composer.getByText('Nora Chevalier')).toBeVisible();

  // An address found only in the address book.
  const to = composer.getByRole('combobox', { name: 'À' });
  await to.fill('librairie');
  await expect(composer.getByRole('option', { name: /bonjour@librairie-du-coin\.example/ })).toBeVisible();
  // A colleague, from the organization's directory.
  await to.fill('hugo');
  await expect(composer.getByRole('option', { name: /hugo@amana\.test/ })).toBeVisible();
});

test('a contact’s photo is shown in the list and on their card, their initials otherwise', async ({
  mailbox,
  page,
}) => {
  await page.route(PHOTO, (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#c7d2fe"/></svg>',
    }),
  );
  await openContacts(mailbox);
  const nora = list(page).getByRole('button', { name: /Nora Chevalier/ });
  await expect(nora.locator('img')).toHaveAttribute('src', PHOTO);
  await expect(
    list(page)
      .getByRole('button', { name: /Thomas Petit/ })
      .locator('img'),
  ).toHaveCount(0);
  await nora.click();
  await expect(page.getByRole('article', { name: 'Nora Chevalier' }).locator('img')).toHaveAttribute('src', PHOTO);
});

test('a photo the server keeps itself, sent inline by another client, is shown too', async ({ mailbox, page }) => {
  await openContacts(mailbox);
  const lea = list(page).getByRole('button', { name: /Léa Martin/ });
  await expect(lea.locator('img')).toHaveAttribute('src', /^data:image\/png;base64,/);
});

/** Imports a file from the side panel (on small screens, opened from the menu first). */
async function importFile(page: Page, name: string, mimeType: string, text: string) {
  const menu = page.getByRole('button', { name: 'Menu' });
  if (await menu.isVisible()) {
    await menu.click();
  }
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Importer (vCard, CSV)' }).click();
  await (await chooser).setFiles({ name, mimeType, buffer: Buffer.from(text) });
  await closeMenu(page);
}

test('a vCard file is imported, a card of an address already kept merged into it', async ({ mailbox, page }) => {
  await openContacts(mailbox);
  await importFile(
    page,
    'contacts.vcf',
    'text/vcard',
    [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Paul Morel',
      'N:Morel;Paul;;;',
      'EMAIL;TYPE=INTERNET:paul.morel@example.org',
      'TEL;TYPE=CELL:+33 6 11 22 33 44',
      'ORG:Atelier Morel',
      'NOTE:Rencontré à Lyon\\, en mars.',
      'END:VCARD',
      // Nora, already kept: her new number joins her card.
      'BEGIN:VCARD',
      'VERSION:4.0',
      'FN:Nora Chevalier',
      'EMAIL:nora.chevalier@client.example',
      'TEL:+33 1 40 00 00 00',
      'END:VCARD',
      '',
    ].join('\r\n'),
  );
  await expect(mailbox.toast).toContainText('1 contact ajouté, 1 fusionné avec un contact existant');
  await list(page)
    .getByRole('button', { name: /Paul Morel/ })
    .click();
  const paul = page.getByRole('article', { name: 'Paul Morel' });
  await expect(paul.getByText('+33 6 11 22 33 44')).toBeVisible();
  await expect(paul.getByText('Rencontré à Lyon, en mars.')).toBeVisible();
  await backToList(page);
  await list(page)
    .getByRole('button', { name: /Nora Chevalier/ })
    .click();
  const nora = page.getByRole('article', { name: 'Nora Chevalier' });
  await expect(nora.getByText('+33 6 12 34 56 78')).toBeVisible();
  await expect(nora.getByText('+33 1 40 00 00 00')).toBeVisible();
});

test('a CSV export of Outlook or Gmail is imported', async ({ mailbox, page }) => {
  await openContacts(mailbox);
  await importFile(
    page,
    'outlook.csv',
    'text/csv',
    [
      'First Name,Last Name,E-mail Address,Mobile Phone,Company,Job Title',
      'Inès,Garnier,ines.garnier@example.org,06 22 33 44 55,"Garnier, Fils et Cie",Architecte',
    ].join('\r\n'),
  );
  await expect(mailbox.toast).toContainText('1 contact ajouté');
  await list(page)
    .getByRole('button', { name: /Inès Garnier/ })
    .click();
  await expect(
    page.getByRole('article', { name: 'Inès Garnier' }).getByText('Architecte · Garnier, Fils et Cie'),
  ).toBeVisible();
});

test('two cards of the same address are found, and merged into one', async ({ mailbox, page }) => {
  await openContacts(mailbox);
  await newContact(page).click();
  const form = page.getByRole('dialog', { name: 'Nouveau contact' });
  await form.getByLabel('Prénom').fill('Tom');
  await form.getByLabel('Adresse e-mail 1').fill('thomas.petit@example.org');
  await form.getByLabel('Téléphone 1').fill('07 00 00 00 01');
  await form.getByRole('button', { name: 'Créer' }).click();

  await expect(page.getByRole('article', { name: 'Tom' })).toBeVisible();
  await backToList(page);
  await expect(page.getByText('2 contacts en double (même adresse)')).toBeVisible();
  await page.getByRole('button', { name: 'Fusionner' }).click();
  await expect(mailbox.toast).toContainText('Doublons fusionnés : 1 personne');
  await expect(page.getByText(/en double/)).toBeHidden();
  const people = list(page).getByRole('button', { name: /^(Tom|Thomas)/ });
  await expect(people).toHaveCount(1);
  await people.click();
  await expect(page.getByRole('article').getByText('07 00 00 00 01')).toBeVisible();
});

test('a group of contacts lists its members, and a message goes to them all', async ({ mailbox, page }) => {
  await openContacts(mailbox);
  await goTo(page, 'Groupes');
  await page
    .getByRole('list', { name: 'Groupes' })
    .getByRole('button', { name: /Clients/ })
    .click();
  const group = page.getByRole('article', { name: 'Clients' });
  await expect(group.getByRole('list', { name: 'Membres (2)' }).getByRole('button')).toHaveText([
    /Librairie du Coin/,
    /Nora Chevalier/,
  ]);
  await group.getByRole('button', { name: 'Écrire au groupe' }).click();
  const composer = page.getByRole('dialog', { name: 'Nouveau message' });
  await expect(composer.getByText('Nora Chevalier')).toBeVisible();
  await expect(composer.getByText('Librairie du Coin')).toBeVisible();
});

test('a group is made from the person’s contacts, then changed', async ({ mailbox, page }) => {
  await openContacts(mailbox);
  await goTo(page, 'Groupes');
  await page.getByRole('button', { name: 'Nouveau groupe' }).click();
  let form = page.getByRole('dialog', { name: 'Nouveau groupe' });
  await form.getByLabel('Nom du groupe').fill('Studio');
  await form.getByRole('checkbox', { name: 'Léa Martin' }).check();
  await form.getByRole('button', { name: 'Créer' }).click();
  const group = page.getByRole('article', { name: 'Studio' });
  await expect(group.getByRole('list', { name: 'Membres (1)' })).toContainText('Léa Martin');

  await group.getByRole('button', { name: 'Modifier le groupe' }).click();
  form = page.getByRole('dialog', { name: 'Modifier le groupe' });
  await form.getByRole('checkbox', { name: 'Thomas Petit' }).check();
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(group.getByRole('list', { name: 'Membres (2)' })).toContainText('Thomas Petit');
  // The people stay where they were: a group is not one of them.
  await goTo(page, 'Mes contacts');
  await expect(list(page).getByRole('button')).toHaveCount(4);
});

test('the address book is exported as a vCard file', async ({ mailbox, page }) => {
  await openContacts(mailbox);
  const menu = page.getByRole('button', { name: 'Menu' });
  if (await menu.isVisible()) {
    await menu.click();
  }
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Exporter en vCard' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('contacts.vcf');
  const text = await (await import('node:fs/promises')).readFile(await file.path(), 'utf8');
  expect(text).toContain('FN:Nora Chevalier');
  expect(text).toContain('EMAIL:thomas.petit@example.org');
  expect(text.match(/BEGIN:VCARD/g)).toHaveLength(4);
});

test.describe('from the mail', () => {
  test.use({ mail: true });

  test('a sender is added to the contacts from their message, once', async ({ mailbox, page }) => {
    await mailbox.openConversation("Point d'équipe de jeudi");
    const add = mailbox.reader.getByRole('button', { name: /^Ajouter Camille Laurent à mes contacts$/ });
    await add.click();
    const form = page.getByRole('dialog', { name: 'Nouveau contact' });
    await expect(form.getByLabel('Prénom')).toHaveValue('Camille');
    await expect(form.getByLabel('Nom', { exact: true })).toHaveValue('Laurent');
    await expect(form.getByLabel('Adresse e-mail 1')).toHaveValue(/@/);
    await form.getByRole('button', { name: 'Créer' }).click();
    await expect(mailbox.toast).toContainText('Ajouté à vos contacts');
    // Kept now: no more offer.
    await expect(add).toBeHidden();

    // A sender already in the address book is offered nothing. (On small screens, back to the list first.)
    const back = mailbox.reader.getByRole('button', { name: 'Retour' });
    if (await back.isVisible()) {
      await back.click();
    }
    await mailbox.search.fill('optionnelle');
    await mailbox.openConversation('Proposition de devis');
    await expect(mailbox.reader.getByRole('button', { name: /^Ajouter Léa Martin/ })).toHaveCount(0);
  });
});
