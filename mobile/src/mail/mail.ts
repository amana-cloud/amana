import { connectApi } from "../shared/api";
import type { Session } from "../shared/auth";
import type { Address, Attachment, Outgoing, Source } from "./compose";
import { htmlToText, rasterType } from "./html";
import { formatSize, t } from "../i18n";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
const AUTHENTICATION_RESULTS = "header:Authentication-Results:asText:all";

type Identity = Address & { id: string };
export type Account = { id: string; email: string; personal: boolean };
export type Role = "inbox" | "drafts" | "sent" | "archive" | "junk" | "trash";
export type Folder = { id: string; role: Role; name: string; unread: number };
export type Summary = {
  id: string;
  subject: string;
  preview: string;
  keywords: Record<string, boolean>;
  mailboxIds: Record<string, boolean>;
  from: Address[] | null;
  to: Address[] | null;
  receivedAt: string;
  hasAttachment: boolean;
};
type Message = Summary & {
  cc: Address[] | null;
  bcc: Address[] | null;
  replyTo: Address[] | null;
  messageId: string[] | null;
  inReplyTo: string[] | null;
  references: string[] | null;
  textBody: Part[];
  htmlBody: Part[];
  bodyValues: Record<string, { value: string }>;
  attachments: Part[];
  [AUTHENTICATION_RESULTS]: string[] | null;
};
type Part = Attachment & { partId: string | null; disposition: string | null; cid: string | null };
/** An image the HTML refers to by `cid:`, to download when the message shows. */
export type InlinePart = { cid: string; blobId: string; type: string };
export type OpenMessage = Omit<Message, "attachments"> &
  Source & {
    attachments: Attachment[];
    /** The HTML version, with any plain text part between, or null when the message has none. */
    html: string | null;
    inline: InlinePart[];
    /** The receiving server found the sender's domain forged (DMARC or SPF failed). */
    unverified: boolean;
  };
export type Page = { list: Summary[]; more: boolean; next: number };
type Call = [string, Record<string, unknown>, string];
type SetResult = {
  created?: Record<string, { id: string }>;
  notCreated?: Record<string, { type: string; description?: string }>;
  notUpdated?: Record<string, { type: string }>;
  notDestroyed?: Record<string, { type: string }>;
};

/** The server answered and refused: nothing was sent, so trying again is safe. */
export class Refused extends Error {}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * Whether DMARC or SPF failed in the Authentication-Results the receiving server recorded. Only
 * the topmost header counts: any below came with the message, and a sender writes what it likes.
 */
export function failedAuthentication(results: readonly string[] | null | undefined) {
  const ours = results?.[0];
  return !!ours && /\b(dmarc|spf)\s*=\s*fail\b/i.test(ours);
}

/** A downloaded image as a data URL of the given raster type: the message frame loads nothing else. */
async function dataUrl(blob: Blob, type: string) {
  const read = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error(t.unreadableImage));
    reader.readAsDataURL(blob);
  });
  return `data:${type};base64,${read.slice(read.indexOf(",") + 1)}`;
}

const ROLES: Role[] = ["inbox", "drafts", "sent", "archive", "junk", "trash"];
const PAGE = 30;
const summaryFields = ["id", "subject", "from", "to", "receivedAt", "preview", "keywords", "mailboxIds", "hasAttachment"];

