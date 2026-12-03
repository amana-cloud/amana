import { expect, Mailbox, test } from './calendar';

/** The app reads the time as it opens: the clock is set first, then the app opened, late in the evening. */
test('an event created late in the evening lasts an hour, past midnight', async ({ page, person }) => {
  await page.clock.install({ time: new Date('2026-11-20T22:30:00+01:00') });
  const mailbox = new Mailbox(page, person);
  await mailbox.open();
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();

  await page.getByRole('button', { name: 'Nouvel événement' }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel événement' });
  await expect(dialog.getByLabel('Date de début')).toHaveValue('2026-11-20');
  await expect(dialog.getByLabel('Heure de début')).toHaveValue('23:00');
  await expect(dialog.getByLabel('Heure de fin')).toHaveValue('00:00');
  await expect(dialog.getByLabel('Date de fin')).toHaveValue('2026-11-21');
  // The hour follows the start.
  await dialog.getByLabel('Heure de début').fill('10:00');
  await expect(dialog.getByLabel('Heure de fin')).toHaveValue('11:00');
});
