import React, { useState, useCallback, useRef } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity,
  SafeAreaView, ActivityIndicator, Animated,
} from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { COLORS, SPACING, FONTS, RADIUS } from '../src/constants/theme';
import { getProfile } from '../src/utils/storage';
import { getTodayDayName } from '../src/data/programData';
import { programApi } from '../src/utils/api';

// ── Palette ───────────────────────────────────────────────────────────────────
const TEAL    = '#4DCEA6';
const BLUE    = '#5B9CF5';
const AMBER   = '#F5A623';
const SUCCESS = '#4CAF50';

// ── Types ─────────────────────────────────────────────────────────────────────
type WeekStatus = 'completed' | 'current' | 'upcoming';
type SessionKey = 'me_upper' | 'me_lower' | 'de_upper' | 'de_lower';

interface BlockWeek {
  weekNum: number;          // global plan week number
  isDeload?: boolean;
  sessions: { label: string; type: SessionKey }[];
}

interface BlockData {
  blockName: string;
  phaseName: string;
  blockNum: number;         // 1-based across the whole plan
  totalBlocks: number;
  startWeek: number;
  endWeek: number;
  blockGoal: string;
  expectedAdaptation: string;
  progressionLogic: string;
  riskAreas: string[];
  keyExercises: string[];
  weeks: BlockWeek[];
}

const SESSION_COLORS: Record<SessionKey, { text: string; bg: string }> = {
  me_upper: { text: COLORS.sessions.me_upper.text, bg: COLORS.sessions.me_upper.bg },
  me_lower: { text: COLORS.sessions.me_lower.text, bg: COLORS.sessions.me_lower.bg },
  de_upper: { text: COLORS.sessions.de_upper.text, bg: COLORS.sessions.de_upper.bg },
  de_lower: { text: COLORS.sessions.de_lower.text, bg: COLORS.sessions.de_lower.bg },
};

// Map a plan sessionType string onto one of the four pill colour groups.
function sessionTypeKey(t: string): SessionKey {
  const l = (t || '').toLowerCase();
  const isSpeed = l.includes('speed') || l.includes('dynamic');
  if (l.includes('lower')) return isSpeed ? 'de_lower' : 'me_lower';
  if (l.includes('upper')) return isSpeed ? 'de_upper' : 'me_upper';
  return 'me_upper';
}

/**
 * Walk the REAL plan (phases → blocks → weeks) and pull out the block that
 * contains currentWeek, along with its metadata. Everything shown on this
 * screen comes from here — no sample data.
 */
function extractCurrentBlock(plan: any, currentWeek: number): BlockData | null {
  const phases = plan?.phases;
  if (!Array.isArray(phases) || phases.length === 0) return null;
  let total = 0;
  let found: BlockData | null = null;
  for (const ph of phases) {
    for (const blk of (ph.blocks || [])) {
      total += 1;
      const weeks = (blk.weeks || []);
      const weekNums = weeks
        .map((w: any) => Number(w.weekNumber))
        .filter((n: number) => Number.isFinite(n) && n > 0);
      if (weekNums.length === 0) continue;
      const start = Math.min(...weekNums);
      const end   = Math.max(...weekNums);
      if (!found && currentWeek >= start && currentWeek <= end) {
        found = {
          blockName: blk.blockName || ph.phaseName || 'Current Block',
          phaseName: ph.phaseName || '',
          blockNum: total,                // corrected after full walk
          totalBlocks: 0,                 // filled after full walk
          startWeek: start,
          endWeek: end,
          blockGoal: blk.blockGoal || ph.goal || '',
          expectedAdaptation: ph.expectedAdaptation || '',
          progressionLogic: blk.progressionLogic || '',
          riskAreas: Array.isArray(blk.riskAreas) ? blk.riskAreas.filter(Boolean) : [],
          keyExercises: Array.isArray(blk.keyExercises) ? blk.keyExercises.filter(Boolean) : [],
          weeks: weeks.map((w: any) => ({
            weekNum: Number(w.weekNumber) || 0,
            isDeload: !!w.isDeload,
            sessions: (w.sessions || []).map((sess: any) => ({
              label: sess.sessionType || 'Session',
              type: sessionTypeKey(sess.sessionType),
            })),
          })).filter((w: BlockWeek) => w.weekNum > 0),
        };
      }
    }
  }
  if (!found) return null;
  found.totalBlocks = total;
  return found;
}

