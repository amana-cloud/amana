import type { Page } from '@playwright/test';
import { expect, type Mailbox, test } from './fixtures';

/** The address book, opened from the app switcher. */
async function openContacts(mailbox: Mailbox) {
  await (await mailbox.sidebarButton('Applications')).click();
  await mailbox.page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Contacts' }).click();
  await expect(mailbox.page.getByRole('heading', { level: 1, name: 'Mes contacts' })).toBeVisible();
}

/** A section of the side panel; on small screens, the panel opens from the menu first. */
async function goTo(page: Page, name: string) {
  const menu = page.getByRole('button', { name: 'Menu' });
  if (await menu.isVisible()) await menu.click();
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
  // Léa Martin's account is disabled: she is no one to write to.
  await expect(list(page).getByRole('button')).toHaveText([/Camille Laurent/, /Hugo Bernard/, /Moi/, /Sofia Moreau/]);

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
  if (await back.isVisible()) await back.click();
  await expect(page.getByRole('heading', { level: 1, name: 'Mes contacts' })).toBeVisible();
  await expect(list(page).getByRole('button', { name: /Hugo Bernard/ })).toBeVisible();

  await goTo(page, 'Boîtes partagées');
  await expect(list(page).getByRole('button')).toHaveText([/Direction/, /Equipe/]);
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
  const composer = page.getByRole('dialog', { name: 'Nouveau message' });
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
  await openContacts(mailbox);
  const nora = list(page).getByRole('button', { name: /Nora Chevalier/ });
  await expect(nora.locator('img')).toHaveAttribute('src', /^data:image\/svg/);
  await expect(
    list(page)
      .getByRole('button', { name: /Thomas Petit/ })
      .locator('img'),
  ).toHaveCount(0);
  await nora.click();
  await expect(page.getByRole('article', { name: 'Nora Chevalier' }).locator('img')).toHaveAttribute(
    'src',
    /^data:image\/svg/,
  );
});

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
  if (await back.isVisible()) await back.click();
  await mailbox.list.getByRole('searchbox').fill('optionnelle');
  await mailbox.openConversation('Proposition de devis');
  await expect(mailbox.reader.getByRole('button', { name: /^Ajouter Léa Martin/ })).toHaveCount(0);
});
