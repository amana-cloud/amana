import DOMPurify from 'dompurify';
import { absoluteHref, stripTracking } from './links';

/**
 * Prepares a received HTML message for display in a sandboxed iframe.
 *
 * Mail HTML is hostile by default: scripts, tracking pixels, forms posing as
 * sign-in pages. Several layers, each enough on its own for its threat:
 *   1. DOMPurify removes scripts, event handlers, `javascript:` links, forms,
 *      SVG and MathML, and the head elements that act on the page (meta
 *      refresh, base, link).
 *   2. Remote images are taken out unless the reader asked for them: loading
 *      one tells the sender the message was opened, and from where. Once
 *      asked, they come through Amana's server (outbound.rs in sync/), as
 *      object URLs: the sender still never sees the reader's address.
 *   3. A Content-Security-Policy in the document blocks any other request
 *      (remote CSS, fonts, images that would slip through) the same way.
 *   4. The iframe itself is sandboxed without scripts (see MessageHtml).
 */

export interface PrepareOptions {
  /** Show images from other servers (the reader clicked "Show images"), from `images`. */
  remoteImages: boolean;
  /** Remote images as fetched for the reader: object URLs by their URL. Any other is left out. */
  images?: Record<string, string>;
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
  /** The URLs of the message's remote images, to fetch for the reader (at most MAX_IMAGES). */
  remoteImages: string[];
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
    if (element.matches(OUTLOOK_QUOTES)) {
      range.setEndAfter(body.lastChild ?? element);
    } else {
      range.setEndAfter(element);
    }
    const after = body.ownerDocument.createRange();
    after.setStartAfter(element);
    after.setEndAfter(body.lastChild ?? element);
    if (!element.matches(OUTLOOK_QUOTES) && after.toString().trim()) {
      continue;
    }
    const before = body.ownerDocument.createRange();
    before.setStartBefore(body.firstChild ?? element);
    before.setEndBefore(element);
    const fragment = before.cloneContents();
    if (!fragment.textContent?.trim() && !fragment.querySelector('img')) {
      return null;
    }
    return range;
  }
  return null;
}

/** Image sources served by the message itself or the app; anything else is fetched from elsewhere. */
const LOCAL = /^(data|blob|cid):/i;
/** CSS images: url(…), quoted or not (escapes are undone before, see neutralizeCss). */
const CSS_URL = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;
/** More images than a message reasonably shows: past it, they are left out. */
const MAX_IMAGES = 100;

/** An image source as an absolute http(s) URL, or null when it has none (relative, another scheme). */
function remoteUrl(source: string): string | null {
  const value = source.trim();
  const absolute = value.startsWith('//') ? `https:${value}` : value;
  return /^https?:\/\//i.test(absolute) ? absolute : null;
}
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
let current: { options: PrepareOptions; blocked: number; urls: Set<string> } | null = null;

/**
 * A remote image source, as the reader's choice has it: its object URL once fetched, or null when it
 * stays out (not asked for, not fetched, relative). Its URL is noted for fetching either way.
 */
function swapImage(source: string): string | null {
  if (!current) {
    return null;
  }
  const url = remoteUrl(source);
  if (url && current.urls.size < MAX_IMAGES) {
    current.urls.add(url);
  }
  return (current.options.remoteImages && url && current.options.images?.[url]) || null;
}

/** An attribute holding one image source, swapped (see swapImage); true when one was taken out. */
function swapAttribute(node: Element, name: string): boolean {
  const value = node.getAttribute(name);
  if (!value || LOCAL.test(value)) {
    return false;
  }
  const swapped = swapImage(value);
  if (swapped) {
    node.setAttribute(name, swapped);
  } else {
    node.removeAttribute(name);
  }
  return !swapped;
}

/** A srcset: each candidate swapped, the ones left out dropped; true when one was taken out. */
function swapSrcset(node: Element): boolean {
  const value = node.getAttribute('srcset');
  if (!value) {
    return false;
  }
  let dropped = false;
  const candidates = value
    .split(/,\s+/)
    .map((candidate) => {
      const [source, ...descriptor] = candidate.trim().split(/\s+/);
      if (LOCAL.test(source)) {
        return candidate.trim();
      }
      const swapped = swapImage(source);
      if (!swapped) {
        dropped = true;
      }
      return swapped && [swapped, ...descriptor].join(' ');
    })
    .filter(Boolean);
  if (candidates.length > 0) {
    node.setAttribute('srcset', candidates.join(', '));
  } else {
    node.removeAttribute('srcset');
  }
  return dropped;
}

