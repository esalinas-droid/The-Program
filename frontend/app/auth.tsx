import React, { useState, useRef, useEffect } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet,
  ScrollView, ActivityIndicator, Alert, KeyboardAvoidingView,
  Platform, Animated, Easing, Image, Linking,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { router } from 'expo-router';
import * as AppleAuthentication from 'expo-apple-authentication';
import * as Google from 'expo-auth-session/providers/google';
import * as WebBrowser from 'expo-web-browser';
import { COLORS } from '../src/constants/theme';
import { setAuthToken, storeUser, AuthUser } from '../src/utils/auth';
import { registerPurchasesAccount } from '../src/utils/purchases';
import { getProfile, saveProfile } from '../src/utils/storage';
import { profileApi } from '../src/utils/api';

// ── Design tokens — all sourced from theme.ts (no file-local hex) ─────────────
const GOLD    = COLORS.accent;
const BG      = COLORS.primary;
const SURFACE = COLORS.card;
const BORDER  = COLORS.border;
const WHITE   = COLORS.text.primary;
const MUTED   = COLORS.text.muted;
const RED     = COLORS.status.error;

// Required for Google sign-in redirect handling
WebBrowser.maybeCompleteAuthSession();

// Google OAuth client IDs — public identifiers, not secrets. Hardcoded because
// build 51 shipped with the literal text "$EAS_SECRET_GOOGLE_CLIENT_ID_IOS" as
// its client id: eas.json env values are taken verbatim and never expand other
// variables, which made Google show "Error 401: invalid_client".
const GOOGLE_CLIENT_IDS = {
  ios:     '992431655499-s6seeaen86nfuj76uuuaik4668r76diq.apps.googleusercontent.com',
  android: '992431655499-3elnqaarb62bs4ge8s6btid8cs7sikvj.apps.googleusercontent.com',
  web:     '992431655499-6a9thk2cdgadtep2347oht3ksa0e494e.apps.googleusercontent.com',
};
// Accept an env override only when it looks like a real value, never an
// unexpanded "$…" placeholder.
const envClientId = (v?: string) => (v && !v.startsWith('$') ? v : undefined);

// ── API base ─────────────────────────────────────────────────────────────────
const BASE_URL = process.env.EXPO_PUBLIC_BACKEND_URL ?? '';

// ── Auth API helpers ──────────────────────────────────────────────────────────
async function authFetch(path: string, body: object) {
  const res = await fetch(`${BASE_URL}/api/auth${path}`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.detail || 'Something went wrong');
  return json;
}

/** Shared: store token+user and navigate after any successful auth */
async function handleAuthSuccess(result: { token: string; user: AuthUser }) {
  await setAuthToken(result.token);
  await storeUser(result.user);
  // Register this account with RevenueCat right away (customer exists before
  // any purchase, webhooks map cleanly). No-op on binaries without the native
  // module or key; never blocks login.
  try { registerPurchasesAccount(String(result.user.userId)).catch(() => {}); } catch {}
  // BUG 3A: Sync name to local profile so Home tab greeting shows correctly
  if (result.user.name) {
    await saveProfile({ name: result.user.name });
  }
  // Hydrate the local profile from the server before routing, so a fresh
  // install or second device doesn't run on defaults (program mode, lbs,
  // week 1) until the user happens to open Settings. Best-effort only —
  // a failed fetch must never block login.
  try {
    const serverProfile: any = await profileApi.get();
    if (serverProfile) {
      const local: any = await getProfile();
      if (!local || (!local.units && !local.training_mode)) {
        // Nothing meaningful stored locally — take the whole server profile.
        await saveProfile(serverProfile);
      } else {
        // A real local profile exists: only the server-authoritative fields
        // may overwrite it (the same subset Settings syncs on load); local
        // wins everywhere else so user edits aren't clobbered.
        const SERVER_AUTHORITATIVE_FIELDS = [
          'is_beta_tester', 'training_mode', 'has_imported_program',
          'has_completed_tour', 'tour_version', 'currentWeek',
          'programStartDate', 'onboardingComplete', 'trainingDaysCount',
          'preferredDays', 'avoidMovements', 'auto_play_coach_responses',
        ];
        const patch: Record<string, any> = {};
        for (const field of SERVER_AUTHORITATIVE_FIELDS) {
          if (field in serverProfile) patch[field] = serverProfile[field];
        }
        if (Object.keys(patch).length > 0) await saveProfile(patch);
      }
    }
  } catch {
    // Offline, or no server profile yet (brand-new account) — login proceeds.
  }
  if (result.user.onboardingComplete) {
    router.replace('/(tabs)');
  } else {
    // Path picker is the canonical entry for a not-yet-onboarded user — it
    // offers Build / Just Track / Import. Routing straight into the build
    // intake funneled tracker-first and import-first users into an AI program.
    router.replace('/onboarding-path-picker');
  }
}

