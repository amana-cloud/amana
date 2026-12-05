import { findLinks } from '../links';
import { useOpenLink } from './LinkGuard';

interface Props {
  text: string;
  /** A message not to trust (spam): its links only explain why they do not open. */
  blocked?: boolean;
}

/** Plain text with its web and email addresses as links, which open through the LinkGuard. */
export function LinkedText({ text, blocked = false }: Props) {
  const openLink = useOpenLink();
  return findLinks(text).map((part, i) =>
    typeof part === 'string' ? (
      part
    ) : (
      <a
        // biome-ignore lint/suspicious/noArrayIndexKey: the parts of an immutable text never reorder.
        key={i}
        href={part.href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-fg-accent underline"
        onClick={(e) => {
          if (!openLink) {
            return;
          }
          e.preventDefault();
          openLink(part.href, part.text, blocked);
        }}
        onAuxClick={(e) => {
          if (!openLink || e.button !== 1) {
            return;
          }
          e.preventDefault();
          openLink(part.href, part.text, blocked);
        }}
      >
        {part.text}
      </a>
    ),
  );
}
