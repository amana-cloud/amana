import type { Page } from '@playwright/test';
import { expect, type Mailbox, test } from './fixtures';

const SUBJECT = 'Invitation : Atelier design system';

test('an invitation is answered from its message, and the calendar has the answer', async ({ mailbox, page }) => {
  await mailbox.list.getByRole('searchbox').fill('atelier design');
  await mailbox.openConversation(SUBJECT);
  const card = mailbox.reader.getByRole('region', { name: 'Atelier design system' });
  await expect(card.getByText(/jeudi/i)).toBeVisible();
  const yes = card.getByRole('button', { name: 'Oui' });
  await expect(yes).toHaveAttribute('aria-pressed', 'false');
  await yes.click();
  await expect(yes).toHaveAttribute('aria-pressed', 'true');

  // The calendar's event has the same answer. (Within the app: a reload would start the demo over.)
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) await back.click();
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Atelier design system/ })
    .first()
    .click();
  const details = page.getByRole('dialog', { name: 'Atelier design system' });
  await expect(details.getByRole('button', { name: 'Oui' })).toHaveAttribute('aria-pressed', 'true');
});

/** The calendar, from the mail: within the app (a reload would start the demo over). */
async function openCalendar(mailbox: Mailbox, page: Page) {
  const back = mailbox.reader.getByRole('button', { name: 'Retour' });
  if (await back.isVisible()) await back.click();
  await (await mailbox.sidebarButton('Applications')).click();
  await page.getByRole('dialog', { name: 'Applications' }).getByRole('link', { name: 'Agenda' }).click();
}

/** The answer the person gave for the Tuesday committee of the week shown. */
async function committeeAnswer(page: Page) {
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Comité de lecture/ })
    .click();
  const details = page.getByRole('dialog', { name: 'Comité de lecture' });
  const answer = details.getByRole('list', { name: 'Participants' }).getByRole('listitem').filter({ hasText: 'Moi' });
  const text = await answer.textContent();
  await details.getByRole('button', { name: 'Fermer' }).click();
  return text;
}

test('a message about one occurrence shows that one, and is answered for it alone', async ({ mailbox, page }) => {
  await mailbox.list.getByRole('searchbox').fill('comité de lecture');
  await mailbox.openConversation('Invitation modifiée : Comité de lecture');
  const card = mailbox.reader.getByRole('region', { name: 'Comité de lecture' });
  await expect(card.getByText('Cet événement seulement, pas toute la série')).toBeVisible();
  // Next week's Tuesday, at the time it was moved to.
  await expect(card.getByText(/mardi.*15:00/i)).toBeVisible();
  await card.getByRole('button', { name: 'Non' }).click();
  await expect(card.getByRole('button', { name: 'Non' })).toHaveAttribute('aria-pressed', 'true');

  await openCalendar(mailbox, page);
  const grid = page.getByRole('main');
  expect(await committeeAnswer(page)).toBe('Moi · participe');
  await grid.getByRole('button', { name: 'Semaine suivante' }).click();
  expect(await committeeAnswer(page)).toBe('Moi · ne participe pas');
});

test('a message calling off an occurrence shows it called off, with nothing to answer', async ({ mailbox }) => {
  await mailbox.list.getByRole('searchbox').fill('comité de lecture');
  await mailbox.openConversation('Annulé : Comité de lecture');
  const card = mailbox.reader.getByRole('region', { name: 'Comité de lecture' });
  await expect(card.getByText('Annulé par l’organisateur')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Oui' })).toHaveCount(0);
});

test('an occurrence is answered alone from the calendar, or with its series', async ({ mailbox, page }) => {
  await openCalendar(mailbox, page);
  const grid = page.getByRole('main');
  await grid.getByRole('button', { name: /^Comité de lecture/ }).click();
  const details = page.getByRole('dialog', { name: 'Comité de lecture' });
  await details.getByRole('button', { name: 'Peut-être' }).click();
  await expect(details.getByRole('alert')).toContainText('Répondre pour cet événement seulement, ou toute la série ?');
  await details.getByRole('button', { name: 'Cet événement' }).click();
  await expect(details.getByRole('button', { name: 'Peut-être' })).toHaveAttribute('aria-pressed', 'true');
  await details.getByRole('button', { name: 'Fermer' }).click();

  await grid.getByRole('button', { name: 'Semaine suivante' }).click();
  await grid.getByRole('button', { name: 'Semaine suivante' }).click();
  expect(await committeeAnswer(page)).toBe('Moi · participe');
});

test('an event sent to be added is shown as the message has it, then added to the calendar', async ({
  mailbox,
  page,
}) => {
  await mailbox.list.getByRole('searchbox').fill('concert');
  await mailbox.openConversation('Concert du conservatoire samedi');
  const card = mailbox.reader.getByRole('region', { name: 'Concert du conservatoire' });
  await expect(card.getByText(/samedi.*20:00/i)).toBeVisible();
  await expect(card.getByText('Auditorium')).toBeVisible();
  await card.getByRole('button', { name: 'Ajouter à l’agenda' }).click();
  await expect(card.getByRole('button', { name: 'Ajouter à l’agenda' })).toHaveCount(0);

  await openCalendar(mailbox, page);
  await expect(page.getByRole('main').getByRole('button', { name: /^Concert du conservatoire/ })).toContainText(
    '20:00',
  );
});

test('a message without an invitation shows none', async ({ mailbox }) => {
  await mailbox.openConversation("Point d'équipe de jeudi");
  await expect(mailbox.reader.getByText('Vous participez ?')).toHaveCount(0);
});
