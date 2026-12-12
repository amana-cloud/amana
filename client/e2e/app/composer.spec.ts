import type { Page } from '@playwright/test';
import { ensurePerson } from '../fixtures/load';
import { api, deliver } from '../stack/stack';
import { delegatedColleague } from './mail';
import { expect, type Mailbox, test } from './test';

const TEAM_MEETING = "Point d'équipe de jeudi";

/** The composer, whatever its title (the subject, once there is one), minimized or not. */
/** An address as a regular expression, for a text that names it. */
const escaped = (address: string) => address.replaceAll('.', '\\.');

const composerOf = (page: Page) =>
  page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });

async function newMessage(mailbox: Mailbox) {
  await (await mailbox.sidebarButton('Nouveau message')).click();
  const composer = composerOf(mailbox.page);
  await expect(composer).toBeVisible();
  return composer;
}

test('opening another message keeps the one being written in Drafts', async ({ mailbox, isMobile }) => {
  const composer = await newMessage(mailbox);
  await composer.getByLabel('Objet').fill('Premier jet');
  await composer.getByPlaceholder('Votre message…').fill('À ne pas perdre.');

  // A reply, from the conversation open: the message being written goes to Drafts first.
  await composer.getByRole('button', { name: 'Réduire' }).click();
  await mailbox.openConversation(TEAM_MEETING);
  await mailbox.reader.getByRole('button', { name: /^Répondre à/ }).click();
  await expect(mailbox.toast).toContainText('Brouillon enregistré');
  await expect(composer.getByLabel('Objet')).toHaveValue(`Re: ${TEAM_MEETING}`);

  await composer.getByRole('button', { name: 'Fermer et enregistrer' }).click();
  if (isMobile) {
    await mailbox.reader.getByRole('button', { name: 'Retour' }).click();
  }
  await mailbox.goTo('Brouillons');
  await mailbox.openConversation('Premier jet');
  await expect(mailbox.reader).toContainText('À ne pas perdre.');
});

test('the message being written is saved as it goes, and leaving before warns', async ({ mailbox, page, isMobile }) => {
  test.skip(isMobile, 'the composer covers the list on small screens');
  await mailbox.goTo('Brouillons');
  const composer = await newMessage(mailbox);
  await composer.getByLabel('Objet').fill('Enregistré en cours de route');

  // Not saved yet: leaving the page asks first.
  const asked = page.waitForEvent('dialog');
  // Kept on the page: the reload never ends.
  page.reload().catch(() => {});
  const dialog = await asked;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();

  // A pause in typing saves it, the composer still open; then nothing is left to lose.
  await expect(mailbox.row('Enregistré en cours de route')).toBeVisible();
  await expect(composer).toBeVisible();
  await composer.getByPlaceholder('Votre message…').fill('Suite');
  await expect(mailbox.list.getByText('Suite')).toBeVisible();
  // Each save replaces the previous one.
  await expect(mailbox.row('Enregistré en cours de route')).toHaveCount(1);
});

test('a file dropped on the minimized composer is attached, not opened by the browser', async ({ mailbox, page }) => {
  const composer = await newMessage(mailbox);
  await composer.getByRole('button', { name: 'Réduire' }).click();
  const prevented = await composer.evaluate((section) => {
    const data = new DataTransfer();
    data.items.add(new File(['bonjour'], 'notes.txt', { type: 'text/plain' }));
    const over = new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true });
    const drop = new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true });
    section.dispatchEvent(over);
    section.dispatchEvent(drop);
    return over.defaultPrevented && drop.defaultPrevented;
  });
  expect(prevented).toBe(true);
  await expect(composer.getByRole('list', { name: 'Pièces jointes' })).toContainText('notes.txt');
  await expect(page).toHaveURL(/\/$/);
});

