/**
 * Messages as one mbox file (mboxrd, RFC 4155): each after a "From " line, with the lines of its
 * own that start with "From " (or ">From ") quoted once more, so mail clients read them back.
 */
export function toMbox(messages: { raw: string; date: Date }[]): string {
  return messages
    .map(({ raw, date }) => {
      const body = raw
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((line) => (/^>*From /.test(line) ? `>${line}` : line))
        .join('\n');
      return `From MAILER-DAEMON ${date.toUTCString()}\n${body}${body.endsWith('\n') ? '' : '\n'}\n`;
    })
    .join('');
}

/** Hands a file to the browser to save. */
export function saveFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = Object.assign(document.createElement('a'), { href: url, download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
