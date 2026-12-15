import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  AppState,
  Easing,
  Image,
  Keyboard,
  PanResponder,
  type PanResponderGestureState,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { t } from '../i18n';
import type { Session } from '../shared/auth';
import { useFullScreen } from '../shared/fullScreen';
import { instance as current, type Instance } from '../shared/instance';
import type { Waiting } from '../shared/peek';
import { c, themed } from '../shared/theme';
import { Action, Avatar, errorText, Icon, Loading, useLoad } from '../shared/ui';
import { ConversationView } from './ConversationView';
import { CallScreen } from './call/CallScreen';
import { IncomingCall } from './call/IncomingCall';
import { CustomEmojiFeed } from './customEmoji';
import { StatusScreen } from './StatusScreen';
import {
  type Admission,
  type Conversation,
  connectTimu,
  type Presence,
  type IncomingCall as Ringing,
  type TimuEvent,
  type TimuSource,
  type Unread,
} from './timu';

/** Calls ringing are read again this often, should Timu's events not get through. */
const CALLS_EVERY = 15_000;

/** How long a "typing" lasts without being told again, in ms. */
const TYPING_FOR = 6000;

/**
 * Timu on one instance: the account in use's, or `instance` for another account's, open beside it.
 * `title` heads its list (Timu's name, or the server's among several); `onWaiting` hears what waits
 * there, for the column of servers.
 */
export function TimuScreen({
  session,
  instance = current(),
  title = t.timuTab,
  onWaiting,
  inset = 0,
}: {
  session: Session;
  instance?: Instance | null;
  title?: string;
  onWaiting?: (waiting: Waiting) => void;
  /** The width left free on the left for the column of servers, which a conversation covers. */
  inset?: number;
}) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: one instance for the screen's life.
  const load = useCallback(() => connectTimu(session, instance), [session]);
  const source = useLoad(load);
  if (source.error) {
    return (
      <View
        style={[
          styles.screen,
          { marginLeft: inset, alignItems: 'center', justifyContent: 'center', gap: 14, padding: 30 },
        ]}
      >
        <Icon name="message-circle" size={32} color={c.accentText} />
        <Text style={[styles.muted, { textAlign: 'center' }]}>{t.timuUnavailable}</Text>
        {/* Centred under the text: an action keeps to the start of its line otherwise. */}
        <View style={{ alignSelf: 'center' }}>
          <Action label={t.retry} onPress={source.retry} />
        </View>
      </View>
    );
  }
  if (!source.value) {
    return (
      <View style={{ flex: 1, marginLeft: inset }}>
        <Loading {...source} />
      </View>
    );
  }
  return (
    <CustomEmojiFeed source={source.value}>
      <Chat source={source.value} title={title} onWaiting={onWaiting} inset={inset} />
    </CustomEmojiFeed>
  );
}

/** How often the app says the person is around, and reads who else is. */
const PRESENCE_EVERY = 60_000;

/** Who is typing where: by conversation, each typer until when. */
type Typing = Record<string, Record<string, number>>;

