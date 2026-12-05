import { c, themed } from '../shared/theme';
import type { Calendar } from './types';

export { c } from '../shared/theme';

/** The colour a calendar's events are drawn in: its own, or the app's. */
export const colorOf = (calendar: Calendar | undefined) => calendar?.color || c.accent;

/** Height of an hour in the time grids. */
export const HOUR = 56;

export const cs = themed(() => ({
  screen: { flex: 1, backgroundColor: c.canvas },
  header: { paddingHorizontal: 18, paddingTop: 10, paddingBottom: 8, gap: 10, backgroundColor: c.canvas },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  title: { fontSize: 24, lineHeight: 30, fontWeight: '700', letterSpacing: -0.6, color: c.ink },
  overline: { fontSize: 12, fontWeight: '700', letterSpacing: 1, textTransform: 'uppercase', color: c.accentText },
  segment: { flexDirection: 'row', backgroundColor: c.fill, borderRadius: 12, padding: 3 },
  segmentItem: { flex: 1, minHeight: 46, alignItems: 'center', justifyContent: 'center', gap: 2, borderRadius: 10 },
  segmentActive: {
    backgroundColor: c.card,
    shadowColor: c.shadow,
    shadowOpacity: 0.08,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  segmentText: { fontSize: 12, fontWeight: '600', color: c.muted },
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
    borderRadius: 22,
    overflow: 'hidden',
  },
  cardTitle: { fontSize: 17, lineHeight: 22, fontWeight: '700', letterSpacing: -0.2, color: c.ink },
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
    shadowColor: c.shadow,
    shadowOpacity: 0.3,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 6,
  },
}));
