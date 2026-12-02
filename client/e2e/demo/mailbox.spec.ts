import { expect, test } from './fixtures';

const TEAM_MEETING = "Point d'équipe de jeudi";
const BUDGET = 'Budget prévisionnel';

test('opens a conversation from the list', async ({ mailbox }) => {
  await mailbox.openConversation(TEAM_MEETING);
  await expect(mailbox.reader).toContainText('Camille Laurent');
});

test('search narrows the list, and its clear button brings it back', async ({ mailbox }) => {
  await mailbox.list.getByRole('searchbox').fill('budget');
  await expect(mailbox.row(BUDGET)).toBeVisible();
  await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);

  await mailbox.list.getByRole('button', { name: 'Effacer la recherche' }).click();
  await expect(mailbox.list.getByRole('searchbox')).toHaveValue('');
  await expect(mailbox.list.getByRole('searchbox')).toBeFocused();
  await expect(mailbox.row(TEAM_MEETING)).toBeVisible();
});

test('search marks the searched words in the list, ignoring accents', async ({ mailbox }) => {
  await mailbox.list.getByRole('searchbox').fill('previsionnel');
  await expect(mailbox.row(BUDGET).locator('mark').first()).toHaveText('prévisionnel');
});

const REPORT = 'Compte rendu du comité de pilotage du 17 novembre';

test('search finds words deep in a message, past what the list holds', async ({ mailbox }) => {
  // "renfort" is far into the report: not in its subject nor in its preview.
  await mailbox.list.getByRole('searchbox').fill('renfort');
  await expect(mailbox.list.getByRole('listitem').filter({ hasText: REPORT })).toBeVisible();
  await expect(mailbox.list.getByRole('listitem')).toHaveCount(1);
});

test('an opened message shows its whole text, past its preview', async ({ mailbox }) => {
  await mailbox.list.getByRole('listitem').filter({ hasText: REPORT }).getByRole('button').first().click();
  // The report comes first in its conversation, folded: opened, it shows to the end.
  await mailbox.reader.getByRole('button', { name: /Thomas Petit/ }).click();
  await expect(mailbox.reader).toContainText('Merci à tous pour votre implication.');
});

test('a reply quotes the whole message, past its preview', async ({ mailbox, page }) => {
  // Further down the inbox than the list draws: found by searching.
  await mailbox.list.getByRole('searchbox').fill('optionnelle');
  await mailbox.openConversation('Proposition de devis');
  await mailbox.reader.getByRole('button', { name: /^Répondre à Léa/ }).click();
  // Léa's signature is past the 256 characters of the preview.
  const body = page.getByRole('dialog').getByPlaceholder('Votre message…');
  await expect(body).toHaveValue(/> Bien à vous,\n> Léa Martin/);
});

test('the list loads older conversations by pages as the reader scrolls down', async ({ mailbox }) => {
  const rows = mailbox.list.getByRole('list');
  // Rows are numbered (data-index): past the first page of 50 conversations only when the next one loaded.
  const lastRow = () =>
    rows.evaluate((ul) => {
      ul.parentElement?.scrollTo({ top: ul.scrollHeight });
      return Math.max(...[...ul.querySelectorAll('[data-index]')].map((li) => Number(li.getAttribute('data-index'))));
    });
  // Generous: under a loaded machine, the demo's pages come slower than the default wait.
  await expect.poll(lastRow, { timeout: 15_000 }).toBeGreaterThan(60);
});

test('a search with no results offers to clear it', async ({ mailbox }) => {
  await mailbox.list.getByRole('searchbox').fill('introuvable');
  await expect(mailbox.list).toContainText('Aucun résultat pour « introuvable »');

  // The labelled button under the message (the field's own clear button is an icon).
  await mailbox.list.getByText('Effacer la recherche').click();
  await expect(mailbox.list.getByRole('searchbox')).toHaveValue('');
  await expect(mailbox.row(TEAM_MEETING)).toBeVisible();
});

test('an empty folder says what belongs there', async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Nouveau libellé')).click();
  await page.getByRole('dialog').getByLabel('Nom').fill('Associations');
  await page.getByRole('dialog').getByRole('button', { name: 'Créer' }).click();
  await mailbox.goTo('Associations');
  await expect(mailbox.list).toContainText('Aucune conversation avec ce libellé');
});

