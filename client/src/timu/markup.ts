/**
 * The formatting a Timu message carries, as people type it (Markdown's most common marks):
 * **bold**, *italic* or _italic_, ~~struck~~, `code`, ``` blocks of code ```, > quotes, and lists
 * started with "- " or "1. ". Web addresses become links, and :name: the organization's own emojis.
 * Nothing else is read as markup: the
 * text is never taken for HTML.
 *
 * The same file is in mobile/src/timu/markup.ts: change both.
 */

export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'bold' | 'italic' | 'strike'; children: Inline[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; text: string; href: string }
  /** One of the organization's own emojis, by its name; shown as text when there is none by that name. */
  | { kind: 'custom'; name: string };

export type Block =
  /** Lines of text, kept as they were broken. */
  | { kind: 'paragraph'; lines: Inline[][] }
  | { kind: 'code'; text: string }
  | { kind: 'quote'; blocks: Block[] }
  | { kind: 'list'; ordered: boolean; start: number; items: Inline[][] };

const FENCE = /^\s*```/;
const QUOTE = /^\s*>\s?(.*)$/;
const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;

/** A message's text, as blocks. */
export function parse(body: string): Block[] {
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (FENCE.test(line)) {
      // Up to the closing fence, or the end of the message when there is none.
      const first = line.replace(FENCE, '');
      const code: string[] = first.trim() ? [first] : [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i])) {
        code.push(lines[i]);
        i++;
      }
      i++;
      blocks.push({ kind: 'code', text: code.join('\n') });
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) {
        quoted.push(lines[i].replace(QUOTE, '$1'));
        i++;
      }
      blocks.push({ kind: 'quote', blocks: parse(quoted.join('\n')) });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    if (bullet || numbered) {
      const ordered = !bullet;
      const items: Inline[][] = [];
      const start = numbered ? Number(numbered[1]) : 1;
      while (i < lines.length) {
        const item = ordered ? NUMBERED.exec(lines[i]) : BULLET.exec(lines[i]);
        if (!item) {
          break;
        }
        items.push(inline(ordered ? item[2] : item[1]));
        i++;
      }
      blocks.push({ kind: 'list', ordered, start, items });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const paragraph: Inline[][] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE.test(lines[i]) &&
      !QUOTE.test(lines[i]) &&
      !BULLET.test(lines[i]) &&
      !NUMBERED.test(lines[i])
    ) {
      paragraph.push(inline(lines[i]));
      i++;
    }
    blocks.push({ kind: 'paragraph', lines: paragraph });
  }
  return blocks;
}

/** One line's text: code first (nothing inside it is markup), then links, then emphasis. */
export function inline(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    out.push(...links(text.slice(last, match.index)));
    out.push({ kind: 'code', text: match[1] });
    last = match.index + match[0].length;
  }
  out.push(...links(text.slice(last)));
  return out;
}

/** Addresses in plain text, as links: web addresses with their scheme or www., and email addresses. */
const ADDRESS = /\b(?:https?:\/\/|www\.)[^\s<>"]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;
/** Punctuation that ends a sentence rather than the address before it. */
const TRAILING = /[.,;:!?'"»)\]*_~]+$/;

function links(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const match of text.matchAll(ADDRESS)) {
    let found = match[0];
    const trailing = found.match(TRAILING)?.[0] ?? '';
    const keep = trailing.startsWith(')') && found.includes('(') ? 1 : 0;
    found = found.slice(0, found.length - trailing.length + keep);
    if (!found) {
      continue;
    }
    out.push(...emphasis(text.slice(last, match.index)));
    const href = /^https?:/i.test(found)
      ? found
      : found.includes('@') && !found.startsWith('www.')
        ? `mailto:${found}`
        : `https://${found}`;
    out.push({ kind: 'link', text: found, href });
    last = match.index + found.length;
  }
  out.push(...emphasis(text.slice(last)));
  return out;
}

/** Each mark, around text that neither starts nor ends with a space; a word's own _ or * is no mark. */
const MARKS: { kind: 'bold' | 'italic' | 'strike'; pattern: RegExp }[] = [
  { kind: 'bold', pattern: /\*\*(?=\S)(.+?)(?<=\S)\*\*/ },
  { kind: 'strike', pattern: /~~(?=\S)(.+?)(?<=\S)~~/ },
  { kind: 'italic', pattern: /(?<![\p{L}\p{N}*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\p{L}\p{N}*])/u },
  { kind: 'italic', pattern: /(?<![\p{L}\p{N}_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\p{L}\p{N}_])/u },
];

function emphasis(text: string): Inline[] {
  if (!text) {
    return [];
  }
  let first: { kind: 'bold' | 'italic' | 'strike'; match: RegExpExecArray } | null = null;
  for (const { kind, pattern } of MARKS) {
    const match = pattern.exec(text);
    if (match && (!first || match.index < first.match.index)) {
      first = { kind, match };
    }
  }
  if (!first) {
    return customs(text);
  }
  const { kind, match } = first;
  const before = text.slice(0, match.index);
  const after = text.slice(match.index + match[0].length);
  return [...customs(before), { kind, children: emphasis(match[1]) }, ...emphasis(after)];
}

/** The organization's own emojis in a text, named between colons, apart from the words around (not 10:30:00). */
const CUSTOM = /(?<![\p{L}\p{N}:]):([a-z0-9_+-]{1,32}):(?![\p{L}\p{N}:])/gu;

function customs(text: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const match of text.matchAll(CUSTOM)) {
    if (match.index > last) {
      out.push({ kind: 'text', text: text.slice(last, match.index) });
    }
    out.push({ kind: 'custom', name: match[1] });
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    out.push({ kind: 'text', text: text.slice(last) });
  }
  return out;
}

/** The text a message shows once its marks are read: for excerpts, notifications and search. */
export function plain(body: string): string {
  const flat = (items: Inline[]): string =>
    items
      .map((item) => ('children' in item ? flat(item.children) : item.kind === 'custom' ? `:${item.name}:` : item.text))
      .join('');
  const block = (b: Block): string =>
    b.kind === 'paragraph'
      ? b.lines.map(flat).join('\n')
      : b.kind === 'code'
        ? b.text
        : b.kind === 'quote'
          ? b.blocks.map(block).join('\n')
          : b.items.map(flat).join('\n');
  return parse(body).map(block).join('\n');
}
