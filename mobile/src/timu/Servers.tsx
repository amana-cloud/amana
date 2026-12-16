import { useEffect, useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { plural, t } from '../i18n';
import { serverOf, useAccounts } from '../shared/AccountSwitcher';
import type { SavedAccount } from '../shared/accounts';
import { keptSession, type Session } from '../shared/auth';
import { Shown } from '../shared/fullScreen';
import type { Waiting } from '../shared/peek';
import { c, themed } from '../shared/theme';
import { Icon } from '../shared/ui';
import { TimuScreen } from './Timu';

/**
 * Timu on every account of the device at once, as Discord keeps its servers: a column of the
 * instances on the left, each open and listening beside the others, so that the person talks on
 * several without switching accounts, and a call rings from any of them. The account in use's comes
 * first, with the session open; the others with the sessions kept for them. An account whose server
 * is known not to offer Timu has no place there.
 */
export function TimuServers({ session }: { session: Session }) {
  const accounts = useAccounts();
  const current = accounts?.current ?? null;
  const others = (accounts?.list ?? []).filter((a) => a.id !== current?.id && a.modules?.includes('timu') !== false);
  // The other accounts' kept sessions; null for one that has none (signed out there).
  const [kept, setKept] = useState<Record<string, Session | null>>({});
  const ids = others.map((a) => a.id).join();
  // biome-ignore lint/correctness/useExhaustiveDependencies: read again when the accounts change.
  useEffect(() => {
    let live = true;
    for (const a of others) {
      void keptSession(a.id).then((s) => live && setKept((all) => ({ ...all, [a.id]: s })));
    }
    return () => {
      live = false;
    };
  }, [ids]);
  const offers = (a: SavedAccount | null) => a?.modules?.includes('timu') !== false;
  const servers: { account: SavedAccount | null; session: Session }[] = [
    ...(offers(current) ? [{ account: current, session }] : []),
    ...others.flatMap((a) => (kept[a.id] ? [{ account: a, session: kept[a.id] as Session }] : [])),
  ];
  const [shown, setShown] = useState(current?.id ?? 'main');
  const [waiting, setWaiting] = useState<Record<string, Waiting>>({});
  const idOf = (a: SavedAccount | null) => a?.id ?? 'main';
  const visible = servers.some((s) => idOf(s.account) === shown) ? shown : idOf(servers[0]?.account ?? current);
  const several = servers.length > 1;
  return (
    // The column lies under the servers' pages, which leave it free on their left until a
    // conversation is laid over the whole width.
    <View style={{ flex: 1 }}>
      <ScrollView
        accessibilityRole="tablist"
        style={styles.rail}
        contentContainerStyle={{ alignItems: 'center', gap: 10, paddingVertical: 12 }}
      >
        {servers.map(({ account }) => {
          const id = idOf(account);
          return (
            <Server
              key={id}
              account={account}
              active={id === visible}
              waiting={id === visible ? undefined : waiting[id]}
              onPress={() => setShown(id)}
            />
          );
        })}
        {accounts && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t.addServer}
            onPress={accounts.add}
            style={({ pressed }) => [styles.icon, styles.add, pressed && { opacity: 0.7 }]}
          >
            <Icon name="plus" size={22} color={c.accentText} />
          </Pressable>
        )}
      </ScrollView>
      <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
        {servers.map(({ account, session: open }) => {
          const id = idOf(account);
          return (
            <View key={id} pointerEvents="box-none" style={[{ flex: 1 }, id !== visible && { display: 'none' }]}>
              <Shown shown={id === visible}>
                <TimuScreen
                  session={open}
                  instance={account?.instance ?? null}
                  // Named by its server among several, or when it is another account's than the one in use.
                  title={
                    account && (several || account.id !== current?.id) ? serverOf(account) || t.timuTab : t.timuTab
                  }
                  inset={RAIL}
                  onWaiting={(w) =>
                    setWaiting((all) =>
                      all[id]?.count === w.count && all[id]?.unread === w.unread ? all : { ...all, [id]: w },
                    )
                  }
                />
              </Shown>
            </View>
          );
        })}
      </View>
    </View>
  );
}

/**
 * An instance in the column, as Discord draws a server: its logo or initials, rounder when shown,
 * a mark on its left for unread messages or the one shown, its mentions counted at its corner.
 */
function Server({
  account,
  active,
  waiting,
  onPress,
}: {
  account: SavedAccount | null;
  active: boolean;
  waiting: Waiting | undefined;
  onPress: () => void;
}) {
  const [broken, setBroken] = useState(false);
  const name = (account && serverOf(account)) || t.timuTab;
  // Its words' first letters, as Discord's; an address of digits alone, a server's mark instead.
  const words = name.split(/[\s.:-]+/).filter((w) => /\p{L}/u.test(w));
  const initials = words
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();
  const said = [
    name,
    waiting?.count ? plural(waiting.count, t.mentionsCount) : waiting?.unread ? t.accountUnread : '',
  ].filter(Boolean);
  return (
    <View style={styles.slot}>
      {(active || waiting?.unread || !!waiting?.count) && <View style={[styles.pill, active && styles.pillActive]} />}
      <Pressable
        accessibilityRole="tab"
        accessibilityState={{ selected: active }}
        aria-selected={active}
        accessibilityLabel={said.join(', ')}
        onPress={onPress}
        style={({ pressed }) => [styles.icon, active && styles.iconActive, pressed && { opacity: 0.8 }]}
      >
        {account?.serverLogo && !broken ? (
          <Image
            accessible={false}
            source={{ uri: account.serverLogo }}
            onError={() => setBroken(true)}
            style={{ width: '100%', height: '100%' }}
          />
        ) : initials ? (
          <Text style={[styles.initials, active && { color: c.onAccent }]}>{initials}</Text>
        ) : (
          <Icon name="server" size={20} color={active ? c.onAccent : c.ink} />
        )}
      </Pressable>
      {!!waiting?.count && (
        <View style={styles.mentions}>
          <Text style={styles.mentionsText}>{waiting.count > 99 ? '99+' : waiting.count}</Text>
        </View>
      )}
    </View>
  );
}

/** The column's width, which the servers' lists leave free. */
const RAIL = 72;

const styles = themed(() => ({
  rail: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: RAIL,
    backgroundColor: c.card,
    borderRightWidth: 1,
    borderRightColor: c.line,
  },
  slot: { width: 72, alignItems: 'center', justifyContent: 'center' },
  icon: {
    width: 48,
    height: 48,
    borderRadius: 24,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.fill,
  },
  iconActive: { borderRadius: 16, backgroundColor: c.accent },
  add: { borderWidth: 1, borderColor: c.line, backgroundColor: 'transparent' },
  initials: { fontSize: 16, fontWeight: '700', color: c.ink },
  pill: {
    position: 'absolute',
    left: 0,
    width: 4,
    height: 8,
    borderTopRightRadius: 4,
    borderBottomRightRadius: 4,
    backgroundColor: c.ink,
  },
  pillActive: { height: 36 },
  mentions: {
    position: 'absolute',
    right: 8,
    bottom: -2,
    minWidth: 20,
    height: 20,
    paddingHorizontal: 5,
    borderRadius: 10,
    borderWidth: 3,
    borderColor: c.card,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.danger,
  },
  mentionsText: { color: '#fff', fontSize: 11, fontWeight: '800' },
}));
