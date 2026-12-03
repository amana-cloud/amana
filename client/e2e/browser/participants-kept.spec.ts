import { expect, test } from '@playwright/test';

/** Participants another app described more fully than the form does keep what it said. */
test('an event changed keeps its participants’ roles, kind, comment and delegation', async ({ page }) => {
  await page.goto('/');
  const participants = await page.evaluate(async () => {
    // A variable path: resolved by the dev server in the page, not by the test's TypeScript.
    const path = '/src/calendar/recurrence.ts';
    const { participantsFor } = await import(/* @vite-ignore */ path);
    const previous = {
      o: {
        '@type': 'Participant',
        name: 'Moi',
        calendarAddress: 'mailto:moi@amana.test',
        roles: { owner: true, chair: true },
        participationStatus: 'accepted',
      },
      room: {
        '@type': 'Participant',
        name: 'Salle Jaune',
        calendarAddress: 'mailto:salle-jaune@amana.test',
        kind: 'location',
        roles: { attendee: true },
        participationStatus: 'accepted',
      },
      lea: {
        '@type': 'Participant',
        name: 'Léa Martin',
        calendarAddress: 'mailto:lea@studio-martin.example',
        roles: { optional: true },
        participationStatus: 'delegated',
        delegatedTo: { 'mailto:hugo@studio-martin.example': true },
        participationComment: 'Hugo viendra à ma place',
      },
    };
    const invited = [
      { name: 'Salle Jaune', email: 'salle-jaune@amana.test' },
      { name: 'Léa Martin', email: 'lea@studio-martin.example' },
      { name: 'Nina', email: 'nina@example.org' },
    ];
    return participantsFor(invited, { name: 'Moi', email: 'moi@amana.test' }, previous).participants as Record<
      string,
      Record<string, unknown>
    >;
  });
  expect(participants.o.roles).toEqual({ attendee: true, owner: true, chair: true });
  expect(participants.room.kind).toBe('location');
  expect(participants.lea.roles).toEqual({ optional: true });
  expect(participants.lea.participationStatus).toBe('delegated');
  expect(participants.lea.delegatedTo).toEqual({ 'mailto:hugo@studio-martin.example': true });
  expect(participants.lea.participationComment).toBe('Hugo viendra à ma place');
  expect(participants.p1.participationStatus).toBe('needs-action');
});
