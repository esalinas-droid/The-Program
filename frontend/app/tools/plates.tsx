/**
 * plates.tsx — Plate Loader
 * Tap the plates you put on each side of the bar; the tool adds them up.
 */

import { useState } from 'react';
import { View, Text, StyleSheet, ScrollView, TextInput, TouchableOpacity, SafeAreaView } from 'react-native';
import { useRouter } from 'expo-router';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { COLORS, SPACING, FONTS, RADIUS } from '../../src/constants/theme';
import { lbsToKg, kgToLbs } from '../../src/utils/calculations';

type Unit = 'lbs' | 'kg';

const BARS: Array<{ id: string; label: string; lbs: number; kg: number }> = [
  { id: 'standard', label: 'Standard', lbs: 45, kg: 20 },
  { id: 'ssb',      label: 'SSB',      lbs: 65, kg: 29 },
  { id: 'cambered', label: 'Cambered', lbs: 55, kg: 25 },
  { id: 'trap',     label: 'Trap',     lbs: 60, kg: 27 },
  { id: 'swiss',    label: 'Swiss',    lbs: 40, kg: 18 },
  { id: 'custom',   label: 'Custom',   lbs: 0,  kg: 0 },
];

const PLATES: Record<Unit, number[]> = {
  lbs: [45, 35, 25, 10, 5, 2.5],
  kg:  [25, 20, 15, 10, 5, 2.5, 1.25],
};

const PLATE_COLORS: Record<Unit, Record<string, string>> = {
  lbs: { '45': '#E53935', '35': '#F57C00', '25': '#1E88E5', '10': '#ECEFF1', '5': '#388E3C', '2.5': '#FDD835' },
  kg:  { '25': '#E53935', '20': '#1E88E5', '15': '#FDD835', '10': '#388E3C', '5': '#ECEFF1', '2.5': '#E53935', '1.25': '#B0BEC5' },
};

const fmt = (n: number) => {
  const r = Math.round(n * 100) / 100;
  return Number.isInteger(r) ? String(r) : String(r);
};

