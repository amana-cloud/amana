import { DomUtils, parseDocument } from "htmlparser2";
import { Platform } from "react-native";
import type { Session } from "./auth";
import type { Address, Attachment, Outgoing, Source } from "./compose";
import { inExpoGo, metroOrigin } from "./expoGo";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
function apiOrigin() {
  if (process.env.EXPO_PUBLIC_API_ORIGIN) return process.env.EXPO_PUBLIC_API_ORIGIN;
  if (inExpoGo) return metroOrigin();
  return Platform.OS === "web" ? "" : "http://127.0.0.1:8590";
}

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
  textBody: { partId: string; type: string }[];
  htmlBody: { partId: string; type: string }[];
  bodyValues: Record<string, { value: string }>;
  attachments: (Attachment & { disposition: string | null; cid: string | null })[];
};
export type OpenMessage = Omit<Message, "attachments"> & Source & { attachments: Attachment[] };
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

const ROLES: { role: Role; name: string }[] = [
  { role: "inbox", name: "Réception" },
  { role: "drafts", name: "Brouillons" },
  { role: "sent", name: "Envoyés" },
  { role: "archive", name: "Archives" },
  { role: "junk", name: "Indésirables" },
  { role: "trash", name: "Corbeille" },
];
const PAGE = 30;
const summaryFields = ["id", "subject", "from", "to", "receivedAt", "preview", "keywords", "mailboxIds", "hasAttachment"];

export async function connectMail(session: Session) {
  const origin = apiOrigin();
  async function send(path: string, init?: RequestInit) {
    const res = await fetch(origin + path, {
      ...init,
      headers: {
        authorization: await session.authorization(),
        ...(init?.body && { "content-type": "application/json" }),
      },
    });
    if (res.status === 401 || res.status === 403) throw new Error("Session refusée. Reconnectez-vous.");
    if (!res.ok) throw new Error(`Serveur de messagerie indisponible (HTTP ${res.status}).`);
    return res;
  }

  const raw: {
    primaryAccounts: Record<string, string>;
    apiUrl: string;
    downloadUrl: string;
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
    throw new Error("Boîte de réception introuvable.");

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
      if (method !== name) throw new Refused(`Opération refusée (${result?.type ?? name}).`);
      return result;
    });
  }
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
    const folders: Folder[] = ROLES.flatMap(({ role, name }) => {
      const found = mailboxes.list.find((f) => f.role === role);
      return found ? [{ id: found.id, role, name, unread: found.unreadEmails }] : [];
    });
    const folder = (role: Role) => folders.find((f) => f.role === role)?.id;
    const inbox = folder("inbox"),
      drafts = folder("drafts"),
      sent = folder("sent");
    if (!inbox) throw new Error("Boîte de réception inaccessible.");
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
      if (result.notUpdated && Object.keys(result.notUpdated).length) throw new Error("Modification refusée.");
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
          ],
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
        });
        const message = list[0];
        if (!message) throw new Error("Ce message a été déplacé ou supprimé.");
        const parts = message.textBody.length ? message.textBody : message.htmlBody;
        const body = parts
          .map((p) => {
            const value = message.bodyValues[p.partId]?.value ?? "";
            return p.type === "text/html" ? DomUtils.innerText(parseDocument(value)) : value;
          })
          .join("\n\n")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
        // Inline images referenced by the HTML are part of the body, not files to open.
        const attachments = (message.attachments ?? [])
          .filter((a) => a.disposition === "attachment" || !a.cid)
          .map(({ blobId, name, type, size }) => ({ blobId, name, type, size }));
        return { ...message, body, attachments };
      },
      mark,
      async move(id: string, from: string, to: string) {
        const result = await call<SetResult>(account.id, "Email/set", {
          update: { [id]: { [`mailboxIds/${from}`]: null, [`mailboxIds/${to}`]: true } },
        });
        if (result.notUpdated?.[id]) throw new Error("Déplacement refusé.");
      },
      async destroy(id: string) {
        const result = await call<SetResult>(account.id, "Email/set", { destroy: [id] });
        if (result.notDestroyed?.[id]) throw new Error("Suppression refusée.");
      },
      /** Saves the draft, replacing the previous version of it in the same request. Returns its new id. */
      async saveDraft(o: Outgoing, replacing: string | null) {
        if (!identity || !drafts) throw new Refused("Cette boîte ne peut pas enregistrer de brouillon.");
        const result = await call<SetResult>(account.id, "Email/set", {
          create: { draft: draftObject(o) },
          ...(replacing && { destroy: [replacing] }),
        });
        const created = result.created?.draft;
        if (!created) throw new Refused(result.notCreated?.draft?.description ?? "Le serveur a refusé le brouillon.");
        return created.id;
      },
      /**
       * Submits a saved draft, files it in Sent, then marks the message it answers. Throws Refused
       * when the server answered no (nothing went out); any other error leaves delivery unknown.
       */
      async submit(draftId: string, answering: Outgoing["answering"]) {
        if (!identity || !sent || !drafts) throw new Refused("Identité d’envoi indisponible.");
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
              ? "Une adresse de destinataire est refusée."
              : (reason?.description ?? "Envoi refusé. Le message reste dans les brouillons."),
          );
        }
        // Sent already: a failure to mark the original must not read as a failure to send.
        if (answering) await mark([answering.id], answering.keyword, true).catch(() => {});
      },
      /** Web only: downloads an attachment through the authenticated relay and saves it. */
      async download(a: Attachment) {
        const url = raw.downloadUrl
          .replace("{accountId}", encodeURIComponent(account.id))
          .replace("{blobId}", encodeURIComponent(a.blobId))
          .replace("{type}", encodeURIComponent(a.type))
          .replace("{name}", encodeURIComponent(a.name || "piece-jointe"));
        const target = new URL(url, "https://mail.invalid");
        const blob = await (await send(target.pathname + target.search)).blob();
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = a.name || "piece-jointe";
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
      },
    };
  }
  return { accounts, open };
}

export type Mail = Awaited<ReturnType<typeof connectMail>>;
export type Inbox = Awaited<ReturnType<Mail["open"]>>;
