// Timu as the app sees it once its encrypted conversations are read: messages decrypted on the way
// in, encrypted on the way out, their files too. The tab that keeps the device holds the keys
// (account/conversationKeys.ts); the others ask it. The rest of the app reads text and files as in
// any conversation.

import { EncryptedAttachment, initAsync, Attachment as Media } from '@matrix-org/matrix-sdk-crypto-wasm';
import type { SealedMessage as Asked, Opened, Sealed } from '../account/conversationKeys';
import { ask } from '../account/deviceCommands';
import { ENROLLED } from '../account/registerBrowser';
import {
  type Attachment,
  type ChatMessage,
  MAX_ATTACHMENT_SIZE,
  type QuotedMessage,
  type SealedMessage,
  type TimuApi,
  UploadError,
} from './api';

/** People whose identity changed since this browser last saw it: their consent is the person's to give. */
export class IdentityChanged extends Error {
  constructor(readonly subjects: string[]) {
    super('identity-changed');
  }
}

/** A file of an encrypted message, as its content says it: what it is, and the key it was encrypted with. */
interface SealedFile extends Attachment {
  /** Matrix's media encryption information (`EncryptedFile` without its URL). */
  file: unknown;
}

/** An encrypted message's content, as Amana's apps write it inside the encryption. */
interface Content {
  msgtype: 'm.text';
  body: string;
  /** Its files, each with its key. */
  'amana.files'?: SealedFile[];
  /** The random key its franking tag is made with: told to the server when the message is reported. */
  franking_key?: string;
}

/** How long the tab that keeps the device may take to encrypt or decrypt. */
const ASKED_FOR = 60_000;

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** A JSON value with the members of each object in the order of their names: canonical once written without spaces. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (value && typeof value === 'object') {
    const members = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(members.map(([name, member]) => [name, sorted(member)]));
  }
  return value;
}

/**
 * A message's content with its franking key, and its franking tag: the HMAC-SHA256, under that key,
 * of the rest of it as canonical JSON. Reported, the content proves what its author said.
 */
export async function franked(content: Content): Promise<{ content: Content; tag: string }> {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const hmac = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const canonical = new TextEncoder().encode(JSON.stringify(sorted(content)));
  const tag = new Uint8Array(await crypto.subtle.sign('HMAC', hmac, canonical));
  return { content: { ...content, franking_key: base64(key) }, tag: base64(tag) };
}

const cacheKey = (id: string, encrypted: unknown) => `${id}\n${JSON.stringify(encrypted)}`;

/** The files an encrypted message's content says it carries, as its sender's app wrote them; none when it says nothing sound. */
function filesOf(content: Content): SealedFile[] | null {
  const files: unknown = content['amana.files'] ?? [];
  if (!Array.isArray(files)) {
    return null;
  }
  const sound = (file: unknown): file is SealedFile => {
    const f = file as Partial<SealedFile> | null;
    return (
      !!f &&
      typeof f.id === 'string' &&
      typeof f.name === 'string' &&
      typeof f.content_type === 'string' &&
      typeof f.size === 'number' &&
      !!f.file &&
      typeof f.file === 'object'
    );
  };
  return files.every(sound) ? files : null;
}

/**
 * Timu, its encrypted conversations read and written: `subject` is the person's, whose device the
 * tab that keeps it answers for.
 */
