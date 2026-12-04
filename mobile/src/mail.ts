import { DomUtils, parseDocument } from "htmlparser2";
import { Platform } from "react-native";
import type { Session } from "./auth";
import { inExpoGo, metroOrigin } from "./expoGo";

const CORE = "urn:ietf:params:jmap:core";
const MAIL = "urn:ietf:params:jmap:mail";
const SUBMISSION = "urn:ietf:params:jmap:submission";
function apiOrigin() {
  if (process.env.EXPO_PUBLIC_API_ORIGIN) return process.env.EXPO_PUBLIC_API_ORIGIN;
  if (inExpoGo) return metroOrigin();
  return Platform.OS === "web" ? "" : "http://127.0.0.1:8590";
}

type Address = { email: string; name?: string | null };
type Identity = Address & { id: string };
export type Account = { id: string; email: string; personal: boolean };
export type Summary = {
  id: string;
  subject: string;
  preview: string;
  keywords?: Record<string, boolean>;
  from: Address[] | null;
  receivedAt: string;
};
type Message = Summary & {
  replyTo: Address[] | null;
  messageId: string[] | null;
  references: string[] | null;
  textBody: { partId: string; type: string }[];
  htmlBody: { partId: string; type: string }[];
  bodyValues: Record<string, { value: string }>;
};
type Folder = { id: string; role: string | null };
type Call = [string, Record<string, unknown>, string];
type SetResult = { created?: Record<string, { id: string }>; notCreated?: Record<string, { type: string }> };
const summaryFields = ["id", "subject", "from", "receivedAt", "preview", "keywords"];

export async function connectMail(session: Session) {
  const origin = apiOrigin();
  async function fetchJson(path: string, init?: RequestInit) {
    const res = await fetch(origin + path, {
      ...init,
      headers: {
        authorization: await session.authorization(),
        ...(init && { "content-type": "application/json" }),
      },
    });
    if (res.status === 401 || res.status === 403) throw new Error("Session refusée. Reconnectez-vous.");
    if (!res.ok) throw new Error(`Serveur de messagerie indisponible (HTTP ${res.status}).`);
    return res.json();
  }

  const raw: {
    primaryAccounts: Record<string, string>;
    apiUrl: string;
    accounts: Record<string, { name: string; accountCapabilities: Record<string, unknown> }>;
  } = await fetchJson("/jmap/session");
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

  async function call<T>(accountId: string, name: string, args: Record<string, unknown> = {}) {
    const call: Call = [name, { ...args, accountId }, "result"];
    const { methodResponses } = await fetchJson(path, {
      method: "POST",
      body: JSON.stringify({ using: [CORE, MAIL, SUBMISSION], methodCalls: [call] }),
    });
    const [method, result] = methodResponses[0];
    if (method !== name) throw new Error(`Opération refusée (${result.type ?? name}).`);
    return result as T;
  }

  async function open(account: Account) {
    const [folders, identities] = await Promise.all([
      call<{ list: Folder[] }>(account.id, "Mailbox/get", { properties: ["id", "role"] }),
      call<{ list: Identity[] }>(account.id, "Identity/get"),
    ]);
    const folder = (role: string) => folders.list.find((f) => f.role === role)?.id;
    const inbox = folder("inbox"),
      drafts = folder("drafts"),
      sent = folder("sent");
    if (!inbox) throw new Error("Boîte de réception inaccessible.");
    const identity = identities.list.find((i) => i.email.toLowerCase() === account.email.toLowerCase());
    return {
      account,
      sender: identity && drafts && sent ? identity.email : null,
      async page(position = 0) {
        const { ids } = await call<{ ids: string[] }>(account.id, "Email/query", {
          filter: { inMailbox: inbox },
          sort: [{ property: "receivedAt", isAscending: false }],
          limit: 30,
          position,
        });
        if (!ids.length) return { list: [], more: false, next: position };
        const { list } = await call<{ list: Summary[] }>(account.id, "Email/get", {
          ids,
          properties: summaryFields,
        });
        const byId = new Map(list.map((m) => [m.id, m]));
        return {
          list: ids.flatMap((id) => byId.get(id) ?? []),
          more: ids.length === 30,
          next: position + ids.length,
        };
      },
      async read(id: string) {
        const { list } = await call<{ list: Message[] }>(account.id, "Email/get", {
          ids: [id],
          properties: [
            ...summaryFields,
            "messageId",
            "references",
            "replyTo",
            "textBody",
            "htmlBody",
            "bodyValues",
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
          .trim();
        return {
          ...message,
          body,
          recipients: message.replyTo?.length ? message.replyTo : (message.from ?? []),
        };
      },
      async saveReply(original: OpenMessage, body: string) {
        if (!identity || !drafts || !sent || !body.trim() || !original.recipients.length) {
          throw new Error("Cette réponse ne peut pas être envoyée.");
        }
        const refs = [...(original.references ?? []), ...(original.messageId ?? [])];
        const draft = {
          mailboxIds: { [drafts]: true },
          keywords: { $draft: true, $seen: true },
          from: [{ email: identity.email }],
          to: original.recipients,
          subject: /^\s*re\s*:/i.test(original.subject) ? original.subject : "Re: " + original.subject,
          ...(original.messageId?.length && { inReplyTo: original.messageId, references: refs }),
          textBody: [{ partId: "body", type: "text/plain" }],
          bodyValues: { body: { value: body } },
        };
        const result = await call<SetResult>(account.id, "Email/set", { create: { draft } });
        if (!result.created?.draft) throw new Error("Le serveur a refusé le brouillon.");
        return result.created.draft.id;
      },
      async submit(draftId: string) {
        if (!identity || !sent || !drafts) throw new Error("Identité d’envoi indisponible.");
        const result = await call<SetResult>(account.id, "EmailSubmission/set", {
          create: { reply: { emailId: draftId, identityId: identity.id } },
          onSuccessUpdateEmail: {
            "#reply": {
              [`mailboxIds/${drafts}`]: null,
              [`mailboxIds/${sent}`]: true,
              "keywords/$draft": null,
            },
          },
        });
        if (!result.created?.reply) throw new Error("Envoi refusé. Votre réponse reste dans les brouillons.");
      },
    };
  }
  return { accounts, open };
}

export type Mail = Awaited<ReturnType<typeof connectMail>>;
export type Inbox = Awaited<ReturnType<Mail["open"]>>;
export type OpenMessage = Message & { body: string; recipients: Address[] };
