import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { formatSize, fullDate, listDate, plural, t } from '../i18n';
import { c } from '../shared/theme';
import { Action, Avatar, errorText, Icon, IconButton, Loading, s, useLoad } from '../shared/ui';
import {
  type Address,
  type Attachment,
  addressText,
  type Outgoing,
  parseMailto,
  splitQuote,
  type Unsubscribe,
} from './compose';
import { HtmlFrame } from './HtmlFrame';
import { linkHost, misleadingText, prepareHtml } from './html';
import { InvitationCard } from './Invitation';
import type { Conversation, Folder, Inbox, OpenMessage, View as Scope } from './mail';

const shortDate = (iso: string) => listDate(new Date(iso)).stamp;

export type ThreadActions = {
  reply: (m: OpenMessage, all: boolean) => void;
  forward: (m: OpenMessage) => void;
  /** Opens the composer on a new message (a mailto: link of a message). */
  write: (draft: Outgoing) => void;
  /** Opens a draft of the conversation in the composer. */
  editDraft: (m: OpenMessage) => void;
  mark: (row: Conversation, ids: string[], keyword: string, on: boolean) => Promise<void>;
  /** Moves the conversation to that folder, or destroys its messages when there is none. */
  move: (row: Conversation, to: Folder | null) => void;
  /** Puts the conversation's messages in labels, and takes them out of others. */
  label: (row: Conversation, add: string[], remove: string[]) => Promise<void>;
};

/**
 * A conversation: its messages oldest first, the unread ones and the last open, the others
 * folded to a line. Actions at the top apply to the whole conversation.
 */
