import {
  ArrowLeft,
  Clock,
  Download,
  FileText,
  Forward,
  Inbox,
  Mail,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Reply,
  ReplyAll,
  Star,
  UserPlus,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { isCalendarPart } from '../calendar/jscalendar';
import { cx } from '../cx';
import { excerpt, sameAddress } from '../format';
import { useI18n } from '../i18n';
import type { EventScope, MessageHtml } from '../mail/source';
import { type Conversation, replyTarget as findReplyTarget, type Scope, splitQuote } from '../threads';
import type {
  Attachment,
  CalendarEvent,
  Contact,
  Draft,
  Email,
  Invitation,
  Label,
  ParticipationStatus,
} from '../types';
import { Avatar } from './Avatar';
import { ConversationActions, type ConversationHandlers } from './ConversationActions';
import { IconButton } from './IconButton';
import { InvitationCard } from './InvitationCard';
import { LabelChips } from './LabelChips';
import { LinkedText } from './LinkedText';
import { LinkGuard } from './LinkGuard';
import { Distrust, MessageHtmlView } from './MessageHtml';
import { MessageMenu } from './MessageMenu';
import { Recipients } from './Recipients';
import { UnsubscribeButton, type Unsubscribing } from './UnsubscribeButton';

interface Props extends ConversationHandlers {
  conversation: Conversation | null;
  /**
   * When the list's rows are messages: the whole conversation of the one open, as loaded, which a
   * link shows; absent when it has no other message. Actions stay on the message.
   */
  whole?: Email[];
  view: Scope;
  me: Contact;
  labels: Label[];
  labelsById: Map<string, Label>;
  /** Shown when the conversation sits in a non-primary inbox tab. */
  canMoveToPrimary: boolean;
  /** The back button also shows on wide screens when the reading pane is off. */
  showBack: boolean;
  onBack: () => void;
  onToggleStar: (conversation: Conversation) => void;
  onMoveToPrimary: (conversation: Conversation) => void;
  onReply: (email: Email) => void;
  onReplyAll: (email: Email) => void;
  onForward: (email: Email) => void;
  /** Writes a new message, from a mailto: link of a message. */
  onCompose: (draft: Partial<Draft>) => void;
  /** Resumes a draft; absent in a colleague's delegated mailbox, whose drafts stay theirs. */
  onEditDraft?: (email: Email) => void;
  /** Stops a message held back until a time (it goes back to Drafts). */
  onCancelSchedule?: (email: Email) => void;
  /** Saves an attachment; absent when attachments have no content (demo data). */
  onDownload?: (attachment: Attachment) => void;
  /** HTML body of a message that has one. */
  loadHtml: (email: Email) => Promise<MessageHtml>;
  /** A remote image of an HTML message, fetched by Amana's server. */
  loadImage: (url: string) => Promise<Blob>;
  /** Leaving the mailing list a message came from. */
  unsubscribing: Unsubscribing;
  /** A message as it was received, headers included ("Show original"). */
  loadOriginal: (email: Email) => Promise<string>;
  /** Whole texts of messages, by id (lists only carry previews). */
  loadTexts: (emails: Email[]) => Promise<Record<string, string>>;
  /** Adds a sender to the person's address book; absent when the server keeps none. */
  onAddContact?: (contact: Contact) => void;
  /** Whether an address is on one of the person's cards already. */
  isContact: (address: string) => boolean;
  /** Invitations answered from the message; absent when the server keeps no calendars. */
  invitations?: Invitations;
}

/** How a message's invitation is read and answered. */
export interface Invitations {
  zone: string;
  load: (email: Email) => Promise<Invitation | null>;
  respond: (event: CalendarEvent, status: ParticipationStatus, scope: EventScope) => Promise<void>;
  /** Adds the event the message carries to the person's calendar. */
  add: (email: Email) => Promise<void>;
  acceptCounter: (email: Email) => Promise<void>;
  /** Keeps the event's time, and tells who proposed another with this message. */
  declineCounter: (email: Email, note: { subject: string; text: string }) => Promise<void>;
}

/** True when replying to all would reach more people than the sender alone. */
function hasOtherRecipients(email: Email): boolean {
  return email.to.length + (email.cc?.length ?? 0) > 1;
}

/** Long conversations fold their middle into a single "N messages" row. */
const FOLD_THRESHOLD = 4;

export function ThreadView(props: Props) {
  const { conversation } = props;
  const { t } = useI18n();
  if (!conversation) {
    return (
      <section className="text-fg-muted flex flex-col items-center justify-center gap-3" aria-label={t.reader}>
        <span className="bg-accent-muted text-fg-accent mb-1 grid size-16 place-items-center rounded-full">
          <Mail size={28} strokeWidth={1.5} />
        </span>
        <p className="text-fg text-lg font-medium">{t.nothingSelected}</p>
        <p className="flex items-center gap-1 text-sm">
          <kbd>J</kbd> <kbd>K</kbd> {t.toNavigate}, <kbd>C</kbd> {t.toCompose}
        </p>
      </section>
    );
  }
  // Keyed so expansion state resets when another conversation is opened.
  return (
    <LinkGuard onCompose={props.onCompose}>
      <Thread key={conversation.id} {...props} conversation={conversation} />
    </LinkGuard>
  );
}

function Thread({
  conversation,
  whole,
  view,
  me,
  labels,
  labelsById,
  canMoveToPrimary,
  showBack,
  onBack,
  onToggleStar,
  onMoveToPrimary,
  onReply,
  onReplyAll,
  onForward,
  onCompose: _onCompose,
  onEditDraft,
  onCancelSchedule,
  onDownload,
  loadHtml,
  loadImage,
  unsubscribing,
  loadOriginal,
  loadTexts,
  onAddContact,
  isContact,
  invitations,
  ...handlers
}: Props & { conversation: Conversation }) {
  const { t, plural, displayName } = useI18n();
  const [showWhole, setShowWhole] = useState(false);
  /** The message open when its conversation is shown whole around it. */
  const focus = showWhole && whole ? conversation.latest : null;
  const messages = focus && whole ? whole : conversation.messages;
  const last = messages[messages.length - 1];

  // Texts of the whole conversation in one request; again when a message joins it (cached).
  const [texts, setTexts] = useState<Record<string, string> | 'failed' | null>(null);
  const request = useRef({ messages, loadTexts });
  request.current = { messages, loadTexts };
  const ids = messages.map((m) => m.id).join(' ');
  useEffect(() => {
    if (!ids) return;
    let current = true;
    request.current
      .loadTexts(request.current.messages)
      .then((loaded) => current && setTexts(loaded))
      .catch((error) => {
        console.warn('Message texts unavailable', error);
        if (current) setTexts('failed');
      });
    return () => {
      current = false;
    };
  }, [ids]);

  // Expanded by default: the last message and whatever was unread on opening.
  const [initiallyUnread] = useState(() => new Set(messages.filter((m) => !m.read).map((m) => m.id)));
  const [overrides, setOverrides] = useState<Map<string, boolean>>(new Map());
  const [unfolded, setUnfolded] = useState(false);

  const isExpanded = (m: Email) =>
    overrides.get(m.id) ?? (m.id === last.id || m.id === focus?.id || initiallyUnread.has(m.id));
  const toggle = (m: Email) => setOverrides((map) => new Map(map).set(m.id, !isExpanded(m)));

  // Hide the middle of long threads unless something in there is new.
  const middle = messages.slice(1, -2);
  const fold =
    !unfolded &&
    messages.length > FOLD_THRESHOLD &&
    middle.every((m) => !initiallyUnread.has(m.id) && m.id !== focus?.id);

  const replyTarget = findReplyTarget(conversation);

  const card = (m: Email) => (
    <MessageCard
      key={m.id}
      email={m}
      me={me}
      expanded={isExpanded(m)}
      collapsible={messages.length > 1}
      onToggle={() => toggle(m)}
      onEditDraft={onEditDraft}
      onCancelSchedule={onCancelSchedule}
      onDownload={onDownload}
      // One's own messages, and senders already kept, need no card.
      onAddContact={
        onAddContact && !sameAddress(m.from, me) && !isContact(m.from.email) ? () => onAddContact(m.from) : undefined
      }
      invitations={invitations}
      loadHtml={loadHtml}
      loadImage={loadImage}
      unsubscribing={unsubscribing}
      loadOriginal={loadOriginal}
      text={texts === 'failed' ? undefined : texts?.[m.id]}
      textFailed={texts === 'failed'}
    />
  );

  return (
    <section className="@container/reader flex min-h-0 min-w-0 flex-col" aria-label={t.reader}>
      <div className="border-line flex h-14 flex-none items-center gap-1 border-b px-3">
        <IconButton
          icon={ArrowLeft}
          label={t.back}
          className={showBack ? undefined : 'hidden max-md:inline-grid'}
          onClick={onBack}
        />
        <ConversationActions conversations={[conversation]} view={view} labels={labels} {...handlers} />
        {canMoveToPrimary && (
          <button
            type="button"
            className="btn btn-secondary btn-sm ml-2 @max-[560px]/reader:w-[34px] @max-[560px]/reader:p-0 @max-[560px]/reader:[&_span]:hidden"
            // Its text is hidden in a narrow reader: the name stays.
            aria-label={t.moveToPrimary}
            title={t.moveToPrimary}
            onClick={() => onMoveToPrimary(conversation)}
          >
            <Inbox size={15} />
            <span>{t.moveToPrimary}</span>
          </button>
        )}
        <span className="flex-1" />
        {/* Also at the end of the thread: hidden from the toolbar on narrow screens. */}
        <span className="flex items-center gap-1 @max-[560px]/reader:hidden">
          <IconButton icon={Reply} label={t.reply} shortcut="R" onClick={() => onReply(replyTarget)} />
          {hasOtherRecipients(replyTarget) && (
            <IconButton icon={ReplyAll} label={t.replyAll} shortcut="A" onClick={() => onReplyAll(replyTarget)} />
          )}
          <IconButton icon={Forward} label={t.forward} shortcut="F" onClick={() => onForward(replyTarget)} />
          <span className="bg-line mx-1 h-5 w-px" />
        </span>
        <IconButton
          icon={Star}
          label={conversation.starred ? t.unstar : t.star}
          shortcut="S"
          filled={conversation.starred}
          aria-pressed={conversation.starred}
          onClick={() => onToggleStar(conversation)}
        />
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="motion-safe:animate-reader-enter max-w-[860px] px-8 pt-7 pb-10 @max-[560px]/reader:px-4 @max-[560px]/reader:pt-5">
          <header className="mb-2">
            <h1
              className="m-0 text-2xl leading-[1.25] font-semibold tracking-[-0.025em] text-balance wrap-anywhere"
              dir="auto"
            >
              {conversation.subject || t.noSubject}
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-2 empty:hidden">
              {messages.length > 1 && (
                <span className="text-fg-muted text-sm">{plural(messages.length, t.messages)}</span>
              )}
              <LabelChips ids={conversation.labels} labelsById={labelsById} />
              {whole && (
                <button
                  type="button"
                  className="text-fg-accent cursor-pointer border-0 bg-transparent p-0 text-sm hover:underline"
                  aria-expanded={showWhole}
                  onClick={() => setShowWhole((shown) => !shown)}
                >
                  {showWhole ? t.thisMessageOnly : plural(whole.length, t.wholeConversation)}
                </button>
              )}
            </div>
          </header>

          <div className="flex flex-col">
            {fold ? (
              <>
                {card(messages[0])}
                <button
                  type="button"
                  className="group flex items-center gap-3 border-0 bg-transparent py-1"
                  onClick={() => setUnfolded(true)}
                >
                  <span className="bg-line-emphasis h-px flex-1" />
                  <span className="border-line-emphasis bg-canvas text-fg-muted group-hover:border-line-emphasis group-hover:text-fg rounded-full border px-3 py-0.5 text-xs font-semibold">
                    {plural(middle.length, t.olderMessages)}
                  </span>
                  <span className="bg-line-emphasis h-px flex-1" />
                </button>
                {messages.slice(-2).map(card)}
              </>
            ) : (
              messages.map(card)
            )}
          </div>

          {conversation.messages[conversation.messages.length - 1].folder !== 'drafts' && (
            <div className="mt-6 flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="border-line-emphasis bg-canvas text-fg-muted hover:border-accent-emphasis flex h-12 min-w-0 flex-1 basis-64 items-center gap-3 rounded-lg border px-4 text-left transition-[border-color,box-shadow] hover:shadow-sm"
                onClick={() => onReply(replyTarget)}
              >
                <Reply size={18} strokeWidth={1.75} className="flex-none" />
                <span className="truncate">{t.replyTo(displayName(replyTarget.from, me).split(' ')[0])}</span>
              </button>
              {hasOtherRecipients(replyTarget) && (
                <button
                  type="button"
                  className="btn btn-secondary h-12 @max-[560px]/reader:w-12 @max-[560px]/reader:px-0 @max-[560px]/reader:[&_span]:sr-only"
                  onClick={() => onReplyAll(replyTarget)}
                >
                  <ReplyAll size={16} />
                  <span>{t.replyAll}</span>
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary h-12 @max-[560px]/reader:w-12 @max-[560px]/reader:px-0 @max-[560px]/reader:[&_span]:sr-only"
                onClick={() => onForward(replyTarget)}
              >
                <Forward size={16} />
                <span>{t.forward}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

interface CardProps {
  email: Email;
  me: Contact;
  expanded: boolean;
  collapsible: boolean;
  onToggle: () => void;
  /** Resumes a draft; absent in a colleague's delegated mailbox, whose drafts stay theirs. */
  onEditDraft?: (email: Email) => void;
  onCancelSchedule?: (email: Email) => void;
  onDownload?: (attachment: Attachment) => void;
  /** Adds its sender to the person's address book; absent when there is no need. */
  onAddContact?: () => void;
  invitations?: Invitations;
  loadHtml: (email: Email) => Promise<MessageHtml>;
  loadImage: (url: string) => Promise<Blob>;
  unsubscribing: Unsubscribing;
  loadOriginal: (email: Email) => Promise<string>;
  /** Whole text, once loaded: until then, the preview stands in. */
  text: string | undefined;
  textFailed: boolean;
}

function MessageCard({
  email,
  me,
  expanded,
  collapsible,
  onToggle,
  onEditDraft,
  onCancelSchedule,
  onDownload,
  onAddContact,
  invitations,
  loadHtml,
  loadImage,
  unsubscribing,
  loadOriginal,
  text,
  textFailed,
}: CardProps) {
  const { t, formatShort, formatFull, plural, displayName, formatSize } = useI18n();
  const [showQuote, setShowQuote] = useState(false);
  const { main, quote } = splitQuote(text ?? email.preview);
  const senderName = displayName(email.from, me);
  const isDraft = email.folder === 'drafts';
  // Spam keeps its links and images off: see MessageHtmlView.
  const spam = email.folder === 'spam';

  const textBody = (
    <div
      className="max-w-[68ch] pt-5 pb-2 pl-[52px] text-[15px] leading-[1.7] wrap-anywhere @max-[560px]/reader:pl-0 [&_p]:mb-4 [&_p]:whitespace-pre-line"
      aria-busy={text === undefined && !textFailed}
    >
      {textFailed && <p className="text-fg-muted text-sm">{t.textUnavailable}</p>}
      {main.split(/\n{2,}/).map((paragraph, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: paragraphs of an immutable body never reorder.
        <p key={i}>
          <LinkedText text={paragraph} blocked={spam} />
        </p>
      ))}
      {quote && (
        <>
          <button
            type="button"
            className="border-line bg-canvas-muted text-fg-muted hover:bg-hover hover:text-fg mb-3 grid h-[18px] w-8 place-items-center rounded-sm border"
            aria-expanded={showQuote}
            aria-label={showQuote ? t.hideQuote : t.showQuote}
            title={showQuote ? t.hideQuote : t.showQuote}
            onClick={() => setShowQuote((v) => !v)}
          >
            <MoreHorizontal size={16} />
          </button>
          {showQuote && (
            <blockquote className="border-line-emphasis text-fg-muted mb-4 border-l-[3px] pl-3 text-base whitespace-pre-line">
              <LinkedText text={quote} blocked={spam} />
            </blockquote>
          )}
        </>
      )}
    </div>
  );
  // Images shown inside an HTML message are not files to list.
  const files = email.hasHtml ? email.attachments?.filter((a) => !a.inline) : email.attachments;

  const header = (
    <>
      <Avatar contact={email.from} size={40} />
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 [&_strong]:font-semibold">
        <strong>{senderName}</strong>
        <span className="text-fg-muted overflow-hidden text-sm text-ellipsis">&lt;{email.from.email}&gt;</span>
        {isDraft && (
          <span className="bg-danger-muted text-fg-danger rounded-sm px-1.5 text-xs font-semibold">{t.draft}</span>
        )}
      </span>
      <time className="text-fg-muted flex-none text-xs" dateTime={email.date} title={formatFull(email.date)}>
        <span className="@max-[560px]/reader:hidden">{formatFull(email.date)}</span>
        <span className="hidden @max-[560px]/reader:inline">{formatShort(email.date)}</span>
      </time>
    </>
  );

  if (!expanded) {
    return (
      <button
        type="button"
        className="border-line hover:bg-hover -mx-3 flex w-[calc(100%+1.5rem)] items-center gap-3 rounded-lg border-b px-3 py-3 text-left transition-[background]"
        onClick={onToggle}
      >
        <Avatar contact={email.from} size={32} />
        <span
          className={cx(
            'flex max-w-[35%] flex-none items-center gap-2 truncate @max-[560px]/reader:max-w-none @max-[560px]/reader:flex-1',
            email.read ? 'font-medium' : 'font-bold',
          )}
        >
          {senderName}
          {isDraft && (
            <span className="bg-danger-muted text-fg-danger rounded-sm px-1.5 text-xs font-semibold">{t.draft}</span>
          )}
        </span>
        <span className="text-fg-muted min-w-0 flex-1 truncate text-sm @max-[560px]/reader:hidden">
          {excerpt(main, 120)}
        </span>
        <time className="text-fg-muted flex-none text-xs" dateTime={email.date}>
          {formatShort(email.date)}
        </time>
      </button>
    );
  }

  return (
    <article className="border-line border-b pb-2 last:border-b-0">
      {collapsible ? (
        <button
          type="button"
          className="flex w-full cursor-pointer items-center gap-3 border-0 bg-none pt-5 text-left @max-[560px]/reader:flex-wrap"
          aria-expanded="true"
          title={t.collapse}
          onClick={onToggle}
        >
          {header}
        </button>
      ) : (
        <div className="flex items-center gap-3 pt-5 @max-[560px]/reader:flex-wrap">{header}</div>
      )}
      <div className="flex items-start gap-3 pt-0.5 pl-[52px] @max-[560px]/reader:pl-0">
        <div className="min-w-0 flex-1">
          <Recipients me={me} to={email.to} cc={email.cc} bcc={email.bcc} />
        </div>
        {onAddContact && (
          <button
            type="button"
            className="text-fg-accent inline-flex flex-none items-center gap-1 text-xs hover:underline"
            aria-label={t.addSenderToContacts(senderName)}
            onClick={onAddContact}
          >
            <UserPlus size={14} aria-hidden="true" />
            {t.addToContacts}
          </button>
        )}
        {/* Not from spam: unsubscribing would tell its sender the address is read. */}
        {email.headers?.listUnsubscribe && !spam && !sameAddress(email.from, me) && (
          <UnsubscribeButton email={email} sender={senderName} {...unsubscribing} />
        )}
        <span className="-mt-1.5 -mr-2 flex-none">
          <MessageMenu email={email} loadOriginal={loadOriginal} loadHtml={loadHtml} text={text ?? email.preview} />
        </span>
      </div>
      {invitations && email.attachments?.some(isCalendarPart) && (
        <InvitationCard
          email={email}
          zone={invitations.zone}
          load={invitations.load}
          respond={invitations.respond}
          add={invitations.add}
          acceptCounter={invitations.acceptCounter}
          declineCounter={invitations.declineCounter}
        />
      )}

      {spam && (
        <div className="pt-5 pl-[52px] @max-[560px]/reader:pl-0 [&>*]:mb-0">
          <Distrust>{t.spamWarning}</Distrust>
        </div>
      )}
      {email.hasHtml ? (
        <MessageHtmlView
          email={email}
          load={loadHtml}
          loadImage={loadImage}
          fallback={textBody}
          untrusted={spam}
          className="pt-5 pb-4 pl-[52px] @max-[560px]/reader:pl-0"
        />
      ) : (
        textBody
      )}

      {files?.length ? (
        <div className="pb-4 pl-[52px] @max-[560px]/reader:pl-0">
          <div className="text-fg-muted mb-2 flex items-center gap-2 text-sm font-medium">
            <Paperclip size={14} />
            {plural(files.length, t.attachments)}
          </div>
          <ul className="flex flex-wrap gap-2">
            {files.map((file, i) => {
              const content = (
                <>
                  <span className="bg-accent-muted text-fg-accent grid size-8 flex-none place-items-center rounded-sm">
                    <FileText size={18} strokeWidth={1.5} />
                  </span>
                  <span className="truncate">{file.name}</span>
                  <span className="text-fg-muted flex-none text-xs">{formatSize(file.size)}</span>
                </>
              );
              const downloadable = onDownload && (file.blobId || file.file);
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: two attachments can share a name.
                <li key={i}>
                  {downloadable ? (
                    <button
                      type="button"
                      className="border-line bg-canvas hover:bg-hover flex max-w-[280px] cursor-pointer items-center gap-2 rounded-md border py-2 pr-3 pl-2 text-left text-sm"
                      title={t.download(file.name)}
                      onClick={() => onDownload(file)}
                    >
                      {content}
                      <Download size={15} className="text-fg-muted flex-none" aria-hidden="true" />
                    </button>
                  ) : (
                    <span className="border-line flex max-w-[280px] items-center gap-2 rounded-md border py-2 pr-3 pl-2 text-sm">
                      {content}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {email.scheduled && (
        <div className="flex flex-wrap items-center gap-3 pb-4 pl-[52px] @max-[560px]/reader:pl-0">
          <span className="text-fg-accent inline-flex items-center gap-1.5 text-sm font-medium">
            <Clock size={15} aria-hidden="true" />
            {t.scheduledFor(formatFull(email.scheduled))}
          </span>
          {onCancelSchedule && (
            <button type="button" className="btn btn-sm" onClick={() => onCancelSchedule(email)}>
              {t.cancelSchedule}
            </button>
          )}
        </div>
      )}
      {isDraft && onEditDraft && (
        <div className="pb-4 pl-[52px] @max-[560px]/reader:pl-0">
          <button type="button" className="btn btn-primary btn-sm" onClick={() => onEditDraft(email)}>
            <Pencil size={15} />
            {t.resumeDraft}
          </button>
        </div>
      )}
    </article>
  );
}
