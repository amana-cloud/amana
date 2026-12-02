import type { Page } from '@playwright/test';
import {
  activeScript,
  api,
  arrived,
  cleanUp,
  expect,
  keywordsOf,
  mailAccounts,
  PREFIX,
  removeUser,
  rolesOf,
  runScript,
  sendBySmtp,
  signIn,
  test,
} from './stack';

const settingsOf = async (page: Page) => {
  await page.getByRole('complementary').getByRole('button', { name: 'Paramètres' }).click();
  return page.getByRole('dialog', { name: 'Paramètres' });
};

/** Adds a filter on a subject, from the settings. */
async function addFilter(page: Page, subject: string, then: (form: ReturnType<Page['getByRole']>) => Promise<void>) {
  const settings = await settingsOf(page);
  await settings.getByRole('region', { name: 'Filtres' }).getByRole('button', { name: 'Ajouter un filtre' }).click();
  const form = page.getByRole('dialog', { name: 'Ajouter un filtre' });
  await form.getByLabel('Champ de la condition 1').selectOption({ label: 'L’objet' });
  await form.getByLabel('Texte de la condition 1').fill(subject);
  await then(form);
  await form.getByRole('button', { name: 'Créer' }).click();
  await expect(form).toBeHidden();
  return settings;
}

/** Removes every filter, and turns the automatic reply off: the person's script goes. */
async function reset(page: Page) {
  await page.reload();
  const settings = await settingsOf(page);
  const filters = settings.getByRole('region', { name: 'Filtres' });
  const remove = filters.getByRole('button', { name: 'Supprimer le filtre' });
  // Both parts show once read from the server: counted before, the filters would seem none.
  await expect(filters.getByRole('button', { name: 'Ajouter un filtre' })).toBeVisible();
  await expect(
    settings
      .getByRole('region', { name: 'Réponse automatique' })
      .getByRole('switch', { name: /Répondre automatiquement/ }),
  ).toBeVisible();
  while ((await remove.count()) > 0) {
    const before = await remove.count();
    await remove.first().click();
    await expect(remove).toHaveCount(before - 1);
  }
  const reply = settings.getByRole('region', { name: 'Réponse automatique' });
  const toggle = reply.getByRole('switch', { name: /Répondre automatiquement/ });
  if (await toggle.isChecked()) {
    await toggle.uncheck();
    await reply.getByRole('button', { name: 'Enregistrer' }).click();
    await expect(reply.getByRole('status')).toBeVisible();
  }
  await expect.poll(() => activeScript('camille')).toBeNull();
}

test.afterEach(async () => cleanUp(['camille']));

test('a filter the person sets sorts the mail the server receives', async ({ page }) => {
  await signIn(page, 'camille');
  const token = `${PREFIX} filtre ${Date.now()}`;
  try {
    const settings = await addFilter(page, token, async (form) => {
      await form.getByLabel('Marquer comme lu').check();
      await form.getByLabel('Ranger dans').selectOption({ label: 'Archives' });
    });
    await expect(settings.getByRole('list', { name: 'Filtres' })).toContainText(
      `Si l’objet contient « ${token} » : Marquer comme lu, rangé dans Archives`,
    );

    await sendBySmtp(
      'camille@amana.test',
      [
        'From: Lettre <lettre@example.org>',
        'To: camille@amana.test',
        `Subject: ${token}`,
        `Message-ID: <filter-${Date.now()}@example.org>`,
        '',
        'Une lettre à ranger.',
      ].join('\n'),
    );
    const id = await arrived('camille', token);
    expect(await rolesOf('camille', id)).toEqual(['archive']);
    expect(await keywordsOf('camille', id)).toMatchObject({ $seen: true });
  } finally {
    await reset(page);
  }
});

test('filters and the automatic reply run together', async ({ page }) => {
  await signIn(page, 'camille');
  const token = `${PREFIX} ensemble ${Date.now()}`;
  try {
    const settings = await addFilter(page, token, async (form) => {
      await form.getByLabel('Mettre en favori').check();
    });
    const reply = settings.getByRole('region', { name: 'Réponse automatique' });
    await reply.getByRole('switch', { name: /Répondre automatiquement/ }).check();
    await reply.getByLabel('Message').fill(`${token} absente`);
    await reply.getByRole('button', { name: 'Enregistrer' }).click();
    await expect(reply.getByRole('status')).toHaveText('Réponse automatique enregistrée.');

    const script = await activeScript('camille');
    expect(script?.name).toBe('amana');
    expect(script?.text).toContain(`"${token} absente"`);
    expect(script?.text).toContain(`header :contains "subject" "${token}"`);

    // Read back: both are there.
    await page.reload();
    const again = await settingsOf(page);
    await expect(again.getByRole('list', { name: 'Filtres' })).toContainText(token);
    await expect(again.getByRole('region', { name: 'Réponse automatique' }).getByLabel('Message')).toHaveValue(
      `${token} absente`,
    );
  } finally {
    await reset(page);
  }
});

test('a departure cancelled gives the person back their own filters and reply', async () => {
  const username = 'e2e-filtres';
  await removeUser(username);
  try {
    const created = await api('moi', '/api/admin/users', {
      method: 'POST',
      body: { username, firstName: 'Iris', lastName: 'Filtres', password: 'Bienvenue-2026' },
    });
    expect(created.status).toBe(201);
    const { id } = created.body as { id: string };
    await expect.poll(async () => (await mailAccounts()).map((a) => a.name), { timeout: 20_000 }).toContain(username);
    await runScript(username, 'amana', 'require ["fileinto"];\nif header :contains "subject" "x" { keep; }\n');

    // Leaving: the server's automatic reply is the script that runs.
    const purgeOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const planned = await api('moi', `/api/admin/users/${id}/departure`, {
      method: 'PUT',
      body: { purgeOn, successor: null, autoReply: 'Iris est partie.' },
    });
    expect(planned.status).toBeLessThan(300);
    expect((await activeScript(username))?.name).toBe('vacation');

    // Staying after all: their own script runs again.
    const cancelled = await api('moi', `/api/admin/users/${id}/departure`, { method: 'DELETE' });
    expect(cancelled.status).toBeLessThan(300);
    expect((await activeScript(username))?.name).toBe('amana');
  } finally {
    await removeUser(username);
  }
});
