import { ensurePerson } from '../fixtures/load';
import { idOf, timu, unique } from '../fixtures/timu';
import { api, expect, signedIn, test } from './stack';

test('a quoted reply stays in the room and a thread remains separate', async ({ browser }) => {
  const author = await ensurePerson('e2e-chat-first', 'Alex Chat');
  const reader = await ensurePerson('e2e-chat-second', 'Sam Chat');
  const { id } = await timu(author.username, '/conversations', {
    kind: 'channel',
    name: unique('citations'),
    visibility: 'private',
    members: [await idOf(reader.username)],
  });
  const path = `/conversations/${id}/messages`;
  const original = 'On réserve pour vendredi ?';
  const root = await timu(author.username, path, { body: original });
  const page = await signedIn(browser, reader.username);
  try {
    await page.goto(`/chat/${id}`);
    const row = page
      .locator('.timu-message')
      .filter({ has: page.getByText(original, { exact: true }) })
      .first();
    await row.hover();
    await row.getByRole('button', { name: /^Répondre à/ }).click();
    await expect(page.locator('.timu-compose-quote')).toContainText(original);
    const input = page.getByRole('textbox', { name: 'Écrire un message…' });
    await input.fill('Oui, pour vendredi.');
    await input.press('Enter');
    await expect(page.locator('.timu-message .timu-quote')).toContainText(original);
    await page.reload();
    await expect(page.locator('.timu-message .timu-quote')).toContainText(original);
    const history = await timu(reader.username, path);
    expect(history[0]).toMatchObject({
      body: 'Oui, pour vendredi.',
      parent_id: null,
      quote: { id: root.id, excerpt: original },
    });
    expect(history[1].reply_count).toBe(0);
    await row.hover();
    await row.getByRole('button', { name: 'Démarrer un fil' }).click();
    const thread = page.getByRole('complementary', { name: 'Fil' });
    await thread.getByRole('textbox').fill('Qui vient au dîner ?');
    await thread.getByRole('textbox').press('Enter');
    await expect(thread.locator('.timu-message').getByText('Qui vient au dîner ?')).toBeVisible();
    const messages = await timu(reader.username, path);
    expect(messages).toHaveLength(2);
    expect(messages[1].reply_count).toBe(1);
    const foreign = await timu(reader.username, '/conversations', {
      kind: 'channel',
      name: unique('ailleurs'),
      visibility: 'private',
      members: [],
    });
    expect(
      (
        await api(reader.username, `/timu/conversations/${foreign.id}/messages`, {
          method: 'POST',
          body: { body: 'cross-room', reply_to_id: root.id },
        })
      ).status,
    ).toBe(404);
  } finally {
    await page.context().close();
  }
});
