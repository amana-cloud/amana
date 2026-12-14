import type { Category, SenderRules } from '../categories';
import type { Counts, Scope } from '../threads';
import type { TimuApi } from '../timu/api';
import type {
  AccountDetails,
  AdminDirectory,
  AdminDnsCheck,
  AdminDomain,
  Attachment,
  Calendar,
  CalendarEvent,
  Contact,
  ContactCard,
  Delegate,
  DeparturePlan,
  Email,
  FilterRule,
  Identity,
  Invitation,
  Label,
  MailAccount,
  NewAdminUser,
  NewCalendarEvent,
  NewContactCard,
  OrganizationDirectory,
  ParticipationStatus,
  PersonalSettings,
  Vacation,
} from '../types';
import type { EmailPatch } from './diff';
import type { Unsubscribe } from './unsubscribe';

/** What the app knows, as loaded from a source. */
export interface Mailbox {
  /** The messages loaded so far (pages, and what changed since), kept current. */
  emails: Email[];
  labels: Label[];
  me: Contact;
  /** Addresses the user can send as: their own first, then the shared mailboxes they belong to. */
  identities: Identity[];
  /** Every mailbox the person can open, their own first; one alone when they belong to no group. */
  accounts: MailAccount[];
  /** The one open (an id of `accounts`). */
  accountId: string;
  /**
   * Changes when the source started over (it could no longer tell what
   * changed): messages loaded before are gone, lists load again.
   */
  generation: number;
}

/** What a list shows, as asked of a source. */
export interface ListQuery {
  scope: Scope;
  /** An inbox tab, the user's sender rules applied over the sort. */
  category: { id: Category; rules: SenderRules } | null;
  /** Search (search.ts syntax); empty for none. */
  search: string;
  rules?: SenderRules;
  /** Reference instant shared by relative date searches, including later pages. */
  now?: number;
  /** A row per conversation (JMAP collapseThreads); false lists each message on its own. */
  conversations: boolean;
}

/** One page of a list: its rows (conversations, or messages alone), newest first. */
export interface Page {
  /** Every message of the page's conversations, whatever their folder: each row opens whole. */
  emails: Email[];
  /**
   * For each conversation, the newest message matching the query; each matching message when rows
   * are messages. Where the next page starts.
   */
  hits: Email[];
  /** False on the last page. */
  more: boolean;
}

/** Where a page starts: after this message, normally at this position (if it is gone meanwhile). */
export interface PageStart {
  after: string;
  position: number;
}

/**
 * Local edits, as found by `diff()`: the app changes its in-memory list and
 * the source only has to replay the difference on the server.
 */
export type Change =
  /** Folder, labels, read or starred changed: `before` is the state the server has. */
  | { type: 'update'; email: Email; before: Email }
  /** A draft saved, or a message sent (folder "sent"). */
  | { type: 'create'; email: Email }
  | { type: 'destroy'; id: string };

/** A file on the server, ready to be attached. */
export interface Uploaded {
  blobId: string;
  type: string;
}

/** HTML body of a message, with its inline images. */
export interface MessageHtml {
  html: string;
  /** Inline images by Content-ID, as object URLs: whoever shows the message revokes them. */
  inline: Record<string, string>;
  /** The sender's domain failed authentication (DMARC or SPF) when the message was received. */
  unverified?: boolean;
}

export interface PushOptions {
  /** Lets the request finish after the page is closed. */
  keepalive?: boolean;
}

/**
 * What a signed-in session offers on every instance, with or without mail: Timu, the person's own
 * settings and devices, their role, and the organization's administration.
 */
export interface AccountSource {
  timu: TimuApi;
  /** Role, shared mailboxes and storage, read when the account panel opens (always current). */
  account(): Promise<AccountDetails>;
  /** The organization's administration, through Amana's backend (admin role required). */
  admin: AdminApi;
  /** What the person manages of their own account: profile, devices, who may open their mailbox. */
  personal: PersonalApi;
  /**
   * Ends the session on the server (token revoked). With `endSession`, also at
   * the identity provider, which may leave the page and come back signed out.
   */
  signOut?(options?: { endSession?: boolean }): Promise<void>;
}