export function ThreadView({
  inbox,
  row,
  view,
  back,
  actions,
}: {
  inbox: Inbox;
  row: Conversation;
  view: Scope;
  back: () => void;
  actions: ThreadActions;
}) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again for another thread, not for a fresher row of the same one.
  const load = useCallback(() => inbox.readThread(row), [inbox, row.latest.threadId]);
  const state = useLoad(load);
  const [flagged, setFlagged] = useState<boolean | null>(null);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [open, setOpen] = useState<Set<string> | null>(null);
  const [labeling, setLabeling] = useState(false);
  // The labels each one, as the person sets them here; until then, as the messages have them.
  const [labelled, setLabelled] = useState<Record<string, boolean>>({});
  const hasLabel = (id: string) => labelled[id] ?? row.messages.some((m) => m.mailboxIds[id]);
  async function toggleLabel(id: string) {
    const on = !hasLabel(id);
    setLabelled((current) => ({ ...current, [id]: on }));
    try {
      await actions.label(row, on ? [id] : [], on ? [] : [id]);
    } catch (e) {
      setLabelled((current) => ({ ...current, [id]: !on }));
      setError(errorText(e));
    }
  }
  const messages = state.value;
  const folder = view.folder;
  const archive = inbox.folders.find((f) => f.role === 'archive');
  const trash = inbox.folders.find((f) => f.role === 'trash');
  const inbound = inbox.inboxFolder;
  const isFlagged = flagged ?? row.flagged;
  const canReply = !!inbox.sender;
  const last = messages?.filter((m) => !m.keywords.$draft).at(-1) ?? messages?.at(-1);
  const deleteForever = folder?.role === 'trash' || !trash;

  // Unread messages and the last one start open.
  const shown = open ?? new Set(messages?.filter((m) => !m.keywords.$seen || m === last).map((m) => m.id));
  const toggle = (id: string) =>
    setOpen(() => {
      const next = new Set(shown);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });

  async function toggleFlag() {
    const ids = isFlagged ? row.messages.filter((m) => m.keywords.$flagged).map((m) => m.id) : [row.latest.id];
    setFlagged(!isFlagged);
    try {
      await actions.mark(row, ids, '$flagged', !isFlagged);
    } catch (e) {
      setFlagged(isFlagged);
      setError(errorText(e));
    }
  }

  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 40 }}>
      <View style={[s.masthead, { paddingTop: 6 }]}>
        <View style={s.between}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={view.name}
            onPress={back}
            style={[s.inline, { minHeight: 44, flexShrink: 1 }]}
          >
            <Icon name="arrow-left" size={18} color={c.accentText} />
            <Text numberOfLines={1} style={s.actionText}>
              {view.name}
            </Text>
          </Pressable>
          <View style={[s.inline, { gap: 0 }]}>
            <IconButton
              label={isFlagged ? t.unflag : t.flag}
              icon="star"
              color={isFlagged ? c.star : undefined}
              active={isFlagged}
              onPress={toggleFlag}
            />
            <IconButton
              label={t.markUnread}
              icon="mail"
              onPress={() => {
                actions
                  .mark(row, row.filed.length ? row.filed : [row.latest.id], '$seen', false)
                  .then(back, (e) => setError(errorText(e)));
              }}
            />
            {inbox.labels.length > 0 && (
              <IconButton label={t.labels} icon="tag" active={labeling} onPress={() => setLabeling((v) => !v)} />
            )}
            {folder &&
              (folder.role === 'archive' || folder.role === 'trash' || folder.role === 'junk' ? (
                <IconButton label={t.backToInbox} icon="inbox" onPress={() => actions.move(row, inbound)} />
              ) : (
                archive &&
                folder.role !== 'sent' &&
                folder.role !== 'drafts' && (
                  <IconButton label={t.archive} icon="archive" onPress={() => actions.move(row, archive)} />
                )
              ))}
            {folder && (
              <IconButton
                label={deleteForever ? t.deleteForever : t.delete}
                icon="trash-2"
                onPress={() => (trash && !deleteForever ? actions.move(row, trash) : setConfirmDelete(true))}
              />
            )}
          </View>
        </View>
        <Text selectable accessibilityRole="header" style={[s.title, { fontSize: 25, lineHeight: 32 }]}>
          {row.messages[0]?.subject || row.latest.subject || t.noSubject}
        </Text>
      </View>
      {labeling && (
        <View accessibilityLabel={t.editLabels} style={[s.reply, { marginHorizontal: 22, gap: 4 }]}>
          <Text style={s.bold}>{t.editLabels}</Text>
          {inbox.labels.map((l) => {
            const on = hasLabel(l.id);
            return (
              <Pressable
                key={l.id}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                aria-checked={on}
                onPress={() => void toggleLabel(l.id)}
                style={({ pressed }) => [s.inline, { minHeight: 44 }, pressed && s.pressed]}
              >
                <Icon name={on ? 'check-square' : 'square'} color={`hsl(${l.hue}, 50%, 35%)`} />
                <Text style={s.text}>{l.name}</Text>
              </Pressable>
            );
          })}
        </View>
      )}
      {confirmDelete && (
        <View style={[s.reply, { marginHorizontal: 22 }]}>
          <Text style={s.bold}>{t.confirmDeleteForever}</Text>
          <View style={[s.inline, { flexWrap: 'wrap' }]}>
            <Action danger icon="trash-2" label={t.deleteForever} onPress={() => actions.move(row, null)} />
            <Action label={t.cancel} onPress={() => setConfirmDelete(false)} />
          </View>
        </View>
      )}
      {!!error && <Text style={[s.error, { paddingHorizontal: 22, paddingTop: 12 }]}>{error}</Text>}
      {messages ? (
        <View style={{ paddingTop: 6 }}>
          {messages.map((m) => (
            <MessageCard
              key={m.id}
              inbox={inbox}
              message={m}
              open={shown.has(m.id)}
              toggle={() => toggle(m.id)}
              untrusted={m.unverified || folder?.role === 'junk'}
              actions={actions}
              canReply={canReply}
              last={m === last}
            />
          ))}
          {last && (
            <View style={[s.content, { paddingTop: 8 }]}>
              {canReply ? (
                <View style={[s.inline, { flexWrap: 'wrap' }]}>
                  <Action primary icon="corner-up-left" label={t.reply} onPress={() => actions.reply(last, false)} />
                  {[...(last.to ?? []), ...(last.cc ?? [])].length > 1 && (
                    <Action icon="corner-up-left" label={t.replyAll} onPress={() => actions.reply(last, true)} />
                  )}
                  <Action icon="corner-up-right" label={t.forward} onPress={() => actions.forward(last)} />
                </View>
              ) : (
                <Text style={s.muted}>{t.cannotSend}</Text>
              )}
            </View>
          )}
        </View>
      ) : (
        <Loading {...state} />
      )}
    </ScrollView>
  );
}

