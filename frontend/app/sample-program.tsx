/**
 * sample-program.tsx — the free tier's zero-cost taste of the paid product.
 *
 * A LOOK-ONLY preview: the first week of an example imported program plus a
 * short coach exchange, rendered from static data (no AI call, ever). Free
 * users can't start it, log against it, or save it — the only action is
 * "Do this with your own program", which opens the paywall ($0.99 week).
 */
import React from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { COLORS, SPACING, FONTS, RADIUS } from '../src/constants/theme';

const GOLD = COLORS.accent;

const SAMPLE_DAYS: Array<{
  day: string; title: string; focus: string;
  exercises: Array<[string, string]>;
}> = [
  {
    day: 'MON', title: 'Heavy Lower', focus: 'Squat strength',
    exercises: [
      ['Back Squat', '5 × 3 @ 82.5%'],
      ['Romanian Deadlift', '4 × 6'],
      ['Walking Lunge', '3 × 10 / leg'],
      ['Standing Calf Raise', '3 × 12'],
      ['Hanging Knee Raise', '3 × 12'],
    ],
  },
  {
    day: 'TUE', title: 'Heavy Upper', focus: 'Bench strength',
    exercises: [
      ['Bench Press', '5 × 3 @ 80%'],
      ['Weighted Pull-Up', '4 × 5'],
      ['Overhead Press', '3 × 8'],
      ['Barbell Row', '3 × 10'],
      ['Face Pull', '3 × 15'],
    ],
  },
  {
    day: 'THU', title: 'Speed Lower', focus: 'Deadlift + explosiveness',
    exercises: [
      ['Deadlift', '6 × 2 @ 70%, fast'],
      ['Front Squat', '3 × 5'],
      ['Box Jump', '4 × 3'],
      ['Back Extension', '3 × 12'],
      ['Plank', '3 × 45s'],
    ],
  },
  {
    day: 'FRI', title: 'Volume Upper', focus: 'Pressing volume',
    exercises: [
      ['Close-Grip Bench', '4 × 8'],
      ['Incline DB Press', '3 × 10'],
      ['Lat Pulldown', '4 × 10'],
      ['DB Lateral Raise', '3 × 15'],
      ['Triceps Pushdown', '3 × 12'],
    ],
  },
];

const SAMPLE_CHAT: Array<{ role: 'user' | 'coach'; text: string }> = [
  { role: 'user', text: "Squats felt heavy today and my lower back is tight. Should I change Thursday?" },
  { role: 'coach', text: "Good call checking in. Your last three lower sessions trended RPE 8+, so Thursday's deadlifts drop to 65% and we swap back extensions for bird-dogs. Tightness after volume weeks is normal — if it's still there Thursday morning, tell me at your readiness check and I'll adjust again." },
  { role: 'user', text: 'Can you move Friday to Saturday this week?' },
  { role: 'coach', text: "Done — Friday's upper session is now Saturday, and next week is back to normal. Recovery between Thursday and Saturday actually works in your favor here." },
];

