/**
 * Signatures in a plain-text body: after what the person writes and before a quoted message, set
 * apart by the usual "-- " line (RFC 3676), which mail clients recognize.
 */

const block = (signature: string) => `-- \n${signature}`;

/** A new message's body with the signature added: an empty one first gets room to write above it. */
export function signed(body: string, signature: string): string {
  if (!signature.trim()) {
    return body;
  }
  return `\n\n${block(signature)}${body}`;
}

/**
 * The body once the sender changed: the old signature, as it was added, gives way to the new one.
 * One the person edited is theirs: left as it is, and no other is added.
 */
export function resigned(body: string, before: string, after: string): string {
  if (before === after) {
    return body;
  }
  const next = after.trim() ? `\n\n${block(after)}` : '';
  if (!before.trim()) {
    // None yet: after what is written, before a quoted message (set apart by two blank lines).
    const quote = body.indexOf('\n\n\n');
    const at = quote === -1 ? body.length : quote;
    return body.slice(0, at) + next + body.slice(at);
  }
  const old = `\n\n${block(before)}`;
  // The whole signature: one that goes on (the person added to it) is not the one added.
  for (let at = body.indexOf(old); at !== -1; at = body.indexOf(old, at + 1)) {
    const end = at + old.length;
    if (end === body.length || body[end] === '\n') {
      return body.slice(0, at) + next + body.slice(end);
    }
  }
  return body;
}
