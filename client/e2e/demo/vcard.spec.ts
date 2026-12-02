import { expect, test } from '@playwright/test';

/** vCard files of older apps: 2.1's quoted-printable, 3.0's photos in base64, folded lines. */
test('cards of vCard 2.1 and 3.0 are read', async ({ page }) => {
  await page.goto('/');
  const cards = await page.evaluate(async (text) => {
    // A variable path: resolved by the dev server in the page, not by the test's TypeScript.
    const path = '/src/addressbook/exchange.ts';
    const { parseVCards } = await import(/* @vite-ignore */ path);
    return parseVCards(text) as {
      givenName: string;
      surname: string;
      note: string;
      photo?: string;
      phones: string[];
    }[];
  }, [
    'BEGIN:VCARD',
    'VERSION:2.1',
    'N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:L=C3=A9ger;Ren=C3=A9;;;',
    'TEL;CELL:+33 6 99 88 77 66',
    'NOTE;ENCODING=QUOTED-PRINTABLE:Premi=C3=A8re ligne=0D=0A=',
    'Seconde ligne',
    'END:VCARD',
    'BEGIN:VCARD',
    'VERSION:3.0',
    'FN:Zoé Roux',
    'PHOTO;ENCODING=b;TYPE=PNG:iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN8z8BQDwAEhQGAhKmMIQAAAA',
    ' BJRU5ErkJggg==',
    'END:VCARD',
  ].join('\r\n'));
  expect(cards[0]).toMatchObject({ givenName: 'René', surname: 'Léger', phones: ['+33 6 99 88 77 66'] });
  expect(cards[0].note).toBe('Première ligne\r\nSeconde ligne');
  expect(cards[1]).toMatchObject({ givenName: 'Zoé', surname: 'Roux' });
  expect(cards[1].photo).toMatch(/^data:image\/png;base64,iVBOR.*ggg==$/);
});
