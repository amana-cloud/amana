/**
 * The composer's formatting buttons and shortcuts: they type Markdown's marks around what is
 * selected, as Slack's composer does, and take them off when they are there already.
 */

export interface Edit {
  text: string;
  start: number;
  end: number;
}

/** Puts `mark` before and after the selection, or takes it off when it is already around it. */
export function wrap(text: string, start: number, end: number, mark: string): Edit {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (before.endsWith(mark) && after.startsWith(mark)) {
    return {
      text: before.slice(0, -mark.length) + text.slice(start, end) + after.slice(mark.length),
      start: start - mark.length,
      end: end - mark.length,
    };
  }
  return {
    text: before + mark + text.slice(start, end) + mark + after,
    start: start + mark.length,
    end: end + mark.length,
  };
}

/** A block of code around the selection, on lines of its own. */
export function fence(text: string, start: number, end: number): Edit {
  const before = text.slice(0, start);
  const open = `${before && !before.endsWith('\n') ? '\n' : ''}\`\`\`\n`;
  const after = text.slice(end);
  const close = `\n\`\`\`${after && !after.startsWith('\n') ? '\n' : ''}`;
  return {
    text: before + open + text.slice(start, end) + close + after,
    start: start + open.length,
    end: end + open.length,
  };
}

const PREFIXES = {
  quote: { mark: () => '> ', found: /^> ?/ },
  bullet: { mark: () => '- ', found: /^[-*•] / },
  numbered: { mark: (n: number) => `${n}. `, found: /^\d{1,9}[.)] / },
};

/** Starts each line of the selection as a quote or a list item, or no longer when all of them are. */
export function prefix(text: string, start: number, end: number, kind: keyof typeof PREFIXES): Edit {
  const from = text.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = text.indexOf('\n', end);
  const to = lineEnd === -1 ? text.length : lineEnd;
  const lines = text.slice(from, to).split('\n');
  const { mark, found } = PREFIXES[kind];
  const all = lines.every((line) => found.test(line));
  const changed = lines.map((line, i) => (all ? line.replace(found, '') : mark(i + 1) + line)).join('\n');
  const next = text.slice(0, from) + changed + text.slice(to);
  const moved = changed.length - (to - from);
  return {
    text: next,
    start: all ? from : start + (changed.split('\n')[0].length - lines[0].length),
    end: end + moved,
  };
}