/** One message of a conversation: a line when folded, the whole message when open. */
function MessageCard({
  inbox,
  message: m,
  open,
  toggle,
  untrusted,
  actions,
  canReply,
  last,
}: {
  inbox: Inbox;
  message: OpenMessage;
  open: boolean;
  toggle: () => void;
  untrusted: boolean;
  actions: ThreadActions;
  canReply: boolean;
  /** The last message: the buttons below the conversation answer it. */
  last: boolean;
}) {
  const sender = m.from?.[0];
  const draft = !!m.keywords.$draft;
  const name = m.from?.map((a) => a.name || a.email).join(', ') || t.unknownSender;
  // An invitation's calendar part: answered from the message, as in Gmail.
  const calendarPart = draft
    ? undefined
    : m.attachments.find((a) => a.type.split(';')[0].trim().toLowerCase() === 'text/calendar');
  return (
    <View style={s.card2}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        aria-expanded={open}
        accessibilityLabel={`${name}, ${fullDate(m.receivedAt)}`}
        onPress={toggle}
        style={({ pressed }) => [s.inline, { alignItems: 'flex-start' }, pressed && s.pressed]}
      >
        <Avatar name={sender?.name} address={sender?.email} />
        <View style={{ flex: 1, gap: 3 }}>
          <View style={s.between}>
            <Text numberOfLines={1} style={[s.bold, { flexShrink: 1 }]}>
              {draft && <Text style={{ color: c.danger }}>{t.draftPrefix}</Text>}
              {name}
            </Text>
            <Text style={s.time}>{shortDate(m.receivedAt)}</Text>
          </View>
          {open ? (
            <>
              {m.from?.some((a) => a.name && a.name !== a.email) && (
                <Text selectable style={s.muted}>
                  {m.from.map((a) => a.email).join(', ')}
                </Text>
              )}
              <People label={t.to} list={m.to} />
              <People label={t.cc} list={m.cc} />
              <People label={t.bcc} list={m.bcc} />
              <Text style={s.time}>{fullDate(m.receivedAt)}</Text>
            </>
          ) : (
            <Text numberOfLines={1} style={s.snippet}>
              {m.preview}
            </Text>
          )}
        </View>
      </Pressable>
      {open && (
        <View style={{ gap: 12, paddingTop: 12 }}>
          {/* Above the message, as Gmail shows an invitation. */}
          {calendarPart && <InvitationCard inbox={inbox} part={calendarPart} />}
          {m.html !== null ? (
            <HtmlBody
              inbox={inbox}
              message={m}
              untrusted={untrusted}
              write={actions.write}
              fallback={<PlainBody body={m.body} />}
            />
          ) : (
            <PlainBody body={m.body} />
          )}
          {m.attachments.length > 0 && <Attachments inbox={inbox} list={m.attachments} />}
          {m.unsubscribe && !draft && !untrusted && (
            <UnsubscribePanel inbox={inbox} way={m.unsubscribe} write={actions.write} />
          )}
          {draft
            ? canReply && <Action primary icon="edit-3" label={t.editDraft} onPress={() => actions.editDraft(m)} />
            : canReply &&
              !last && (
                <View style={[s.inline, { gap: 0, alignSelf: 'flex-end' }]}>
                  <IconButton label={t.reply} icon="corner-up-left" onPress={() => actions.reply(m, false)} />
                  <IconButton label={t.forward} icon="corner-up-right" onPress={() => actions.forward(m)} />
                </View>
              )}
        </View>
      )}
    </View>
  );
}

/** Before a web link of a message opens: where it really leads, and a warning when its text says otherwise. */
function LinkSheet({ url, text, close, open }: { url: string; text: string; close: () => void; open: () => void }) {
  const target = linkHost(url);
  const host = target?.host ?? url;
  const mismatch = !!target && misleadingText(text, target.host);
  return (
    <Modal visible transparent animationType="fade" onRequestClose={close}>
      <View style={s.sheetBackdrop}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={close} />
        <View accessibilityViewIsModal style={s.sheet}>
          <Text accessibilityRole="header" style={[s.title, { fontSize: 22 }]}>
            {t.openLinkTitle}
          </Text>
          <Text style={s.text}>
            {t.linkLeadsTo} <Text style={[s.bold, { fontSize: 18 }]}>{host}</Text>
          </Text>
          <Text selectable numberOfLines={4} style={s.url}>
            {url}
          </Text>
          {(mismatch || target?.foreign) && (
            <View accessibilityRole="alert" style={[s.inline, s.warning]}>
              <Icon name="alert-triangle" size={16} color={c.danger} />
              <Text style={[s.error, { flex: 1 }]}>{mismatch ? t.linkMismatch(text.trim()) : t.linkForeign}</Text>
            </View>
          )}
          <View style={[s.inline, { justifyContent: 'flex-end', flexWrap: 'wrap' }]}>
            <Action label={t.cancel} onPress={close} />
            <Action primary icon="external-link" label={t.openLink} onPress={open} />
          </View>
        </View>
      </View>
    </Modal>
  );
}

