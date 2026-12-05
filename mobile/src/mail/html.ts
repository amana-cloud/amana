import { type AnyNode, type Element, Element as ElementNode, isTag, isText } from 'domhandler';
import { DomUtils, parseDocument } from 'htmlparser2';

/**
 * Prepares a received HTML message for display in a WebView (or a sandboxed iframe on the web).
 *
 * Mail HTML is hostile by default, so the same layers as the web app guard it, each enough on its
 * own for its threat:
 *   1. Only known tags and attributes stay: no scripts, event handlers, forms, frames, SVG or
 *      MathML, no `javascript:` link, nothing from the head that acts on the page.
 *   2. Remote images stay out until the reader asks for them: loading one tells the sender the
 *      message was opened, and from where. Once asked, they come through Amana's server as data
 *      URLs, so the sender still never sees the reader's address.
 *   3. A Content-Security-Policy in the document blocks any other request and every script.
 *   4. The frame opens no link itself: the app takes each one (see HtmlBody).
 */

export type PrepareOptions = {
  /** Show the remote images the reader asked for, from `images`. */
  remoteImages: boolean;
  /** Remote images as fetched for the reader: data URLs by their URL. Any other stays out. */
  images?: Record<string, string>;
  /** Inline images (`cid:` references) as data URLs. */
  inline?: Record<string, string>;
  /** Keep the quoted message a reply ends with (see `hasQuote`). */
  showQuote?: boolean;
};

export type PreparedHtml = {
  /** A complete document. */
  document: string;
  /** Remote images left out: when more than zero, the reader offers to load them. */
  blockedImages: number;
  /** The URLs of the message's remote images, to fetch for the reader (at most MAX_IMAGES). */
  remoteImages: string[];
  /** The message ends with the one it replies to, which the reader may show or hide. */
  hasQuote: boolean;
};

/** More images than a message reasonably shows: past it, they are left out. */
export const MAX_IMAGES = 100;

/** Tags kept, attributes checked. Any other tag gives way to its content, except those in DROPPED. */
const ALLOWED = new Set(
  (
    'a abbr address area b bdi bdo big blockquote body br caption center cite code col colgroup dd del details ' +
    'dfn div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main map mark ' +
    'nav ol p picture pre q s samp section small source span strike strong sub summary sup table tbody td ' +
    'tfoot th thead time tr tt u ul var wbr'
  ).split(' '),
);
/** Tags taken out with their content: code, documents of their own, forms, and the head. */
const DROPPED = new Set(
  (
    'script style template iframe frame frameset object embed applet noscript noembed noframes xmp plaintext ' +
    'svg math form input button textarea select option optgroup datalist meta base link title audio video ' +
    'canvas dialog portal'
  ).split(' '),
);
const ATTRIBUTES = new Set(
  (
    'abbr align alt bgcolor border cellpadding cellspacing class color cols colspan coords dir face headers ' +
    'height hspace id lang media name nowrap reversed rows rowspan scope shape size sizes span start style ' +
    'summary title type valign value vspace width'
  ).split(' '),
);
/** Attributes holding a URL, each checked on its own. */
const URLS: Record<string, string[]> = {
  a: ['href'],
  area: ['href'],
  img: ['src', 'srcset'],
  source: ['srcset'],
  table: ['background'],
  td: ['background'],
  th: ['background'],
  tr: ['background'],
  body: ['background'],
};

/**
 * Where mail clients put the message a reply quotes: Apple Mail and Thunderbird, Gmail, Yahoo,
 * Proton, and Outlook, whose quote is its header and everything after it.
 */
function isQuote(e: Element) {
  const classes = ` ${e.attribs.class ?? ''} `;
  return (
    (e.name === 'blockquote' && e.attribs.type?.toLowerCase() === 'cite') ||
    /\s(gmail_quote|yahoo_quoted|protonmail_quote)\s/.test(classes)
  );
}
const isOutlookQuote = (e: Element) => e.attribs.id === 'divRplyFwdMsg' || e.attribs.id === 'appendonsend';

/** Raster image types, the only ones shown: an SVG is a document, with links and code of its own. */
const RASTER = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif']);
export function rasterType(type: string | null | undefined): string | null {
  const bare = (type ?? '').split(';')[0].trim().toLowerCase();
  const known = bare === 'image/jpg' || bare === 'image/pjpeg' ? 'image/jpeg' : bare;
  return RASTER.has(known) ? known : null;
}