test('undo brings an archived conversation back', async ({ mailbox }) => {
  await mailbox.list.getByRole('checkbox', { name: new RegExp(TEAM_MEETING) }).check();
  await mailbox.list.getByTitle('Archiver (E)').click();
  await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);
  await expect(mailbox.toast).toContainText('Conversation archivée');

  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect(mailbox.row(TEAM_MEETING)).toBeVisible();
});

test('an HTML message shows in a frame without scripts, its images hidden until asked', async ({ mailbox, page }) => {
  const STATEMENT = 'Votre relevé de novembre est disponible';
  // No request may reach the sender's images (here, served by the app) before the reader agrees.
  const imageRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/demo/')) imageRequests.push(request.url());
  });

  await mailbox.openConversation(STATEMENT);
  const iframe = mailbox.reader.locator('iframe');
  await expect(iframe).toHaveAttribute('sandbox', 'allow-same-origin allow-popups allow-popups-to-escape-sandbox');
  const frame = mailbox.reader.frameLocator('iframe');
  await expect(frame.getByRole('heading', { name: STATEMENT })).toBeVisible();
  await expect(frame.getByRole('link', { name: 'Accéder à mon espace' })).toHaveAttribute('target', '_blank');
  // The attachment is still listed under the message.
  await expect(mailbox.reader).toContainText('releve-novembre.pdf');

  // By its alt text: while hidden, the image is out of the accessibility tree, as it should be.
  const logo = frame.locator('img[alt="Banque Horizon"]');
  await expect(logo).not.toHaveAttribute('src');
  expect(imageRequests).toEqual([]);

  await mailbox.reader.getByRole('button', { name: 'Afficher les images' }).click();
  // Fetched by the app (by Amana's server for real mail), shown from memory: never from the sender.
  await expect(logo).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => logo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await expect(mailbox.reader.getByRole('button', { name: 'Afficher les images' })).toHaveCount(0);
});

test('stars a conversation, which then shows in Favorites', async ({ mailbox }) => {
  const star = mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Ajouter aux favoris' });
  await star.click();
  await expect(mailbox.row(TEAM_MEETING).getByRole('button', { name: 'Retirer des favoris' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await mailbox.goTo('Favoris');
  await expect(mailbox.row(TEAM_MEETING)).toBeVisible();
});

test('sends a message, which lands in Sent', async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Nouveau message')).click();
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await composer.getByRole('combobox', { name: 'À' }).fill('camille@amana.test');
  await composer.getByRole('combobox', { name: 'À' }).press('Enter');
  await composer.getByLabel('Objet').fill('Test Playwright');
  await composer.getByPlaceholder('Votre message…').fill('Envoyé par un test.');
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();

  await expect(composer).toBeHidden();
  await expect(mailbox.toast).toContainText('Message envoyé');
  await mailbox.goTo('Envoyés');
  // It leaves once the few seconds its "Undo" lasts are over.
  await expect(mailbox.row('Test Playwright')).toBeVisible({ timeout: 15_000 });
});

test('replaces a saved draft when its subject changes', async ({ mailbox, page, isMobile }) => {
  await (await mailbox.sidebarButton('Nouveau message')).click();
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  const subject = composer.getByLabel('Objet');
  await subject.fill('Brouillon initial');
  await subject.press('Escape');

  await mailbox.goTo('Brouillons');
  await mailbox.openConversation('Brouillon initial');
  await mailbox.reader.getByRole('button', { name: 'Reprendre le brouillon' }).click();
  await expect(subject).toHaveValue('Brouillon initial');
  await subject.fill('Brouillon modifié');
  await subject.press('Escape');

  // The conversation open shows the draft as replaced; on small screens, it covers the list.
  await expect(mailbox.reader.getByRole('heading', { level: 1, name: 'Brouillon modifié' })).toBeVisible();
  if (isMobile) await mailbox.reader.getByRole('button', { name: 'Retour' }).click();
  await expect(mailbox.row('Brouillon modifié')).toBeVisible();
  await expect(mailbox.row('Brouillon initial')).toHaveCount(0);
});

test('the account panel shows who is signed in, their role, storage and shared mailboxes', async ({ mailbox }) => {
  const panel = await mailbox.openAccount();
  await expect(panel).toContainText('moi@amana.test');
  await expect(panel).toContainText('Admin');
  const meter = panel.getByRole('meter', { name: 'Stockage' });
  await expect(meter).toHaveAttribute('max', String(5 * 1024 ** 3));
  await expect(meter).toHaveAttribute('value', String(Math.round(1.3 * 1024 ** 3)));
  await expect(panel).toContainText('1,3 Go sur 5 Go');
  await expect(panel.getByRole('region', { name: 'Boîtes partagées' })).toContainText('equipe@amana.test');
  await expect(panel).toContainText('Compte de démonstration');
  // No identity provider in the demo: nothing to manage.
  await expect(panel.getByRole('link', { name: /Gérer mon compte/ })).toHaveCount(0);
});

test('a sender moved to Primary stays there after a reload', async ({ mailbox, page }) => {
  const promotion = 'Black Friday : -40 % sur tout le site';
  await mailbox.list.getByRole('tab', { name: /^Promotions/ }).click();
  await mailbox.openConversation(promotion);
  await mailbox.reader.getByRole('button', { name: 'Déplacer vers Principale' }).click();
  await expect(mailbox.row(promotion)).toHaveCount(0);

  await page.reload();
  await expect(mailbox.list.getByRole('tab', { name: /^Principale/ })).toHaveAttribute('aria-selected', 'true');
  await expect(mailbox.row(promotion)).toBeVisible();
});

test('leaving the demo goes back to sign-in', async ({ mailbox }) => {
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: 'Quitter la démo' }).click();
  await expect(mailbox.page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
});

// Skipped by a condition on the device, before the mailbox fixture builds the demo:
// under load, setting it up only to skip could time out.
test.describe('with a keyboard', () => {
  test.skip(({ isMobile }) => isMobile, 'keyboard shortcuts');

  test('archives the open conversation with the "e" shortcut', async ({ mailbox, page }) => {
    await mailbox.openConversation(TEAM_MEETING);
    await page.keyboard.press('e');
    await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);

    await mailbox.goTo('Archives');
    await expect(mailbox.row(TEAM_MEETING)).toBeVisible();
  });

  test('Escape closes the account panel and gives the focus back to its button', async ({ mailbox, page }) => {
    await mailbox.openAccount();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Compte' })).toBeHidden();
    await expect(page.getByRole('button', { name: /moi@amana\.test/ })).toBeFocused();
  });
});