/** Leaving the mailing list a message came from: in one click when it allows, else by mail or on its page. */
function UnsubscribePanel({ inbox, way, write }: { inbox: Inbox; way: Unsubscribe; write: (draft: Outgoing) => void }) {
  const [phase, setPhase] = useState<'idle' | 'asking' | 'busy' | 'done'>('idle');
  const [error, setError] = useState('');
  async function leave() {
    setError('');
    if (way.oneClick) {
      setPhase('busy');
      try {
        await inbox.unsubscribe(way.oneClick);
        setPhase('done');
      } catch (e) {
        setPhase('asking');
        setError(errorText(e));
      }
    } else if (way.mail) {
      setPhase('idle');
      write(parseMailto(way.mail));
    } else if (way.web) {
      setPhase('idle');
      Linking.openURL(way.web).catch(() => setError(t.cannotOpenLink));
    }
  }
  if (phase === 'done') {
    return <Text style={s.muted}>{t.unsubscribed}</Text>;
  }
  return (
    <View style={{ gap: 8 }}>
      {phase === 'idle' ? (
        <Action icon="user-x" label={t.unsubscribe} onPress={() => setPhase('asking')} />
      ) : (
        <View style={s.reply}>
          <Text style={s.text}>
            {way.oneClick ? t.unsubscribeOneClick : way.mail ? t.unsubscribeByMail : t.unsubscribeOnPage}
          </Text>
          <View style={[s.inline, { flexWrap: 'wrap' }]}>
            <Action primary label={t.unsubscribe} onPress={() => void leave()} disabled={phase === 'busy'} />
            <Action label={t.cancel} onPress={() => setPhase('idle')} />
          </View>
        </View>
      )}
      {!!error && <Text style={s.error}>{error}</Text>}
    </View>
  );
}

function QuoteToggle({ shown, toggle }: { shown: boolean; toggle: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: shown }}
      aria-expanded={shown}
      onPress={toggle}
      style={({ pressed }) => [s.inline, { alignSelf: 'flex-start', minHeight: 40 }, pressed && s.pressed]}
    >
      <Icon name={shown ? 'chevron-up' : 'more-horizontal'} size={18} color={c.accentText} />
      <Text style={s.actionText}>{shown ? t.hideQuote : t.showQuote}</Text>
    </Pressable>
  );
}

function PlainBody({ body }: { body: string }) {
  const [shown, setShown] = useState(false);
  const { main, quote } = splitQuote(body);
  return (
    <>
      <Text selectable style={[s.text, { paddingVertical: 4 }]}>
        {main || t.noText}
      </Text>
      {quote && <QuoteToggle shown={shown} toggle={() => setShown((v) => !v)} />}
      {quote && shown && (
        <Text selectable style={[s.muted, s.quote]}>
          {quote}
        </Text>
      )}
    </>
  );
}

/** Remote images fetched at once: enough to be quick, few enough to spare the server. */
const PARALLEL = 6;

/**
 * The HTML version of a message, sanitized (html.ts) in a frame that opens nothing itself. Remote
 * images wait for the reader; a message not to trust (spam, forged sender) keeps them hidden and
 * its links closed.
 */
