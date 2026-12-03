import type { Page } from '@playwright/test';
import { refillMail, resetMail } from '../fixtures/load';
import { asUser, deliver, setStorageLimit, signIn } from '../stack/stack';
import { delegatedColleague, serveRemoteImages, waitForDelegated } from './mail';
import { expect, Mailbox, test } from './test';

const TEAM_MEETING = "Point d'équipe de jeudi";
const ELECTRICITY = "Votre facture d'électricité";

test('opens a conversation from the list', async ({ mailbox }) => {
  await mailbox.openConversation(TEAM_MEETING);
  await expect(mailbox.reader).toContainText('Camille Laurent');
});

test('search narrows the list, and its clear button brings it back', async ({ mailbox }) => {
  await mailbox.search.fill('électricité');
  await expect(mailbox.row(ELECTRICITY)).toBeVisible();
  await expect(mailbox.row(TEAM_MEETING)).toHaveCount(0);

  await mailbox.page.getByRole('button', { name: 'Effacer la recherche' }).click();
  await expect(mailbox.search).toHaveValue('');
  await expect(mailbox.search).toBeFocused();
  await expect(mailbox.row(TEAM_MEETING)).toBeVisible();
});

test('search marks the searched words in the list, ignoring accents', async ({ mailbox }) => {
  await mailbox.search.fill('electricite');
  await expect(mailbox.row(ELECTRICITY).locator('mark').first()).toHaveText('électricité');
});

const REPORT = 'Compte rendu du comité de pilotage du 17 novembre';

test('search finds words deep in a message, past what the list holds', async ({ mailbox }) => {
  // "renfort" is far into the report: not in its subject nor in its preview.
  await mailbox.search.fill('renfort');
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
  await mailbox.search.fill('optionnelle');
  await mailbox.openConversation('Proposition de devis');
  await mailbox.reader.getByRole('button', { name: /^Répondre à Léa/ }).click();
  // Léa's signature is past the 256 characters of the preview.
  const body = page.getByRole('dialog').getByPlaceholder('Votre message…');
  await expect(body).toHaveValue(/> Bien à vous,\n> Léa Martin/);
});

test('a search with no results offers to clear it', async ({ mailbox }) => {
  await mailbox.search.fill('introuvable');
  await expect(mailbox.list).toContainText('Aucun résultat pour « introuvable »');

  // The labelled button under the message (the field's own clear button is an icon).
  await mailbox.list.getByText('Effacer la recherche').click();
  await expect(mailbox.search).toHaveValue('');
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
  // No image may be fetched, even by Amana's server, before the reader agrees.
  await serveRemoteImages(page);
  const imageRequests: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/image')) imageRequests.push(request.url());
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
  // Fetched by Amana's server, shown from memory: never from the sender.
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
  // To oneself: no one else's mailbox gets test mail.
  await (await mailbox.sidebarButton('Nouveau message')).click();
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await composer.getByRole('combobox', { name: 'À' }).fill(mailbox.person.email);
  await composer.getByRole('combobox', { name: 'À' }).press('Enter');
  await composer.getByLabel('Objet').fill('Test Playwright');
  await composer.getByPlaceholder('Votre message…').fill('Envoyé par un test.');
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();

  await expect(composer).toBeHidden();
  await expect(mailbox.toast).toContainText('Message envoyé');
  await mailbox.goTo('Envoyés');
  await expect(mailbox.row('Test Playwright')).toBeVisible({ timeout: 15_000 });
});

test('replaces a saved draft when its subject changes', async ({ mailbox, page }) => {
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

  await expect(mailbox.row('Brouillon modifié')).toBeVisible();
  await expect(mailbox.row('Brouillon initial')).toHaveCount(0);
});

// The app closes the open conversation once its draft is saved under a new subject: the server
// gives the replacement a thread of its own, and the reader does not follow it.
test.fixme('the open conversation follows its draft when the draft’s subject changes', async ({
  mailbox,
  page,
  isMobile,
}) => {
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
  await subject.fill('Brouillon modifié');
  await subject.press('Escape');
  // On small screens, the conversation covers the list.
  await expect(mailbox.reader.getByRole('heading', { level: 1, name: 'Brouillon modifié' })).toBeVisible();
  if (isMobile) await mailbox.reader.getByRole('button', { name: 'Retour' }).click();
  await expect(mailbox.row('Brouillon modifié')).toBeVisible();
});

