import type { ReactNode } from 'react';
import { EmojiText } from './customEmoji';
import { type Block, type Inline, parse } from './markup';

/**
 * A message's text with its formatting (markup.ts), drawn as elements, never as HTML. `text` draws
 * the plain pieces, so that mentions stand out in them.
 */
export function Markup({ body, text }: { body: string; text: (piece: string) => ReactNode }) {
  return <>{parse(body).map((block, i) => blockOf(block, i, text))}</>;
}

function blockOf(block: Block, key: number, text: (piece: string) => ReactNode): ReactNode {
  switch (block.kind) {
    case 'paragraph':
      return (
        <p key={key}>
          {block.lines.map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one fixed text.
            <span key={i}>
              {i > 0 && <br />}
              {line.map((item, j) => inlineOf(item, j, text))}
            </span>
          ))}
        </p>
      );
    case 'code':
      return (
        <pre key={key} className="timu-code-block">
          <code>{block.text}</code>
        </pre>
      );
    case 'quote':
      return (
        <blockquote key={key} className="timu-blockquote">
          {block.blocks.map((inner, i) => blockOf(inner, i, text))}
        </blockquote>
      );
    case 'list': {
      const items = block.items.map((item, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the items of one fixed text.
        <li key={i}>{item.map((piece, j) => inlineOf(piece, j, text))}</li>
      ));
      return block.ordered ? (
        <ol key={key} start={block.start} className="timu-list timu-list-ordered">
          {items}
        </ol>
      ) : (
        <ul key={key} className="timu-list">
          {items}
        </ul>
      );
    }
  }
}

function inlineOf(item: Inline, key: number, text: (piece: string) => ReactNode): ReactNode {
  switch (item.kind) {
    case 'text':
      return <span key={key}>{text(item.text)}</span>;
    case 'bold':
      return <strong key={key}>{item.children.map((child, i) => inlineOf(child, i, text))}</strong>;
    case 'italic':
      return <em key={key}>{item.children.map((child, i) => inlineOf(child, i, text))}</em>;
    case 'strike':
      return <s key={key}>{item.children.map((child, i) => inlineOf(child, i, text))}</s>;
    case 'code':
      return (
        <code key={key} className="timu-code">
          {item.text}
        </code>
      );
    case 'link':
      return (
        <a key={key} href={item.href} target="_blank" rel="noopener noreferrer" className="timu-link">
          {item.text}
        </a>
      );
    case 'custom':
      return <EmojiText key={key} emoji={`:${item.name}:`} />;
  }
}
