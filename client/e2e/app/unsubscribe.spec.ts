import { expect, test } from './test';

/** Leaving a mailing list from its message, the best way the list offers (UnsubscribeButton). */

test('a list with one-click unsubscribing is left after a confirmation, by Amana', async ({ mailbox, page }) => {
  await mailbox.list.getByRole('tab', { name: /^Newsletters/ }).click();
  // The list's server does not exist: Amana's server answer is stood in for, the URL it was given checked.
  const asked: string[] = [];
  await page.route('**/api/unsubscribe', (route) => {
    asked.push(route.request().postDataJSON().url);
    return route.fulfill({ status: 204 });
  });
  await mailbox.openConversation('Le récap de la semaine');
  await mailbox.reader.getByRole('button', { name: 'Se désabonner' }).click();
  const dialog = page.getByRole('dialog', { name: 'Se désabonner ?' });
  await expect(dialog).toContainText('sans lui révéler votre adresse IP');
  await dialog.getByRole('button', { name: 'Se désabonner' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(mailbox.reader.getByText('Désabonnement demandé')).toBeVisible();
  expect(asked).toEqual(['https://petit-echo.example/desabonnement?u=42']);
});

test('a list that asks for a message gets one prepared in the editor', async ({ mailbox, page }) => {
  await mailbox.list.getByRole('tab', { name: /^Promotions/ }).click();
  await mailbox.openConversation('Black Friday : -40 % sur tout le site');
  await mailbox.reader.getByRole('button', { name: 'Se désabonner' }).click();
  await page.getByRole('dialog', { name: 'Se désabonner ?' }).getByRole('button', { name: 'Se désabonner' }).click();
  // The editor is named after its subject.
  const composer = page.getByRole('dialog', { name: 'Désabonnement' });
  await expect(composer.getByTitle('desabonnement@boutique-mode.example')).toBeVisible();
  await expect(composer.getByLabel('Objet')).toHaveValue('Désabonnement');
});

test('a list with only a page opens it behind the link confirmation', async ({ mailbox, page }) => {
  await mailbox.list.getByRole('tab', { name: /^Réseaux sociaux/ }).click();
  await mailbox.openConversation('Camille Laurent a commenté votre publication');
  await mailbox.reader.getByRole('button', { name: 'Se désabonner' }).click();
  await expect(page.getByRole('dialog', { name: 'Ouvrir ce lien ?' })).toContainText('reseau-pro.example');
});

test('a message from no list offers no unsubscribing', async ({ mailbox }) => {
  await mailbox.openConversation("Point d'équipe de jeudi");
  await expect(mailbox.reader.getByRole('button', { name: 'Se désabonner' })).toHaveCount(0);
});

test('reads the ways out of a list from its headers', async ({ page }) => {
  await page.goto('/');
  const found = await page.evaluate(async () => {
    const path = '/src/mail/unsubscribe.ts';
    const { unsubscribeFrom } = await import(/* @vite-ignore */ path);
    const urls = ['mailto:out@list.example', 'https://list.example/out'];
    return [
      unsubscribeFrom(urls, 'List-Unsubscribe=One-Click'),
      unsubscribeFrom(urls, null),
      unsubscribeFrom(['http://list.example/out'], 'List-Unsubscribe=One-Click'),
      unsubscribeFrom(null, null),
    ];
  });
  expect(found).toEqual([
    { oneClick: 'https://list.example/out', mail: 'mailto:out@list.example', web: 'https://list.example/out' },
    { mail: 'mailto:out@list.example', web: 'https://list.example/out' },
    // One click needs https.
    { web: 'http://list.example/out' },
    null,
  ]);
});
