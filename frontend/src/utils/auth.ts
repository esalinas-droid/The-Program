/**
 * Auth utilities — JWT token storage and user session management.
 * Keeps an in-memory cache to avoid AsyncStorage read latency on every API call.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const TOKEN_KEY = 'auth_token';
const USER_KEY  = 'auth_user';

let _cachedToken: string | null | undefined = undefined; // undefined = not yet loaded

// ── Token ─────────────────────────────────────────────────────────────────────

export async function getAuthToken(): Promise<string | null> {
  if (_cachedToken !== undefined) return _cachedToken;
  _cachedToken = await AsyncStorage.getItem(TOKEN_KEY);
  return _cachedToken ?? null;
}

export async function setAuthToken(token: string | null): Promise<void> {
  _cachedToken = token;
  if (token) {
    await AsyncStorage.setItem(TOKEN_KEY, token);
  } else {
    await AsyncStorage.removeItem(TOKEN_KEY);
    await AsyncStorage.removeItem(USER_KEY);
  }
}

export function invalidateTokenCache(): void {
  _cachedToken = undefined;
}

// ── User ──────────────────────────────────────────────────────────────────────

export interface AuthUser {
  userId:             string;
  email:              string;
  name:               string;
  authProvider:       string;
  onboardingComplete: boolean;
  emailVerified:      boolean;
  marketingOptIn:     boolean;
  subscriptionTier:   string;
}

export async function getStoredUser(): Promise<AuthUser | null> {
  try {
    const raw = await AsyncStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function storeUser(user: AuthUser): Promise<void> {
  await AsyncStorage.setItem(USER_KEY, JSON.stringify(user));
}

/**
 * Sign-out wipe that never calls the native delete path. Every sign-out
 * crash variant today (Dec 25) involved AsyncStorage key REMOVAL, while
 * setItem (every sign-in) has never crashed, so this overwrites the keys
 * with '' instead. All readers treat '' exactly like absent: getAuthToken
 * and getStoredUser falsy-guard before use.
 */
export async function blankAuth(): Promise<void> {
  _cachedToken = null;
  try { await AsyncStorage.setItem(TOKEN_KEY, ''); } catch {}
  try { await AsyncStorage.setItem(USER_KEY, ''); } catch {}
}

export async function clearAuth(): Promise<void> {
  _cachedToken = null;
  // One key at a time instead of multiRemove: every native sign-out crash
  // (Dec 24, Dec 25) died in a native exception thrown during the batched
  // wipe, which React Native converts off-thread and corrupts the JS heap.
  // Single removes keep each native call small and isolated.
  try { await AsyncStorage.removeItem(TOKEN_KEY); } catch {}
  try { await AsyncStorage.removeItem(USER_KEY); } catch {}
}

// ── Session Check ─────────────────────────────────────────────────────────────

export async function isAuthenticated(): Promise<boolean> {
  const token = await getAuthToken();
  return !!token;
}