test('a message sent waits a few seconds, during which "Undo" brings it back', async ({ mailbox, page }) => {
  // The delay, as it is by default: the tests sign in without it.
  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem('amana-settings') ?? '{}');
    localStorage.setItem('amana-settings', JSON.stringify({ ...settings, undoSend: 5 }));
  });
  await page.reload();
  await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
  const composer = await newMessage(mailbox);
  await composer.getByRole('combobox', { name: 'À' }).fill(mailbox.person.email);
  await composer.getByLabel('Objet').fill('Repris à temps');
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(composer).toBeHidden();
  await expect(mailbox.toast).toContainText('Message envoyé');
  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect(composer.getByLabel('Objet')).toHaveValue('Repris à temps');
  await expect(composer.getByTitle(mailbox.person.email)).toBeVisible();

  // Without a delay (a setting), it leaves at once.
  await composer.getByRole('button', { name: 'Fermer et enregistrer' }).click();
  await (await mailbox.sidebarButton('Paramètres')).click();
  const settings = page.getByRole('dialog', { name: 'Paramètres' });
  await settings.getByRole('group', { name: 'Délai d’annulation de l’envoi' }).getByText('Aucun').click();
  await page.keyboard.press('Escape');
  await mailbox.goTo('Brouillons');
  await mailbox.openConversation('Repris à temps');
  await mailbox.reader.getByRole('button', { name: 'Reprendre le brouillon' }).click();
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(mailbox.toast).toContainText('Message envoyé');
  await expect(mailbox.toast.getByRole('button', { name: 'Annuler' })).toHaveCount(0);
  await expect(mailbox.row('Repris à temps')).toHaveCount(0);
});

test('a message sent later waits in Sent, marked with its time, until its sending is cancelled', async ({
  mailbox,
}) => {
  const composer = await newMessage(mailbox);
  await composer.getByRole('combobox', { name: 'À' }).fill(mailbox.person.email);
  await composer.getByLabel('Objet').fill('Pour demain matin');
  await composer.getByRole('button', { name: 'Envoyer plus tard' }).click();
  const when = composer.getByLabel('Envoyer le');
  // Tomorrow at 8:00 to begin with; a time gone is refused.
  await expect(when).toHaveValue(/T08:00$/);
  await when.fill('2020-01-01T08:00');
  await expect(composer.getByRole('button', { name: 'Programmer l’envoi' })).toBeDisabled();
  await expect(composer).toContainText('Choisissez un moment à venir');
  const tomorrow = new Date(Date.now() + 86_400_000);
  const day = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
  await when.fill(`${day}T09:30`);
  await composer.getByRole('button', { name: 'Programmer l’envoi' }).click();
  await expect(composer).toBeHidden();
  await expect(mailbox.toast).toContainText('Envoi programmé le');

  await mailbox.goTo('Envoyés');
  await expect(mailbox.row('Pour demain matin')).toContainText('Programmé');
  await mailbox.openConversation('Pour demain matin');
  await expect(mailbox.reader).toContainText('à 09:30');
  await mailbox.reader.getByRole('button', { name: 'Annuler l’envoi' }).click();
  await expect(mailbox.toast).toContainText('Envoi annulé');
  // Out of Sent, the conversation closes; on small screens the list shows again.
  await expect(mailbox.row('Pour demain matin')).toHaveCount(0);
  await mailbox.goTo('Brouillons');
  await expect(mailbox.row('Pour demain matin')).toBeVisible();
});

test('a forward carries the whole message under where it comes from', async ({ mailbox, page }) => {
  // Further down the inbox than the list draws: found by searching.
  await mailbox.search.fill('optionnelle');
  await mailbox.openConversation('Proposition de devis');
  await mailbox.reader.getByRole('button', { name: 'Transférer' }).first().click();
  const body = composerOf(page).getByPlaceholder('Votre message…');
  await expect(body).toHaveValue(/---------- Message transféré ----------/);
  await expect(body).toHaveValue(/\nDe : Léa Martin <lea@studio-martin\.example>\n/);
  await expect(body).toHaveValue(
    new RegExp(`\nObjet : Re: Proposition de devis\nÀ : Moi <${escaped(mailbox.person.email)}>\n`),
  );
  // All of it: the quote it carries too, not marked as a quote of its own.
  await expect(body).toHaveValue(/\n\nBonjour,\n\nMerci pour votre retour\./);
  await expect(body).toHaveValue(/\n> Merci pour le devis\./);
});