test.describe('on touch screens', () => {
  test.skip(({ isMobile }) => !isMobile, 'small touch screens only');

  test('swiping a row to the left archives it, on touch screens', async ({ mailbox }) => {
    const row = mailbox.row(TEAM_MEETING).getByRole('button').first();
    const box = await row.boundingBox();
    if (!box) throw new Error('row not visible');
    const y = box.y + box.height / 2;
    const at = (x: number) => ({ pointerType: 'touch', pointerId: 1, isPrimary: true, clientX: x, clientY: y });
    await row.dispatchEvent('pointerdown', at(box.x + box.width - 20));
    for (const x of [box.width - 40, box.width - 100, box.width - 180])
      await row.dispatchEvent('pointermove', at(box.x + x));
    await row.dispatchEvent('pointerup', at(box.x + box.width - 180));

    await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);
    await expect(mailbox.toast).toBeVisible();
  });

  test('the floating button writes a new message, on small screens', async ({ mailbox, page }) => {
    await mailbox.page.locator('main ~ button[aria-label="Nouveau message"]').click();
    await expect(
      page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) }),
    ).toBeVisible();
  });

  test('the closed menu is hidden from the keyboard and screen readers, on small screens', async ({
    mailbox,
    page,
  }) => {
    const sidebar = page.getByRole('complementary');
    await expect(sidebar).toBeHidden();
    await mailbox.list.getByRole('button', { name: 'Menu' }).click();
    await expect(sidebar).toBeVisible();
  });
});

test('opens the team mailbox and comes back to their own, each with its mail', async ({ mailbox }) => {
  await (await mailbox.sidebarButton('Équipe')).click();
  await expect(mailbox.row('Demande de devis pour la refonte du site')).toBeVisible();
  await expect(mailbox.row('Budget prévisionnel')).toHaveCount(0);

  await (await mailbox.sidebarButton('Ma boîte')).click();
  await expect(mailbox.row('Budget prévisionnel')).toBeVisible();
  await expect(mailbox.row('Demande de devis pour la refonte du site')).toHaveCount(0);
});

