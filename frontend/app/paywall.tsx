/**
 * Paywall — shown once after workout 1, then only when a locked paid
 * feature is tapped. "Not now" always exits to Today (tracking stays free).
 *
 * HELD: this screen is scaffolding for the paid tier. It is not linked from
 * anywhere yet, and real purchases need (a) Eric's RevenueCat project with
 * products configured and (b) a new EAS build that includes the
 * react-native-purchases native module. On binaries without it, the screen
 * says purchases arrive with the next app version.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator, Alert, Platform, Linking,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { COLORS, FONTS, RADIUS } from '../src/constants/theme';
import { profileApi } from '../src/utils/api';
import {
  purchasesAvailable, configurePurchases, getPaywallPackages, purchase, restorePurchases,
  PaywallPackage,
} from '../src/utils/purchases';
import {
  refreshEntitlement, getEntitlement, importMeter, importNoun, waitForImportCredits,
  Entitlement, ImportMeter,
} from '../src/utils/entitlements';
import { getStoredUser } from '../src/utils/auth';

const BG = '#0A0A0C';
const CARD = '#111114';
const GOLD = '#C9A84C';
const BORDER = '#1E1E22';
const TEAL = '#4DCEA6';

// One line changes by group (plan doc): strongman / coached / powerlifter.
const GROUP_LINES: Record<string, string> = {
  strongman: 'Train to your show date with Pocket Coach',
  coached: "Your coach's plan, with answers between check-ins",
  default: 'A plan that adjusts, and a coach you can ask',
};

const PRO_FEATURES: Array<{ icon: string; text: string }> = [
  { icon: 'robot', text: 'AI program built for you, week by week' },
  { icon: 'file-upload-outline', text: "8 program imports a month — any coach's spreadsheet or doc, re-runs of the same file always free" },
  { icon: 'chat-processing-outline', text: 'Pocket Coach: ask anything, any time' },
  { icon: 'chart-timeline-variant', text: 'Weekly check-ins, insights and trend reads' },
  { icon: 'battery-heart-variant', text: 'Readiness-based auto-adjustments and deload timing' },
];

export default function PaywallScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ group?: string; packs?: string }>();
  const [loading, setLoading] = useState(true);
  const [buying, setBuying] = useState(false);
  const [packages, setPackages] = useState<PaywallPackage[]>([]);
  const [available, setAvailable] = useState(false);
  const [selected, setSelected] = useState(0);

  const groupLine = GROUP_LINES[params.group ?? ''] ?? GROUP_LINES.default;

  // "Not now" never traps anyone: after the workout-1 offer it lands on
  // Today (tracking keeps working free); from a locked-feature tap it goes
  // back to where the user was.
  const dismiss = () => {
    if ((params as any).from === 'workout1' || !router.canGoBack()) {
      router.replace('/(tabs)/today' as any);
    } else {
      router.back();
    }
  };

  // Why plans didn't load, in the words a phone test needs. null = loaded.
  const [failReason, setFailReason] = useState<string | null>(null);

  // Import counter ("N imports left" on the packs section). Shown once the
  // backend answers; with billing off it only appears when packs were bought.
  const [meter, setMeter] = useState<ImportMeter | null>(null);
  const refreshMeter = (ent?: Entitlement) => {
    if (ent) { setMeter(importMeter(ent)); return; }
    getEntitlement(true).then(e => setMeter(importMeter(e))).catch(() => {});
  };

  // "Buy more" everywhere opens this page at the packs: /paywall?packs=1
  const scrollRef = useRef<ScrollView>(null);
  const scrolledToPacks = useRef(false);

  const load = async () => {
    setLoading(true);
    setFailReason(null);
    try {
      if (!purchasesAvailable()) return; // old binary / no store key: generic message below
      // The signed-in user's own id. GET /profile strips both userId and id
      // from its response, so reading it from there (the first attempt at
      // this) always came back empty and configure never ran.
      const stored = await getStoredUser();
      let uid: string | undefined = stored?.userId || undefined;
      if (!uid) {
        const prof: any = await profileApi.get().catch(() => null);
        uid = prof?.userId || prof?.id || undefined;
      }
      if (!uid) {
        setFailReason('No account id on this phone. Sign out and back in, then retry.');
        return;
      }
      if (!(await configurePurchases(String(uid)))) {
        setFailReason('Purchase setup failed to start.');
        return;
      }
      let pkgs: PaywallPackage[];
      try {
        pkgs = await getPaywallPackages();
      } catch (e: any) {
        setFailReason(`Store lookup failed (${e?.code ?? e?.message ?? 'unknown error'}).`);
        return;
      }
      if (pkgs.length === 0) {
        setFailReason('The store returned no products.');
        return;
      }
      setPackages(pkgs);
      setAvailable(true);
      // Preselect the monthly plan: its $0.99 intro is the lead offer.
      const subsOnly = pkgs.filter(p => !(/import/i.test(p.identifier) || /import/i.test(p.title)));
      const monthlyIdx = subsOnly.findIndex(p => p.period === 'monthly');
      if (monthlyIdx >= 0) setSelected(monthlyIdx);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); refreshMeter(); }, []);

  // Consumable import packs (5/$4.99, 10/$9.99) live in the same offering;
  // split them from the subscription cards.
  const isPack = (p: PaywallPackage) => /import/i.test(p.identifier) || /import/i.test(p.title);
  const subs = packages.filter(p => !isPack(p));
  const packs = packages.filter(isPack);

  const handleBuyPack = async (pkg: PaywallPackage) => {
    if (buying) return;
    setBuying(true);
    try {
      // The baseline must be FRESH and must be pack credits, not the total:
      // a stale or unloaded count would make the webhook wait end at once on
      // old credits, and for Pro the total also moves with monthly imports.
      let prevCredits = 0;
      try {
        const before = await getEntitlement(true);
        prevCredits = Math.max(0, before.importCredits ?? 0);
        setMeter(importMeter(before));
      } catch {
        prevCredits = meter?.packCredits ?? 0;
      }
      const res = await purchase(pkg);
      if (res.ok) {
        // The credit lands via RevenueCat's webhook, not this callback, so
        // poll briefly before reading the new count.
        const ent = await waitForImportCredits(prevCredits);
        refreshMeter(ent);
        const m = importMeter(ent);
        const added = parseInt((pkg.identifier.match(/\d+/) || pkg.title.match(/\d+/) || [])[0] ?? '', 10);
        const title = Number.isFinite(added) ? `${added} ${importNoun(added)} added` : 'Imports added';
        // Only claim a count once the credit actually landed (pack credits
        // rose); otherwise the webhook is still in flight - say nothing stale.
        const left = m.packCredits > prevCredits ? m.total : null;
        Alert.alert(
          title,
          `${left != null ? `You have ${left} ${importNoun(left)} left. ` : ''}Each one turns a file into a plan you can follow and log.`,
          [
            { text: 'Import a program now', onPress: () => router.push('/import-document' as any) },
            { text: 'Buy more', onPress: () => {} },
            { text: 'Done', onPress: dismiss },
          ],
        );
      } else if (!res.cancelled) {
        Alert.alert('Purchase failed', 'Nothing was charged. Please try again.');
      }
    } finally {
      setBuying(false);
    }
  };

  const handleBuy = async () => {
    const pkg = subs[selected];
    if (!pkg || buying) return;
    setBuying(true);
    try {
      const res = await purchase(pkg);
      if (res.ok) {
        await refreshEntitlement();
        Alert.alert('Welcome to Pro', 'Your plan is active.', [
          { text: 'Start training', onPress: dismiss },
        ]);
      } else if (!res.cancelled) {
        Alert.alert('Purchase failed', 'Nothing was charged. Please try again.');
      }
    } finally {
      setBuying(false);
    }
  };

  const handleRestore = async () => {
    const ok = await restorePurchases();
    if (ok) {
      await refreshEntitlement();
      Alert.alert('Restored', 'Your plan is active again.', [
        { text: 'OK', onPress: dismiss },
      ]);
    } else {
      Alert.alert('Nothing to restore', 'No previous purchase was found for this account.');
    }
  };

  return (
    <SafeAreaView style={s.safe} edges={['top']}>
      <ScrollView ref={scrollRef} contentContainerStyle={s.scroll}>
        <TouchableOpacity testID="paywall-not-now" style={s.closeBtn} onPress={dismiss}>
          <Text style={s.closeText}>Not now</Text>
        </TouchableOpacity>

        <MaterialCommunityIcons name="shield-crown-outline" size={44} color={GOLD} style={{ alignSelf: 'center' }} />
        <Text style={s.title}>THE PROGRAM PRO</Text>
        <Text style={s.subtitle}>{groupLine}</Text>

        <View style={s.features}>
          {PRO_FEATURES.map((f) => (
            <View key={f.icon} style={s.featureRow}>
              <MaterialCommunityIcons name={f.icon as any} size={20} color={TEAL} />
              <Text style={s.featureText}>{f.text}</Text>
            </View>
          ))}
        </View>

        {loading ? (
          <ActivityIndicator color={GOLD} style={{ marginVertical: 24 }} />
        ) : available ? (
          <>
            {subs.map((p, i) => (
              <TouchableOpacity
                key={p.identifier}
                style={[s.planCard, i === selected && s.planCardSelected]}
                onPress={() => setSelected(i)}
                activeOpacity={0.85}
              >
                <View style={{ flex: 1 }}>
                  <Text style={s.planName}>{p.period === 'yearly' ? 'Yearly' : p.period === 'monthly' ? 'Monthly' : p.title}</Text>
                  <Text style={s.planPrice}>{p.priceString}{p.period === 'yearly' ? ' / year' : p.period === 'monthly' ? ' / month' : ''}</Text>
                </View>
                {p.period === 'yearly' && (
                  <View style={s.badge}><Text style={s.badgeText}>BEST VALUE</Text></View>
                )}
              </TouchableOpacity>
            ))}
            <TouchableOpacity testID="paywall-buy" style={s.cta} onPress={handleBuy} disabled={buying} activeOpacity={0.85}>
              {buying ? (
                <ActivityIndicator color="#000" />
              ) : (
                <Text style={s.ctaText}>
                  {subs[selected]?.period === 'yearly'
                    ? `START — ${subs[selected].priceString} / YEAR`
                    : 'START — FIRST MONTH $0.99'}
                </Text>
              )}
            </TouchableOpacity>
            {subs[selected]?.period === 'yearly' ? (
              <Text style={s.fineprint}>
                {subs[selected].priceString} per year, renewing yearly unless you cancel in
                {Platform.OS === 'ios' ? ' Settings → Apple Account → Subscriptions' : ' Google Play → Subscriptions'} at
                least a day before it renews. The yearly plan has no introductory price.
              </Text>
            ) : (
              <Text style={s.fineprint}>
                $0.99 for your first month (includes 2 program imports and daily coach chat),
                then $12.99/month unless you cancel in
                {Platform.OS === 'ios' ? ' Settings → Apple Account → Subscriptions' : ' Google Play → Subscriptions'} at
                least a day before it ends. One introductory month per account.
              </Text>
            )}
            {/* App Store requires reachable Terms/Privacy on subscription paywalls;
                same addresses as Settings → About & Legal. */}
            <View style={s.legalRow}>
              <TouchableOpacity onPress={() => Linking.openURL('https://theprogramapp.com/terms').catch(() => {})}>
                <Text style={s.legalLink}>Terms of Use</Text>
              </TouchableOpacity>
              <Text style={s.legalDot}>·</Text>
              <TouchableOpacity onPress={() => Linking.openURL('https://theprogramapp.com/privacy').catch(() => {})}>
                <Text style={s.legalLink}>Privacy Policy</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity onPress={() => router.push('/sample-program' as any)}>
              <Text style={s.restore}>See a sample program first</Text>
            </TouchableOpacity>
            {packs.length > 0 && (
              <View
                style={s.packSection}
                onLayout={(e) => {
                  // "Buy more" elsewhere deep-links here: /paywall?packs=1
                  if (params.packs && !scrolledToPacks.current) {
                    scrolledToPacks.current = true;
                    scrollRef.current?.scrollTo({ y: e.nativeEvent.layout.y - 12, animated: true });
                  }
                }}
              >
                <View style={s.packHeadRow}>
                  <Text style={s.packHeading}>Import packs</Text>
                  {meter && !meter.unlimited && (meter.enforced || meter.packCredits > 0) && (
                    <View style={s.meterPill}>
                      <Text style={s.meterPillText}>{meter.total} {importNoun(meter.total)} left</Text>
                    </View>
                  )}
                </View>
                <View style={s.packRow}>
                  {packs.map((p) => (
                    <TouchableOpacity
                      key={p.identifier}
                      style={s.packCard}
                      onPress={() => handleBuyPack(p)}
                      disabled={buying}
                      activeOpacity={0.85}
                    >
                      <Text style={s.packTitle}>{p.title}</Text>
                      <Text style={s.packPrice}>{p.priceString}</Text>
                      <View style={s.packBuyBtn}>
                        <Text style={s.packBuyText}>Buy</Text>
                      </View>
                    </TouchableOpacity>
                  ))}
                </View>
                <Text style={s.packNote}>
                  One import turns one file into a plan. Running the same file again is free.
                  Imports stay in your account until you use them.
                </Text>
              </View>
            )}
            <TouchableOpacity onPress={handleRestore}>
              <Text style={s.restore}>Restore purchase</Text>
            </TouchableOpacity>
          </>
        ) : failReason ? (
          <View style={s.unavailable}>
            <MaterialCommunityIcons name="alert-circle-outline" size={22} color={COLORS.text.muted} />
            <View style={{ flex: 1 }}>
              <Text style={s.unavailableTitle}>Plans couldn't load</Text>
              <Text style={s.unavailableText}>{failReason}</Text>
              <TouchableOpacity style={s.retryBtn} onPress={load} activeOpacity={0.85}>
                <Text style={s.retryText}>Retry</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : (
          <View style={s.unavailable}>
            <MaterialCommunityIcons name="progress-clock" size={22} color={COLORS.text.muted} />
            <Text style={s.unavailableText}>
              Purchases arrive with the next app version. Everything you can see today stays free while we finish it.
            </Text>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: BG },
  scroll: { padding: 20, paddingBottom: 48 },
  closeBtn: { alignSelf: 'flex-end', paddingVertical: 6, paddingHorizontal: 10 },
  closeText: { color: COLORS.text.muted, fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold },
  title: { color: GOLD, fontSize: FONTS.sizes.xl, fontWeight: FONTS.weights.heavy, textAlign: 'center', letterSpacing: 2, marginTop: 10 },
  subtitle: { color: COLORS.text.primary, fontSize: FONTS.sizes.base, textAlign: 'center', marginTop: 8, marginBottom: 20 },
  features: { backgroundColor: CARD, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: BORDER, padding: 16, marginBottom: 20 },
  featureRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 7 },
  featureText: { color: COLORS.text.primary, fontSize: FONTS.sizes.sm, flex: 1 },
  planCard: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: CARD, borderRadius: RADIUS.lg,
    borderWidth: 1.5, borderColor: BORDER, padding: 16, marginBottom: 10,
  },
  planCardSelected: { borderColor: GOLD },
  planName: { color: COLORS.text.primary, fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold },
  planPrice: { color: COLORS.text.muted, fontSize: FONTS.sizes.sm, marginTop: 2 },
  badge: { backgroundColor: 'rgba(201,168,76,0.15)', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 4 },
  badgeText: { color: GOLD, fontSize: 10, fontWeight: FONTS.weights.heavy, letterSpacing: 1 },
  cta: { backgroundColor: GOLD, borderRadius: RADIUS.lg, paddingVertical: 16, alignItems: 'center', marginTop: 6 },
  ctaText: { color: '#000', fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, letterSpacing: 1 },
  fineprint: { color: COLORS.text.muted, fontSize: FONTS.sizes.xs, textAlign: 'center', marginTop: 10, lineHeight: 16 },
  restore: { color: COLORS.text.muted, fontSize: FONTS.sizes.sm, textAlign: 'center', marginTop: 14, textDecorationLine: 'underline' },
  legalRow: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 8, marginTop: 12 },
  legalLink: { color: COLORS.text.muted, fontSize: FONTS.sizes.xs, textDecorationLine: 'underline' },
  legalDot: { color: COLORS.text.muted, fontSize: FONTS.sizes.xs },
  packSection: { marginTop: 22 },
  packHeading: { color: COLORS.text.secondary, fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.bold, textAlign: 'center' },
  packRow: { flexDirection: 'row', gap: 10 },
  packCard: { flex: 1, backgroundColor: CARD, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: BORDER, padding: 14, alignItems: 'center' },
  packTitle: { color: COLORS.text.primary, fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.bold, textAlign: 'center' },
  packPrice: { color: GOLD, fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, marginTop: 4 },
  packNote: { color: COLORS.text.muted, fontSize: FONTS.sizes.xs, textAlign: 'center', marginTop: 8 },
  packHeadRow: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 10, marginBottom: 10 },
  meterPill: { backgroundColor: 'rgba(77,206,166,0.12)', borderWidth: 1, borderColor: 'rgba(77,206,166,0.3)', borderRadius: RADIUS.full, paddingHorizontal: 10, paddingVertical: 3 },
  meterPillText: { color: TEAL, fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold },
  packBuyBtn: { marginTop: 8, backgroundColor: GOLD, borderRadius: RADIUS.md, paddingHorizontal: 18, paddingVertical: 6 },
  packBuyText: { color: '#000', fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.heavy },
  unavailable: { flexDirection: 'row', gap: 10, alignItems: 'center', backgroundColor: CARD, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: BORDER, padding: 16 },
  unavailableTitle: { color: COLORS.text.primary, fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold, marginBottom: 4 },
  retryBtn: { alignSelf: 'flex-start', marginTop: 10, borderWidth: 1, borderColor: BORDER, borderRadius: RADIUS.md, paddingHorizontal: 16, paddingVertical: 8 },
  retryText: { color: COLORS.text.primary, fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold },
  unavailableText: { color: COLORS.text.muted, fontSize: FONTS.sizes.sm, flex: 1, lineHeight: 19 },
});
