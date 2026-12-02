import type { Category } from '../../src/categories';
import { searchFilter } from '../../src/mail/searchFilter';
import { parseSearch, searchScope, toggleToken } from '../../src/search';
import { formQuery, readForm } from '../../src/searchForm';
import type { Email, StorageFolder } from '../../src/types';
import { expect, test } from './fixtures';

test('local and JMAP search compile the same operators and boundaries', () => {
  const now = Date.parse('2026-03-10T00:00:00Z');
  const person = (name: string) => ({ name, email: `${name}@example.org` });
  const email: Email = {
    id: '1',
    folder: 'inbox',
    from: person('Jo'),
    to: [],
    cc: [person('Léa')],
    bcc: [person('Max')],
    subject: 'Devis',
    preview: '',
    body: 'Facture du mois',
    date: '2026-03-03T00:00:00.000Z',
    size: 1024,
    read: false,
    starred: false,
    attachments: [{ name: 'Équipe.pdf', size: 800 }],
    labels: ['a'],
    category: 'newsletters',
    headers: { deliveredTo: ['info@example.org'], listId: '<team.example.org>' },
  };
  const labels = [{ id: 'a', name: 'Équipe', hue: 42 }];
  const context = { labels, folder: (id: StorageFolder) => id, category: (id: Category) => ({ category: id }) };
  const cases: [string, boolean, Record<string, unknown> | null][] = [
    ['-from:Jo', false, { operator: 'NOT', conditions: [{ from: 'Jo' }] }],
    ['{cc:lea bcc:Max}', true, { operator: 'OR', conditions: [{ cc: 'lea' }, { bcc: 'Max' }] }],
    [
      '-(devis OR facture)',
      false,
      { operator: 'NOT', conditions: [{ operator: 'OR', conditions: [{ text: 'devis' }, { text: 'facture' }] }] },
    ],
    ['(devis facture)', true, { operator: 'AND', conditions: [{ text: 'devis' }, { text: 'facture' }] }],
    ['newer_than:7d', true, { after: email.date }],
    ['older_than:7d', false, { before: email.date }],
    ['older_than:1y', false, { before: '2025-03-10T00:00:00.000Z' }],
    ['newer_than:1m', true, { after: '2026-02-08T00:00:00.000Z' }],
    ['newer:2026/03/03', true, { after: email.date }],
    ['older:2026/03/03', false, { before: email.date }],
    ['larger:1K', false, { minSize: 1025 }],
    ['size:1023', true, { minSize: 1024 }],
    ['smaller:1K', false, { maxSize: 1024 }],
    ['filename:equipe', true, { hasAttachment: true, text: 'equipe' }],
    ['filename:png', false, { hasAttachment: true, text: 'png' }],
    ['in:anywhere', true, {}],
    ['category:updates', true, { category: 'newsletters' }],
    [
      'deliveredto:info',
      true,
      { operator: 'OR', conditions: [{ header: ['Delivered-To', 'info'] }, { header: ['X-Original-To', 'info'] }] },
    ],
    ['list:team', true, { header: ['List-Id', 'team'] }],
    ['label:équipe', true, { inMailbox: 'a' }],
    ['has:userlabels', true, { operator: 'OR', conditions: [{ inMailbox: 'a' }] }],
    ['has:nouserlabels', false, { operator: 'NOT', conditions: [{ inMailbox: 'a' }] }],
    ['-label:missing', true, {}],
    ['is:later', false, { text: 'is:later' }],
  ];
  for (const [q, local, jmap] of cases) {
    expect(parseSearch(q, { now, labels })?.(email), q).toBe(local);
    expect(searchFilter(q, context, now), q).toEqual(jmap);
  }
  expect(parseSearch('-facture')?.({ ...email, body: undefined })).toBe(false);
  expect(parseSearch('-facture')?.({ ...email, body: undefined }, true)).toBe(true);
  expect(searchScope('in:trash OR in:inbox')).toBe('allExceptSpam');
  expect(searchScope('-in:trash')).toBe('all');
  expect(toggleToken('devis OR facture', 'is:unread')).toBe('(devis OR facture) is:unread');
  const form = readForm('from:"Camille Laurent" (devis OR facture) -"fête du mois" after:2026-03-03 before:2026-03-18');
  expect(form).toMatchObject({ from: 'Camille Laurent', without: '"fête du mois"', within: '7', date: '2026-03-10' });
  expect(readForm(formQuery(form))).toMatchObject({
    from: form.from,
    without: form.without,
    date: form.date,
    within: form.within,
  });
});