export default function PlateLoaderScreen() {
  const router = useRouter();
  const [unit, setUnit] = useState<Unit>('lbs');
  const [barId, setBarId] = useState('standard');
  const [customBar, setCustomBar] = useState('');
  const [counts, setCounts] = useState<Record<string, number>>({});

  const bar = BARS.find(b => b.id === barId) ?? BARS[0];
  const barWeight = barId === 'custom' ? (parseFloat(customBar) || 0) : (unit === 'kg' ? bar.kg : bar.lbs);

  const perSide = PLATES[unit].reduce((sum, p) => sum + p * (counts[String(p)] || 0), 0);
  const total = Math.round((barWeight + perSide * 2) * 100) / 100;
  const otherUnitTotal = unit === 'lbs' ? lbsToKg(total) : kgToLbs(total);
  const plateCount = Object.values(counts).reduce((a, b) => a + b, 0);

  const switchUnit = (u: Unit) => {
    if (u === unit) return;
    setUnit(u);
    setCounts({});
    setCustomBar('');
    setTarget('');
    setTargetNote(null);
  };

  const addPlate = (p: number) => {
    const k = String(p);
    setCounts(c => ({ ...c, [k]: (c[k] || 0) + 1 }));
  };

  const removePlate = (p: number) => {
    const k = String(p);
    setCounts(c => {
      const n = (c[k] || 0) - 1;
      const next = { ...c };
      if (n <= 0) delete next[k];
      else next[k] = n;
      return next;
    });
  };

  // ── Target weight → plates ──────────────────────────────────────────────────
  // Type the weight you want and the loader picks the plates per side
  // (greedy, biggest first). Editing plates by hand afterwards still works.
  const [target, setTarget] = useState('');
  const [targetNote, setTargetNote] = useState<string | null>(null);

  const loadFromTarget = (raw: string, barW: number = barWeight) => {
    const cleaned = raw.replace(/[^0-9.]/g, '');
    setTarget(cleaned);
    const t = parseFloat(cleaned);
    if (!cleaned || isNaN(t) || t <= 0) { setTargetNote(null); return; }
    if (t < barW) {
      setCounts({});
      setTargetNote(`Below the bar's ${fmt(barW)} ${unit} — the empty bar is the minimum.`);
      return;
    }
    let remain = (t - barW) / 2;
    const next: Record<string, number> = {};
    for (const p of PLATES[unit]) {
      const n = Math.floor((remain + 1e-9) / p);
      if (n > 0) { next[String(p)] = n; remain -= n * p; }
    }
    setCounts(next);
    setTargetNote(remain > 0.01
      ? `Closest with standard plates: ${fmt(t - remain * 2)} ${unit} (${fmt(remain * 2)} ${unit} short)`
      : null);
  };

  // Plates loaded on one side, biggest first, one entry per plate (for the bar graphic)
  const loadedSide: number[] = [];
  for (const p of PLATES[unit]) {
    for (let i = 0; i < (counts[String(p)] || 0); i++) loadedSide.push(p);
  }

  return (
    <SafeAreaView style={s.safe}>
      <ScrollView testID="plates-scroll" keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 40 }}>
        {/* Header */}
        <View style={s.header}>
          <TouchableOpacity testID="back-btn" onPress={() => router.back()} style={s.backBtn}>
            <MaterialCommunityIcons name="arrow-left" size={24} color={COLORS.text.secondary} />
          </TouchableOpacity>
          <Text style={s.title}>PLATE LOADER</Text>
          <View style={s.unitToggle}>
            {(['lbs', 'kg'] as Unit[]).map(u => (
              <TouchableOpacity key={u} testID={`unit-${u}`} style={[s.unitBtn, unit === u && s.unitBtnActive]} onPress={() => switchUnit(u)}>
                <Text style={[s.unitBtnText, unit === u && s.unitBtnTextActive]}>{u}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        {/* Total */}
        <View style={s.totalCard}>
          <Text style={s.totalLabel}>TOTAL BAR WEIGHT</Text>
          <Text testID="plates-total" style={s.totalValue}>{fmt(total)} {unit}</Text>
          <Text style={s.totalAlt}>{otherUnitTotal.toFixed(1)} {unit === 'lbs' ? 'kg' : 'lbs'}</Text>
          <View style={s.breakdownRow}>
            <Text style={s.breakdown}>Bar {fmt(barWeight)}</Text>
            <Text style={s.breakdown}>+</Text>
            <Text style={s.breakdown}>{fmt(perSide)} × 2 per side</Text>
          </View>
        </View>

        {/* Bar graphic */}
        <View style={s.barGraphic}>
          <View style={s.barLine} />
          <View style={s.plateStack}>
            {loadedSide.length === 0 ? (
              <Text style={s.emptyBar}>empty bar</Text>
            ) : (
              loadedSide.map((p, i) => (
                <View
                  key={i}
                  style={[s.platePiece, {
                    backgroundColor: PLATE_COLORS[unit][String(p)] || '#888',
                    height: 26 + (p / PLATES[unit][0]) * 34,
                  }]}
                />
              ))
            )}
          </View>
          <View style={s.barSleeve} />
        </View>
        <Text style={s.sideNote}>one side shown — plates are counted per side</Text>

        {/* Bar picker */}
        <Text style={s.sectionLabel}>BAR</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.barRow}>
          {BARS.map(b => (
            <TouchableOpacity
              key={b.id}
              testID={`bar-${b.id}`}
              style={[s.barChip, barId === b.id && s.barChipActive]}
              onPress={() => setBarId(b.id)}
            >
              <Text style={[s.barChipLabel, barId === b.id && s.barChipLabelActive]}>{b.label}</Text>
              {b.id !== 'custom' && (
                <Text style={[s.barChipWeight, barId === b.id && s.barChipLabelActive]}>
                  {unit === 'kg' ? b.kg : b.lbs} {unit}
                </Text>
              )}
            </TouchableOpacity>
          ))}
        </ScrollView>
        {barId === 'custom' && (
          <View style={s.customRow}>
            <Text style={s.customLabel}>Bar weight ({unit})</Text>
            <TextInput
              testID="custom-bar-input"
              style={s.customInput}
              value={customBar}
              onChangeText={v => setCustomBar(v.replace(/[^0-9.]/g, ''))}
              keyboardType="decimal-pad"
              placeholder="0"
              placeholderTextColor={COLORS.text.muted}
            />
          </View>
        )}

        {/* Target weight — type it and the loader picks the plates */}
        <Text style={s.sectionLabel}>TARGET WEIGHT — WE PICK THE PLATES</Text>
        <View style={s.customRow}>
          <TextInput
            testID="target-weight-input"
            style={s.customInput}
            value={target}
            onChangeText={v => loadFromTarget(v)}
            keyboardType="decimal-pad"
            placeholder={`e.g. ${unit === 'kg' ? '100' : '225'}`}
            placeholderTextColor={COLORS.text.muted}
            accessibilityLabel="Target weight"
          />
          <Text style={s.customLabel}>{unit}</Text>
        </View>
        {targetNote && <Text style={s.targetNote}>{targetNote}</Text>}

        {/* Plate buttons */}
        <View style={s.platesHeaderRow}>
          <Text style={s.sectionLabel}>PLATES — TAP TO ADD (PER SIDE)</Text>
          {plateCount > 0 && (
            <TouchableOpacity testID="plates-reset" onPress={() => setCounts({})}>
              <Text style={s.resetText}>Reset</Text>
            </TouchableOpacity>
          )}
        </View>
        <View style={s.plateGrid}>
          {PLATES[unit].map(p => {
            const k = String(p);
            const count = counts[k] || 0;
            return (
              <View key={k} style={s.plateCell}>
                <TouchableOpacity
                  testID={`plate-${k}`}
                  style={[s.plateBtn, { borderColor: PLATE_COLORS[unit][k] || '#888' }, count > 0 && s.plateBtnActive]}
                  onPress={() => addPlate(p)}
                  activeOpacity={0.7}
                >
                  <View style={[s.plateDot, { backgroundColor: PLATE_COLORS[unit][k] || '#888' }]} />
                  <Text style={s.plateWeight}>{fmt(p)}</Text>
                </TouchableOpacity>
                <View style={s.countRow}>
                  {count > 0 ? (
                    <>
                      <TouchableOpacity testID={`plate-minus-${k}`} style={s.minusBtn} onPress={() => removePlate(p)} hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}>
                        <MaterialCommunityIcons name="minus" size={14} color={COLORS.text.secondary} />
                      </TouchableOpacity>
                      <Text testID={`plate-count-${k}`} style={s.countText}>× {count}</Text>
                    </>
                  ) : (
                    <Text style={s.countTextEmpty}> </Text>
                  )}
                </View>
              </View>
            );
          })}
        </View>

        <Text style={s.hint}>
          Tap plates to build a load by hand, or type a target weight above and the loader
          fills in the plates per side for you.
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: COLORS.background },

  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md },
  backBtn: { marginRight: SPACING.md },
  title: { flex: 1, fontSize: FONTS.sizes.lg, fontWeight: FONTS.weights.bold, color: COLORS.text.primary, letterSpacing: 1 },
  unitToggle: { flexDirection: 'row', backgroundColor: COLORS.surfaceHighlight, borderRadius: RADIUS.md, padding: 2 },
  unitBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: RADIUS.sm },
  unitBtnActive: { backgroundColor: COLORS.accent },
  unitBtnText: { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, fontWeight: FONTS.weights.semibold },
  unitBtnTextActive: { color: '#000' },

  totalCard: {
    marginHorizontal: SPACING.lg, marginTop: SPACING.sm,
    backgroundColor: COLORS.surface, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.border,
    alignItems: 'center', paddingVertical: SPACING.lg,
  },
  totalLabel: { fontSize: 10, fontWeight: '700', color: COLORS.text.muted, letterSpacing: 1.5 },
  totalValue: { fontSize: 44, fontWeight: FONTS.weights.bold, color: COLORS.accent, marginTop: 4, fontVariant: ['tabular-nums'] },
  totalAlt: { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, marginTop: 2 },
  breakdownRow: { flexDirection: 'row', gap: 6, marginTop: SPACING.sm },
  breakdown: { fontSize: FONTS.sizes.xs, color: COLORS.text.muted },

  barGraphic: { flexDirection: 'row', alignItems: 'center', marginHorizontal: SPACING.lg, marginTop: SPACING.lg, height: 72 },
  barLine: { flex: 1, height: 8, backgroundColor: '#3A3A40', borderRadius: 4 },
  plateStack: { flexDirection: 'row', alignItems: 'center', gap: 2, minWidth: 40, justifyContent: 'center' },
  platePiece: { width: 10, borderRadius: 3, borderWidth: 1, borderColor: '#00000055' },
  emptyBar: { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, fontStyle: 'italic' },
  barSleeve: { width: 46, height: 12, backgroundColor: '#4A4A52', borderRadius: 4 },
  sideNote: { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, textAlign: 'center', marginTop: 4 },

  sectionLabel: { fontSize: 10, fontWeight: '700', color: COLORS.text.muted, letterSpacing: 1.5, marginTop: SPACING.lg, marginBottom: SPACING.sm, marginHorizontal: SPACING.lg },

  barRow: { paddingHorizontal: SPACING.lg, gap: 8 },
  barChip: {
    paddingHorizontal: 14, paddingVertical: 8, borderRadius: RADIUS.md,
    borderWidth: 1, borderColor: COLORS.border, backgroundColor: COLORS.surface, alignItems: 'center',
  },
  barChipActive: { borderColor: COLORS.accent, backgroundColor: `${COLORS.accent}1A` },
  barChipLabel: { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, fontWeight: FONTS.weights.semibold },
  barChipLabelActive: { color: COLORS.accent },
  barChipWeight: { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, marginTop: 1 },

  customRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, marginHorizontal: SPACING.lg, marginTop: SPACING.md },
  customLabel: { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary },
  customInput: {
    flex: 1, backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.md,
    color: COLORS.text.primary, fontSize: FONTS.sizes.lg, paddingHorizontal: SPACING.md, paddingVertical: 8,
  },

  platesHeaderRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingRight: SPACING.lg },
  resetText: { fontSize: FONTS.sizes.sm, color: COLORS.accent, fontWeight: FONTS.weights.semibold, marginTop: SPACING.lg },

  plateGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, paddingHorizontal: SPACING.lg },
  plateCell: { alignItems: 'center', width: 76 },
  plateBtn: {
    width: 76, height: 64, borderRadius: RADIUS.lg, borderWidth: 2,
    backgroundColor: COLORS.surface, alignItems: 'center', justifyContent: 'center', gap: 4,
  },
  plateBtnActive: { backgroundColor: COLORS.surfaceHighlight },
  plateDot: { width: 14, height: 14, borderRadius: 7 },
  plateWeight: { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold, color: COLORS.text.primary },
  countRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4, height: 20 },
  minusBtn: {
    width: 18, height: 18, borderRadius: 9, borderWidth: 1, borderColor: COLORS.border,
    alignItems: 'center', justifyContent: 'center', backgroundColor: COLORS.surface,
  },
  countText: { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, fontWeight: FONTS.weights.semibold },
  countTextEmpty: { fontSize: FONTS.sizes.sm },

  targetNote: { fontSize: FONTS.sizes.xs, color: COLORS.accent, marginHorizontal: SPACING.lg, marginTop: 6 },
  hint: { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, marginHorizontal: SPACING.lg, marginTop: SPACING.xl, lineHeight: 16 },
});
