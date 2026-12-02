import DOMPurify from 'dompurify';
import { absoluteHref } from './links';

/**
 * Prepares a received HTML message for display in a sandboxed iframe.
 *
 * Mail HTML is hostile by default: scripts, tracking pixels, forms posing as
 * sign-in pages. Several layers, each enough on its own for its threat:
 *   1. DOMPurify removes scripts, event handlers, `javascript:` links, forms,
 *      SVG and MathML, and the head elements that act on the page (meta
 *      refresh, base, link).
 *   2. Remote images are taken out unless the reader asked for them: loading
 *      one tells the sender the message was opened, and from where.
 *   3. A Content-Security-Policy in the document blocks any other request
 *      (remote CSS, fonts, background images) the same way.
 *   4. The iframe itself is sandboxed without scripts (see MessageHtml).
 */

export interface PrepareOptions {
  /** Load images from other servers (the reader clicked "Show images"). */
  remoteImages: boolean;
  /** Inline images (`cid:` references) and the URLs serving their content. */
  inline?: Record<string, string>;
  /** Keep the quoted message a reply ends with (see `hasQuote`); left out otherwise. */
  showQuote?: boolean;
}

export interface PreparedHtml {
  /** Complete document, for the iframe's `srcdoc`. */
  document: string;
  /** Remote images left out: when more than zero, the reader offers to load them. */
  blockedImages: number;
  /** The message ends with the one it replies to, which the reader may show or hide. */
  hasQuote: boolean;
}

/**
 * Where mail clients put the message a reply quotes: Apple Mail and Thunderbird, Gmail, Yahoo,
 * Proton, and Outlook, whose quote is its header and everything after it.
 */
const QUOTES = 'blockquote[type="cite"], .gmail_quote, .yahoo_quoted, .protonmail_quote';
const OUTLOOK_QUOTES = '#divRplyFwdMsg, #appendonsend';

/**
 * The quote a reply ends with, as a range: the first quote nothing but blank space follows, from
 * the start of an Outlook header to the end. None when the reply is only a quote (a forward):
 * hiding it would leave nothing.
 */
function findQuote(body: HTMLElement): Range | null {
  const range = body.ownerDocument.createRange();
  for (const element of body.querySelectorAll(`${QUOTES}, ${OUTLOOK_QUOTES}`)) {
    range.setStartBefore(element);
    if (element.matches(OUTLOOK_QUOTES)) range.setEndAfter(body.lastChild ?? element);
    else range.setEndAfter(element);
    const after = body.ownerDocument.createRange();
    after.setStartAfter(element);
    after.setEndAfter(body.lastChild ?? element);
    if (!element.matches(OUTLOOK_QUOTES) && after.toString().trim()) continue;
    const before = body.ownerDocument.createRange();
    before.setStartBefore(body.firstChild ?? element);
    before.setEndBefore(element);
    const fragment = before.cloneContents();
    if (!fragment.textContent?.trim() && !fragment.querySelector('img')) return null;
    return range;
  }
  return null;
}

/** Image sources served by the message itself or the app; anything else is fetched from elsewhere. */
const LOCAL = /^(data|blob|cid):/i;
const REMOTE_CSS_URL = /url\(\s*['"]?\s*(https?:)?\/\//i;
/** Elements that navigate when clicked: left alone, they would load the target inside the message frame. */
const LINKS = new Set(['a', 'area']);

/** The message's own page: always light, as senders design for it, whatever the app's theme. */
function baseStyle(): string {
  // Read from the base tokens (raw values, the same in both themes).
  const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return `
    html { color-scheme: light; }
    body {
      margin: 0;
      padding: 0;
      background: ${token('--base-color-white') || '#fff'};
      color: ${token('--base-color-neutral-12') || '#23272c'};
      font: 15px/1.6 system-ui, sans-serif;
      overflow-wrap: anywhere;
      overflow-x: auto;
    }
    a { color: ${token('--base-color-green-4') || '#0f7a63'}; }
    img { max-width: 100%; height: auto; }
    /* A hidden remote image keeps its room (the layout doesn't jump) without a broken-image icon. */
    img:not([src]) { visibility: hidden; }
    pre { white-space: pre-wrap; }
  `;
}

/** Positions that take an element out of the message's flow, and what they become. */
const POSITIONS: Record<string, string> = {
  fixed: 'static',
  sticky: 'static',
  '-webkit-sticky': 'static',
  absolute: 'relative',
};

/** CSS escapes ("\66 ixed", "\i"), turned back into the characters they stand for. */
function unescapeCss(css: string): string {
  return css
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code === 0 || code > 0x10ffff ? '\uFFFD' : String.fromCodePoint(code);
    })
    .replace(/\\([^\n0-9a-f])/gi, '$1');
}

/**
 * A message's CSS, kept inside the message: nothing positioned over the frame or pinned while it
 * scrolls (a fake "sign in again" banner), no height taken from the viewport, which follows the
 * frame and so grows with it. Escapes and comments are undone first: to the browser, "posi\74ion"
 * is "position", and a comment between a property and its value is nothing.
 */
