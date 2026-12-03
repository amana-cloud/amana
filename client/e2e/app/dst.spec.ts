import { expect, Mailbox, test } from './calendar';

/**
 * The clocks go forward on Sunday 28 March 2027 in Paris. A whole day's reminder is a time of a day:
 * "two days before at 09:00" for Monday the 29th is Saturday at 09:00, not an hour earlier.
 */
test('a whole day reminded at 09:00 is reminded at 09:00 across a clock change', async ({ page, person }) => {
  await page.clock.install({ time: new Date('2027-03-27T08:10:00+01:00') });
  const mailbox = new Mailbox(page, person);
  await mailbox.open();
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();

  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await dialog.getByLabel('Titre').fill('Inventaire');
  await dialog.getByLabel('Toute la journée').check();
  await dialog.getByLabel('Date de début').fill('2027-03-29');
  await dialog.getByRole('button', { name: 'Ajouter un rappel' }).click();
  await dialog.getByLabel('Rappel 1').selectOption({ label: '2 jours avant à 09:00' });
  await dialog.getByRole('button', { name: 'Créer' }).click();
  await expect(dialog).toBeHidden();

  const reminder = page.getByRole('region', { name: 'Rappels' }).getByRole('alert', { name: 'Inventaire' });
  await page.clock.runFor(30_000);
  await expect(reminder).toBeHidden();
  await page.clock.fastForward('55:00');
  await expect(reminder).toBeVisible();
});