test('an admin opens the administration, finds people and groups, and goes back to the mail', async ({
  mailbox,
  page,
}) => {
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();
  const users = page.getByRole('table');
  await expect(users.getByRole('row', { name: /Léa Martin/ })).toContainText('Désactivé');
  await expect(users.getByRole('row', { name: /Sofia Moreau/ })).toContainText('direction');

  await page.getByRole('searchbox', { name: 'Rechercher un utilisateur' }).fill('equipe');
  await expect(users.getByRole('row')).toHaveCount(4); // the header, then the team's three members
  await page.getByRole('searchbox', { name: 'Rechercher un utilisateur' }).fill('personne');
  await expect(page.getByText('Aucun utilisateur ne correspond à « personne »')).toBeVisible();

  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Groupes/ })
    .click();
  await expect(page.getByRole('row', { name: /equipe/ })).toContainText('equipe@amana.test');

  // The mail is where it was left.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('table')).toHaveCount(0);
  await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
});

test('an admin adds a person and manages their groups and access, but cannot disable themselves', async ({
  mailbox,
  page,
}) => {
  // A long journey through the administration: many dialogs, slower engines.
  test.slow();
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();

  await page.getByRole('button', { name: 'Ajouter une personne' }).click();
  const create = page.getByRole('dialog', { name: 'Ajouter une personne' });
  await create.getByRole('textbox', { name: 'Prénom' }).fill('Hugo');
  await create.getByRole('textbox', { name: 'Nom', exact: true }).fill('');
  await expect(create).toContainText('Cet identifiant est déjà pris.');
  await create.getByRole('textbox', { name: 'Identifiant' }).fill('Zoé');
  await expect(create).toContainText('Lettres minuscules sans accent');
  // Two dots in a row: no mail address has them.
  await create.getByRole('textbox', { name: 'Identifiant' }).fill('zoe..roy');
  await expect(create).toContainText('Lettres minuscules sans accent');
  await create.getByRole('textbox', { name: 'Identifiant' }).fill('zoe');
  await create.getByRole('textbox', { name: 'Mot de passe temporaire' }).fill('court');
  await expect(create).toContainText('Au moins 8 caractères.');
  await create.getByRole('button', { name: 'Générer' }).click();
  await expect(create.getByRole('textbox', { name: 'Mot de passe temporaire' })).toHaveValue(/^\w{4}-\w{4}-\w{4}$/);
  await create.getByRole('button', { name: 'Ajouter', exact: true }).click();
  await expect(create.getByRole('status')).toContainText('zoe@amana.test peut se connecter');
  await create.getByRole('button', { name: 'Terminé' }).click();
  await expect(page.getByRole('row', { name: /Hugo/ })).toHaveCount(2);

  // Escape closes the dialog, not the administration.
  await page.getByRole('button', { name: 'Gérer Moi' }).click();
  const self = page.getByRole('dialog', { name: 'Gérer Moi' });
  await expect(self.getByRole('button', { name: 'Désactiver le compte' })).toBeDisabled();
  await expect(self).toContainText('Vous ne pouvez pas désactiver votre propre compte.');
  await page.keyboard.press('Escape');
  await expect(self).toHaveCount(0);

  await page.getByRole('button', { name: 'Gérer Léa Martin' }).click();
  const lea = page.getByRole('dialog', { name: 'Gérer Léa Martin' });
  await lea.getByRole('button', { name: 'Réactiver le compte' }).click();
  await lea.getByRole('checkbox', { name: /direction/ }).click();
  await expect(lea.getByRole('checkbox', { name: /direction/ })).toBeChecked();
  await lea.getByRole('button', { name: 'Définir' }).click();
  await expect(lea.getByRole('status')).toContainText('Mot de passe temporaire défini');
  await lea.getByRole('button', { name: 'Terminé' }).click();
  await expect(page.getByRole('row', { name: /Léa Martin/ })).toContainText('Actif');
  await expect(page.getByRole('row', { name: /Léa Martin/ })).toContainText('direction');

  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Groupes/ })
    .click();
  await expect(page.getByRole('row', { name: /direction/ })).toContainText('2');
});

