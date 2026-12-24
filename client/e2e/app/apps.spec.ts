import type { Page } from '@playwright/test';
import { idOf, loadProduct, publicChannel, setVisibility, timu, unique } from '../fixtures/timu';
import { test as base, expect, Mailbox } from './signed-in';

/**
 * The person's product channel (e2e/fixtures/timu.ts); the channels a test makes public, by their
 * creator, made private again after it: Timu deletes none.
 */
const test = base.extend<{ product: { id: string; name: string }; madePublic: { owner: string; name: string }[] }>({
  product: async ({ person }, use) => use(await loadProduct(person)),
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the fixtures a fixture uses from its first argument.
  madePublic: async ({}, use) => {
    const made: { owner: string; name: string }[] = [];
    await use(made);
    for (const { owner, name } of made) {
      const mine = (await timu(owner, '/conversations')) as { id: string; name: string | null }[];
      const found = mine.find((c) => c.name === name);
      if (found) {
        await setVisibility(owner, found.id, 'private');
      }
    }
  },
});

/** The heading of the week the calendar opens on, `offset` weeks away: its months, then its year. */
function weekTitle(offset = 0): RegExp {
  const today = new Date();
  const monday = new Date(
    today.getFullYear(),
    today.getMonth(),
    today.getDate() - ((today.getDay() + 6) % 7) + 7 * offset,
  );
  const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
  const title = new Intl.DateTimeFormat('fr', { month: 'short', year: 'numeric' }).formatRange(monday, sunday);
  // Node and the browser may not put the same spaces around the dash (thin or plain): any will do.
  return new RegExp(`^${title.replace(/[.]/g, '\\.').replace(/\s/g, '\\s')}$`, 'i');
}

/** The heading of a month, `offset` months from this one. */
function monthTitle(offset = 0): RegExp {
  const today = new Date();
  const month = new Date(today.getFullYear(), today.getMonth() + offset, 1);
  return new RegExp(`^${new Intl.DateTimeFormat('fr', { month: 'long', year: 'numeric' }).format(month)}$`, 'i');
}

test('the app switcher goes to the calendar and back, the draft kept as it was', async ({
  mailbox,
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'the composer covers small screens: no switching while writing');
  await (await mailbox.sidebarButton('Nouveau message')).click();
  const composer = page
    .getByRole('dialog')
    .filter({ has: page.getByRole('button', { name: 'Fermer et enregistrer' }) });
  await composer.getByLabel('Objet').fill('Brouillon en cours');

  await (await mailbox.sidebarButton('Applications')).click();
  const apps = page.getByRole('dialog', { name: 'Applications' });
  await expect(apps.getByRole('link', { name: 'Mail' })).toHaveAttribute('aria-current', 'page');
  await apps.getByRole('link', { name: 'Agenda' }).click();

  await expect(page).toHaveURL(/\/calendar$/);
  await expect(page.getByRole('heading', { level: 1, name: weekTitle() })).toBeVisible();
  await expect(composer).toBeHidden();

  // Back is a step out of the calendar, to the mail as it was left.
  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await expect(composer.getByLabel('Objet')).toHaveValue('Brouillon en cours');
});

test('the calendar is its own address: a reload stays there', async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: weekTitle() })).toBeVisible();

  const switcher = page.getByRole('button', { name: 'Applications' }).filter({ visible: true });
  await switcher.click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Mail' }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
});

test('the calendar shows a week, hour by hour, today marked', async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
  const main = page.getByRole('main');

  const today = new Intl.DateTimeFormat('fr', { dateStyle: 'full' }).format(new Date());
  await expect(page.getByRole('heading', { level: 2, name: today })).toHaveAttribute('aria-current', 'date');
  await expect(page.getByTestId('now')).toBeVisible();
  await main.getByRole('button', { name: 'Semaine suivante' }).click();
  await expect(page.getByRole('heading', { level: 1, name: weekTitle(1) })).toBeVisible();
  await expect(page.getByTestId('now')).toHaveCount(0);
  await main.getByRole('button', { name: 'Semaine précédente' }).click();
  await main.getByRole('button', { name: 'Semaine précédente' }).click();
  await expect(page.getByRole('heading', { level: 1, name: weekTitle(-1) })).toBeVisible();
  await main.getByRole('button', { name: 'Aujourd’hui' }).click();
  await expect(page.getByRole('heading', { level: 1, name: weekTitle() })).toBeVisible();
});