/** Image sources the message carries itself. */
const LOCAL = /^(cid:|data:image\/(png|jpe?g|gif|webp|bmp|avif)[;,])/i;
/** CSS images: url(…), quoted or not (escapes are undone before, see neutralizeCss). */
const CSS_URL = /url\(\s*(['"]?)(.*?)\1\s*\)/gi;

/** An image source as an absolute http(s) URL, or null when it has none (relative, another scheme). */
function remoteUrl(source: string): string | null {
  const value = source.trim();
  const absolute = value.startsWith('//') ? `https:${value}` : value;
  return /^https?:\/\//i.test(absolute) ? absolute : null;
}

const SCHEME = /^[a-z][a-z\d+.-]*:/i;
/** A domain name as typed in a text: labels of letters (any script), digits and dashes, a TLD of letters. */
const DOMAIN = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+\p{L}{2,63}$/u;

/**
 * A link of a message as an absolute URL that opens something: web, mail or phone. Without a
 * scheme, "www.shop.example/offer" becomes https://www.shop.example/offer; a path has no target.
 * In-message anchors (#...) stay as they are.
 */
export function absoluteHref(href: string): string | null {
  const value = href.trim();
  if (value.startsWith('#')) {
    return value;
  }
  if (SCHEME.test(value)) {
    return /^(https?|mailto|tel):/i.test(value) ? value : null;
  }
  if (value.startsWith('//')) {
    return `https:${value}`;
  }
  const host = value.split(/[/?#]/)[0];
  return DOMAIN.test(host) ? `https://${value}` : null;
}

/** Query parameters that only tell a sender or an ad network who clicked. */
const TRACKING = new Set(
  (
    'fbclid gclid dclid gbraid wbraid msclkid yclid ttclid twclid igshid li_fat_id epik mc_cid mc_eid _hsenc ' +
    '_hsmi __hssc __hstc __hsfp hsctatracking mkt_tok oly_anon_id oly_enc_id vero_id vero_conv rb_clickid ' +
    's_cid _openstat ml_subscriber ml_subscriber_hash sc_cid wickedid'
  ).split(' '),
);

/** A web link without its tracking parameters (TRACKING, utm_*); any other link as it is. */
export function stripTracking(href: string): string {
  if (!/^https?:/i.test(href)) {
    return href;
  }
  const hash = href.indexOf('#');
  const fragment = hash < 0 ? '' : href.slice(hash);
  const rest = hash < 0 ? href : href.slice(0, hash);
  const mark = rest.indexOf('?');
  if (mark < 0) {
    return href;
  }
  const kept = rest
    .slice(mark + 1)
    .split('&')
    .filter((pair) => {
      const name = pair.split('=')[0].toLowerCase();
      return pair && !name.startsWith('utm_') && !TRACKING.has(name);
    });
  return rest.slice(0, mark) + (kept.length ? `?${kept.join('&')}` : '') + fragment;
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
      return code === 0 || code > 0x10ffff ? '�' : String.fromCodePoint(code);
    })
    .replace(/\\([^\n0-9a-f])/gi, '$1');
}

/**
 * A message's CSS, kept inside the message: nothing positioned over the frame or pinned while it
 * scrolls (a fake "sign in again" banner), no height taken from the viewport, which follows the
 * frame and so grows with it. Escapes and comments are undone first, as the browser would.
 */
export function neutralizeCss(css: string): string {
  return unescapeCss(css.replace(/\/\*[\s\S]*?\*\//g, ''))
    .replace(/\bposition\s*:\s*(fixed|sticky|-webkit-sticky|absolute)\b/gi, (_, value: string) => {
      return `position: ${POSITIONS[value.toLowerCase()]}`;
    })
    .replace(/\b((?:min-|max-)?height)\s*:\s*[^;}]*\d(?:\.\d+)?[dsl]?vh\b[^;}]*?(\s*)(?=[;}]|$)/gi, '$1: auto$2')
    .replace(/@import[^;]*;?/gi, '');
}

/** The message's own page: always light, as senders design for it. */
const BASE_STYLE = `
  html { color-scheme: light; -webkit-text-size-adjust: 100%; }
  body {
    margin: 0;
    padding: 0;
    background: #fff;
    color: #241f37;
    font: 16px/1.55 system-ui, -apple-system, Roboto, sans-serif;
    overflow-wrap: anywhere;
  }
  a { color: #6142b6; }
  img { max-width: 100%; height: auto; }
  img:not([src]) { visibility: hidden; }
  pre { white-space: pre-wrap; font: inherit; }
`;

/** Remote images come as data URLs, never straight from another server; scripts never run. */
const POLICY = "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:";

export function prepareHtml(html: string, options: PrepareOptions): PreparedHtml {
  const urls = new Set<string>();
  let blocked = 0;

  /** A remote image source as the reader's choice has it, or null when it stays out. */
  function swapImage(source: string): string | null {
    const url = remoteUrl(source);
    if (url && urls.size < MAX_IMAGES) {
      urls.add(url);
    }
    return (options.remoteImages && url && options.images?.[url]) || null;
  }
  function swapSource(source: string): string | null {
    const value = source.trim();
    if (/^cid:/i.test(value)) {
      return options.inline?.[value.slice(4).replace(/^<|>$/g, '')] ?? null;
    }
    if (LOCAL.test(value)) {
      return value;
    }
    return swapImage(value);
  }
  function swapCss(css: string): { css: string; dropped: boolean } {
    let dropped = false;
    const swapped = neutralizeCss(css).replace(CSS_URL, (_whole, _quote: string, source: string) => {
      const url = swapSource(source);
      if (url) {
        return `url("${url}")`;
      }
      if (!/^(cid|data):/i.test(source.trim())) {
        dropped = true;
      }
      return 'none';
    });
    return { css: swapped, dropped };
  }

  const styles: string[] = [];
  const doc = parseDocument(html);

  function clean(e: Element) {
    let dropped = false;
    const urlAttributes = URLS[e.name] ?? [];
    for (const [name, value] of Object.entries(e.attribs)) {
      if (urlAttributes.includes(name)) {
        continue;
      }
      if (!ATTRIBUTES.has(name)) {
        delete e.attribs[name];
      } else if (name === 'style') {
        const style = swapCss(value);
        dropped ||= style.dropped;
        e.attribs.style = style.css;
      }
    }
    for (const name of urlAttributes) {
      const value = e.attribs[name];
      if (value === undefined) {
        continue;
      }
      if (name === 'href') {
        const href = absoluteHref(value);
        if (href === null) {
          delete e.attribs.href;
        } else {
          e.attribs.href = stripTracking(href);
        }
      } else if (name === 'srcset') {
        const candidates = value.split(/,\s+/).flatMap((candidate) => {
          const [source, ...descriptor] = candidate.trim().split(/\s+/);
          const swapped = source ? swapSource(source) : null;
          if (!swapped && source && !/^(cid|data):/i.test(source)) {
            dropped = true;
          }
          return swapped ? [[swapped, ...descriptor].join(' ')] : [];
        });
        if (candidates.length) {
          e.attribs.srcset = candidates.join(', ');
        } else {
          delete e.attribs.srcset;
        }
      } else {
        const swapped = swapSource(value);
        if (swapped) {
          e.attribs[name] = swapped;
        } else {
          delete e.attribs[name];
          if (!/^(cid|data):/i.test(value.trim())) {
            dropped = true;
          }
        }
      }
    }
    if (dropped && !options.remoteImages) {
      blocked++;
    }
  }

  function walk(nodes: AnyNode[]) {
    for (const node of [...nodes]) {
      if (isText(node)) {
        continue;
      }
      if (!isTag(node)) {
        // Comments (Outlook's conditional ones included), CDATA and directives.
        DomUtils.removeElement(node);
        continue;
      }
      if (node.name === 'style') {
        const style = swapCss(DomUtils.textContent(node));
        if (style.dropped && !options.remoteImages) {
          blocked++;
        }
        styles.push(style.css);
        DomUtils.removeElement(node);
        continue;
      }
      if (DROPPED.has(node.name)) {
        DomUtils.removeElement(node);
        continue;
      }
      walk(node.children);
      if (ALLOWED.has(node.name)) {
        clean(node);
      } else {
        // An unknown tag (html, o:p, custom ones) gives way to its content.
        for (const child of [...node.children]) {
          DomUtils.prepend(node, child);
        }
        DomUtils.removeElement(node);
      }
    }
  }
  walk(doc.children);

  const body = doc.children.find((n): n is Element => isTag(n) && n.name === 'body');
  const root = body ?? doc;
  const quote = findQuote(root.children);
  if (quote && !options.showQuote) {
    for (const node of quote) {
      DomUtils.removeElement(node);
    }
  }

  // The body element itself: senders often set the background and spacing on it.
  const attributes = body
    ? DomUtils.getOuterHTML(new ElementNode('body', body.attribs), { encodeEntities: 'utf8' }).replace(/<\/body>$/, '')
    : '<body>';
  const inner = DomUtils.getOuterHTML(root.children, { encodeEntities: 'utf8' });
  const document = [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${POLICY}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<style>${BASE_STYLE}</style>`,
    // "<" has no use in CSS: escaped, a "</style>" in the content can't close the element.
    ...styles.map((css) => `<style>${css.replaceAll('<', '\\3C ')}</style>`),
    `</head>${attributes}${inner}</body></html>`,
  ].join('');
  return { document, blockedImages: blocked, remoteImages: [...urls], hasQuote: quote !== null };
}

/** Nodes in document order, each followed by its descendants. */
function flatten(nodes: AnyNode[], out: AnyNode[] = []): AnyNode[] {
  for (const node of nodes) {
    out.push(node);
    if (isTag(node)) {
      flatten(node.children, out);
    }
  }
  return out;
}

const blank = (nodes: AnyNode[]): boolean =>
  nodes.every((n) => (isText(n) ? !n.data.trim() : isTag(n) && n.name !== 'img' && blank(n.children)));

/**
 * The quote a reply ends with, as the nodes to take out: the first quote nothing but blank space
 * follows, or an Outlook header and everything after it. None when the reply is only a quote (a
 * forward): hiding it would leave nothing.
 */
function findQuote(top: AnyNode[]): AnyNode[] | null {
  const all = flatten(top);
  for (const [index, node] of all.entries()) {
    if (!isTag(node) || !(isQuote(node) || isOutlookQuote(node))) {
      continue;
    }
    const inside = new Set(flatten([node]));
    const after = all.slice(index + 1).filter((n) => !inside.has(n));
    const outlook = isOutlookQuote(node);
    if (!outlook && !blank(after.filter(isLeaf))) {
      continue;
    }
    const before = all.slice(0, index).filter((n) => !isAncestor(n, node));
    if (blank(before.filter(isLeaf))) {
      return null;
    }
    // Whole subtrees only: an ancestor of the quote stays, its later children go with it.
    return [node, ...(outlook ? after.filter((n) => !after.includes(n.parent as AnyNode)) : [])];
  }
  return null;
}
const isLeaf = (n: AnyNode) => !isTag(n) || n.name === 'img' || n.children.length === 0;
function isAncestor(candidate: AnyNode, node: AnyNode) {
  for (let p = node.parent; p; p = p.parent) {
    if (p === candidate) {
      return true;
    }
  }
  return false;
}

/** Elements that start a line of their own in the text version of a message. */
const BLOCKS = new Set(
  (
    'address article aside blockquote center dd div dl dt figcaption figure footer form header hr li main nav ' +
    'pre section tbody tfoot thead tr'
  ).split(' '),
);
/** Elements set apart by a blank line. */
const PARAGRAPHS = new Set('p h1 h2 h3 h4 h5 h6 ol ul table'.split(' '));
const SKIPPED = new Set(['head', 'script', 'style', 'template', 'title', 'noscript']);

export function htmlToText(html: string): string {
  let out = '';
  /** Ends the text so far with at least `count` line breaks. */
  const breakLine = (count: number) => {
    const trailing = out ? (out.match(/\n[ \n]*$/)?.[0].split('\n').length ?? 1) - 1 : count;
    out += '\n'.repeat(Math.max(0, count - trailing));
  };
  const walk = (nodes: AnyNode[]) => {
    for (const node of nodes) {
      if (isText(node)) {
        out += node.data.replace(/\s+/g, ' ');
      } else if (isTag(node) && !SKIPPED.has(node.name)) {
        if (node.name === 'br') {
          out += '\n';
          continue;
        }
        const gap = PARAGRAPHS.has(node.name) ? 2 : BLOCKS.has(node.name) ? 1 : 0;
        if (gap) {
          breakLine(gap);
        }
        if (node.name === 'li') {
          out += '- ';
        }
        walk(node.children);
        if (gap) {
          breakLine(gap);
        } else if (node.name === 'td' || node.name === 'th') {
          out += ' ';
        }
      }
    }
  };
  walk(parseDocument(html).children);
  return out
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * The host a web link leads to, as written in it. A host in another script ("раypal" with a
 * Cyrillic "р") is returned as it is, flagged `foreign`, for the reader to be warned.
 */
export function linkHost(href: string): { host: string; foreign: boolean } | null {
  const match = /^https?:\/\/(?:[^/?#@]*@)?(\[[^\]]*\]|[^/?#:]+)/i.exec(href.trim());
  if (!match) {
    return null;
  }
  const host = match[1].toLowerCase();
  return { host, foreign: /[\u0080-￿]/.test(host) || /(^|\.)xn--/.test(host) };
}

/** The domain a host belongs to, for comparing them ("www.bank.example" and "bank.example" are one). */
const bareHost = (host: string) =>
  host
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '');

/** True when a link's text reads like an address of another site than the one it leads to. */
export function misleadingText(text: string, host: string): boolean {
  const word = text.trim().replace(/[.,;:!?)]+$/, '');
  if (!word || /\s/.test(word)) {
    return false;
  }
  const typed = word.replace(/^[a-z][a-z\d+.-]*:\/\//i, '').split(/[/?#:@]/)[0];
  if (!DOMAIN.test(typed)) {
    return false;
  }
  return bareHost(typed) !== bareHost(host);
}
