import { parseAddresses } from './contacts';
import type { Contact, Draft } from './types';

/**
 * Links found in received mail: where they really go, and what to open in Amana instead (mailto).
 */

/** What a link is: a message to write, a page to open, or nothing Amana opens. */
export type LinkTarget =
  | { kind: 'mail'; draft: Partial<Draft> }
  | { kind: 'web'; url: string; host: string }
  | { kind: 'other' };

/** The addresses of a mailto list (comma-separated, percent-encoded), named as typed ones are. */
function addresses(list: string): Contact[] {
  return parseAddresses(safeDecode(list), []).filter((c) => /^[^\s@<>]+@[^\s@<>]+$/.test(c.email));
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A mailto: URI (RFC 6068) as a draft: recipients, subject and text. */
export function parseMailto(href: string): Partial<Draft> {
  const [path, query = ''] = href.replace(/^mailto:/i, '').split('?', 2);
  const draft: Partial<Draft> = { to: addresses(path), cc: [] };
  // Not URLSearchParams: "+" is a plus in a mailto, not a space.
  for (const pair of query.split('&')) {
    const [key, value = ''] = pair.split('=', 2);
    const name = key.toLowerCase();
    if (name === 'to') {
      draft.to = [...(draft.to ?? []), ...addresses(value)];
    } else if (name === 'cc') {
      draft.cc = [...(draft.cc ?? []), ...addresses(value)];
    } else if (name === 'subject') {
      draft.subject = safeDecode(value);
    } else if (name === 'body') {
      draft.body = safeDecode(value);
    }
  }
  return draft;
}

/** Where a link of a message leads. The host comes out of the URL parser, in punycode (xn--) when not ASCII. */
export function linkTarget(href: string): LinkTarget {
  if (/^mailto:/i.test(href)) {
    return { kind: 'mail', draft: parseMailto(href) };
  }
  try {
    const url = new URL(href);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      const clean = new URL(stripTracking(url.href));
      return { kind: 'web', url: clean.href, host: clean.hostname };
    }
  } catch {
    // Not a URL: nothing to open.
  }
  return { kind: 'other' };
}

/** A domain name as typed in a text: labels of letters (any script), digits and dashes, a TLD of letters. */
const DOMAIN = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+\p{L}{2,63}$/u;

/** The host a link's text names, when it reads like an address ("www.bank.example", "https://…"); null otherwise. */
export function hostInText(text: string): string | null {
  const word = text.trim().replace(/[.,;:!?)]+$/, '');
  if (!word || /\s/.test(word)) {
    return null;
  }
  const candidate = /^[a-z][a-z\d+.-]*:\/\//i.test(word) ? word : `https://${word}`;
  try {
    const { hostname } = new URL(candidate);
    // Only what looks like a domain: "Click here" is no host.
    const typed = safeDecode(word.replace(/^[a-z][a-z\d+.-]*:\/\//i, '').split(/[/?#:@]/)[0]);
    return DOMAIN.test(typed) ? hostname : null;
  } catch {
    return null;
  }
}

/** The domain a host belongs to, for comparing them ("www.bank.example" and "bank.example" are one). */
const bare = (host: string) => host.toLowerCase().replace(/^www\./, '');

/** True when the text of a link names another host than the one it goes to: the classic phishing link. */
export function misleadingText(text: string, host: string): boolean {
  const shown = hostInText(text);
  return shown !== null && bare(shown) !== bare(host);
}

const SCHEME = /^[a-z][a-z\d+.-]*:/i;

/**
 * A link of a message as an absolute URL. Without a scheme, it would resolve against Amana's own
 * origin: "www.shop.example/offer" becomes https://www.shop.example/offer, "//cdn.example/x" an
 * https URL; anything else (a path, "../account") has no target and is dropped (null). In-message
 * anchors (#...) are kept as they are.
 */
export function absoluteHref(href: string): string | null {
  const value = href.trim();
  if (value.startsWith('#') || SCHEME.test(value)) {
    return value;
  }
  if (value.startsWith('//')) {
    return `https:${value}`;
  }
  const host = value.split(/[/?#]/)[0];
  return DOMAIN.test(host) ? `https://${value}` : null;
}

/** Addresses in plain text: web links (with a scheme, or starting with www.) and email addresses. */
const IN_TEXT = /\b(?:https?:\/\/|www\.)[^\s<>"]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;
/** Punctuation that ends a sentence rather than the link before it. */
const TRAILING = /[.,;:!?'"»)\]]+$/;

/** A plain text, cut into text and links: what a reader would click, with where it leads. */
export function findLinks(text: string): (string | { text: string; href: string })[] {
  const parts: (string | { text: string; href: string })[] = [];
  let last = 0;
  for (const match of text.matchAll(IN_TEXT)) {
    let found = match[0];
    // A closing parenthesis belongs to the link only when it opens one too (Wikipedia's URLs).
    const trailing = found.match(TRAILING)?.[0] ?? '';
    const keep = trailing.startsWith(')') && found.includes('(') ? 1 : 0;
    found = found.slice(0, found.length - trailing.length + keep);
    const start = match.index;
    if (start > last) {
      parts.push(text.slice(last, start));
    }
    const href = /^https?:/i.test(found)
      ? found
      : found.includes('@') && !found.startsWith('www.')
        ? `mailto:${found}`
        : `https://${found}`;
    parts.push({ text: found, href });
    last = start + found.length;
  }
  if (last < text.length) {
    parts.push(text.slice(last));
  }
  return parts;
}

/**
 * Query parameters that only tell a sender, an ad network or an analytics service who clicked:
 * campaign tags (utm_*), click identifiers (Facebook, Google, Microsoft, TikTok...), mailing
 * tools' recipient ids (Mailchimp, HubSpot, Marketo...).
 */
const TRACKING = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'yclid',
  'ttclid',
  'twclid',
  'igshid',
  'li_fat_id',
  'epik',
  'mc_cid',
  'mc_eid',
  '_hsenc',
  '_hsmi',
  '__hssc',
  '__hstc',
  '__hsfp',
  'hsctatracking',
  'mkt_tok',
  'oly_anon_id',
  'oly_enc_id',
  'vero_id',
  'vero_conv',
  'rb_clickid',
  's_cid',
  '_openstat',
  'ml_subscriber',
  'ml_subscriber_hash',
  'sc_cid',
  'wickedid',
]);

/** A web link without its tracking parameters (TRACKING, utm_*); any other link as it is. */
export function stripTracking(href: string): string {
  if (!/^https?:/i.test(href)) {
    return href;
  }
  try {
    const url = new URL(href);
    const names = [...url.searchParams.keys()];
    const tracking = names.filter((name) => {
      const lower = name.toLowerCase();
      return lower.startsWith('utm_') || TRACKING.has(lower);
    });
    if (tracking.length === 0) {
      return href;
    }
    for (const name of tracking) {
      url.searchParams.delete(name);
    }
    return url.href;
  } catch {
    return href;
  }
}