test('the calendar shows a month, remembered, and a day of it opens on its own', async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
  const main = page.getByRole('main');

  await main.getByRole('button', { name: 'Mois', exact: true }).click();
  await expect(main.getByRole('button', { name: 'Mois', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const today = new Intl.DateTimeFormat('fr', { dateStyle: 'full' }).format(new Date());
  await expect(main.getByRole('cell', { name: today })).toHaveAttribute('aria-current', 'date');
  await main.getByRole('button', { name: 'Mois suivant' }).click();
  await expect(page.getByRole('heading', { level: 1, name: monthTitle(1) })).toBeVisible();

  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: monthTitle() })).toBeVisible();

  await main.getByRole('cell', { name: today }).getByRole('button', { name: today }).click();
  await expect(page.getByRole('heading', { level: 1, name: new RegExp(`^${today}$`, 'i') })).toBeVisible();
  await expect(main.getByRole('button', { name: 'Jour', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('the day view shows one day, hour by hour, and steps a day at a time', async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
  const main = page.getByRole('main');
  await main.getByRole('button', { name: 'Jour', exact: true }).click();
  const full = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return new RegExp(`^${new Intl.DateTimeFormat('fr', { dateStyle: 'full' }).format(d)}$`, 'i');
  };
  await expect(page.getByRole('heading', { level: 1, name: full(0) })).toBeVisible();
  // One column: the day's own heading, nothing of the rest of the week.
  await expect(main.getByRole('heading', { level: 2 })).toHaveCount(1);
  await main.getByRole('button', { name: 'Jour suivant' }).click();
  await expect(page.getByRole('heading', { level: 1, name: full(1) })).toBeVisible();
  // Remembered, like the other views.
  await page.reload();
  await expect(main.getByRole('button', { name: 'Jour', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('the sidebar month picks a day, its weeks numbered', async ({ mailbox, page, isMobile }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
  const picker = page.getByRole('navigation', { name: 'Choisir un jour' });

  // 4 January is always in ISO week 1; 28 December always in the last week of its year.
  const year = new Date().getFullYear() + 1;
  await page.getByRole('main').getByRole('button', { name: 'Mois', exact: true }).click();
  // On small screens, the side panel opens from the menu, and closes on the day picked.
  if (isMobile) {
    await page.getByRole('main').getByRole('button', { name: 'Menu' }).click();
  }
  for (let i = 0; i < 13 && !(await picker.getByRole('heading', { name: `janvier ${year}` }).isVisible()); i++) {
    await picker.getByRole('button', { name: 'Mois suivant' }).click();
  }
  const fourth = new Intl.DateTimeFormat('fr', { dateStyle: 'full' }).format(new Date(year, 0, 4));
  await expect(
    picker
      .getByRole('row')
      .filter({ has: page.getByRole('button', { name: fourth }) })
      .getByRole('rowheader'),
  ).toHaveText('1');

  await picker.getByRole('button', { name: fourth }).click();
  await expect(page.getByRole('heading', { level: 1, name: new RegExp(`^janvier ${year}$`, 'i') })).toBeVisible();
  if (isMobile) {
    await page.getByRole('main').getByRole('button', { name: 'Menu' }).click();
  }
  await expect(picker.getByRole('button', { name: fourth })).toHaveAttribute('aria-pressed', 'true');
});

test('the app switcher offers the administration to an admin', async ({ page }) => {
  // The test accounts administer nothing: moi, the organization's admin, only looks.
  const moi = new Mailbox(page, { username: 'moi', email: 'moi@amana.test', name: 'Moi' });
  await moi.open();
  await (await moi.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('button', { name: 'Administration' }).click();
  await expect(page).toHaveURL(/\/admin\/users$/);
  await expect(page.getByRole('heading', { level: 2, name: 'Utilisateurs' })).toBeVisible();
});

test('a reload on the administration covers the mail while the console arrives', async ({ page }) => {
  const moi = new Mailbox(page, { username: 'moi', email: 'moi@amana.test', name: 'Moi' });
  await moi.open();
  // The console's code held back, as on a slow network, until the frame has been looked at.
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/src/admin/AdminConsole.tsx*', async (route) => {
    await held;
    await route.continue();
  });
  await page.goto('/admin/users');
  const frame = page.getByRole('status', { name: 'Administration' });
  await expect(frame).toBeVisible();
  // What shows in the middle of the page is the frame, not the mail rendered beneath it.
  const covered = await page.evaluate(() => {
    const shown = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    return Boolean(shown?.closest('[role="status"][aria-busy="true"]'));
  });
  expect(covered).toBe(true);
  release();
  await expect(page.getByRole('heading', { level: 2, name: 'Utilisateurs' })).toBeVisible();
  await expect(frame).toHaveCount(0);
});

test('without mail, the administration manages people and groups, nothing of mailboxes', async ({ page }) => {
  const moi = new Mailbox(page, { username: 'moi', email: 'moi@amana.test', name: 'Moi' });
  await moi.open();
  await offering(page, ['timu']);
  const asked: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/jmap') || path.startsWith('/api/admin/domains')) {
      asked.push(path);
    }
  });
  // The domains' address shows the people: there are none to manage.
  await page.goto('/admin/domains');
  await expect(page).toHaveURL(/\/admin\/users$/);
  await expect(page.getByRole('heading', { level: 2, name: 'Utilisateurs' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Domaines/ })).toHaveCount(0);
  await expect(page.getByRole('columnheader', { name: 'Stockage' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Gérer Moi' }).click();
  const person = page.getByRole('dialog', { name: 'Gérer Moi' });
  await expect(person.getByRole('heading', { name: 'Groupes' })).toBeVisible();
  for (const mailbox of ['Adresses', 'Délégation', 'Stockage']) {
    await expect(person.getByRole('heading', { name: mailbox })).toHaveCount(0);
  }
  expect(asked).toEqual([]);
});

test.describe('with the keyboard', () => {
  test.skip(({ isMobile }) => isMobile, 'keyboard');

  test('the app switcher is used with arrows, Enter and Escape', async ({ mailbox, page }) => {
    const trigger = await mailbox.sidebarButton('Applications');
    await trigger.click();
    const apps = page.getByRole('dialog', { name: 'Applications' });
    await expect(apps.getByRole('link', { name: 'Mail' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(apps).toBeHidden();
    await expect(trigger).toBeFocused();

    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowRight');
    await expect(apps.getByRole('link', { name: 'Agenda' })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/calendar$/);
  });

  test('the command palette goes to the calendar', async ({ mailbox, page }) => {
    await expect(mailbox.list).toBeVisible();
    await page.keyboard.press('Control+k');
    await page.getByRole('combobox').fill('agenda');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/calendar$/);
  });
});

test('the calendar shows another time zone, searched by city, kept after a reload', async ({ mailbox, page }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();

  await page.getByRole('button', { name: /^Fuseau horaire/ }).click();
  await page.getByRole('combobox', { name: 'Rechercher une ville, un fuseau' }).fill('tokyo');
  await expect(page.getByRole('option')).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: /^Fuseau horaire/ })).toContainText('UTC+9');

  await page.reload();
  await expect(page.getByRole('button', { name: /^Fuseau horaire/ })).toContainText('UTC+9');
});

/** /api/instance as the sync service answers it, with only these modules offered. */
async function offering(page: Page, modules: string[]) {
  await page.unroute('**/api/instance');
  await page.route('**/api/instance', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), modules } });
  });
}

