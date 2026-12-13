import type { CustomRule } from './calendar/recurrence';
import type { Category } from './categories';
export type FolderId = 'inbox' | 'drafts' | 'sent' | 'starred' | 'archive' | 'personal' | 'spam' | 'trash';

/** Folders a message can physically live in ("starred" is a virtual view). */
export type StorageFolder = Exclude<FolderId, 'starred'>;

export type View = FolderId | `label:${string}`;

/** What the account panel shows beyond the person's name and address. */
export interface AccountDetails {
  /** Administers the organization. Display only: the servers enforce what it allows. */
  admin: boolean;
  /** Addresses of the other mailboxes this person can open (their groups'). */
  shared: string[];
  /** Mail storage in bytes, when the server sets a limit. */
  storage: { used: number; limit: number } | null;
  /** Page where the person changes their password and sessions, at the identity provider. */
  manageUrl: string | null;
}

export interface Contact {
  photo?: string | null;
  name: string;
  email: string;
}

/** An address the person sends as, with the signature added to what they write from it. */
export interface Identity extends Contact {
  /** Plain text, without the "-- " line that sets it apart; empty for none. */
  signature: string;
}

/** What a filter looks for in an arriving message: the field contains the value (case aside). */
export interface FilterCondition {
  /** "to" covers Cc too. */
  field: 'from' | 'to' | 'subject';
  value: string;
}

/** A rule applied by the mail server to each message arriving in the person's own mailbox. */
export interface FilterRule {
  id: string;
  conditions: FilterCondition[];
  /** Every condition, or any one of them. */
  match: 'all' | 'any';
  markRead: boolean;
  star: boolean;
  /** A label added (a label's id); the message stays where it goes. */
  label: string | null;
  /** A folder the message goes to instead of the inbox. */
  moveTo: 'archive' | 'spam' | 'trash' | null;
  /** The filters after this one leave the message alone. */
  stop: boolean;
}

/**
 * The automatic reply sent from the person's own mailbox while they are away. Days are YYYY-MM-DD,
 * both included; without them it is on until turned off.
 */
export interface Vacation {
  enabled: boolean;
  from: string | null;
  until: string | null;
  subject: string;
  text: string;
}

/** A person of the organization, as the admin console lists them. */
export interface AdminUser {
  id: string;
  username: string;
  firstName: string | null;
  lastName: string | null;
  enabled: boolean;
  /** Ids of the groups they belong to (`AdminDirectory.groups`). */
  groups: string[];
  /** Their mailbox's storage; null before it exists or when the mail server did not answer. */
  storage: AdminStorage | null;
  /** The other addresses of their mailbox. */
  aliases: string[];
  /** Colleagues who may open their mailbox. */
  delegates: Delegate[];
  /** Set once they left: access cut, mail kept until the purge. */
  departure: AdminDeparture | null;
}

/** A person who left: their mail is deleted after `purgeOn` (YYYY-MM-DD), with their account. */
interface AdminDeparture {
  purgeOn: string;
  /** Who opens their mailbox until then. */
  successor: string | null;
}

export interface DeparturePlan extends AdminDeparture {
  /** Sent back to whoever writes to the old address; none for no reply. */
  autoReply: string | null;
}

/** A colleague given access to someone's mailbox, until a day included (YYYY-MM-DD) or with no end. */
export interface Delegate {
  id: string;
  until: string | null;
}

/** A person of the organization, as the people choosing a delegate see them. */
export interface Colleague {
  hasPhoto?: boolean;
  id: string;
  username: string;
  firstName: string | null;
  lastName: string | null;
}

/** What the signed-in person manages of their own mailbox, through Amana's backend. */
export interface PersonalSettings {
  id: string;
  /** Who is signed in, as the directory has them (absent from an older sync service). */
  username?: string;
  /** Their address on the organization's domain, mail or not. */
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  /** Administers the organization (absent from an older sync service). */
  admin?: boolean;
  /** The organization's groups, each with its enabled members (absent from an older sync service). */
  groups?: { id: string; name: string; members: string[] }[];
  colleagues: Colleague[];
  delegates: Delegate[];
}

/** A mailbox's storage, in bytes; no limit when null. */
export interface AdminStorage {
  used: number;
  limit: number | null;
}

/** A group of the organization: also a shared mailbox, when its name makes a valid address. */
export interface AdminGroup {
  id: string;
  name: string;
  address: string | null;
  members: number;
  storage: AdminStorage | null;
  /** The other addresses of its shared mailbox. */
  aliases: string[];
}

export interface AdminDirectory {
  users: AdminUser[];
  groups: AdminGroup[];
  /** The admin's own user id: they cannot disable themselves. */
  you: string;
  /** Mail domain: a new person's address is username@domain. */
  domain: string;
  /** Every domain aliases may use, the main one first. */
  domains: string[];
}

/** A record a mail domain needs in the DNS. */
export interface AdminDnsRecord {
  name: string;
  type: string;
  value: string;
  /** Needed to receive and send mail; the others ease clients' setup. */
  essential: boolean;
}