test('a reply quotes its sender by name and address, one’s own message too', async ({ mailbox, page }) => {
  await mailbox.openConversation(TEAM_MEETING);
  await mailbox.reader.getByRole('button', { name: /^Répondre à/ }).click();
  const body = composerOf(page).getByPlaceholder('Votre message…');
  await expect(body).toHaveValue(/, Camille Laurent <camille\.laurent@example\.org> a écrit :\n> Salut,/);
  await composerOf(page).getByRole('button', { name: 'Supprimer le brouillon' }).click();

  // One's own message: the person's name and address, as the others read it.
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) {
    await back.click();
  }
  await mailbox.goTo('Envoyés');
  await mailbox.openConversation('Maquettes v2');
  await mailbox.reader.getByRole('button', { name: /^Répondre à/ }).click();
  await expect(body).toHaveValue(new RegExp(`, Moi <${escaped(mailbox.person.email)}> a écrit :\n> Merci Camille`));
});

test('replies and forwards recognize the prefixes of other languages, and never stack them', async ({
  mailbox,
  page,
}) => {
  // Sent at once, to answer them right away.
  await (await mailbox.sidebarButton('Paramètres')).click();
  const settings = page.getByRole('dialog', { name: 'Paramètres' });
  await settings.getByRole('group', { name: 'Délai d’annulation de l’envoi' }).getByText('Aucun').click();
  await page.keyboard.press('Escape');
  const composer = composerOf(page);
  for (const subject of ['AW: Lieferung im Dezember', 'TR : Planning des congés']) {
    await newMessage(mailbox);
    await composer.getByRole('combobox', { name: 'À' }).fill(mailbox.person.email);
    await composer.getByLabel('Objet').fill(subject);
    await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
    await expect(composer).toBeHidden();
  }
  await mailbox.goTo('Envoyés');
  // The list names a conversation without them.
  await mailbox.openConversation('Lieferung im Dezember');
  await mailbox.reader.getByRole('button', { name: /^Répondre à/ }).click();
  await expect(composer.getByLabel('Objet')).toHaveValue('AW: Lieferung im Dezember');
  await composer.getByRole('button', { name: 'Supprimer le brouillon' }).click();
  await mailbox.reader.getByRole('button', { name: 'Transférer' }).first().click();
  await expect(composer.getByLabel('Objet')).toHaveValue('Fwd: AW: Lieferung im Dezember');
  await composer.getByRole('button', { name: 'Supprimer le brouillon' }).click();

  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) {
    await back.click();
  }
  await mailbox.openConversation('Planning des congés');
  await mailbox.reader.getByRole('button', { name: 'Transférer' }).first().click();
  await expect(composer.getByLabel('Objet')).toHaveValue('TR : Planning des congés');
});

test('a message without a subject goes without one: "(Sans objet)" is only what the app shows', async ({
  mailbox,
  page,
}) => {
  const composer = await newMessage(mailbox);
  await composer.getByRole('combobox', { name: 'À' }).fill(mailbox.person.email);
  await composer.getByPlaceholder('Votre message…').fill('Rien à signaler.');
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Envoyer quand même ?' })
    .getByRole('button', { name: 'Envoyer quand même' })
    .click();
  await expect(composer).toBeHidden();

  await mailbox.goTo('Envoyés');
  await mailbox.openConversation('(Sans objet)');
  await mailbox.reader.getByRole('button', { name: /^Répondre à/ }).click();
  await expect(composer.getByLabel('Objet')).toHaveValue('Re: ');
});

