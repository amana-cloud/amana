import type { Page } from '@playwright/test';
import {
  api,
  cleanUp,
  deliver,
  deliverAll,
  expect,
  keywordsOf,
  PREFIX,
  setStorageLimit,
  signedIn,
  signIn,
  test,
} from './stack';

test.afterAll(() => cleanUp(['moi', 'camille']));

test('signs in through the identity provider and shows the seeded mail', async ({ page }) => {
  await signIn(page, 'moi');
  const list = page.getByRole('region', { name: 'Conversations' });
  await expect(list.getByText('Bienvenue sur Amana', { exact: true })).toBeVisible();
});

test('a message sent by one user reaches another, live', async ({ browser }) => {
  const subject = `${PREFIX} ${Date.now()}`;
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);

  await moi.getByRole('button', { name: 'Nouveau message' }).click();
  const composer = moi.getByRole('dialog', { name: 'Nouveau message' });
  await composer.getByRole('combobox', { name: 'À' }).fill('camille@amana.test');
  await composer.getByRole('combobox', { name: 'À' }).press('Enter');
  await composer.getByLabel('Objet').fill(subject);
  await composer.getByPlaceholder('Votre message…').fill('Envoyé par un test de bout en bout.');
  await composer.getByRole('button', { name: 'Envoyer' }).click();

  // No reload: the push from the mail server brings it in.
  const inbox = camille.getByRole('region', { name: 'Conversations' });
  await expect(inbox.getByText(subject, { exact: true })).toBeVisible({ timeout: 15_000 });
});

test('a member of a group writes as its shared mailbox', async ({ browser }) => {
  const subject = `${PREFIX} direction ${Date.now()}`;
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);

  await moi.getByRole('button', { name: 'Nouveau message' }).click();
  const composer = moi.getByRole('dialog', { name: 'Nouveau message' });
  // Their own address unless they choose another (moi is in "direction": issuerd/provision.yaml).
  const from = composer.getByRole('combobox', { name: 'De' });
  await expect(from).toHaveValue('moi@amana.test');
  await from.selectOption('direction@amana.test');
  await composer.getByRole('combobox', { name: 'À' }).fill('camille@amana.test');
  await composer.getByRole('combobox', { name: 'À' }).press('Enter');
  await composer.getByLabel('Objet').fill(subject);
  await composer.getByPlaceholder('Votre message…').fill('Envoyé au nom de la direction.');
  await composer.getByRole('button', { name: 'Envoyer' }).click();

  const inbox = camille.getByRole('region', { name: 'Conversations' });
  await inbox.getByText(subject, { exact: true }).click({ timeout: 15_000 });
  await expect(camille.getByRole('region', { name: 'Lecture' })).toContainText('<direction@amana.test>');
  // Named after the group, not after the member who wrote.
  await expect(camille.getByRole('region', { name: 'Lecture' })).toContainText('Direction');
});

test('a reply to mail sent to a shared mailbox goes out as that mailbox', async ({ page }) => {
  const subject = `${PREFIX} pour la direction ${Date.now()}`;
  await deliver(
    'moi',
    [
      'From: Client <client@example.com>',
      'To: direction@amana.test',
      `Subject: ${subject}`,
      `Message-ID: <direction-${Date.now()}@example.com>`,
      '',
      'Une question pour la direction.',
    ].join('\n'),
  );
  await signIn(page, 'moi');
  await page.getByRole('region', { name: 'Conversations' }).getByText(subject, { exact: true }).click();
  await page.getByRole('button', { name: /^Répondre à Client/ }).click();
  const composer = page.getByRole('dialog', { name: 'Nouveau message' });
  await expect(composer.getByRole('combobox', { name: 'De' })).toHaveValue('direction@amana.test');
});

