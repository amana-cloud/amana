import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { absoluteHref, htmlToText, neutralizeCss, prepareHtml, stripTracking } from '../src/mail/html.ts';

const body = (document) => document.slice(document.indexOf('</head>') + 7);
const prepare = (html, options = {}) => prepareHtml(html, { remoteImages: false, ...options });

test('scripts, handlers, forms, frames and SVG are taken out', () => {
  const { document } = prepare(
    `<p onclick="steal()">Bonjour</p><script>steal()</script><form action="https://evil.example">
     <input name="password"><button>Valider</button></form><iframe src="https://evil.example"></iframe>
     <svg><a href="javascript:steal()">x</a></svg><a href="javascript:steal()">lien</a><img src=x onerror=steal()>`,
  );
  const out = body(document);
  assert.match(out, /<p>Bonjour<\/p>/);
  for (const bad of ['script', 'onclick', 'onerror', '<form', '<input', '<button', '<iframe', '<svg', 'javascript:']) {
    assert.ok(!out.includes(bad), `${bad} left in ${out}`);
  }
  assert.match(out, /<a>lien<\/a>/);
});

test('the document blocks scripts and every request but its own data', () => {
  const { document } = prepare('<p>x</p>');
  assert.match(document, /default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:/);
});

test('remote images stay out until asked for, then come from what Amana fetched', () => {
  const html = `<img src="https://track.example/p.gif"><div style="background:url('https://cdn.example/bg.png')">x</div>`;
  const blocked = prepare(html);
  assert.equal(blocked.blockedImages, 2);
  assert.deepEqual(blocked.remoteImages, ['https://track.example/p.gif', 'https://cdn.example/bg.png']);
  assert.ok(!blocked.document.includes('track.example'));
  assert.ok(!blocked.document.includes('cdn.example'));

  const shown = prepare(html, {
    remoteImages: true,
    images: { 'https://track.example/p.gif': 'data:image/gif;base64,R0lG' },
  });
  assert.equal(shown.blockedImages, 0);
  assert.match(shown.document, /<img src="data:image\/gif;base64,R0lG">/);
  assert.ok(!shown.document.includes('cdn.example'));
});

test('inline images come from the message, SVG data stays out', () => {
  const { document, blockedImages } = prepare(
    `<img src="cid:logo@amana"><img src="data:image/svg+xml;base64,PHN2Zz4="><img src="data:image/png;base64,iVBO">`,
    { inline: { 'logo@amana': 'data:image/png;base64,AAAA' } },
  );
  assert.match(document, /<img src="data:image\/png;base64,AAAA">/);
  assert.ok(!document.includes('svg+xml'));
  assert.match(document, /data:image\/png;base64,iVBO/);
  assert.equal(blockedImages, 0);
});

test('head styles are kept, made harmless, and cannot close their element', () => {
  const { document } = prepare(
    `<html><head><title>T</title><style>.b{position:fixed;height:100vh} @import url(https://x.example/a.css); p{content:"</style><script>x</script>"}</style></head><body bgcolor="#eee" onload="x()"><p class="b">ok</p></body></html>`,
  );
  assert.match(document, /\.b\{position: static;height: auto\}/);
  assert.ok(!document.includes('@import'));
  assert.ok(!document.includes('</style><script>'));
  assert.ok(!document.includes('<title>'));
  assert.match(document, /<body bgcolor="#eee"><p class="b">ok<\/p><\/body>/);
});

test('links become absolute and lose their tracking parameters', () => {
  assert.equal(absoluteHref('www.shop.example/offer'), 'https://www.shop.example/offer');
  assert.equal(absoluteHref('//cdn.example/x'), 'https://cdn.example/x');
  assert.equal(absoluteHref('../account'), null);
  assert.equal(absoluteHref('data:text/html,x'), null);
  assert.equal(absoluteHref('mailto:lea@amana.test'), 'mailto:lea@amana.test');
  assert.equal(
    stripTracking('https://shop.example/p?id=4&utm_source=news&fbclid=abc#top'),
    'https://shop.example/p?id=4#top',
  );
  assert.equal(stripTracking('https://shop.example/p?utm_medium=mail'), 'https://shop.example/p');
  const { document } = prepare(`<a href="https://shop.example/?gclid=1" target="_top">Voir</a>`);
  assert.match(document, /<a href="https:\/\/shop.example\/">Voir<\/a>/);
});

test('escaped CSS is read as the browser reads it', () => {
  assert.equal(neutralizeCss('posi\\74ion: \\66 ixed'), 'position: static');
});

test('the quote a reply ends with hides until asked for', () => {
  const html = `<div>Merci !</div><div class="gmail_quote">Le mardi, Léa a écrit :<blockquote>Tu l'as ?</blockquote></div>`;
  const hidden = prepare(html);
  assert.ok(hidden.hasQuote);
  assert.ok(!hidden.document.includes('Léa'));
  assert.match(hidden.document, /Merci !/);
  assert.match(prepare(html, { showQuote: true }).document, /Léa a écrit/);
});

test('an Outlook reply hides its header and everything after it', () => {
  const html = `<p>Oui</p><div id="divRplyFwdMsg">De : Léa</div><div>Message d'origine</div>`;
  const { document, hasQuote } = prepare(html);
  assert.ok(hasQuote);
  assert.match(document, /Oui/);
  assert.ok(!document.includes('Léa'));
  assert.ok(!document.includes('origine'));
});

test('a forward, only a quote, keeps it', () => {
  const { document, hasQuote } = prepare(`<blockquote type="cite">Texte transféré</blockquote>`);
  assert.equal(hasQuote, false);
  assert.match(document, /Texte transféré/);
});

test('the text of an HTML message keeps its paragraphs, lines and list items apart', () => {
  const text = htmlToText(
    `<html><head><style>p{color:red}</style></head><body><p>Bonjour,</p><div>Le lundi, Léa a écrit :<blockquote>Tu l'as ?</blockquote></div>
     Ligne 1<br>Ligne 2<ul><li>Un</li><li>Deux</li></ul><table><tr><td>A</td><td>B</td></tr></table></body></html>`,
  );
  assert.equal(text, "Bonjour,\n\nLe lundi, Léa a écrit :\nTu l'as ?\nLigne 1\nLigne 2\n\n- Un\n- Deux\n\nA B");
});

test('a link shows where it really leads, and warns when its text names another site', async () => {
  const { linkHost, misleadingText } = await import('../src/mail/html.ts');
  assert.deepEqual(linkHost('https://user@Bank.example:443/login'), { host: 'bank.example', foreign: false });
  assert.deepEqual(linkHost('https://раypal.com/'), { host: 'раypal.com', foreign: true });
  assert.equal(linkHost('mailto:lea@amana.test'), null);
  assert.ok(misleadingText('www.paypal.com', 'evil.example'));
  assert.ok(misleadingText('https://bank.example/login', 'bank-secure.example'));
  assert.ok(!misleadingText('www.bank.example', 'bank.example'));
  assert.ok(!misleadingText('Cliquez ici', 'evil.example'));
});
