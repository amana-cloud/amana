import { expect, PREFIX, signIn, test } from './stack';

const pad = (n: number) => String(n).padStart(2, '0');
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

test('an event’s reminders are kept by the mail server, and the one due shows once', async ({ page }) => {
  await signIn(page, 'moi');
  await page.getByRole('button', { name: 'Applications' }).filter({ visible: true }).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();

  // Ten minutes from now, reminded fifteen minutes before (due already) and the day before.
  const title = `${PREFIX} rappel ${Date.now()}`;
  const start = new Date(Date.now() + 10 * 60_000);
  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill(title);
  await dialog.getByLabel('Date de début').fill(isoDay(start));
  await dialog.getByLabel('Heure de début').fill(`${pad(start.getHours())}:${pad(start.getMinutes())}`);
  await dialog.getByLabel('Rappel 1').selectOption({ label: '15 minutes avant' });
  await dialog.getByRole('button', { name: 'Ajouter un rappel' }).click();
  await dialog.getByLabel('Rappel 2').selectOption({ label: '1 jour avant' });
  await dialog.getByRole('button', { name: 'Créer' }).click();

  const reminder = page.getByRole('region', { name: 'Rappels' }).getByRole('alert', { name: title });
  await expect(reminder).toBeVisible();

  // Read back from the server: both reminders; the one shown is not shown again.
  await page.reload();
  await page
    .getByRole('main')
    .getByRole('button', { name: new RegExp(`^${title.replace(/[[\]]/g, '\\$&')}`) })
    .click();
  const details = page.getByRole('dialog', { name: title });
  await expect(details.getByText('15 minutes avant')).toBeVisible();
  await expect(details.getByText('1 jour avant')).toBeVisible();
  await expect(reminder).toBeHidden();

  await details.getByRole('button', { name: 'Supprimer' }).click();
  await details.getByRole('alert').getByRole('button', { name: 'Supprimer' }).click();
  await expect(details).toBeHidden();
});