test('the account panel shows who is signed in, their storage, and the mailboxes open to them', async ({ mailbox }) => {
  const limit = 5 * 1024 ** 3;
  const colleague = await delegatedColleague(mailbox.person);
  await waitForDelegated(mailbox, colleague);
  await setStorageLimit(mailbox.person.username, limit);
  try {
    const panel = await mailbox.openAccount();
    await expect(panel).toContainText(mailbox.person.email);
    const meter = panel.getByRole('meter', { name: 'Stockage' });
    await expect(meter).toHaveAttribute('max', String(limit));
    // The fixture mail weighs something, far from a gigabyte.
    await expect.poll(async () => Number(await meter.getAttribute('value'))).toBeGreaterThan(0);
    await expect(panel).toContainText('sur 5 Go');
    // The test account has no role; a colleague's mailbox is delegated to it.
    await expect(panel).not.toContainText('Admin');
    await expect(panel.getByRole('region', { name: 'Boîtes partagées' })).toContainText(colleague.email);
  } finally {
    await setStorageLimit(mailbox.person.username, null);
  }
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

test('signing out goes back to sign-in', async ({ mailbox }) => {
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(mailbox.page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
});

// Skipped by a condition on the device, before the mailbox fixture loads the mail:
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
    await expect(page.getByRole('button', { name: mailbox.person.email })).toBeFocused();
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

/**
 * The administration, as moi (the stack's admin): only read here, since the organization is shared
 * by every worker. Changing it (people, groups, storage, addresses, domains, departures) is tested
 * in e2e/stack/mail.spec.ts, one test at a time.
 */
async function asAdmin(page: Page): Promise<Mailbox> {
  await signIn(page, 'moi');
  return new Mailbox(page, { username: 'moi', email: 'moi@amana.test', name: 'Moi' });
}

test('an admin opens the administration, finds people and groups, and goes back to the mail', async ({ page }) => {
  const mailbox = await asAdmin(page);
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();
  const users = page.getByRole('table');
  await expect(users.getByRole('row', { name: /Camille Laurent/ })).toContainText('support');
  await expect(users.getByRole('row', { name: /Camille Laurent/ })).toContainText('Actif');

  await page.getByRole('searchbox', { name: 'Rechercher un utilisateur' }).fill('Bernard');
  await expect(users.getByRole('row')).toHaveCount(2); // the header, then Hugo Bernard
  await page.getByRole('searchbox', { name: 'Rechercher un utilisateur' }).fill('personne');
  await expect(page.getByText('Aucun utilisateur ne correspond à « personne »')).toBeVisible();

  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Groupes/ })
    .click();
  await expect(page.getByRole('row', { name: /support/ })).toContainText('support@amana.test');

  // The mail is where it was left.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('table')).toHaveCount(0);
  await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
});

test('the administration lives in the address bar: a reload, or back, keeps the place', async ({ page }) => {
  const mailbox = await asAdmin(page);
  const panel = await mailbox.openAccount();
  await panel.getByRole('button', { name: /^Administration/ }).click();
  await expect(page).toHaveURL(/\/admin\/users$/);
  await page
    .getByRole('navigation', { name: 'Sections de l’administration' })
    .getByRole('button', { name: /Groupes/ })
    .click();
  await expect(page).toHaveURL(/\/admin\/groups$/);
  await page.getByRole('button', { name: 'Gérer support' }).click();
  await expect(page).toHaveURL(/\/admin\/groups\/[^/]+$/);

  await page.reload();
  await expect(page.getByRole('dialog', { name: 'Gérer support' })).toBeVisible();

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

test('a colleague’s delegated mailbox shows its unread mail, and a reply from it is written in one’s own', async ({
  page,
  person,
}) => {
  const colleague = await delegatedColleague(person);
  await resetMail(colleague);
  await deliver(
    colleague.username,
    [
      'From: Bruno Garnier <bruno.garnier@example.org>',
      `To: Sofia Moreau <${colleague.email}>`,
      'Subject: Facture de novembre à valider',
      'Message-ID: <facture-novembre@fixtures.amana.test>',
      `Date: ${new Date().toUTCString()}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Bonjour Sofia, la facture de novembre attend ta validation.',
    ].join('\n'),
  );

  // The worker's own mailbox as the fixtures have it: no reply to that invoice yet.
  await refillMail(person);
  const mailbox = new Mailbox(page, person);
  await mailbox.open();
  await waitForDelegated(mailbox, colleague);
  const delegated = await mailbox.sidebarButton(new RegExp(colleague.username));
  await expect(delegated).toHaveAccessibleName(/1 non lu$/);
  await delegated.click();
  await expect(mailbox.list.getByRole('note')).toContainText('qui vous est déléguée');
  await mailbox.openConversation('Facture de novembre à valider');
  await mailbox.reader.getByRole('button', { name: /^Répondre à Bruno/ }).click();

  // The person's own mailbox opens, the reply in progress; saved, it is from their address.
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await expect(composer).toBeVisible();
  await expect(composer.getByRole('textbox', { name: 'Objet' })).toHaveValue('Re: Facture de novembre à valider');
  await expect(mailbox.list.getByRole('note')).toHaveCount(0);
  await composer.getByRole('button', { name: 'Fermer et enregistrer' }).click();
  const { accountId, jmap } = await asUser(person.username);
  await expect
    .poll(async () => {
      const [, [, got]] = await jmap([
        ['Email/query', { accountId, filter: { subject: 'Re: Facture de novembre' } }, 'q'],
        [
          'Email/get',
          { accountId, '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: ['from'] },
          'g',
        ],
      ]);
      return (got.list as { from: { email: string }[] }[]).map((m) => m.from[0]?.email);
    })
    .toEqual([person.email]);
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

test('a search with in:personal finds what was filed as personal', async ({ mailbox, page }) => {
  await mailbox.openConversation(TEAM_MEETING);
  await mailbox.reader.getByRole('button', { name: 'Déplacer vers' }).click();
  await page.getByRole('menuitem', { name: 'Personnel' }).click();
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) await back.click();
  await mailbox.search.fill('in:personal');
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
