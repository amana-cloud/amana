import type { Locator } from '@playwright/test';
import { joinGroup, leaveGroup } from '../fixtures/groups';
import { resetSettings } from '../fixtures/settings';
import { test as base, expect, type Mailbox } from './signed-in';

/** The person, with no filter yet, in the support team: its shared mailbox is theirs too. */
const test = base.extend<{ settings: undefined }, { support: undefined }>({
  settings: [
    async ({ person }, use) => {
      await resetSettings(person);
      await use(undefined);
    },
    { auto: true },
  ],
  support: [
    async ({ person }, use) => {
      await joinGroup(person, 'support');
      await use(undefined);
      await leaveGroup(person, 'support');
    },
    { scope: 'worker', auto: true, timeout: 90_000 },
  ],
});

const filtersOf = async (mailbox: Mailbox): Promise<Locator> => {
  await (await mailbox.sidebarButton('Paramètres')).click();
  return mailbox.page.getByRole('dialog', { name: 'Paramètres' }).getByRole('region', { name: 'Filtres' });
};

test('a filter is checked, added, changed, moved and deleted', async ({ mailbox, page }) => {
  const filters = await filtersOf(mailbox);
  await expect(filters.getByText('Aucun filtre.')).toBeVisible();

  await filters.getByRole('button', { name: 'Ajouter un filtre' }).click();
  let form = page.getByRole('dialog', { name: 'Ajouter un filtre' });
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(form.getByRole('alert')).toHaveText('Indiquez au moins une condition.');
  await form.getByLabel('Texte de la condition 1').fill('newsletter@');
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(form.getByRole('alert')).toHaveText('Choisissez au moins une action.');
  await form.getByLabel('Marquer comme lu').check();
  await form.getByLabel('Ranger dans').selectOption({ label: 'Archives' });
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(form).toBeHidden();

  const list = filters.getByRole('list', { name: 'Filtres' });
  await expect(list.getByRole('listitem')).toHaveText([
    'Si l’expéditeur contient « newsletter@ » : Marquer comme lu, rangé dans Archives',
  ]);

  // A second one, on two conditions.
  await filters.getByRole('button', { name: 'Ajouter un filtre' }).click();
  form = page.getByRole('dialog', { name: 'Ajouter un filtre' });
  await form.getByLabel('Champ de la condition 1').selectOption({ label: 'L’objet' });
  await form.getByLabel('Texte de la condition 1').fill('Facture');
  await form.getByRole('button', { name: 'Ajouter une condition' }).click();
  await form.getByLabel('Champ de la condition 2').selectOption({ label: 'L’objet' });
  await form.getByLabel('Texte de la condition 2').fill('Invoice');
  await form.getByLabel('Conditions à remplir').selectOption({ label: 'L’une des conditions' });
  await form.getByLabel('Mettre en favori').check();
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(list.getByRole('listitem')).toHaveText([
    /newsletter@/,
    'Si l’objet contient « Facture » ou l’objet contient « Invoice » : Mettre en favori',
  ]);

  // The order matters: the second goes first.
  await list.getByRole('listitem').nth(1).getByRole('button', { name: 'Monter' }).click();
  await expect(list.getByRole('listitem')).toHaveText([/Facture/, /newsletter@/]);

  await list.getByRole('listitem').nth(1).getByRole('button', { name: 'Modifier le filtre' }).click();
  form = page.getByRole('dialog', { name: 'Modifier le filtre' });
  await expect(form.getByLabel('Texte de la condition 1')).toHaveValue('newsletter@');
  await form.getByLabel('Ranger dans').selectOption({ label: 'Boîte de réception' });
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(list.getByRole('listitem').nth(1)).toHaveText(
    'Si l’expéditeur contient « newsletter@ » : Marquer comme lu',
  );

  await list.getByRole('listitem').first().getByRole('button', { name: 'Supprimer le filtre' }).click();
  await expect(list.getByRole('listitem')).toHaveText([/newsletter@/]);
});

test('filters sort the person’s own mail: none in a shared mailbox', async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton(/^Support/)).click();
  await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
  await (await mailbox.sidebarButton('Paramètres')).click();
  const settings = page.getByRole('dialog', { name: 'Paramètres' });
  await expect(settings.getByRole('region', { name: 'Signature' })).toBeVisible();
  await expect(settings.getByRole('region', { name: 'Filtres' })).toHaveCount(0);
});