test('an admin adds and deletes groups, whose names are addresses', async ({ mailbox, page }) => {
  // A long journey through the administration: many dialogs, slower engines.
  test.slow();
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();
  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Groupes/ })
    .click();

  await page.getByRole('button', { name: 'Nouveau groupe' }).click();
  const create = page.getByRole('dialog', { name: 'Nouveau groupe' });
  const name = create.getByRole('textbox', { name: 'Nom du groupe' });
  await name.fill('Equipe');
  await expect(create).toContainText('Ce nom est déjà pris par un groupe ou une personne.');
  await name.fill('la compta');
  await expect(create).toContainText('Lettres minuscules sans accent');
  await name.fill('Compta');
  await expect(create).toContainText('Sa boîte partagée sera compta@amana.test');
  await create.getByRole('button', { name: 'Créer' }).click();
  await expect(create).toHaveCount(0);
  await expect(page.getByRole('row', { name: /compta/ })).toContainText('compta@amana.test');

  await page.getByRole('button', { name: 'Supprimer le groupe equipe' }).click();
  const remove = page.getByRole('dialog', { name: 'Supprimer le groupe equipe' });
  await expect(remove).toContainText('Ses membres n’auront plus accès à la boîte partagée equipe@amana.test.');
  await remove.getByRole('button', { name: 'Supprimer' }).click();
  await expect(page.getByRole('row', { name: /equipe/ })).toHaveCount(0);

  // Its mailbox stays on the mail server, at its address.
  await page.getByRole('button', { name: 'Nouveau groupe' }).click();
  await create.getByRole('textbox', { name: 'Nom du groupe' }).fill('equipe');
  await create.getByRole('button', { name: 'Créer' }).click();
  await expect(create.getByRole('alert')).toContainText('Le serveur de mail garde encore une boîte');
  await page.keyboard.press('Escape');

  // Its members lost it.
  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Utilisateurs/ })
    .click();
  await expect(page.getByRole('row', { name: /Camille Laurent/ })).toContainText('Aucun groupe');
});

test('an admin sees each mailbox storage and sets its limit', async ({ mailbox, page }) => {
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();

  await page.getByRole('button', { name: 'Gérer Camille Laurent' }).click();
  const camille = page.getByRole('dialog', { name: 'Gérer Camille Laurent' });
  await expect(camille).toContainText('4,6 Go sur 5 Go');
  await camille
    .getByRole('combobox', { name: 'Limite de stockage de Camille Laurent' })
    .selectOption({ label: '10 Go' });
  await expect(camille).toContainText('4,6 Go sur 10 Go');
  await page.keyboard.press('Escape');

  // A person whose mailbox does not exist yet has no limit to set.
  await page.getByRole('button', { name: 'Gérer Léa Martin' }).click();
  const lea = page.getByRole('dialog', { name: 'Gérer Léa Martin' });
  await expect(lea).toContainText('La boîte n’existe pas encore sur le serveur de mail');
  await expect(lea.getByRole('combobox', { name: /Limite de stockage/ })).toHaveCount(0);
  await page.keyboard.press('Escape');

  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Groupes/ })
    .click();
  await page.getByRole('button', { name: 'Gérer equipe' }).click();
  const limit = page
    .getByRole('dialog', { name: 'Gérer equipe' })
    .getByRole('combobox', { name: 'Limite de stockage de equipe' });
  await expect(limit).toHaveValue(String(10 * 1024 ** 3));
  await limit.selectOption({ label: 'Sans limite' });
  await expect(limit).toHaveValue('');
});

test('an admin gives a mailbox other addresses, each one free', async ({ mailbox, page }) => {
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();
  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Groupes/ })
    .click();
  await expect(page.getByRole('row', { name: /equipe/ })).toContainText('Aussi : contact@amana.test');

  await page.getByRole('button', { name: 'Gérer equipe' }).click();
  const team = page.getByRole('dialog', { name: 'Gérer equipe' });
  const other = team.getByRole('textbox', { name: 'Autre adresse' });
  await other.fill('camille');
  await expect(team.getByRole('alert')).toContainText('déjà celle d’une autre boîte');
  await other.fill('Bureau');
  await team.getByRole('button', { name: 'Ajouter' }).click();
  await expect(team).toContainText('bureau@amana.test');
  await team.getByRole('button', { name: 'Retirer contact@amana.test' }).click();
  await expect(team.getByRole('listitem')).toHaveCount(2); // its own address, then bureau@
  await page.keyboard.press('Escape');

  // An address of one mailbox cannot be another's.
  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Utilisateurs/ })
    .click();
  await page.getByRole('button', { name: 'Gérer Hugo Bernard' }).click();
  const hugo = page.getByRole('dialog', { name: 'Gérer Hugo Bernard' });
  await hugo.getByRole('textbox', { name: 'Autre adresse' }).fill('bureau');
  await expect(hugo.getByRole('button', { name: 'Ajouter' })).toBeDisabled();
  await hugo.getByRole('textbox', { name: 'Autre adresse' }).fill('h.bernard@amana.test');
  await hugo.getByRole('button', { name: 'Ajouter' }).click();
  await expect(hugo).toContainText('h.bernard@amana.test');
});

