import { findTerms } from '../search';

/** Text with the searched terms marked. */
export function Highlight({ text, terms }: { text: string; terms: string[] }) {
  const ranges = findTerms(text, terms);
  if (ranges.length === 0) {
    return text;
  }
  const parts = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) {
      parts.push(text.slice(at, start));
    }
    parts.push(
      <mark key={start} className="bg-highlight rounded-[3px] text-inherit">
        {text.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  if (at < text.length) {
    parts.push(text.slice(at));
  }
  return parts;
}