export interface MailSource extends AccountSource {
  /** The mailboxes, and what changed in the messages loaded so far. */
  load(): Promise<Mailbox>;
  /** A page of a list: the first one without `start`. Its messages count as loaded from then on. */
  page(query: ListQuery, start: PageStart | null, size: number): Promise<Page>;
  /** No longer keeps these messages current, nor returns them from `load`, until a page brings them again. */
  forget?(ids: string[]): void;
  /**
   * Unread badges, and the totals of the list shown, as the server counts them: conversations, or
   * messages when the list's rows are (`list.conversations`).
   */
  counts(rules: SenderRules, tabs: boolean, list: ListQuery): Promise<Counts>;
  /**
   * Writes local edits. When the server turns down some of them, the others still go through and
   * PartlyRefusedError names the messages refused. Resolves with the server's ids of the messages
   * created, by the ids they were pushed with.
   */
  push(changes: Change[], options?: PushOptions): Promise<Record<string, string>>;
  /**
   * Changes every message of a list on the server, those never loaded too ("select all"), or these
   * messages; null deletes them for good. Returns the messages changed, for an undo; a
   * PartlyRefusedError, with those changed, when the server kept refusing some.
   */
  bulk(target: ListQuery | string[], patch: EmailPatch | null): Promise<string[]>;
  createLabel(name: string, hue: number): Promise<Label>;
  /** Calls back when the server state changes (new mail, another client). Returns an unsubscribe function. */
  subscribe(onChange: () => void): () => void;
  /**
   * Whole text of messages, by id: lists only carry a preview, the text is
   * read when a conversation is opened or quoted.
   */
  texts(ids: string[]): Promise<Record<string, string>>;
  /** HTML body of a message whose `hasHtml` is set. */
  html(email: Email): Promise<MessageHtml>;
  /**
   * A remote image of a message, fetched by Amana's server so that the sender never sees the
   * reader's browser: only raster images come back.
   */
  image(url: string): Promise<Blob>;
  /** The message as it was received, headers and every part, as text. */
  original(email: Email): Promise<string>;
  /** How to leave the mailing list a message came from; null when it names none. */
  unsubscribeOptions(email: Email): Promise<Unsubscribe | null>;
  /** One-click unsubscribing (RFC 8058), made by Amana's server so the reader's address stays hidden. */
  unsubscribe(url: string): Promise<void>;
  /** The Personnel folder as one mbox file, for the person to keep (before they leave). */
  exportPersonal(): Promise<Blob>;
  /** Content of an attachment. */
  download?(attachment: Attachment): Promise<Blob>;
  /**
   * Puts a file attached in the composer on the server, saying how far it got (0 to 1); a message
   * then refers to it. Absent when attachments carry no content.
   */
  upload?(file: File, progress: (done: number) => void, signal: AbortSignal): Promise<Uploaded>;
  /** What the server accepts, in bytes: a file, and all the files of a message. */
  limits: { file: number; message: number };
  /** The same session on another of `Mailbox.accounts`. */
  openAccount(id: string): Promise<MailSource>;
  /** Sets the signature added to what is written from one of `Mailbox.identities` (empty for none). */
  setSignature(identity: Contact, signature: string): Promise<void>;
  /** The automatic reply of the person's own mailbox; absent when the server sends none. */
  vacation?: VacationApi;
  /** The filters of the person's own mailbox; absent in another mailbox, or when the server runs none. */
  filters?: FiltersApi;
  /** Sending at a later time; absent when the server cannot hold messages back. */
  scheduling?: SchedulingApi;
  /** Their calendars; absent when the server keeps none. */
  calendars?: CalendarApi;
  /** Their address book, and the organization's directory; absent when the server keeps no contacts. */
  contacts?: ContactsApi;
}

/**
 * The organization's people and groups. Every call needs the admin role (ForbiddenError otherwise);
 * a change the directory turns down throws an AdminError.
 */
/** The instance's settings, given in the administration; null when not given. */
export interface InstanceSettings {
  /** What the apps call the server, in place of its address. */
  name: string | null;
  /** The organization's logo, an HTTPS address. */
  logoUrl: string | null;
}

export interface AdminApi {
  directory(): Promise<AdminDirectory>;
  createUser(user: NewAdminUser): Promise<void>;
  setEnabled(userId: string, enabled: boolean): Promise<void>;
  /** Sets a temporary password, changed at next sign-in. */
  resetPassword(userId: string, password: string): Promise<void>;
  setMember(groupId: string, userId: string, member: boolean): Promise<void>;
  /** Replaces who may open a person's mailbox. */
  setDelegates(userId: string, delegates: Delegate[]): Promise<void>;
  /** A person leaves: access cut, mail handed to a successor until the purge, an automatic reply. */
  planDeparture(userId: string, plan: DeparturePlan): Promise<void>;
  /** They stay after all, before the purge. */
  cancelDeparture(userId: string): Promise<void>;
  /** Sets the storage limit of a user's or group's mailbox, in bytes; null lifts it. */
  setLimit(id: string, bytes: number | null): Promise<void>;
  /** Replaces the other addresses of a user's or group's mailbox (local parts or whole addresses). */
  setAliases(id: string, aliases: string[]): Promise<void>;
  /** The mail domains, the main one first, with the DNS records each needs. */
  domains(): Promise<AdminDomain[]>;
  /** Whether each record of a domain is published, in the order of its records. */
  checkDomain(id: string): Promise<AdminDnsCheck[]>;
  /** Adds a domain aliases may use. */
  createDomain(name: string): Promise<void>;
  /** Removes a domain nothing uses; never the main one. */
  deleteDomain(id: string): Promise<void>;
  /** Adds a group, and so a shared mailbox at name@domain. */
  createGroup(name: string): Promise<void>;
  /** Removes a group: its members lose the shared mailbox, which the mail server keeps. */
  deleteGroup(groupId: string): Promise<void>;
  /** The instance's settings, as the apps read them. */
  settings(): Promise<InstanceSettings>;
  /** Changes them all; an empty one takes it away. The settings as kept. */
  saveSettings(settings: InstanceSettings): Promise<InstanceSettings>;
}