test('the administration lives in the address bar: a reload, or back, keeps the place', async ({ mailbox, page }) => {
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();
  await expect(page).toHaveURL(/\/admin\/users$/);
  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Groupes/ })
    .click();
  await expect(page).toHaveURL(/\/admin\/groups$/);
  await page.getByRole('button', { name: 'Gérer equipe' }).click();
  await expect(page).toHaveURL(/\/admin\/groups\/g2$/);

  await page.reload();
  await expect(page.getByRole('dialog', { name: 'Gérer equipe' })).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/\/admin\/groups$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/admin\/users$/);
  await expect(page.getByRole('heading', { level: 2, name: 'Utilisateurs' })).toBeVisible();

  // Leaving it is a step in the history too.
  await page.getByRole('button', { name: 'Retour à la messagerie' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole('heading', { level: 2, name: 'Utilisateurs' })).toHaveCount(0);
});

test('an admin sees what each domain needs in the DNS, adds a domain for aliases, and removes it once unused', async ({
  mailbox,
  page,
}) => {
  // A long journey through the administration: many dialogs, slower engines.
  test.slow();
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();
  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Domaines/ })
    .click();
  await expect(page).toHaveURL(/\/admin\/domains$/);
  await expect(page.getByRole('row', { name: /amana\.test/ })).toContainText('3 sur 5 indispensables publiés');

  await page.getByRole('button', { name: 'Gérer amana.test' }).click();
  const main = page.getByRole('dialog', { name: 'Gérer amana.test' });
  const dmarc = main.getByRole('listitem').filter({ hasText: '_dmarc.amana.test' });
  await expect(dmarc).toContainText('Différent');
  await expect(dmarc).toContainText('Publié aujourd’hui : v=DMARC1; p=none');
  await expect(main.getByRole('listitem').filter({ hasText: 'MX' }).first()).toContainText('Publié');
  await expect(main).toContainText('Le domaine principal porte toutes les boîtes');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Ajouter un domaine' }).click();
  const create = page.getByRole('dialog', { name: 'Ajouter un domaine' });
  await create.getByRole('textbox', { name: 'Nom de domaine' }).fill('exemple');
  await expect(create).toContainText('Un nom de domaine, comme example.org.');
  await create.getByRole('textbox', { name: 'Nom de domaine' }).fill('Example.org');
  await create.getByRole('button', { name: 'Ajouter' }).click();
  // Its page opens, to publish its records.
  const added = page.getByRole('dialog', { name: 'Gérer example.org' });
  await expect(added).toContainText('_dmarc.example.org');
  await page.keyboard.press('Escape');

  // Aliases may go on it.
  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Groupes/ })
    .click();
  await page.getByRole('button', { name: 'Gérer equipe' }).click();
  const team = page.getByRole('dialog', { name: 'Gérer equipe' });
  await team.getByRole('combobox', { name: 'Domaine de l’adresse' }).selectOption('example.org');
  await team.getByRole('textbox', { name: 'Autre adresse' }).fill('bonjour');
  await team.getByRole('button', { name: 'Ajouter' }).click();
  await expect(team).toContainText('bonjour@example.org');
  await page.keyboard.press('Escape');

  // Not removed while an address uses it.
  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Domaines/ })
    .click();
  await page.getByRole('button', { name: 'Supprimer le domaine example.org' }).click();
  const remove = page.getByRole('dialog', { name: 'Supprimer le domaine example.org' });
  await remove.getByRole('button', { name: 'Supprimer' }).click();
  await expect(remove.getByRole('alert')).toContainText('Des adresses utilisent encore ce domaine');
  await page.keyboard.press('Escape');

  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Groupes/ })
    .click();
  await page.getByRole('button', { name: 'Gérer equipe' }).click();
  await page.getByRole('button', { name: 'Retirer bonjour@example.org' }).click();
  await expect(page.getByRole('dialog', { name: 'Gérer equipe' })).not.toContainText('bonjour@example.org');
  await page.keyboard.press('Escape');
  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Domaines/ })
    .click();
  await page.getByRole('button', { name: 'Supprimer le domaine example.org' }).click();
  await page
    .getByRole('dialog', { name: 'Supprimer le domaine example.org' })
    .getByRole('button', { name: 'Supprimer' })
    .click();
  await expect(page.getByRole('row', { name: /example\.org/ })).toHaveCount(0);
});