function HtmlBody({
  inbox,
  message,
  untrusted,
  write,
  fallback,
}: {
  inbox: Inbox;
  message: OpenMessage;
  untrusted: boolean;
  write: (draft: Outgoing) => void;
  fallback: ReactNode;
}) {
  const [inline, setInline] = useState<Record<string, string> | null>(message.inline.length ? null : {});
  const [images, setImages] = useState<Record<string, string> | null>(null);
  const [fetching, setFetching] = useState(false);
  const [showQuote, setShowQuote] = useState(false);
  const [notice, setNotice] = useState('');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!message.inline.length) {
      return;
    }
    inbox.inlineImages(message.inline).then((loaded) => mounted.current && setInline(loaded));
  }, [inbox, message]);

  const prepared = useMemo(() => {
    if (!inline || message.html === null) {
      return null;
    }
    try {
      return prepareHtml(message.html, {
        remoteImages: images !== null,
        images: images ?? undefined,
        inline,
        showQuote,
      });
    } catch {
      return undefined;
    }
  }, [message.html, inline, images, showQuote]);

  async function showImages() {
    if (!prepared) {
      return;
    }
    setFetching(true);
    const loaded: Record<string, string> = {};
    const queue = [...prepared.remoteImages];
    const worker = async () => {
      for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
        const image = await inbox.image(url).catch(() => null);
        if (image) {
          loaded[url] = image;
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    if (mounted.current) {
      setImages(loaded);
      setFetching(false);
    }
  }

  const [pending, setPending] = useState<{ url: string; text: string } | null>(null);
  function open(href: string, text: string) {
    if (untrusted) {
      return setNotice(t.linksClosed);
    }
    if (/^mailto:/i.test(href)) {
      return write(parseMailto(href));
    }
    // A web link opens once the reader has seen where it really leads.
    if (/^https?:/i.test(href)) {
      return setPending({ url: href, text });
    }
    Linking.openURL(href).catch(() => setNotice(t.cannotOpenLink));
  }

  if (prepared === undefined) {
    return <>{fallback}</>;
  }
  if (!prepared) {
    return <ActivityIndicator accessibilityLabel={t.loadingMessage} color={c.accentText} style={{ padding: 24 }} />;
  }
  return (
    <View style={{ gap: 10 }}>
      {message.unverified && (
        <View accessibilityRole="alert" style={[s.inline, s.warning]}>
          <Icon name="alert-triangle" size={16} color={c.danger} />
          <Text style={[s.error, { flex: 1 }]}>{t.unverifiedSender}</Text>
        </View>
      )}
      {prepared.blockedImages > 0 && images === null && !untrusted && (
        <View style={[s.inline, s.attachment, { paddingRight: 6 }]}>
          <Icon name="image" size={16} color={c.subtle} />
          <Text style={[s.muted, { flex: 1 }]}>{t.imagesHidden}</Text>
          <Action label={fetching ? t.loading : t.showImages} onPress={showImages} disabled={fetching} />
        </View>
      )}
      <HtmlFrame document={prepared.document} title={message.subject || t.messageContent} onLink={open} />
      {pending && (
        <LinkSheet
          url={pending.url}
          text={pending.text}
          close={() => setPending(null)}
          open={() => {
            const url = pending.url;
            setPending(null);
            Linking.openURL(url).catch(() => setNotice(t.cannotOpenLink));
          }}
        />
      )}
      {prepared.hasQuote && <QuoteToggle shown={showQuote} toggle={() => setShowQuote((v) => !v)} />}
      {!!notice && <Text style={s.error}>{notice}</Text>}
    </View>
  );
}

function People({ label, list }: { label: string; list: Address[] | null }) {
  if (!list?.length) {
    return null;
  }
  return (
    <Text selectable style={s.muted}>
      {t.labelled(label, addressText(list))}
    </Text>
  );
}

/** An attachment's name: its own, or for an unnamed one what it is, as an invitation's calendar part. */
const attachmentName = (a: Attachment) =>
  a.name || (a.type.split(';')[0].trim().toLowerCase() === 'text/calendar' ? t.invitationFile : t.attachment);

function Attachments({ inbox, list }: { inbox: Inbox; list: Attachment[] }) {
  const [error, setError] = useState('');
  const [opening, setOpening] = useState<string | null>(null);
  const web = Platform.OS === 'web';
  return (
    <View style={{ gap: 6 }}>
      <Text style={[s.muted, { fontWeight: '600' }]}>{plural(list.length, t.attachments)}</Text>
      {list.map((a) => (
        <Pressable
          key={a.blobId}
          accessibilityRole="button"
          accessibilityLabel={`${attachmentName(a)}, ${formatSize(a.size)}, ${web ? t.download : t.openFile}`}
          disabled={opening === a.blobId}
          onPress={() => {
            setError('');
            setOpening(a.blobId);
            (web ? inbox.download({ ...a, name: attachmentName(a) }) : inbox.open({ ...a, name: attachmentName(a) }))
              .catch((e) => setError(errorText(e)))
              .finally(() => setOpening(null));
          }}
          style={({ pressed }) => [s.inline, s.attachment, { paddingRight: 12 }, pressed && s.pressed]}
        >
          <Icon name="paperclip" size={16} color={c.accentText} />
          <Text numberOfLines={1} style={[s.text, { flex: 1, fontSize: 15 }]}>
            {attachmentName(a)}
          </Text>
          <Text style={s.time}>{formatSize(a.size)}</Text>
          {opening === a.blobId ? (
            <ActivityIndicator size="small" color={c.accentText} />
          ) : (
            <Icon name={web ? 'download' : 'external-link'} size={16} color={c.accentText} />
          )}
        </Pressable>
      ))}
      {!!error && <Text style={s.error}>{error}</Text>}
    </View>
  );
}
