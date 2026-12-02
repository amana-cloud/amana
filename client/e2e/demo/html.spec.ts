import { expect, type Page, test } from '@playwright/test';

/**
 * The sanitizer (src/html.ts), run in each real browser through the dev
 * server: what reaches the message frame, for hostile and ordinary HTML.
 */

interface Options {
  remoteImages: boolean;
  images?: Record<string, string>;
  inline?: Record<string, string>;
  showQuote?: boolean;
}

async function prepare(page: Page, html: string, options: Options = { remoteImages: false }) {
  return page.evaluate(
    async ([html, options]) => {
      // A variable path: resolved by the dev server in the page, not by the test's TypeScript.
      const path = '/src/html.ts';
      const { prepareHtml } = await import(/* @vite-ignore */ path);
      return prepareHtml(html, options) as {
        document: string;
        blockedImages: number;
        remoteImages: string[];
        hasQuote: boolean;
      };
    },
    [html, options] as const,
  );
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

test('removes scripts and event handlers', async ({ page }) => {
  const { document } = await prepare(
    page,
    '<p onclick="steal()">Bonjour</p><script>steal()</script><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" onerror="steal()"><svg><script>steal()</script></svg>',
  );
  expect(document).toContain('Bonjour');
  expect(document).not.toMatch(/<script|onclick|onerror|steal/i);
});

test('removes javascript: links, forms, and head elements that act on the page', async ({ page }) => {
  const { document } = await prepare(
    page,
    `<html><head>
      <meta http-equiv="refresh" content="0;url=https://evil.example">
      <base href="https://evil.example/"><link rel="stylesheet" href="https://evil.example/s.css">
    </head><body>
      <a href="javascript:steal()">Lien</a>
      <form action="https://evil.example/login"><input name="password"><button>Valider</button></form>
    </body></html>`,
  );
  expect(document).not.toMatch(/javascript:|<form|<input|<button|refresh|<base|<link|evil\.example/i);
});

test('hides remote images, relative ones included, and counts them', async ({ page }) => {
  const { document, blockedImages } = await prepare(
    page,
    `<img src="https://tracker.example/open.gif" alt="pixel">
     <img src="images/logo.png" alt="logo">
     <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="embedded">
     <table><tr><td background="https://tracker.example/bg.png">x</td></tr></table>
     <div style="background:url('https://tracker.example/div.png')">y</div>`,
  );
  expect(blockedImages).toBe(4);
  expect(document).not.toContain('tracker.example/open.gif');
  expect(document).not.toContain('images/logo.png');
  expect(document).not.toContain('tracker.example/bg.png');
  // Embedded images are part of the message: they stay.
  expect(document).toContain('data:image/gif');
  // The CSS background stays in the markup, the policy blocks it: no remote image source allowed.
  expect(document).toContain(`img-src data: blob:"`);
});

test('hides and counts the other remote images: a video still, a picture source', async ({ page }) => {
  const { document, blockedImages } = await prepare(
    page,
    `<video poster="https://tracker.example/still.png"></video>
     <picture><source srcset="https://tracker.example/wide.png 2x"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></picture>`,
  );
  expect(blockedImages).toBe(2);
  expect(document).not.toContain('tracker.example');
});

test('lists the remote images to fetch, from every place a message puts them', async ({ page }) => {
  const { remoteImages } = await prepare(
    page,
    `<img src="https://cdn.example/a.png" srcset="https://cdn.example/a2.png 2x">
     <img src="//cdn.example/b.png"><img src="relative.png">
     <table><tr><td background="http://cdn.example/c.png">x</td></tr></table>
     <video poster="https://cdn.example/d.png"></video>
     <div style="background: url('https://cdn.example/e.png')">y</div>
     <style>.f { background-image: url(https://cdn.example/f.png) }</style>`,
  );
  expect(remoteImages.sort()).toEqual(
    [
      'https://cdn.example/a.png',
      'https://cdn.example/a2.png',
      'https://cdn.example/b.png',
      'http://cdn.example/c.png',
      'https://cdn.example/d.png',
      'https://cdn.example/e.png',
      'https://cdn.example/f.png',
    ].sort(),
  );
});

test('shows remote images as fetched for the reader, never from their server', async ({ page }) => {
  const fetched = 'blob:http://127.0.0.1/1';
  const { document, blockedImages } = await prepare(
    page,
    `<img src="https://cdn.example/logo.png" srcset="https://cdn.example/logo2.png 2x, https://cdn.example/logo.png 1x">
     <img src="https://cdn.example/failed.png" alt="échec">
     <div style="background: url('https://cdn.example/logo.png')">y</div>
     <div style="background: url(https://cdn.example/failed.png) no-repeat">z</div>`,
    { remoteImages: true, images: { 'https://cdn.example/logo.png': fetched } },
  );
  expect(blockedImages).toBe(0);
  expect(document).toContain(`src="${fetched}" srcset="${fetched} 1x"`);
  expect(document).toContain(`background: url(&quot;${fetched}&quot;)`);
  expect(document).toContain('background: none no-repeat');
  expect(document).not.toContain('cdn.example');
  // Images come from memory only: the frame allows no other server.
  expect(document).toContain(`img-src data: blob:"`);
});

test('always sets a policy that allows no scripts, connections or frames', async ({ page }) => {
  const { document } = await prepare(page, '<p>Texte</p>', { remoteImages: true });
  expect(document).toMatch(/<meta http-equiv="Content-Security-Policy" content="default-src 'none';/);
  expect(document).not.toMatch(/script-src|connect-src|frame-src/);
});

test('shows inline images from their Content-ID, and drops unknown ones', async ({ page }) => {
  const { document } = await prepare(page, '<img src="cid:logo@banque" alt="logo"><img src="cid:missing@x" alt="x">', {
    remoteImages: false,
    inline: { 'logo@banque': 'blob:http://127.0.0.1:5317/1234' },
  });
  expect(document).toContain('src="blob:http://127.0.0.1:5317/1234"');
  expect(document).not.toContain('cid:');
});

test('opens links in a new tab without a referrer, but keeps in-message anchors', async ({ page }) => {
  const { document } = await prepare(page, '<a href="https://example.org">Site</a><a href="#bas">Bas</a>');
  expect(document).toContain('<a href="https://example.org" target="_blank" rel="noopener noreferrer">');
  expect(document).toContain('<a href="#bas">');
});

test('makes links without a scheme absolute when they name a domain, and drops the ones that would lead into the app', async ({
  page,
}) => {
  const { document } = await prepare(
    page,
    `<a href="www.shop.example/offre">Offre</a><a href="//cdn.example/doc">Doc</a>
     <a href="/account/delete">Compte</a><a href="../settings">Réglages</a><a href="#haut">Haut</a>`,
  );
  expect(document).toContain('href="https://www.shop.example/offre"');
  expect(document).toContain('href="https://cdn.example/doc"');
  expect(document).toContain('<a>Compte</a>');
  expect(document).toContain('<a>Réglages</a>');
  expect(document).toContain('<a href="#haut">');
});

test('takes tracking parameters out of links, and keeps the others', async ({ page }) => {
  const { document } = await prepare(
    page,
    '<a href="https://shop.example/p?id=7&amp;utm_source=news&amp;fbclid=xyz&amp;gclid=1&amp;mc_eid=2">Produit</a>',
  );
  expect(document).toContain('href="https://shop.example/p?id=7"');
});

test('opens image map areas in a new tab too', async ({ page }) => {
  const { document } = await prepare(
    page,
    '<img usemap="#m" alt="map"><map name="m"><area shape="rect" coords="0,0,10,10" href="https://link.example/area"></map>',
  );
  expect(document).toMatch(/href="https:\/\/link\.example\/area"[^>]*target="_blank"/);
});

test('removes SVG and MathML, with their links and images', async ({ page }) => {
  const { document, blockedImages } = await prepare(
    page,
    `<p>Texte</p>
     <svg><a xlink:href="https://link.example/xlink"><text y="20">XLink</text></a><image href="https://tracker.example/svg.png"></image></svg>
     <math><mi>x</mi></math>`,
  );
  expect(document).toContain('Texte');
  expect(document).not.toMatch(/<svg|<math|xlink|link\.example|tracker\.example/);
  expect(blockedImages).toBe(0);
});

test('keeps positioned and viewport-sized elements inside the message, escapes and comments included', async ({
  page,
}) => {
  const { document } = await prepare(
    page,
    `<html><head><style>
      .bar { position: fixed; top: 0 } .side { position:/* x */sticky } .hero { min-height: 100vh }
    </style></head><body>
      <div style="position: \\66 ixed; top: 0">Fixe</div>
      <div style="posi\\74ion: absolute">Absolu</div>
      <div style="height: calc(100dvh - 10px); color: red">Haut</div>
    </body></html>`,
  );
  expect(document).not.toMatch(/fixed|sticky|absolute|vh/);
  expect(document).toContain('.bar { position: static; top: 0 }');
  expect(document).toContain('.side { position: static }');
  expect(document).toContain('.hero { min-height: auto }');
  expect(document).toContain('style="position: relative"');
  expect(document).toContain('style="height: auto; color: red"');
});

test('hides the quote a reply ends with, from each mail client, until asked', async ({ page }) => {
  const quotes = [
    '<blockquote type="cite"><p>Cité</p></blockquote>',
    '<div class="gmail_quote"><blockquote><p>Cité</p></blockquote></div>',
    '<div class="yahoo_quoted"><p>Cité</p></div>',
    '<div class="protonmail_quote"><p>Cité</p></div>',
    // Outlook: a header, then the quoted message as siblings.
    '<div id="divRplyFwdMsg"><b>De :</b> Camille</div><div><p>Cité</p></div>',
    '<hr id="appendonsend"><div><p>Cité</p></div>',
  ];
  for (const quote of quotes) {
    const html = `<p>Réponse</p>${quote}`;
    const hidden = await prepare(page, html);
    expect(hidden.hasQuote, quote).toBe(true);
    expect(hidden.document).toContain('Réponse');
    expect(hidden.document, quote).not.toContain('Cité');
    const shown = await prepare(page, html, { remoteImages: false, showQuote: true });
    expect(shown.document).toContain('Cité');
  }
});

test('keeps a quote that the reply answers in between, or that is the whole message', async ({ page }) => {
  const inline = await prepare(page, '<blockquote type="cite">Question</blockquote><p>Réponse</p>');
  expect(inline.hasQuote).toBe(false);
  expect(inline.document).toContain('Question');
  const forward = await prepare(page, '<div class="gmail_quote">Message transféré</div>');
  expect(forward.hasQuote).toBe(false);
  expect(forward.document).toContain('Message transféré');
});

test('keeps the message styles', async ({ page }) => {
  const { document } = await prepare(
    page,
    '<html><head><style>.cta { color: #1d3a6e; }</style></head><body><p class="cta">Bonjour</p></body></html>',
  );
  expect(document).toContain('.cta { color: #1d3a6e; }');
});

test('does not let a style close its element', async ({ page }) => {
  const { document } = await prepare(
    page,
    '<html><head><style>p { color: #1d3a6e; } /* </style><script>steal()</script> */</style></head><body><p>Bonjour</p></body></html>',
  );
  expect(document).not.toMatch(/<script|steal/);
  expect(document).toContain('Bonjour');
});