test('Timu appears when the instance offers it and opens at its own address', async ({ mailbox, page }) => {
  await offering(page, ['mail', 'calendar', 'contacts']);
  await page.reload();
  const switcher = await mailbox.sidebarButton('Applications');
  await switcher.click();
  const panel = page.getByRole('dialog', { name: 'Applications' });
  await expect(panel.getByRole('link', { name: 'Agenda' })).toBeVisible();
  await expect(panel.getByRole('link', { name: 'Timu' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  // A link to the chat opens the mail where Timu is not offered.
  await page.goto('/chat');
  await expect(page).toHaveURL(/\/$/);
  await expect(mailbox.list).toBeVisible();

  await offering(page, ['mail', 'calendar', 'contacts', 'timu']);
  await page.reload();
  await (await mailbox.sidebarButton('Applications')).click();
  await panel.getByRole('link', { name: 'Timu' }).click();
  await expect(page).toHaveURL(/\/chat(?:\/[\da-f-]+)?$/);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Timu' })).toBeVisible();
  await page.getByRole('button', { name: 'Applications', exact: true }).click();
  await expect(panel.getByRole('link', { name: 'Timu' })).toHaveAttribute('aria-current', 'page');
  await panel.getByRole('link', { name: 'Mail' }).click();
  await expect(mailbox.list).toBeVisible();
});

test('an instance with Timu alone opens Timu, and never the mail', async ({ mailbox, page }) => {
  await expect(mailbox.list).toBeVisible();
  await offering(page, ['timu']);
  const mail: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/jmap')) {
      mail.push(request.url());
    }
  });
  await page.goto('/');
  await expect(page).toHaveURL(/\/chat(?:\/[\da-f-]+)?$/);
  await expect(page.getByRole('heading', { name: 'Timu' })).toBeVisible();
  await page.getByRole('button', { name: 'Applications', exact: true }).click();
  const panel = page.getByRole('dialog', { name: 'Applications' });
  await expect(panel.getByRole('link', { name: 'Timu' })).toHaveAttribute('aria-current', 'page');
  for (const other of ['Mail', 'Agenda', 'Contacts']) {
    await expect(panel.getByRole('link', { name: other })).toHaveCount(0);
  }
  expect(mail).toEqual([]);
});

