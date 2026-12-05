import { ensurePerson } from '../fixtures/load';
import { idOf, timu, unique } from '../fixtures/timu';
import { api, expect, signedIn, test } from './stack';

test('search finds a colleague and takes a member to a private matching reply', async ({ browser }) => {
  const author = await ensurePerson('e2e-search-author', 'Recherche Auteur');
  const reader = await ensurePerson('e2e-search-reader', 'Recherche Lecteur');
  const room = await timu(author.username, '/conversations', {
    kind: 'direct',
    members: [await idOf(reader.username)],
  });
  const url = `/conversations/${room.id}/messages`;
  const root = await timu(author.username, url, { body: 'Question de recherche' });
  const term = unique('échéance_%');
  const reply = await timu(author.username, url, {
    parent_id: root.id,
    body: `Voici la nouvelle ${term} pour demain.`,
  });
  const search = `/timu/search?q=${encodeURIComponent(term.toUpperCase())}`;
  expect((await api(null, search)).status).toBe(401);
  expect((await api('hugo', search)).body).toEqual([]);
  const page = await signedIn(browser, reader.username);
  try {
    await page.goto('/chat');
    const trigger = page.getByRole('button', { name: 'Collègue ou message…' });
    await trigger.click();
    const modal = page.getByRole('dialog', { name: 'Rechercher dans Timu' });
    const input = modal.getByRole('searchbox');
    await input.fill(author.username);
    await modal
      .getByRole('region', { name: 'Collègues' })
      .getByRole('button', { name: new RegExp(author.username) })
      .click();
    await expect(modal).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Retour', exact: true }).click();
    await trigger.click();
    await input.fill(term.toUpperCase());
    const hit = modal.getByRole('region', { name: 'Messages', exact: true }).getByRole('button').first();
    await expect(hit).toContainText(term);
    await hit.click();
    await expect(modal).toBeHidden();
    await expect(page.locator('[data-search-match]')).toBeInViewport();
    await expect(page.locator('[data-search-match]')).toContainText(reply.body);
    await expect(page).toHaveURL(new RegExp(`/chat/${room.id}/thread/${root.id}$`));
    await page.reload();
    await expect(page.locator('.timu-thread-panel').getByText(reply.body, { exact: true })).toBeVisible();
  } finally {
    await page.context().close();
  }
});

test('older results remain reachable across pages and punctuation is literal', async () => {
  const author = await ensurePerson('e2e-search-author', 'Recherche Auteur');
  const term = unique('pagination');
  const room = await timu(author.username, '/conversations', {
    kind: 'channel',
    name: term,
    visibility: 'private',
    members: [],
  });
  const messages = `/conversations/${room.id}/messages`;
  const oldest = await timu(author.username, messages, { body: `${term} %_` });
  for (let n = 0; n < 25; n++) {
    await timu(author.username, messages, { body: `${term} ${n}` });
  }
  const search = `/search?q=${encodeURIComponent(term)}`;
  const first = await timu(author.username, search);
  expect(first).toHaveLength(25);
  const next = await timu(author.username, `${search}&before=${first.at(-1).id}`);
  expect(next).toMatchObject([{ id: oldest.id }]);
  expect(await timu(author.username, `/search?q=${encodeURIComponent(`${term} %_`)}`)).toMatchObject([
    { id: oldest.id },
  ]);
});

test('room URLs survive reload and browser history, including on mobile', async ({ browser }) => {
  const author = await ensurePerson('e2e-search-author', 'Recherche Auteur');
  const rooms = await Promise.all(
    ['first', 'second'].map(async (suffix) => {
      const name = unique(`navigation-${suffix}`);
      const { id } = await timu(author.username, '/conversations', {
        kind: 'channel',
        name,
        visibility: 'private',
        members: [],
      });
      return { id, name };
    }),
  );
  const page = await signedIn(browser, author.username);
  try {
    await page.goto('/chat');
    for (const room of rooms) {
      await page.locator('.timu-room').filter({ hasText: room.name }).click();
      await expect(page).toHaveURL(new RegExp(`/chat/${room.id}$`));
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(page.getByRole('heading', { name: rooms[1].name, level: 2 })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('heading', { name: rooms[0].name, level: 2 })).toBeVisible();
    await page.goForward();
    await expect(page.getByRole('heading', { name: rooms[1].name, level: 2 })).toBeVisible();
  } finally {
    await page.context().close();
  }
});
