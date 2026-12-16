import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  BackHandler,
  Easing,
  FlatList,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  type TextStyle,
  Vibration,
  View,
} from 'react-native';
import { locale, t } from '../i18n';
import { c, themed } from '../shared/theme';
import { Action, Avatar, errorText, Icon, IconButton } from '../shared/ui';
import { ChannelDetails } from './ChannelDetails';
import { callsSupported } from './call/platform';
import { EmojiText } from './customEmoji';
import { EmojiPicker } from './EmojiPicker';
import { Hearing } from './Hearing';
import { plain as plainText } from './markup';
import { type MentionOf, namesMe, RichText } from './RichText';
import { type Conversation, type Message, PAGE_SIZE, type Presence, type TimuSource } from './timu';

/** Messages of one author this close together show as one group, under one name. */
const GROUP_MS = 5 * 60_000;
/** Typing is told again this often while the person types, and ends after a pause this long. */
const TYPING_EVERY = 3000;

const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' });
const dayTitle = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' });
const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const plain = (Platform.OS === 'web' ? { outlineStyle: 'none' } : {}) as TextStyle;

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
function dayLabel(ms: number) {
  const now = Date.now();
  if (sameDay(ms, now)) {
    return t.today;
  }
  if (sameDay(ms, now - 864e5)) {
    return t.yesterday;
  }
  return capitalized(dayTitle.format(ms));
}

/** A message sent from here, shown at once, until the server has it. */
type Pending = Message & { pending: true; failed?: boolean };

type Item =
  | { kind: 'message'; message: Message | Pending; first: boolean }
  | { kind: 'day'; key: string; label: string }
  | { kind: 'new'; key: string };

/**
 * A conversation: its messages, the newest at the bottom, older ones as the person scrolls up, and
 * the field to write in. What others send arrives as they send it.
 */
