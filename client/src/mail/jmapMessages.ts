import { rasterImage, rasterType } from '../images';
import type { Email, StorageFolder } from '../types';
import { failedAuthentication } from './authentication';
import { type JmapClient, MAIL } from './jmapClient';
import { AUTHENTICATION_RESULTS, bytesToText, escapeHtml, type JmapEmail, type JmapPart, textOf } from './jmapMail';
import { toMbox } from './mbox';
import type { MessageHtml } from './source';
import { type Unsubscribe, unsubscribeFrom } from './unsubscribe';

/** What messages hold beyond their list fields: texts, HTML, the original, ways out of a list. */
export function messageApi(jmap: JmapClient, roleMailbox: (folder: StorageFolder) => string | undefined) {
  const { accountId, authFetch, request, getMany, queryAll, download } = jmap;
  async function texts(ids: string[]): Promise<Record<string, string>> {
    type Text = Pick<JmapEmail, 'id' | 'textBody' | 'bodyValues'>;
    const properties = ['id', 'textBody', 'bodyValues'];
    const list = await getMany<Text>(ids, { properties, fetchTextBodyValues: true, maxBodyValueBytes: 256_000 });
    // The few longer ones in full: a draft resumed, then saved, would lose its end otherwise.
    const truncated = list.filter((email) => Object.values(email.bodyValues).some((v) => v.isTruncated));
    const whole =
      truncated.length > 0
        ? await getMany<Text>(
            truncated.map((email) => email.id),
            { properties, fetchTextBodyValues: true },
          )
        : [];
    return Object.fromEntries([...list, ...whole].map((email) => [email.id, textOf(email)]));
  }

  async function exportPersonal(): Promise<Blob> {
    const personal = roleMailbox('personal');
    if (!personal) {
      return new Blob([], { type: 'application/mbox' });
    }
    const ids = await queryAll('Email/query', [MAIL], { accountId, filter: { inMailbox: personal } });
    const found = await getMany<{ blobId: string; receivedAt: string }>(ids, { properties: ['blobId', 'receivedAt'] });
    found.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
    const messages = [];
    for (const { blobId, receivedAt } of found) {
      const raw = await download({ name: 'message.eml', type: 'message/rfc822', size: 0, blobId });
      messages.push({ raw: bytesToText(new Uint8Array(await raw.arrayBuffer())), date: new Date(receivedAt) });
    }
    // Back to the very bytes: a message in another charset than UTF-8 comes out as it came in.
    const mbox = toMbox(messages);
    return new Blob([Uint8Array.from(mbox, (char) => char.charCodeAt(0))], { type: 'application/mbox' });
  }

  /** The HTML parts of one message, object URLs for the inline images it references, and whether its sender was verified. */
  async function html(email: Email): Promise<MessageHtml> {
    const [result] = await request(
      [MAIL],
      [
        [
          'Email/get',
          {
            accountId,
            ids: [email.id],
            properties: ['htmlBody', 'attachments', 'bodyValues', AUTHENTICATION_RESULTS],
            fetchHTMLBodyValues: true,
            maxBodyValueBytes: 5_000_000,
          },
          'h',
        ],
      ],
    );
    const [message] = result.list as (Pick<JmapEmail, 'htmlBody' | 'attachments' | 'bodyValues'> & {
      [AUTHENTICATION_RESULTS]: string[] | null;
    })[];
    if (!message) {
      throw new Error(`Message ${email.id} not found`);
    }
    const value = (part: JmapPart) => (part.partId && message.bodyValues[part.partId]?.value) || '';
    // A mixed message can interleave plain text parts with the HTML ones.
    const content = message.htmlBody
      .filter((part) => part.type === 'text/html' || part.type === 'text/plain')
      .map((part) => (part.type === 'text/html' ? value(part) : `<pre>${escapeHtml(value(part))}</pre>`))
      .join('\n');

    // Only the images the HTML refers to are downloaded. One that fails is left out, not the message.
    // Raster images only: any other part (HTML, SVG) would be served by the app's origin (images.ts).
    const referenced = new Map<string, JmapPart>();
    for (const part of [...message.htmlBody, ...message.attachments]) {
      const cid = part.cid?.replace(/^<|>$/g, '');
      if (cid && part.blobId && rasterType(part.type) && content.includes(`cid:${cid}`)) {
        referenced.set(cid, part);
      }
    }
    const inline: Record<string, string> = {};
    await Promise.all(
      [...referenced].map(async ([cid, part]) => {
        try {
          const blob = await download({
            name: part.name ?? cid,
            size: part.size,
            type: part.type,
            blobId: part.blobId ?? '',
          });
          const image = rasterImage(blob, part.type);
          if (image) {
            inline[cid] = URL.createObjectURL(image);
          }
        } catch (error) {
          console.warn(`Inline image ${cid} unavailable`, error);
        }
      }),
    );
    return { html: content, inline, unverified: failedAuthentication(message[AUTHENTICATION_RESULTS]) };
  }

  async function image(url: string): Promise<Blob> {
    const res = await authFetch(`/api/image?url=${encodeURIComponent(url)}`);
    if (!res.ok) {
      throw new Error(`Image: ${res.status}`);
    }
    return res.blob();
  }

  async function original(email: Email): Promise<string> {
    const [found] = await getMany<{ blobId: string }>([email.id], { properties: ['blobId'] });
    if (!found) {
      throw new Error(`Message ${email.id} not found`);
    }
    const raw = await download({ name: 'message.eml', type: 'message/rfc822', size: 0, blobId: found.blobId });
    // Mostly ASCII, encoded parts included: shown as UTF-8, a stray byte as a replacement character.
    return new TextDecoder().decode(await raw.arrayBuffer());
  }

  async function unsubscribeOptions(email: Email): Promise<Unsubscribe | null> {
    const urls = 'header:List-Unsubscribe:asURLs';
    const post = 'header:List-Unsubscribe-Post:asText';
    type Found = { [urls]: string[] | null; [post]: string | null };
    const [found] = await getMany<Found>([email.id], { properties: [urls, post] });
    return found ? unsubscribeFrom(found[urls], found[post]) : null;
  }

  async function unsubscribe(url: string): Promise<void> {
    const res = await authFetch('/api/unsubscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    if (!res.ok) {
      throw new Error(`Unsubscribe: ${res.status}`);
    }
  }

  return { texts, exportPersonal, html, image, original, unsubscribeOptions, unsubscribe };
}
