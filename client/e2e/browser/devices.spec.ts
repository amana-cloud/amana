import { expect, type Page, test } from '@playwright/test';

function identifier(page: Page, subject: string) {
  return page.evaluate(async (subject) => {
    const path = '/src/account/browserId.ts';
    const { browserId } = await import(/* @vite-ignore */ path);
    return browserId(subject) as Promise<string>;
  }, subject);
}

test('device registration shares a browser identifier across tabs only for the same account', async ({
  context,
  page,
}) => {
  const tab = await context.newPage();
  await Promise.all([page.goto('/'), tab.goto('/')]);
  const [first, second] = await Promise.all([identifier(page, 'alice'), identifier(tab, 'alice')]);
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(second).toBe(first);
  await page.reload();
  expect(await identifier(page, 'alice')).toBe(first);
  expect(await identifier(page, 'lea')).not.toBe(first);
});

test('an existing Timu browser is recognized by the account registry', async ({ page }) => {
  await page.goto('/');
  const id = await page.evaluate(() => {
    const id = crypto.randomUUID();
    localStorage.setItem('amana.timu.device.alice', id);
    return id;
  });
  expect(await identifier(page, 'alice')).toBe(id);
  expect(await identifier(page, 'lea')).not.toBe(id);
});