// ── Helper ─────────────────────────────────────────────────────────────────────
function getWeekStatus(blockWeekNum: number, currentWeek: number): WeekStatus {
  if (blockWeekNum < currentWeek) return 'completed';
  if (blockWeekNum === currentWeek) return 'current';
  return 'upcoming';
}

// ── WeekRow ────────────────────────────────────────────────────────────────────
function WeekRow({ week, status, todayIndex, isLast }: {
  week: BlockWeek; status: WeekStatus; todayIndex: number; isLast: boolean;
}) {
  return (
    <View style={[wr.row, !isLast && wr.rowHasLine]}>
      {/* Left column — circle + vertical line */}
      <View style={wr.leftCol}>
        <View style={[
          wr.circle,
          status === 'completed' && wr.circleCompleted,
          status === 'current'   && wr.circleCurrent,
          status === 'upcoming'  && wr.circleUpcoming,
        ]}>
          {status === 'completed'
            ? <MaterialCommunityIcons name="check" size={13} color="#FFF" />
            : <Text style={[wr.circleNum, status === 'upcoming' && { color: COLORS.text.muted }]}>
                {week.weekNum}
              </Text>
          }
        </View>
        {!isLast && <View style={[wr.connLine, status === 'completed' && wr.connLineDone]} />}
      </View>

      {/* Right column — content */}
      <View style={wr.rightCol}>
        {/* Week label + status badge */}
        <View style={wr.weekTop}>
          <Text style={[wr.weekLabel, status === 'upcoming' && { color: COLORS.text.muted }]}>
            WEEK {week.weekNum}{week.isDeload ? '  ·  DELOAD' : ''}
          </Text>
          {status === 'current' && (
            <View style={wr.currBadge}>
              <View style={wr.currDot} />
              <Text style={wr.currBadgeText}>CURRENT</Text>
            </View>
          )}
          {status === 'completed' && (
            <Text style={wr.doneLabel}>Done</Text>
          )}
        </View>

        {/* Session pills */}
        <View style={wr.pillsRow}>
          {week.sessions.map((sess, i) => {
            const isToday  = status === 'current' && i === todayIndex;
            const sc       = SESSION_COLORS[sess.type];
            return (
              <View key={i} style={[
                wr.pill,
                { backgroundColor: sc.bg, borderColor: isToday ? sc.text : sc.text + '40' },
                status === 'upcoming' && wr.pillMuted,
                isToday && wr.pillToday,
              ]}>
                {isToday && <View style={[wr.pillDot, { backgroundColor: sc.text }]} />}
                <Text style={[wr.pillText, { color: sc.text }, status === 'upcoming' && { opacity: 0.5 }]}>
                  {sess.label}
                </Text>
              </View>
            );
          })}
        </View>

        {status === 'upcoming' && (
          <Text style={wr.upcomingNote}>Not started</Text>
        )}
      </View>
    </View>
  );
}
const wr = StyleSheet.create({
  row:           { flexDirection: 'row', marginBottom: 0 },
  rowHasLine:    {},
  leftCol:       { width: 38, alignItems: 'center' },
  circle:        { width: 30, height: 30, borderRadius: 15, borderWidth: 2, justifyContent: 'center', alignItems: 'center', flexShrink: 0 },
  circleCompleted: { backgroundColor: SUCCESS, borderColor: SUCCESS },
  circleCurrent:   { backgroundColor: COLORS.accent + '22', borderColor: COLORS.accent },
  circleUpcoming:  { backgroundColor: COLORS.surfaceHighlight, borderColor: COLORS.border },
  circleNum:     { fontSize: 12, fontWeight: FONTS.weights.heavy, color: COLORS.accent },
  connLine:      { width: 2, flex: 1, minHeight: 20, backgroundColor: COLORS.border + '70', marginTop: 2 },
  connLineDone:  { backgroundColor: SUCCESS + '60' },
  rightCol:      { flex: 1, paddingLeft: SPACING.sm, paddingBottom: SPACING.lg },
  weekTop:       { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginBottom: SPACING.sm },
  weekLabel:     { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, letterSpacing: 1.2 },
  currBadge:     { flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: COLORS.accent + '22', paddingHorizontal: 7, paddingVertical: 2, borderRadius: RADIUS.full },
  currDot:       { width: 5, height: 5, borderRadius: 2.5, backgroundColor: COLORS.accent },
  currBadgeText: { fontSize: 9, color: COLORS.accent, fontWeight: FONTS.weights.heavy, letterSpacing: 0.5 },
  doneLabel:     { fontSize: 10, color: TEAL, fontWeight: FONTS.weights.semibold },
  pillsRow:      { flexDirection: 'row', flexWrap: 'wrap', gap: 5, marginBottom: 6 },
  pill:          { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, paddingVertical: 4, borderRadius: RADIUS.md, borderWidth: 1 },
  pillMuted:     { opacity: 0.4 },
  pillToday:     { borderWidth: 1.5 },
  pillDot:       { width: 5, height: 5, borderRadius: 2.5 },
  pillText:      { fontSize: 10, fontWeight: FONTS.weights.heavy },
  statsRow:      { flexDirection: 'row', alignItems: 'center', gap: 5 },
  statsText:     { fontSize: FONTS.sizes.xs, color: TEAL, fontWeight: FONTS.weights.semibold },
  upcomingNote:  { fontSize: 10, color: COLORS.text.muted, fontStyle: 'italic' },
});