export function sealedTimu(api: TimuApi): TimuApi {
  /** What was read of a message, by message and the very encryption it came in: read once each. */
  const cache = new Map<string, Opened>();
  /** The keys of the files of the messages read, by attachment. */
  const fileKeys = new Map<string, SealedFile>();
  /** The files of the messages read, by message: said again when one is changed. */
  const messageFiles = new Map<string, SealedFile[]>();
  /** The files the server says each message read carries, by message. */
  const carried = new Map<string, string[]>();
  // Another device keeps the keys from now on: what the one before read is its alone.
  window.addEventListener(ENROLLED, () => {
    cache.clear();
    fileKeys.clear();
    messageFiles.clear();
  });
  /** The conversation as it is now: who is in it, and whether it is encrypted, to write to it. */
  const current = (id: string) => api.conversation(id);
  let me: Promise<string> | undefined;
  const subject = () => {
    // Asked again after a failure: the next request may get through.
    me ??= api.me().then(
      (person) => person.id,
      (error) => {
        me = undefined;
        throw error;
      },
    );
    return me;
  };
  /** Files encrypted here, not sent yet: what the message carrying them will say of them. */
  const uploaded = new Map<string, SealedFile>();

  /** Reads a conversation's encrypted messages, and those they quote: decrypted, or said unreadable. */
  const read = async (id: string, rows: ChatMessage[]): Promise<ChatMessage[]> => {
    const asked = new Map<string, Asked>();
    const want = (message: Asked) => {
      if (!cache.has(cacheKey(message.id, message.encrypted))) {
        asked.set(cacheKey(message.id, message.encrypted), message);
      }
    };
    for (const row of rows) {
      if (row.encrypted) {
        want({
          id: row.id,
          author_subject: row.author_subject,
          created_at_ms: row.created_at_ms,
          encrypted: row.encrypted,
        });
      }
      const quote = row.quote;
      if (quote?.encrypted && quote.created_at_ms !== undefined) {
        want({
          id: quote.id,
          author_subject: quote.author_subject,
          created_at_ms: quote.created_at_ms,
          encrypted: quote.encrypted,
        });
      }
    }
    if (asked.size > 0) {
      const messages = [...asked.values()];
      const opened = await ask<Record<string, Opened>>(
        await subject(),
        { kind: 'open', conversation: id, messages },
        ASKED_FOR,
      ).catch((error) => {
        console.warn('Encrypted messages not read', error);
        return {} as Record<string, Opened>;
      });
      for (const message of messages) {
        const result = opened[message.id];
        // Read now, or never on this browser yet: asked again when keys come.
        if (result && !('unreadable' in result)) {
          cache.set(cacheKey(message.id, message.encrypted), result);
        }
      }
    }
    const openedOf = (id: string, encrypted: unknown): Opened =>
      cache.get(cacheKey(id, encrypted)) ?? { unreadable: true };
    for (const row of rows) {
      carried.set(
        row.id,
        (row.attachments ?? []).map((attachment) => attachment.id),
      );
    }
    return rows.map((row) => {
      const quote = row.quote && quoted(row.quote, openedOf);
      if (!row.encrypted) {
        return quote ? { ...row, quote } : row;
      }
      const opened = openedOf(row.id, row.encrypted);
      if ('unreadable' in opened) {
        return { ...row, quote, body: '', attachments: [], sealing: { unreadable: true } };
      }
      const content = opened.content as unknown as Content;
      const said = filesOf(content);
      if (!said) {
        // What its sender's app wrote makes no sense: this message alone is not shown.
        return { ...row, quote, body: '', attachments: [], sealing: { unreadable: true } };
      }
      const files = said.filter((file) => row.attachments?.some((a) => a.id === file.id));
      for (const file of files) {
        fileKeys.set(file.id, file);
      }
      messageFiles.set(row.id, files);
      const attachments = files.map(({ id, name, content_type, size }) => ({ id, name, content_type, size }));
      return {
        ...row,
        quote,
        body: typeof content.body === 'string' ? content.body : '',
        attachments,
        sealing: { trusted: opened.trusted },
      };
    });
  };

  /** A message's content, encrypted for the conversation's members, with its franking tag. */
  const seal = async (id: string, body: string, files: SealedFile[]): Promise<SealedMessage> => {
    // Its members now, not as the list last read them: someone taken out is given no key, and
    // the SDK starts a new session without them.
    const conversation = await current(id);
    const { content, tag } = await franked({ msgtype: 'm.text', body, ...(files.length && { 'amana.files': files }) });
    const sealed = await ask<Sealed>(
      await subject(),
      { kind: 'seal', conversation: id, members: conversation.members, content: { ...content } },
      ASKED_FOR,
    );
    if ('changed' in sealed) {
      throw new IdentityChanged(sealed.changed);
    }
    return { encrypted: sealed.encrypted, franking_tag: tag };
  };
  /** Whether to encrypt what is written to it: as it is now, encryption turned on meanwhile included. */
  const encrypted = async (id: string) => (await current(id)).encrypted === true;

  return {
    ...api,
    readiness: async (members) => ask(await subject(), { kind: 'readiness', members }, ASKED_FOR),
    acceptIdentity: async (person) => ask(await subject(), { kind: 'acceptIdentity', subject: person }, ASKED_FOR),
    history: async (id, before) => read(id, await api.history(id, before)),
    replies: async (id, root, from) => read(id, await api.replies(id, root, from)),
    send: async (id, body, mentions, parentId, attachments = [], replyToId, named) => {
      if (!(await encrypted(id))) {
        return api.send(id, body, mentions, parentId, attachments, replyToId, named);
      }
      const files = attachments.flatMap((attachment) => uploaded.get(attachment) ?? []);
      if (files.length !== attachments.length) {
        throw new Error('A file of an encrypted message was not encrypted here');
      }
      const sealed = await seal(id, body, files);
      const sent = await api.send(id, '', mentions, parentId, attachments, replyToId, named, sealed);
      for (const attachment of attachments) {
        uploaded.delete(attachment);
      }
      return (await read(id, [sent]))[0];
    },
    editMessage: async (id, messageId, body) => {
      if (!(await encrypted(id))) {
        return api.editMessage(id, messageId, body);
      }
      // Its files stay as they are: said again with the new text. Those whose keys this browser
      // does not have, or sent before encryption, could not be: it is not changed then.
      const files = messageFiles.get(messageId) ?? [];
      if ((carried.get(messageId) ?? []).some((attachment) => !files.some((file) => file.id === attachment))) {
        throw new Error('The files of this message cannot be kept in its encrypted change');
      }
      const sealed = await seal(id, body, files);
      return (await read(id, [await api.editMessage(id, messageId, '', sealed)]))[0];
    },
    upload: async (id, file) => {
      if (!(await encrypted(id))) {
        return api.upload(id, file);
      }
      // Too big, said before it is read into memory twice.
      if (file.size > MAX_ATTACHMENT_SIZE) {
        throw new UploadError('tooBig');
      }
      await initAsync();
      const sealedFile = Media.encrypt(new Uint8Array(await file.arrayBuffer()));
      const info = JSON.parse(sealedFile.mediaEncryptionInfo ?? 'null');
      const sent = await api.upload(id, new File([sealedFile.encryptedData.slice()], 'encrypted'), true);
      const attachment = {
        id: sent.id,
        name: file.name,
        content_type: file.type || 'application/octet-stream',
        size: file.size,
      };
      uploaded.set(sent.id, { ...attachment, file: info });
      return attachment;
    },
    download: async (id, attachmentId) => {
      const key = fileKeys.get(attachmentId) ?? uploaded.get(attachmentId);
      const blob = await api.download(id, attachmentId);
      if (!key) {
        return blob;
      }
      await initAsync();
      const data = new Uint8Array(await blob.arrayBuffer());
      const bytes = Media.decrypt(new EncryptedAttachment(data, JSON.stringify(key.file)));
      return new Blob([bytes.slice()], { type: key.content_type });
    },
  };
}

/** A quote of an encrypted message, its excerpt read from it. */
function quoted(quote: QuotedMessage, openedOf: (id: string, encrypted: unknown) => Opened): QuotedMessage {
  if (!quote.encrypted || quote.deleted) {
    return quote;
  }
  const opened = openedOf(quote.id, quote.encrypted);
  if ('unreadable' in opened) {
    return quote;
  }
  const content = opened.content as unknown as Content;
  const excerpt =
    typeof content.body === 'string' && content.body ? content.body : (content['amana.files']?.[0]?.name ?? '');
  return { ...quote, excerpt: excerpt.slice(0, 160) };
}
