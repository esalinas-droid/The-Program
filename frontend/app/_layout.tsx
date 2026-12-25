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