test('sending asks first when the subject is empty or a file is mentioned but missing', async ({ mailbox, page }) => {
  const composer = await newMessage(mailbox);
  await composer.getByRole('combobox', { name: 'À' }).fill(mailbox.person.email);
  await composer.getByPlaceholder('Votre message…').fill('Voici le devis en pièce-jointe.');
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  const question = page.getByRole('dialog', { name: 'Envoyer quand même ?' });
  await expect(question).toContainText('Ce message n’a pas d’objet.');
  await expect(question).toContainText('aucun fichier n’est joint');
  await question.getByRole('button', { name: 'Revenir au message' }).click();
  await expect(question).toBeHidden();

  // With a subject, only the missing file is said.
  await composer.getByLabel('Objet').fill('Devis');
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(question).not.toContainText('objet');
  await question.getByRole('button', { name: 'Envoyer quand même' }).click();
  await expect(composer).toBeHidden();
  await expect(mailbox.toast).toContainText('Message envoyé');
});

test('a discarded draft comes back with "Undo"', async ({ mailbox }) => {
  const composer = await newMessage(mailbox);
  await composer.getByLabel('Objet').fill('Jeté trop vite');
  await composer.getByPlaceholder('Votre message…').fill('Tout ce texte.');
  await composer.getByRole('button', { name: 'Supprimer le brouillon' }).click();
  await expect(composer).toBeHidden();
  await expect(mailbox.toast).toContainText('Brouillon supprimé');
  await mailbox.toast.getByRole('button', { name: 'Annuler' }).click();
  await expect(composer.getByLabel('Objet')).toHaveValue('Jeté trop vite');
  await expect(composer.getByPlaceholder('Votre message…')).toHaveValue('Tout ce texte.');

  await composer.getByRole('button', { name: 'Fermer et enregistrer' }).click();
  await mailbox.goTo('Brouillons');
  await expect(mailbox.row('Jeté trop vite')).toBeVisible();
});

test('a message replied to or forwarded says so in the list, once the reply has left', async ({ mailbox, page }) => {
  // The delay, as it is by default: the tests sign in without it, and the reply would leave at once.
  await page.evaluate(() => {
    const settings = JSON.parse(localStorage.getItem('amana-settings') ?? '{}');
    localStorage.setItem('amana-settings', JSON.stringify({ ...settings, undoSend: 5 }));
  });
  await page.reload();
  await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
  const row = mailbox.row(TEAM_MEETING);
  await mailbox.openConversation(TEAM_MEETING);
  await mailbox.reader.getByRole('button', { name: /^Répondre à/ }).click();
  const composer = composerOf(page);
  await composer.getByPlaceholder('Votre message…').fill('Ça me va.');
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(composer).toBeHidden();
  await expect(row.getByRole('img', { name: 'Répondu' })).toHaveCount(0);
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) {
    await back.click();
  }
  // Once the few seconds of "Undo" are over.
  await expect(row.getByRole('img', { name: 'Répondu' })).toBeVisible({ timeout: 15_000 });

  const TICKET = 'Votre billet Paris → Lyon';
  await mailbox.openConversation(TICKET);
  await mailbox.reader.getByRole('button', { name: 'Transférer' }).first().click();
  await composer.getByRole('combobox', { name: 'À' }).fill(mailbox.person.email);
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  if (await back.isVisible()) {
    await back.click();
  }
  await expect(mailbox.row(TICKET).getByRole('img', { name: 'Transféré' })).toBeVisible({
    timeout: 15_000,
  });
});

test('a file past the server’s limit is refused when attached, saying why', async ({ mailbox }) => {
  const composer = await newMessage(mailbox);
  // The mail server takes files up to 50,000,000 bytes (maxSizeUpload), shown as 47.7 MB.
  await composer.locator('input[type=file]').setInputFiles({
    name: 'video.mp4',
    mimeType: 'video/mp4',
    buffer: Buffer.alloc(50_000_001),
  });
  await expect(composer.getByRole('alert')).toHaveText(
    /^video\.mp4 n’est pas joint : un fichier ne peut dépasser 47,7\sMo\.$/,
  );
  await expect(composer.getByRole('list', { name: 'Pièces jointes' })).toHaveCount(0);
});

