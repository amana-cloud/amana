import { ensurePerson } from '../fixtures/load';
import { idOf, timu } from '../fixtures/timu';
import { signedIn } from '../stack/stack';
import { makeIdentity } from './identity';
import { expect, test } from './test';

test('two people encrypt the conversation they have, read each other, and the server keeps what it cannot read', async ({
  browser,
  mailbox,
  page,
}) => {
  // Two sign-ins, two identities, then the conversation: more than the default on a busy stack.
  test.setTimeout(180_000);
  const first = mailbox.person;
  const second = await ensurePerson(`${first.username}-pair`, 'Sam Chiffre');
  await makeIdentity(page);
  const other = await signedIn(browser, second.username);
  try {
    const dm = await timu(first.username, '/conversations', { kind: 'direct', members: [await idOf(second.username)] });
    const messages = `/conversations/${dm.id}/messages`;
    await timu(first.username, messages, { body: 'Avant le chiffrement' });

    // The first turns it on, where they talk, told who would not read it.
    await page.goto(`/chat/${dm.id}`);
    await expect(page.getByText('Avant le chiffrement', { exact: true })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Chiffrer cette conversation' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(/n’a pas encore d’identité de chiffrement\.$/)).toBeVisible({ timeout: 30_000 });
    await dialog.getByRole('button', { name: 'Chiffrer', exact: true }).click();
    await expect(page.getByText(/^Vous avez activé le chiffrement de bout en bout/)).toBeVisible();
    await expect(page.getByRole('img', { name: 'Conversation chiffrée de bout en bout' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Chiffrer cette conversation' })).toHaveCount(0);

    // The other, with no identity yet, is shown the way to read it.
    await other.goto(`/chat/${dm.id}`);
    await expect(other.getByText(/a activé le chiffrement de bout en bout/)).toBeVisible({ timeout: 30_000 });
    await expect(other.getByText(/Créez l’identité de chiffrement de votre compte/)).toBeVisible({ timeout: 30_000 });
    await other.getByRole('button', { name: 'Ouvrir Mes appareils' }).click();
    await expect(other).toHaveURL(/\/account\/devices$/);
    await makeIdentity(other);

    const said = 'Le planning de lundi ne tient pas';
    const input = page.getByRole('textbox', { name: /Écrire/ });
    await input.fill(said);
    await input.press('Enter');
    await expect(page.getByText(said, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Envoi…', { exact: true })).toHaveCount(0, { timeout: 30_000 });

    // The server keeps it, and gives it back, encrypted.
    const kept = (await timu(second.username, messages)) as { body: string; encrypted?: { algorithm: string } }[];
    expect(kept[0].body).toBe('');
    expect(kept[0].encrypted?.algorithm).toBe('m.megolm.v1.aes-sha2');
    expect(JSON.stringify(kept)).not.toContain('planning');
    await expect(timu(first.username, messages, { body: 'En clair ?' })).rejects.toThrow(/400/);

    // The other reads it, no longer told how to, and answers.
    await other.goto(`/chat/${dm.id}`);
    await expect(other.getByText(said, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(other.getByText(/Créez l’identité de chiffrement de votre compte/)).toHaveCount(0);
    await expect(other.getByText('Avant le chiffrement', { exact: true })).toBeVisible();
    const answer = other.getByRole('textbox', { name: /Écrire/ });
    await answer.fill('Je regarde ça');
    await answer.press('Enter');
    await expect(page.getByText('Je regarde ça', { exact: true })).toBeVisible({ timeout: 30_000 });

    // A file goes encrypted too: read by the other, nameless to the server.
    const pixel = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    await page.locator('input[type="file"]').setInputFiles({ name: 'plan.png', mimeType: 'image/png', buffer: pixel });
    // Sent once encrypted and taken.
    const sendFile = page.getByRole('button', { name: 'Envoyer' });
    await expect(sendFile).toBeEnabled({ timeout: 30_000 });
    await sendFile.click();
    const image = other.getByRole('img', { name: 'plan.png' });
    await expect(image).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
    const withFile = (await timu(second.username, messages)) as { attachments?: { name: string }[] }[];
    expect(withFile[0].attachments?.[0]?.name).toBe('encrypted');
  } finally {
    await other.context().close();
  }
});