/** CSS with its remote images swapped, or "none" in their place; whether one was taken out. */
function swapCss(css: string): { css: string; dropped: boolean } {
  let dropped = false;
  const swapped = css.replace(CSS_URL, (whole, _quote: string, source: string) => {
    if (LOCAL.test(source.trim())) {
      return whole;
    }
    const url = swapImage(source);
    if (url) {
      return `url("${url}")`;
    }
    dropped = true;
    return 'none';
  });
  return { css: swapped, dropped };
}

purify.addHook('afterSanitizeAttributes', (node) => {
  if (!current || !(node instanceof Element)) {
    return;
  }
  const { options } = current;

  // Links and image map areas (SVG, and its own links, are gone: HTML only).
  let href = node.getAttribute('href');
  if (LINKS.has(node.nodeName.toLowerCase()) && href) {
    // A relative link would lead into Amana itself; a tracking parameter tells who clicked.
    href = absoluteHref(href);
    if (href !== null) {
      href = stripTracking(href);
    }
    if (href === null) {
      node.removeAttribute('href');
    } else {
      node.setAttribute('href', href);
    }
  }
  if (LINKS.has(node.nodeName.toLowerCase()) && href && !href.startsWith('#')) {
    // Links open outside the app, without telling the target where they came from.
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }

  // Remote images, relative ones included (they would resolve against the app's own server):
  // left out until the reader asks, then swapped for what Amana fetched for them.
  let dropped = 0;
  const name = node.nodeName.toLowerCase();
  if (name === 'img') {
    const src = node.getAttribute('src') ?? '';
    if (src.toLowerCase().startsWith('cid:')) {
      const url = options.inline?.[src.slice(4)];
      if (url) {
        node.setAttribute('src', url);
      } else {
        node.removeAttribute('src');
      }
    } else if (swapAttribute(node, 'src')) {
      dropped++;
    }
    // Its other candidates: the src above is counted already.
    swapSrcset(node);
  }
  // A video's still, the candidates of a <picture>, old-school table backgrounds.
  if (name === 'video' && swapAttribute(node, 'poster')) {
    dropped++;
  }
  if (name === 'source' && swapSrcset(node)) {
    dropped++;
  }
  if (swapAttribute(node, 'background')) {
    dropped++;
  }

  const original = node.getAttribute('style');
  if (original !== null) {
    const style = swapCss(neutralizeCss(original));
    if (style.dropped) {
      dropped++;
    }
    if (style.css !== original) {
      node.setAttribute('style', style.css);
    }
  }
  if (!options.remoteImages) {
    current.blocked += dropped;
  }
});

export function prepareHtml(html: string, options: PrepareOptions): PreparedHtml {
  current = { options, blocked: 0, urls: new Set() };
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
      const swapped = swapCss(neutralizeCss(style.textContent ?? ''));
      if (swapped.dropped && current && !options.remoteImages) {
        current.blocked++;
      }
      return swapped.css;
    });
    const element = root.querySelector('body') ?? root;
    const quote = findQuote(element);
    if (quote && !options.showQuote) {
      quote.deleteContents();
    }
    // The whole body element: senders often set the background and spacing on it.
    const body = element === root ? `<body>${root.innerHTML}</body>` : element.outerHTML;

    // Remote images come as object URLs: never straight from another server.
    const policy = "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:";
    const document = [
      '<!doctype html><html><head><meta charset="utf-8">',
      `<meta http-equiv="Content-Security-Policy" content="${policy}">`,
      `<style>${baseStyle()}</style>`,
      // "<" has no use in CSS: escaped, a "</style>" in the content can't close the element.
      ...styles.map((css) => `<style>${css.replaceAll('<', '\\3C ')}</style>`),
      `</head>${body}</html>`,
    ].join('');
    return { document, blockedImages: current.blocked, remoteImages: [...current.urls], hasQuote: quote !== null };
  } finally {
    current = null;
  }
}