/** The calendars of every account the person can open, their own first. */
export interface CalendarApi {
  list(): Promise<Calendar[]>;
  /** A new calendar of the person's own. */
  create(name: string, color: string): Promise<Calendar>;
  update(calendar: Calendar, patch: CalendarPatch): Promise<void>;
  /**
   * The events of these calendars overlapping [from, to) (instants), repeating ones as their
   * occurrences; floating ones placed in `floatingZone`.
   */
  searchEvents(calendars: Calendar[], text: string, floatingZone: string): Promise<CalendarEvent[]>;
  events(calendars: Calendar[], from: Date, to: Date, floatingZone: string): Promise<CalendarEvent[]>;
  createEvent(event: NewCalendarEvent): Promise<void>;
  /** Changes an event, or of a repeating one, this occurrence or the whole series; in the same account. */
  updateEvent(event: CalendarEvent, next: NewCalendarEvent, scope: EventScope): Promise<void>;
  /** Gone for good, on the server: the event, or of a repeating one, this occurrence or the series. */
  deleteEvent(event: CalendarEvent, scope: EventScope): Promise<void>;
  /**
   * The person's answer to an invitation (`event.me`): of a repeating one, for this occurrence alone
   * or the whole series. Its organizer is told.
   */
  respond(event: CalendarEvent, status: ParticipationStatus, scope: EventScope): Promise<void>;
  /**
   * The event a message is about (its calendar part), as their calendar keeps it, else as the
   * message has it; null when it carries none.
   */
  fromMessage(email: Email, floatingZone: string): Promise<Invitation | null>;
  /** Adds the event a message carries to the person's first calendar, under its own UID. */
  addFromMessage(email: Email): Promise<void>;
  /** The events of an iCalendar file added to a calendar, under their own UIDs; those it holds already are skipped. */
  importEvents(calendar: Calendar, file: File): Promise<{ added: number; skipped: number }>;
  /** A calendar's events as an iCalendar file. */
  exportEvents(calendar: Calendar): Promise<string>;
  /** Of an event the person organizes, moves it to the time a message proposes (an iTIP COUNTER). */
  acceptCounter(email: Email): Promise<void>;
  /**
   * Of an event the person organizes, turns down the time a message proposes (an iTIP
   * DECLINECOUNTER): the event stays as it is, and the one who proposed gets this message.
   */
  declineCounter(email: Email, note: { subject: string; text: string }): Promise<void>;
}

/** Of a repeating event, what a change is for. */
export type EventScope = 'occurrence' | 'series';

export type CalendarPatch = Partial<Pick<Calendar, 'name' | 'color' | 'visible'>>;

/** The person's own address book, and who is in their organization. */
export interface ContactsApi {
  /** Every card, sorted by name. */
  list(): Promise<ContactCard[]>;
  create(card: NewContactCard): Promise<ContactCard>;
  /** Many at once (an address book imported), in as few requests as the server allows. */
  createMany(cards: NewContactCard[]): Promise<void>;
  /** Changes what the form shows; what another app keeps on the card (labels, other fields) stays. */
  update(card: ContactCard, next: NewContactCard): Promise<ContactCard>;
  remove(card: ContactCard): Promise<void>;
  /** The organization's people and shared mailboxes, through Amana's backend. */
  directory(): Promise<OrganizationDirectory>;
}

/** Messages the server holds back until a time (Email.scheduled), sent from "Sent". */
interface SchedulingApi {
  /** How far ahead a message can be held, in seconds. */
  maxDelay: number;
  /** The message stays unsent, back in Drafts. */
  cancel(email: Email): Promise<void>;
}