test('a colleague’s delegated mailbox shows its unread mail, and a reply from it is written in one’s own', async ({
  mailbox,
  page,
}) => {
  const sofia = await mailbox.sidebarButton(/Sofia Moreau/);
  await expect(sofia).toHaveAccessibleName('Sofia Moreau, 1 non lu');
  await sofia.click();
  await expect(mailbox.list.getByRole('note')).toContainText('Boîte de Sofia Moreau, qui vous est déléguée');
  await mailbox.openConversation('Facture de novembre à valider');
  await mailbox.reader.getByRole('button', { name: /^Répondre à Bruno/ }).click();

  // The person's own mailbox opens, the reply in progress, from their address.
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await expect(composer).toBeVisible();
  await expect(composer.getByRole('textbox', { name: 'Objet' })).toHaveValue('Re: Facture de novembre à valider');
  await expect(composer.getByRole('combobox', { name: 'De' })).toHaveValue(/moi@amana\.test/);
  await expect(mailbox.list.getByRole('note')).toHaveCount(0);
});

test('an admin and the person themself choose who may open a mailbox, and until when', async ({ mailbox, page }) => {
  // A long journey through the administration: many dialogs, slower engines.
  test.slow();
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();
  await page.getByRole('button', { name: 'Gérer Sofia Moreau' }).click();
  const sofia = page.getByRole('dialog', { name: 'Gérer Sofia Moreau' });
  const delegation = sofia.getByRole('region', { name: 'Délégation' });
  await expect(delegation).toContainText('Moi');
  await expect(delegation).toContainText(/jusqu’au .* inclus/);
  await delegation.getByRole('button', { name: 'Retirer l’accès de Moi' }).click();
  await expect(delegation).toContainText('Personne n’a accès à cette boîte.');
  await delegation.getByRole('combobox', { name: 'Collègue' }).selectOption({ label: 'Camille Laurent' });
  await delegation.getByRole('button', { name: 'Donner l’accès' }).click();
  await expect(delegation).toContainText('Camille Laurent');
  await expect(delegation).toContainText('sans date de fin');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Retour à la messagerie' }).click();

  // The person, from their settings.
  await (await mailbox.sidebarButton('Paramètres')).click();
  const settings = page.getByRole('dialog', { name: 'Paramètres' });
  await expect(settings).toContainText('Personne n’a accès à cette boîte.');
  await settings.getByRole('combobox', { name: 'Collègue' }).selectOption({ label: 'Hugo Bernard' });
  await settings.getByLabel('Jusqu’au (facultatif)').fill('2099-01-31');
  await settings.getByRole('button', { name: 'Donner l’accès' }).click();
  await expect(settings).toContainText('Hugo Bernard');
  await expect(settings).toContainText('jusqu’au 31 janvier 2099 inclus');
});

test('a conversation filed as personal leaves every shared folder, labels included, and can come back', async ({
  mailbox,
  page,
}) => {
  await mailbox.openConversation(TEAM_MEETING);
  await mailbox.reader.getByRole('button', { name: 'Déplacer vers' }).click();
  await page.getByRole('menuitem', { name: 'Personnel' }).click();
  await expect(mailbox.toast).toContainText('Conversation rangée dans Personnel');
  await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);

  // On small screens, the next conversation opens over the list: back to it first.
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  const backToList = async () => {
    if (await back.isVisible()) await back.click();
  };
  await backToList();
  await mailbox.goTo('Personnel');
  await expect(mailbox.list.getByRole('note')).toContainText('jamais ouvert aux collègues');
  await expect(mailbox.row(TEAM_MEETING)).toBeVisible();
  // Back to the inbox: the main action, as from the archive.
  await mailbox.openConversation(TEAM_MEETING);
  await mailbox.reader.getByRole('button', { name: 'Déplacer vers la réception' }).click();
  await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);

  // A shared mailbox has no Personnel folder, nor the move to it.
  await backToList();
  await (await mailbox.sidebarButton(/^Équipe/)).click();
  await expect(
    page.getByRole('navigation', { name: 'Dossiers' }).getByRole('button', { name: /^Personnel/ }),
  ).toHaveCount(0);
});

