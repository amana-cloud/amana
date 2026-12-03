import type { Page } from '@playwright/test';
import { asUser } from '../stack/stack';
import { expect, type Mailbox, mailTest as test } from './calendar';

const SUBJECT = 'Invitation : Atelier design system';

/** Who the messages of the Sent folder with this subject went to, as the mail server keeps them. */
async function sentTo(username: string, subject: string): Promise<string[]> {
  const { accountId, jmap } = await asUser(username);
  const [[, sent]] = await jmap([['Mailbox/query', { accountId, filter: { role: 'sent' } }, 'm']]);
  const [, [, got]] = await jmap([
    ['Email/query', { accountId, filter: { inMailbox: sent.ids[0], subject } }, 'q'],
    ['Email/get', { accountId, '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' }, properties: ['to'] }, 'g'],
  ]);
  return (got.list as { to: { email: string }[] | null }[]).flatMap((e) => (e.to ?? []).map((a) => a.email));
}

test('an invitation is answered from its message, and the calendar has the answer', async ({ mailbox, page }) => {
  await mailbox.search.fill('atelier design');
  await mailbox.openConversation(SUBJECT);
  const card = mailbox.reader.getByRole('region', { name: 'Atelier design system' });
  await expect(card.getByText(/jeudi/i)).toBeVisible();
  const yes = card.getByRole('button', { name: 'Oui' });
  await expect(yes).toHaveAttribute('aria-pressed', 'false');
  await yes.click();
  await expect(yes).toHaveAttribute('aria-pressed', 'true');

  // The calendar's event has the same answer.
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

/** The calendar, from the mail, within the app. */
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
  await mailbox.search.fill('comité de lecture');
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
  await mailbox.search.fill('comité de lecture');
  await mailbox.openConversation('Annulé : Comité de lecture');
  const card = mailbox.reader.getByRole('region', { name: 'Comité de lecture' });
  await expect(card.getByText('Annulé par l’organisateur')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Oui' })).toHaveCount(0);
});

// Fixme: answering one occurrence the organizer never changed fails: the app adds an override with
// sendSchedulingMessages, and the mail server refuses that from an attendee ("Cannot modify property RDATE").
test.fixme('an occurrence is answered alone from the calendar, or with its series', async ({ mailbox, page }) => {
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
  await mailbox.search.fill('concert');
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

test('an invitation changed since says so, with nothing to answer', async ({ mailbox }) => {
  await mailbox.search.fill('atelier design');
  await mailbox.openConversation('Invitation : Atelier design system (première version)');
  const card = mailbox.reader.getByRole('region', { name: 'Atelier design system' });
  await expect(card.getByText('Cette invitation a été modifiée depuis')).toBeVisible();
  // As the calendar has it now: two hours, not the one first sent.
  await expect(card.getByText(/10:00.*12:00/)).toBeVisible();
  await expect(card.getByRole('button', { name: 'Oui' })).toHaveCount(0);
});

test('the organizer reads who answered what from a reply', async ({ mailbox }) => {
  await mailbox.search.fill('revue de la maquette');
  await mailbox.openConversation('Refusé : Revue de la maquette avec Léa');
  const card = mailbox.reader.getByRole('region', { name: 'Revue de la maquette avec Léa' });
  await expect(card.getByText('Léa Martin a refusé')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Oui' })).toHaveCount(0);
});

test('the organizer accepts the time someone invited proposes', async ({ mailbox, page }) => {
  await mailbox.search.fill('revue de la maquette');
  await mailbox.openConversation('Nouvel horaire proposé : Revue de la maquette avec Léa');
  const card = mailbox.reader.getByRole('region', { name: 'Revue de la maquette avec Léa' });
  await expect(card.getByText('Léa Martin propose un autre horaire :')).toBeVisible();
  await expect(card.getByText(/16:00.*17:30/)).toBeVisible();
  await card.getByRole('button', { name: 'Accepter cet horaire' }).click();
  await expect(card.getByText('Horaire accepté')).toBeVisible();

  await openCalendar(mailbox, page);
  await expect(page.getByRole('main').getByRole('button', { name: /^Revue de la maquette/ })).toContainText('16:00');
});

test('the organizer declines the time someone invited proposes, keeping its own', async ({ mailbox, page }) => {
  await mailbox.search.fill('revue de la maquette');
  await mailbox.openConversation('Nouvel horaire proposé : Revue de la maquette avec Léa');
  const card = mailbox.reader.getByRole('region', { name: 'Revue de la maquette avec Léa' });
  await card.getByRole('button', { name: 'Refuser' }).click();
  await expect(card.getByText('Horaire refusé : un message le dit à Léa Martin.')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Accepter cet horaire' })).toHaveCount(0);

  // Léa gets the answer, kept in Sent; the event keeps its time.
  await expect
    .poll(() => sentTo(mailbox.person.username, 'Horaire refusé : Revue de la maquette avec Léa'))
    .toEqual(['lea@studio-martin.example']);
  await openCalendar(mailbox, page);
  await expect(page.getByRole('main').getByRole('button', { name: /^Revue de la maquette/ })).not.toContainText(
    '16:00',
  );
});

test('a message without an invitation shows none', async ({ mailbox }) => {
  await mailbox.openConversation("Point d'équipe de jeudi");
  await expect(mailbox.reader.getByText('Vous participez ?')).toHaveCount(0);
});
