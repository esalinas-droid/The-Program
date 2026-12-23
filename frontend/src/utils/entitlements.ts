/**
 * entitlements.ts — client-side view of the paid tier.
 *
 * The backend (fed by RevenueCat's webhook) is the source of truth; this
 * caches its answer so gates render instantly and the app still works
 * offline. Until the paid tier launches, everyone reads as 'free' and no
 * gate should block existing behavior — gating screens check hasPro() only
 * once Eric flips the paywall on.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { billingApi } from './api';

const CACHE_KEY = 'entitlement_cache_v1';
const CACHE_TTL_MS = 10 * 60 * 1000; // re-check every 10 minutes

export interface Entitlement {
  plan: 'free' | 'pro';
  expiresAt: string | null;
  fetchedAt: number;
  /** Server kill-switch: locks and paywalls show only when true. */
  enforced?: boolean;
}

let _mem: Entitlement | null = null;

export async function getEntitlement(force = false): Promise<Entitlement> {
  const now = Date.now();
  if (!force && _mem && now - _mem.fetchedAt < CACHE_TTL_MS) return _mem;
  if (!force && !_mem) {
    try {
      const raw = await AsyncStorage.getItem(CACHE_KEY);
      if (raw) {
        const cached = JSON.parse(raw) as Entitlement;
        _mem = cached;
        if (now - cached.fetchedAt < CACHE_TTL_MS) return cached;
      }
    } catch {}
  }
  try {
    const res = await billingApi.entitlement();
    const ent: Entitlement = {
      plan: res.plan,
      expiresAt: res.expiresAt,
      fetchedAt: now,
      enforced: (res as any).enforced === true,
    };
    _mem = ent;
    AsyncStorage.setItem(CACHE_KEY, JSON.stringify(ent)).catch(() => {});
    return ent;
  } catch {
    // Offline / backend older than this code: last known answer, else free.
    return _mem ?? { plan: 'free', expiresAt: null, fetchedAt: 0 };
  }
}

export async function hasPro(): Promise<boolean> {
  return (await getEntitlement()).plan === 'pro';
}

/** Call after a successful purchase/restore so gates update immediately. */
export async function refreshEntitlement(): Promise<Entitlement> {
  return getEntitlement(true);
}

/** The backend answers 402 when a paid feature is tapped by a free account
 *  (only while billing is enforced). api() folds status into the message. */
export function isPaymentRequired(err: unknown): boolean {
  return err instanceof Error && /\berror 402\b/.test(err.message);
}

/** Backend fair-use caps answer 429 (e.g. the coach chat daily limit). */
export function isRateLimited(err: unknown): boolean {
  return err instanceof Error && /\berror 429\b/.test(err.message);
}

/** The backend's human-readable `detail` from an api() error, if present. */
export function apiErrorDetail(err: unknown): string | null {
  if (!(err instanceof Error)) return null;
  const m = err.message.match(/error \d+: ([\s\S]*)$/);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    return typeof parsed?.detail === 'string' ? parsed.detail : null;
  } catch {
    return null;
  }
}

const OFFER_SHOWN_KEY = 'paywall_offer_shown_v1';

/** The one unprompted paid offer: after workout 1, once ever. Returns true
 *  exactly once per account state (free + enforced), marking it shown. */
export async function shouldOfferPaywallAfterWorkout(): Promise<boolean> {
  try {
    const ent = await getEntitlement();
    if (!ent.enforced || ent.plan === 'pro') return false;
    if (await AsyncStorage.getItem(OFFER_SHOWN_KEY)) return false;
    await AsyncStorage.setItem(OFFER_SHOWN_KEY, '1');
    return true;
  } catch {
    return false;
  }
}