// ── KeyExerciseRow ─────────────────────────────────────────────────────────────
// Names come from the plan's block.keyExercises. No invented trend data: until
// real per-exercise trend tracking exists, the row shows the name + role only.
function KeyExerciseRow({ name, isLast }: { name: string; isLast: boolean }) {
  return (
    <View style={[kx.row, !isLast && kx.rowBorder]}>
      <View style={kx.info}>
        <Text style={kx.name}>{name}</Text>
        <Text style={kx.detail}>Primary movement this block</Text>
      </View>
      <View style={kx.trendCol}>
        <MaterialCommunityIcons name="dumbbell" size={18} color={COLORS.text.muted} />
      </View>
    </View>
  );
}
const kx = StyleSheet.create({
  row:       { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', paddingVertical: SPACING.md, gap: SPACING.sm },
  rowBorder: { borderBottomWidth: 1, borderBottomColor: COLORS.border },
  info:      { flex: 1 },
  name:      { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, marginBottom: 3 },
  detail:    { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, lineHeight: 15, marginBottom: 6 },
  roleBadge: { alignSelf: 'flex-start', paddingHorizontal: 7, paddingVertical: 3, borderRadius: RADIUS.full },
  roleText:  { fontSize: 9, fontWeight: FONTS.weights.heavy, letterSpacing: 0.5 },
  trendCol:  { alignItems: 'flex-end', gap: 3, paddingTop: 2, minWidth: 40 },
  trendNote: { fontSize: 9, fontWeight: FONTS.weights.semibold, textAlign: 'right', lineHeight: 13 },
});

// ── Animated Section wrapper ───────────────────────────────────────────────────
function AnimSection({ anim, children, style }: {
  anim: { opacity: Animated.Value; y: Animated.Value };
  children: React.ReactNode;
  style?: object;
}) {
  return (
    <Animated.View style={[style, { opacity: anim.opacity, transform: [{ translateY: anim.y }] }]}>
      {children}
    </Animated.View>
  );
}

// ── Main Screen ────────────────────────────────────────────────────────────────
const NUM_SECTIONS = 6;

export default function CurrentBlockScreen() {
  const router = useRouter();
  const [currentWeek, setCurrentWeek]   = useState(1);
  const [block, setBlock]               = useState<BlockData | null>(null);
  const [preferredDays, setPreferredDays] = useState<string[]>([]);
  const [loading, setLoading]           = useState(true);

  // Animations — one per section
  const anims = useRef(
    Array.from({ length: NUM_SECTIONS }, () => ({
      opacity: new Animated.Value(0),
      y:       new Animated.Value(20),
    }))
  ).current;

  useFocusEffect(useCallback(() => {
    // Reset
    anims.forEach(a => { a.opacity.setValue(0); a.y.setValue(20); });

    (async () => {
      const prof = await getProfile();
      const w    = prof?.currentWeek ?? 1;
      setCurrentWeek(w);
      setPreferredDays(((prof as any)?.preferredDays as string[]) || []);
      try {
        const plan = await programApi.getYearPlan();
        setBlock(extractCurrentBlock(plan, w));
      } catch {
        setBlock(null);
      }
      setLoading(false);

      // Stagger sections in
      Animated.stagger(
        90,
        anims.map(a =>
          Animated.parallel([
            Animated.timing(a.opacity, { toValue: 1, duration: 400, useNativeDriver: true }),
            Animated.timing(a.y,       { toValue: 0, duration: 350, useNativeDriver: true }),
          ])
        )
      ).start();
    })();
  }, []));

  if (loading) {
    return <View style={s.loading}><ActivityIndicator color={COLORS.accent} size="large" /></View>;
  }

  if (!block) {
    return (
      <SafeAreaView style={s.safe}>
        <View style={s.headerRow}>
          <TouchableOpacity onPress={() => router.back()} style={s.backBtn} activeOpacity={0.75}>
            <MaterialCommunityIcons name="arrow-left" size={22} color={COLORS.text.secondary} />
          </TouchableOpacity>
          <Text style={s.headerLabel}>CURRENT BLOCK</Text>
          <View style={{ width: 40 }} />
        </View>
        <View style={[s.loading, { backgroundColor: 'transparent' }]}>
          <MaterialCommunityIcons name="calendar-blank-outline" size={40} color={COLORS.text.muted} />
          <Text style={{ color: COLORS.text.secondary, marginTop: SPACING.md, textAlign: 'center', paddingHorizontal: SPACING.xl }}>
            No active program block found. Build a program to see your current block here.
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  // Derived — all from the real plan
  const totalWeeks  = Math.max(1, block.endWeek - block.startWeek + 1);
  const weekInBlock = Math.min(totalWeeks, Math.max(1, currentWeek - block.startWeek + 1));
  const progressPct = Math.min(100, Math.round((weekInBlock / totalWeeks) * 100));
  const todayName   = getTodayDayName();
  // Which of this week's sessions is today? Sessions map onto the athlete's
  // preferred training days in order.
  const todayIndex  = preferredDays.map(d => d.toLowerCase()).indexOf((todayName || '').toLowerCase());

  return (
    <SafeAreaView style={s.safe}>
      <ScrollView
        style={s.scroll}
        contentContainerStyle={s.scrollContent}
        showsVerticalScrollIndicator={false}
      >

        {/* ── SECTION 0: Header ── */}
        <AnimSection anim={anims[0]}>
          {/* Back button row */}
          <View style={s.headerRow}>
            <TouchableOpacity onPress={() => router.back()} style={s.backBtn} activeOpacity={0.75}>
              <MaterialCommunityIcons name="arrow-left" size={22} color={COLORS.text.secondary} />
            </TouchableOpacity>
            <Text style={s.headerLabel}>CURRENT BLOCK</Text>
            <View style={{ width: 40 }} />
          </View>

          {/* Block title */}
          <View style={s.titleArea}>
            <Text style={s.blockTitle}>{block.blockName}</Text>

            {/* Meta chips */}
            <View style={s.chipsRow}>
              <View style={s.chip}>
                <Text style={s.chipText}>Block {block.blockNum} of {block.totalBlocks}</Text>
              </View>
              <View style={s.chip}>
                <Text style={s.chipText}>Weeks {block.startWeek}–{block.endWeek}</Text>
              </View>
              <View style={[s.chip, s.chipActive]}>
                <View style={s.chipActiveDot} />
                <Text style={[s.chipText, s.chipActiveText]}>Week {weekInBlock} Active</Text>
              </View>
            </View>

            {/* Block progress bar */}
            <View style={s.progressLabelRow}>
              <Text style={s.progressLabel}>Block progress</Text>
              <Text style={s.progressPct}>{progressPct}%</Text>
            </View>
            <View style={s.progressTrack}>
              <View style={[s.progressFill, { width: `${progressPct}%` as any }]} />
            </View>
          </View>
        </AnimSection>

        {/* ── SECTION 1: Block Goal Card ── */}
        {(block.blockGoal || block.expectedAdaptation) ? (
          <AnimSection anim={anims[1]} style={s.card}>
            <View style={s.cardHeaderRow}>
              <View style={s.cardIconWrap}>
                <MaterialCommunityIcons name="target" size={18} color={COLORS.accent} />
              </View>
              <Text style={s.cardTitle}>Block Goal</Text>
            </View>
            {block.blockGoal ? <Text style={s.cardBody}>{block.blockGoal}</Text> : null}
            {block.expectedAdaptation ? (
              <View style={s.adaptRow}>
                <Text style={s.adaptLabel}>EXPECTED ADAPTATION</Text>
                <Text style={s.adaptBody}>{block.expectedAdaptation}</Text>
              </View>
            ) : null}
          </AnimSection>
        ) : <AnimSection anim={anims[1]}><View /></AnimSection>}

        {/* ── SECTION 2: Weekly Structure ── */}
        <AnimSection anim={anims[2]}>
          <View style={s.sectionHeaderRow}>
            <MaterialCommunityIcons name="calendar-week" size={16} color={COLORS.text.muted} />
            <Text style={s.sectionTitle}>Weekly Structure</Text>
          </View>

          <View style={s.card}>
            {block.weeks.map((week, i) => {
              const status = getWeekStatus(week.weekNum, currentWeek);
              return (
                <WeekRow
                  key={week.weekNum}
                  week={week}
                  status={status}
                  todayIndex={todayIndex}
                  isLast={i === block.weeks.length - 1}
                />
              );
            })}
          </View>
        </AnimSection>

        {/* ── SECTION 3: Key Exercises ── */}
        {block.keyExercises.length > 0 ? (
          <AnimSection anim={anims[3]}>
            <View style={s.sectionHeaderRow}>
              <MaterialCommunityIcons name="dumbbell" size={16} color={COLORS.text.muted} />
              <Text style={s.sectionTitle}>Key Exercises This Block</Text>
            </View>

            <View style={s.card}>
              {block.keyExercises.map((name, i) => (
                <KeyExerciseRow
                  key={name}
                  name={name}
                  isLast={i === block.keyExercises.length - 1}
                />
              ))}
            </View>
          </AnimSection>
        ) : <AnimSection anim={anims[3]}><View /></AnimSection>}

        {/* ── SECTION 4: Progression Logic ── */}
        {block.progressionLogic ? (
          <AnimSection anim={anims[4]} style={s.card}>
            <View style={s.cardHeaderRow}>
              <View style={[s.cardIconWrap, { backgroundColor: BLUE + '22' }]}>
                <MaterialCommunityIcons name="chart-timeline-variant" size={18} color={BLUE} />
              </View>
              <Text style={s.cardTitle}>How This Block Progresses</Text>
            </View>
            <Text style={s.cardBody}>{block.progressionLogic}</Text>
          </AnimSection>
        ) : <AnimSection anim={anims[4]}><View /></AnimSection>}

        {/* ── SECTION 5: Risk Areas ── */}
        {block.riskAreas.length > 0 ? (
          <AnimSection anim={anims[5]} style={s.card}>
            <View style={s.cardHeaderRow}>
              <View style={[s.cardIconWrap, { backgroundColor: AMBER + '22' }]}>
                <MaterialCommunityIcons name="eye-outline" size={18} color={AMBER} />
              </View>
              <Text style={s.cardTitle}>What I'm Watching</Text>
            </View>

            {block.riskAreas.map((item, i) => (
              <View key={i} style={[s.riskRow, i < block.riskAreas.length - 1 && s.riskRowBorder]}>
                <View style={s.riskDot} />
                <Text style={s.riskText}>{item}</Text>
              </View>
            ))}
          </AnimSection>
        ) : <AnimSection anim={anims[5]}><View /></AnimSection>}

        {/* ── CTA SECTION ── */}
        <View style={s.ctaSection}>
          <TouchableOpacity
            style={s.ctaBtn}
            onPress={() => router.push('/(tabs)/today')}
            activeOpacity={0.85}
          >
            <MaterialCommunityIcons name="play-circle" size={20} color={COLORS.primary} />
            <Text style={s.ctaBtnText}>Start Today's Session</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={s.roadmapLink}
            onPress={() => router.push('/roadmap')}
            activeOpacity={0.7}
          >
            <Text style={s.roadmapLinkText}>View Full Roadmap</Text>
            <MaterialCommunityIcons name="arrow-right" size={14} color={COLORS.accent} />
          </TouchableOpacity>
        </View>

        <View style={{ height: SPACING.xl }} />
      </ScrollView>
    </SafeAreaView>
  );
}

// ── Styles ─────────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  safe:         { flex: 1, backgroundColor: COLORS.background },
  loading:      { flex: 1, backgroundColor: COLORS.background, justifyContent: 'center', alignItems: 'center' },
  scroll:       { flex: 1 },
  scrollContent:{ paddingBottom: SPACING.xl },

  // Header
  headerRow:    { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: SPACING.lg, paddingTop: SPACING.xl, marginBottom: SPACING.md },
  backBtn:      { width: 40, height: 40, borderRadius: 20, backgroundColor: COLORS.surface, justifyContent: 'center', alignItems: 'center' },
  headerLabel:  { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.accent, letterSpacing: 2 },

  // Title area
  titleArea:    { paddingHorizontal: SPACING.lg, paddingBottom: SPACING.lg },
  blockTitle:   { fontSize: 24, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, lineHeight: 31, marginBottom: SPACING.md },

  // Chips
  chipsRow:        { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm, marginBottom: SPACING.md },
  chip:            { paddingHorizontal: 10, paddingVertical: 5, borderRadius: RADIUS.full, backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border },
  chipActive:      { backgroundColor: COLORS.accent + '20', borderColor: COLORS.accent },
  chipActiveDot:   { width: 6, height: 6, borderRadius: 3, backgroundColor: COLORS.accent, marginRight: 4 },
  chipText:        { fontSize: FONTS.sizes.xs, color: COLORS.text.secondary, fontWeight: FONTS.weights.semibold },
  chipActiveText:  { color: COLORS.accent },

  // Progress bar
  progressLabelRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  progressLabel:    { fontSize: FONTS.sizes.xs, color: COLORS.text.muted },
  progressPct:      { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.accent },
  progressTrack:    { height: 5, backgroundColor: COLORS.surfaceHighlight, borderRadius: 2.5, overflow: 'hidden' },
  progressFill:     { height: 5, backgroundColor: COLORS.accent, borderRadius: 2.5 },

  // Card (generic dark card)
  card: {
    marginHorizontal: SPACING.lg,
    marginBottom: SPACING.md,
    backgroundColor: COLORS.surface,
    borderRadius: RADIUS.xl,
    padding: SPACING.lg,
    borderWidth: 1,
    borderColor: COLORS.border,
  },

  // Card header row
  cardHeaderRow:  { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginBottom: SPACING.md },
  cardIconWrap:   { width: 34, height: 34, borderRadius: RADIUS.md, backgroundColor: COLORS.accent + '22', justifyContent: 'center', alignItems: 'center' },
  cardTitle:      { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary },
  cardBody:       { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, lineHeight: 21 },

  // Adaptation row inside goal card
  adaptRow:   { marginTop: SPACING.md, paddingTop: SPACING.md, borderTopWidth: 1, borderTopColor: COLORS.border },
  adaptLabel: { fontSize: 9, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, letterSpacing: 1.5, marginBottom: SPACING.sm },
  adaptBody:  { fontSize: FONTS.sizes.sm, color: TEAL, lineHeight: 19, fontStyle: 'italic' },

  // Section header
  sectionHeaderRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, paddingHorizontal: SPACING.lg, marginBottom: SPACING.sm, marginTop: SPACING.sm },
  sectionTitle:     { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.heavy, color: COLORS.text.secondary, letterSpacing: 0.5 },

  // Risk rows
  riskRow:       { flexDirection: 'row', alignItems: 'flex-start', gap: SPACING.sm, paddingVertical: SPACING.sm },
  riskRowBorder: { borderBottomWidth: 1, borderBottomColor: COLORS.border },
  riskDot:       { width: 8, height: 8, borderRadius: 4, backgroundColor: AMBER, marginTop: 5, flexShrink: 0 },
  riskText:      { flex: 1, fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, lineHeight: 20 },

  // CTA section
  ctaSection:    { paddingHorizontal: SPACING.lg, paddingTop: SPACING.sm },
  ctaBtn:        {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    backgroundColor: COLORS.accent, borderRadius: RADIUS.lg,
    paddingVertical: 15, gap: SPACING.sm, marginBottom: SPACING.md,
    shadowColor: COLORS.accent, shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35, shadowRadius: 12, elevation: 6,
  },
  ctaBtnText:    { color: COLORS.primary, fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, letterSpacing: 0.5 },
  roadmapLink:   { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, paddingVertical: SPACING.sm },
  roadmapLinkText:{ fontSize: FONTS.sizes.sm, color: COLORS.accent, fontWeight: FONTS.weights.semibold },
});