export interface AdminDomain {
  id: string;
  name: string;
  /** Holds every mailbox: it cannot go. */
  primary: boolean;
  records: AdminDnsRecord[];
}

/** A record as the DNS has it, in the order of `AdminDomain.records`. */
export interface AdminDnsCheck {
  status: 'published' | 'different' | 'missing' | 'unknown';
  /** What a different record holds. */
  found?: string[];
}

/** A person an admin adds: the password is temporary, changed at first sign-in. */
export interface NewAdminUser {
  username: string;
  firstName: string;
  lastName: string;
  password: string;
}

/** A mailbox the signed-in person can open: their own, or the shared one of a group they belong to. */
export interface MailAccount {
  id: string;
  name: string;
  email: string;
  /** Not the person's own: a group's shared mailbox, or a colleague's delegated to them. */
  shared: boolean;
  /**
   * A colleague's mailbox the person was given access to: read and handled here, written from
   * the person's own mailbox (the server lets no one send as someone else).
   */
  delegated: boolean;
  /** Unread messages in its inbox; for the mailboxes not open. */
  unread?: number;
}

export interface Label {
  id: string;
  name: string;
  hue: number;
}

export interface Attachment {
  name: string;
  /** In bytes. */
  size: number;
  type?: string;
  /** Server-side content, once uploaded (or for received attachments). */
  blobId?: string;
  /** Picked in the composer and not uploaded yet. */
  file?: File;
  /** An image shown inside the message (Content-ID), not a file to download. */
  inline?: boolean;
}

export interface Email {
  id: string;
  /** Whole message in bytes (JMAP Email.size). */
  size?: number;
  /** Messages sharing a thread id form one conversation (defaults to the id). */
  threadId?: string;
  folder: StorageFolder;
  from: Contact;
  to: Contact[];
  cc?: Contact[];
  /** Of a message the person wrote: who got a blind copy (only their own copy says so). */
  bcc?: Contact[];
  /** Where replies go, when the sender asked for somewhere else than their own address (Reply-To). */
  replyTo?: Contact[];
  subject: string;
  /** Start of the text, as the server summarizes it: what the list shows. */
  preview: string;
  /**
   * Plain text: the text part, or the HTML one turned into text. Only known up
   * front for messages written here; otherwise loaded when needed (MailSource.texts).
   */
  body?: string;
  /** Has an HTML version, loaded when the message is opened (MailSource.html). */
  hasHtml?: boolean;
  /** Of a message written here with formats: its HTML, `body` being its plain text version. */
  html?: string;
  date: string;
  read: boolean;
  starred: boolean;
  /** Replied to, or forwarded, by the person ($answered, $forwarded). */
  answered?: boolean;
  forwarded?: boolean;
  labels: string[];
  attachments?: Attachment[];
  /** Of a message held by the server until a time the person chose: that time (ISO 8601). */
  scheduled?: string;
  /** Message-ID header, and the ones it replies to: replies use them to stay in the thread. */
  messageId?: string;
  references?: string[];
  /** Inbox tab, once sorted on the server (categories.ts); absent until then. */
  category?: Category;
  /** Subset of the mail headers used for inbox categorisation. */
  headers?: {
    listId?: string;
    listUnsubscribe?: boolean;
    precedence?: 'bulk' | 'list';
    /** Where the server delivered it (Delivered-To, X-Original-To): which address it came through. */
    deliveredTo?: string[];
  };
}

export interface Draft {
  /** Set when the draft is already stored in the drafts folder. */
  id?: string;
  /** One of the user's identities (Mailbox.identities); their own address when absent. */
  from?: Contact;
  /** Conversation the draft replies to, if any. */
  threadId?: string;
  to: Contact[];
  cc: Contact[];
  /** Blind copies: the others do not see them. */
  bcc: Contact[];
  subject: string;
  /** Plain text; of a formatted message, the version of `html` for mail clients that show no HTML. */
  body: string;
  /** Written with formats (bold, lists, links): what is sent as HTML. Absent for plain text. */
  html?: string;
  attachments: Attachment[];
  /** Message-IDs of the conversation, oldest first, when replying. */
  references?: string[];
  /** The message replied to or forwarded: marked so once this one is sent. */
  answering?: { id: string; as: 'answered' | 'forwarded' };
}

/** A card of the person's address book. */
export interface ContactCard {
  id: string;
  givenName: string;
  surname: string;
  /** Who it is, as shown: the name, else the organization or the first address. */
  name: string;
  emails: string[];
  phones: string[];
  organization: string;
  title: string;
  note: string;
  /** Their photo, as an image's address (a data: URI, or https:); absent when none. */
  photo?: string;
  /** A group of contacts (RFC 9553 kind "group"), named by its given name; absent for a person. */
  kind?: 'group';
  /** Of a group, the ids of the person's cards in it. */
  members?: string[];
}

/** A card as the form fills it in. */
export type NewContactCard = Omit<ContactCard, 'id' | 'name'>;