// ── Social "Coming soon" button ───────────────────────────────────────────────
function SocialButton({
  icon, label, color, onPress, showBadge = true, loading = false, disabled = false,
}: {
  icon: string; label: string; color: string; onPress: () => void;
  showBadge?: boolean; loading?: boolean; disabled?: boolean;
}) {
  return (
    <TouchableOpacity
      style={[s.socialBtn, { borderColor: color + '55', opacity: (loading || disabled) ? 0.7 : 1 }]}
      onPress={onPress}
      activeOpacity={0.8}
      disabled={loading || disabled}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      {loading
        ? <ActivityIndicator size="small" color={color} />
        : <MaterialCommunityIcons name={icon as any} size={22} color={color} />
      }
      <Text style={s.socialBtnText}>{loading ? 'Signing in…' : label}</Text>
      {showBadge && (
        <View style={[s.comingSoonBadge, { borderColor: color + '55', backgroundColor: color + '18' }]}>
          <Text style={[s.comingSoonText, { color }]}>Soon</Text>
        </View>
      )}
    </TouchableOpacity>
  );
}

// ── Main component ─────────────────────────────────────────────────────────────
export default function AuthScreen() {
  const insets = useSafeAreaInsets();
  const [mode, setMode]       = useState<'choose' | 'login' | 'register'>('choose');
  const [email, setEmail]     = useState('');
  const [password, setPassword] = useState('');
  const [name, setName]       = useState('');
  const [showPw, setShowPw]   = useState(false);
  const [loading, setLoading] = useState(false);
  const [appleLoading, setAppleLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [error, setError]     = useState<string | null>(null);
  // Marketing consent: starts unchecked; new users get marketing emails only
  // if they tick this box (Settings can change it later).
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  const slideAnim = useRef(new Animated.Value(0)).current;

  // ── Crash diagnostics (Dec 25 sign-out saga) ──────────────────────────────
  // After a failed launch or a caught fatal JS error, expo-updates keeps a
  // log on the device. Surface the newest error here so a failure names
  // itself instead of needing crash-log forensics. Harmless when empty.
  const [diagLine, setDiagLine] = useState<string | null>(null);
  const diagFull = useRef<string>('');
  useEffect(() => {
    (async () => {
      try {
        const parts: string[] = [];
        let line: string | null = null;
        // 0) Suppressed native exception recorded by the build-43+ TurboModule
        //    patch in NSUserDefaults — names the native module that threw.
        try {
          const RN = require('react-native');
          if (RN.Platform?.OS === 'ios' && RN.Settings?.get) {
            const rec = RN.Settings.get('tm_suppressed');
            if (rec && typeof rec === 'string') {
              const [name, site, reason, at] = rec.split('|');
              if (Date.now() - Number(at || 0) < 24 * 3600 * 1000) {
                line = `native ${site}: ${name}`;
                parts.push(`[native ${new Date(Number(at)).toLocaleTimeString()}] ${site} threw ${name}: ${reason}`);
              }
            }
          }
        } catch {}
        // 1) Our own fatal-error record (written by the _layout global handler
        //    at the moment a fatal JS error happens — survives relaunch).
        try {
          const AsyncStorage = require('@react-native-async-storage/async-storage').default;
          const raw = await AsyncStorage.getItem('last_fatal_error');
          if (raw) {
            const rec = JSON.parse(raw);
            if (rec && Date.now() - (rec.at || 0) < 24 * 3600 * 1000) {
              line = String(rec.message || 'unknown');
              parts.push(`[fatal js ${new Date(rec.at).toLocaleTimeString()}] ${rec.message}\n${rec.stack || ''}`);
            }
          }
        } catch {}
        // 2) expo-updates' own device log.
        try {
          const Updates = require('expo-updates');
          if (Updates?.readLogEntriesAsync) {
            const entries = await Updates.readLogEntriesAsync(6 * 3600 * 1000);
            const bad = (entries || []).filter((e: any) => e?.level === 'error' || e?.level === 'fatal');
            if (bad.length) {
              if (!line) line = String(bad[bad.length - 1].message || bad[bad.length - 1].code || 'unknown');
              parts.push(bad.slice(-5).map((e: any) =>
                `[${e.level}] ${new Date(e.timestamp).toLocaleTimeString()} ${e.code ?? ''} ${e.message ?? ''}`).join('\n\n'));
            }
          }
        } catch {}
        if (!line) return;
        diagFull.current = parts.join('\n\n────────\n\n');
        setDiagLine(line.slice(0, 110));
      } catch { /* diagnostics must never break the auth screen */ }
    })();
  }, []);
  const showDiagDetail = () => {
    try { Alert.alert('Last recorded error', diagFull.current || diagLine || ''); } catch {}
  };

  // ── C.2 — Google Sign-In ──────────────────────────────────────────────────
  const [request, response, promptAsync] = Google.useAuthRequest({
    androidClientId: envClientId(process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID_ANDROID) ?? GOOGLE_CLIENT_IDS.android,
    iosClientId:     envClientId(process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID_IOS)     ?? GOOGLE_CLIENT_IDS.ios,
    webClientId:     envClientId(process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID_WEB)     ?? GOOGLE_CLIENT_IDS.web,
  });

  useEffect(() => {
    if (response?.type === 'success') {
      const idToken = (response as any).authentication?.idToken ?? response.params?.id_token;
      if (idToken) handleGoogleCallback(idToken);
    }
  }, [response]);

  async function handleGoogleSignIn() {
    if (!request) {
      // request is null only during the brief render before expo-auth-session
      // finishes building the auth URL; this state is transient on first load.
      return;
    }
    setGoogleLoading(true);
    try {
      await promptAsync();
    } finally {
      setGoogleLoading(false);
    }
  }

  async function handleGoogleCallback(idToken: string) {
    setGoogleLoading(true);
    setError(null);
    try {
      const result = await authFetch('/social', { provider: 'google', token: idToken });
      await handleAuthSuccess(result);
    } catch (e: any) {
      Alert.alert(
        'Google Sign-In',
        e.message || 'Google sign-in failed. Please try again or use email.',
        [
          { text: 'Try Email', onPress: () => slideIn('register'), style: 'default' },
          { text: 'OK', style: 'cancel' },
        ],
      );
    } finally {
      setGoogleLoading(false);
    }
  }

  const slideIn = (toMode: 'login' | 'register') => {
    Animated.sequence([
      Animated.timing(slideAnim, { toValue: -24, duration: 110, useNativeDriver: true, easing: Easing.in(Easing.ease) }),
      Animated.timing(slideAnim, { toValue: 0,   duration: 190, useNativeDriver: true, easing: Easing.out(Easing.ease) }),
    ]).start();
    setMode(toMode);
    setError(null);
  };

  const comingSoon = (provider: string) => {
    Alert.alert(
      `${provider} Sign-In`,
      `${provider} sign-in is coming soon!\n\nFor now, tap "Continue with Email" to create a free account.`,
      [
        { text: 'Continue with Email', onPress: () => slideIn('register'), style: 'default' },
        { text: 'Cancel', style: 'cancel' },
      ],
    );
  };

  // ── Apple Sign-In ──────────────────────────────────────────────────────────
  async function handleAppleSignIn() {
    // Check if Apple Sign-In is available on this device / iOS version
    try {
      const available = await AppleAuthentication.isAvailableAsync();
      if (!available) {
        Alert.alert(
          'Apple Sign-In Unavailable',
          'Apple Sign-In requires iOS 13 or later on a physical device. Please use email to create your account.',
          [
            { text: 'Continue with Email', onPress: () => slideIn('register'), style: 'default' },
            { text: 'Cancel', style: 'cancel' },
          ],
        );
        return;
      }
    } catch {
      // isAvailableAsync not supported on this platform — silently fall through
    }

    setAppleLoading(true);
    setError(null);
    try {
      const credential = await AppleAuthentication.signInAsync({
        requestedScopes: [
          AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
          AppleAuthentication.AppleAuthenticationScope.EMAIL,
        ],
      });

      // Build the name — Apple only provides it on FIRST sign-in
      const givenName  = credential.fullName?.givenName  ?? '';
      const familyName = credential.fullName?.familyName ?? '';

      const result = await authFetch('/social', {
        provider:  'apple',
        token:     credential.identityToken,
        // Lets the backend obtain a revocable token, so deleting the account
        // can also revoke the Apple sign-in (App Store requirement).
        authorization_code: credential.authorizationCode ?? undefined,
        user_data: {
          name:  { firstName: givenName, lastName: familyName },
          email: credential.email ?? undefined,
        },
      });
      await handleAuthSuccess(result);
    } catch (e: any) {
      // ERR_REQUEST_CANCELED / ERR_CANCELED = user dismissed the native sheet — silent
      if (e?.code === 'ERR_REQUEST_CANCELED' || e?.code === 'ERR_CANCELED') return;
      // Any other error (e.g., no Apple ID configured, network timeout) → friendly alert
      Alert.alert(
        'Apple Sign-In',
        'There was an issue completing Apple Sign-In. Please try again or use email instead.',
        [
          { text: 'Try Again', style: 'default' },
          { text: 'Use Email', onPress: () => slideIn('register') },
        ],
      );
    } finally {
      setAppleLoading(false);
    }
  }

  // ── Email submit ───────────────────────────────────────────────────────────
  async function handleSubmit() {
    setError(null);
    const emailTrimmed = email.trim().toLowerCase();
    if (!emailTrimmed || !password) {
      setError('Please enter your email and password.');
      return;
    }
    if (mode === 'register' && password.length < 8) {
      setError('Password must be at least 8 characters.');
      return;
    }
    // Audit Bug #10 fix: enforce name on register so the backend doesn't
    // silently substitute the email prefix as the name (which would show up
    // as "john" instead of the user's chosen name in the Home greeting).
    if (mode === 'register' && !name.trim()) {
      setError('Please enter your name.');
      return;
    }
    setLoading(true);
    try {
      const endpoint = mode === 'register' ? '/register' : '/login';
      const body = mode === 'register'
        ? { email: emailTrimmed, password, name: name.trim(), marketingOptIn }
        : { email: emailTrimmed, password };
      const result = await authFetch(endpoint, body);
      await handleAuthSuccess(result);
    } catch (e: any) {
      setError(e.message || 'Authentication failed. Please try again.');
    } finally {
      setLoading(false);
    }
  }

  // ── Render: Choose mode ────────────────────────────────────────────────────
  if (mode === 'choose') {
    return (
      <View style={[s.root, { paddingTop: insets.top + 32 }]}>
        {/* Logo */}
        <View style={s.logoArea}>
          <Image
            accessibilityLabel="The Program logo"
            source={require('../assets/logo-full.png')}
            resizeMode="contain"
            style={{ width: 180, height: 140, alignSelf: 'center', marginBottom: 8 }}
          />
          <Text style={s.logoSubtitle}>Built for athletes who train with intent.</Text>
        </View>

        {/* Social buttons */}
        <View style={s.socialSection}>

          {/* ── Apple Sign-In (iOS only) ── */}
          {Platform.OS === 'ios' && (
            <SocialButton
              icon="apple"
              label="Sign in with Apple"
              color="#FFFFFF"
              onPress={handleAppleSignIn}
              showBadge={false}
              loading={appleLoading}
            />
          )}

          {/* Google — C.2 wired (EXPO_PUBLIC_GOOGLE_CLIENT_ID_* configured) */}
          <SocialButton
            icon="google"
            label="Continue with Google"
            color="#4285F4"
            onPress={handleGoogleSignIn}
            showBadge={false}
            loading={googleLoading}
            disabled={googleLoading}
          />
        </View>

        {/* Divider */}
        <View style={s.dividerRow}>
          <View style={s.dividerLine} />
          <Text style={s.dividerText}>or</Text>
          <View style={s.dividerLine} />
        </View>

        {/* Email CTA */}
        <TouchableOpacity style={s.emailBtn} onPress={() => slideIn('register')} activeOpacity={0.85} accessibilityRole="button" accessibilityLabel="Continue with email">
          <MaterialCommunityIcons name="email-outline" size={18} color={GOLD} />
          <Text style={s.emailBtnText}>Continue with Email</Text>
        </TouchableOpacity>

        <TouchableOpacity onPress={() => slideIn('login')} style={s.loginLink} accessibilityRole="button" accessibilityLabel="Sign in">
          <Text style={s.loginLinkText}>
            Already have an account?{'  '}
            <Text style={{ color: GOLD }}>Sign in</Text>
          </Text>
        </TouchableOpacity>

        <View style={[s.legalWrap, { marginBottom: insets.bottom + 16 }]}>
          <Text style={s.legalText}>By continuing, you agree to our </Text>
          <TouchableOpacity onPress={() => Linking.openURL('https://theprogramapp.com/terms')} accessibilityRole="link" accessibilityLabel="Terms of Service">
            <Text style={s.legalLink}>Terms of Service</Text>
          </TouchableOpacity>
          <Text style={s.legalText}> and </Text>
          <TouchableOpacity onPress={() => Linking.openURL('https://theprogramapp.com/privacy')} accessibilityRole="link" accessibilityLabel="Privacy Policy">
            <Text style={s.legalLink}>Privacy Policy</Text>
          </TouchableOpacity>
          <Text style={s.legalText}>.</Text>
        </View>

        {diagLine ? (
          <TouchableOpacity onPress={showDiagDetail} accessibilityRole="button" accessibilityLabel="Show error details">
            <Text style={[s.legalText, { textAlign: 'center', marginTop: 6, opacity: 0.55 }]} numberOfLines={2}>
              ⚠ Last error: {diagLine}
            </Text>
          </TouchableOpacity>
        ) : null}
      </View>
    );
  }

  // ── Render: Email form ─────────────────────────────────────────────────────
  return (
    <KeyboardAvoidingView
      style={s.root}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <ScrollView
        contentContainerStyle={[s.formContainer, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 32 }]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <TouchableOpacity style={s.backBtn} onPress={() => { setMode('choose'); setError(null); }} accessibilityRole="button" accessibilityLabel="Back">
          <MaterialCommunityIcons name="arrow-left" size={20} color={MUTED} />
          <Text style={s.backBtnText}>Back</Text>
        </TouchableOpacity>

        <View style={s.logoArea}>
          <Image
            accessibilityLabel="The Program logo"
            source={require('../assets/logo-full.png')}
            resizeMode="contain"
            style={{ width: 140, height: 110, alignSelf: 'center', marginBottom: 8 }}
          />
          <Text style={s.logoTitle}>{mode === 'register' ? 'Create account' : 'Welcome back'}</Text>
          <Text style={s.logoSubtitle}>
            {mode === 'register' ? 'Start your 12-month training calendar.' : 'Sign in to your account.'}
          </Text>
        </View>

        <Animated.View style={[s.formCard, { transform: [{ translateY: slideAnim }] }]}>
          {error && (
            <View style={s.errorBox}>
              <MaterialCommunityIcons name="alert-circle-outline" size={16} color={RED} />
              <Text style={s.errorText}>{error}</Text>
            </View>
          )}

          {mode === 'register' && (
            <View style={s.inputGroup}>
              <Text style={s.inputLabel}>FULL NAME</Text>
              <TextInput
                style={s.input}
                placeholder="Your full name"
                placeholderTextColor={MUTED}
                value={name}
                onChangeText={setName}
                autoCapitalize="words"
                returnKeyType="next"
              />
            </View>
          )}

          <View style={s.inputGroup}>
            <Text style={s.inputLabel}>EMAIL</Text>
            <TextInput
              style={s.input}
              placeholder="you@example.com"
              placeholderTextColor={MUTED}
              value={email}
              onChangeText={setEmail}
              autoCapitalize="none"
              keyboardType="email-address"
              autoComplete="email"
              textContentType="emailAddress"
              accessibilityLabel="Email"
              returnKeyType="next"
            />
          </View>

          <View style={s.inputGroup}>
            <Text style={s.inputLabel}>PASSWORD</Text>
            <View style={s.passwordRow}>
              <TextInput
                style={[s.input, s.passwordInput]}
                placeholder={mode === 'register' ? 'At least 8 characters' : 'Your password'}
                placeholderTextColor={MUTED}
                value={password}
                onChangeText={setPassword}
                secureTextEntry={!showPw}
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                textContentType={mode === 'register' ? 'newPassword' : 'password'}
                accessibilityLabel="Password"
                returnKeyType="done"
                onSubmitEditing={handleSubmit}
              />
              <TouchableOpacity style={s.eyeBtn} onPress={() => setShowPw(v => !v)} accessibilityRole="button" accessibilityLabel={showPw ? 'Hide password' : 'Show password'}>
                <MaterialCommunityIcons name={showPw ? 'eye-off' : 'eye'} size={20} color={MUTED} />
              </TouchableOpacity>
            </View>
            {mode === 'login' && (
              <TouchableOpacity
                onPress={() => router.push({
                  pathname: '/forgot-password' as any,
                  params: email.trim() ? { email: email.trim() } : {},
                })}
                style={{ alignSelf: 'flex-end', paddingVertical: 8 }}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Forgot password"
              >
                <Text style={{ color: MUTED, fontSize: 13 }}>Forgot password?</Text>
              </TouchableOpacity>
            )}
          </View>

          {mode === 'register' && (
            <TouchableOpacity
              style={s.consentRow}
              onPress={() => setMarketingOptIn(v => !v)}
              activeOpacity={0.7}
              hitSlop={8}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: marketingOptIn }}
              accessibilityLabel="Email me training tips, updates and offers"
            >
              <MaterialCommunityIcons
                name={marketingOptIn ? 'checkbox-marked' : 'checkbox-blank-outline'}
                size={22}
                color={marketingOptIn ? GOLD : MUTED}
              />
              <Text style={s.consentText}>Email me training tips, updates and offers</Text>
            </TouchableOpacity>
          )}

          <TouchableOpacity
            style={[s.submitBtn, loading && s.submitBtnDisabled]}
            onPress={handleSubmit}
            disabled={loading}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel={mode === 'register' ? 'Create Account' : 'Sign In'}
          >
            {loading
              ? <ActivityIndicator size="small" color="#0A0A0C" />
              : <Text style={s.submitBtnText}>{mode === 'register' ? 'Create Account' : 'Sign In'}</Text>
            }
          </TouchableOpacity>

          <TouchableOpacity
            style={s.switchLink}
            onPress={() => slideIn(mode === 'register' ? 'login' : 'register')}
            accessibilityRole="button"
            accessibilityLabel={mode === 'register' ? 'Sign in instead' : 'Create an account'}
          >
            <Text style={s.switchLinkText}>
              {mode === 'register' ? 'Already have an account?  ' : "Don't have an account?  "}
              <Text style={{ color: GOLD }}>
                {mode === 'register' ? 'Sign in' : 'Create one'}
              </Text>
            </Text>
          </TouchableOpacity>
        </Animated.View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  root:       { flex: 1, backgroundColor: BG },

  // Logo
  logoArea:   { alignItems: 'center', paddingHorizontal: 24, marginBottom: 40 },
  logoIcon:   {
    width: 72, height: 72, borderRadius: 36,
    backgroundColor: GOLD + '18', borderWidth: 1.5, borderColor: GOLD + '55',
    justifyContent: 'center', alignItems: 'center', marginBottom: 16,
  },
  logoTitle:    { fontSize: 28, fontWeight: '800' as any, color: WHITE, letterSpacing: -0.5, marginBottom: 8 },
  logoSubtitle: { fontSize: 14, color: MUTED, textAlign: 'center', lineHeight: 20 },

  // Social buttons
  socialSection: { paddingHorizontal: 24, gap: 12, marginBottom: 28 },

  // Apple Sign-In — black bg, Apple HIG required
  appleCustomBtn: {
    width: '100%', height: 50,
    backgroundColor: '#000000',
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  appleCustomText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '600' as any,
    letterSpacing: 0.1,
  },
  // Generic social (Google / Facebook)
  socialBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 12,
    backgroundColor: SURFACE, borderRadius: 12,
    paddingVertical: 14, paddingHorizontal: 16, borderWidth: 1,
  },
  socialBtnText:   { flex: 1, fontSize: 15, fontWeight: '600' as any, color: WHITE },
  comingSoonBadge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6, borderWidth: 1 },
  comingSoonText:  { fontSize: 10, fontWeight: '700' as any, letterSpacing: 0.5 },

  // Divider
  dividerRow:  { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 24, marginBottom: 20, gap: 12 },
  dividerLine: { flex: 1, height: 1, backgroundColor: BORDER },
  dividerText: { fontSize: 12, color: MUTED, fontWeight: '600' as any },

  // Email CTA
  emailBtn: {
    marginHorizontal: 24, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10,
    backgroundColor: GOLD + '18', borderWidth: 1, borderColor: GOLD + '55',
    borderRadius: 12, paddingVertical: 14, marginBottom: 16,
  },
  emailBtnText: { fontSize: 15, fontWeight: '700' as any, color: GOLD },

  // Links
  loginLink:     { alignItems: 'center', paddingVertical: 8 },
  loginLinkText: { fontSize: 14, color: MUTED },
  legalWrap:     { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', paddingHorizontal: 32, marginTop: 'auto', paddingTop: 20 },
  legalText:     { fontSize: 11, color: MUTED + '99' },
  legalLink:     { fontSize: 11, color: GOLD, textDecorationLine: 'underline' },

  // Email form
  formContainer: { flexGrow: 1, paddingHorizontal: 24 },
  formCard:      { backgroundColor: SURFACE, borderRadius: 16, padding: 20, borderWidth: 1, borderColor: BORDER, gap: 16 },
  backBtn:       { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 24, paddingVertical: 4 },
  backBtnText:   { fontSize: 14, color: MUTED },
  errorBox:      { flexDirection: 'row', alignItems: 'flex-start', gap: 8, backgroundColor: RED + '18', borderRadius: 8, padding: 12, borderWidth: 1, borderColor: RED + '33' },
  errorText:     { flex: 1, fontSize: 13, color: RED, lineHeight: 18 },
  inputGroup:    { gap: 6 },
  inputLabel:    { fontSize: 10, fontWeight: '800' as any, color: MUTED, letterSpacing: 1.5 },
  input:         { backgroundColor: BG, borderRadius: 10, borderWidth: 1, borderColor: BORDER, paddingVertical: 13, paddingHorizontal: 14, fontSize: 15, color: WHITE },
  passwordRow:   { position: 'relative' },
  passwordInput: { paddingRight: 48 },
  eyeBtn:        { position: 'absolute', right: 12, top: 0, bottom: 0, justifyContent: 'center' },
  consentRow:    { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 2 },
  consentText:   { flex: 1, fontSize: 13, color: MUTED, lineHeight: 18 },
  submitBtn:     { backgroundColor: GOLD, borderRadius: 12, paddingVertical: 15, alignItems: 'center', marginTop: 4 },
  submitBtnDisabled: { opacity: 0.7 },
  submitBtnText: { fontSize: 16, fontWeight: '800' as any, color: '#0A0A0C' },
  switchLink:    { alignItems: 'center', paddingVertical: 4 },
  switchLinkText:{ fontSize: 14, color: MUTED },
});