test('a reply being written goes to Personnel with its conversation, out of the shared Drafts', async ({
  mailbox,
  page,
}) => {
  await mailbox.openConversation(TEAM_MEETING);
  await mailbox.reader.getByRole('button', { name: /^Répondre à/ }).click();
  const composer = page.getByRole('dialog');
  await composer.getByPlaceholder('Votre message…').fill('Jeudi 14h, parfait.');
  await composer.getByPlaceholder('Votre message…').press('Escape');

  await mailbox.reader.getByRole('button', { name: 'Déplacer vers' }).click();
  await page.getByRole('menuitem', { name: 'Personnel' }).click();
  await expect(mailbox.toast).toContainText('Conversation rangée dans Personnel');

  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) await back.click();
  await mailbox.goTo('Brouillons');
  await expect(mailbox.list.getByText(TEAM_MEETING)).toHaveCount(0);
});

test('a person leaves: access cut, mail handed over until a date, an automatic reply; it can be cancelled', async ({
  mailbox,
  page,
}) => {
  // A long journey through the administration: many dialogs, slower engines.
  test.slow();
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();
  await page.getByRole('button', { name: 'Gérer Hugo Bernard' }).click();
  const hugo = page.getByRole('dialog', { name: 'Gérer Hugo Bernard' });
  await hugo.getByRole('button', { name: 'Préparer le départ' }).click();

  const departure = page.getByRole('dialog', { name: 'Départ de Hugo Bernard' });
  await departure.getByRole('combobox', { name: 'Successeur' }).selectOption({ label: 'Camille Laurent' });
  await expect(departure.getByRole('textbox', { name: 'Réponse automatique' })).toHaveValue(
    /Hugo Bernard a quitté l’organisation\. Pour toute demande, écrivez à camille@amana\.test\./,
  );
  await departure.getByRole('combobox', { name: 'Conservation du courrier' }).selectOption({ label: '30 jours' });
  // Nothing happens before the deletion is acknowledged.
  await expect(departure.getByRole('button', { name: 'Confirmer le départ' })).toBeDisabled();
  await departure.getByRole('checkbox').check();
  await departure.getByRole('button', { name: 'Confirmer le départ' }).click();
  await expect(departure).toHaveCount(0);

  const section = hugo.getByRole('region', { name: 'Départ' });
  await expect(section.getByRole('status')).toContainText('Parti : accès coupé.');
  await expect(section.getByRole('status')).toContainText('Transmis à Camille Laurent.');
  await expect(hugo.getByRole('region', { name: 'Délégation' })).toContainText('Camille Laurent');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('row', { name: /Hugo Bernard/ })).toContainText('Parti');

  await page.getByRole('button', { name: 'Gérer Hugo Bernard' }).click();
  await hugo.getByRole('button', { name: 'Annuler le départ' }).click();
  await expect(hugo.getByRole('button', { name: 'Préparer le départ' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('row', { name: /Hugo Bernard/ })).toContainText('Actif');
});

test('a search with in:personal finds what was filed as personal', async ({ mailbox, page }) => {
  await mailbox.openConversation(TEAM_MEETING);
  await mailbox.reader.getByRole('button', { name: 'Déplacer vers' }).click();
  await page.getByRole('menuitem', { name: 'Personnel' }).click();
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) await back.click();
  await mailbox.list.getByRole('searchbox').fill('in:personal');
  await expect(mailbox.row(TEAM_MEETING)).toBeVisible();
});

test('the Personnel folder exports as an mbox file', async ({ mailbox, page }) => {
  await mailbox.openConversation(TEAM_MEETING);
  await mailbox.reader.getByRole('button', { name: 'Déplacer vers' }).click();
  await page.getByRole('menuitem', { name: 'Personnel' }).click();
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) await back.click();
  await mailbox.goTo('Personnel');
  const download = page.waitForEvent('download');
  await mailbox.list.getByRole('button', { name: 'Exporter (.mbox)' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^courrier-personnel-\d{4}-\d{2}-\d{2}\.mbox$/);
  const text = await (await file.createReadStream()).toArray().then((chunks) => Buffer.concat(chunks).toString());
  expect(text).toMatch(/^From MAILER-DAEMON /);
  expect(text).toContain(`Subject: ${TEAM_MEETING}`);
});
