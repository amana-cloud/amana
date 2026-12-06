import { expect, test } from '@playwright/test';
import { deliver, removeMessage, signIn } from './stack';

test('Stalwart accepts the advanced mail search from a shared URL', async ({ page }) => {
  await signIn(page, 'moi');
  const query =
    'in:anywhere {cc:searchprobe bcc:searchprobe} -(from:searchprobe OR filename:pdf) newer_than:1y smaller:5M category:primary has:nouserlabels deliveredto:searchprobe list:searchprobe';
  const pageResult = page.waitForResponse((response) => {
    const data = response.request().postData();
    return Boolean(data?.includes('searchprobe') && data.includes('collapseThreads') && data.includes('Thread/get'));
  });
  await page.goto(`/?q=${encodeURIComponent(query)}`);
  const result = await (await pageResult).json();
  expect(result.methodResponses.map(([name]: [string]) => name)).toEqual([
    'Email/query',
    'Email/get',
    'Thread/get',
    'Email/get',
  ]);
  await expect(page.getByRole('searchbox')).toHaveValue(query);
  await expect(page.getByRole('region', { name: 'Conversations' })).toContainText('Aucun résultat');
});

test('a search link opens on the server hit before its folder is loaded', async ({ page }) => {
  const unique = `mailsearch${Date.now()}`;
  const id = await deliver(
    'moi',
    `From: Ana <ana@example.org>
To: moi@amana.test
Cc: ${unique}@example.org
Subject: ${unique}
Message-ID: <${unique}@example.org>
List-Id: <team.example.org>
Delivered-To: moi@amana.test

Invoice
`,
  );
  try {
    await signIn(page, 'moi');
    // An address matches whole on PostgreSQL: the full address, not a part of it.
    const query = `{bcc:${unique}@example.org cc:${unique}@example.org} -from:missing in:anywhere larger:10 smaller:1M newer_than:7d`;
    const result = page.waitForResponse((response) => {
      const data = response.request().postData();
      return Boolean(data?.includes(unique) && data.includes('Thread/get'));
    });
    await page.goto(`/?q=${encodeURIComponent(query)}`);
    const json = await (await result).json();
    expect(json.methodResponses[0][1].ids).toContain(id);
    await expect(page.getByRole('region', { name: 'Conversations' }).getByText(unique, { exact: true })).toBeVisible();
  } finally {
    await removeMessage('moi', id);
  }
});

test('Stalwart searches the calendar beyond the visible period', async ({ page }) => {
  await signIn(page, 'moi');
  await page.goto('/calendar');
  const answer = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === '/api/calendar/search' && url.searchParams.get('text') === 'calendarsearchprobe';
  });
  await page.getByRole('searchbox', { name: 'Rechercher un événement' }).fill('calendarsearchprobe');
  const response = await answer;
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ events: [] });
  await expect(page.getByRole('region', { name: 'Résultats de recherche' })).toContainText('Aucun résultat');
});
