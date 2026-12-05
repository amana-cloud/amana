import { useEffect } from 'react';
import { Modal, Pressable, StyleSheet, Text, Vibration, View } from 'react-native';
import { t } from '../../i18n';
import { Avatar, Icon, type IconName } from '../../shared/ui';

/** A ring, then a pause: the phone vibrates as it rings. */
const RING = [0, 700, 1100];

/** A call ringing for the person, over whatever they are doing: answered, or declined. */
export function IncomingCall({
  caller,
  email,
  answer,
  decline,
}: {
  caller: string;
  email: string;
  answer: () => void;
  decline: () => void;
}) {
  useEffect(() => {
    try {
      Vibration.vibrate(RING, true);
    } catch {
      // No vibrator (a computer): it rings in silence.
    }
    return () => Vibration.cancel();
  }, []);
  return (
    <Modal visible transparent animationType="fade" onRequestClose={decline}>
      <View style={styles.backdrop}>
        <View accessibilityViewIsModal accessibilityLiveRegion="assertive" style={styles.card}>
          <Avatar name={caller} address={email} />
          <View style={{ flex: 1 }}>
            <Text numberOfLines={1} style={styles.caller}>
              {caller}
            </Text>
            <Text style={styles.what}>{t.callIncoming}</Text>
          </View>
          <Round icon="phone-off" label={t.callDecline} color="#e5484d" onPress={decline} />
          <Round icon="phone" label={t.callAnswer} color="#2f9e62" onPress={answer} />
        </View>
      </View>
    </Modal>
  );
}

function Round({ icon, label, color, onPress }: { icon: IconName; label: string; color: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => [styles.round, { backgroundColor: color }, pressed && { opacity: 0.7 }]}
    >
      <Icon name={icon} size={22} color="#fff" />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, paddingTop: 40, paddingHorizontal: 12, backgroundColor: 'rgba(16,19,23,0.25)' },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 14,
    borderRadius: 24,
    backgroundColor: '#1d2026',
    shadowColor: '#000',
    shadowOpacity: 0.3,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 12,
  },
  caller: { color: '#fff', fontSize: 17, fontWeight: '700' },
  what: { color: '#c9cdd4', fontSize: 14 },
  round: { width: 48, height: 48, borderRadius: 24, alignItems: 'center', justifyContent: 'center' },
});