test('a member opens the shared mailbox, reads what it received and answers as it', async ({ browser }) => {
  const subject = `${PREFIX} à la direction ${Date.now()}`;
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);

  // camille is not in "direction": she writes to it like anyone outside.
  await camille.getByRole('button', { name: 'Nouveau message' }).click();
  const outgoing = camille.getByRole('dialog', { name: 'Nouveau message' });
  await outgoing.getByRole('combobox', { name: 'À' }).fill('direction@amana.test');
  await outgoing.getByRole('combobox', { name: 'À' }).press('Enter');
  await outgoing.getByLabel('Objet').fill(subject);
  await outgoing.getByPlaceholder('Votre message…').fill('Une question pour la direction.');
  await outgoing.getByRole('button', { name: 'Envoyer' }).click();

  const mailboxes = moi.getByRole('navigation', { name: 'Boîtes' });
  await mailboxes.getByRole('button', { name: 'Direction' }).click();
  await expect(mailboxes.getByRole('button', { name: 'Direction' })).toHaveAttribute('aria-current', 'true');
  const list = moi.getByRole('region', { name: 'Conversations' });
  await list.getByText(subject, { exact: true }).click({ timeout: 15_000 });

  // Written from the shared mailbox: it is the only sender, and the reply lands in its Sent.
  await moi.getByRole('button', { name: /^Répondre à Camille/ }).click();
  const reply = moi.getByRole('dialog', { name: 'Nouveau message' });
  await expect(reply.getByRole('combobox', { name: 'De' })).toHaveCount(0);
  await reply.getByRole('button', { name: 'Envoyer' }).click();
  await moi.getByRole('button', { name: 'Envoyés' }).click();
  // Listed by conversation, under its first subject, with both messages.
  await expect(list.getByRole('button', { name: subject })).toContainText('À : Camille Laurent');

  // Back in their own mailbox, which never received it.
  await mailboxes.getByRole('button', { name: 'Ma boîte' }).click();
  await expect(list.getByText(subject, { exact: true })).toHaveCount(0);
});

/** A 1×1 red PNG: the inline image of the HTML message below. */
const RED_PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

test('an HTML message shows with its inline image, which is not listed as an attachment', async ({ page }) => {
  const subject = `${PREFIX} HTML ${Date.now()}`;
  await deliver(
    'moi',
    `From: Banque Horizon <notifications@banque-horizon.exemple>
To: moi@amana.test
Subject: ${subject}
Date: ${new Date().toUTCString()}
Message-ID: <${Date.now()}@banque-horizon.exemple>
MIME-Version: 1.0
Content-Type: multipart/related; boundary="related"

--related
Content-Type: text/html; charset=utf-8

<html><body><h1>Relevé disponible</h1><p><img src="cid:logo@banque" alt="Logo" width="20" height="20"></p></body></html>
--related
Content-Type: image/png; name="logo.png"
Content-Transfer-Encoding: base64
Content-ID: <logo@banque>
Content-Disposition: inline; filename="logo.png"

${RED_PIXEL}
--related--
`,
  );

  await signIn(page, 'moi');
  await page.getByRole('region', { name: 'Conversations' }).getByText(subject, { exact: true }).click();
  const reader = page.getByRole('region', { name: 'Lecture' });
  const frame = reader.frameLocator('iframe');
  await expect(frame.getByRole('heading', { name: 'Relevé disponible' })).toBeVisible();
  const logo = frame.getByRole('img', { name: 'Logo' });
  await expect(logo).toHaveAttribute('src', /^blob:/);
  await expect.poll(() => logo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  await expect(reader).not.toContainText('logo.png');
});

test('the server finds words deep in a message, and opening it shows the whole text', async ({ page }) => {
  const subject = `${PREFIX} long ${Date.now()}`;
  // Past the 256 characters of the preview the list holds: only the server's search sees it.
  const filler = 'Une phrase de remplissage pour éloigner le mot cherché du début du message. '.repeat(6);
  await deliver(
    'moi',
    `From: Thomas Petit <thomas@exemple.fr>
To: moi@amana.test
Subject: ${subject}
Date: ${new Date().toUTCString()}
Message-ID: <${Date.now()}@exemple.fr>
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8
Content-Transfer-Encoding: 8bit

Bonjour,

${filler}

Le mot de passe du coffre est quokkadrome.

Thomas
`,
  );

  await signIn(page, 'moi');
  const list = page.getByRole('region', { name: 'Conversations' });
  await list.getByRole('searchbox').fill('quokkadrome');
  await expect(list.getByText(subject, { exact: true })).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(1);

  await list.getByText(subject, { exact: true }).click();
  await expect(page.getByRole('region', { name: 'Lecture' })).toContainText(
    'Le mot de passe du coffre est quokkadrome.',
  );
});

test('a newsletter received unsorted is sorted into its tab, and the sort is kept on the server', async ({ page }) => {
  const subject = `${PREFIX} lettre ${Date.now()}`;
  // Imported: no sorting on delivery, the app sorts it.
  const id = await deliver(
    'moi',
    `From: La Lettre du jeudi <lettre@journal.exemple>
To: moi@amana.test
Subject: ${subject}
Date: ${new Date().toUTCString()}
Message-ID: <${Date.now()}@journal.exemple>
List-Unsubscribe: <mailto:desinscription@journal.exemple>
MIME-Version: 1.0
Content-Type: text/plain; charset=utf-8

Au sommaire cette semaine.
`,
  );

  await signIn(page, 'moi');
  const list = page.getByRole('region', { name: 'Conversations' });
  await list.getByRole('tab', { name: /^Newsletters/ }).click();
  await expect(list.getByText(subject, { exact: true })).toBeVisible();
  await expect.poll(() => keywordsOf('moi', id)).toMatchObject({ $newsletters: true, '$amana-sorted': true });
});

test('the inbox loads older conversations by pages as the reader scrolls down', async ({ page }) => {
  // More than a page (50 conversations) on top of the seeded mail.
  const subjects = Array.from({ length: 55 }, (_, i) => `${PREFIX} page ${Date.now()} ${i}`);
  await deliverAll(
    'moi',
    subjects.map(
      (subject, i) => `From: Camille <camille@amana.test>
To: moi@amana.test
Subject: ${subject}
Date: ${new Date().toUTCString()}
Message-ID: <page-${Date.now()}-${i}@amana.test>

Message ${i}.
`,
    ),
  );

  await signIn(page, 'moi');
  const list = page.getByRole('region', { name: 'Conversations' });
  await expect(list.getByText(subjects[54], { exact: true })).toBeVisible();
  // The oldest one is past the first page: it shows once the end of the list is reached.
  await expect(async () => {
    await list.getByRole('list').evaluate((ul) => ul.parentElement?.scrollTo({ top: ul.scrollHeight }));
    await expect(list.getByText(subjects[0], { exact: true })).toBeVisible({ timeout: 1000 });
  }).toPass();
});

/** Opens the account panel of the signed-in user. */
async function openAccount(page: Page, address: string) {
  await page
    .getByRole('complementary')
    .getByRole('button', { name: new RegExp(address) })
    .click();
  const panel = page.getByRole('dialog', { name: 'Compte' });
  await expect(panel).toBeVisible();
  return panel;
}

test('the account panel shows the role and shared mailboxes from the stack', async ({ browser }) => {
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);

  // moi: amana-admin, in the "direction" group (issuerd/provision.yaml).
  const moiPanel = await openAccount(moi, 'moi@amana.test');
  await expect(moiPanel).toContainText('Admin');
  await expect(moiPanel.getByRole('region', { name: 'Boîtes partagées' })).toContainText('direction@amana.test');

  // camille: no role, in the "support" group.
  const camillePanel = await openAccount(camille, 'camille@amana.test');
  await expect(camillePanel.getByRole('region', { name: 'Boîtes partagées' })).toContainText('support@amana.test');
  await expect(camillePanel).not.toContainText('Admin');
});

