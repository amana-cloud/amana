import { test } from 'bun:test';
import assert from 'node:assert/strict';
import {
  forwardDraft,
  parseAddresses,
  prefixSubject,
  replyDraft,
  replyRecipients,
  splitQuote,
} from '../src/mail/compose.ts';

const names = { from: 'De', date: 'Date', subject: 'Objet', to: 'À', cc: 'Cc' };
const labels = {
  date: () => 'jeudi 3 décembre 2026 à 10:00',
  wrote: (date, who) => `Le ${date}, ${who ?? 'l’expéditeur'} a écrit :`,
  forwarded: '---------- Message transféré ----------',
  noSubject: '(Sans objet)',
  header: (name, value) => `${names[name]} : ${value}`,
};
const message = {
  id: 'm1',
  subject: 'Planning',
  from: [{ name: 'Hugo', email: 'hugo@amana.test' }],
  to: [{ email: 'support@amana.test' }, { email: 'lea@amana.test' }],
  cc: [{ email: 'SUPPORT@amana.test' }, { email: 'max@amana.test' }],
  replyTo: null,
  messageId: ['b@amana.test'],
  references: ['a@amana.test'],
  receivedAt: '2026-12-03T10:00:00Z',
  body: 'Bonjour,\n\nVoici le planning.\n\nLe mardi, Léa a écrit :\n> Tu l’as ?',
};

test('a reply goes to the sender, a reply to all adds the others in Cc but never me', () => {
  assert.deepEqual(replyRecipients(message, 'support@amana.test', false), {
    to: [{ name: 'Hugo', email: 'hugo@amana.test' }],
    cc: [],
  });
  assert.deepEqual(
    replyRecipients(message, 'support@amana.test', true).cc.map((a) => a.email),
    ['lea@amana.test', 'max@amana.test'],
  );
});

test('a reply honours Reply-To, and a reply to my own message goes to its recipients', () => {
  const viaList = { ...message, replyTo: [{ email: 'list@amana.test' }] };
  assert.deepEqual(replyRecipients(viaList, 'support@amana.test', false).to, [{ email: 'list@amana.test' }]);
  const mine = { ...message, from: [{ email: 'support@amana.test' }] };
  assert.deepEqual(replyRecipients(mine, 'support@amana.test', true), {
    to: message.to,
    cc: [{ email: 'max@amana.test' }],
  });
});

test('a reply quotes only what the author wrote, and threads under the original', () => {
  const draft = replyDraft(message, 'support@amana.test', false, labels);
  assert.equal(draft.subject, 'Re: Planning');
  assert.deepEqual(draft.inReplyTo, ['b@amana.test']);
  assert.deepEqual(draft.references, ['a@amana.test', 'b@amana.test']);
  assert.deepEqual(draft.answering, { id: 'm1', keyword: '$answered' });
  assert.equal(draft.body, '');
  assert.equal(
    draft.quote,
    'Le jeudi 3 décembre 2026 à 10:00, Hugo <hugo@amana.test> a écrit :\n> Bonjour,\n>\n> Voici le planning.',
  );
});

test('a forward keeps the attachments and the whole message under its headers', () => {
  const file = { blobId: 'b1', name: 'planning.pdf', type: 'application/pdf', size: 1200 };
  const draft = forwardDraft(message, [file], labels);
  assert.equal(draft.subject, 'Fwd: Planning');
  assert.deepEqual(draft.to, []);
  assert.deepEqual(draft.attachments, [file]);
  assert.deepEqual(draft.answering, { id: 'm1', keyword: '$forwarded' });
  assert.match(draft.quote, /^---------- Message transféré ----------\nDe : Hugo <hugo@amana.test>/);
  assert.match(draft.quote, /Cc : SUPPORT@amana.test, max@amana.test/);
  assert.ok(draft.quote.endsWith(message.body));
});

test('subject prefixes never pile up', () => {
  assert.equal(prefixSubject('RE : Planning', 'reply'), 'RE : Planning');
  assert.equal(prefixSubject('AW: Planning', 'reply'), 'AW: Planning');
  assert.equal(prefixSubject('TR: Planning', 'forward'), 'TR: Planning');
  assert.equal(prefixSubject('Re: Planning', 'forward'), 'Fwd: Re: Planning');
});

test('typed addresses parse with names, separators and duplicates, and bad ones are reported', () => {
  assert.deepEqual(parseAddresses('Léa <lea@amana.test>; max@amana.test,\n"Max" <MAX@amana.test>, nope'), {
    list: [{ name: 'Léa', email: 'lea@amana.test' }, { email: 'max@amana.test' }],
    invalid: ['nope'],
  });
});

test('the quote is the trailing block with its attribution line', () => {
  assert.deepEqual(splitQuote(message.body), {
    main: 'Bonjour,\n\nVoici le planning.',
    quote: 'Le mardi, Léa a écrit :\n> Tu l’as ?',
  });
  assert.deepEqual(splitQuote('Pas de citation'), { main: 'Pas de citation', quote: null });
});

test('a mailto link opens a message to its addresses, with its subject and text', async () => {
  const { parseMailto } = await import('../src/mail/compose.ts');
  const draft = parseMailto(
    'mailto:lea@amana.test,hugo@amana.test?cc=max@amana.test&subject=Caf%C3%A9%20demain&body=1+1',
  );
  assert.deepEqual(draft.to, [{ email: 'lea@amana.test' }, { email: 'hugo@amana.test' }]);
  assert.deepEqual(draft.cc, [{ email: 'max@amana.test' }]);
  assert.equal(draft.subject, 'Café demain');
  assert.equal(draft.body, '1+1');
});

test("the signature goes under what one writes and above a reply's quote", async () => {
  const { signed } = await import('../src/mail/compose.ts');
  assert.equal(signed('', 'Camille'), '\n\n-- \nCamille');
  assert.equal(
    signed('\n\nLe lundi, Léa a écrit :\n> Bonjour', 'Camille'),
    '\n\n-- \nCamille\n\nLe lundi, Léa a écrit :\n> Bonjour',
  );
  assert.equal(signed('Texte', '  '), 'Texte');
});

test('leaving a list: one click when the list allows it, else a message, else its page', async () => {
  const { unsubscribeFrom } = await import('../src/mail/compose.ts');
  const urls = ['mailto:leave@list.example', 'https://list.example/u/1'];
  assert.deepEqual(unsubscribeFrom(urls, 'List-Unsubscribe=One-Click'), {
    oneClick: 'https://list.example/u/1',
    mail: 'mailto:leave@list.example',
    web: 'https://list.example/u/1',
  });
  assert.equal(unsubscribeFrom(urls, null).oneClick, undefined);
  assert.equal(unsubscribeFrom([], null), null);
});

test('what is sent is what the person wrote, then the message it answers', async () => {
  const { fullBody } = await import('../src/mail/compose.ts');
  assert.equal(
    fullBody({ body: 'Merci !\n\n-- \nCamille\n\n', quote: 'Le lundi, Léa a écrit :\n> Bonjour' }),
    'Merci !\n\n-- \nCamille\n\nLe lundi, Léa a écrit :\n> Bonjour',
  );
  assert.equal(fullBody({ body: 'Seul', quote: '' }), 'Seul');
});