function Chat({
  source,
  title,
  onWaiting,
  inset,
}: {
  source: TimuSource;
  title: string;
  onWaiting?: (waiting: Waiting) => void;
  inset: number;
}) {
  const [conversations, setConversations] = useState<Conversation[] | null>(null);
  const [unread, setUnread] = useState<Unread[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<Conversation | null>(null);
  // The open conversation swiped aside to the right, as Discord's: the list and the column of
  // servers show, and a swipe to the left brings it back.
  const [aside, setAside] = useState(false);
  // The open conversation is a page laid over the list and the column of servers: it slides in from
  // the right, follows the finger, and swiped aside it leaves, a swipe to the left on the list
  // bringing it back where it was.
  const { width } = useWindowDimensions();
  const x = useRef(new Animated.Value(width)).current;
  // Aside, it leaves the screen whole: the list scrolls with nothing left over it.
  const asideAt = width;
  const slide = (to: number, then?: () => void) =>
    Animated.timing(x, { toValue: to, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start(
      ({ finished }) => finished && then?.(),
    );
  const openConversation = (row: Conversation) => {
    setOpen(row);
    setAside(false);
    x.setValue(width);
    slide(0);
  };
  const goAside = () => {
    Keyboard.dismiss();
    setAside(true);
    slide(asideAt);
  };
  const bringBack = () => {
    setAside(false);
    slide(0);
  };
  const where = useRef({ open: false, aside: false, asideAt, goAside, bringBack });
  where.current = { open: !!open, aside, asideAt, goAside, bringBack };
  // Open, the conversation takes the whole screen, as Discord's; swiped aside, the bars come back.
  useFullScreen(!!open && !aside);
  const pan = useMemo(() => {
    // Across, not along a list: to the right over the conversation, to the left with it aside.
    const takes = (g: PanResponderGestureState) =>
      where.current.open &&
      Math.abs(g.dx) > 12 &&
      Math.abs(g.dx) > 2 * Math.abs(g.dy) &&
      (where.current.aside ? g.dx < 0 : g.dx > 0);
    const at = (g: PanResponderGestureState) =>
      Math.min(where.current.asideAt, Math.max(0, (where.current.aside ? where.current.asideAt : 0) + g.dx));
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_, g) => takes(g),
      onMoveShouldSetPanResponder: (_, g) => takes(g),
      onPanResponderMove: (_, g) => x.setValue(at(g)),
      onPanResponderRelease: (_, g) => {
        // A fling goes its way; otherwise, past a third of the screen.
        const out = g.vx > 0.3 || (g.vx > -0.3 && at(g) > where.current.asideAt / 3);
        (out ? where.current.goAside : where.current.bringBack)();
      },
      onPanResponderTerminate: () => (where.current.aside ? where.current.goAside : where.current.bringBack)(),
    });
  }, [x]);
  /** Bumped for a conversation when its messages changed: the one open reads them again. */
  const [changed, setChanged] = useState<Record<string, number>>({});
  const [typing, setTyping] = useState<Typing>({});
  /** Bumped for a conversation when its call started or ended. */
  const [callChanged, setCallChanged] = useState<Record<string, number>>({});
  const [ringing, setRinging] = useState<Ringing[]>([]);
  /** Calls answered or declined here: they no longer ring. */
  const [silenced, setSilenced] = useState<string[]>([]);
  const [calling, setCalling] = useState<{
    id: string;
    admission: Admission;
    conversation: Conversation;
    video: boolean;
  } | null>(null);
  const readCalls = useCallback(() => source.incomingCalls().then(setRinging, () => undefined), [source]);
  useEffect(() => {
    void readCalls();
    const timer = setInterval(() => void readCalls(), CALLS_EVERY);
    return () => clearInterval(timer);
  }, [readCalls]);
  const leaveCall = useCallback(() => setCalling(null), []);
  /** Starts the conversation's call, or joins the one on, and shows it. */
  const call = useCallback(
    async (conversation: Conversation, video: boolean, existing: string | null) => {
      const id = existing ?? (await source.startCall(conversation.id));
      const admission = await source.joinCall(conversation.id, id);
      setSilenced((all) => [...all, id]);
      setCalling({ id, admission, conversation, video });
    },
    [source],
  );

  const readList = useCallback(async () => {
    setBusy(true);
    try {
      const [list, counts] = await Promise.all([source.conversations(), source.unread()]);
      setConversations(list);
      setUnread(counts);
      setError('');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }, [source]);
  const readUnread = useCallback(() => source.unread().then(setUnread, () => undefined), [source]);
  // Who is around, read every minute; and, while the app is in front, saying the person is.
  const [presence, setPresence] = useState<Map<string, Presence>>(new Map());
  const [statusOpen, setStatusOpen] = useState(false);
  const readPresence = useCallback(
    () =>
      source.presence().then(
        (all) => setPresence(new Map(all.map((p) => [p.subject, p]))),
        () => undefined,
      ),
    [source],
  );
  useEffect(() => {
    const tick = () => {
      if (AppState.currentState === 'active') {
        source.seen().catch(() => undefined);
      }
      void readPresence();
    };
    tick();
    const timer = setInterval(tick, PRESENCE_EVERY);
    const sub = AppState.addEventListener('change', (state) => state === 'active' && tick());
    return () => {
      clearInterval(timer);
      sub.remove();
    };
  }, [source, readPresence]);
  useEffect(() => {
    void readList();
  }, [readList]);

  // What changes reaches every screen at once: the list, the unread counts, the conversation open.
  const handle = useRef<(event: TimuEvent) => void>(() => undefined);
  handle.current = (event) => {
    if (event.kind === 'typing') {
      if (event.parent_id || event.typer === source.me) {
        return;
      }
      setTyping((all) => {
        const here = { ...all[event.conversation_id] };
        if (event.active) {
          here[event.typer] = Date.now() + TYPING_FOR;
        } else {
          delete here[event.typer];
        }
        return { ...all, [event.conversation_id]: here };
      });
      return;
    }
    if (event.kind === 'call' || event.kind === 'resync') {
      void readCalls();
      const id = event.kind === 'resync' ? '*' : event.conversation_id;
      setCallChanged((all) => ({ ...all, [id]: (all[id] ?? 0) + 1 }));
      if (event.kind === 'call') {
        return;
      }
    }
    if (event.kind === 'resync' || event.kind === 'conversation') {
      void readList();
    } else {
      void readUnread();
    }
    if (event.kind === 'message' || event.kind === 'reaction' || event.kind === 'resync') {
      const id = event.kind === 'resync' ? '*' : event.conversation_id;
      setChanged((all) => ({ ...all, [id]: (all[id] ?? 0) + 1 }));
    }
  };
  useEffect(() => {
    let stop = source.watch((event) => handle.current(event));
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        stop();
        stop = source.watch((event) => handle.current(event));
        handle.current({ kind: 'resync' });
      } else if (state === 'background') {
        stop();
        stop = () => undefined;
      }
    });
    return () => {
      stop();
      sub.remove();
    };
  }, [source]);
  // Typing that was not told again ends.
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      setTyping((all) => {
        let gone = false;
        const next: Typing = {};
        for (const [room, typers] of Object.entries(all)) {
          next[room] = Object.fromEntries(Object.entries(typers).filter(([, until]) => until > now));
          gone ||= Object.keys(next[room]).length !== Object.keys(typers).length;
        }
        return gone ? next : all;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const unreadOf = (id: string) => unread.find((u) => u.conversation_id === id);
  // What waits here, as the list counts it: every mention, and the conversations heard with unread
  // messages (a muted one only for a mention).
  const told = useRef(onWaiting);
  told.current = onWaiting;
  useEffect(() => {
    const muted = new Set((conversations ?? []).filter((r) => r.muted).map((r) => r.id));
    told.current?.({
      count: unread.reduce((sum, u) => sum + u.mentions, 0),
      unread: unread.some((u) => u.unread > 0 && !muted.has(u.conversation_id)),
    });
  }, [conversations, unread]);
  const sections = useMemo(() => {
    const list = conversations ?? [];
    const byTitle = (a: Conversation, b: Conversation) => source.titleOf(a).localeCompare(source.titleOf(b));
    return [
      { title: t.channels, rows: list.filter((r) => r.name).sort(byTitle) },
      { title: t.directMessages, rows: list.filter((r) => !r.name).sort(byTitle) },
    ];
  }, [conversations, source]);

  const ring = ringing.find((r) => !silenced.includes(r.id) && r.expires_at_ms > Date.now() && r.id !== calling?.id);
  const overlays = (
    <>
      {ring && (
        <IncomingCall
          caller={source.personOf(ring.caller).name}
          email={source.personOf(ring.caller).username}
          answer={() => {
            const conversation = conversations?.find((r) => r.id === ring.conversation_id) ?? {
              id: ring.conversation_id,
              name: null,
              visibility: 'private' as const,
              owner_subject: null,
              description: '',
              archived: false,
              posting: 'everyone' as const,
              members: [source.me, ring.caller],
              managers: [],
            };
            setSilenced((all) => [...all, ring.id]);
            call(conversation, false, ring.id).catch((e) => setError(errorText(e)));
          }}
          decline={() => {
            setSilenced((all) => [...all, ring.id]);
            source.dismissCall(ring.id).catch(() => undefined);
          }}
        />
      )}
      {calling && (
        <CallScreen
          admission={calling.admission}
          title={source.titleOf(calling.conversation)}
          peer={(() => {
            const other = source.personOf(calling.conversation.members.find((m) => m !== source.me) ?? source.me);
            return { name: other.name, email: other.username };
          })()}
          video={calling.video}
          nameOf={(who) => source.personOf(who).name}
          leave={leaveCall}
        />
      )}
    </>
  );

  if (statusOpen) {
    return (
      <StatusScreen
        source={source}
        current={presence.get(source.me)}
        back={() => setStatusOpen(false)}
        changed={() => void readPresence()}
      />
    );
  }
  // The conversation open as the list now has it: renamed, archived, or gone once left or deleted.
  const shown = open && (conversations?.find((c) => c.id === open.id) ?? (conversations ? null : open));
  if (open && !shown) {
    setOpen(null);
  }
  return (
    <View style={{ flex: 1 }} pointerEvents="box-none" {...pan.panHandlers}>
      {overlays}
      <View style={[styles.screen, { marginLeft: inset }]}>
        {/* Timu's own mark, as on the web and the sign-in page: a landscape at sunrise. */}
        <View style={styles.cover}>
          <Image
            accessible={false}
            source={require('../../public/timu-sunrise.png')}
            style={{ position: 'absolute', right: -10, top: -14, width: 180, height: 180 }}
          />
          <Text accessibilityRole="header" numberOfLines={1} style={[styles.title, { marginRight: 110 }]}>
            {title}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setStatusOpen(true)}
            style={({ pressed }) => [styles.myStatus, pressed && { opacity: 0.7 }]}
          >
            <Text numberOfLines={1} style={{ color: c.skyInk, opacity: 0.75, fontSize: 14 }}>
              {(() => {
                const mine = presence.get(source.me)?.status;
                return mine ? `${mine.emoji} ${mine.text}`.trim() : t.statusSet;
              })()}
            </Text>
          </Pressable>
        </View>
        {!conversations ? (
          <Loading error={error} retry={() => void readList()} />
        ) : (
          <ScrollView
            contentContainerStyle={{ paddingBottom: 40 }}
            refreshControl={<RefreshControl refreshing={busy} onRefresh={() => void readList()} tintColor={c.accent} />}
          >
            {!!error && <Text style={[styles.muted, { color: c.danger, paddingHorizontal: 20 }]}>{error}</Text>}
            {conversations.length === 0 && (
              <Text style={[styles.muted, { textAlign: 'center', padding: 40 }]}>{t.noConversations}</Text>
            )}
            {sections.map(
              (section) =>
                section.rows.length > 0 && (
                  <View key={section.title} style={{ paddingTop: 14 }}>
                    <Text accessibilityRole="header" style={styles.section}>
                      {section.title}
                    </Text>
                    {section.rows.map((row) => (
                      <Row
                        key={row.id}
                        conversation={row}
                        title={source.titleOf(row)}
                        peer={row.name ? null : (row.members.find((id) => id !== source.me) ?? source.me)}
                        presence={presence}
                        email={(id) => source.personOf(id).username}
                        // A muted conversation counts only what names the person.
                        unread={row.muted && !unreadOf(row.id)?.mentions ? undefined : unreadOf(row.id)}
                        typing={Object.keys(typing[row.id] ?? {}).map((id) => source.personOf(id).name)}
                        onPress={() => openConversation(row)}
                      />
                    ))}
                  </View>
                ),
            )}
          </ScrollView>
        )}
      </View>
      {open && shown && (
        <Animated.View style={[StyleSheet.absoluteFill, styles.page, { transform: [{ translateX: x }] }]}>
          <ConversationView
            source={source}
            conversation={shown}
            changedChannel={() => void readList()}
            peerStatus={(() => {
              const peer = shown.name ? null : shown.members.find((id) => id !== source.me);
              return peer ? presence.get(peer) : undefined;
            })()}
            unreadAtOpen={unreadOf(open.id)?.unread ?? 0}
            changed={(changed[open.id] ?? 0) + (changed['*'] ?? 0)}
            typers={Object.keys(typing[open.id] ?? {})}
            back={() =>
              slide(width, () => {
                setOpen(null);
                void readUnread();
              })
            }
            read={readUnread}
            callChanged={(callChanged[open.id] ?? 0) + (callChanged['*'] ?? 0)}
            call={(video, existing) => call(open, video, existing)}
            inCall={calling?.conversation.id === open.id}
          />
        </Animated.View>
      )}
    </View>
  );
}