export function ConversationView({
  source,
  conversation,
  unreadAtOpen,
  changed,
  typers,
  back,
  read,
  callChanged,
  call,
  inCall,
  changedChannel,
  peerStatus,
}: {
  source: TimuSource;
  conversation: Conversation;
  /** Of a direct conversation with one person: whether they are around, and their status. */
  peerStatus?: Presence;
  /** A channel's settings changed here: the list is read again. */
  changedChannel: () => void;
  /** How many messages were unread when it opened: a line marks where they start. */
  unreadAtOpen: number;
  /** Bumped when its messages changed on the server. */
  changed: number;
  /** Who is typing in it now. */
  typers: string[];
  back: () => void;
  /** Called once messages were marked read. */
  read: () => void;
  /** Bumped when its call started or ended. */
  callChanged: number;
  /** Starts its call (with the camera, or not), or joins the one on. */
  call: (video: boolean, existing: string | null) => Promise<void>;
  /** The person is in its call already. */
  inCall: boolean;
}) {
  const id = conversation.id;
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [pending, setPending] = useState<Pending[]>([]);
  const [more, setMore] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  /** The message being answered: quoted by the one sent next. */
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  /** The message whose actions are shown (a long press), and whether its deletion is being asked. */
  const [acting, setActing] = useState<{ message: Message; confirming: boolean } | null>(null);
  /** The message being changed: its text is in the composer. */
  const [editing, setEditing] = useState<Message | null>(null);
  // A direct conversation's call: whether calls are enabled, and the one on.
  const direct = !conversation.name;
  const [current, setCurrent] = useState<{ enabled: boolean; id: string | null }>({ enabled: false, id: null });
  const [starting, setStarting] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `callChanged` is the trigger, not an input.
  useEffect(() => {
    if (direct) {
      source.currentCall(id).then(setCurrent, () => undefined);
    }
  }, [direct, source, id, callChanged]);
  async function startCall(video: boolean) {
    if (!callsSupported) {
      return setError(t.callsNeedApp);
    }
    setStarting(true);
    try {
      await call(video, current.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setStarting(false);
    }
  }
  const firstUnread = useRef<string | null>(null);
  const lastRead = useRef<string | null>(null);
  const loaded = useRef(false);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      back();
      return true;
    });
    return () => sub.remove();
  }, [back]);

  /** The newest page, merged with what is shown: changed messages replaced, older ones kept. */
  const readNewest = useCallback(async () => {
    try {
      const page = await source.history(id);
      if (!loaded.current) {
        loaded.current = true;
        setMore(page.length >= PAGE_SIZE);
        // Where the unread start, once: the line stays where it was while the person reads.
        if (unreadAtOpen > 0) {
          firstUnread.current = page[Math.min(unreadAtOpen, page.length) - 1]?.id ?? null;
        }
      }
      setMessages((shown) => {
        if (!shown) {
          return page;
        }
        const fresh = new Map(page.map((m) => [m.id, m]));
        const oldest = page[page.length - 1]?.id ?? '';
        const kept = shown.filter((m) => !fresh.has(m.id) && m.id < oldest);
        return [...page, ...kept];
      });
      setError('');
    } catch (e) {
      setError(errorText(e));
    }
  }, [source, id, unreadAtOpen]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `changed` is the trigger, not an input.
  useEffect(() => {
    void readNewest();
  }, [readNewest, changed]);

  // What is shown is read: the conversation is marked read up to its newest message.
  const newest = messages?.[0]?.id;
  useEffect(() => {
    if (newest && newest !== lastRead.current) {
      lastRead.current = newest;
      source.markRead(id, newest).then(read, () => undefined);
    }
  }, [newest, source, id, read]);

  async function readOlder() {
    const oldest = messages?.[messages.length - 1]?.id;
    if (!oldest || !more || loadingOlder) {
      return;
    }
    setLoadingOlder(true);
    try {
      const page = await source.history(id, oldest);
      setMore(page.length >= PAGE_SIZE);
      setMessages((shown) => [...(shown ?? []), ...page.filter((m) => !shown?.some((s) => s.id === m.id))]);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoadingOlder(false);
    }
  }

  // Typing is told while the person types, and ended when they stop or send.
  const typingSince = useRef(0);
  const typingEnd = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const stopTyping = useCallback(() => {
    clearTimeout(typingEnd.current);
    if (typingSince.current) {
      typingSince.current = 0;
      source.typing(id, false).catch(() => undefined);
    }
  }, [source, id]);
  useEffect(() => stopTyping, [stopTyping]);
  function change(value: string) {
    setText(value);
    if (!value.trim()) {
      return stopTyping();
    }
    const now = Date.now();
    if (now - typingSince.current > TYPING_EVERY) {
      typingSince.current = now;
      source.typing(id, true).catch(() => undefined);
    }
    clearTimeout(typingEnd.current);
    typingEnd.current = setTimeout(stopTyping, TYPING_EVERY + 1000);
  }

  /** Puts an emoji on a message or takes the person's off, then reads the messages again. */
  async function react(messageId: string, emoji: string, active: boolean) {
    setActing(null);
    try {
      await source.react(id, messageId, emoji, active);
      setMessages(
        (shown) =>
          shown?.map((m) => {
            if (m.id !== messageId) {
              return m;
            }
            const others = (m.reactions ?? []).map((r) =>
              r.emoji === emoji
                ? {
                    ...r,
                    subjects: active
                      ? [...r.subjects.filter((s) => s !== source.me), source.me]
                      : r.subjects.filter((s) => s !== source.me),
                  }
                : r,
            );
            const withIt =
              others.some((r) => r.emoji === emoji) || !active ? others : [...others, { emoji, subjects: [source.me] }];
            return { ...m, reactions: withIt.filter((r) => r.subjects.length > 0) };
          }) ?? shown,
      );
    } catch (e) {
      setError(errorText(e));
    }
  }

  /** Saves the message being changed with the composer's text. */
  async function saveEdit(body: string) {
    if (!editing) {
      return;
    }
    try {
      const changed = await source.editMessage(id, editing.id, body);
      setMessages((shown) => shown?.map((m) => (m.id === changed.id ? { ...m, ...changed } : m)) ?? shown);
      setEditing(null);
      setText('');
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function deleteMessage(message: Message) {
    try {
      await source.deleteMessage(id, message.id);
      setActing(null);
      setMessages(
        (shown) =>
          shown
            ?.map((m) => (m.id === message.id ? { ...m, deleted: true, body: '', reactions: [], attachments: [] } : m))
            .filter((m) => !m.deleted || (m.reply_count ?? 0) > 0) ?? shown,
      );
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function send(body: string, retrying?: Pending) {
    const draft: Pending = retrying
      ? { ...retrying, failed: false }
      : {
          id: `pending-${Date.now()}`,
          author_subject: source.me,
          created_at_ms: Date.now(),
          body,
          pending: true,
          ...(replyTo && {
            quote: { id: replyTo.id, author_subject: replyTo.author_subject, excerpt: replyTo.body.slice(0, 200) },
          }),
        };
    setPending((list) => [draft, ...list.filter((p) => p.id !== draft.id)]);
    if (!retrying) {
      setText('');
      setReplyTo(null);
      stopTyping();
    }
    try {
      const sent = await source.send(id, body, draft.quote?.id);
      setPending((list) => list.filter((p) => p.id !== draft.id));
      setMessages((shown) => (shown?.some((m) => m.id === sent.id) ? shown : [sent, ...(shown ?? [])]));
    } catch {
      setPending((list) => list.map((p) => (p.id === draft.id ? { ...p, failed: true } : p)));
    }
  }

  const items = useMemo(() => {
    const all: (Message | Pending)[] = [...pending, ...(messages ?? [])];
    const list: Item[] = [];
    // Newest first, as the list is drawn from the bottom up.
    all.forEach((message, i) => {
      const older = all[i + 1];
      const first =
        !older ||
        older.author_subject !== message.author_subject ||
        message.created_at_ms - older.created_at_ms > GROUP_MS ||
        !sameDay(older.created_at_ms, message.created_at_ms);
      list.push({ kind: 'message', message, first: first || message.id === firstUnread.current });
      if (message.id === firstUnread.current) {
        list.push({ kind: 'new', key: `new-${message.id}` });
      }
      if (!older || !sameDay(older.created_at_ms, message.created_at_ms)) {
        list.push({ kind: 'day', key: `day-${message.id}`, label: dayLabel(message.created_at_ms) });
      }
    });
    return list;
  }, [messages, pending]);

  const title = source.titleOf(conversation);
  const channel = !!conversation.name;
  const [details, setDetails] = useState(false);
  /** The message every emoji is offered for, as a reaction. */
  const [reactingTo, setReactingTo] = useState<string | null>(null);
  const [hearing, setHearing] = useState(false);
  if (reactingTo) {
    return (
      <EmojiPicker
        back={() => setReactingTo(null)}
        pick={(emoji) => {
          const message = messages?.find((m) => m.id === reactingTo);
          const mine = !!message?.reactions?.some((r) => r.emoji === emoji && r.subjects.includes(source.me));
          void react(reactingTo, emoji, !mine);
          setReactingTo(null);
        }}
      />
    );
  }
  if (hearing) {
    return (
      <Hearing
        source={source}
        conversation={conversation}
        title={title}
        back={() => setHearing(false)}
        changed={changedChannel}
      />
    );
  }
  if (details) {
    return (
      <ChannelDetails
        source={source}
        channel={conversation}
        back={() => setDetails(false)}
        changed={changedChannel}
        gone={() => {
          setDetails(false);
          changedChannel();
          back();
        }}
      />
    );
  }
  const typingNames = typers.filter((who) => who !== source.me).map((who) => source.personOf(who).name);

  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <IconButton label={t.timuTab} icon="arrow-left" onPress={back} color={c.ink} />
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            {channel && <Icon name={conversation.visibility === 'private' ? 'lock' : 'hash'} size={16} color={c.ink} />}
            <Text accessibilityRole="header" numberOfLines={1} style={styles.title}>
              {title}
            </Text>
          </View>
          {!channel && peerStatus && (
            <Text numberOfLines={1} style={styles.subtitle}>
              {[
                peerStatus.active ? t.presenceActive : t.presenceAway,
                peerStatus.status && `${peerStatus.status.emoji} ${peerStatus.status.text}`.trim(),
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          )}
          {channel && (
            <Text numberOfLines={1} style={styles.subtitle}>
              {conversation.description || t.membersCount(conversation.members.length)}
            </Text>
          )}
        </View>
        <IconButton
          label={t.notifyPreferences}
          icon={conversation.muted || conversation.notify === 'none' ? 'bell-off' : 'bell'}
          color={c.ink}
          onPress={() => setHearing(true)}
        />
        {channel && <IconButton label={t.channelDetails} icon="info" color={c.ink} onPress={() => setDetails(true)} />}
        {direct && current.enabled && (
          <>
            <IconButton
              label={t.callAudio}
              icon="phone"
              color={c.ink}
              disabled={starting || inCall}
              onPress={() => void startCall(false)}
            />
            <IconButton
              label={t.callVideo}
              icon="video"
              color={c.ink}
              disabled={starting || inCall}
              onPress={() => void startCall(true)}
            />
          </>
        )}
      </View>
      {direct && current.id && !inCall && (
        <View style={styles.callBar}>
          <Icon name="phone-call" size={16} color="#fff" />
          <Text style={styles.callBarText}>{t.callOngoing}</Text>
          <Pressable
            accessibilityRole="button"
            disabled={starting}
            onPress={() => void startCall(false)}
            style={({ pressed }) => [styles.callJoin, pressed && { opacity: 0.7 }]}
          >
            <Text style={{ color: '#1f7a4a', fontWeight: '700', fontSize: 14 }}>{t.callJoin}</Text>
          </Pressable>
        </View>
      )}
      {!!error && <Text style={[styles.subtitle, { color: c.danger, paddingHorizontal: 18 }]}>{error}</Text>}
      <FlatList
        inverted
        data={items}
        keyExtractor={(item) => (item.kind === 'message' ? item.message.id : item.key)}
        contentContainerStyle={{ paddingVertical: 10 }}
        onEndReached={() => void readOlder()}
        onEndReachedThreshold={0.4}
        ListEmptyComponent={
          messages ? (
            <View style={{ transform: [{ scaleY: -1 }], padding: 40, alignItems: 'center', gap: 10 }}>
              <Icon name="message-circle" size={28} color={c.accentText} />
              <Text style={[styles.subtitle, { textAlign: 'center' }]}>{t.conversationEmpty}</Text>
            </View>
          ) : undefined
        }
        renderItem={({ item }) => {
          if (item.kind === 'day') {
            return (
              <View style={styles.day}>
                <View style={styles.dayLine} />
                <Text style={styles.dayText}>{item.label}</Text>
                <View style={styles.dayLine} />
              </View>
            );
          }
          if (item.kind === 'new') {
            return (
              <View style={styles.day}>
                <View style={[styles.dayLine, { backgroundColor: c.now }]} />
                <Text style={[styles.dayText, { color: c.now }]}>{t.newMessages}</Text>
              </View>
            );
          }
          const author = source.personOf(item.message.author_subject);
          const failed = 'pending' in item.message && item.message.failed;
          return (
            <MessageRow
              message={item.message}
              first={item.first}
              author={author.name}
              email={author.username}
              me={source.me}
              mentionOf={source.mentionOf}
              nameOf={(who) => source.personOf(who).name}
              retry={failed ? () => void send(item.message.body, item.message as Pending) : undefined}
              reply={'pending' in item.message ? undefined : () => setReplyTo(item.message)}
              act={
                'pending' in item.message || item.message.deleted || conversation.archived
                  ? undefined
                  : () => setActing({ message: item.message, confirming: false })
              }
              toggle={
                'pending' in item.message || conversation.archived
                  ? undefined
                  : (emoji, mine) => void react(item.message.id, emoji, !mine)
              }
            />
          );
        }}
      />
      {!conversation.archived && conversation.posting === 'managers' && !source.manages(conversation) ? (
        <View style={styles.archived}>
          <Text style={[styles.subtitle, { flex: 1 }]}>{t.channelAnnouncements}</Text>
        </View>
      ) : conversation.archived ? (
        <View style={styles.archived}>
          <Text style={[styles.subtitle, { flex: 1 }]}>{t.channelArchived}</Text>
          {source.manages(conversation) && (
            <Action
              label={t.channelRestore}
              onPress={() =>
                void source.manageChannel(conversation.id, { archived: false }).then(changedChannel, () => undefined)
              }
            />
          )}
        </View>
      ) : (
        <View style={styles.composer}>
          {acting && (
            <View style={styles.replying}>
              {acting.confirming ? (
                <>
                  <Text style={[styles.quoteText, { flex: 1, color: c.ink }]}>{t.messageDeleteConfirm}</Text>
                  <Action label={t.cancel} onPress={() => setActing(null)} />
                  <Action label={t.messageDelete} danger onPress={() => void deleteMessage(acting.message)} />
                </>
              ) : (
                <>
                  <View style={{ flex: 1, flexDirection: 'row', gap: 2 }}>
                    {QUICK.map((emoji) => (
                      <Pressable
                        key={emoji}
                        accessibilityRole="button"
                        accessibilityLabel={t.reactWith(emoji)}
                        onPress={() => {
                          const mine = !!acting.message.reactions?.some(
                            (r) => r.emoji === emoji && r.subjects.includes(source.me),
                          );
                          void react(acting.message.id, emoji, !mine);
                        }}
                        style={({ pressed }) => [styles.quick, pressed && { backgroundColor: c.fill }]}
                      >
                        <Text style={{ fontSize: 20 }}>{emoji}</Text>
                      </Pressable>
                    ))}
                    <IconButton
                      label={t.emojiMore}
                      icon="plus"
                      color={c.muted}
                      onPress={() => {
                        setReactingTo(acting.message.id);
                        setActing(null);
                      }}
                    />
                  </View>
                  {acting.message.author_subject === source.me && (
                    <IconButton
                      label={t.messageEdit}
                      icon="edit-2"
                      color={c.accentText}
                      onPress={() => {
                        setEditing(acting.message);
                        setText(acting.message.body);
                        setActing(null);
                      }}
                    />
                  )}
                  {(acting.message.author_subject === source.me || (source.admin && channel)) && (
                    <IconButton
                      label={t.messageDelete}
                      icon="trash-2"
                      color={c.danger}
                      onPress={() => setActing({ ...acting, confirming: true })}
                    />
                  )}
                  <IconButton label={t.cancel} icon="x" color={c.muted} onPress={() => setActing(null)} />
                </>
              )}
            </View>
          )}
          {editing && (
            <View style={styles.replying}>
              <Icon name="edit-2" size={16} color={c.accentText} />
              <Text style={[styles.time, { flex: 1, color: c.accentText, fontWeight: '700' }]}>{t.messageEditing}</Text>
              <IconButton
                label={t.cancel}
                icon="x"
                color={c.muted}
                onPress={() => {
                  setEditing(null);
                  setText('');
                }}
              />
            </View>
          )}
          {replyTo && (
            <View style={styles.replying}>
              <Icon name="corner-up-left" size={16} color={c.accentText} />
              <View style={{ flex: 1 }}>
                <Text numberOfLines={1} style={[styles.time, { color: c.accentText, fontWeight: '700' }]}>
                  {t.replyTo(source.personOf(replyTo.author_subject).name)}
                </Text>
                <Text numberOfLines={1} style={styles.quoteText}>
                  {replyTo.body}
                </Text>
              </View>
              <IconButton label={t.cancelReply} icon="x" color={c.muted} onPress={() => setReplyTo(null)} />
            </View>
          )}
          {typingNames.length > 0 && (
            <Text style={styles.typing}>{typingNames.length > 1 ? t.typingMany : t.typingOne(typingNames[0])}</Text>
          )}
          <View style={styles.field}>
            <TextInput
              accessibilityLabel={channel ? t.messageIn(title) : t.messageTo(title)}
              placeholder={channel ? t.messageIn(title) : t.messageTo(title)}
              placeholderTextColor={c.faint}
              value={text}
              onChangeText={change}
              onBlur={stopTyping}
              multiline
              numberOfLines={1}
              style={[styles.input, plain]}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t.send}
              accessibilityState={{ disabled: !text.trim() }}
              disabled={!text.trim()}
              onPress={() => void (editing ? saveEdit(text.trim()) : send(text.trim()))}
              style={({ pressed }) => [
                styles.send,
                !text.trim() && { backgroundColor: c.edge },
                pressed && { opacity: 0.7 },
              ]}
            >
              <Icon name="arrow-up" size={20} color={c.onAccent} />
            </Pressable>
          </View>
        </View>
      )}
    </View>
  );
}

/** The reactions a long press offers first. */
const QUICK = ['👍', '❤️', '😂', '🎉', '👀', '🙏'];

function MessageRow({
  message: m,
  first,
  author,
  email,
  me,
  mentionOf,
  nameOf,
  retry,
  reply,
  act,
  toggle,
}: {
  message: Message | Pending;
  /** The first of its group: it shows who wrote it and when. */
  first: boolean;
  author: string;
  email: string;
  me: string;
  mentionOf: MentionOf;
  nameOf: (id: string) => string;
  /** Of a message that could not be sent: tries again. */
  retry?: () => void;
  /** Answers it: swiped to the left, or asked by a screen reader. */
  reply?: () => void;
  /** Its actions (reactions, and for its author or a channel's administrator edit and delete), on a long press. */
  act?: () => void;
  /** Puts an emoji on it, or takes the person's off: a tap on a reaction. */
  toggle?: (emoji: string, mine: boolean) => void;
}) {
  const pending = 'pending' in m;
  const deleted = !pending && !!m.deleted;
  const edited = !pending && !deleted && !!m.edited_at_ms;
  // Naming the person, as Discord marks it: tinted, a bar on its left.
  const forMe = !deleted && !!m.body && m.author_subject !== me && namesMe(m.body, mentionOf);
  return (
    <SwipeToReply reply={deleted ? undefined : reply}>
      <Pressable
        onLongPress={act}
        disabled={!act}
        accessibilityHint={act ? t.messageActionsHint : undefined}
        accessibilityActions={act ? [{ name: 'longpress', label: t.messageEdit }] : undefined}
        onAccessibilityAction={act}
        style={[
          styles.message,
          first && { paddingTop: 10 },
          forMe && styles.forMe,
          pending && !retry && { opacity: 0.55 },
        ]}
      >
        <View style={{ width: 36 }}>
          {first && (
            <View style={{ transform: [{ scale: 0.88 }], margin: -3 }}>
              <Avatar name={author} address={email} />
            </View>
          )}
        </View>
        <View style={{ flex: 1, gap: 4 }}>
          {first && (
            <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8 }}>
              <Text style={styles.author}>{author}</Text>
              <Text style={styles.time}>{time.format(m.created_at_ms)}</Text>
              {edited && <Text style={styles.time}>{t.messageEdited}</Text>}
            </View>
          )}
          {deleted && <Text style={[styles.body, { fontStyle: 'italic', color: c.muted }]}>{t.messageDeleted}</Text>}
          {m.quote && (
            <View style={styles.quote}>
              <Text style={[styles.time, { fontWeight: '700' }]}>{nameOf(m.quote.author_subject)}</Text>
              <Text numberOfLines={2} style={styles.quoteText}>
                {m.quote.deleted ? t.messageDeletedQuote : plainText(m.quote.excerpt)}
              </Text>
            </View>
          )}
          {!!m.body && (
            <RichText
              body={m.body}
              mentionOf={mentionOf}
              after={edited && !first ? <Text style={styles.time}> {t.messageEdited}</Text> : undefined}
            />
          )}
          {(m.attachments ?? []).map((a) => (
            <View key={a.id} style={styles.file}>
              <Icon name={a.content_type.startsWith('audio/') ? 'mic' : 'paperclip'} size={15} color={c.soft} />
              <Text numberOfLines={1} style={[styles.quoteText, { flex: 1, color: c.ink }]}>
                {a.name}
              </Text>
            </View>
          ))}
          {(m.reactions ?? []).length > 0 && (
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              {(m.reactions ?? []).map((r) => {
                const mine = r.subjects.includes(me);
                return (
                  <Pressable
                    key={r.emoji}
                    accessibilityRole="button"
                    accessibilityState={{ selected: mine }}
                    accessibilityLabel={`${r.emoji} ${r.subjects.map(nameOf).join(', ')}`}
                    disabled={!toggle}
                    onPress={() => toggle?.(r.emoji, mine)}
                    style={[styles.reaction, mine && { borderColor: c.accent, backgroundColor: c.accentSoft }]}
                  >
                    <EmojiText emoji={r.emoji} size={16} />
                    <Text style={[styles.time, { fontWeight: '700', color: mine ? c.accent : c.soft }]}>
                      {r.subjects.length}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}
          {(m.reply_count ?? 0) > 0 && (
            <Text style={[styles.time, { color: c.accentText, fontWeight: '700', fontSize: 13 }]}>
              {t.repliesCount(m.reply_count ?? 0)}
            </Text>
          )}
          {retry && (
            <Pressable
              accessibilityRole="button"
              onPress={retry}
              style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}
            >
              <Icon name="alert-circle" size={14} color={c.danger} />
              <Text style={[styles.time, { color: c.danger, fontWeight: '600' }]}>
                {t.messageNotSent} {t.retry}
              </Text>
            </Pressable>
          )}
        </View>
      </Pressable>
    </SwipeToReply>
  );
}

/** How far a message is pulled for its answer to start, and the farthest it follows the finger. */
const SWIPE_REPLY = 56;
const SWIPE_MAX = 84;

/**
 * A message pulled to the left, as in Discord, the right being the way back to the list: an arrow
 * shows beside it, and past a point, let go, it springs back and its answer starts. Screen readers
 * have the same as an action.
 */
function SwipeToReply({ reply, children }: { reply?: () => void; children: ReactNode }) {
  const x = useRef(new Animated.Value(0)).current;
  const answer = useRef(reply);
  answer.current = reply;
  const responder = useMemo(() => {
    // Back in place, eased, with no bounce.
    const back = () =>
      Animated.timing(x, {
        toValue: 0,
        duration: 160,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: Platform.OS !== 'web',
      }).start();
    return PanResponder.create({
      onMoveShouldSetPanResponder: (_, g) => !!answer.current && g.dx < -12 && Math.abs(g.dx) > Math.abs(g.dy) * 2,
      onPanResponderTerminationRequest: () => false,
      onPanResponderMove: (_, g) => {
        // In a browser, the drag would select the text it passes over.
        if (Platform.OS === 'web') {
          window.getSelection?.()?.removeAllRanges();
        }
        x.setValue(Math.min(0, Math.max(g.dx, -SWIPE_MAX)));
      },
      onPanResponderRelease: (_, g) => {
        if (g.dx <= -SWIPE_REPLY) {
          try {
            Vibration.vibrate(12);
          } catch {
            // No vibrator: the answer starts all the same.
          }
          answer.current?.();
        }
        back();
      },
      onPanResponderTerminate: back,
    });
  }, [x]);
  return (
    <View
      accessibilityActions={reply ? [{ name: 'reply', label: t.reply }] : undefined}
      onAccessibilityAction={(e) => e.nativeEvent.actionName === 'reply' && reply?.()}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          styles.swipeIcon,
          {
            opacity: x.interpolate({ inputRange: [-SWIPE_REPLY, 0], outputRange: [1, 0], extrapolate: 'clamp' }),
            transform: [
              { scale: x.interpolate({ inputRange: [-SWIPE_REPLY, 0], outputRange: [1, 0.5], extrapolate: 'clamp' }) },
            ],
          },
        ]}
      >
        <Icon name="corner-up-left" size={18} color={c.accentText} />
      </Animated.View>
      <Animated.View {...responder.panHandlers} style={{ transform: [{ translateX: x }] }}>
        {children}
      </Animated.View>
    </View>
  );
}

const styles = themed(() => ({
  screen: { flex: 1, backgroundColor: c.card },
  swipeIcon: {
    position: 'absolute',
    right: 14,
    top: '50%',
    marginTop: -16,
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.accentSoft,
  },
  replying: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingLeft: 12,
    marginBottom: 6,
    borderLeftWidth: 3,
    borderColor: c.accent,
    borderRadius: 6,
    backgroundColor: c.canvas,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
  },
  title: { fontSize: 18, fontWeight: '700', color: c.ink, flexShrink: 1 },
  callBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 8,
    backgroundColor: '#2f9e62',
  },
  callBarText: { flex: 1, color: '#fff', fontWeight: '700', fontSize: 14 },
  callJoin: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 14, backgroundColor: '#fff' },
  subtitle: { fontSize: 13, color: c.muted },
  day: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 10 },
  dayLine: { flex: 1, height: StyleSheet.hairlineWidth, backgroundColor: c.line },
  dayText: { fontSize: 12, fontWeight: '700', color: c.muted },
  message: { flexDirection: 'row', gap: 10, paddingHorizontal: 16, paddingVertical: 2 },
  forMe: { backgroundColor: c.warningSoft, borderLeftWidth: 2, borderColor: c.warning, paddingLeft: 14 },
  author: { fontSize: 15, fontWeight: '700', color: c.ink },
  time: { fontSize: 12, color: c.muted, fontVariant: ['tabular-nums'] },
  body: { fontSize: 16, lineHeight: 23, color: c.ink },
  quote: { borderLeftWidth: 3, borderColor: c.edge, paddingLeft: 10, gap: 2 },
  quoteText: { fontSize: 14, lineHeight: 20, color: c.soft },
  file: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    backgroundColor: c.canvas,
  },
  reaction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: c.line,
    backgroundColor: c.canvas,
  },
  quick: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  archived: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    margin: 12,
    padding: 12,
    borderRadius: 12,
    backgroundColor: c.fill,
  },
  composer: {
    paddingHorizontal: 12,
    paddingTop: 6,
    paddingBottom: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
    backgroundColor: c.card,
  },
  typing: { fontSize: 12, color: c.accentText, paddingHorizontal: 8, paddingBottom: 4 },
  field: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    paddingLeft: 14,
    paddingRight: 5,
    paddingVertical: 5,
    borderRadius: 22,
    backgroundColor: c.canvas,
    borderWidth: 1,
    borderColor: c.line,
  },
  input: { flex: 1, maxHeight: 140, minHeight: 34, paddingVertical: 7, fontSize: 16, lineHeight: 21, color: c.ink },
  send: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.accent,
  },
}));
