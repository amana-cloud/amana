import type { Page } from '@playwright/test';
import {
  acceptsMail,
  addressesIn,
  api,
  arrived,
  autoReply,
  cleanUp,
  countOf,
  deliver,
  deliverAll,
  expect,
  fileAlsoIn,
  heldSubmissions,
  inboxUnread,
  keywordsOf,
  mailAccounts,
  mailStatus,
  moveTo,
  PREFIX,
  removeGroup,
  removeUser,
  rolesOf,
  setAttribute,
  setStorageLimit,
  signedIn,
  signIn,
  test,
  token,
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
  const composer = moi.getByRole('dialog').filter({ has: moi.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await composer.getByRole('combobox', { name: 'À' }).fill('camille@amana.test');
  await composer.getByRole('combobox', { name: 'À' }).press('Enter');
  await composer.getByLabel('Objet').fill(subject);
  await composer.getByPlaceholder('Votre message…').fill('Envoyé par un test de bout en bout.');
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();

  // No reload: the push from the mail server brings it in.
  const inbox = camille.getByRole('region', { name: 'Conversations' });
  await expect(inbox.getByText(subject, { exact: true })).toBeVisible({ timeout: 15_000 });
});

test('a message over the hour’s sending limit comes back to the editor, saying why', async ({ page }) => {
  const subject = `${PREFIX} ${Date.now()}`;
  await signIn(page, 'moi');
  // The mail server's refusal once an account has sent its messages for the hour (SEND_LIMIT), as
  // it answers: the draft is saved for real, the sending refused here without anything going out.
  await page.route('**/jmap/', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: [string, unknown, string][] };
    const submission = body.methodCalls.find(([name]) => name === 'EmailSubmission/set');
    if (!submission) {
      return route.continue();
    }
    const calls = body.methodCalls.filter((call) => call !== submission);
    const response = await route.fetch({ postData: JSON.stringify({ ...body, methodCalls: calls }) });
    const json = await response.json();
    const refusal = {
      type: 'forbiddenMailFrom',
      description: 'Server rejected MAIL-FROM: 452 4.4.5 Rate limit exceeded, try again later.',
    };
    json.methodResponses.push(['EmailSubmission/set', { notCreated: { s: refusal } }, submission[2]]);
    await route.fulfill({ response, json });
  });

  await page.getByRole('button', { name: 'Nouveau message' }).click();
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await composer.getByRole('combobox', { name: 'À' }).fill('moi@amana.test');
  await composer.getByRole('combobox', { name: 'À' }).press('Enter');
  await composer.getByLabel('Objet').fill(subject);
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();

  await expect(page.getByRole('status').last()).toHaveText(
    'Vous avez envoyé autant de messages que permis pour l’heure : réessayez plus tard, le message est de retour dans l’éditeur',
  );
  await expect(composer).toHaveCount(1);
  await expect(composer.getByLabel('Objet')).toHaveValue(subject);
});

test('a member of a group writes as its shared mailbox', async ({ browser }) => {
  const subject = `${PREFIX} direction ${Date.now()}`;
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);

  await moi.getByRole('button', { name: 'Nouveau message' }).click();
  const composer = moi.getByRole('dialog').filter({ has: moi.getByRole('button', { name: 'Fermer et enregistrer' }) });
  // Their own address unless they choose another (moi is in "direction": config/issuerd/provision.yaml).
  const from = composer.getByRole('combobox', { name: 'De' });
  await expect(from).toHaveValue('moi@amana.test');
  await from.selectOption('direction@amana.test');
  await composer.getByRole('combobox', { name: 'À' }).fill('camille@amana.test');
  await composer.getByRole('combobox', { name: 'À' }).press('Enter');
  await composer.getByLabel('Objet').fill(subject);
  await composer.getByPlaceholder('Votre message…').fill('Envoyé au nom de la direction.');
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();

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
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await expect(composer.getByRole('combobox', { name: 'De' })).toHaveValue('direction@amana.test');
});

test('a reply goes where the sender asked replies to go (Reply-To)', async ({ page }) => {
  const subject = `${PREFIX} réponse ailleurs ${Date.now()}`;
  await deliver(
    'moi',
    [
      'From: Lettre <envoi@example.com>',
      'Reply-To: Service lecteurs <lecteurs@example.com>',
      'To: moi@amana.test',
      `Subject: ${subject}`,
      `Message-ID: <reply-to-${Date.now()}@example.com>`,
      '',
      'Répondez à ce message pour nous écrire.',
    ].join('\n'),
  );
  await signIn(page, 'moi');
  await page.getByRole('region', { name: 'Conversations' }).getByText(subject, { exact: true }).click();
  await page.getByRole('button', { name: /^Répondre à Lettre/ }).click();
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  // The recipients' chips, each with its button to take it out.
  await expect(composer.getByRole('button', { name: /Service lecteurs/ })).toBeVisible();
  await expect(composer.getByRole('button', { name: /Lettre/ })).toHaveCount(0);
});

