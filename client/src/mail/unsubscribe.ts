/** How a mailing list says to leave it (List-Unsubscribe, RFC 2369), best way first. */
export interface Unsubscribe {
  /** An https URL to POST to, made by Amana's server (List-Unsubscribe-Post, RFC 8058). */
  oneClick?: string;
  /** A mailto: URI: a message to send. */
  mail?: string;
  /** A page to open, where the reader unsubscribes themself. */
  web?: string;
}

/**
 * The ways out of a list, from its List-Unsubscribe URLs and List-Unsubscribe-Post header; null
 * when there is none. One click needs an https URL and the exact "List-Unsubscribe=One-Click".
 */
export function unsubscribeFrom(
  urls: readonly string[] | null | undefined,
  post: string | null | undefined,
): Unsubscribe | null {
  const mail = urls?.find((url) => /^mailto:/i.test(url));
  const https = urls?.find((url) => /^https:\/\//i.test(url));
  const web = https ?? urls?.find((url) => /^http:\/\//i.test(url));
  const oneClick = https && post?.trim() === 'List-Unsubscribe=One-Click' ? https : undefined;
  const found: Unsubscribe = { oneClick, mail, web };
  return oneClick || mail || web ? found : null;
}