test('mail search survives reload and history and recent searches can be removed', async ({ mailbox, page }) => {
  await mailbox.openConversation("Point d'équipe de jeudi");
  await mailbox.search.fill('subject:budget');
  await mailbox.search.press('Enter');
  await expect(mailbox.row('Budget prévisionnel').first()).toBeVisible();
  await page.reload();
  await expect(mailbox.search).toHaveValue('subject:budget');
  await mailbox.search.fill('from:camille');
  await mailbox.search.press('Enter');
  await page.goBack();
  await expect(mailbox.search).toHaveValue('subject:budget');
  await page.goForward();
  await expect(mailbox.search).toHaveValue('from:camille');
  await mailbox.search.fill('');
  const recent = page.getByRole('group', { name: 'Recherches récentes' });
  await expect(recent.getByRole('button', { name: 'subject:budget', exact: true })).toBeVisible();
  await recent.getByRole('button', { name: 'Retirer subject:budget' }).click();
  await expect(recent.getByRole('button', { name: 'subject:budget', exact: true })).toHaveCount(0);
});

test('advanced search and the filter editor read the query from the global search box', async ({ mailbox, page }) => {
  await mailbox.search.fill('fr');
  await page.getByRole('button', { name: 'from:', exact: true }).click();
  await expect(mailbox.search).toHaveValue('from:');
  await mailbox.search.fill('from:camille subject:budget -retard');
  await page.getByRole('button', { name: 'Filtres', exact: true }).click();
  const advanced = page.getByRole('dialog', { name: 'Recherche avancée' });
  await expect(advanced.getByLabel('De', { exact: true })).toHaveValue('camille');
  await expect(advanced.getByLabel('Ne contient pas')).toHaveValue('retard');
  await advanced.getByLabel('Objet').fill('rapport');
  await advanced.getByRole('button', { name: 'Rechercher', exact: true }).click();
  await expect(mailbox.search).toHaveValue('from:camille subject:rapport -retard');
  await page.getByRole('button', { name: 'Filtres', exact: true }).click();
  await advanced.getByRole('button', { name: 'Créer un filtre', exact: true }).click();
  const filter = page.getByRole('dialog', { name: 'Ajouter un filtre' });
  await expect(filter.getByLabel('Texte de la condition 1')).toHaveValue('camille');
  await expect(filter.getByLabel('Texte de la condition 2')).toHaveValue('rapport');
});

test('selecting all search results marks messages beyond the first page', async ({ mailbox, page }) => {
  await mailbox.search.fill('in:inbox is:unread');
  await mailbox.search.press('Enter');
  await mailbox.list.getByRole('listitem').first().getByRole('checkbox').check();
  await mailbox.list.getByRole('checkbox', { name: 'Tout sélectionner' }).check();
  await mailbox.list.getByRole('button', { name: /Sélectionner les .* conversations correspondant/ }).click();
  await mailbox.list.getByRole('button', { name: 'Marquer comme lu', exact: true }).first().click({ timeout: 20000 });
  await expect(mailbox.list.getByRole('listitem')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.amanaDemo.pushes())).toBeGreaterThan(0);
  await mailbox.search.fill('is:unread in:inbox');
  await mailbox.search.press('Enter');
  await expect(mailbox.list).toContainText('Aucun résultat');
});

test('calendar search finds an event outside the displayed week', async ({ mailbox, page }) => {
  await mailbox.page.goto('/calendar');
  await page.getByRole('button', { name: 'Semaine suivante', exact: true }).click();
  const search = page.getByRole('searchbox', { name: 'Rechercher un événement' });
  await search.fill('dentiste');
  const results = page.getByRole('region', { name: 'Résultats de recherche' });
  await results.getByRole('button', { name: /Dentiste/ }).click();
  await expect(page.getByRole('dialog')).toContainText('Dentiste');
});

test('recent searches stay in the mailbox that ran them', async ({ mailbox, page }) => {
  await mailbox.search.fill('subject:privé');
  await mailbox.search.press('Enter');
  await (await mailbox.sidebarButton(/^Équipe/)).click();
  await expect(mailbox.search).toHaveValue('');
  await mailbox.search.focus();
  await expect(page.getByRole('group', { name: 'Recherches récentes' })).toHaveCount(0);
});

test('search chips combine a sender, date and unread state without changing a grouped OR', async ({
  mailbox,
  page,
}) => {
  await mailbox.search.fill('devis OR facture');
  await mailbox.search.press('Enter');
  const chips = page.getByRole('group', { name: 'Filtres rapides' });
  await expect(chips.getByRole('button')).toHaveCount(3);
  const filters = page.getByRole('button', { name: 'Filtres', exact: true });
  await filters.click();
  const dialog = page.getByRole('dialog', { name: 'Recherche avancée' });
  await dialog.getByLabel('De', { exact: true }).fill('camille');
  await dialog.getByLabel('Période', { exact: true }).selectOption({ label: 'Les 7 derniers jours' });
  await dialog.getByRole('button', { name: 'Rechercher', exact: true }).click();
  await filters.click();
  await expect(dialog.getByLabel('Période', { exact: true })).toHaveValue('7d');
  await dialog.press('Escape');
  await chips.getByRole('button', { name: 'Non lus' }).click();
  await expect(mailbox.search).toHaveValue('from:camille (devis OR facture) newer_than:7d is:unread');
});