export async function connectMail(session: Session) {
  const send = connectApi(session, t.mailServer);

  const raw: {
    primaryAccounts: Record<string, string>;
    apiUrl: string;
    downloadUrl: string;
    uploadUrl: string;
    capabilities: Record<string, { maxSizeUpload?: number }>;
    accounts: Record<string, { name: string; accountCapabilities: Record<string, unknown> }>;
  } = await (await send("/jmap/session")).json();
  const accounts: Account[] = Object.entries(raw.accounts)
    .filter(
      ([id, a]) =>
        MAIL in a.accountCapabilities &&
        (id === raw.primaryAccounts[MAIL] || SUBMISSION in a.accountCapabilities),
    )
    .map(([id, a]) => ({ id, email: a.name, personal: id === raw.primaryAccounts[MAIL] }))
    .sort((a, b) => Number(b.personal) - Number(a.personal) || a.email.localeCompare(b.email));
  const path = new URL(raw.apiUrl, "https://mail.invalid").pathname;
  if (!accounts.length || !["/jmap", "/jmap/"].includes(path))
    throw new Error(t.inboxNotFound);

  /** Several method calls in one request, each answered in order; any error response throws. */
  async function batch(accountId: string, calls: [string, Record<string, unknown>][]) {
    const methodCalls: Call[] = calls.map(([name, args], i) => [name, { ...args, accountId }, String(i)]);
    const { methodResponses } = await (
      await send(path, {
        method: "POST",
        body: JSON.stringify({ using: [CORE, MAIL, SUBMISSION], methodCalls }),
      })
    ).json();
    return calls.map(([name], i) => {
      const [method, result] = methodResponses[i] ?? [];
      if (method !== name) throw new Refused(t.operationRefused(result?.type ?? name));
      return result;
    });
  }
  function downloadPath(accountId: string, a: { blobId: string; type: string; name: string | null }) {
    const url = raw.downloadUrl
      .replace("{accountId}", encodeURIComponent(accountId))
      .replace("{blobId}", encodeURIComponent(a.blobId))
      .replace("{type}", encodeURIComponent(a.type))
      .replace("{name}", encodeURIComponent(a.name || t.attachmentFile));
    const target = new URL(url, "https://mail.invalid");
    return target.pathname + target.search;
  }
  /** The most a file may weigh, as the server says; 50 MB when it doesn't. */
  const maxUpload = raw.capabilities[CORE]?.maxSizeUpload ?? 50_000_000;

  async function call<T>(accountId: string, name: string, args: Record<string, unknown> = {}) {
    return (await batch(accountId, [[name, args]]))[0] as T;
  }

  async function open(account: Account) {
    const [mailboxes, identities] = (await batch(account.id, [
      ["Mailbox/get", { properties: ["id", "role", "name", "unreadEmails"] }],
      ["Identity/get", {}],
    ])) as [
      { list: { id: string; role: string | null; name: string; unreadEmails: number }[] },
      { list: Identity[] },
    ];
    const folders: Folder[] = ROLES.flatMap((role) => {
      const found = mailboxes.list.find((f) => f.role === role);
      return found ? [{ id: found.id, role, name: t.folders[role], unread: found.unreadEmails }] : [];
    });
    const folder = (role: Role) => folders.find((f) => f.role === role)?.id;
    const inbox = folder("inbox"),
      drafts = folder("drafts"),
      sent = folder("sent");
    if (!inbox) throw new Error(t.inboxUnreachable);
    const identity = identities.list.find((i) => i.email.toLowerCase() === account.email.toLowerCase());

    function draftObject(o: Outgoing) {
      return {
        mailboxIds: { [drafts!]: true },
        keywords: { $draft: true, $seen: true },
        from: [{ email: identity!.email, ...(identity!.name && { name: identity!.name }) }],
        to: o.to,
        ...(o.cc.length && { cc: o.cc }),
        ...(o.bcc.length && { bcc: o.bcc }),
        subject: o.subject,
        ...(o.inReplyTo?.length && { inReplyTo: o.inReplyTo }),
        ...(o.references?.length && { references: o.references }),
        textBody: [{ partId: "body", type: "text/plain" }],
        bodyValues: { body: { value: o.body } },
        ...(o.attachments.length && {
          attachments: o.attachments.map((a) => ({
            blobId: a.blobId,
            type: a.type,
            name: a.name,
            disposition: "attachment",
          })),
        }),
      };
    }

    /** Sets or clears a keyword ($seen, $flagged…) on messages. */
    async function mark(ids: string[], keyword: string, on: boolean) {
      const update = Object.fromEntries(ids.map((id) => [id, { [`keywords/${keyword}`]: on || null }]));
      const result = await call<SetResult>(account.id, "Email/set", { update });
      if (result.notUpdated && Object.keys(result.notUpdated).length) throw new Error(t.changeRefused);
    }

    return {
      account,
      folders,
      folder,
      sender: identity && drafts && sent ? identity.email : null,
      async page(folderId: string, search = "", position = 0): Promise<Page> {
        const filter = search.trim() ? { inMailbox: folderId, text: search.trim() } : { inMailbox: folderId };
        const [query, get] = await batch(account.id, [
          [
            "Email/query",
            { filter, sort: [{ property: "receivedAt", isAscending: false }], limit: PAGE, position },
          ],
          ["Email/get", { "#ids": { resultOf: "0", name: "Email/query", path: "/ids" }, properties: summaryFields }],
        ]);
        const ids: string[] = query.ids;
        const byId = new Map((get.list as Summary[]).map((m) => [m.id, m]));
        return {
          list: ids.flatMap((id) => byId.get(id) ?? []),
          more: ids.length === PAGE,
          next: position + ids.length,
        };
      },
      async read(id: string): Promise<OpenMessage> {
        const { list } = await call<{ list: Message[] }>(account.id, "Email/get", {
          ids: [id],
          properties: [
            ...summaryFields,
            "cc",
            "bcc",
            "replyTo",
            "messageId",
            "inReplyTo",
            "references",
            "textBody",
            "htmlBody",
            "bodyValues",
            "attachments",
            AUTHENTICATION_RESULTS,
          ],
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
          maxBodyValueBytes: 5_000_000,
        });
        const message = list[0];
        if (!message) throw new Error(t.messageGone);
        const parts = message.textBody.length ? message.textBody : message.htmlBody;
        const body = parts
          .map((p) => {
            const value = (p.partId && message.bodyValues[p.partId]?.value) || "";
            return p.type === "text/html" ? htmlToText(value) : value;
          })
          .join("\n\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        // Inline images referenced by the HTML are part of the body, not files to open.
        const attachments = (message.attachments ?? [])
          .filter((a) => a.disposition === "attachment" || !a.cid)
          .map(({ blobId, name, type, size }) => ({ blobId, name, type, size }));
        const value = (p: Part) => (p.partId && message.bodyValues[p.partId]?.value) || "";
        // A mixed message can interleave plain text parts with the HTML ones.
        const html = message.htmlBody.some((p) => p.type === "text/html")
          ? message.htmlBody
              .filter((p) => p.type === "text/html" || p.type === "text/plain")
              .map((p) => (p.type === "text/html" ? value(p) : `<pre>${escapeHtml(value(p))}</pre>`))
              .join("\n")
          : null;
        // Only the raster images the HTML refers to: any other part could be a document of its own.
        const inline = new Map<string, InlinePart>();
        for (const p of [...message.htmlBody, ...(message.attachments ?? [])]) {
          const cid = p.cid?.replace(/^<|>$/g, "");
          const type = rasterType(p.type);
          if (html && cid && p.blobId && type && html.includes(`cid:${cid}`)) inline.set(cid, { cid, blobId: p.blobId, type });
        }
        return {
          ...message,
          body,
          attachments,
          html,
          inline: [...inline.values()],
          unverified: failedAuthentication(message[AUTHENTICATION_RESULTS]),
        };
      },
      /** The inline images of a message as data URLs by cid; one that fails is left out. */
      async inlineImages(parts: InlinePart[]) {
        const loaded: Record<string, string> = {};
        await Promise.all(
          parts.map(async (p) => {
            try {
              const blob = await (await send(downloadPath(account.id, { ...p, name: p.cid }))).blob();
              loaded[p.cid] = await dataUrl(blob, p.type);
            } catch {
              // The rest of the message still shows.
            }
          }),
        );
        return loaded;
      },
      mark,
      image,
      maxUpload,
      /**
       * Sends a file to the mail server, to attach to a draft. `content` is the file itself on the
       * web; on a device, the file is read from its local URI.
       */
      async upload(file: { name: string; type: string; size: number; uri: string; content?: Blob }) {
        if (file.size > maxUpload) throw new Refused(t.fileTooLarge(file.name, formatSize(maxUpload)));
        const content = file.content ?? (await (await fetch(file.uri)).blob());
        const path = new URL(raw.uploadUrl.replace("{accountId}", encodeURIComponent(account.id)), "https://mail.invalid");
        const uploaded: { blobId: string; type: string; size: number } = await (
          await send(path.pathname, {
            method: "POST",
            body: content,
            headers: { "content-type": file.type || "application/octet-stream" },
          })
        ).json();
        return { blobId: uploaded.blobId, name: file.name, type: uploaded.type || file.type, size: uploaded.size };
      },
      async move(id: string, from: string, to: string) {
        const result = await call<SetResult>(account.id, "Email/set", {
          update: { [id]: { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true } },
        });
        if (result.notUpdated?.[id]) throw new Error(t.moveRefused);
      },
      async destroy(id: string) {
        const result = await call<SetResult>(account.id, "Email/set", { destroy: [id] });
        if (result.notDestroyed?.[id]) throw new Error(t.deleteRefused);
      },
      /** Saves the draft, replacing the previous version of it in the same request. Returns its new id. */
      async saveDraft(o: Outgoing, replacing: string | null) {
        if (!identity || !drafts) throw new Refused(t.cannotSaveDraft);
        const result = await call<SetResult>(account.id, "Email/set", {
          create: { draft: draftObject(o) },
          ...(replacing && { destroy: [replacing] }),
        });
        const created = result.created?.draft;
        if (!created) throw new Refused(result.notCreated?.draft?.description ?? t.draftRefused);
        return created.id;
      },
      /**
       * Submits a saved draft, files it in Sent, then marks the message it answers. Throws Refused
       * when the server answered no (nothing went out); any other error leaves delivery unknown.
       */
      async submit(draftId: string, answering: Outgoing["answering"]) {
        if (!identity || !sent || !drafts) throw new Refused(t.noIdentity);
        const result = await call<SetResult>(account.id, "EmailSubmission/set", {
          create: { mail: { emailId: draftId, identityId: identity.id } },
          onSuccessUpdateEmail: {
            "#mail": {
              [`mailboxIds/${drafts}`]: null,
              [`mailboxIds/${sent}`]: true,
              "keywords/$draft": null,
            },
          },
        });
        if (!result.created?.mail) {
          const reason = result.notCreated?.mail;
          throw new Refused(
            reason?.type === "invalidRecipients"
              ? t.recipientRefused
              : (reason?.description ?? t.sendRefused),
          );
        }
        // Sent already: a failure to mark the original must not read as a failure to send.
        if (answering) await mark([answering.id], answering.keyword, true).catch(() => {});
      },
      /** Web only: downloads an attachment through the authenticated relay and saves it. */
      async download(a: Attachment) {
        const blob = await (await send(downloadPath(account.id, a))).blob();
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = a.name || t.attachmentFile;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      },
    };
  }
  /**
   * A remote image of a message, fetched by Amana's server so the sender never sees the reader's
   * address, as a data URL; null when it is not a raster image.
   */
  async function image(url: string) {
    const blob = await (await send(`/api/image?url=${encodeURIComponent(url)}`)).blob();
    const type = rasterType(blob.type);
    return type ? dataUrl(blob, type) : null;
  }

  return { accounts, open };
}

export type Mail = Awaited<ReturnType<typeof connectMail>>;
export type Inbox = Awaited<ReturnType<Mail["open"]>>;