/** A person or a shared mailbox of the organization, as everyone in it may see them. */
export interface DirectoryEntry {
  id: string;
  name: string;
  email: string;
}

/** Who everyone may write to in the organization: the people still there, and the groups' shared mailboxes. */
export interface OrganizationDirectory {
  people: DirectoryEntry[];
  groups: DirectoryEntry[];
}

/** A calendar the person can see: one of their own, or one shared with them. */
export interface Calendar {
  id: string;
  /** The account holding it: the person's own, a group's, or a colleague's. */
  accountId: string;
  name: string;
  /** A CSS colour, as calendar clients set it; null when none was chosen. */
  color: string | null;
  /** Its events are shown (the person's own choice, kept on the server). */
  visible: boolean;
  /** In the person's own account; the others were shared with them. */
  own: boolean;
  /** Who it belongs to, for the shared ones: the account's name. */
  owner: string;
  /** The person may rename and recolour it. */
  editable: boolean;
}

/** An event, as the calendar shows it. */
/** RFC 8984 §4.4.6: a participant's answer. */
export type ParticipationStatus = 'needs-action' | 'accepted' | 'declined' | 'tentative' | 'delegated';

/** Someone an event is with: invited, or organizing it. */
export interface EventParticipant {
  /** Its id in the event: what an answer changes. */
  key: string;
  name: string;
  email: string;
  status: ParticipationStatus;
  organizer: boolean;
}

export type CalendarEvent = {
  id: string;
  accountId: string;
  calendarId: string;
  title: string;
  /** Empty when none. */
  location: string;
  description: string;
  /** Of a repeating event, which occurrence (its original wall-clock start); null otherwise. */
  occurrence: string | null;
  repeat: Repeat;
  /** Of a repeating event, its rule as the form edits it; null when the form cannot say it. */
  rule: CustomRule | null;
  /** Organizer first; empty when the event is the person's alone. */
  participants: EventParticipant[];
  /** Of an event someone else organizes, the person's own participant: they answer it, not change it. */
  me: string | null;
  /** Someone else organizes it (the person invited or not): theirs to change, not the person's. */
  organizedElsewhere: boolean;
  /** Called off by its organizer: kept in the calendar, struck through, until deleted. */
  cancelled: boolean;
  /** Reminders, in minutes before its start (a whole day starts at midnight: -540 is 9:00 that day). */
  reminders: number[];
  /** The zone its times are kept in (null: floating). */
  seriesZone: string | null;
  /**
   * Of a repeating event, the series as a whole: its first occurrence's times, and its own fields,
   * which an occurrence changed on its own does not show.
   */
  series: {
    start: string;
    end: string;
    title: string;
    location: string;
    description: string;
    reminders: number[];
    participants: EventParticipant[];
  } | null;
} & (
  | {
      allDay: false;
      /** Instants (ISO 8601, UTC): shown in whatever zone the person picked. */
      start: string;
      end: string;
    }
  | {
      allDay: true;
      /** Days (YYYY-MM-DD), the same everywhere; `end` is the day after the last. */
      start: string;
      end: string;
    }
);

/** An event a message is about (its calendar part, iTIP: RFC 5546), as the message shows it. */
export interface Invitation {
  /** What the message does: request (invites, or changes), cancel, reply, counter, publish… */
  method: string;
  /** The event as the person's calendar keeps it: the occurrence the message is about, if one. */
  event: CalendarEvent;
  /** Of a repeating event, the occurrence the message is about alone (answered alone); null for the series. */
  occurrence: string | null;
  /** In the person's calendar; otherwise shown as the message has it, to be added. */
  stored: boolean;
  /** Of an invitation, changed by its organizer since: not to be answered any more. */
  outdated: boolean;
  /** Of a reply or a counter-proposal sent to the person, who answered what. */
  answers: EventParticipant[];
  /** Of a counter-proposal, the time proposed instead. */
  proposed: { allDay: boolean; start: string; end: string } | null;
}

/** How an event repeats, among the app's choices; "custom" for rules made elsewhere, kept as they are. */
export type Repeat = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly' | 'custom';

/** An event to create: its times as the person typed them, in the zone they see. */
export interface NewCalendarEvent {
  calendar: Calendar;
  title: string;
  allDay: boolean;
  /** YYYY-MM-DDTHH:mm, or YYYY-MM-DD for a whole day; `end` is exclusive for days. */
  start: string;
  end: string;
  /** IANA name, for timed events. */
  timeZone: string;
  /** Kept in no zone (the same wall-clock time wherever it is seen), its times typed in the zone shown. */
  floating?: boolean;
  location: string;
  description: string;
  repeat: Repeat;
  /** Of a "custom" repeat, the rule; null keeps the rules the event has. */
  rule: CustomRule | null;
  /** Minutes before the start, as on CalendarEvent. */
  reminders: number[];
  /** Invited, the organizer (the person) aside. */
  participants: Contact[];
}
