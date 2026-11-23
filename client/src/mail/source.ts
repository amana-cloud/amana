import type { AccountDetails, Attachment, Contact, Email, Label } from '../types';

/** Everything the app shows, as loaded from a source. */
export interface Mailbox {
  emails: Email[];
  labels: Label[];
  me: Contact;
}

/**
 * Local edits, as found by `diff()`: the app changes its in-memory list and
 * the source only has to replay the difference on the server.
 */
export type Change =
  /** Folder, labels, read or starred changed. */
  | { type: 'update'; email: Email }
  /** A draft saved, or a message sent (folder "sent"). */
  | { type: 'create'; email: Email }
  | { type: 'destroy'; id: string };

/** HTML body of a message, with its inline images. */
export interface MessageHtml {
  html: string;
  /** Inline images by Content-ID, as object URLs: whoever shows the message revokes them. */
  inline: Record<string, string>;
}

export interface PushOptions {
  /** Lets the request finish after the page is closed. */
  keepalive?: boolean;
}

export interface MailSource {
  kind: 'demo' | 'jmap';
  load(): Promise<Mailbox>;
  push(changes: Change[], options?: PushOptions): Promise<void>;
  createLabel(name: string, hue: number): Promise<Label>;
  /** Calls back when the server state changes (new mail, another client). Returns an unsubscribe function. */
  subscribe(onChange: () => void): () => void;
  /**
   * Whole text of messages, by id: lists only carry a preview, the text is
   * read when a conversation is opened or quoted.
   */
  texts(ids: string[]): Promise<Record<string, string>>;
  /**
   * Ids of the messages matching a search (search.ts syntax), looked up where
   * all the text is: lists only carry previews. Spam and trash included, the
   * app scopes the results.
   */
  search(query: string): Promise<Set<string>>;
  /** HTML body of a message whose `hasHtml` is set. */
  html(email: Email): Promise<MessageHtml>;
  /** Content of an attachment; absent when attachments have none (demo). */
  download?(attachment: Attachment): Promise<Blob>;
  /** Role, shared mailboxes and storage, read when the account panel opens (always current). */
  account(): Promise<AccountDetails>;
  /** Ends the session on the server (token revoked). */
  signOut?(): Promise<void>;
}

/** The server rejected the credentials (wrong password, or session gone). */
export class AuthError extends Error {
  constructor() {
    super('Authentication failed');
    this.name = 'AuthError';
  }
}
