import { useEffect, useRef } from 'react';
import { Animated, Modal, Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { plural, t } from '../i18n';
import { c } from '../shared/theme';
import { Icon, type IconName } from '../shared/ui';

/** An entry of the menu: a list of the mailbox, or another mailbox. */
export interface DrawerItem {
  key: string;
  name: string;
  icon: IconName;
  /** A label's own colour, for its icon. */
  color?: string;
  /** Unread messages, shown at the end. */
  count?: number;
}

export interface DrawerSection {
  title?: string;
  items: DrawerItem[];
}

/**
 * The mail's menu, from the left as in Gmail and Proton Mail: the inbox and its categories, the
 * folders, the labels, and the person's other mailboxes; the list shown marked.
 */
export function Drawer({
  open,
  close,
  heading,
  subheading,
  sections,
  active,
  choose,
}: {
  open: boolean;
  close: () => void;
  heading: string;
  subheading: string;
  sections: DrawerSection[];
  active: string;
  choose: (key: string) => void;
}) {
  const { width } = useWindowDimensions();
  const panel = Math.min(320, width * 0.84);
  const x = useRef(new Animated.Value(-panel)).current;
  useEffect(() => {
    if (open) {
      x.setValue(-panel);
      Animated.timing(x, { toValue: 0, duration: 220, useNativeDriver: false }).start();
    }
  }, [open, panel, x]);
  return (
    <Modal visible={open} transparent animationType="fade" onRequestClose={close}>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={close} />
        <Animated.View
          accessibilityViewIsModal
          style={[styles.panel, { width: panel, transform: [{ translateX: x }] }]}
        >
          <ScrollView contentContainerStyle={{ paddingBottom: 24 }}>
            <View style={styles.head}>
              <Text style={styles.heading}>{heading}</Text>
              <Text numberOfLines={1} style={styles.subheading}>
                {subheading}
              </Text>
            </View>
            {sections.map((section, i) => (
              <View key={section.title ?? i} style={i > 0 && styles.divided}>
                {section.title && (
                  <Text accessibilityRole="header" style={styles.section}>
                    {section.title}
                  </Text>
                )}
                {section.items.map((item) => {
                  const on = item.key === active;
                  return (
                    <Pressable
                      key={item.key}
                      accessibilityRole="button"
                      accessibilityState={{ selected: on }}
                      accessibilityLabel={[item.name, item.count ? plural(item.count, t.unreadCount) : '']
                        .filter(Boolean)
                        .join(', ')}
                      onPress={() => {
                        choose(item.key);
                        close();
                      }}
                      style={({ pressed }) => [styles.item, on && styles.itemOn, pressed && !on && styles.pressed]}
                    >
                      <Icon name={item.icon} size={20} color={on ? c.accent : (item.color ?? c.soft)} />
                      <Text numberOfLines={1} style={[styles.name, on && styles.nameOn]}>
                        {item.name}
                      </Text>
                      {!!item.count && <Text style={[styles.count, on && styles.nameOn]}>{item.count}</Text>}
                    </Pressable>
                  );
                })}
              </View>
            ))}
          </ScrollView>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(25,18,42,0.38)' },
  panel: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    backgroundColor: c.card,
    borderTopRightRadius: 20,
    borderBottomRightRadius: 20,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 16,
    elevation: 16,
  },
  head: { paddingHorizontal: 24, paddingTop: 22, paddingBottom: 14, gap: 2 },
  heading: { fontSize: 22, fontWeight: '800', letterSpacing: -0.6, color: c.ink },
  subheading: { fontSize: 14, color: c.muted },
  divided: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: c.line, marginTop: 8, paddingTop: 8 },
  section: {
    paddingHorizontal: 24,
    paddingTop: 8,
    paddingBottom: 6,
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.8,
    textTransform: 'uppercase',
    color: c.muted,
  },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 18,
    minHeight: 48,
    marginHorizontal: 10,
    paddingHorizontal: 14,
    borderRadius: 24,
  },
  itemOn: { backgroundColor: c.accentSoft },
  pressed: { backgroundColor: '#f1eff5' },
  name: { flex: 1, fontSize: 15, color: c.ink },
  nameOn: { color: c.accent, fontWeight: '700' },
  count: { fontSize: 13, color: c.soft, fontVariant: ['tabular-nums'] },
});
