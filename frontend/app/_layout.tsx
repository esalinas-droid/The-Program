import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { seedApi } from '../src/utils/api';
import { getProfile } from '../src/utils/storage';
import { setupAllNotifications } from '../src/utils/notifications';
import { getStoredUser } from '../src/utils/auth';
import { registerPurchasesAccount } from '../src/utils/purchases';
import { COLORS } from '../src/constants/theme';
import AsyncStorage from '@react-native-async-storage/async-storage';

// ── Fatal-error recorder (Dec 25 sign-out saga) ──────────────────────────────
// The sign-out failure dies as a fatal JS error that no crash log captures.
// Record every fatal error to storage the moment it happens, so the auth
// screen's diagnostics line can show it after the relaunch. Chains to the
// previous handler so normal fatal handling (expo-updates recovery) is
// unchanged. Module scope: installs before anything else runs.
try {
  const EU: any = (globalThis as any).ErrorUtils;
  if (EU?.getGlobalHandler && EU?.setGlobalHandler) {
    const prev = EU.getGlobalHandler();
    EU.setGlobalHandler((e: any, isFatal?: boolean) => {
      try {
        const rec = JSON.stringify({
          message: String(e?.message ?? e).slice(0, 500),
          stack: String(e?.stack ?? '').slice(0, 1200),
          fatal: !!isFatal,
          at: Date.now(),
        });
        AsyncStorage.setItem('last_fatal_error', rec).catch(() => {});
      } catch { /* recording must never interfere with fatal handling */ }
      if (prev) prev(e, isFatal);
    });
  }
} catch { /* never block app start */ }

export default function RootLayout() {
  useEffect(() => {
    seedApi.seed().catch(() => {});
    getProfile().then(profile => {
      if (profile) setupAllNotifications(profile).catch(() => {});
    });
    // Register the signed-in account with RevenueCat at app start, so the
    // customer exists before any purchase and promo grants can target it.
    // Currently a no-op: eager registration is disabled in purchases.ts
    // after the Dec 25 sign-out crash on build 41.
    getStoredUser().then(u => {
      if (u?.userId) registerPurchasesAccount(String(u.userId)).catch(() => {});
    }).catch(() => {});
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <StatusBar style="light" />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: COLORS.background } }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="auth" options={{ animation: 'fade' }} />
        <Stack.Screen name="onboarding-intake" options={{ animation: 'fade' }} />
        <Stack.Screen name="(tabs)" options={{ animation: 'fade' }} />
        <Stack.Screen name="tools" />
        <Stack.Screen name="settings" options={{ presentation: 'modal', animation: 'slide_from_bottom' }} />
        <Stack.Screen name="programs" options={{ presentation: 'modal', animation: 'slide_from_right' }} />
        <Stack.Screen name="programs/[id]" options={{ presentation: 'modal', animation: 'slide_from_right' }} />
        <Stack.Screen name="upload" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="roadmap" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="current-block" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="review" options={{ animation: 'slide_from_bottom', presentation: 'fullScreenModal' }} />
        <Stack.Screen name="achievements" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="leaderboard" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="session-detail" options={{ animation: 'slide_from_right' }} />
        <Stack.Screen name="trends" options={{ animation: 'slide_from_right' }} />
      </Stack>
    </GestureHandlerRootView>
  );
}