test('a file uploads as soon as it is attached, closing waits for it, and a pasted picture is attached too', async ({
  mailbox,
  isMobile,
}) => {
  // The upload held back a moment, as on a slow network: long enough to be seen under way.
  await mailbox.page.route('**/jmap/upload/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  const composer = await newMessage(mailbox);
  await composer.getByLabel('Objet').fill('Avec le compte rendu');
  await composer.locator('input[type=file]').setInputFiles({
    name: 'compte-rendu.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Relevé de décisions'),
  });
  await expect(composer.getByRole('progressbar', { name: 'Envoi de compte-rendu.txt' })).toBeVisible();
  await expect(composer.getByRole('button', { name: 'Envoyer', exact: true })).toBeDisabled();
  await composer.getByRole('button', { name: 'Fermer et enregistrer' }).click();
  await expect(composer.getByRole('status')).toContainText('dès que ses pièces jointes sont envoyées');
  await expect(composer).toBeHidden();

  await mailbox.goTo('Brouillons');
  await mailbox.openConversation('Avec le compte rendu');
  await expect(mailbox.reader).toContainText('compte-rendu.txt');
  if (isMobile) {
    return;
  }
  // A picture pasted in the text is attached.
  await mailbox.reader.getByRole('button', { name: 'Reprendre le brouillon' }).click();
  await composer.getByPlaceholder('Votre message…').evaluate((body) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' }));
    body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(composer.getByRole('list', { name: 'Pièces jointes' })).toContainText('image.png');
});

test('a pasted list of addresses becomes one recipient each', async ({ mailbox }) => {
  const composer = await newMessage(mailbox);
  const to = composer.getByRole('combobox', { name: 'À' });
  await to.evaluate((input) => {
    const data = new DataTransfer();
    data.setData('text/plain', 'ana@exemple.test\nbruno@exemple.test  claire@exemple.test;');
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  for (const address of ['ana@exemple.test', 'bruno@exemple.test', 'claire@exemple.test']) {
    await expect(composer.getByTitle(address, { exact: true })).toBeVisible();
  }
  await expect(to).toHaveValue('');
});

test('suggestions put names and addresses starting with what is typed first, the most written with first', async ({
  mailbox,
}) => {
  const composer = await newMessage(mailbox);
  const to = composer.getByRole('combobox', { name: 'À' });
  await to.fill('la');
  const names = composer.getByRole('listbox').getByRole('option');
  // Camille Laurent: written with the most, and her name starts with it.
  await expect(names.first()).toContainText('Camille Laurent');
  // The Blancs only have it inside their name: after everyone whose name or address starts with it.
  const all = await names.allInnerTexts();
  const starting = all.filter((text) => /(^|[\s.@])la/i.test(text)).map((text) => all.indexOf(text));
  const inside = all.filter((text) => text.includes('Blanc')).map((text) => all.indexOf(text));
  expect(inside.length).toBeGreaterThan(0);
  expect(Math.min(...inside)).toBeGreaterThan(Math.max(...starting));
});

test('the composer is named after its subject, and closing it gives the focus back to what opened it', async ({
  mailbox,
  page,
  isMobile,
}) => {
  await mailbox.openConversation(TEAM_MEETING);
  const reply = mailbox.reader.getByRole('button', { name: /^Répondre à/ });
  await reply.click();
  const composer = page.getByRole('dialog', { name: `Re: ${TEAM_MEETING}` });
  await expect(composer).toBeVisible();
  // On small screens it covers the page, which is out of reach meanwhile.
  if (isMobile) {
    await expect(composer).toHaveAttribute('aria-modal', 'true');
    await expect(page.locator('main')).toHaveAttribute('inert', '');
  } else {
    await expect(composer).not.toHaveAttribute('aria-modal');
  }
  await composer.getByLabel('Objet').fill('Changement d’horaire');
  const renamed = page.getByRole('dialog', { name: 'Changement d’horaire' });
  await expect(renamed).toBeVisible();
  // Thrown away, the conversation is as it was: its button gets the focus back.
  await renamed.getByRole('button', { name: 'Supprimer le brouillon' }).click();
  await expect(reply).toBeFocused();
  if (isMobile) {
    await expect(page.locator('main')).not.toHaveAttribute('inert');
  }
});

test('an unread conversation says so to screen readers', async ({ mailbox }) => {
  await expect(mailbox.row(TEAM_MEETING).getByRole('button').first()).toHaveAccessibleName(/^Non lu/);
  await mailbox.openConversation(TEAM_MEETING);
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) {
    await back.click();
  }
  await expect(mailbox.row(TEAM_MEETING).getByRole('button').first()).not.toHaveAccessibleName(/Non lu/);
});

test('the composer saves with Ctrl+S and attaches with Ctrl+Shift+A; out of it, the mail’s keys work', async ({
  mailbox,
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'keyboard shortcuts');
  const composer = await newMessage(mailbox);
  await composer.getByLabel('Objet').fill('Enregistré au clavier');
  await composer.getByLabel('Objet').press('Control+s');
  await expect(mailbox.toast).toContainText('Brouillon enregistré');
  await expect(composer).toBeVisible();
  const chooser = page.waitForEvent('filechooser');
  await composer.getByLabel('Objet').press('Control+Shift+A');
  await chooser;

  // A draft open, the focus elsewhere: "?" lists the shortcuts, those of the composer too.
  await mailbox.list.getByRole('heading', { level: 2 }).click();
  await page.keyboard.press('?');
  const shortcuts = page.getByRole('dialog', { name: 'Raccourcis clavier' });
  await expect(shortcuts).toContainText('Enregistrer le brouillon');
});

test('a reply to mail that came through one of one’s addresses, not named in it, goes out from that address', async ({
  mailbox,
  page,
}) => {
  // Another address of the person's, as an admin gives one, then mail that came through it.
  const alias = `${mailbox.person.username}.bureau@amana.test`;
  const { users } = (await api('moi', '/api/admin/directory')).body as { users: { id: string; username: string }[] };
  const me = users.find((u) => u.username === mailbox.person.username);
  if (!me) {
    throw new Error(`No ${mailbox.person.username} in the directory`);
  }
  await api('moi', `/api/admin/aliases/${me.id}`, { method: 'PUT', body: { aliases: [alias] } });
  await deliver(
    mailbox.person.username,
    [
      `Delivered-To: ${alias}`,
      'From: Salon des métiers <annonces@salon-metiers.example>',
      'To: Exposants <exposants@salon-metiers.example>',
      'Subject: Exposants du salon d’été',
      'Message-ID: <salon-ete@fixtures.amana.test>',
      `Date: ${new Date().toUTCString()}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Les inscriptions des exposants sont ouvertes.',
    ].join('\n'),
  );
  // The address is known to the app once it loads again.
  await page.reload();
  await mailbox.openConversation('Exposants du salon d’été');
  await mailbox.reader.getByRole('button', { name: /^Répondre à/ }).click();
  await expect(composerOf(page).getByRole('combobox', { name: 'De' })).toHaveValue(alias);
});

test('a subject, a text and a list row read in their own direction, right to left for Hebrew or Arabic', async ({
  mailbox,
}) => {
  const preview = mailbox.row(TEAM_MEETING).locator('p');
  await expect(preview).toHaveAttribute('dir', 'auto');
  await expect(mailbox.row(TEAM_MEETING).getByText(TEAM_MEETING, { exact: true })).toHaveAttribute('dir', 'auto');
  const composer = await newMessage(mailbox);
  await composer.getByLabel('Objet').fill('שלום');
  await expect(composer.getByLabel('Objet')).toHaveAttribute('dir', 'auto');
  await expect(composer.getByPlaceholder('Votre message…')).toHaveAttribute('dir', 'auto');
  const direction = await composer.getByLabel('Objet').evaluate((input) => getComputedStyle(input).direction);
  expect(direction).toBe('rtl');
});

test('a message is written with formats (bold, lists, links) and its plain text version, or as plain text', async ({
  mailbox,
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'typing with formats');
  const composer = await newMessage(mailbox);
  await composer.getByLabel('Objet').fill('Avec des formats');
  await composer.getByRole('button', { name: 'Mise en forme' }).click();
  const text = composer.getByRole('textbox', { name: 'Texte du message' });
  await expect(text).toBeFocused();
  await composer.getByRole('button', { name: 'Gras' }).click();
  await page.keyboard.type('Important');
  await composer.getByRole('button', { name: 'Gras' }).click();
  await page.keyboard.press('Enter');
  await composer.getByRole('button', { name: 'Liste à puces' }).click();
  await page.keyboard.type('premier point');
  await expect(text.locator('b')).toHaveText('Important');
  await expect(text.locator('ul > li')).toHaveText('premier point');

  // Kept as written, formats included.
  await composer.getByRole('button', { name: 'Fermer et enregistrer' }).click();
  await mailbox.goTo('Brouillons');
  await mailbox.openConversation('Avec des formats');
  await mailbox.reader.getByRole('button', { name: 'Reprendre le brouillon' }).click();
  await expect(text.locator('b')).toHaveText('Important');
  // Back to plain text: the text stays, as its plain version says it.
  await composer.getByRole('button', { name: 'Mise en forme' }).click();
  await expect(composer.getByPlaceholder('Votre message…')).toHaveValue('Important\n- premier point');
});

test('the plain text version of formatted text keeps its lines, lists and links', async ({ page }) => {
  await page.goto('/');
  const module = '/src/richText.ts';
  const plain = await page.evaluate(async (path) => {
    const { htmlToPlain, cleanHtml } = await import(/* @vite-ignore */ path);
    return [
      htmlToPlain(
        'Bonjour<div><br></div><div><b>Ordre</b> du jour :</div><ol><li>maquettes</li><li>planning</li></ol><div>Voir <a href="https://exemple.test/doc">le document</a></div>',
      ),
      cleanHtml(
        '<p style="color:red" onclick="x()">Texte <a href="javascript:alert(1)">piège</a><script>x()</script></p>',
      ),
    ];
  }, module);
  expect(plain[0]).toBe(
    'Bonjour\n\nOrdre du jour :\n1. maquettes\n2. planning\nVoir le document (https://exemple.test/doc)',
  );
  expect(plain[1]).toBe('<p>Texte <a>piège</a></p>');
});

test('new messages can start with formats, a setting', async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Paramètres')).click();
  const settings = page.getByRole('dialog', { name: 'Paramètres' });
  await settings.getByRole('group', { name: 'Nouveaux messages' }).getByText('Mise en forme').click();
  await page.keyboard.press('Escape');
  const composer = await newMessage(mailbox);
  await expect(composer.getByRole('toolbar', { name: 'Mise en forme' })).toBeVisible();
  await expect(composer.getByRole('button', { name: 'Mise en forme' })).toHaveAttribute('aria-pressed', 'true');
});

test('a blind copy is sent, kept in Sent, and a reply to all of it keeps it blind', async ({ mailbox }) => {
  // Between the worker's own accounts: no one else's mailbox gets test mail, and none of it
  // comes back to the person's own.
  const [colleague, other, copy] = await Promise.all([
    delegatedColleague(mailbox.person),
    ensurePerson(`${mailbox.person.username}-other`, 'Autre'),
    ensurePerson(`${mailbox.person.username}-copy`, 'Copie Cachée'),
  ]);
  const composer = await newMessage(mailbox);
  await composer.getByRole('combobox', { name: 'À' }).fill(`${colleague.email}, ${other.email},`);
  await composer.getByRole('button', { name: 'Ajouter des destinataires en Cci' }).click();
  const bcc = composer.getByRole('combobox', { name: 'Cci' });
  await expect(bcc).toBeFocused();
  await bcc.fill(copy.email);
  await composer.getByLabel('Objet').fill('Avec copie cachée');
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(composer).toBeHidden();

  await mailbox.goTo('Envoyés');
  await mailbox.openConversation('Avec copie cachée');
  await expect(mailbox.reader).toContainText(`Cci : ${copy.username}`);
  await mailbox.reader.getByRole('button', { name: 'Répondre à tous' }).first().click();
  await expect(composer.getByRole('combobox', { name: 'Cci' })).toBeVisible();
  await expect(composer.getByTitle(copy.email)).toBeVisible();
});
