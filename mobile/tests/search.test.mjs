import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { collectContacts, completeAddress, suggestContacts } from '../src/mail/compose.ts';
import { matchesWords, plainWords, searchFilter } from '../src/mail/search.ts';

const folder = (role) => ({ inbox: 'I', archive: 'A', junk: 'J' })[role];
const now = Date.parse('2026-12-05T12:00:00Z');

test('operators become JMAP conditions, free words full-text ones', () => {
  assert.deepEqual(searchFilter('from:léa is:unread devis', folder, now), {
    operator: 'AND',
    conditions: [{ from: 'léa' }, { notKeyword: '$seen' }, { text: 'devis' }],
  });
  assert.deepEqual(searchFilter('subject:"point hebdo" has:attachment', folder, now), {
    operator: 'AND',
    conditions: [{ subject: 'point hebdo' }, { hasAttachment: true }],
  });
  assert.deepEqual(searchFilter('in:archive OR is:starred', folder, now), {
    operator: 'OR',
    conditions: [{ inMailbox: 'A' }, { hasKeyword: '$flagged' }],
  });
  assert.deepEqual(searchFilter('-from:max', folder, now), { operator: 'NOT', conditions: [{ from: 'max' }] });
  assert.deepEqual(searchFilter('to:hugo', folder, now), {
    operator: 'OR',
    conditions: [{ to: 'hugo' }, { cc: 'hugo' }],
  });
});

test('dates and sizes', () => {
  assert.deepEqual(searchFilter('after:2026/12/01', folder, now), { after: '2026-12-01T00:00:00.000Z' });
  assert.deepEqual(searchFilter('older_than:7d', folder, now), { before: '2026-11-28T12:00:00.000Z' });
  assert.deepEqual(searchFilter('larger:2M', folder, now), { minSize: 2 * 1024 * 1024 + 1 });
  assert.deepEqual(searchFilter('smaller:500k', folder, now), { maxSize: 500 * 1024 });
});

test('free words are also looked for in loaded messages, accents and case aside', () => {
  assert.deepEqual(plainWords('Equipe reunion'), ['equipe', 'reunion']);
  assert.equal(plainWords('from:léa reunion'), null);
  const m = { subject: 'Réunion d’équipe', preview: 'Mardi', from: [{ name: 'Léa', email: 'lea@amana.test' }], to: [] };
  assert.ok(matchesWords(m, ['equipe', 'reunion']));
  assert.ok(matchesWords(m, ['lea']));
  assert.ok(!matchesWords(m, ['jeudi']));
});

test('suggestions put whom one writes with most and lately first, by word start', () => {
  const contacts = collectContacts(
    [
      {
        receivedAt: '2026-12-04T10:00:00Z',
        from: [{ name: 'Camille Laurent', email: 'camille@amana.test' }],
        to: [{ email: 'lea@amana.test' }],
      },
      {
        receivedAt: '2026-12-03T10:00:00Z',
        from: [{ name: 'Léa Martin', email: 'lea@amana.test' }],
        to: [{ email: 'camille@amana.test' }],
      },
      {
        receivedAt: '2025-01-03T10:00:00Z',
        from: [{ name: 'Laurent Petit', email: 'laurent@amana.test' }],
        to: [{ email: 'camille@amana.test' }],
      },
    ],
    'camille@amana.test',
    now,
  );
  assert.deepEqual(
    contacts.map((c) => c.email),
    ['lea@amana.test', 'laurent@amana.test'],
  );
  assert.equal(contacts[0].name, 'Léa Martin');
  assert.deepEqual(
    suggestContacts(contacts, 'lau', []).map((c) => c.email),
    ['laurent@amana.test'],
  );
  assert.deepEqual(
    suggestContacts(contacts, 'LEA', []).map((c) => c.email),
    ['lea@amana.test'],
  );
  assert.deepEqual(suggestContacts(contacts, 'lea', [{ email: 'LEA@amana.test' }]), []);
  assert.equal(completeAddress('hugo@amana.test, lé', contacts[0]), 'hugo@amana.test, Léa Martin <lea@amana.test>, ');
});