test('open a Timu discussion with a colleague and find the sent message again', async ({ mailbox, page, isMobile }) => {
  // The conversation with Camille stays from a run to the next: a message of this run's own.
  const hello = `Bonjour Camille ! ${unique('')}`;
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('link', { name: 'Timu' }).click();
  await page.getByRole('button', { name: 'Nouvelle discussion' }).click();
  await page.getByRole('searchbox', { name: 'Rechercher un collègue' }).fill('camille');
  await page
    .getByRole('group', { name: 'Collègues' })
    .getByRole('button', { name: /Camille Laurent/ })
    .click();
  await page.getByRole('button', { name: 'Ouvrir la discussion' }).click();
  const input = page.getByRole('textbox', { name: 'Écrire un message…' });
  await input.fill(hello);
  await input.press('Enter');
  const history = page.getByRole('list', { name: 'Historique de la discussion' });
  await expect(history.getByText(hello)).toBeVisible();
  await expect(input).toHaveValue('');
  if (isMobile) {
    await page.getByRole('button', { name: 'Retour', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Nouvelle discussion' }).click();
  await page
    .getByRole('group', { name: 'Collègues' })
    .getByRole('button', { name: /Camille Laurent/ })
    .click();
  await page.getByRole('button', { name: 'Ouvrir la discussion' }).click();
  await expect(history.getByText(hello)).toBeVisible();
});

test('a Timu conversation brings several colleagues together, and opens again for the same group', async ({
  mailbox,
  page,
  isMobile,
}) => {
  // The same group's conversation from a run to the next: a message of this run's own.
  const hello = `Bonjour à vous deux ${unique('')}`;
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('link', { name: 'Timu' }).click();
  await page.getByRole('button', { name: 'Nouvelle discussion' }).click();
  const colleagues = page.getByRole('group', { name: 'Collègues' });
  await colleagues.getByRole('button', { name: /Camille Laurent/ }).click();
  await colleagues.getByRole('button', { name: /Hugo Bernard/ }).click();
  await page.getByRole('button', { name: 'Retirer Hugo Bernard' }).click();
  await expect(colleagues.getByRole('button', { name: /Hugo Bernard/ })).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('searchbox', { name: 'Rechercher un collègue' }).fill('hugo');
  await page.getByRole('searchbox', { name: 'Rechercher un collègue' }).press('Enter');
  await page.getByRole('button', { name: 'Créer la discussion de groupe' }).click();
  // Named after its members, in the order Timu lists them.
  await expect(
    page.getByRole('heading', { name: /^(Camille Laurent, Hugo Bernard|Hugo Bernard, Camille Laurent)$/, level: 2 }),
  ).toBeVisible();
  await expect(page.getByText('3 membres', { exact: true })).toBeVisible();
  const input = page.getByRole('textbox', { name: 'Écrire un message…' });
  await input.fill(hello);
  await input.press('Enter');
  if (isMobile) {
    await page.getByRole('button', { name: 'Retour', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Nouvelle discussion' }).click();
  await colleagues.getByRole('button', { name: /Hugo Bernard/ }).click();
  await colleagues.getByRole('button', { name: /Camille Laurent/ }).click();
  await page.getByRole('button', { name: 'Créer la discussion de groupe' }).click();
  await expect(page.getByRole('list', { name: 'Historique de la discussion' }).getByText(hello)).toBeVisible();
});

test('Timu creates a private channel, changes its visibility and joins a public channel', async ({
  mailbox,
  page,
  isMobile,
  madePublic,
}) => {
  const general = await publicChannel();
  madePublic.push({ owner: 'hugo', name: general.name });
  const atelier = unique('Atelier');
  madePublic.push({ owner: mailbox.person.username, name: atelier });
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('link', { name: 'Timu' }).click();
  await page.getByRole('button', { name: 'Créer un canal' }).click();
  let dialog = page.getByRole('dialog', { name: 'Créer un canal' });
  await dialog.getByRole('textbox', { name: 'Nom du canal' }).fill(atelier);
  await expect(dialog.getByRole('radio', { name: /Canal privé/ })).toBeChecked();
  await dialog.getByRole('checkbox', { name: 'Camille Laurent' }).check();
  await dialog.getByRole('button', { name: 'Créer', exact: true }).click();
  await expect(page.getByRole('heading', { name: atelier, level: 2 })).toBeVisible();
  await page.getByRole('button', { name: 'Paramètres du canal' }).click();
  dialog = page.getByRole('dialog', { name: 'Paramètres du canal' });
  await dialog.getByRole('radio', { name: /Canal public/ }).check();
  await dialog.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(page.getByText('Canal public', { exact: true })).toBeVisible();
  if (isMobile) {
    await page.getByRole('button', { name: 'Retour', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Parcourir les canaux' }).click();
  dialog = page.getByRole('dialog', { name: 'Parcourir les canaux' });
  // Hugo's channel among those of everyone, found by its name.
  await dialog.getByRole('searchbox', { name: 'Rechercher un canal' }).fill(general.name);
  const row = dialog.getByRole('listitem').filter({ hasText: general.name });
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: 'Rejoindre' }).click();
  await expect(page.getByRole('heading', { name: general.name, level: 2 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Paramètres du canal' })).toHaveCount(0);
});

test('a Timu channel is described, gets a second manager, is archived, brought back and left', async ({
  mailbox,
  page,
}) => {
  const salle = unique('Salle');
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('link', { name: 'Timu' }).click();
  await page.getByRole('button', { name: 'Créer un canal' }).click();
  let dialog = page.getByRole('dialog', { name: 'Créer un canal' });
  await dialog.getByRole('textbox', { name: 'Nom du canal' }).fill(salle);
  await dialog.getByRole('textbox', { name: 'Description' }).fill('Les réunions de la semaine');
  await dialog.getByRole('checkbox', { name: 'Camille Laurent' }).check();
  await dialog.getByRole('button', { name: 'Créer', exact: true }).click();
  await expect(page.getByRole('heading', { name: salle, level: 2 })).toBeVisible();
  await expect(page.getByText('Les réunions de la semaine', { exact: true })).toBeVisible();
  // Its creator names Camille a manager too.
  await page.getByRole('button', { name: 'Paramètres du canal' }).click();
  dialog = page.getByRole('dialog', { name: 'Paramètres du canal' });
  await dialog.getByRole('button', { name: 'Nommer Camille Laurent gestionnaire' }).click();
  await expect(dialog.getByRole('button', { name: 'Retirer Camille Laurent des gestionnaires' })).toBeVisible();
  // Archived, it is read and no longer written to, until it is brought back.
  await dialog.getByRole('button', { name: 'Archiver le canal' }).click();
  const notice = page.getByRole('status').filter({ hasText: 'Ce canal est archivé' }).first();
  await expect(notice).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Écrire un message…' })).toHaveCount(0);
  await notice.getByRole('button', { name: 'Restaurer le canal' }).click();
  await expect(page.getByRole('textbox', { name: 'Écrire un message…' })).toBeVisible();
  // Left, it is no longer among the person's channels.
  await page.getByRole('button', { name: 'Paramètres du canal' }).click();
  await page
    .getByRole('dialog', { name: 'Paramètres du canal' })
    .getByRole('button', { name: 'Quitter le canal' })
    .click();
  await expect(page.getByRole('heading', { name: salle, level: 2 })).toHaveCount(0);
  await expect(page.getByRole('link', { name: new RegExp(salle) })).toHaveCount(0);
});

test('in an announcement channel, its manager posts and the others answer in threads', async ({ mailbox, page }) => {
  const annonces = unique('Annonces');
  const me = await idOf(mailbox.person.username);
  const channel = await timu('hugo', '/conversations', {
    kind: 'channel',
    name: annonces,
    posting: 'managers',
    members: [me],
  });
  await timu('hugo', `/conversations/${channel.id}/messages`, { body: 'La réunion passe à jeudi.' });
  await page.goto(`/chat/${channel.id}`);
  await expect(page.getByRole('heading', { name: annonces, level: 2 })).toBeVisible();
  await expect(
    page.getByText('Seuls les gestionnaires publient ici. Répondez à une annonce dans son fil.'),
  ).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Écrire un message…' })).toHaveCount(0);
  const history = page.getByRole('list', { name: 'Historique de la discussion' }).first();
  const notice = history.getByRole('listitem').filter({ hasText: 'La réunion passe à jeudi.' });
  await notice.hover();
  await notice.getByRole('button', { name: 'Démarrer un fil' }).click();
  const thread = page.getByRole('complementary', { name: 'Fil' });
  await thread.getByRole('textbox', { name: 'Écrire un message…' }).fill('À quelle heure ?');
  await thread.getByRole('textbox', { name: 'Écrire un message…' }).press('Enter');
  await expect(thread.getByText('À quelle heure ?')).toBeVisible();
});

test('a Timu message is changed by its author, shown as edited, then deleted', async ({ mailbox, page }) => {
  const notes = unique('Notes');
  const channel = await timu(mailbox.person.username, '/conversations', { kind: 'channel', name: notes });
  await page.goto(`/chat/${channel.id}`);
  const input = page.getByRole('textbox', { name: 'Écrire un message…' });
  await input.fill('Rendez-vous à 10h');
  await input.press('Enter');
  const history = page.getByRole('list', { name: 'Historique de la discussion' }).first();
  const said = history.getByRole('listitem').filter({ hasText: 'Rendez-vous à 10h' });
  await said.hover();
  await said.getByRole('button', { name: 'Modifier' }).click();
  const editing = history.getByRole('textbox', { name: 'Modifier' });
  await editing.fill('Rendez-vous à 11h');
  await editing.press('Enter');
  const changed = history.getByRole('listitem').filter({ hasText: 'Rendez-vous à 11h' });
  await expect(changed.getByText('(modifié)')).toBeVisible();
  await changed.hover();
  await changed.getByRole('button', { name: 'Supprimer' }).click();
  await changed.getByRole('alert').getByRole('button', { name: 'Supprimer' }).click();
  await expect(history.getByText('Rendez-vous à 11h')).toHaveCount(0);
});

test('a Timu channel is muted, and notifications are paused for a while', async ({ mailbox, page, isMobile }) => {
  test.skip(isMobile, 'the bell sits in the menu, a drawer on small screens');
  const calme = unique('Calme');
  const channel = await timu(mailbox.person.username, '/conversations', { kind: 'channel', name: calme });
  await page.goto(`/chat/${channel.id}`);
  await page.getByRole('button', { name: 'Préférences de notification' }).click();
  const dialog = page.getByRole('dialog', { name: `Notifications de ${calme}` });
  await expect(dialog.getByRole('radio', { name: /Mentions et réponses/ })).toBeChecked();
  await dialog.getByRole('checkbox', { name: /Mettre en sourdine/ }).check();
  await dialog.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(page.getByRole('button', { name: new RegExp(calme) }).getByLabel('En sourdine')).toBeVisible();
  // Paused for half an hour, on every device of the person's.
  await page
    .getByRole('button', { name: /^Notifications/ })
    .first()
    .click();
  const center = page.getByRole('dialog', { name: 'Notifications' });
  await center.getByRole('combobox', { name: 'Suspendre les notifications' }).selectOption('30');
  await expect(center.getByText(/Notifications suspendues jusqu’à/)).toBeVisible();
  await page.reload();
  await page
    .getByRole('button', { name: /^Notifications/ })
    .first()
    .click();
  await expect(center.getByText(/Notifications suspendues jusqu’à/)).toBeVisible();
  await center.getByRole('button', { name: 'Reprendre' }).click();
  await expect(center.getByRole('combobox', { name: 'Suspendre les notifications' })).toBeVisible();
});

test('a Timu status is set from a preset, shown beside the name, and a colleague’s shows in their conversation', async ({
  mailbox,
  page,
}) => {
  await timu('hugo', '/me/status', { emoji: '🚌', text: 'En déplacement', until_ms: null }, 'PUT');
  const me = await idOf(mailbox.person.username);
  const direct = await timu('hugo', '/conversations', { kind: 'direct', members: [me] });
  await page.goto(`/chat/${direct.id}`);
  await expect(page.getByRole('heading', { level: 2 }).getByText('En déplacement')).toBeVisible();
  await page.getByRole('button', { name: /Définir un statut/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Définir un statut' });
  await dialog.getByRole('button', { name: /En congé/ }).click();
  await dialog.getByRole('combobox').selectOption('today');
  await dialog.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(page.getByRole('button', { name: /🌴 En congé/ })).toBeVisible();
  // Cleared, it offers to set one again.
  await page.getByRole('button', { name: /🌴 En congé/ }).click();
  await page
    .getByRole('dialog', { name: 'Définir un statut' })
    .getByRole('button', { name: 'Effacer le statut' })
    .click();
  await expect(page.getByRole('button', { name: /Définir un statut/ })).toBeVisible();
  await timu('hugo', '/me/status', undefined, 'DELETE');
});

test('a Timu message is formatted from the toolbar and as typed, its link clickable without a preview', async ({
  mailbox,
  page,
}) => {
  const atelier = unique('Mise-en-forme');
  const channel = await timu(mailbox.person.username, '/conversations', { kind: 'channel', name: atelier });
  await page.goto(`/chat/${channel.id}`);
  const input = page.getByRole('textbox', { name: 'Écrire un message…' });
  await input.fill('important');
  await input.selectText();
  await page.getByRole('toolbar', { name: 'Mise en forme' }).getByRole('button', { name: 'Gras' }).click();
  await expect(input).toHaveValue('**important**');
  await input.press('End');
  await input.pressSequentially(' voir `README` sur https://example.org/doc');
  await input.press('Shift+Enter');
  await input.pressSequentially('- un');
  await input.press('Shift+Enter');
  await input.pressSequentially('- deux');
  await input.press('Enter');
  const history = page.getByRole('list', { name: 'Historique de la discussion' }).first();
  const said = history.getByRole('listitem').filter({ hasText: 'important' });
  await expect(said.locator('strong', { hasText: 'important' })).toBeVisible();
  await expect(said.locator('code', { hasText: 'README' })).toBeVisible();
  await expect(said.getByRole('link', { name: 'https://example.org/doc' })).toHaveAttribute(
    'href',
    'https://example.org/doc',
  );
  await expect(said.getByRole('listitem')).toHaveText(['un', 'deux']);
  await expect(said.locator('img')).toHaveCount(0);
});

test('a Timu emoji is found by its French name, for a message and for a reaction', async ({ mailbox, page }) => {
  const fusees = unique('Fusées');
  const channel = await timu(mailbox.person.username, '/conversations', { kind: 'channel', name: fusees });
  await page.goto(`/chat/${channel.id}`);
  const input = page.getByRole('textbox', { name: 'Écrire un message…' });
  await input.fill('Décollage ');
  await page.getByRole('button', { name: 'Ajouter un émoji' }).click();
  const menu = page.getByRole('group', { name: 'Ajouter un émoji' });
  await menu.getByRole('searchbox', { name: 'Rechercher un emoji' }).fill('fusée');
  await menu.getByRole('button', { name: 'fusée' }).click();
  await expect(input).toHaveValue('Décollage 🚀');
  await input.press('Enter');
  const history = page.getByRole('list', { name: 'Historique de la discussion' }).first();
  const said = history.getByRole('listitem').filter({ hasText: 'Décollage 🚀' });
  await said.hover();
  await said.getByRole('button', { name: 'Réagir' }).first().click();
  await said.getByRole('button', { name: 'Plus d’emojis' }).click();
  const picker = page.getByRole('dialog', { name: 'Réagir' });
  await picker.getByRole('searchbox', { name: 'Rechercher un emoji' }).fill('licorne');
  await picker.getByRole('button', { name: 'licorne' }).click();
  await expect(said.getByRole('button', { name: /🦄/ })).toBeVisible();
});

test('an emoji of the organization is added from the picker, written as :name: and used as a reaction', async ({
  mailbox,
  page,
}) => {
  const name = unique('fete')
    .toLowerCase()
    .replace(/[^a-z0-9_+-]/g, '');
  const salon = unique('Emojis');
  const channel = await timu(mailbox.person.username, '/conversations', { kind: 'channel', name: salon });
  await page.goto(`/chat/${channel.id}`);
  await page.getByRole('button', { name: 'Ajouter un émoji' }).click();
  const menu = page.getByRole('group', { name: 'Ajouter un émoji' });
  await menu.getByRole('button', { name: 'Ajouter un emoji' }).click();
  await menu.getByRole('textbox', { name: 'Nom' }).fill(name);
  // A one-pixel PNG.
  const pixel = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await menu.locator('input[type=file]').setInputFiles({ name: 'fete.png', mimeType: 'image/png', buffer: pixel });
  await menu.getByRole('button', { name: 'Ajouter un emoji' }).last().click();
  await expect(menu.getByRole('alert')).toHaveCount(0);
  await menu.getByRole('button', { name: `:${name}:` }).click();
  const input = page.getByRole('textbox', { name: 'Écrire un message…' });
  await expect(input).toHaveValue(`:${name}:`);
  await input.press('Enter');
  const history = page.getByRole('list', { name: 'Historique de la discussion' }).first();
  await expect(history.getByRole('img', { name: `:${name}:` })).toBeVisible();
  await timu(mailbox.person.username, `/emoji/${name}`, undefined, 'DELETE');
});

test('@channel is offered as you type in a channel and names everyone in it', async ({ mailbox, page }) => {
  const reunion = unique('Réunion');
  const camille = await idOf('camille');
  const channel = await timu(mailbox.person.username, '/conversations', {
    kind: 'channel',
    name: reunion,
    members: [camille],
  });
  await page.goto(`/chat/${channel.id}`);
  const input = page.getByRole('textbox', { name: 'Écrire un message…' });
  await input.pressSequentially('@chan');
  await page.getByRole('option', { name: /Tous les membres du canal/ }).click();
  await input.pressSequentially('on se retrouve à 14h');
  const sent = page.waitForRequest((r) => r.url().endsWith('/messages') && r.method() === 'POST');
  await input.press('Enter');
  expect((await sent).postDataJSON()).toMatchObject({ broadcast: 'channel' });
  const history = page.getByRole('list', { name: 'Historique de la discussion' }).first();
  await expect(history.locator('.timu-mention', { hasText: '@channel' })).toBeVisible();
});

test('the bell gathers a Timu mention, opens it, and @ names a member as you type', async ({
  mailbox,
  page,
  isMobile,
  product,
}) => {
  test.skip(isMobile, 'the bell sits in the menu, a drawer on small screens');
  // The center asks for Timu when it starts: once the channel is there.
  await page.reload();
  await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
  const bell = page.getByRole('button', { name: /^Notifications, \d+ nouvel/ });
  await bell.click();
  const center = page.getByRole('dialog', { name: 'Notifications' });
  await center.getByRole('button', { name: new RegExp(`vous a mentionné dans #${product.name}`) }).click();
  await expect(page.getByRole('heading', { name: product.name, level: 2 })).toBeVisible();
  await expect(page.locator('.timu-mention-me')).toHaveText(`@${mailbox.person.username}`);
  const input = page.getByRole('textbox', { name: 'Écrire un message…' });
  await input.fill('Merci @cam');
  await expect(page.getByRole('option', { name: /Camille Laurent/ })).toBeVisible();
  await input.press('Enter');
  await expect(input).toHaveValue('Merci @camille ');
  await input.press('Enter');
  await expect(
    page.getByRole('list', { name: 'Historique de la discussion' }).locator('.timu-mention', { hasText: '@camille' }),
  ).toBeVisible();
});

test('a Timu message is answered in its thread, the conversation counting the replies', async ({
  mailbox,
  page,
  product,
}) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('link', { name: 'Timu' }).click();
  await page.getByRole('button', { name: product.name }).click();
  const history = page.getByRole('list', { name: 'Historique de la discussion' }).first();
  const review = history.getByRole('listitem').filter({ hasText: 'Les maquettes sont prêtes' });
  await review.getByRole('button', { name: '2 réponses' }).click();
  const thread = page.getByRole('complementary', { name: 'Fil' });
  await expect(thread.getByText('Je regarde le parcours d’inscription ce soir.')).toBeVisible();
  const input = thread.getByRole('textbox', { name: 'Écrire un message…' });
  await input.fill('Je m’occupe des écrans de réglages.');
  await input.press('Enter');
  await expect(thread.getByText('Je m’occupe des écrans de réglages.')).toBeVisible();
  await expect(thread.getByText('3 réponses')).toBeVisible();
  await thread.getByRole('button', { name: 'Fermer le fil' }).click();
  await expect(review.getByRole('button', { name: '3 réponses' })).toBeVisible();
  // The thread action opens the existing discussion.
  await review.getByRole('button', { name: 'Ouvrir le fil' }).click();
  await expect(thread.getByText('Je m’occupe des écrans de réglages.')).toBeVisible();
});

test('a Timu message takes emoji reactions, each person’s own toggled', async ({ mailbox, page, product }) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('link', { name: 'Timu' }).click();
  await page.getByRole('button', { name: product.name }).click();
  const review = page
    .getByRole('list', { name: 'Historique de la discussion' })
    .first()
    .getByRole('listitem')
    .filter({ hasText: 'Les maquettes sont prêtes' });
  await expect(review.getByRole('button', { name: 'Hugo Bernard : 🎉' })).toBeVisible();
  await review.getByRole('button', { name: 'Hugo Bernard : 🎉' }).click();
  await expect(review.getByRole('button', { name: 'Hugo Bernard et vous : 🎉' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await review.getByRole('toolbar', { name: 'Actions du message' }).getByRole('button', { name: 'Réagir' }).click();
  await review.getByRole('button', { name: 'Réagir avec 👍' }).click();
  await expect(review.getByRole('button', { name: 'vous : 👍' })).toBeVisible();
  await review.getByRole('button', { name: 'vous : 👍' }).click();
  await expect(review.getByRole('button', { name: 'vous : 👍' })).toHaveCount(0);
});

test('what colleagues say and do in Timu shows at once, without waiting for a refresh', async ({
  mailbox,
  page,
  isMobile,
  product,
}) => {
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('link', { name: 'Timu' }).click();
  await page.getByRole('button', { name: product.name }).click();
  const history = page.getByRole('list', { name: 'Historique de la discussion' }).first();
  await expect(history.getByText('Parfait, je passe avec les deux versions')).toBeVisible();
  // Well under the minute the app still refreshes on its own as a fallback: told by the stream.
  const soon = { timeout: 10_000 };
  const said = (await timu('camille', `/conversations/${product.id}/messages`, {
    body: 'Je viens de pousser la nouvelle navigation.',
  })) as { id: string };
  const message = history.getByRole('listitem').filter({ hasText: 'Je viens de pousser la nouvelle navigation.' });
  await expect(message).toBeVisible(soon);
  await timu('hugo', `/conversations/${product.id}/messages/${said.id}/reactions`, { emoji: '👀', active: true });
  await expect(message.getByRole('button', { name: 'Hugo Bernard : 👀' })).toBeVisible(soon);
  await timu('hugo', `/conversations/${product.id}/messages`, { body: 'Je regarde.', parent_id: said.id });
  await expect(message.getByRole('button', { name: '1 réponse' })).toBeVisible(soon);
  if (isMobile) {
    return;
  }
  // A channel the person was just added to shows in the list too.
  const name = unique('lancement');
  await timu('hugo', '/conversations', {
    kind: 'channel',
    name,
    visibility: 'private',
    members: [(await timu(mailbox.person.username, '/me')).id],
  });
  await expect(page.getByRole('button', { name })).toBeVisible(soon);
});

test('the bell counts a Timu mention as it comes, and clears as it is read elsewhere', async ({
  mailbox,
  page,
  isMobile,
  product,
}) => {
  test.skip(isMobile, 'the bell sits in the menu, a drawer on small screens');
  // The center asks for Timu when it starts: once the channel is there.
  await page.reload();
  await expect(mailbox.list.getByRole('heading', { name: 'Boîte de réception' })).toBeVisible();
  const bell = page.getByRole('button', { name: /^Notifications/ });
  const count = async () => Number((await bell.getAttribute('aria-label'))?.match(/\d+/)?.[0] ?? 0);
  // The channel's mention, and whatever else is new for the person: counted once every app answered,
  // the count no longer moving.
  let last = -1;
  await expect
    .poll(
      async () => {
        const now = await count();
        const settled = now === last && now > 0;
        last = now;
        return settled;
      },
      { intervals: [1000] },
    )
    .toBe(true);
  const before = last;
  // Well under the minute the bell still refreshes on its own as a fallback: told by the stream.
  const soon = { timeout: 10_000 };
  const me = (await timu(mailbox.person.username, '/me')).id;
  await timu('camille', `/conversations/${product.id}/messages`, {
    body: `@${mailbox.person.username} la version mobile est en ligne.`,
    mentions: [me],
  });
  await expect.poll(count, soon).toBe(before + 1);
  // Timu's two mentions read on another device.
  await timu(mailbox.person.username, '/notifications/read', {});
  await expect.poll(count, soon).toBe(before - 1);
});
