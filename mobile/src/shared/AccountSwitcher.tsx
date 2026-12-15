import { createContext, useContext, useEffect, useState } from 'react';
import { Image, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { plural, t } from '../i18n';
import type { SavedAccount } from './accounts';
import { instanceHost } from './instance';
import { peek, type Waiting } from './peek';
import { servingHost } from './relay';
import { c, themed } from './theme';
import { Avatar, Icon } from './ui';

/** What the account switcher shows and does: the accounts of this device, the one in use first. */
export interface Accounts {
  list: SavedAccount[];
  current: SavedAccount | null;
  switchTo: (id: string) => void;
  add: () => void;
  signOut: () => void;
  /** Removes an account from this device: signing out of it when it is the one in use. */
  remove: (id: string) => void;
  /** Opens the settings of the account in use. */
  manage: () => void;
}

const Context = createContext<Accounts | null>(null);
export const AccountsProvider = Context.Provider;
/** The accounts of this device, for the screens that show or manage them. */
export const useAccounts = () => useContext(Context);

/**
 * The server an account is on, as shown: the name its administrators gave it, else its host, or
 * the host serving the app (the web app's, Metro's in Expo Go) when it has none of its own.
 */
export const serverOf = (a: SavedAccount) => a.serverName || (a.instance ? instanceHost(a.instance) : servingHost());

/** Whether the accounts of this device are on more than one server: each face then tells its own. */
export const onSeveralServers = (list: SavedAccount[]) => new Set(list.map((a) => a.instance?.origin ?? '')).size > 1;

/**
 * An account's face: its initials, and, when `server` is set, its server's logo or initial at the
 * corner, as the desktop app's rail tells its instances apart.
 */
export function AccountFace({ account, server }: { account: SavedAccount; server?: boolean }) {
  return (
    <View>
      <Avatar name={account.name} address={account.email} />
      {server && <ServerBadge account={account} />}
    </View>
  );
}

function ServerBadge({ account }: { account: SavedAccount }) {
  const [broken, setBroken] = useState(false);
  const label = serverOf(account) || '?';
  const key = account.instance?.origin ?? label;
  const hash = Array.from(key).reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 7);
  const [backgroundColor, color] = c.avatars[hash % c.avatars.length];
  return (
    <View style={[styles.badge, { backgroundColor }]}>
      {account.serverLogo && !broken ? (
        <Image
          accessible={false}
          source={{ uri: account.serverLogo }}
          onError={() => setBroken(true)}
          style={styles.badgeLogo}
        />
      ) : (
        <Text style={{ color, fontSize: 10, fontWeight: '800' }}>{label[0].toUpperCase()}</Text>
      )}
    </View>
  );
}

/**
 * The account in use, as its face at the top right of each app, as in Google's: a tap opens the
 * accounts of this device, to switch, add one, or sign out.
 */
export function AccountButton({ size = 34 }: { size?: number }) {
  const accounts = useContext(Context);
  const [open, setOpen] = useState(false);
  if (!accounts?.current) {
    return null;
  }
  const { current } = accounts;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t.accountsOf(current.name || current.email)}
        onPress={() => setOpen(true)}
        hitSlop={6}
        style={({ pressed }) => [
          { width: size, height: size, alignItems: 'center', justifyContent: 'center' },
          pressed && { opacity: 0.7 },
        ]}
      >
        <View style={{ transform: [{ scale: size / 41 }] }}>
          <AccountFace account={current} server={onSeveralServers(accounts.list)} />
        </View>
      </Pressable>
      {open && <AccountSheet accounts={accounts} close={() => setOpen(false)} />}
    </>
  );
}