test('a member opens the shared mailbox, reads what it received and answers as it', async ({ browser }) => {
  const subject = `${PREFIX} à la direction ${Date.now()}`;
  const [moi, camille] = await Promise.all([signedIn(browser, 'moi'), signedIn(browser, 'camille')]);

  // camille is not in "direction": she writes to it like anyone outside.
  await camille.getByRole('button', { name: 'Nouveau message' }).click();
  const outgoing = camille
    .getByRole('dialog')
    .filter({ has: camille.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await outgoing.getByRole('combobox', { name: 'À' }).fill('direction@amana.test');
  await outgoing.getByRole('combobox', { name: 'À' }).press('Enter');
  await outgoing.getByLabel('Objet').fill(subject);
  await outgoing.getByPlaceholder('Votre message…').fill('Une question pour la direction.');
  await outgoing.getByRole('button', { name: 'Envoyer', exact: true }).click();

  const mailboxes = moi.getByRole('navigation', { name: 'Boîtes' });
  await mailboxes.getByRole('button', { name: 'Direction' }).click();
  await expect(mailboxes.getByRole('button', { name: 'Direction' })).toHaveAttribute('aria-current', 'true');
  const list = moi.getByRole('region', { name: 'Conversations' });
  await list.getByText(subject, { exact: true }).click({ timeout: 15_000 });

  // Written from the shared mailbox: it is the only sender, and the reply lands in its Sent.
  await moi.getByRole('button', { name: /^Répondre à Camille/ }).click();
  const reply = moi.getByRole('dialog').filter({ has: moi.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await expect(reply.getByRole('combobox', { name: 'De' })).toHaveCount(0);
  await reply.getByRole('button', { name: 'Envoyer', exact: true }).click();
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
    `From: Banque Horizon <notifications@banque-horizon.example>
To: moi@amana.test
Subject: ${subject}
Date: ${new Date().toUTCString()}
Message-ID: <${Date.now()}@banque-horizon.example>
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
    `From: Thomas Petit <thomas@example.org>
To: moi@amana.test
Subject: ${subject}
Date: ${new Date().toUTCString()}
Message-ID: <${Date.now()}@example.org>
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
  await page.getByRole('searchbox').fill('quokkadrome');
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
    `From: La Lettre du jeudi <lettre@journal.example>
To: moi@amana.test
Subject: ${subject}
Date: ${new Date().toUTCString()}
Message-ID: <${Date.now()}@journal.example>
List-Unsubscribe: <mailto:desinscription@journal.example>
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

test('a message another client moves back into the inbox shows there, though it was never loaded', async ({ page }) => {
  const subject = `${PREFIX} Moved back ${Date.now()}`;
  const id = await deliver(
    'moi',
    `From: Alix <alix@example.com>\nTo: moi@amana.test\nSubject: ${subject}\nMessage-ID: <moved-${Date.now()}@amana.test>\n\nFiled away, then back.\n`,
  );
  await moveTo('moi', id, 'archive');
  await signIn(page, 'moi');
  const list = page.getByRole('region', { name: 'Conversations' });
  await expect(list.getByText('Bienvenue sur Amana', { exact: true })).toBeVisible();
  await expect(list.getByText(subject)).toHaveCount(0);

  await moveTo('moi', id, 'inbox');
  await expect(list.getByText(subject)).toBeVisible();
});

test('with "Group by conversation" off, each message of a conversation is a row, read and archived alone', async ({
  page,
}) => {
  const stamp = Date.now();
  const subject = `${PREFIX} Par message ${stamp}`;
  const [first, second] = await deliverAll('moi', [
    `From: Alix <alix@example.com>\nTo: moi@amana.test\nSubject: ${subject}\nMessage-ID: <first-${stamp}@example.com>\n\nLe premier.\n`,
    `From: Alix <alix@example.com>\nTo: moi@amana.test\nSubject: Re: ${subject}\nMessage-ID: <second-${stamp}@example.com>\nIn-Reply-To: <first-${stamp}@example.com>\nReferences: <first-${stamp}@example.com>\n\nLe second.\n`,
  ]);
  await page.addInitScript(() => localStorage.setItem('amana-settings', JSON.stringify({ conversations: false })));
  await signIn(page, 'moi');

  const list = page.getByRole('region', { name: 'Messages' });
  const rows = list.getByRole('listitem').filter({ hasText: subject });
  await expect(rows).toHaveCount(2);

  // The newest, opened: read alone.
  await rows.first().getByRole('button').first().click();
  await expect(page.getByRole('region', { name: 'Lecture' })).toContainText('Le second.');
  await expect.poll(async () => (await keywordsOf('moi', second)).$seen ?? false).toBe(true);
  expect((await keywordsOf('moi', first)).$seen ?? false).toBe(false);

  // Archived alone: the first stays in the inbox.
  await page.getByRole('region', { name: 'Lecture' }).getByTitle('Archiver (E)').click();
  await expect(rows).toHaveCount(1);
  await expect.poll(() => rolesOf('moi', second)).toEqual(['archive']);
  expect(await rolesOf('moi', first)).toEqual(['inbox']);
});

test('reading a message filed in two places by a mail client leaves it in both', async ({ page }) => {
  const subject = `${PREFIX} two places ${Date.now()}`;
  const id = await deliver(
    'moi',
    `From: Camille <camille@amana.test>
To: moi@amana.test
Subject: ${subject}
Date: ${new Date().toUTCString()}
Message-ID: <two-places-${Date.now()}@amana.test>

Classé deux fois.
`,
  );
  await fileAlsoIn('moi', id, 'archive');
  expect(await rolesOf('moi', id)).toEqual(['archive', 'inbox']);

  await signIn(page, 'moi');
  await page.getByRole('region', { name: 'Conversations' }).getByText(subject, { exact: true }).click();
  await expect.poll(() => keywordsOf('moi', id)).toMatchObject({ $seen: true });
  expect(await rolesOf('moi', id)).toEqual(['archive', 'inbox']);
});

test('a long message shows to its end, past the first 256 KB', async ({ page }) => {
  const subject = `${PREFIX} long ${Date.now()}`;
  const line = 'Une ligne de texte pour allonger le message jusqu’au-delà de la limite.';
  await deliver(
    'moi',
    `From: Camille <camille@amana.test>
To: moi@amana.test
Subject: ${subject}
Date: ${new Date().toUTCString()}
Message-ID: <long-${Date.now()}@amana.test>
Content-Type: text/plain; charset=utf-8

${Array.from({ length: 4000 }, () => line).join('\n')}
Fin du long message.
`,
  );
  await signIn(page, 'moi');
  await page.getByRole('region', { name: 'Conversations' }).getByText(subject, { exact: true }).click();
  await expect(page.getByRole('region', { name: 'Lecture' })).toContainText('Fin du long message.');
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

test('a list page asked before the mailbox started over is dropped, even once the new one is asked', async ({
  page,
}) => {
  const stamp = Date.now();
  const staleWord = `perime${stamp}`;
  const stale = `${PREFIX} ancienne page ${staleWord}`;
  const word = `introuvable${stamp}`;
  await deliver(
    'moi',
    `From: Camille <camille@amana.test>
To: moi@amana.test
Subject: ${stale}
Date: ${new Date().toUTCString()}
Message-ID: <stale-${stamp}@amana.test>

Ne correspond pas à la recherche.
`,
  );
  await signIn(page, 'moi');

  // The search's first page, held. The first one answers with a message that doesn't match, as the
  // mail server could have before it started over: shown, it would show as a result. It is the
  // server's own answer to a search for that message, its conversation included.
  type Call = [string, { filter?: unknown; position?: number; calculateTotal?: boolean }, string];
  const held: (() => Promise<void>)[] = [];
  let restart = false;
  await page.route('**/jmap/', async (route) => {
    const body = route.request().postDataJSON() as { methodCalls: Call[] };
    if (restart && body.methodCalls.some(([name]) => name === 'Email/changes')) {
      // The server can't tell what changed: the mailbox starts over, its lists with it. Once.
      restart = false;
      const response = await route.fetch();
      const json = await response.json();
      json.methodResponses = json.methodResponses.map((answer: [string, unknown, string]) =>
        answer[0] === 'Email/changes' ? ['error', { type: 'cannotCalculateChanges' }, answer[2]] : answer,
      );
      return route.fulfill({ response, json });
    }
    const [name, args] = body.methodCalls[0];
    const searchPage = name === 'Email/query' && !args.calculateTotal && JSON.stringify(args.filter).includes(word);
    if (!searchPage) {
      return route.continue();
    }
    const first = held.length === 0;
    const response = await route.fetch(
      first ? { postData: (route.request().postData() ?? '').replaceAll(word, staleWord) } : undefined,
    );
    const json = await response.json();
    held.push(() => route.fulfill({ response, json }));
  });

  const list = page.getByRole('region', { name: 'Conversations' });
  await page.getByRole('searchbox').fill(word);
  await expect.poll(() => held.length).toBe(1);

  // New mail while the page is asked: the reload finds the mailbox started over.
  restart = true;
  await deliver(
    'moi',
    `From: Camille <camille@amana.test>
To: moi@amana.test
Subject: ${PREFIX} relance ${stamp}
Date: ${new Date().toUTCString()}
Message-ID: <restart-${stamp}@amana.test>

Une nouvelle.
`,
  );
  await expect.poll(() => held.length, { timeout: 15_000 }).toBe(2);

  // The old page comes back whole while the new one is still asked, then the new one.
  await held[0]();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
  await held[1]();
  await expect(list).toContainText(`Aucun résultat pour « ${word} »`);
  await expect(list.getByText(stale, { exact: true })).toHaveCount(0);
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

  // moi: amana-admin, in the "direction" group (config/issuerd/provision.yaml).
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

test('signs in through the sync service: the browser keeps a session token, never the provider tokens', async ({
  page,
}) => {
  await signIn(page, 'moi');
  const stored = await page.evaluate(() => ({
    session: JSON.parse(localStorage.getItem('amana-session') ?? 'null'),
    provider: localStorage.getItem('amana-oidc'),
  }));
  expect(stored.provider).toBeNull();
  expect(stored.session?.through).toBe('/api/auth');
  // Opaque: 43 characters of base64url, not a JWT the provider signed.
  expect(stored.session?.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  // Through the sync service, it opens the mail as the provider's token did.
  const session = await page.request.get('/jmap/session', {
    headers: { authorization: `Bearer ${stored.session.token}` },
  });
  expect(session.status()).toBe(200);
});

test('signing out goes back to sign-in, and stays signed out', async ({ page }) => {
  await signIn(page, 'moi');
  const panel = await openAccount(page, 'moi@amana.test');
  // Signed out at once, then through the provider's logout and back: the reload waits for that.
  const app = new URL(page.url()).origin;
  const back = page.waitForEvent(
    'framenavigated',
    (frame) => frame === page.mainFrame() && new URL(frame.url()).origin === app,
  );
  await panel.getByRole('button', { name: 'Se déconnecter' }).click();
  await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
  await back;
  await page.waitForLoadState();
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
  const { users, groups } = body as Directory;
  const direction = groups.find((g) => g.name === 'direction');
  expect(users).toContainEqual(expect.objectContaining({ username: 'moi', groups: [direction?.id] }));
  expect(groups).toContainEqual(
    expect.objectContaining({ name: 'support', address: 'support@amana.test', members: 2 }),
  );

  // Changes too: only for an admin, and checked before reaching the identity provider.
  const person = { username: 'e2e-refused', password: 'Bienvenue-2026' };
  expect((await api(null, '/api/admin/users', { method: 'POST', body: person })).status).toBe(401);
  expect((await api('camille', '/api/admin/users', { method: 'POST', body: person })).status).toBe(403);
  const camille = users.find((u) => u.username === 'camille');
  const disable = { method: 'PATCH', body: { enabled: false } };
  expect((await api('camille', `/api/admin/users/${camille?.id}`, disable)).status).toBe(403);
  const taken = await api('moi', '/api/admin/users', { method: 'POST', body: { ...person, username: 'camille' } });
  expect(taken.status).toBe(409);
  const moi = users.find((u) => u.username === 'moi');
  expect((await api('moi', `/api/admin/users/${moi?.id}`, disable)).status).toBe(409);
});

interface Directory {
  users: { id: string; username: string; enabled: boolean; groups: string[] }[];
  groups: { id: string; name: string }[];
}

test('an admin adds a person, who gets a mailbox, then manages their groups and access', async ({ browser }) => {
  const username = 'e2e-nina';
  await removeUser(username);
  try {
    const moi = await signedIn(browser, 'moi');
    const panel = await openAccount(moi, 'moi@amana.test');
    await panel.getByRole('button', { name: /^Administration/ }).click();

    await moi.getByRole('button', { name: 'Ajouter une personne' }).click();
    const create = moi.getByRole('dialog', { name: 'Ajouter une personne' });
    await create.getByRole('textbox', { name: 'Prénom' }).fill('Nina');
    await create.getByRole('textbox', { name: 'Nom', exact: true }).fill('Roy');
    await expect(create.getByRole('textbox', { name: 'Identifiant' })).toHaveValue('nina.roy');
    await create.getByRole('textbox', { name: 'Identifiant' }).fill(username);
    await expect(create).toContainText(`Son adresse sera ${username}@amana.test`);
    await create.getByRole('button', { name: 'Ajouter', exact: true }).click();
    await expect(create.getByRole('status')).toContainText(`${username}@amana.test peut se connecter`);
    await create.getByRole('button', { name: 'Terminé' }).click();

    // The sync follows at once: the person can receive mail before their first sign-in.
    await expect.poll(async () => (await mailAccounts()).map((a) => a.name), { timeout: 20_000 }).toContain(username);

    await moi.getByRole('button', { name: 'Gérer Nina Roy' }).click();
    const manage = moi.getByRole('dialog', { name: 'Gérer Nina Roy' });
    // Applied once the directory has it.
    await manage.getByRole('checkbox', { name: /support/ }).click();
    await expect(manage.getByRole('checkbox', { name: /support/ })).toBeChecked();
    await manage.getByRole('button', { name: 'Désactiver le compte' }).click();
    await expect(manage.getByRole('button', { name: 'Réactiver le compte' })).toBeVisible();
    await manage.getByRole('button', { name: 'Terminé' }).click();
    await expect(moi.getByRole('row', { name: /Nina Roy/ })).toContainText('support');
    await expect(moi.getByRole('row', { name: /Nina Roy/ })).toContainText('Désactivé');

    // As the identity provider now has them.
    const { users, groups } = (await api('moi', '/api/admin/directory')).body as Directory;
    const support = groups.find((g) => g.name === 'support');
    expect(users).toContainEqual(expect.objectContaining({ username, enabled: false, groups: [support?.id] }));
  } finally {
    await removeUser(username);
  }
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

test('an admin adds a group, which gets a shared mailbox, and deletes it; its address stays taken', async ({
  browser,
}) => {
  const name = 'e2e-team';
  await removeGroup(name);
  try {
    const moi = await signedIn(browser, 'moi');
    const panel = await openAccount(moi, 'moi@amana.test');
    await panel.getByRole('button', { name: /^Administration/ }).click();
    await moi.getByRole('button', { name: /Groupes/ }).click();

    const create = async () => {
      await moi.getByRole('button', { name: 'Nouveau groupe' }).click();
      const dialog = moi.getByRole('dialog', { name: 'Nouveau groupe' });
      await dialog.getByRole('textbox', { name: 'Nom du groupe' }).fill(name);
      await expect(dialog).toContainText(`Sa boîte partagée sera ${name}@amana.test`);
      await dialog.getByRole('button', { name: 'Créer' }).click();
      return dialog;
    };
    await create();
    await expect(moi.getByRole('row', { name: new RegExp(name) })).toContainText(`${name}@amana.test`);
    await expect.poll(async () => (await mailAccounts()).map((a) => a.name), { timeout: 20_000 }).toContain(name);

    await moi.getByRole('button', { name: `Supprimer le groupe ${name}` }).click();
    await moi
      .getByRole('dialog', { name: `Supprimer le groupe ${name}` })
      .getByRole('button', { name: 'Supprimer' })
      .click();
    await expect(moi.getByRole('row', { name: new RegExp(name) })).toHaveCount(0);

    // The mail server keeps the mailbox, and its mail: the name cannot come back as a new group.
    const again = await create();
    await expect(again.getByRole('alert')).toContainText('Le serveur de mail garde encore une boîte à cette adresse');
  } finally {
    await removeGroup(name);
  }
});

test('an admin sets and lifts a mailbox storage limit, which the mail server applies', async ({ browser }) => {
  const camille = async () => {
    const { users } = (await api('moi', '/api/admin/directory')).body as {
      users: { username: string; storage: { used: number; limit: number | null } | null }[];
    };
    return users.find((u) => u.username === 'camille')?.storage;
  };
  try {
    const moi = await signedIn(browser, 'moi');
    const panel = await openAccount(moi, 'moi@amana.test');
    await panel.getByRole('button', { name: /^Administration/ }).click();
    await moi.getByRole('button', { name: 'Gérer Camille Laurent' }).click();
    const dialog = moi.getByRole('dialog', { name: 'Gérer Camille Laurent' });
    await dialog
      .getByRole('combobox', { name: 'Limite de stockage de Camille Laurent' })
      .selectOption({ label: '1 Go' });
    await expect(dialog).toContainText('sur 1 Go');
    expect((await camille())?.limit).toBe(1024 ** 3);

    await dialog
      .getByRole('combobox', { name: 'Limite de stockage de Camille Laurent' })
      .selectOption({ label: 'Sans limite' });
    await expect(dialog).toContainText('utilisés');
    expect((await camille())?.limit).toBeNull();
  } finally {
    await setStorageLimit('camille', null);
  }
});

test('an alias an admin gives a shared mailbox receives mail, and stops when removed', async ({ browser }) => {
  const alias = 'e2e-contact@amana.test';
  const support = async () => {
    const { groups } = (await api('moi', '/api/admin/directory')).body as {
      groups: { id: string; name: string; aliases: string[] }[];
    };
    const group = groups.find((g) => g.name === 'support');
    if (!group) {
      throw new Error('No support group');
    }
    return group;
  };
  const before = await support();
  try {
    expect(await acceptsMail(alias)).toBe(false);
    const moi = await signedIn(browser, 'moi');
    await moi.goto('/admin/groups');
    await moi.getByRole('button', { name: 'Gérer support' }).click();
    const dialog = moi.getByRole('dialog', { name: 'Gérer support' });
    await dialog.getByRole('textbox', { name: 'Autre adresse' }).fill('e2e-contact');
    await dialog.getByRole('button', { name: 'Ajouter' }).click();
    await expect(dialog).toContainText(alias);
    expect(await acceptsMail(alias)).toBe(true);

    await dialog.getByRole('button', { name: `Retirer ${alias}` }).click();
    await expect(dialog).not.toContainText(alias);
    expect(await acceptsMail(alias)).toBe(false);
  } finally {
    await api('moi', `/api/admin/aliases/${before.id}`, { method: 'PUT', body: { aliases: before.aliases } });
  }
});

test('an admin adds a domain, whose records are listed and checked, and gives a mailbox an address on it', async ({
  browser,
}) => {
  const name = 'e2e-amana.test';
  const alias = `e2e-hello@${name}`;
  const listing = async () =>
    (await api('moi', '/api/admin/directory')).body as { groups: { id: string; name: string; aliases: string[] }[] };
  const domainsNow = async () =>
    ((await api('moi', '/api/admin/domains')).body as { domains: { id: string; name: string }[] }).domains;
  const support = (await listing()).groups.find((g) => g.name === 'support');
  if (!support) {
    throw new Error('No support group');
  }
  const cleanUp = async () => {
    await api('moi', `/api/admin/aliases/${support.id}`, { method: 'PUT', body: { aliases: support.aliases } });
    const domain = (await domainsNow()).find((d) => d.name === name);
    if (domain) {
      await api('moi', `/api/admin/domains/${domain.id}`, { method: 'DELETE' });
    }
  };
  await cleanUp();
  try {
    const moi = await signedIn(browser, 'moi');
    await moi.goto('/admin/domains');
    await moi.getByRole('button', { name: 'Ajouter un domaine' }).click();
    const create = moi.getByRole('dialog', { name: 'Ajouter un domaine' });
    await create.getByRole('textbox', { name: 'Nom de domaine' }).fill(name);
    await create.getByRole('button', { name: 'Ajouter' }).click();

    // The mail server's records for it, checked against the DNS, where a .test domain is not.
    const page = moi.getByRole('dialog', { name: `Gérer ${name}` });
    const mx = page.getByRole('listitem').filter({ hasText: `MX${name}` });
    await expect(mx).toContainText('10 mail.amana.test.');
    await expect(mx).toContainText('Absent');
    await page.getByRole('button', { name: 'Terminé' }).click();

    await moi.goto(`/admin/groups/${support.id}`);
    const dialog = moi.getByRole('dialog', { name: 'Gérer support' });
    await dialog.getByRole('combobox', { name: 'Domaine de l’adresse' }).selectOption(name);
    await dialog.getByRole('textbox', { name: 'Autre adresse' }).fill('e2e-hello');
    await dialog.getByRole('button', { name: 'Ajouter' }).click();
    await expect(dialog).toContainText(alias);
    expect(await acceptsMail(alias)).toBe(true);

    // In use: it stays.
    const domain = (await domainsNow()).find((d) => d.name === name);
    expect((await api('moi', `/api/admin/domains/${domain?.id}`, { method: 'DELETE' })).status).toBe(409);
  } finally {
    await cleanUp();
  }
  expect((await domainsNow()).map((d) => d.name)).not.toContain(name);
});

test('a disabled person loses their mail at once, signed-in session included, and gets it back when enabled', async ({
  browser,
}) => {
  const { users } = (await api('moi', '/api/admin/directory')).body as { users: { id: string; username: string }[] };
  const hugo = users.find((u) => u.username === 'hugo');
  if (!hugo) {
    throw new Error('No hugo');
  }
  const setEnabled = (enabled: boolean) =>
    api('moi', `/api/admin/users/${hugo.id}`, { method: 'PATCH', body: { enabled } });
  const page = await signedIn(browser, 'hugo');
  const issued = await token('hugo');
  try {
    expect((await setEnabled(false)).status).toBe(204);
    // The token issued before stops working within seconds: the mail server checks the account.
    await expect.poll(() => mailStatus(issued), { timeout: 15_000 }).toBe(403);

    // The app signs out at its next request; signing in again is refused.
    await page.reload();
    await expect(page.getByRole('button', { name: 'Se connecter' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Boîte de réception' })).toHaveCount(0);
  } finally {
    await setEnabled(true);
  }
  await expect.poll(() => mailStatus(issued), { timeout: 15_000 }).toBe(200);
});

test('a person hands their mailbox to a colleague, who opens it from theirs until the access is removed', async ({
  browser,
}) => {
  // Two waits for the sync of up to 30 seconds each, after two sign-ins.
  test.setTimeout(90_000);
  const { users } = (await api('moi', '/api/admin/directory')).body as { users: { id: string; username: string }[] };
  const hugo = users.find((u) => u.username === 'hugo');
  if (!hugo) {
    throw new Error('No hugo');
  }
  const clear = () => api('moi', `/api/admin/users/${hugo.id}/delegates`, { method: 'PUT', body: { delegates: [] } });
  await clear();
  try {
    const hugoPage = await signedIn(browser, 'hugo');
    await hugoPage.getByRole('complementary').getByRole('button', { name: 'Paramètres' }).click();
    const settings = hugoPage.getByRole('dialog', { name: 'Paramètres' });
    await settings.getByRole('combobox', { name: 'Collègue' }).selectOption({ label: 'Camille Laurent' });
    await settings.getByRole('button', { name: 'Donner l’accès' }).click();
    await expect(settings).toContainText('Camille Laurent');

    // The sync shares hugo's folders: camille's session lists his mailbox.
    const camille = await signedIn(browser, 'camille');
    const mailboxes = camille.getByRole('navigation', { name: 'Boîtes' });
    // Counted once the mailboxes are listed (her group's Support always is), not right after the reload.
    const hugoListed = async () => {
      await camille.reload();
      await expect(camille.getByRole('heading', { level: 2, name: 'Boîte de réception' })).toBeVisible();
      await expect(mailboxes.getByRole('button', { name: /Support/ })).toBeVisible();
      return mailboxes.getByRole('button', { name: /Hugo Bernard/ }).count();
    };
    await expect.poll(hugoListed, { timeout: 30_000 }).toBe(1);
    await mailboxes.getByRole('button', { name: /Hugo Bernard/ }).click();
    await expect(camille.getByRole('note')).toContainText('Boîte de Hugo Bernard, qui vous est déléguée');
    await expect(camille.getByRole('heading', { level: 2, name: 'Boîte de réception' })).toBeVisible();

    // Only his mail folders are shared: camille's own calendars still load, his are not asked for.
    await camille.getByRole('button', { name: 'Applications' }).filter({ visible: true }).click();
    await camille.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
    await expect(camille.getByRole('complementary').getByText('Mes calendriers')).toBeVisible();
    await expect(camille.getByText('Les calendriers n’ont pas pu être chargés.')).toBeHidden();
    await camille.getByRole('button', { name: 'Applications' }).filter({ visible: true }).click();
    await camille.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Mail' }).click();

    // Removed by an admin: gone at camille's next load.
    await clear();
    await expect.poll(hugoListed, { timeout: 30_000 }).toBe(0);
  } finally {
    await clear();
  }
});

test('mail filed as personal stays out of reach of a delegate', async ({ browser }) => {
  const subject = `${PREFIX} personnel ${Date.now()}`;
  // In Latin-1, as some senders still write: the export keeps its bytes.
  await deliver(
    'hugo',
    Buffer.from(
      [
        'From: Docteur <cabinet@example.com>',
        'To: hugo@amana.test',
        `Subject: ${subject}`,
        `Message-ID: <personnel-${Date.now()}@example.com>`,
        'Content-Type: text/plain; charset=iso-8859-1',
        'Content-Transfer-Encoding: 8bit',
        '',
        'Votre rendez-vous est confirmé.',
      ].join('\r\n'),
      'latin1',
    ),
  );
  const { users } = (await api('moi', '/api/admin/directory')).body as { users: { id: string; username: string }[] };
  const hugo = users.find((u) => u.username === 'hugo');
  const camille = users.find((u) => u.username === 'camille');
  if (!hugo || !camille) {
    throw new Error('No hugo or camille');
  }
  const delegate = (delegates: { id: string }[]) =>
    api('moi', `/api/admin/users/${hugo.id}/delegates`, { method: 'PUT', body: { delegates } });
  try {
    const page = await signedIn(browser, 'hugo');
    await page.getByRole('region', { name: 'Conversations' }).getByText(subject, { exact: true }).click();
    await page.getByRole('region', { name: 'Lecture' }).getByRole('button', { name: 'Déplacer vers' }).click();
    await page.getByRole('menuitem', { name: 'Personnel' }).click();
    await expect(page.getByRole('region', { name: 'Conversations' }).getByText(subject, { exact: true })).toHaveCount(
      0,
    );

    // Hugo keeps it, as a file: the message whole, as the server holds it.
    await page
      .getByRole('complementary')
      .getByRole('button', { name: /^Personnel/ })
      .click();
    const download = page.waitForEvent('download');
    await page.getByRole('region', { name: 'Conversations' }).getByRole('button', { name: 'Exporter (.mbox)' }).click();
    const file = await (await download).createReadStream();
    const mbox = Buffer.concat(await file.toArray()).toString('latin1');
    expect(mbox).toMatch(/^From MAILER-DAEMON /);
    expect(mbox).toContain(`Subject: ${subject}`);
    expect(mbox).toContain('Votre rendez-vous est confirmé.');

    // Delegated to camille: she sees hugo's mail, never what he filed as personal.
    await delegate([{ id: camille.id }]);
    const seen = async () => {
      const authorization = `Bearer ${await token('camille')}`;
      const session = await (await fetch('http://127.0.0.1:8580/jmap/session', { headers: { authorization } })).json();
      const account = Object.entries(session.accounts as Record<string, { name: string }>).find(
        ([, a]) => a.name === 'hugo@amana.test',
      )?.[0];
      if (!account) {
        return null;
      }
      const response = await fetch('http://127.0.0.1:8580/jmap/', {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({
          using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
          methodCalls: [
            ['Mailbox/get', { accountId: account, properties: ['name'] }, 'm'],
            ['Email/query', { accountId: account, filter: { subject } }, 'q'],
          ],
        }),
      });
      const [[, mailboxes], [, query]] = (await response.json()).methodResponses;
      return { folders: (mailboxes.list as { name: string }[]).map((m) => m.name), found: query.ids.length };
    };
    await expect.poll(seen, { timeout: 30_000 }).toMatchObject({ folders: expect.arrayContaining(['Inbox']) });
    const view = await seen();
    expect(view?.folders).not.toContain('Personnel');
    expect(view?.found).toBe(0);
  } finally {
    await delegate([]);
  }
});

test('a person leaves: cut off, handed to a successor with an automatic reply, then purged after the date', async ({
  browser,
}) => {
  const username = 'e2e-depart';
  await removeUser(username);
  try {
    const created = await api('moi', '/api/admin/users', {
      method: 'POST',
      body: { username, firstName: 'Paul', lastName: 'Départ', password: 'Bienvenue-2026' },
    });
    expect(created.status).toBe(201);
    const { id } = created.body as { id: string };
    await expect.poll(async () => (await mailAccounts()).map((a) => a.name), { timeout: 20_000 }).toContain(username);

    const moi = await signedIn(browser, 'moi');
    await moi.goto(`/admin/users/${id}`);
    const page = moi.getByRole('dialog', { name: 'Gérer Paul Départ' });
    await page.getByRole('button', { name: 'Préparer le départ' }).click();
    const departure = moi.getByRole('dialog', { name: 'Départ de Paul Départ' });
    await departure.getByRole('combobox', { name: 'Successeur' }).selectOption({ label: 'Camille Laurent' });
    await departure.getByRole('checkbox').check();
    await departure.getByRole('button', { name: 'Confirmer le départ' }).click();
    await expect(page.getByRole('region', { name: 'Départ' }).getByRole('status')).toContainText('Parti');

    // Cut off, an automatic reply pointing to the successor, the mailbox open to her.
    const { users } = (await api('moi', '/api/admin/directory')).body as {
      users: { id: string; enabled: boolean; delegates: { id: string }[] }[];
    };
    const camille = (await api('camille', '/api/me')).body as { id: string };
    expect(users.find((u) => u.id === id)).toMatchObject({ enabled: false, delegates: [{ id: camille.id }] });
    expect(await autoReply(username)).toMatchObject({
      isEnabled: true,
      textBody: expect.stringContaining('camille@amana.test'),
    });

    // The retention over (the API takes no past date: set in the directory itself), the sync
    // deletes the mailbox, then the account, at its next run.
    await setAttribute(username, 'amana_departure', ['2000-01-01']);
    await api('moi', `/api/admin/users/${id}/delegates`, { method: 'PUT', body: { delegates: [] } });
    await expect
      .poll(async () => (await mailAccounts()).map((a) => a.name), { timeout: 30_000 })
      .not.toContain(username);
    await expect
      .poll(async () =>
        ((await api('moi', '/api/admin/directory')).body as { users: { id: string }[] }).users.map((u) => u.id),
      )
      .not.toContain(id);
  } finally {
    await removeUser(username);
  }
});

/** The editor of a new message, from the sidebar. */
async function newMessage(page: Page) {
  await page.getByRole('button', { name: 'Nouveau message' }).click();
  return page.getByRole('dialog').filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
}

test('a blind copy reaches its recipient, and the others never see it', async ({ page }) => {
  await signIn(page, 'moi');
  const subject = `${PREFIX} Cci ${Date.now()}`;
  const composer = await newMessage(page);
  await composer.getByRole('combobox', { name: 'À' }).fill('camille@amana.test,');
  await composer.getByRole('button', { name: 'Ajouter des destinataires en Cci' }).click();
  await composer.getByRole('combobox', { name: 'Cci' }).fill('hugo@amana.test,');
  await composer.getByLabel('Objet').fill(subject);
  await composer.getByRole('button', { name: 'Envoyer', exact: true }).click();
  await expect(composer).toBeHidden();

  const toCamille = await arrived('camille', subject);
  const toHugo = await arrived('hugo', subject);
  expect(await addressesIn('camille', toCamille, 'Bcc')).toBeNull();
  expect(await addressesIn('hugo', toHugo, 'Bcc')).toBeNull();
  expect(await addressesIn('camille', toCamille, 'To')).toEqual(['camille@amana.test']);
});

/** "2026-12-03T09:30", a time as the editor's field takes it, in the browser's zone (the runner's). */
const local = (date: Date) => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

test('a message sent later is held by the mail server until its time, then delivered', async ({ page }) => {
  test.setTimeout(300_000);
  await signIn(page, 'moi');
  const subject = `${PREFIX} Plus tard ${Date.now()}`;
  const composer = await newMessage(page);
  await composer.getByRole('combobox', { name: 'À' }).fill('camille@amana.test,');
  await composer.getByLabel('Objet').fill(subject);
  await composer.getByRole('button', { name: 'Envoyer plus tard' }).click();
  // The next minute but one: at least a minute ahead.
  await composer.getByLabel('Envoyer le').fill(local(new Date(Date.now() + 120_000)));
  await composer.getByRole('button', { name: 'Programmer l’envoi' }).click();
  await expect(composer).toBeHidden();

  // Held by the server, not delivered yet.
  await expect.poll(async () => (await heldSubmissions('moi')).length).toBeGreaterThan(0);
  expect(await countOf('camille', subject)).toBe(0);
  // Then delivered at its time.
  await expect.poll(() => countOf('camille', subject), { timeout: 240_000, intervals: [5000] }).toBe(1);
});

test('a message sent later and cancelled goes back to Drafts and never leaves', async ({ page }) => {
  await signIn(page, 'moi');
  const subject = `${PREFIX} Annulé ${Date.now()}`;
  const composer = await newMessage(page);
  await composer.getByRole('combobox', { name: 'À' }).fill('camille@amana.test,');
  await composer.getByLabel('Objet').fill(subject);
  await composer.getByRole('button', { name: 'Envoyer plus tard' }).click();
  await composer.getByLabel('Envoyer le').fill(local(new Date(Date.now() + 86_400_000)));
  await composer.getByRole('button', { name: 'Programmer l’envoi' }).click();
  await expect(composer).toBeHidden();

  await page
    .getByRole('complementary')
    .getByRole('button', { name: /^Envoyés/ })
    .click();
  const list = page.getByRole('region', { name: 'Conversations' });
  await expect(list.getByRole('listitem').filter({ hasText: subject })).toContainText('Programmé');
  await list.getByText(subject, { exact: true }).click();
  await page.getByRole('region', { name: 'Lecture' }).getByRole('button', { name: 'Annuler l’envoi' }).click();
  await expect.poll(async () => (await heldSubmissions('moi')).length).toBe(0);
  await page
    .getByRole('complementary')
    .getByRole('button', { name: /^Brouillons/ })
    .click();
  await expect(list.getByText(subject, { exact: true })).toBeVisible();
  expect(await countOf('camille', subject)).toBe(0);
});

test('with "Group by conversation" off, the inbox badge counts unread messages, as the mail server does', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('amana-settings', JSON.stringify({ conversations: false })));
  await signIn(page, 'moi');
  const inbox = page.getByRole('complementary').getByRole('button', { name: /^Boîte de réception/ });
  const badge = async () => Number(/(\d+)\s*$/.exec((await inbox.textContent()) ?? '')?.[1] ?? 0);
  // Counted once the counts are read: there is unread mail already (earlier tests leave some).
  if ((await inboxUnread('moi')).emails > 0) {
    await expect.poll(badge, { timeout: 15_000 }).toBeGreaterThan(0);
  }
  const before = await badge();

  // Two unread messages of one conversation: two more, not one.
  const stamp = Date.now();
  const subject = `${PREFIX} Compte ${stamp}`;
  await deliverAll('moi', [
    `From: Alix <alix@example.com>\nTo: moi@amana.test\nSubject: ${subject}\nMessage-ID: <count-1-${stamp}@example.com>\n\nUn.\n`,
    `From: Alix <alix@example.com>\nTo: moi@amana.test\nSubject: Re: ${subject}\nMessage-ID: <count-2-${stamp}@example.com>\nIn-Reply-To: <count-1-${stamp}@example.com>\nReferences: <count-1-${stamp}@example.com>\n\nDeux.\n`,
  ]);
  await expect.poll(badge, { timeout: 15_000 }).toBe(before + 2);

  // One read: one less.
  const rows = page.getByRole('region', { name: 'Messages' }).getByRole('listitem').filter({ hasText: subject });
  await rows.first().getByRole('button').first().click();
  await expect.poll(badge, { timeout: 15_000 }).toBe(before + 1);
});
