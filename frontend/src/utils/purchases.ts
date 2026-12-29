/**
 * purchases.ts — thin wrapper around react-native-purchases (RevenueCat).
 *
 * The native module only exists in binaries built AFTER the dependency was
 * added, and this code also ships by OTA to older binaries — so everything
 * loads the SDK lazily inside try/catch and degrades to "unavailable"
 * instead of crashing. Real purchases need a new EAS build; in Expo Go the
 * SDK runs in preview (mock) mode.
 */

import { Platform } from 'react-native';

// Public SDK keys (safe to embed — these are not secrets; the secret keys
// stay in the RevenueCat dashboard). Fill in once Eric creates the
// RevenueCat project: Project settings → API keys → "Public app-specific
// API keys".
const RC_API_KEY_IOS = 'appl_JvQFDNaXGiTDDPFzvgNyhvxLsYT';
const RC_API_KEY_ANDROID = '';

let _purchases: any | null | undefined; // undefined = not tried, null = unavailable
let _configured = false;

function loadSdk(): any | null {
  if (_purchases !== undefined) return _purchases;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('react-native-purchases');
    _purchases = mod?.default ?? mod;
  } catch {
    _purchases = null; // old binary without the native module, or dep absent
  }
  return _purchases;
}

export function purchasesAvailable(): boolean {
  return loadSdk() != null && !!(Platform.OS === 'ios' ? RC_API_KEY_IOS : RC_API_KEY_ANDROID);
}

/** Configure once per app run, tied to our own userId so RevenueCat's
 *  webhook events carry it back to the backend. Safe to call repeatedly;
 *  a different userId after the first configure switches the RevenueCat
 *  customer with logIn (sign-out then another account, same app run). */
let _configuredUserId: string | null = null;
export async function configurePurchases(userId: string): Promise<boolean> {
  const Purchases = loadSdk();
  const apiKey = Platform.OS === 'ios' ? RC_API_KEY_IOS : RC_API_KEY_ANDROID;
  if (!Purchases || !apiKey) return false;
  try {
    if (!_configured) {
      Purchases.configure({ apiKey, appUserID: userId });
      _configured = true;
      _configuredUserId = userId;
    } else if (_configuredUserId !== userId) {
      await Purchases.logIn(userId);
      _configuredUserId = userId;
    }
    return true;
  } catch {
    return false;
  }
}

/** Eager account registration (app start / sign-in), as opposed to the lazy
 *  configure when the paywall opens. OFF for good (Dec 25, after two
 *  attempts): eager configure shipped to build 42 as update 01a2af4a and
 *  produced a fatal JS error - black screen at sign-out, then expo-updates
 *  ErrorRecovery crash-looping the next launches. The exact JS failure is
 *  not yet identified, so this stays off until it can be debugged on a
 *  device. Accounts register with RevenueCat via the paywall (deep link
 *  theprogram://paywall) or by creating the customer in the RC dashboard
 *  by userId. Do not flip this back without on-device verification. */
const EAGER_REGISTRATION = false;
export async function registerPurchasesAccount(userId: string): Promise<boolean> {
  if (!EAGER_REGISTRATION) return false;
  return configurePurchases(userId);
}

export interface PaywallPackage {
  identifier: string;           // e.g. "$rc_annual", "$rc_monthly"
  title: string;                // store product title
  priceString: string;          // localized, e.g. "$79.99"
  period: 'yearly' | 'monthly' | 'other';
  rcPackage: any;               // pass back to purchase()
}

/** Current offering's packages, yearly first; [] when the offering is empty.
 *  Store/network failures THROW (with RevenueCat's e.code when it has one)
 *  so the paywall can say why plans didn't load instead of guessing. */
export async function getPaywallPackages(): Promise<PaywallPackage[]> {
  const Purchases = loadSdk();
  if (!Purchases || !_configured) throw new Error('purchases not configured');
  const offerings = await Purchases.getOfferings();
  const pkgs = offerings?.current?.availablePackages ?? [];
  const mapped: PaywallPackage[] = pkgs.map((p: any) => ({
    identifier: p.identifier,
    title: p.product?.title ?? '',
    priceString: p.product?.priceString ?? '',
    period:
      p.packageType === 'ANNUAL' ? 'yearly'
      : p.packageType === 'MONTHLY' ? 'monthly'
      : 'other',
    rcPackage: p,
  }));
  mapped.sort((a, b) => (a.period === 'yearly' ? -1 : b.period === 'yearly' ? 1 : 0));
  return mapped;
}

/** Returns ok when the store sheet completed and the user was charged.
 *  purchasePackage resolving IS the success signal: a failure or a cancel
 *  rejects instead. Consumables (import packs) are not attached to any
 *  entitlement, so demanding an active entitlement here would call a real,
 *  charged pack purchase a failure. The backend learns about every purchase
 *  from RevenueCat's webhook, not from here. */
export async function purchase(pkg: PaywallPackage): Promise<{ ok: boolean; cancelled: boolean }> {
  const Purchases = loadSdk();
  if (!Purchases || !_configured) return { ok: false, cancelled: false };
  try {
    await Purchases.purchasePackage(pkg.rcPackage);
    return { ok: true, cancelled: false };
  } catch (e: any) {
    return { ok: false, cancelled: !!e?.userCancelled };
  }
}

export async function restorePurchases(): Promise<boolean> {
  const Purchases = loadSdk();
  if (!Purchases || !_configured) return false;
  try {
    const customerInfo = await Purchases.restorePurchases();
    return Object.keys(customerInfo?.entitlements?.active ?? {}).length > 0;
  } catch {
    return false;
  }
}