function AccountSheet({ accounts, close }: { accounts: Accounts; close: () => void }) {
  const { current, list } = accounts;
  const others = list.filter((a) => a.id !== current?.id);
  const several = onSeveralServers(list);
  // What waits on the other accounts, read with their kept sessions each time the sheet opens.
  const [waiting, setWaiting] = useState<Record<string, Waiting | null>>({});
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, as the sheet opens.
  useEffect(() => {
    let open = true;
    for (const a of others) {
      void peek(a).then((w) => open && setWaiting((all) => ({ ...all, [a.id]: w })));
    }
    return () => {
      open = false;
    };
  }, []);
  const then = (action: () => void) => () => {
    close();
    action();
  };
  return (
    <Modal visible transparent animationType="fade" onRequestClose={close}>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={close} />
        <View accessibilityViewIsModal style={styles.sheet}>
          <View style={styles.handle} />
          {current && (
            <View style={styles.current}>
              <View style={{ transform: [{ scale: 1.35 }], margin: 8 }}>
                <AccountFace account={current} server={several} />
              </View>
              <Text numberOfLines={1} style={styles.name}>
                {current.name || current.email}
              </Text>
              <Text numberOfLines={1} style={styles.email}>
                {current.email}
              </Text>
              {!!serverOf(current) && (
                <Text numberOfLines={1} style={styles.server}>
                  {serverOf(current)}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                onPress={then(accounts.manage)}
                style={({ pressed }) => [styles.manage, pressed && { opacity: 0.7 }]}
              >
                <Text style={styles.manageText}>{t.manageAccount}</Text>
              </Pressable>
            </View>
          )}
          <View style={styles.list}>
            {others.map((a) => (
              <Pressable
                key={a.id}
                accessibilityRole="button"
                accessibilityLabel={[t.switchToAccount(a.name || a.email), waitingText(waiting[a.id])]
                  .filter(Boolean)
                  .join(', ')}
                onPress={then(() => accounts.switchTo(a.id))}
                style={({ pressed }) => [styles.row, pressed && styles.pressed]}
              >
                <AccountFace account={a} server={several} />
                <View style={{ flex: 1 }}>
                  <Text numberOfLines={1} style={styles.rowName}>
                    {a.name || a.email}
                  </Text>
                  <Text numberOfLines={1} style={styles.email}>
                    {[a.email, serverOf(a)].filter(Boolean).join(' · ')}
                  </Text>
                </View>
                <WaitingMark waiting={waiting[a.id]} />
              </Pressable>
            ))}
            <Pressable
              accessibilityRole="button"
              onPress={then(accounts.add)}
              style={({ pressed }) => [styles.row, pressed && styles.pressed]}
            >
              <View style={styles.roundIcon}>
                <Icon name="user-plus" size={18} color={c.accentText} />
              </View>
              <Text style={styles.rowName}>{t.addAccount}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={then(accounts.signOut)}
              style={({ pressed }) => [styles.row, pressed && styles.pressed]}
            >
              <View style={styles.roundIcon}>
                <Icon name="log-out" size={18} color={c.danger} />
              </View>
              <Text style={[styles.rowName, { color: c.danger }]}>{t.signOutAccount}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/** What waits on an account, said to a screen reader. */
const waitingText = (w: Waiting | null | undefined) =>
  w?.count ? plural(w.count, t.unreadCount) : w?.unread ? t.accountUnread : '';

/** Beside an account, as Gmail shows it: how much waits there, or a dot for unread Timu messages. */
function WaitingMark({ waiting }: { waiting: Waiting | null | undefined }) {
  if (waiting?.count) {
    return <Text style={styles.count}>{waiting.count > 99 ? '99+' : waiting.count}</Text>;
  }
  return waiting?.unread ? <View style={styles.dot} /> : null;
}

const styles = themed(() => ({
  backdrop: { flex: 1, backgroundColor: c.backdrop, justifyContent: 'flex-end' },
  sheet: {
    width: '100%',
    maxWidth: 620,
    alignSelf: 'center',
    paddingBottom: 24,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    backgroundColor: c.canvas,
  },
  handle: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: c.edge, marginTop: 10 },
  current: {
    alignItems: 'center',
    gap: 2,
    margin: 14,
    marginBottom: 8,
    paddingVertical: 18,
    paddingHorizontal: 16,
    borderRadius: 22,
    backgroundColor: c.card,
  },
  name: { fontSize: 19, fontWeight: '700', color: c.ink, marginTop: 6 },
  email: { fontSize: 14, color: c.muted },
  server: { fontSize: 12, color: c.faint, marginTop: 2 },
  manage: {
    marginTop: 12,
    paddingHorizontal: 18,
    paddingVertical: 9,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: c.line,
  },
  manageText: { fontSize: 15, fontWeight: '600', color: c.ink },
  list: { marginHorizontal: 14, borderRadius: 22, backgroundColor: c.card, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, minHeight: 60, paddingHorizontal: 16 },
  rowName: { fontSize: 16, color: c.ink, fontWeight: '600' },
  roundIcon: {
    width: 41,
    height: 41,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.accentSoft,
  },
  pressed: { backgroundColor: c.fill },
  count: { fontSize: 13, fontWeight: '700', color: c.accentText },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: c.accentText, marginRight: 4 },
  badge: {
    position: 'absolute',
    right: -4,
    bottom: -4,
    width: 20,
    height: 20,
    borderRadius: 7,
    borderWidth: 2,
    borderColor: c.canvas,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  badgeLogo: { width: 16, height: 16, borderRadius: 5, backgroundColor: c.canvas },
}));