export interface FiltersApi {
  list(): Promise<FilterRule[]>;
  /** Replaces them all, in their order. */
  save(rules: FilterRule[]): Promise<void>;
}

export interface VacationApi {
  get(): Promise<Vacation>;
  set(vacation: Vacation): Promise<void>;
}

export interface Profile {
  firstName: string;
  lastName: string;
  photo: string | null;
}
export interface PersonalApi {
  devices(): Promise<{ id: string; name: string; ed25519?: string; curve25519?: string }[]>;
  /** The account's crypto user ID, under which its devices publish their keys. */
  cryptoIdentity(): Promise<{ user_id: string }>;
  /** A key upload of the crypto SDK, as the device itself, answered with the one-time keys the server holds. */
  publishDeviceKeys(id: string, secret: string, upload: unknown): Promise<unknown>;
  /** Devices' keys, as the crypto SDK asks for them (Matrix's keys/query). */
  queryDeviceKeys(query: unknown): Promise<unknown>;
  /** One-time keys of devices, each handed out once (Matrix's keys/claim). */
  claimDeviceKeys(claim: unknown): Promise<unknown>;
  /** Messages to other devices, as the device itself; the same `txn` sent again changes nothing. */
  sendToDevices(id: string, secret: string, type: string, txn: string, body: unknown): Promise<unknown>;
  /**
   * What came for the device since `since`, as Matrix's sync has it; waits up to `timeout` ms for
   * something to come.
   */
  syncDevice(id: string, secret: string, since: string | null, timeout: number): Promise<unknown>;
  /** The account's cross-signing keys, as the crypto SDK makes them (Matrix's device_signing/upload). */
  uploadSigningKeys(body: unknown): Promise<unknown>;
  /** Signatures the account's keys made (Matrix's signatures/upload). */
  uploadSignatures(body: unknown): Promise<unknown>;
  /** Data the account keeps for its devices, of a type, as the device itself; null when there is none. */
  accountData(id: string, secret: string, type: string): Promise<unknown | null>;
  /** Keeps data for the account, as the device itself; replacing a secret asks for `auth`, the password. */
  keepAccountData(id: string, secret: string, type: string, content: unknown, auth?: unknown): Promise<void>;
  /** Registers a device, or renames one: a new device's secret, given this once; null for a rename. */
  registerDevice(id: string, name: string): Promise<string | null>;
  forgetDevice(id: string): Promise<void>;
  profile(id?: string): Promise<Profile>;
  saveProfile(profile: Profile): Promise<void>;
  settings(): Promise<PersonalSettings>;
  setDelegates(delegates: Delegate[]): Promise<void>;
}

/** Why the directory turned a change down, as Amana's backend tells it. */
/** `kept`: the mail server still holds a mailbox at that address, from a deleted group. */
/** `gone`: a forgotten device, whose ID the server refuses from then on. */
export type AdminRefusal =
  | 'taken'
  | 'kept'
  | 'self'
  | 'invalid'
  | 'missing'
  | 'primary'
  | 'in-use'
  | 'gone'
  | 'failed'
  /** The account's secrets ask for its password: none given, a wrong one, or none it can check. */
  | 'password-needed'
  | 'password-wrong'
  | 'password-unavailable'
  /** Too many passwords given lately: passes with time. */
  | 'too-many';

export class AdminError extends Error {
  constructor(
    readonly refusal: AdminRefusal,
    /** The backend's own explanation (in English). */
    readonly detail: string,
  ) {
    super(`${refusal}: ${detail}`);
    this.name = 'AdminError';
  }
}

/** The backend refused: the person lacks the role the request needs. */
export class ForbiddenError extends Error {
  constructor() {
    super('Forbidden');
    this.name = 'ForbiddenError';
  }
}

/** The server rejected the credentials (wrong password, or session gone). */
/**
 * The mail server refused to send for now: the account sent as many messages as it may in an hour
 * (an SMTP 452 4.4.5 the server reports in the refused submission).
 */
export class SendLimitError extends Error {}

/**
 * The server could not be reached, or could not take the request for now (overloaded, restarting):
 * worth trying again, after `retryAfter` ms when the server says how long to wait.
 */
export class UnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'UnavailableError';
  }
}

/** The server turned down the changes of these messages; the others went through. */
export class PartlyRefusedError extends Error {
  /** `changed`: of a change to many messages (bulk), those the server took. */
  constructor(
    readonly ids: string[],
    readonly changed: string[] = [],
  ) {
    super(`Changes refused for ${ids.join(', ')}`);
    this.name = 'PartlyRefusedError';
  }
}

export class AuthError extends Error {
  constructor() {
    super('Authentication failed');
    this.name = 'AuthError';
  }
}
