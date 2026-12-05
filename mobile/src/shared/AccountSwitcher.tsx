import { createContext, useContext, useState } from 'react';
import { Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { t } from '../i18n';
import type { SavedAccount } from './accounts';
import { instanceHost } from './instance';
import { c } from './theme';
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

/** The server an account is on, as shown: its host, or none on the web and in Expo Go. */
export const serverOf = (a: SavedAccount) => (a.instance ? instanceHost(a.instance) : '');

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
          <Avatar name={current.name} address={current.email} />
        </View>
      </Pressable>
      {open && <AccountSheet accounts={accounts} close={() => setOpen(false)} />}
    </>
  );
}

function AccountSheet({ accounts, close }: { accounts: Accounts; close: () => void }) {
  const { current, list } = accounts;
  const others = list.filter((a) => a.id !== current?.id);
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
                <Avatar name={current.name} address={current.email} />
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
                accessibilityLabel={t.switchToAccount(a.name || a.email)}
                onPress={then(() => accounts.switchTo(a.id))}
                style={({ pressed }) => [styles.row, pressed && styles.pressed]}
              >
                <Avatar name={a.name} address={a.email} />
                <View style={{ flex: 1 }}>
                  <Text numberOfLines={1} style={styles.rowName}>
                    {a.name || a.email}
                  </Text>
                  <Text numberOfLines={1} style={styles.email}>
                    {[a.email, serverOf(a)].filter(Boolean).join(' · ')}
                  </Text>
                </View>
              </Pressable>
            ))}
            <Pressable
              accessibilityRole="button"
              onPress={then(accounts.add)}
              style={({ pressed }) => [styles.row, pressed && styles.pressed]}
            >
              <View style={styles.roundIcon}>
                <Icon name="user-plus" size={18} color={c.accent} />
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

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(25,18,42,0.38)', justifyContent: 'flex-end' },
  sheet: {
    width: '100%',
    maxWidth: 620,
    alignSelf: 'center',
    paddingBottom: 24,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    backgroundColor: c.canvas,
  },
  handle: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, backgroundColor: '#d6d2de', marginTop: 10 },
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
  pressed: { backgroundColor: '#f1eff5' },
});
