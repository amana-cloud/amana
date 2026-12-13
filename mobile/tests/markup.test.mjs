import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { inline, parse, plain } from '../src/timu/markup.ts';

const text = (t) => ({ kind: 'text', text: t });

test('bold, italic, struck and code are read where people type them', () => {
  assert.deepEqual(inline('**vite** et *bien*'), [
    { kind: 'bold', children: [text('vite')] },
    text(' et '),
    { kind: 'italic', children: [text('bien')] },
  ]);
  assert.deepEqual(inline('_ici_ ~~là~~'), [
    { kind: 'italic', children: [text('ici')] },
    text(' '),
    { kind: 'strike', children: [text('là')] },
  ]);
  // Nothing inside code is markup.
  assert.deepEqual(inline('lancer `cargo **test**`'), [text('lancer '), { kind: 'code', text: 'cargo **test**' }]);
});

test('a word’s own underscores and stars, and marks around spaces, are no marks', () => {
  assert.deepEqual(inline('snake_case_name'), [text('snake_case_name')]);
  assert.deepEqual(inline('2 * 3 * 4'), [text('2 * 3 * 4')]);
  assert.deepEqual(inline('** pas gras **'), [text('** pas gras **')]);
});

test('web and email addresses become links, their sentence’s punctuation left out', () => {
  assert.deepEqual(inline('Voir https://example.org/a_b_c. Merci'), [
    text('Voir '),
    { kind: 'link', text: 'https://example.org/a_b_c', href: 'https://example.org/a_b_c' },
    text('. Merci'),
  ]);
  assert.deepEqual(inline('www.amana.test'), [
    { kind: 'link', text: 'www.amana.test', href: 'https://www.amana.test' },
  ]);
  assert.deepEqual(inline('lea@amana.test'), [{ kind: 'link', text: 'lea@amana.test', href: 'mailto:lea@amana.test' }]);
});

test('blocks: paragraphs, code, quotes and lists', () => {
  const blocks = parse(
    'Bonjour\nà tous\n\n```\nlet x = 1;\n**pas gras**\n```\n> cité\n> encore\n- un\n- deux\n3. trois\n4. quatre',
  );
  assert.deepEqual(blocks, [
    { kind: 'paragraph', lines: [[text('Bonjour')], [text('à tous')]] },
    { kind: 'code', text: 'let x = 1;\n**pas gras**' },
    { kind: 'quote', blocks: [{ kind: 'paragraph', lines: [[text('cité')], [text('encore')]] }] },
    { kind: 'list', ordered: false, start: 1, items: [[text('un')], [text('deux')]] },
    { kind: 'list', ordered: true, start: 3, items: [[text('trois')], [text('quatre')]] },
  ]);
  // A fence never closed runs to the end.
  assert.deepEqual(parse('```\ncode'), [{ kind: 'code', text: 'code' }]);
});

test('the plain text is what shows once the marks are read', () => {
  assert.equal(plain('**Important** : voir `README`\n- un'), 'Important : voir README\nun');
});

test('the organization’s own emojis are named between colons, a time is not', () => {
  assert.deepEqual(inline('Bravo :shipit: !'), [text('Bravo '), { kind: 'custom', name: 'shipit' }, text(' !')]);
  assert.deepEqual(inline('à 10:30:00'), [text('à 10:30:00')]);
  assert.equal(plain('**Go** :shipit:'), 'Go :shipit:');
});
