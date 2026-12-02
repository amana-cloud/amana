import { expect, test } from '@playwright/test';

/** Names other apps wrote in more parts than the form shows keep them when the card is changed. */
test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

async function nameAfter(page: import('@playwright/test').Page, before: object | null, given: string, surname: string) {
  return page.evaluate(
    async ({ before, given, surname }) => {
      // A variable path: resolved by the dev server in the page, not by the test's TypeScript.
      const path = '/src/addressbook/cards.ts';
      const { nameAfter } = await import(/* @vite-ignore */ path);
      return nameAfter(before, given, surname) as { full?: string; components?: { kind: string; value: string }[] };
    },
    { before, given, surname },
  );
}

const DOCTOR = {
  components: [
    { kind: 'title', value: 'Dr' },
    { kind: 'given', value: 'Marie' },
    { kind: 'given2', value: 'Anne' },
    { kind: 'surname', value: 'Durand' },
    { kind: 'generation', value: 'Jr.' },
  ],
  full: 'Dr Marie Anne Durand Jr.',
  isOrdered: true,
};

test('a name kept as it was is kept whole', async ({ page }) => {
  expect(await nameAfter(page, DOCTOR, 'Marie', 'Durand')).toEqual(DOCTOR);
});

test('a surname changed keeps the title, second given name and generation', async ({ page }) => {
  const name = await nameAfter(page, DOCTOR, 'Marie', 'Martin');
  expect(name.components).toEqual([
    { kind: 'title', value: 'Dr' },
    { kind: 'given', value: 'Marie' },
    { kind: 'given2', value: 'Anne' },
    { kind: 'surname', value: 'Martin' },
    { kind: 'generation', value: 'Jr.' },
  ]);
  expect(name.full).toBe('Dr Marie Anne Martin Jr.');
});

test('a surname added goes before the generation', async ({ page }) => {
  const name = await nameAfter(
    page,
    {
      components: [
        { kind: 'given', value: 'Paul' },
        { kind: 'generation', value: 'III' },
      ],
    },
    'Paul',
    'Morel',
  );
  expect(name.components?.map((c) => c.value)).toEqual(['Paul', 'Morel', 'III']);
});