test('the account panel shows the storage limit set on the mail server', async ({ page }) => {
  const limit = 5 * 1024 ** 3;
  await setStorageLimit('moi', limit);
  try {
    await signIn(page, 'moi');
    const panel = await openAccount(page, 'moi@amana.test');
    await expect(panel.getByRole('meter', { name: 'Stockage' })).toHaveAttribute('max', String(limit));
    await expect(panel).toContainText('sur 5 Go');
  } finally {
    await setStorageLimit('moi', null);
  }
});

test('signing out goes back to sign-in, and stays signed out', async ({ page }) => {
  await signIn(page, 'moi');
  const panel = await openAccount(page, 'moi@amana.test');
  await panel.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
  // The provider's session ended too: signing in again asks for the password.
  await page.getByRole('button', { name: 'Se connecter' }).click();
  await expect(page.getByRole('textbox', { name: 'Mot de passe' })).toBeVisible();
});

test('the backend lists the organization for an admin, and for no one else', async ({ page }) => {
  // The app's server must be up: the API is reached through it.
  await page.goto('/');
  expect((await api(null, '/api/admin/directory')).status).toBe(401);
  expect((await api('camille', '/api/admin/directory')).status).toBe(403);

  const { status, body } = await api('moi', '/api/admin/directory');
  expect(status).toBe(200);
  const { users, groups } = body as { users: { username: string; groups: string[] }[]; groups: unknown[] };
  expect(users).toContainEqual(expect.objectContaining({ username: 'moi', groups: ['direction'] }));
  expect(groups).toContainEqual(
    expect.objectContaining({ name: 'support', address: 'support@amana.test', members: 2 }),
  );
});

test('the administration lists the organization for an admin, and is not offered to others', async ({ browser }) => {
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);

  const camillePanel = await openAccount(camille, 'camille@amana.test');
  await expect(camillePanel).toContainText('support@amana.test');
  await expect(camillePanel.getByRole('button', { name: /^Administration/ })).toHaveCount(0);

  const moiPanel = await openAccount(moi, 'moi@amana.test');
  await moiPanel.getByRole('button', { name: /^Administration/ }).click();
  await expect(moi.getByRole('row', { name: /Camille Laurent/ })).toContainText('support');
  await moi.getByRole('button', { name: /Groupes/ }).click();
  await expect(moi.getByRole('row', { name: /direction/ })).toContainText('direction@amana.test');
});
