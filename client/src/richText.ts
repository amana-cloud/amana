import DOMPurify from 'dompurify';

/**
 * Formatted messages, as the composer writes them: text with bold, italics, links and lists,
 * sent as HTML along with a plain text version for the mail clients that show no HTML.
 */

/** A DOMPurify instance of our own: its settings and hooks don't touch the message reader's. */
const purify = DOMPurify(window);

const TAGS = ['p', 'div', 'br', 'b', 'strong', 'i', 'em', 'u', 'a', 'ul', 'ol', 'li', 'blockquote', 'span'];

/** What the editor leaves (or a paste brings) reduced to what a message may hold: no styles, no scripts. */
export function cleanHtml(html: string): string {
  return purify.sanitize(html, {
    ALLOWED_TAGS: TAGS,
    ALLOWED_ATTR: ['href'],
    // Links to the web or to an address only.
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:)/i,
  });
}

const BLOCKS = new Set(['P', 'DIV', 'BLOCKQUOTE', 'UL', 'OL', 'LI']);

/** The plain text version of formatted text: lines kept, lists as "- " or "1. ", links with their address. */
export function htmlToPlain(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  let out = '';
  const newLine = () => {
    if (out && !out.endsWith('\n')) {
      out += '\n';
    }
  };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.textContent ?? '').replace(/\s*\n\s*/g, ' ');
      return;
    }
    if (!(node instanceof Element)) {
      return;
    }
    if (node.tagName === 'BR') {
      out += '\n';
      return;
    }
    const block = BLOCKS.has(node.tagName);
    if (block) {
      newLine();
    }
    if (node.tagName === 'LI') {
      const list = node.parentElement;
      const number = list?.tagName === 'OL' ? [...list.children].indexOf(node) + 1 : 0;
      out += number ? `${number}. ` : '- ';
    }
    const start = out.length;
    for (const child of node.childNodes) {
      walk(child);
    }
    if (node.tagName === 'A') {
      const label = out.slice(start).trim();
      const href = node.getAttribute('href') ?? '';
      if (href && href !== label && href !== `mailto:${label}`) {
        out += ` (${href.replace(/^mailto:/, '')})`;
      }
    }
    // An empty line of the editor (<div><br></div>) is a line all the same.
    if (block && !(node.childNodes.length === 1 && node.firstChild?.nodeName === 'BR')) {
      newLine();
    }
  };
  for (const child of doc.body.childNodes) {
    walk(child);
  }
  return out.replace(/\n{3,}/g, '\n\n').trimEnd();
}

const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** Plain text as the editor shows it: a line each. */
export function plainToHtml(text: string): string {
  return text
    .split('\n')
    .map((line) => `<div>${line ? escapeHtml(line) : '<br>'}</div>`)
    .join('');
}