export function neutralizeCss(css: string): string {
  return unescapeCss(css.replace(/\/\*[\s\S]*?\*\//g, ''))
    .replace(/\bposition\s*:\s*(fixed|sticky|-webkit-sticky|absolute)\b/gi, (_, value: string) => {
      return `position: ${POSITIONS[value.toLowerCase()]}`;
    })
    .replace(/\b((?:min-|max-)?height)\s*:\s*[^;}]*\d(?:\.\d+)?[dsl]?vh\b[^;}]*?(\s*)(?=[;}]|$)/gi, '$1: auto$2');
}

/** A DOMPurify instance of our own: its hooks don't leak into other uses. */
const purify = DOMPurify(window);

/** State of the current `prepareHtml` call, read by the hooks (sanitizing is synchronous). */
let current: { options: PrepareOptions; blocked: number } | null = null;

purify.addHook('afterSanitizeAttributes', (node) => {
  if (!current || !(node instanceof Element)) return;
  const { options } = current;

  // Links and image map areas (SVG, and its own links, are gone: HTML only).
  let href = node.getAttribute('href');
  if (LINKS.has(node.nodeName.toLowerCase()) && href) {
    // A relative link would lead into Amana itself.
    href = absoluteHref(href);
    if (href === null) node.removeAttribute('href');
    else node.setAttribute('href', href);
  }
  if (LINKS.has(node.nodeName.toLowerCase()) && href && !href.startsWith('#')) {
    // Links open outside the app, without telling the target where they came from.
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }

  if (node.tagName === 'IMG') {
    const src = node.getAttribute('src') ?? '';
    if (src.toLowerCase().startsWith('cid:')) {
      const url = options.inline?.[src.slice(4)];
      if (url) node.setAttribute('src', url);
      else node.removeAttribute('src');
    } else if (src && !LOCAL.test(src) && !options.remoteImages) {
      // Relative sources included: they would resolve against the app's own server.
      node.removeAttribute('src');
      current.blocked++;
    }
    // Candidates of a responsive image are remote too: the src above is enough.
    node.removeAttribute('srcset');
  }

  // Other images: a video's still, the candidates of a <picture>.
  const remote = (url: string | null) => !!url && !LOCAL.test(url) && !options.remoteImages;
  const name = node.nodeName.toLowerCase();
  if (name === 'video' && remote(node.getAttribute('poster'))) {
    node.removeAttribute('poster');
    current.blocked++;
  }
  if (name === 'source' && node.hasAttribute('srcset')) {
    // The <img> inside the <picture> is enough, as for srcset above.
    if (remote(node.getAttribute('srcset'))) current.blocked++;
    node.removeAttribute('srcset');
  }

  // Table backgrounds from old-school newsletters.
  const background = node.getAttribute('background');
  if (background && !LOCAL.test(background) && !options.remoteImages) {
    node.removeAttribute('background');
    current.blocked++;
  }

  // CSS backgrounds stay, the policy blocks them: count them for the reader.
  const original = node.getAttribute('style');
  const style = original && neutralizeCss(original);
  if (style !== null && style !== original) node.setAttribute('style', style);
  if (style && REMOTE_CSS_URL.test(style) && !options.remoteImages) current.blocked++;
});

export function prepareHtml(html: string, options: PrepareOptions): PreparedHtml {
  current = { options, blocked: 0 };
  try {
    const root = purify.sanitize(html, {
      WHOLE_DOCUMENT: true,
      RETURN_DOM: true,
      // HTML only: SVG and MathML bring their own links, images and parsing quirks, and mail needs neither.
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select', 'option', 'meta', 'base', 'link', 'title'],
      // Forms are gone; these would still act on submit or navigate.
      FORBID_ATTR: ['action', 'formaction', 'http-equiv'],
    }) as HTMLElement;

    const styles = [...root.querySelectorAll('style')].map((style) => {
      style.remove();
      return neutralizeCss(style.textContent ?? '');
    });
    for (const css of styles) if (REMOTE_CSS_URL.test(css) && !options.remoteImages) current.blocked++;
    const element = root.querySelector('body') ?? root;
    const quote = findQuote(element);
    if (quote && !options.showQuote) quote.deleteContents();
    // The whole body element: senders often set the background and spacing on it.
    const body = element === root ? `<body>${root.innerHTML}</body>` : element.outerHTML;

    const images = options.remoteImages ? ' https: http:' : '';
    const policy = `default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:${images}`;
    const document = [
      '<!doctype html><html><head><meta charset="utf-8">',
      `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
      `<style>${baseStyle()}</style>`,
      // "<" has no use in CSS: escaped, a "</style>" in the content can't close the element.
      ...styles.map((css) => `<style>${css.replaceAll('<', '\\3C ')}</style>`),
      `</head>${body}</html>`,
    ].join('');
    return { document, blockedImages: current.blocked, hasQuote: quote !== null };
  } finally {
    current = null;
  }
}
