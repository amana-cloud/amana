import { StyleSheet } from 'react-native';
import { violet } from '../shared/ui';
import type { Calendar } from './types';

/**
 * The calendar's look: a soft off-white canvas, near-black ink, hairline grey grids, soft tints of
 * each calendar's colour for its events, and Amana's violet kept for today, the day chosen and the
 * main action.
 */
export const c = {
  canvas: '#f7f6f9',
  card: '#ffffff',
  ink: '#1d1a26',
  soft: '#4a4558',
  muted: '#8a8597',
  faint: '#b9b5c2',
  line: '#ebe9ef',
  accent: violet,
  accentSoft: '#ece6fa',
  now: '#e5484d',
  danger: '#a32d43',
};

/** The colour a calendar's events are drawn in: its own, or the app's. */
export const colorOf = (calendar: Calendar | undefined) => calendar?.color || violet;

/** Height of an hour in the time grids. */
export const HOUR = 56;

export const cs = StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.canvas },
  header: { paddingHorizontal: 18, paddingTop: 10, paddingBottom: 8, gap: 10, backgroundColor: c.canvas },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  title: { fontSize: 24, lineHeight: 30, fontWeight: '700', letterSpacing: -0.6, color: c.ink },
  overline: { fontSize: 12, fontWeight: '700', letterSpacing: 1, textTransform: 'uppercase', color: c.accent },
  segment: { flexDirection: 'row', backgroundColor: '#ecebf0', borderRadius: 12, padding: 3 },
  segmentItem: { flex: 1, minHeight: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 9 },
  segmentActive: {
    backgroundColor: c.card,
    shadowColor: '#1d1a26',
    shadowOpacity: 0.08,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  segmentText: { fontSize: 14, fontWeight: '600', color: c.muted },
  segmentTextActive: { color: c.ink },
  weekday: { fontSize: 11, fontWeight: '600', letterSpacing: 0.5, textTransform: 'uppercase', color: c.muted },
  tabular: { fontVariant: ['tabular-nums'] },
  hour: { fontSize: 11, color: c.muted, fontVariant: ['tabular-nums'] },
  todayBadge: {
    minWidth: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.accent,
  },
  eventCard: {
    flexDirection: 'row',
    backgroundColor: c.card,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: c.line,
    overflow: 'hidden',
    shadowColor: '#1d1a26',
    shadowOpacity: 0.05,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 1,
  },
  cardTitle: { fontSize: 16, lineHeight: 21, fontWeight: '700', color: c.ink },
  cardMeta: { fontSize: 13, lineHeight: 18, color: c.soft },
  fab: {
    position: 'absolute',
    right: 18,
    bottom: 18,
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: c.accent,
    shadowColor: '#2c1d5c',
    shadowOpacity: 0.3,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 6,
  },
});