function Row({
  conversation,
  title,
  peer,
  email,
  unread,
  typing,
  onPress,
  presence,
}: {
  conversation: Conversation;
  /** Who is around, and their statuses. */
  presence: Map<string, Presence>;
  title: string;
  /** Of a direct conversation, the other person. */
  peer: string | null;
  email: (id: string) => string;
  unread: Unread | undefined;
  /** Who is typing there. */
  typing: string[];
  onPress: () => void;
}) {
  const count = unread?.unread ?? 0;
  const mentions = unread?.mentions ?? 0;
  const label = [title, count ? t.unreadLabel(count) : ''].filter(Boolean).join(', ');
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [
        styles.row,
        conversation.muted && { opacity: 0.6 },
        pressed && { backgroundColor: c.fill },
      ]}
    >
      {peer ? (
        <View style={{ transform: [{ scale: 0.8 }], margin: -4 }}>
          <Avatar name={title} address={email(peer)} />
          {presence.has(peer) && (
            <View
              accessible
              accessibilityLabel={presence.get(peer)?.active ? t.presenceActive : t.presenceAway}
              style={[styles.dot, presence.get(peer)?.active && styles.dotActive]}
            />
          )}
        </View>
      ) : (
        <View style={styles.channelIcon}>
          <Icon name={conversation.visibility === 'private' ? 'lock' : 'hash'} size={16} color={c.soft} />
        </View>
      )}
      <View style={{ flex: 1 }}>
        <Text numberOfLines={1} style={[styles.rowTitle, count > 0 && { fontWeight: '700', color: c.ink }]}>
          {title}
          {peer && presence.get(peer)?.status ? ` ${presence.get(peer)?.status?.emoji}` : ''}
        </Text>
        {typing.length > 0 && (
          <Text numberOfLines={1} style={[styles.muted, { fontSize: 13, color: c.accentText }]}>
            {typing.length > 1 ? t.typingMany : t.typingOne(typing[0])}
          </Text>
        )}
      </View>
      {mentions > 0 && (
        <View style={[styles.badge, { backgroundColor: c.danger }]}>
          <Text style={styles.badgeText}>@</Text>
        </View>
      )}
      {count > 0 && (
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{count > 99 ? '99+' : count}</Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = themed(() => ({
  screen: { flex: 1, backgroundColor: c.canvas },
  page: {
    backgroundColor: c.canvas,
    shadowColor: '#000',
    shadowOpacity: 0.35,
    shadowRadius: 12,
    shadowOffset: { width: -4, height: 0 },
    elevation: 16,
  },
  dot: {
    position: 'absolute',
    right: -1,
    bottom: -1,
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: c.canvas,
    backgroundColor: c.faint,
  },
  dotActive: { backgroundColor: '#2f9e62' },
  // Under the title, in the cover's ink: it once lay over the title, and faded into the sky.
  myStatus: { alignSelf: 'flex-start', maxWidth: '70%', marginTop: 2 },
  cover: {
    height: 112,
    justifyContent: 'flex-end',
    paddingHorizontal: 20,
    paddingBottom: 10,
    overflow: 'hidden',
    backgroundColor: c.sky,
  },
  title: { fontSize: 32, lineHeight: 36, fontWeight: '800', letterSpacing: -2, color: c.skyInk },
  section: {
    paddingHorizontal: 20,
    paddingBottom: 6,
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    color: c.muted,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 52, paddingHorizontal: 20 },
  rowTitle: { fontSize: 16, color: c.soft },
  channelIcon: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.fill,
  },
  badge: {
    minWidth: 22,
    height: 22,
    paddingHorizontal: 6,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.accent,
  },
  badgeText: { color: c.onAccent, fontSize: 12, fontWeight: '700' },
  muted: { fontSize: 14, lineHeight: 20, color: c.muted },
}));
