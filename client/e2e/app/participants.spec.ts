import { expect, test } from './calendar';

test.beforeEach(async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
});

test('people are invited; the person organizes, they are awaited', async ({ page }) => {
  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('Point projet');
  await dialog.getByRole('combobox', { name: 'Participants' }).fill('hugo@example.org');
  await dialog.getByRole('combobox', { name: 'Participants' }).press('Enter');
  // Typed, not yet a chip: invited too.
  await dialog.getByRole('combobox', { name: 'Participants' }).fill('nina@example.org');
  await dialog.getByRole('button', { name: 'Créer' }).click();

  await page
    .getByRole('main')
    .getByRole('button', { name: /^Point projet/ })
    .click();
  const people = page.getByRole('dialog', { name: 'Point projet' }).getByRole('list', { name: 'Participants' });
  await expect(people.getByRole('listitem')).toHaveText([
    'Moi · organisateur',
    'hugo · en attente',
    'nina · en attente',
  ]);

  await page.getByRole('dialog', { name: 'Point projet' }).getByRole('button', { name: 'Modifier' }).click();
  const edit = page.getByRole('dialog', { name: 'Modifier' });
  await edit.getByRole('button', { name: 'Retirer nina' }).click();
  await edit.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(edit).toBeHidden();
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Point projet/ })
    .click();
  await expect(
    page
      .getByRole('dialog', { name: 'Point projet' })
      .getByRole('list', { name: 'Participants' })
      .getByRole('listitem'),
  ).toHaveCount(2);
});

test('an invitation is answered, not changed', async ({ page }) => {
  const main = page.getByRole('main');
  await main.getByRole('button', { name: /^Atelier design system/ }).click();
  const details = page.getByRole('dialog', { name: 'Atelier design system' });
  await expect(details.getByText('Invitation de Léa Martin')).toBeVisible();
  await expect(details.getByRole('list', { name: 'Participants' }).getByRole('listitem')).toHaveText([
    'Léa Martin · organisateur',
    'Camille Laurent · peut-être',
    'Moi · en attente',
  ]);
  await expect(details.getByRole('button', { name: 'Modifier' })).toHaveCount(0);

  await details.getByRole('button', { name: 'Oui' }).click();
  await expect(details.getByRole('button', { name: 'Oui' })).toHaveAttribute('aria-pressed', 'true');
  await expect(details.getByRole('list', { name: 'Participants' }).getByRole('listitem').last()).toHaveText(
    'Moi · participe',
  );
  await details.getByRole('button', { name: 'Fermer' }).click();

  await main.getByRole('button', { name: /^Atelier design system/ }).click();
  await expect(details.getByRole('button', { name: 'Oui' })).toHaveAttribute('aria-pressed', 'true');
  await details.getByRole('button', { name: 'Non' }).click();
  await expect(details.getByRole('list', { name: 'Participants' }).getByRole('listitem').last()).toHaveText(
    'Moi · ne participe pas',
  );
});

test('those invited keep their answer when the event is renamed, and are asked again when it moves', async ({
  page,
}) => {
  const main = page.getByRole('main');
  const review = 'Revue de la maquette avec Léa';
  const lea = () =>
    page
      .getByRole('dialog', { name: /^Revue de la maquette/ })
      .getByRole('list', { name: 'Participants' })
      .getByRole('listitem')
      .filter({ hasText: 'Léa Martin' });
  const edit = async (field: string, value: string) => {
    await main.getByRole('button', { name: /^Revue de la maquette/ }).click();
    await page
      .getByRole('dialog', { name: /^Revue de la maquette/ })
      .getByRole('button', { name: 'Modifier' })
      .click();
    const dialog = page.getByRole('dialog', { name: 'Modifier' });
    await dialog.getByLabel(field).fill(value);
    await dialog.getByRole('button', { name: 'Enregistrer' }).click();
    await expect(dialog).toBeHidden();
    await main.getByRole('button', { name: /^Revue de la maquette/ }).click();
  };

  await edit('Titre', `${review} (v2)`);
  await expect(lea()).toHaveText('Léa Martin · participe');
  await page
    .getByRole('dialog', { name: /^Revue de la maquette/ })
    .getByRole('button', { name: 'Fermer' })
    .click();

  await edit('Heure de début', '15:00');
  await expect(lea()).toHaveText('Léa Martin · en attente');
});

test('an event someone else organizes, the person not invited, is not theirs to change', async ({ page }) => {
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Lancement du site/ })
    .click();
  const details = page.getByRole('dialog', { name: 'Lancement du site' });
  await expect(details.getByText('Organisé par Léa Martin')).toBeVisible();
  await expect(details.getByRole('button', { name: 'Modifier' })).toHaveCount(0);
  await expect(details.getByRole('button', { name: 'Oui' })).toHaveCount(0);
  // Still theirs to remove from their calendar.
  await expect(details.getByRole('button', { name: 'Supprimer' })).toBeVisible();
});