export default function SampleProgramScreen() {
  const router = useRouter();
  return (
    <SafeAreaView style={s.safe} edges={['top']}>
      <ScrollView contentContainerStyle={s.scroll}>
        <View style={s.headerRow}>
          <TouchableOpacity testID="sample-back" onPress={() => (router.canGoBack() ? router.back() : router.replace('/(tabs)' as any))} style={s.backBtn}>
            <MaterialCommunityIcons name="arrow-left" size={24} color={COLORS.text.secondary} />
          </TouchableOpacity>
          <View style={s.sampleBadge}><Text style={s.sampleBadgeText}>SAMPLE — PREVIEW ONLY</Text></View>
        </View>

        <Text style={s.title}>What an import looks like</Text>
        <Text style={s.subtitle}>
          This is week 1 of a real coach's spreadsheet after The Program read it —
          every set, load and day mapped automatically. Yours would look like
          this, built from your own file and your own numbers.
        </Text>

        {SAMPLE_DAYS.map((d) => (
          <View key={d.day} style={s.dayCard}>
            <View style={s.dayHeader}>
              <View style={s.dayChip}><Text style={s.dayChipText}>{d.day}</Text></View>
              <View style={{ flex: 1 }}>
                <Text style={s.dayTitle}>{d.title}</Text>
                <Text style={s.dayFocus}>{d.focus}</Text>
              </View>
            </View>
            {d.exercises.map(([name, scheme]) => (
              <View key={name} style={s.exRow}>
                <Text style={s.exName}>{name}</Text>
                <Text style={s.exScheme}>{scheme}</Text>
              </View>
            ))}
          </View>
        ))}

        <Text style={s.chatHeading}>…and your coach knows the whole plan</Text>
        {SAMPLE_CHAT.map((m, i) => (
          <View key={i} style={[s.bubble, m.role === 'user' ? s.bubbleUser : s.bubbleCoach]}>
            <Text style={m.role === 'user' ? s.bubbleUserText : s.bubbleCoachText}>{m.text}</Text>
          </View>
        ))}

        <TouchableOpacity
          testID="sample-cta"
          style={s.cta}
          onPress={() => router.push({ pathname: '/paywall' as any, params: { group: 'import' } })}
          activeOpacity={0.85}
        >
          <Text style={s.ctaText}>DO THIS WITH YOUR OWN PROGRAM</Text>
        </TouchableOpacity>
        <Text style={s.ctaNote}>First month $0.99 · your file, your numbers, your coach</Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: COLORS.background },
  scroll: { padding: 20, paddingBottom: 48 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 },
  backBtn: { padding: 4 },
  sampleBadge: { backgroundColor: 'rgba(201,168,76,0.14)', borderRadius: 7, paddingHorizontal: 10, paddingVertical: 5 },
  sampleBadgeText: { color: GOLD, fontSize: 10, fontWeight: '800', letterSpacing: 1.1 },
  title: { color: COLORS.text.primary, fontSize: FONTS.sizes.xl, fontWeight: FONTS.weights.heavy },
  subtitle: { color: COLORS.text.secondary, fontSize: FONTS.sizes.sm, lineHeight: 20, marginTop: 8, marginBottom: 18 },
  dayCard: {
    backgroundColor: COLORS.surface, borderRadius: RADIUS.lg, borderWidth: 1,
    borderColor: COLORS.border, padding: 14, marginBottom: 12,
  },
  dayHeader: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 10 },
  dayChip: { backgroundColor: 'rgba(201,168,76,0.12)', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
  dayChipText: { color: GOLD, fontSize: 11, fontWeight: '800', letterSpacing: 0.8 },
  dayTitle: { color: COLORS.text.primary, fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold },
  dayFocus: { color: COLORS.text.muted, fontSize: FONTS.sizes.xs, marginTop: 1 },
  exRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 5 },
  exName: { color: COLORS.text.secondary, fontSize: FONTS.sizes.sm, flex: 1, paddingRight: 8 },
  exScheme: { color: COLORS.text.primary, fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold },
  chatHeading: {
    color: COLORS.text.primary, fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold,
    marginTop: 14, marginBottom: 10,
  },
  bubble: { borderRadius: RADIUS.lg, padding: 12, marginBottom: 8, maxWidth: '88%' },
  bubbleUser: { alignSelf: 'flex-end', backgroundColor: 'rgba(201,168,76,0.16)' },
  bubbleCoach: { alignSelf: 'flex-start', backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border },
  bubbleUserText: { color: COLORS.text.primary, fontSize: FONTS.sizes.sm, lineHeight: 19 },
  bubbleCoachText: { color: COLORS.text.secondary, fontSize: FONTS.sizes.sm, lineHeight: 19 },
  cta: { backgroundColor: GOLD, borderRadius: RADIUS.lg, paddingVertical: 16, alignItems: 'center', marginTop: 18 },
  ctaText: { color: '#000', fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.heavy, letterSpacing: 1 },
  ctaNote: { color: COLORS.text.muted, fontSize: FONTS.sizes.xs, textAlign: 'center', marginTop: 8 },
});
