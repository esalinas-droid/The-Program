import React, { useState, useEffect, useCallback } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, SafeAreaView,
  Alert, Switch, ActivityIndicator, TextInput, Modal, Platform,
  KeyboardAvoidingView, Image, Linking,
} from 'react-native';
import { useRouter, useFocusEffect, useLocalSearchParams } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { COLORS, SPACING, FONTS, RADIUS } from '../src/constants/theme';
import { getProfile, saveProfile, clearAthleteLocalState, blankAthleteLocalState } from '../src/utils/storage';
import { profileApi, planApi, authApi, coachApi, calendarApi, InjuryPreviewResult } from '../src/utils/api';
import { TOUR_VERSION_CONSTANT } from '../src/components/TourOverlay';
import { AthleteProfile, InjuryDetail } from '../src/types';
import { clearAuth, blankAuth, getStoredUser, getAuthToken } from '../src/utils/auth';
import { getEntitlement, importMeter, importNoun, ImportMeter } from '../src/utils/entitlements';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import Constants from 'expo-constants';
import * as Updates from 'expo-updates';
import AskCoachButton from '../src/components/AskCoachButton';
import { rescheduleTrainingRemindersIfActive, scheduleDailyReminder, scheduleStandingRestRemindersUtil, cancelStandingRestRemindersUtil, getStandingRestReminder } from '../src/utils/notifications';

// ── Constants ─────────────────────────────────────────────────────────────────

// "The Program · v1.0.3 (39) · ota a1b2c3d4" — the ota tag only appears when the
// app is running an over-the-air update instead of the store build's bundled JS.
function appVersionLabel(): string {
  // The bundled app.json is the source of truth: web builds can serve a
  // Constants.expoConfig serialized by an older build pipeline (it read
  // v1.0.0 on the preview while app.json said 1.0.3), so Constants is only
  // the fallback.
  const version = (require('../app.json') as any)?.expo?.version
    || Constants.expoConfig?.version
    || '1.0.3';
  const buildNum = Constants.expoConfig?.ios?.buildNumber;
  let label = `The Program  ·  v${version}${buildNum ? ` (${buildNum})` : ''}`;
  try {
    if (!Updates.isEmbeddedLaunch && Updates.updateId) {
      label += `  ·  ota ${Updates.updateId.slice(0, 8)}`;
    }
  } catch {
    // expo-updates is unavailable on web / in Expo Go — footer just omits the tag
  }
  return label;
}

// Merge rich injuryDetails with legacy injuryFlags (flags without a detail
// entry are treated as active/moderate) into a single editable list.
function mergeInjuryDetails(p: AthleteProfile | null): InjuryDetail[] {
  const dets: InjuryDetail[] = (p?.injuryDetails || []).map(d => {
    const out: InjuryDetail = {
      name: d.name,
      status: d.status || 'active',
      severity: d.severity || 'moderate',
    };
    if (typeof (d as any).painLevel === 'number') out.painLevel   = (d as any).painLevel;
    if (typeof (d as any).painLevelAt === 'string') out.painLevelAt = (d as any).painLevelAt;
    return out;
  });
  const known = new Set(dets.map(d => d.name.toLowerCase()));
  (p?.injuryFlags || []).forEach(f => {
    if (f && !known.has(f.toLowerCase())) dets.push({ name: f, status: 'active', severity: 'moderate' });
  });
  return dets;
}

const ALL_INJURIES = [
  'Shoulder (general)',         'Rotator Cuff',
  'Elbow (tendinitis/pain)',    'Wrist / Forearm',
  'Upper Back / Thoracic',      'Lower Back / Lumbar',
  'SI Joint / Pelvis',          'Hip / Hip Flexor',
  'Groin / Adductor',           'Knee (general)',
  'Patellar Tendinitis',        'Ankle / Foot',
  'Hamstring',                  'Quad / Patellar',
  'Bicep (tendon)',             'Tricep (tendon)',
  'Neck / Cervical',            'Hernia / Core',
  'Nerve / Sciatica',           'Post-Surgical Rehab',
  'Chronic / Systemic Pain',
];

const ALL_WEAKNESSES = [
  'Off the chest / bottom ROM',
  'Tricep lockout (top half)',
  'Shoulder girdle / pec tie-in',
  'Off the floor (deadlift / clean)',
  'Knee / hip transition (mid-pull)',
  'Lockout / hip drive (deadlift)',
  'Squat depth / the hole',
  'Upper back rounding under load',
  'Core stability / bracing',
  'Hip mobility / achieving depth',
  'Shoulder / overhead mobility',
  'Overhead lockout & stability',
  'Pressing strength (general upper)',
  'Posterior chain (hamstrings/glutes)',
  'Grip strength / forearm endurance',
  'Conditioning / work capacity',
  'Mental / confidence under maximal',
];

const EXPERIENCE_LEVELS = ['Beginner', 'Intermediate', 'Advanced', 'Elite'];

// ── Helpers ───────────────────────────────────────────────────────────────────

function getInitials(name?: string): string {
  if (!name) return '?';
  const parts = name.trim().split(' ');
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return name.substring(0, 2).toUpperCase();
}

function formatDate(dateStr?: string): string {
  if (!dateStr) return '—';
  try {
    return new Date(dateStr).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  } catch { return dateStr; }
}

// ── Main Component ────────────────────────────────────────────────────────────

export default function SettingsScreen() {
  const router = useRouter();

  // ── Profile state ──────────────────────────────────────────────────────────
  const [profile,        setProfile]        = useState<AthleteProfile | null>(null);
  const [authUser,       setAuthUser]       = useState<{ email?: string; name?: string } | null>(null);
  const [loading,        setLoading]        = useState(true);
  const [saving,         setSaving]         = useState(false);
  const [marketingOptIn, setMarketingOptIn] = useState(false);
  // PROGRAM IMPORTS counter (billing-aware; hidden with billing off + no
  // packs). Fresh on every focus, so a purchase or an import just finished
  // shows at once instead of the 10-minute cache's old number.
  const [importsMeter, setImportsMeter] = useState<ImportMeter | null>(null);
  useFocusEffect(
    useCallback(() => {
      getEntitlement(true).then(e => setImportsMeter(importMeter(e))).catch(() => {});
    }, [])
  );

  // ── Inline edit state (injuries & weaknesses) ─────────────────────────────
  const [liveDetails,    setLiveDetails]    = useState<InjuryDetail[]>([]);
  const [liveWeaknesses, setLiveWeaknesses] = useState<string[]>([]);
  const [injuriesModified, setInjuriesModified] = useState(false);
  // Active injury names — what injuryFlags / plan generation see
  const liveInjuries = liveDetails.filter(d => d.status === 'active').map(d => d.name);

  // ── Coach memory transparency ("What your coach knows about you") ─────────
  const [coachMemory, setCoachMemory] = useState<string | null>(null);
  const [showCorrection, setShowCorrection] = useState(false);
  const [correctionText, setCorrectionText] = useState('');
  const [correctionSaving, setCorrectionSaving] = useState(false);
  const [correctionDone, setCorrectionDone] = useState(false);

  // ── Edit profile modal state ───────────────────────────────────────────────
  const [showEditProfile, setShowEditProfile] = useState(false);
  const [editName,        setEditName]        = useState('');
  const [editWeight,      setEditWeight]      = useState('');
  const [editExp,         setEditExp]         = useState('');

  // ── Add / Preview modals ───────────────────────────────────────────────────
  const [showAddInjury,   setShowAddInjury]   = useState(false);
  const [showAddWeakness, setShowAddWeakness] = useState(false);
  const [showPreview,     setShowPreview]     = useState(false);
  const [previewData,     setPreviewData]     = useState<InjuryPreviewResult | null>(null);
  const [previewLoading,  setPreviewLoading]  = useState(false);

  // ── Load profile ──────────────────────────────────────────────────────────
  useEffect(() => {
    (async () => {
      const user = await getStoredUser();
      if (user) {
        setAuthUser(user);
        setMarketingOptIn(user.marketingOptIn ?? false);
      }
      let p = await getProfile();
      try {
        const backendProfile = await profileApi.get();
        if (backendProfile) {
          // Server-controlled fields always win on fetch
          // (these are flags the user cannot toggle from settings)
          const SERVER_AUTHORITATIVE_FIELDS: (keyof AthleteProfile)[] = [
            'is_beta_tester',
            'training_mode',
            'has_imported_program',
            'has_completed_tour',
            'tour_version',
            'currentWeek',
            'programStartDate',
            'onboardingComplete',
            // Schedule fields — set during intake / auto-aligned by migration.
            // User cannot edit these from Settings directly; server is the only
            // source of truth (same class of bug as is_beta_tester above).
            'trainingDaysCount',
            'preferredDays',
            'avoidMovements',
            // Prompt 9B: TTS preference — server is canonical so two devices
            // stay in sync. User sets it via the toggle below which calls PUT /profile.
            'auto_play_coach_responses',
          ];

          // Start with local (preserves user-edited fields like name, weight, weaknesses)
          const merged: any = { ...backendProfile, ...p };

          // Override any server-authoritative field with the backend value
          for (const field of SERVER_AUTHORITATIVE_FIELDS) {
            if (field in backendProfile) {
              merged[field] = (backendProfile as any)[field];
            }
          }

          p = merged;
          await saveProfile(p);
        }
      } catch {}
      setProfile(p);
      setLiveDetails(mergeInjuryDetails(p));
      setLiveWeaknesses([...(p?.primaryWeaknesses || p?.weaknesses || [])]);
      setLoading(false);
      // Coach memory (non-blocking; card shows empty state on failure)
      try {
        const mem: any = await coachApi.getMemory();
        setCoachMemory(mem?.summary || null);
      } catch {}
    })();
  }, []);

  // ── Imported-plan warm-up toggle (device-local; the Today screen reads this
  //    exact key). Absent = off.
  const [autoWarmupImported, setAutoWarmupImported] = useState(false);
  useEffect(() => {
    (async () => {
      try {
        const v = await AsyncStorage.getItem('auto_warmup_imported');
        setAutoWarmupImported(v === 'true');
      } catch {}
    })();
  }, []);

  const toggleAutoWarmupImported = async (val: boolean) => {
    setAutoWarmupImported(val);
    try {
      await AsyncStorage.setItem('auto_warmup_imported', val ? 'true' : 'false');
    } catch (e) {
      console.warn('[Settings] auto warm-up pref update failed:', e);
      setAutoWarmupImported(!val);
    }
  };

  // ── Rest-over notification sound (device-local; the Today screen reads this
  //    exact key when it schedules the rest-complete notification). Absent = on.
  const [restNotifSound, setRestNotifSound] = useState(true);
  // Reminder times (Eric, Dec 24): the toggles existed but no time control.
  // timePickerFor: which reminder the inline picker is editing.
  // 'daily' | 'restday' | a JS weekday number 0–6 (per-day override picker).
  const [timePickerFor, setTimePickerFor] = useState<null | 'daily' | 'restday' | number>(null);
  // Per-day reminder times (Eric, Dec 25): collapsed by default.
  const [showPerDayTimes, setShowPerDayTimes] = useState(false);
  const [standingRestLabel2, setStandingRestLabel2] = useState<string | null>(null);
  useEffect(() => {
    getStandingRestReminder().then(r => setStandingRestLabel2(r?.label || null)).catch(() => {});
  }, []);

  const fmt12 = (h: number, m: number) => `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
  const dailyTimeParts = (() => {
    const t = String(profile?.notifications?.dailyReminderTime || '07:00').split(':');
    const h = parseInt(t[0], 10); const m = parseInt(t[1], 10);
    return { h: Number.isFinite(h) ? h : 7, m: Number.isFinite(m) ? m : 0 };
  })();

  // Per-day override map: JS getDay() keys as strings ('0'=Sun…'6'=Sat) → "HH:MM".
  const dayTimes: Record<string, string> =
    ((profile?.notifications as any)?.dailyReminderDayTimes as Record<string, string>) || {};

  const parseHHMM = (t: string | undefined, fallback: { h: number; m: number }) => {
    const parts = String(t || '').split(':');
    const h = parseInt(parts[0], 10); const m = parseInt(parts[1], 10);
    return Number.isFinite(h) && Number.isFinite(m) ? { h, m } : fallback;
  };

  const rescheduleDaily = async (notifs: any) => {
    if (!profile) return;
    if (notifs.dailyReminder ?? true) {
      try {
        await scheduleDailyReminder(
          notifs.dailyReminderTime || '07:00',
          profile.currentWeek || 1,
          profile.programStartDate || '',
          notifs.dailyReminderDayTimes || null,
        );
      } catch {}
    }
  };

  const handleSetDailyTime = async (h: number, m: number) => {
    setTimePickerFor(null);
    if (!profile) return;
    const timeStr = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    const notifs = { ...profile.notifications, dailyReminderTime: timeStr };
    await updateProfile({ notifications: notifs });
    // Re-schedule right away if the daily reminder is on (otherwise the new
    // time only takes effect the next time the toggle/app turns it on).
    await rescheduleDaily(notifs);
  };

  const handleSetDayTime = async (jsDay: number, h: number, m: number) => {
    setTimePickerFor(null);
    if (!profile) return;
    const timeStr = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    const nextMap = { ...dayTimes, [String(jsDay)]: timeStr };
    const notifs = { ...profile.notifications, dailyReminderDayTimes: nextMap } as any;
    await updateProfile({ notifications: notifs });
    await rescheduleDaily(notifs);
  };

  const handleClearDayTime = async (jsDay: number) => {
    if (!profile) return;
    const nextMap = { ...dayTimes };
    delete nextMap[String(jsDay)];
    const notifs = { ...profile.notifications, dailyReminderDayTimes: nextMap } as any;
    await updateProfile({ notifications: notifs });
    await rescheduleDaily(notifs);
  };

  const handleSetRestDayTime = async (h: number, m: number) => {
    setTimePickerFor(null);
    const label = fmt12(h, m);
    const res = await scheduleStandingRestRemindersUtil(h, m, label);
    if (res.status === 'ok') {
      setStandingRestLabel2(label);
      Alert.alert('Rest-day reminder set', `Every rest day (${res.restCount} day${res.restCount === 1 ? '' : 's'} this week) at ${label}.`);
    } else if (res.status === 'no-permission') {
      Alert.alert('Notifications are off', 'Enable notifications for The Program in your phone settings to get rest-day reminders.');
    } else if (res.status === 'no-plan') {
      Alert.alert('No plan sessions found this week', 'A rest-day reminder needs a plan to know which days are rest days.');
    } else {
      Alert.alert('Could not read your schedule', 'Try again in a moment.');
    }
  };

  const handleRestDayOff = async () => {
    await cancelStandingRestRemindersUtil();
    setStandingRestLabel2(null);
  };
  useEffect(() => {
    (async () => {
      try {
        const v = await AsyncStorage.getItem('rest_notif_sound');
        setRestNotifSound(v !== 'off');
      } catch {}
    })();
  }, []);

  const toggleRestNotifSound = async () => {
    const val = !restNotifSound;
    setRestNotifSound(val);
    try {
      await AsyncStorage.setItem('rest_notif_sound', val ? 'on' : 'off');
    } catch (e) {
      console.warn('[Settings] rest notification sound pref update failed:', e);
      setRestNotifSound(!val);
    }
  };

  // ── Coach memory handlers ──────────────────────────────────────────────────
  const handleSubmitCorrection = async () => {
    const text = correctionText.trim();
    if (!text || correctionSaving) return;
    setCorrectionSaving(true);
    try {
      const res: any = await coachApi.correctMemory(text);
      setCoachMemory(res?.summary || coachMemory);
      setCorrectionText('');
      setShowCorrection(false);
      setCorrectionDone(true);
      setTimeout(() => setCorrectionDone(false), 4000);
    } catch {
      Alert.alert('Error', 'Could not update coach memory. Please try again.');
    } finally {
      setCorrectionSaving(false);
    }
  };

  const handleClearMemory = () => {
    Alert.alert(
      'Clear coach memory?',
      "This permanently deletes everything your coach has learned about you from past conversations. It can't be undone.",
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Clear memory', style: 'destructive',
          onPress: async () => {
            try {
              await coachApi.clearMemory();
              setCoachMemory(null);
              setShowCorrection(false);
            } catch {
              Alert.alert('Error', 'Could not clear coach memory. Please try again.');
            }
          },
        },
      ]
    );
  };

  // ── Profile update helper ─────────────────────────────────────────────────
  async function updateProfile(updates: Partial<AthleteProfile>) {
    if (!profile) return;
    setSaving(true);

    // Snapshot current state so we can roll back if the backend call fails
    const previousProfile = profile;

    // Optimistic update — show change immediately in UI and local cache
    const updated = { ...profile, ...updates };
    setProfile(updated as AthleteProfile);
    await saveProfile(updated as AthleteProfile);

    try {
      await profileApi.update(updates);
    } catch (e) {
      // Fix A: backend sync failed — roll back both React state and AsyncStorage
      // so the UI reflects the actual persisted state (not a ghost save).
      setProfile(previousProfile);
      await saveProfile(previousProfile);
      console.warn('[Settings] Backend profile update failed — rolled back local cache:', e);
      Alert.alert(
        'Sync Failed',
        "Couldn't save changes to the server. Your local view has been reverted.\n\nTap Retry to try again.",
        [
          { text: 'Dismiss', style: 'cancel' },
          {
            text: 'Retry',
            onPress: () => updateProfile(updates),
          },
        ]
      );
    } finally {
      setSaving(false);
    }
  }

  // ── Edit profile modal ────────────────────────────────────────────────────
  const openEditProfile = () => {
    setEditName(profile?.name || authUser?.name || '');
    setEditWeight(String(profile?.currentBodyweight || ''));
    setEditExp(profile?.experience || '');
    setShowEditProfile(true);
  };

  const handleSaveProfile = async () => {
    setShowEditProfile(false);
    await updateProfile({
      name:              editName.trim() || profile?.name || '',
      currentBodyweight: parseFloat(editWeight) || profile?.currentBodyweight || 0,
      experience:        editExp || profile?.experience || '',
    });
  };

  // ── Injuries (inline, with preview flow on save) ──────────────────────────
  const markInjuriesModified = (next: InjuryDetail[]) => {
    setLiveDetails(next);
    setInjuriesModified(JSON.stringify(next) !== JSON.stringify(mergeInjuryDetails(profile)));
  };

  const handleRemoveInjury = (name: string) =>
    markInjuriesModified(liveDetails.filter(d => d.name !== name));

  const handleAddInjury = (name: string) => {
    if (!liveDetails.some(d => d.name === name)) {
      markInjuriesModified([...liveDetails, { name, status: 'active', severity: 'moderate' }]);
    }
  };

  const handleEditInjury = (name: string, patch: Partial<InjuryDetail>) =>
    markInjuriesModified(liveDetails.map(d => (d.name === name ? { ...d, ...patch } : d)));

  /** Set current pain level 0–10 for an injury; null clears it. Stamps painLevelAt. */
  const handleSetPainLevel = (name: string, level: number | null) => {
    markInjuriesModified(liveDetails.map(d => {
      if (d.name !== name) return d;
      const next: InjuryDetail = { ...d };
      if (level === null) {
        delete (next as any).painLevel;
        delete (next as any).painLevelAt;
      } else {
        next.painLevel   = Math.max(0, Math.min(10, Math.round(level)));
        next.painLevelAt = new Date().toISOString();
      }
      return next;
    }));
  };

  const activeFlagsChanged = () => {
    const nextActive = liveDetails.filter(d => d.status === 'active').map(d => d.name).sort().join();
    return nextActive !== (profile?.injuryFlags || []).slice().sort().join();
  };

  const handleSaveInjuries = async () => {
    // Severity/status-only edits don't change the program — skip preview
    if (!activeFlagsChanged()) {
      await doAcceptInjuryChanges();
      return;
    }
    setPreviewLoading(true);
    try {
      const preview = await planApi.injuryPreview(liveInjuries);
      setPreviewData(preview);
      setShowPreview(true);
    } catch {
      Alert.alert(
        'Apply Changes?',
        'Could not calculate program impact. Proceed with saving anyway?',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Apply', onPress: doAcceptInjuryChanges },
        ]
      );
    } finally {
      setPreviewLoading(false);
    }
  };

  const doAcceptInjuryChanges = async () => {
    setSaving(true);
    setShowPreview(false);
    try {
      const activeNames = liveDetails.filter(d => d.status === 'active').map(d => d.name);
      let result: any = null;
      if (activeFlagsChanged()) {
        // Swap restricted exercises in the current block for new active injuries
        result = await planApi.applyInjuryUpdate(activeNames);
      }
      // Persist rich details — backend re-derives injuryFlags from these in the same write
      await profileApi.update({ injuryDetails: liveDetails } as any);
      const updatedProfile = { ...profile!, injuryFlags: activeNames, injuryDetails: liveDetails };
      setProfile(updatedProfile as AthleteProfile);
      await saveProfile(updatedProfile as AthleteProfile);
      setInjuriesModified(false);
      const swapped = result?.exercises_swapped ?? 0;
      const msg = swapped > 0
        ? `Program updated! ${swapped} exercise${swapped > 1 ? 's' : ''} adjusted for your injuries.`
        : (result?.message || 'Injury details saved. Your coach and program will account for them.');
      Alert.alert('Changes Saved', msg, [{ text: 'Got it' }]);
    } catch {
      Alert.alert('Error', 'Could not apply changes. Please try again.');
    } finally {
      setSaving(false);
    }
  };

  // ── Weaknesses (always editable, auto-save on change) ─────────────────────
  const handleRemoveWeakness = async (w: string) => {
    const next = liveWeaknesses.filter(x => x !== w);
    setLiveWeaknesses(next);
    await updateProfile({ primaryWeaknesses: next, weaknesses: next });
  };

  const handleAddWeakness = async (w: string) => {
    if (!liveWeaknesses.includes(w)) {
      const next = [...liveWeaknesses, w];
      setLiveWeaknesses(next);
      await updateProfile({ primaryWeaknesses: next, weaknesses: next });
    }
  };

  // ── Notification + unit toggles ───────────────────────────────────────────
  const toggleUnit = () => updateProfile({ units: profile?.units === 'lbs' ? 'kg' : 'lbs' });

  const toggleNotif = (key: keyof AthleteProfile['notifications']) => {
    if (!profile) return;
    const notifs = { ...profile.notifications, [key]: !profile.notifications?.[key] };
    updateProfile({ notifications: notifs });
  };

  // ── Reset & Sign out ──────────────────────────────────────────────────────

  // ── Rebuild modal state ───────────────────────────────────────────────────
  const [showRebuildModal, setShowRebuildModal] = useState(false);

  // ── Training-days editor state ─────────────────────────────────────────────
  // Lets the athlete change WHICH weekdays they train after the program is
  // generated. The number of sessions per week is baked into the plan, so
  // changing the count routes through Update My Program (rebuild) instead.
  const [showDaysModal, setShowDaysModal] = useState(false);
  const [editDays, setEditDays] = useState<string[]>([]);
  const [savingDays, setSavingDays] = useState(false);
  const WEEK_DAYS: { key: string; label: string }[] = [
    { key: 'monday', label: 'Mon' }, { key: 'tuesday', label: 'Tue' },
    { key: 'wednesday', label: 'Wed' }, { key: 'thursday', label: 'Thu' },
    { key: 'friday', label: 'Fri' }, { key: 'saturday', label: 'Sat' },
    { key: 'sunday', label: 'Sun' },
  ];
  const trainingDaysCount = (profile as any)?.trainingDaysCount || 4;

  // Deep link from the Schedule page: /settings?days=1 opens the editor.
  const daysParam = useLocalSearchParams<{ days?: string }>().days;
  const daysParamHandled = React.useRef(false);
  useEffect(() => {
    if (daysParam === '1' && profile && !daysParamHandled.current) {
      daysParamHandled.current = true;
      openDaysModal();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [daysParam, profile]);

  const openDaysModal = () => {
    const current: string[] = Array.isArray((profile as any)?.preferredDays)
      ? [...(profile as any).preferredDays] : [];
    setEditDays(current);
    setShowDaysModal(true);
  };

  const toggleEditDay = (day: string) => {
    setEditDays(prev => prev.includes(day) ? prev.filter(d => d !== day) : [...prev, day]);
  };

  const saveTrainingDays = async () => {
    if (editDays.length !== trainingDaysCount) return;
    setSavingDays(true);
    try {
      await calendarApi.updatePreferredDays({ preferredDays: editDays });
      const updated: any = { ...(profile as any), preferredDays: editDays };
      await saveProfile({ preferredDays: editDays } as any);
      setProfile(updated);
      // Move any existing training reminders onto the new days. Never turns
      // reminders on as a side effect — no-op unless they're already scheduled.
      let remindersMoved = false;
      try {
        remindersMoved = await rescheduleTrainingRemindersIfActive(
          editDays,
          (profile as any)?.notificationHour ?? 7,
          (profile as any)?.notificationMinute ?? 0,
        );
      } catch {}
      setShowDaysModal(false);
      Alert.alert(
        'Training Days Updated ✓',
        remindersMoved
          ? 'Your calendar and training reminders now follow the new schedule.'
          : 'Your calendar now follows the new schedule.',
      );
    } catch (e: any) {
      Alert.alert('Error', `Could not save training days.\n\n${e?.message || 'Please try again.'}`);
    } finally {
      setSavingDays(false);
    }
  };

  // ── Mode-switch state ──────────────────────────────────────────────────────
  const [showModeSwitchModal, setShowModeSwitchModal] = useState(false);
  const [modeSwitching, setModeSwitching] = useState(false);

  // profileApi.switchMode doesn't accept retry options (api.ts), so retry
  // transient failures locally: 3 attempts, ~800ms backoff between tries.
  const switchModeWithRetry = async (mode: 'program' | 'free') => {
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await profileApi.switchMode(mode);
      } catch (e) {
        lastErr = e;
        if (attempt < 3) await new Promise<void>(r => setTimeout(r, 800 * attempt));
      }
    }
    throw lastErr;
  };

  const executeSwitchToFree = async () => {
    setModeSwitching(true);
    setShowModeSwitchModal(false);
    try {
      await switchModeWithRetry('free');
    } catch (e: any) {
      console.warn('[ModeSwitchFree] error', e);
      setModeSwitching(false);
      // Include the real failure in the alert — "check your connection" hid the
      // true error for weeks and made this bug undiagnosable from a phone.
      const detail = String(e?.message || '').slice(0, 220);
      Alert.alert('Could not switch mode', detail ? `The server said:\n${detail}` : 'Check your connection and try again.');
      return;
    }
    // Server confirmed — now write local state and flag the Today tab for a
    // full rebuild on next focus (same flag the coach screen uses). These are
    // best-effort on purpose: the server already switched, so a local-storage
    // hiccup must not show a failure alert (Today re-reads the server mode on
    // focus anyway via login hydration + focus re-check).
    try {
      await saveProfile({ ...profile, training_mode: 'free' } as any);
      await AsyncStorage.setItem('today_pending_invalidation', String(Date.now()));
    } catch (e) {
      console.warn('[ModeSwitchFree] local write failed (server switch OK)', e);
    }
    setModeSwitching(false);
    router.replace('/(tabs)');
  };

  const executeSwitchToProgram = async () => {
    setModeSwitching(true);
    try {
      await switchModeWithRetry('program');
    } catch (e: any) {
      console.warn('[ModeSwitchProgram] error', e);
      setModeSwitching(false);
      const detail = String(e?.message || '').slice(0, 220);
      Alert.alert('Could not switch mode', detail ? `The server said:\n${detail}` : 'Check your connection and try again.');
      return;
    }
    try {
      await saveProfile({ ...profile, training_mode: 'program' } as any);
      await AsyncStorage.setItem('today_pending_invalidation', String(Date.now()));
    } catch (e) {
      console.warn('[ModeSwitchProgram] local write failed (server switch OK)', e);
    }
    setModeSwitching(false);
    router.push({ pathname: '/onboarding-path-picker', params: { mode: 'switch' } });
  };

  // ── Data export ─────────────────────────────────────────────────────────────
  // The counterpart to the delete/reset buttons below: months of training
  // history could be erased in one guarded tap, with no way to take a copy out
  // first. Fetches everything the athlete owns and hands it over as a JSON file.
  const [exporting, setExporting] = useState(false);
  const handleExportData = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const data = await profileApi.exportData();
      const json = JSON.stringify(data, null, 2);
      const fileName = `the-program-export-${new Date().toISOString().slice(0, 10)}.json`;
      if (Platform.OS === 'web') {
        const doc: any = (globalThis as any).document;
        const blob = new (globalThis as any).Blob([json], { type: 'application/json' });
        const url = (globalThis as any).URL.createObjectURL(blob);
        const a = doc.createElement('a');
        a.href = url; a.download = fileName; a.click();
        (globalThis as any).URL.revokeObjectURL(url);
      } else {
        const uri = `${FileSystem.cacheDirectory}${fileName}`;
        await FileSystem.writeAsStringAsync(uri, json);
        await Sharing.shareAsync(uri, {
          mimeType: 'application/json',
          dialogTitle: 'Save your training data',
        });
        FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
      }
    } catch (e) {
      console.warn('[Settings] export failed:', e);
      Alert.alert('Export failed', 'Could not prepare your data. Please try again.');
    } finally {
      setExporting(false);
    }
  };

  // ── Beta reset modal state ─────────────────────────────────────────────────
  const [showBetaResetModal, setShowBetaResetModal] = useState(false);
  const [betaResetText,      setBetaResetText]      = useState('');
  const [betaResetting,      setBetaResetting]      = useState(false);

  const executeBetaReset = async () => {
    setBetaResetting(true);
    setShowBetaResetModal(false);
    setBetaResetText('');
    try { await profileApi.reset(); } catch {}
    await clearAthleteLocalState();
    router.replace('/onboarding-intake');
  };

  // Sign-out must never run a storage operation while a screen transition is
  // in flight: the Dec 25 build-41 crash log caught a native storage call
  // racing the screen-stack snapshot taken during router.replace's unmount,
  // and that race black-screens build 42 too. So: wipe everything FIRST with
  // the screen completely idle (each step time-boxed so a hung native call
  // can't stall us), then restart the JS app cleanly with no transition at
  // all — the root index redirects to /auth once the token is gone.
  const timeBoxed = (work: () => Promise<unknown>, ms: number) =>
    Promise.race([
      (async () => { try { await work(); } catch {} })(),
      new Promise<void>((r) => setTimeout(r, ms)),
    ]);

  async function wipeAndRestart() {
    // Overwrite-only wipe: every Dec 25 sign-out crash variant involved the
    // native key-REMOVAL path, while setItem (every sign-in) has never
    // crashed. blankAuth/blankAthleteLocalState write '' instead of
    // removing; all readers treat '' as absent. The in-place JS reload is
    // also gone — the straight crash at 6:36 PM happened with it — so this
    // ends in a plain navigation, the same move every sign-in performs.
    await timeBoxed(() => blankAuth(), 1500);
    // Belt and braces for the "reopened still signed in" symptom: if the
    // token survived an interrupted wipe, try once more.
    await timeBoxed(async () => {
      const leftover = await getAuthToken();
      if (leftover) await blankAuth();
    }, 1500);
    await timeBoxed(() => blankAthleteLocalState(), 2500);
    router.replace('/auth');
  }

  function confirmSignOut() {
    // Alert.alert is a no-op on react-native-web, which silently broke
    // sign-out on web; use the browser's own confirm there.
    if (Platform.OS === 'web') {
      if ((globalThis as any).confirm?.('Are you sure you want to sign out?')) {
        wipeAndRestart().catch(() => {});
      }
      return;
    }
    Alert.alert(
      'Sign Out',
      'Are you sure you want to sign out?',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Sign Out', style: 'destructive', onPress: () => { wipeAndRestart().catch(() => {}); } },
      ]
    );
  }

  // C.3 — Delete account (App Store compliance)
  function confirmDeleteAccount() {
    Alert.alert(
      'Delete Account',
      'This will permanently delete your account and all training data — plans, logs, PRs, and coach history. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete Permanently',
          style: 'destructive',
          onPress: async () => {
            try {
              const token = await getAuthToken();
              const res = await fetch(
                `${process.env.EXPO_PUBLIC_BACKEND_URL ?? ''}/api/auth/delete-account`,
                { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } },
              );
              if (!res.ok) throw new Error('Deletion failed. Please try again.');
              // Same wipe-then-clean-restart as sign-out (see wipeAndRestart).
              await wipeAndRestart();
            } catch (e: any) {
              Alert.alert('Error', e.message || 'Could not delete account. Please try again.');
            }
          },
        },
      ],
    );
  }

  // ── Replay tour ───────────────────────────────────────────────────────────
  const handleReplayTour = async () => {
    try {
      await profileApi.resetTour();
      // Clear local cache so tour triggers on Home focus
      const p = await getProfile();
      if (p) await saveProfile({ ...p, has_completed_tour: false, tour_version: 0 });
    } catch (e) {
      console.warn('[Settings] replay tour error', e);
    }
    router.replace('/(tabs)');
  };

  // ── Render ────────────────────────────────────────────────────────────────
  if (loading) return <View style={s.loading}><ActivityIndicator color={COLORS.accent} /></View>;

  const units     = profile?.units || 'lbs';
  const initials  = getInitials(profile?.name || authUser?.name);
  const goalLabel = (profile as any)?.goal
    ? ((profile as any).goal as string).charAt(0).toUpperCase() + ((profile as any).goal as string).slice(1).replace(/-/g, ' ')
    : null;

  return (
    <SafeAreaView style={s.safe}>
      {/* ── Header ── */}
      <View style={s.header}>
        <TouchableOpacity onPress={() => router.back()} style={s.headerBtn}>
          <MaterialCommunityIcons name="close" size={22} color={COLORS.text.secondary} />
        </TouchableOpacity>
        <Text style={s.title}>SETTINGS</Text>
        <View style={s.headerSpacer}>
          {saving && <ActivityIndicator size="small" color={COLORS.accent} />}
        </View>
      </View>

      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={s.scroll}>

        {/* ── PROFILE CARD ── */}
        <View style={s.profileCard}>
          <View style={s.profileRow}>
            <View style={s.avatar}>
              <Text style={s.avatarText}>{initials}</Text>
            </View>
            <View style={{ flex: 1 }}>
              <Text style={s.profileName}>{profile?.name || authUser?.name || 'Athlete'}</Text>
              {authUser?.email && <Text style={s.profileEmail}>{authUser.email}</Text>}
            </View>
            <TouchableOpacity onPress={openEditProfile} style={s.editProfileBtn} activeOpacity={0.8}>
              <MaterialCommunityIcons name="pencil-outline" size={15} color={COLORS.accent} />
            </TouchableOpacity>
          </View>

          {/* Badges row */}
          <View style={s.badgeRow}>
            {goalLabel && (
              <View style={[s.badge, s.badgeGold]}>
                <Text style={[s.badgeText, s.badgeTextGold]}>{goalLabel}</Text>
              </View>
            )}
            {profile?.experience && (
              <View style={s.badge}>
                <Text style={s.badgeText}>{profile.experience}</Text>
              </View>
            )}
            {profile?.currentBodyweight ? (
              <View style={s.badge}>
                <Text style={s.badgeText}>{profile.currentBodyweight} {units}</Text>
              </View>
            ) : null}
          </View>
        </View>

        {/* ── TRAINING PROFILE ── */}
        <SectionHeader title="TRAINING PROFILE" />
        <View style={s.card}>
          {profile?.training_mode === 'free' ? (
            <View style={[s.accountRow, { borderBottomWidth: 0 }]}>
              <View style={[s.accountIconWrap, { backgroundColor: 'rgba(42,157,143,0.1)' }]}>
                <MaterialCommunityIcons name="notebook-outline" size={16} color="#2A9D8F" />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={s.accountRowLabel}>Mode: Tracker Mode</Text>
                <Text style={s.accountRowDesc}>No plan. Log sessions, track PRs, use the coach.</Text>
              </View>
            </View>
          ) : (
            <>
              <InfoRow label="Current week"   value={`Week ${profile?.currentWeek || 1}`} />
              <InfoRow label="Program start"  value={formatDate(profile?.programStartDate)} />
              <TouchableOpacity
                testID="training-days-row"
                style={ir.row}
                onPress={openDaysModal}
                activeOpacity={0.7}
              >
                <Text style={ir.label}>Training days</Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Text style={ir.value}>
                    {Array.isArray((profile as any)?.preferredDays) && (profile as any).preferredDays.length
                      ? (profile as any).preferredDays.map((d: string) => d.charAt(0).toUpperCase() + d.slice(1, 3)).join(' · ')
                      : `${trainingDaysCount} days/week`}
                  </Text>
                  <MaterialCommunityIcons name="pencil-outline" size={13} color={COLORS.accent} />
                </View>
              </TouchableOpacity>
            </>
          )}
        </View>

        {/* ── INJURIES ── */}
        <SectionHeader title="INJURIES" />
        <View style={s.card}>
          {liveDetails.length === 0 ? (
            <View style={s.emptyRow}>
              <MaterialCommunityIcons name="shield-check-outline" size={18} color={COLORS.status.success} />
              <Text style={s.emptyText}>No injury flags — all clear</Text>
            </View>
          ) : (
            <View style={{ gap: SPACING.sm, marginBottom: SPACING.sm }}>
              {liveDetails.map(d => (
                <View key={d.name} testID={`injury-card-${d.name}`} style={[s.injDetailCard, d.status === 'past' && s.injDetailCardPast]}>
                  <View style={s.injDetailHeader}>
                    <Text style={[s.injDetailName, d.status === 'past' && { color: COLORS.text.muted }]}>{d.name}</Text>
                    <TouchableOpacity
                      onPress={() => handleRemoveInjury(d.name)}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    >
                      <MaterialCommunityIcons name="close" size={14} color="rgba(229,87,87,0.8)" />
                    </TouchableOpacity>
                  </View>
                  <View style={s.injSegRow}>
                    {(['mild', 'moderate', 'severe'] as const).map(sev => (
                      <TouchableOpacity
                        key={sev}
                        style={[s.injSegBtn, d.severity === sev && s.injSegBtnActive]}
                        onPress={() => handleEditInjury(d.name, { severity: sev })}
                        activeOpacity={0.8}
                      >
                        <Text style={[s.injSegTxt, d.severity === sev && s.injSegTxtActive]}>
                          {sev.charAt(0).toUpperCase() + sev.slice(1)}
                        </Text>
                      </TouchableOpacity>
                    ))}
                    <View style={{ width: SPACING.sm }} />
                    {(['active', 'past'] as const).map(st => (
                      <TouchableOpacity
                        key={st}
                        testID={`injury-status-${d.name}-${st}`}
                        style={[s.injSegBtn, d.status === st && s.injSegBtnActive]}
                        onPress={() => handleEditInjury(d.name, { status: st })}
                        activeOpacity={0.8}
                      >
                        <Text style={[s.injSegTxt, d.status === st && s.injSegTxtActive]}>
                          {st === 'active' ? 'Active' : 'Past'}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  {/* Pain level 0–10 — active injuries only, optional, skippable */}
                  {d.status === 'active' && (
                    <View style={s.painRow}>
                      <Text style={s.painLabel}>Pain right now (optional)</Text>
                      <View style={s.painChipRow}>
                        {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => {
                          const selected = d.painLevel === n;
                          return (
                            <TouchableOpacity
                              key={n}
                              testID={`injury-pain-${d.name}-${n}`}
                              style={[s.painChip, selected && s.painChipActive]}
                              onPress={() => handleSetPainLevel(d.name, selected ? null : n)}
                              activeOpacity={0.8}
                            >
                              <Text style={[s.painChipTxt, selected && s.painChipTxtActive]}>{n}</Text>
                            </TouchableOpacity>
                          );
                        })}
                      </View>
                    </View>
                  )}
                </View>
              ))}
            </View>
          )}

          <TouchableOpacity testID="injury-add-flag" style={s.addLink} onPress={() => setShowAddInjury(true)}>
            <MaterialCommunityIcons name="plus" size={14} color={COLORS.accent} />
            <Text style={s.addLinkText}>Add injury flag</Text>
          </TouchableOpacity>

          {injuriesModified && (
            <TouchableOpacity
              testID="injury-save-btn"
              style={[s.saveInjuriesBtn, (saving || previewLoading) && { opacity: 0.6 }]}
              onPress={handleSaveInjuries}
              disabled={saving || previewLoading}
              activeOpacity={0.85}
            >
              {(saving || previewLoading) ? (
                <ActivityIndicator size="small" color={COLORS.primary} />
              ) : (
                <>
                  <MaterialCommunityIcons name="content-save-outline" size={15} color={COLORS.primary} />
                  <Text style={s.saveInjuriesBtnText}>Save injury changes</Text>
                </>
              )}
            </TouchableOpacity>
          )}

          {/* ── Ask Coach about injuries ── */}
          {liveDetails.length > 0 && (
            <AskCoachButton
              seedPrompt={`Given my injury list (${liveDetails.map(d => `${d.name} — ${d.status}, ${d.severity}`).join('; ')}), what modifications should I make to my training right now?`}
              triggerName="injury_modification_inquiry"
              label="Ask Coach about injuries"
              size="sm"
              style={{ marginTop: 10 }}
            />
          )}
        </View>

        {/* ── WEAKNESSES & TARGETS ── */}
        <SectionHeader title="WEAKNESSES & TARGETS" />
        <View style={s.card}>
          {liveWeaknesses.length === 0 ? (
            <View style={s.emptyRow}>
              <MaterialCommunityIcons name="target" size={18} color={COLORS.text.muted} />
              <Text style={s.emptyText}>No weaknesses set yet</Text>
            </View>
          ) : (
            <View style={s.chipWrap}>
              {liveWeaknesses.map(w => (
                <View key={w} style={[s.injuryChip, s.weaknessChip]}>
                  <Text style={[s.injuryChipText, s.weaknessChipText]}>{w}</Text>
                  <TouchableOpacity
                    onPress={() => handleRemoveWeakness(w)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  >
                    <MaterialCommunityIcons name="close" size={12} color="rgba(201,168,76,0.7)" />
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          )}
          <TouchableOpacity style={s.addLink} onPress={() => setShowAddWeakness(true)}>
            <MaterialCommunityIcons name="plus" size={14} color={COLORS.accent} />
            <Text style={s.addLinkText}>Add weakness</Text>
          </TouchableOpacity>
        </View>

        {/* ── PREFERENCES ── */}
        <SectionHeader title="PREFERENCES" />
        <View style={s.card}>
          <View style={s.settingRow}>
            <View style={{ flex: 1 }}>
              <Text style={s.settingLabel}>Weight units</Text>
              <Text style={s.settingDesc}>Affects all weights, calculators, and plate math</Text>
            </View>
            <View style={s.unitToggleRow}>
              <Text style={[s.unitLabel, profile?.units === 'lbs' && s.unitLabelActive]}>lbs</Text>
              <Switch
                value={profile?.units === 'kg'}
                onValueChange={toggleUnit}
                trackColor={{ false: COLORS.surfaceHighlight, true: COLORS.accent }}
                thumbColor={COLORS.text.primary}
              />
              <Text style={[s.unitLabel, profile?.units === 'kg' && s.unitLabelActive]}>kg</Text>
            </View>
          </View>

          <View style={[s.settingRow, { borderTopWidth: 1, borderTopColor: COLORS.border, paddingTop: SPACING.md, marginTop: SPACING.md }]}>
            <View style={{ flex: 1 }}>
              <Text style={s.settingLabel}>Marketing emails</Text>
              <Text style={s.settingDesc}>Training tips, features, and updates</Text>
            </View>
            <Switch
              value={marketingOptIn}
              onValueChange={async (val) => {
                setMarketingOptIn(val);
                try {
                  // Audit Bug #7 fix: route through authApi.updatePreferences
                  // so it picks up retry/401 handling like every other call.
                  // Previously this used raw fetch() which silently swallowed
                  // errors — toggle would appear to work but never persist.
                  await authApi.updatePreferences({ marketingOptIn: val });
                } catch (e) {
                  console.warn('[Settings] marketing pref update failed:', e);
                  // Roll back the visual toggle so it matches the actual state
                  setMarketingOptIn(!val);
                }
              }}
              trackColor={{ false: COLORS.surfaceHighlight, true: COLORS.accent }}
              thumbColor={COLORS.text.primary}
            />
          </View>

          <View style={[s.settingRow, { borderTopWidth: 1, borderTopColor: COLORS.border, paddingTop: SPACING.md, marginTop: SPACING.md }]}>
            <View style={{ flex: 1 }}>
              <Text style={s.settingLabel}>Auto warm-up & cool-down on imported plans</Text>
              <Text style={s.settingDesc}>Add The Program's standard warm-up and cool-down to workouts you upload</Text>
            </View>
            <Switch
              value={autoWarmupImported}
              onValueChange={toggleAutoWarmupImported}
              trackColor={{ false: COLORS.surfaceHighlight, true: COLORS.accent }}
              thumbColor={COLORS.text.primary}
            />
          </View>
        </View>

        {/* ── POCKET COACH ── */}
        <SectionHeader title="POCKET COACH" />
        <View style={s.card}>
          <View style={s.settingRow}>
            <View style={{ flex: 1 }}>
              <Text style={s.settingLabel}>Auto-play voice responses</Text>
              <Text style={s.settingDesc}>Hear coach replies spoken aloud automatically</Text>
            </View>
            <Switch
              value={profile?.auto_play_coach_responses ?? false}
              onValueChange={(val) => updateProfile({ auto_play_coach_responses: val })}
              trackColor={{ false: COLORS.surfaceHighlight, true: COLORS.accent }}
              thumbColor={COLORS.text.primary}
            />
          </View>
        </View>

        {/* ── WHAT YOUR COACH KNOWS ── */}
        <SectionHeader title="WHAT YOUR COACH KNOWS ABOUT YOU" />
        <View style={s.card} testID="coach-memory-card">
          {coachMemory ? (
            <>
              <Text style={s.memoryText} testID="coach-memory-summary">{coachMemory}</Text>
              {correctionDone && (
                <View style={s.memoryConfirmRow} testID="coach-memory-confirm">
                  <MaterialCommunityIcons name="check-circle-outline" size={14} color={COLORS.status.success} />
                  <Text style={s.memoryConfirmText}>Your coach will remember that.</Text>
                </View>
              )}
              {showCorrection ? (
                <View style={s.memoryCorrectionWrap}>
                  <TextInput
                    style={s.memoryInput}
                    value={correctionText}
                    onChangeText={setCorrectionText}
                    placeholder={'e.g. "my knee is fine now — that was last month"'}
                    placeholderTextColor={COLORS.text.muted}
                    multiline
                    maxLength={500}
                    testID="coach-memory-correction-input"
                  />
                  <View style={s.memoryActionsRow}>
                    <TouchableOpacity
                      style={s.memoryGhostBtn}
                      onPress={() => { setShowCorrection(false); setCorrectionText(''); }}
                    >
                      <Text style={s.memoryGhostBtnText}>Cancel</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[s.memorySubmitBtn, (!correctionText.trim() || correctionSaving) && { opacity: 0.5 }]}
                      onPress={handleSubmitCorrection}
                      disabled={!correctionText.trim() || correctionSaving}
                      testID="coach-memory-correction-submit"
                    >
                      {correctionSaving
                        ? <ActivityIndicator size="small" color={COLORS.primary} />
                        : <Text style={s.memorySubmitBtnText}>Send correction</Text>}
                    </TouchableOpacity>
                  </View>
                </View>
              ) : (
                <View style={s.memoryActionsRow}>
                  <TouchableOpacity
                    style={s.memoryGhostBtn}
                    onPress={() => setShowCorrection(true)}
                    testID="coach-memory-correct-btn"
                  >
                    <MaterialCommunityIcons name="pencil-outline" size={13} color={COLORS.accent} />
                    <Text style={[s.memoryGhostBtnText, { color: COLORS.accent }]}>Correct this</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={s.memoryGhostBtn}
                    onPress={handleClearMemory}
                    testID="coach-memory-clear-btn"
                  >
                    <MaterialCommunityIcons name="delete-outline" size={13} color={COLORS.status.error} />
                    <Text style={[s.memoryGhostBtnText, { color: COLORS.status.error }]}>Clear memory</Text>
                  </TouchableOpacity>
                </View>
              )}
            </>
          ) : (
            <View style={s.emptyRow} testID="coach-memory-empty">
              <MaterialCommunityIcons name="brain" size={18} color={COLORS.text.muted} />
              <Text style={s.emptyText}>
                Your coach is still getting to know you — this fills in as you chat.
              </Text>
            </View>
          )}
        </View>

        {/* ── NOTIFICATIONS ── */}
        <SectionHeader title="NOTIFICATIONS" />
        <View style={s.card}>
          <SimpleNotifRow
            label="Daily reminder"
            value={profile?.notifications?.dailyReminder ?? true}
            onToggle={() => toggleNotif('dailyReminder')}
          />
          {(profile?.notifications?.dailyReminder ?? true) && (
            timePickerFor === 'daily' ? (
              <InlineTimePicker
                initialHour={dailyTimeParts.h}
                initialMinute={dailyTimeParts.m}
                onSet={handleSetDailyTime}
                onCancel={() => setTimePickerFor(null)}
              />
            ) : (
              <TouchableOpacity onPress={() => setTimePickerFor('daily')} style={tp.timeRow}>
                <Text style={tp.timeRowLabel}>Reminder time</Text>
                <Text style={tp.timeRowValue}>{fmt12(dailyTimeParts.h, dailyTimeParts.m)}  ›</Text>
              </TouchableOpacity>
            )
          )}
          {(profile?.notifications?.dailyReminder ?? true) && (
            <>
              <TouchableOpacity onPress={() => setShowPerDayTimes(v => !v)} style={tp.timeRow}>
                <Text style={tp.timeRowLabel}>Different times per day</Text>
                <Text style={tp.timeRowValue}>
                  {Object.keys(dayTimes).length > 0 ? 'On  ' : ''}{showPerDayTimes ? '▾' : '›'}
                </Text>
              </TouchableOpacity>
              {showPerDayTimes && [1, 2, 3, 4, 5, 6, 0].map(jsDay => {
                const dayName = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][jsDay];
                const override = dayTimes[String(jsDay)];
                const eff = parseHHMM(override, dailyTimeParts);
                if (timePickerFor === jsDay) {
                  return (
                    <InlineTimePicker
                      key={jsDay}
                      initialHour={eff.h}
                      initialMinute={eff.m}
                      onSet={(h, m) => handleSetDayTime(jsDay, h, m)}
                      onCancel={() => setTimePickerFor(null)}
                    />
                  );
                }
                return (
                  <View key={jsDay} style={tp.dayRow}>
                    <TouchableOpacity onPress={() => setTimePickerFor(jsDay)} style={tp.dayRowMain}>
                      <Text style={tp.dayRowLabel}>{dayName}</Text>
                      <Text style={override ? tp.timeRowValue : tp.dayRowDefault}>
                        {fmt12(eff.h, eff.m)}{override ? '' : ' (default)'}
                      </Text>
                    </TouchableOpacity>
                    {override ? (
                      <TouchableOpacity onPress={() => handleClearDayTime(jsDay)} style={tp.dayReset}>
                        <Text style={tp.dayResetText}>Reset</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                );
              })}
            </>
          )}
          <SimpleNotifRow
            label="Recovery week alert"
            value={profile?.notifications?.deloadAlert ?? true}
            onToggle={() => toggleNotif('deloadAlert')}
          />
          <SimpleNotifRow
            label="PR alert"
            value={profile?.notifications?.prAlert ?? true}
            onToggle={() => toggleNotif('prAlert')}
          />
          <SimpleNotifRow
            label="Weekly check-in"
            value={profile?.notifications?.weeklyCheckin ?? true}
            onToggle={() => toggleNotif('weeklyCheckin')}
          />
          {timePickerFor === 'restday' ? (
            <InlineTimePicker
              initialHour={15}
              initialMinute={0}
              onSet={handleSetRestDayTime}
              onCancel={() => setTimePickerFor(null)}
            />
          ) : (
            <TouchableOpacity
              onPress={() => (standingRestLabel2 ? handleRestDayOff() : setTimePickerFor('restday'))}
              style={tp.timeRow}
            >
              <Text style={tp.timeRowLabel}>Rest-day reminder</Text>
              <Text style={tp.timeRowValue}>
                {standingRestLabel2 ? `${standingRestLabel2} — tap to turn off` : 'Off  ›'}
              </Text>
            </TouchableOpacity>
          )}
          <SimpleNotifRow
            label="Rest timer sound"
            value={restNotifSound}
            onToggle={toggleRestNotifSound}
            last
          />
        </View>

        {/* ── ACCOUNT ── */}
        <SectionHeader title="ACCOUNT" />
        <View style={s.card}>
          {/* Mode switcher row */}
          {profile?.training_mode === 'free' ? (
            <TouchableOpacity style={s.accountRow} onPress={executeSwitchToProgram} activeOpacity={0.7} disabled={modeSwitching}>
              <View style={[s.accountIconWrap, { backgroundColor: 'rgba(201,168,76,0.1)' }]}>
                {modeSwitching
                  ? <ActivityIndicator size="small" color={COLORS.accent} />
                  : <MaterialCommunityIcons name="brain" size={16} color={COLORS.accent} />
                }
              </View>
              <View style={{ flex: 1 }}>
                <Text style={s.accountRowLabel}>Switch to a program</Text>
                <Text style={s.accountRowDesc}>Get an AI-built or imported plan. Logs and coach history kept.</Text>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={COLORS.text.muted} />
            </TouchableOpacity>
          ) : (
            <TouchableOpacity style={s.accountRow} onPress={() => setShowModeSwitchModal(true)} activeOpacity={0.7} disabled={modeSwitching}>
              <View style={[s.accountIconWrap, { backgroundColor: 'rgba(42,157,143,0.1)' }]}>
                {modeSwitching
                  ? <ActivityIndicator size="small" color="#2A9D8F" />
                  : <MaterialCommunityIcons name="notebook-outline" size={16} color="#2A9D8F" />
                }
              </View>
              <View style={{ flex: 1 }}>
                <Text style={s.accountRowLabel}>Switch to Tracker Mode</Text>
                <Text style={s.accountRowDesc}>Drop the plan, keep your logs and coach</Text>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={COLORS.text.muted} />
            </TouchableOpacity>
          )}

          {/* Training maxes — the numbers every prescribed load comes from */}
          <TouchableOpacity
            style={s.accountRow}
            onPress={() => router.push('/training-maxes' as any)}
            activeOpacity={0.7}
          >
            <View style={[s.accountIconWrap, { backgroundColor: 'rgba(201,168,76,0.1)' }]}>
              <MaterialCommunityIcons name="scale-balance" size={16} color={COLORS.accent} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={s.accountRowLabel}>Training Maxes</Text>
              <Text style={s.accountRowDesc}>Update your PRs · adjusts your program</Text>
            </View>
            <MaterialCommunityIcons name="chevron-right" size={18} color={COLORS.text.muted} />
          </TouchableOpacity>

          {/* Programs Library — replaces Rebuild program row */}
          <TouchableOpacity
            style={s.accountRow}
            onPress={() => router.push('/programs')}
            activeOpacity={0.7}
          >
            <View style={[s.accountIconWrap, { backgroundColor: 'rgba(201,168,76,0.1)' }]}>
              <MaterialCommunityIcons name="book-open-variant" size={16} color={COLORS.accent} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={s.accountRowLabel}>Programs</Text>
              <Text style={s.accountRowDesc}>View past programs · build new ones</Text>
            </View>
            <MaterialCommunityIcons name="chevron-right" size={18} color={COLORS.text.muted} />
          </TouchableOpacity>

          {/* Replay tour */}
          <TouchableOpacity
            style={[s.accountRow, { borderTopWidth: 1, borderTopColor: COLORS.border, marginTop: 4, paddingTop: SPACING.md + 2 }]}
            onPress={handleReplayTour}
            activeOpacity={0.7}
          >
            <View style={[s.accountIconWrap, { backgroundColor: 'rgba(201,168,76,0.1)' }]}>
              <MaterialCommunityIcons name="compass-outline" size={16} color={COLORS.accent} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={s.accountRowLabel}>Replay tour</Text>
              <Text style={s.accountRowDesc}>Walk through the key features again</Text>
            </View>
          </TouchableOpacity>

          {/* Sign out */}
          <TouchableOpacity
            style={[s.accountRow, { borderTopWidth: 1, borderTopColor: COLORS.border, marginTop: 4, paddingTop: SPACING.md + 2 }]}
            onPress={confirmSignOut}
            activeOpacity={0.7}
          >
            <View style={[s.accountIconWrap, { backgroundColor: '#EF535015' }]}>
              <MaterialCommunityIcons name="logout" size={16} color="#EF5350" />
            </View>
            <Text style={s.signOutText}>Sign out</Text>
          </TouchableOpacity>

          {/* Export — deliberately beside the destructive buttons it balances */}
          <TouchableOpacity
            style={[s.accountRow, { marginTop: 2 }]}
            onPress={handleExportData}
            disabled={exporting}
            activeOpacity={0.7}
          >
            <View style={[s.accountIconWrap, { backgroundColor: COLORS.accent + '15' }]}>
              {exporting
                ? <ActivityIndicator size="small" color={COLORS.accent} />
                : <MaterialCommunityIcons name="download-outline" size={16} color={COLORS.accent} />}
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[s.signOutText, { color: COLORS.text.primary }]}>
                {exporting ? 'Preparing your data…' : 'Export my data'}
              </Text>
              <Text style={[s.accountRowDesc, { color: COLORS.text.muted, marginTop: 2 }]}>
                Download everything — workouts, PRs, program, coach history
              </Text>
            </View>
          </TouchableOpacity>

          {/* C.3 — Delete Account (App Store compliance) */}
          <TouchableOpacity
            style={[s.accountRow, { marginTop: 2 }]}
            onPress={confirmDeleteAccount}
            activeOpacity={0.7}
          >
            <View style={[s.accountIconWrap, { backgroundColor: '#EF535008' }]}>
              <MaterialCommunityIcons name="account-remove-outline" size={16} color="#EF5350" />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={[s.signOutText, { color: '#EF5350' }]}>Delete account</Text>
              <Text style={[s.accountRowDesc, { color: COLORS.text.muted, marginTop: 2 }]}>Permanently delete all your data</Text>
            </View>
          </TouchableOpacity>
        </View>

        {/* ── PROGRAM IMPORTS (shown when billing is live, or packs were bought) ── */}
        {importsMeter && !importsMeter.unlimited && (importsMeter.enforced || importsMeter.packCredits > 0) && (
          <>
            <SectionHeader title="PROGRAM IMPORTS" />
            <View style={s.card}>
              <Text style={imp.count}>{importsMeter.total} left</Text>
              {importsMeter.plan === 'pro' ? (
                <>
                  <View style={imp.row}>
                    <Text style={imp.rowLabel}>{importsMeter.intro ? 'Intro month' : 'Pro, this month'}</Text>
                    <Text style={imp.rowValue}>
                      {importsMeter.planLimit != null ? `${importsMeter.planLeft} of ${importsMeter.planLimit}` : 'Unlimited'}
                    </Text>
                  </View>
                  <View style={imp.row}>
                    <Text style={imp.rowLabel}>Import packs</Text>
                    <Text style={imp.rowValue}>{importsMeter.packCredits}</Text>
                  </View>
                  <Text style={imp.note}>
                    {importsMeter.intro
                      ? `Your $0.99 first month includes ${importsMeter.planLimit ?? 2} imports total — they don't refill. Pack imports stay in your account until you use them.`
                      : 'Your Pro imports are used first and refill on the 1st. Pack imports stay in your account until you use them.'}
                  </Text>
                </>
              ) : (
                <>
                  <Text style={imp.subtitle}>From your import pack</Text>
                  <Text style={imp.note}>They stay in your account until you use them.</Text>
                </>
              )}
              <TouchableOpacity
                style={imp.primaryBtn}
                activeOpacity={0.85}
                onPress={async () => {
                  if (importsMeter.enforced && !importsMeter.unlimited && importsMeter.total === 0) {
                    // Never block on the cached 0: re-check fresh first; if
                    // that fails, let the import through (the backend gates).
                    let fresh: ImportMeter | null = null;
                    try { fresh = importMeter(await getEntitlement(true)); } catch {}
                    if (fresh) setImportsMeter(fresh);
                    if (fresh && fresh.enforced && !fresh.unlimited && fresh.total === 0) {
                      Alert.alert(
                        '0 imports left',
                        'Your saved plans and workout logs still work. To bring in a new program, get more imports.',
                        [
                          { text: 'Buy more imports', onPress: () => router.push('/paywall?group=import&packs=1' as any) },
                          { text: 'Get 8 a month with Pro', onPress: () => router.push('/paywall?group=import' as any) },
                          { text: 'Not now', style: 'cancel' },
                        ],
                      );
                      return;
                    }
                  }
                  router.push('/import-document' as any);
                }}
              >
                <Text style={imp.primaryBtnText}>Import a program</Text>
              </TouchableOpacity>
              <TouchableOpacity style={imp.secondaryBtn} activeOpacity={0.85} onPress={() => router.push('/paywall?group=import&packs=1' as any)}>
                <Text style={imp.secondaryBtnText}>Buy more imports</Text>
              </TouchableOpacity>
              {importsMeter.plan !== 'pro' && (
                <TouchableOpacity style={imp.secondaryBtn} activeOpacity={0.85} onPress={() => router.push('/paywall?group=import' as any)}>
                  <Text style={imp.secondaryBtnText}>See The Program Pro</Text>
                </TouchableOpacity>
              )}
            </View>
          </>
        )}

        {/* ── BETA TESTER TOOLS (only visible when is_beta_tester=true) ── */}
        {profile?.is_beta_tester === true && (
          <>
            <SectionHeader title="BETA TESTER TOOLS" />
            <View style={[s.card, s.betaCard]}>
              <View style={s.betaWarningRow}>
                <MaterialCommunityIcons name="skull-outline" size={16} color="#EF5350" />
                <Text style={s.betaWarningText}>
                  Destructive actions. For developer & tester use only.
                </Text>
              </View>
              <TouchableOpacity
                style={[s.accountRow, { paddingTop: SPACING.sm, marginTop: SPACING.sm, borderTopWidth: 1, borderTopColor: 'rgba(239,83,80,0.15)' }]}
                onPress={() => { setBetaResetText(''); setShowBetaResetModal(true); }}
                activeOpacity={0.7}
                disabled={betaResetting}
              >
                <View style={[s.accountIconWrap, { backgroundColor: '#EF535015' }]}>
                  {betaResetting
                    ? <ActivityIndicator size="small" color="#EF5350" />
                    : <MaterialCommunityIcons name="delete-forever-outline" size={16} color="#EF5350" />
                  }
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[s.accountRowLabel, { color: '#EF5350' }]}>Reset everything</Text>
                  <Text style={s.accountRowDesc}>Wipe all data — plan, history, logs, profile</Text>
                </View>
                <MaterialCommunityIcons name="chevron-right" size={18} color={COLORS.text.muted} />
              </TouchableOpacity>
            </View>
          </>
        )}

        {/* ── About & legal (App Store requires reachable Terms/Privacy) ── */}
        <SectionHeader title="ABOUT & LEGAL" />
        <View style={s.card}>
          {([
            ['file-document-outline', 'Terms of Use', 'https://theprogramapp.com/terms'],
            ['shield-lock-outline', 'Privacy Policy', 'https://theprogramapp.com/privacy'],
            ['help-circle-outline', 'Support', 'https://theprogramapp.com/support'],
          ] as const).map(([icon, label, url]) => (
            <TouchableOpacity
              key={label}
              style={s.accountRow}
              onPress={() => Linking.openURL(url).catch(() => {})}
              activeOpacity={0.7}
            >
              <View style={[s.accountIconWrap, { backgroundColor: 'rgba(120,120,140,0.12)' }]}>
                <MaterialCommunityIcons name={icon} size={16} color={COLORS.text.secondary} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={s.accountRowLabel}>{label}</Text>
              </View>
              <MaterialCommunityIcons name="open-in-new" size={16} color={COLORS.text.muted} />
            </TouchableOpacity>
          ))}
          <Text style={s.legalNote}>
            The Program provides training guidance, not medical advice. Consult a
            healthcare professional before starting any exercise program or when
            training with an injury.
          </Text>
        </View>

        {/* App version footer */}
        <View style={s.appVersionRow}>
          <Image
            source={require('../assets/logo-icon-tight.png')}
            resizeMode="contain"
            style={s.appVersionIcon}
          />
          <Text style={s.appVersionText}>{appVersionLabel()}</Text>
        </View>

        <View style={{ height: 40 }} />
      </ScrollView>

      {/* ── EDIT PROFILE MODAL ─────────────────────────────────────────────── */}
      <Modal visible={showEditProfile} transparent animationType="slide" onRequestClose={() => setShowEditProfile(false)}>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <TouchableOpacity style={s.modalOverlay} activeOpacity={1} onPress={() => setShowEditProfile(false)}>
            <TouchableOpacity activeOpacity={1}>
              <View style={s.modalSheet}>
                <View style={s.modalHandle} />
                <Text style={s.modalTitle}>Edit Profile</Text>

                <View style={s.fieldGroup}>
                  <Text style={s.fieldLabel}>NAME</Text>
                  <TextInput
                    style={s.fieldInput}
                    value={editName}
                    onChangeText={setEditName}
                    placeholder="Your name"
                    placeholderTextColor={COLORS.text.muted}
                    returnKeyType="next"
                    autoFocus
                  />
                </View>

                <View style={s.fieldGroup}>
                  <Text style={s.fieldLabel}>BODY WEIGHT</Text>
                  <View style={s.fieldInputRow}>
                    <TextInput
                      style={[s.fieldInput, { flex: 1 }]}
                      value={editWeight}
                      onChangeText={v => setEditWeight(v.replace(/[^0-9.]/g, ''))}
                      placeholder="0"
                      placeholderTextColor={COLORS.text.muted}
                      keyboardType="decimal-pad"
                      selectTextOnFocus
                    />
                    <Text style={s.fieldUnit}>{units}</Text>
                  </View>
                </View>

                <View style={s.fieldGroup}>
                  <Text style={s.fieldLabel}>EXPERIENCE LEVEL</Text>
                  <View style={s.expChipsRow}>
                    {EXPERIENCE_LEVELS.map(level => (
                      <TouchableOpacity
                        key={level}
                        style={[s.expChip, editExp === level && s.expChipActive]}
                        onPress={() => setEditExp(level)}
                        activeOpacity={0.8}
                      >
                        <Text style={[s.expChipText, editExp === level && s.expChipTextActive]}>
                          {level}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </View>

                <TouchableOpacity style={s.saveBtn} onPress={handleSaveProfile} activeOpacity={0.85}>
                  <Text style={s.saveBtnText}>Save</Text>
                </TouchableOpacity>
                <TouchableOpacity style={s.cancelLink} onPress={() => setShowEditProfile(false)}>
                  <Text style={s.cancelLinkText}>Cancel</Text>
                </TouchableOpacity>
              </View>
            </TouchableOpacity>
          </TouchableOpacity>
        </KeyboardAvoidingView>
      </Modal>

      {/* ── ADD INJURY MODAL ─────────────────────────────────────────────── */}
      <Modal visible={showAddInjury} transparent animationType="slide" onRequestClose={() => setShowAddInjury(false)}>
        <TouchableOpacity style={s.modalOverlay} activeOpacity={1} onPress={() => setShowAddInjury(false)}>
          <View style={s.modalSheet}>
            <View style={s.modalHandle} />
            <Text style={s.modalTitle}>Add Injury Flag</Text>
            <ScrollView style={{ maxHeight: 380 }} showsVerticalScrollIndicator={false}>
              <View style={s.modalChipWrap}>
                {ALL_INJURIES.filter(inj => !liveDetails.some(d => d.name === inj)).map(inj => (
                  <TouchableOpacity
                    key={inj}
                    testID={`injury-modal-option-${inj}`}
                    style={s.modalChip}
                    onPress={() => {
                      handleAddInjury(inj);
                      setShowAddInjury(false);
                    }}
                    activeOpacity={0.8}
                  >
                    <Text style={s.modalChipText}>{inj}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </ScrollView>
            <TouchableOpacity
              style={[s.saveBtn, { marginTop: 12, marginHorizontal: 0 }]}
              onPress={() => setShowAddInjury(false)}
            >
              <Text style={s.saveBtnText}>Done</Text>
            </TouchableOpacity>
          </View>
        </TouchableOpacity>
      </Modal>

      {/* ── ADD WEAKNESS MODAL ───────────────────────────────────────────── */}
      <Modal visible={showAddWeakness} transparent animationType="slide" onRequestClose={() => setShowAddWeakness(false)}>
        <TouchableOpacity style={s.modalOverlay} activeOpacity={1} onPress={() => setShowAddWeakness(false)}>
          <View style={s.modalSheet}>
            <View style={s.modalHandle} />
            <Text style={s.modalTitle}>Add Weakness / Target</Text>
            <ScrollView style={{ maxHeight: 380 }} showsVerticalScrollIndicator={false}>
              <View style={s.modalChipWrap}>
                {ALL_WEAKNESSES.filter(w => !liveWeaknesses.includes(w)).map(w => (
                  <TouchableOpacity
                    key={w}
                    style={s.modalChip}
                    onPress={() => {
                      handleAddWeakness(w);
                      setShowAddWeakness(false);
                    }}
                    activeOpacity={0.8}
                  >
                    <Text style={s.modalChipText}>{w}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </ScrollView>
            <TouchableOpacity
              style={[s.saveBtn, { marginTop: 12, marginHorizontal: 0 }]}
              onPress={() => setShowAddWeakness(false)}
            >
              <Text style={s.saveBtnText}>Done</Text>
            </TouchableOpacity>
          </View>
        </TouchableOpacity>
      </Modal>

      {/* ── SWITCH TO TRACKER MODE CONFIRM MODAL ─────────────────────────── */}
      <Modal visible={showModeSwitchModal} transparent animationType="slide" onRequestClose={() => setShowModeSwitchModal(false)}>
        <View style={s.previewOverlay}>
          <View style={s.previewSheet}>
            <View style={s.previewHeader}>
              <MaterialCommunityIcons name="notebook-outline" size={22} color="#2A9D8F" />
              <Text style={s.previewTitle}>Switch to Tracker Mode?</Text>
            </View>
            <Text style={s.previewSummary}>
              Your plan will be archived — not deleted. You'll keep all logs, PRs, and coach memory. You can switch back anytime via "Switch to a program."
            </Text>
            <View style={[s.rebuildSection, { marginBottom: SPACING.md }]}>
              <View style={[s.rebuildSectionHeader, { backgroundColor: 'rgba(76,175,80,0.1)', borderColor: 'rgba(76,175,80,0.25)' }]}>
                <MaterialCommunityIcons name="check-circle-outline" size={15} color="#4CAF50" />
                <Text style={[s.rebuildSectionLabel, { color: '#4CAF50' }]}>KEPT</Text>
              </View>
              {['Training logs & sessions', 'PRs & personal records', 'Coach memory', 'Streaks & badges'].map(item => (
                <View key={item} style={s.rebuildItem}>
                  <MaterialCommunityIcons name="check" size={13} color="#4CAF50" />
                  <Text style={s.rebuildItemText}>{item}</Text>
                </View>
              ))}
            </View>
            <View style={[s.rebuildSection, { marginBottom: SPACING.lg }]}>
              <View style={[s.rebuildSectionHeader, { backgroundColor: 'rgba(120,120,140,0.1)', borderColor: 'rgba(120,120,140,0.25)' }]}>
                <MaterialCommunityIcons name="archive-outline" size={15} color={COLORS.text.muted} />
                <Text style={[s.rebuildSectionLabel, { color: COLORS.text.muted }]}>ARCHIVED</Text>
              </View>
              {['Workout plan', 'Scheduled sessions'].map(item => (
                <View key={item} style={s.rebuildItem}>
                  <MaterialCommunityIcons name="arrow-right" size={13} color={COLORS.text.muted} />
                  <Text style={s.rebuildItemText}>{item}</Text>
                </View>
              ))}
            </View>
            <View style={s.previewActions}>
              <TouchableOpacity style={[s.acceptBtn, { backgroundColor: '#2A9D8F' }]} onPress={executeSwitchToFree} activeOpacity={0.85}>
                <MaterialCommunityIcons name="notebook-outline" size={18} color="#fff" />
                <Text style={[s.acceptBtnText, { color: '#fff' }]}>Switch to Tracker Mode</Text>
              </TouchableOpacity>
              <TouchableOpacity style={s.cancelPreviewBtn} onPress={() => setShowModeSwitchModal(false)} activeOpacity={0.8}>
                <Text style={s.cancelPreviewText}>Cancel — keep my program</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* ── REBUILD CONFIRMATION MODAL ───────────────────────────────────── */}
      <Modal visible={showRebuildModal} transparent animationType="slide" onRequestClose={() => setShowRebuildModal(false)}>
        <View style={s.previewOverlay}>
          <View style={s.previewSheet}>
            <View style={s.previewHeader}>
              <MaterialCommunityIcons name="refresh" size={22} color={COLORS.accent} />
              <Text style={s.previewTitle}>Rebuild Your Program</Text>
            </View>
            <Text style={s.previewSummary}>
              We'll take you through the setup flow so you can update your goals, training days, or any other preferences. Your new plan will be generated when you finish.
            </Text>

            {/* KEPT */}
            <View style={s.rebuildSection}>
              <View style={[s.rebuildSectionHeader, { backgroundColor: 'rgba(76,175,80,0.1)', borderColor: 'rgba(76,175,80,0.25)' }]}>
                <MaterialCommunityIcons name="check-circle-outline" size={15} color="#4CAF50" />
                <Text style={[s.rebuildSectionLabel, { color: '#4CAF50' }]}>KEPT</Text>
              </View>
              {[
                'Training logs & session history',
                'PRs & personal records',
                'Coach memory & chat history',
                'Streaks & badges',
                'Body weight history',
              ].map(item => (
                <View key={item} style={s.rebuildItem}>
                  <MaterialCommunityIcons name="check" size={13} color="#4CAF50" />
                  <Text style={s.rebuildItemText}>{item}</Text>
                </View>
              ))}
            </View>

            {/* UPDATED */}
            <View style={[s.rebuildSection, { marginTop: SPACING.md }]}>
              <View style={[s.rebuildSectionHeader, { backgroundColor: 'rgba(201,168,76,0.1)', borderColor: 'rgba(201,168,76,0.25)' }]}>
                <MaterialCommunityIcons name="refresh" size={15} color={COLORS.accent} />
                <Text style={[s.rebuildSectionLabel, { color: COLORS.accent }]}>UPDATED</Text>
              </View>
              {[
                'Workout plan & programming',
                'Exercise selection & rotation',
                'Training split & frequency',
                'Load prescriptions',
              ].map(item => (
                <View key={item} style={s.rebuildItem}>
                  <MaterialCommunityIcons name="arrow-right" size={13} color={COLORS.accent} />
                  <Text style={s.rebuildItemText}>{item}</Text>
                </View>
              ))}
            </View>

            <View style={[s.previewActions, { marginTop: SPACING.lg }]}>
              <TouchableOpacity
                style={s.acceptBtn}
                onPress={() => {
                  setShowRebuildModal(false);
                  router.push({ pathname: '/onboarding-intake', params: { mode: 'rebuild' } });
                }}
                activeOpacity={0.85}
              >
                <MaterialCommunityIcons name="refresh" size={18} color={COLORS.primary} />
                <Text style={s.acceptBtnText}>Update My Program</Text>
              </TouchableOpacity>
              <TouchableOpacity style={s.cancelPreviewBtn} onPress={() => setShowRebuildModal(false)} activeOpacity={0.8}>
                <Text style={s.cancelPreviewText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* ── TRAINING DAYS EDITOR ─────────────────────────────────────────── */}
      <Modal visible={showDaysModal} transparent animationType="slide" onRequestClose={() => setShowDaysModal(false)}>
        <View style={s.previewOverlay}>
          <View style={s.previewSheet}>
            <View style={s.previewHeader}>
              <MaterialCommunityIcons name="calendar-edit" size={22} color={COLORS.accent} />
              <Text style={s.previewTitle}>Training Days</Text>
            </View>
            <Text style={s.previewSummary}>
              Pick the {trainingDaysCount} days you train. Your calendar and training reminders follow this schedule.
            </Text>
            <View style={s.dayChipRow}>
              {WEEK_DAYS.map(d => {
                const active = editDays.includes(d.key);
                return (
                  <TouchableOpacity
                    key={d.key}
                    testID={`day-chip-${d.key}`}
                    style={[s.dayChip, active && s.dayChipActive]}
                    onPress={() => toggleEditDay(d.key)}
                    activeOpacity={0.8}
                  >
                    <Text style={[s.dayChipTxt, active && s.dayChipTxtActive]}>{d.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            {editDays.length !== trainingDaysCount && (
              <Text style={s.dayChipHint}>
                {editDays.length > trainingDaysCount
                  ? `That's ${editDays.length} days — your program has ${trainingDaysCount} sessions a week. Unpick ${editDays.length - trainingDaysCount}.`
                  : `Pick ${trainingDaysCount - editDays.length} more day${trainingDaysCount - editDays.length === 1 ? '' : 's'} (${editDays.length}/${trainingDaysCount}).`}
              </Text>
            )}
            <Text style={s.dayChipNote}>
              Want to train more or fewer days per week? That changes your whole program — use Update My Program instead.
            </Text>
            <View style={[s.previewActions, { marginTop: SPACING.lg }]}>
              <TouchableOpacity
                style={[s.acceptBtn, (editDays.length !== trainingDaysCount || savingDays) && { opacity: 0.4 }]}
                disabled={editDays.length !== trainingDaysCount || savingDays}
                onPress={saveTrainingDays}
                activeOpacity={0.85}
              >
                {savingDays
                  ? <ActivityIndicator color={COLORS.primary} />
                  : (<>
                      <MaterialCommunityIcons name="check" size={18} color={COLORS.primary} />
                      <Text style={s.acceptBtnText}>Save Training Days</Text>
                    </>)}
              </TouchableOpacity>
              <TouchableOpacity style={s.cancelPreviewBtn} onPress={() => setShowDaysModal(false)} activeOpacity={0.8}>
                <Text style={s.cancelPreviewText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* ── BETA RESET TYPED CONFIRMATION MODAL ──────────────────────────── */}
      <Modal visible={showBetaResetModal} transparent animationType="slide" onRequestClose={() => setShowBetaResetModal(false)}>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
          <View style={s.previewOverlay}>
            <View style={[s.previewSheet, s.betaModalSheet]}>
              <View style={s.betaModalHeader}>
                <MaterialCommunityIcons name="skull-outline" size={28} color="#EF5350" />
                <Text style={s.betaModalTitle}>DANGER ZONE</Text>
              </View>
              <Text style={s.betaModalWarning}>
                This wipes ALL data permanently: training plan, logs, PRs, profile, coach memory, streaks, and badges.
              </Text>
              <Text style={s.betaModalWarning2}>
                This cannot be undone. There is no recovery.
              </Text>

              <Text style={s.betaModalInputLabel}>Type RESET to confirm</Text>
              <TextInput
                style={s.betaModalInput}
                value={betaResetText}
                onChangeText={t => setBetaResetText(t.toUpperCase())}
                placeholder="RESET"
                placeholderTextColor="#444"
                autoCapitalize="characters"
                returnKeyType="done"
                autoFocus
              />

              <View style={[s.previewActions, { marginTop: SPACING.lg }]}>
                <TouchableOpacity
                  style={[s.betaResetBtn, betaResetText !== 'RESET' && { opacity: 0.4 }]}
                  onPress={executeBetaReset}
                  disabled={betaResetText !== 'RESET'}
                  activeOpacity={0.85}
                >
                  <MaterialCommunityIcons name="delete-forever-outline" size={18} color="#fff" />
                  <Text style={s.betaResetBtnText}>Delete Everything</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={s.cancelPreviewBtn}
                  onPress={() => { setShowBetaResetModal(false); setBetaResetText(''); }}
                  activeOpacity={0.8}
                >
                  <Text style={s.cancelPreviewText}>Cancel — Keep My Data</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* ── INJURY PREVIEW MODAL ─────────────────────────────────────────── */}
      <Modal visible={showPreview} transparent animationType="slide" onRequestClose={() => setShowPreview(false)}>
        <View style={s.previewOverlay}>
          <View style={s.previewSheet}>
            <View style={s.previewHeader}>
              <MaterialCommunityIcons name="alert-circle-outline" size={22} color={COLORS.accent} />
              <Text style={s.previewTitle}>Review Program Changes</Text>
            </View>
            <Text style={s.previewSummary}>{previewData?.summary}</Text>

            <ScrollView style={s.previewScroll} showsVerticalScrollIndicator={false}>
              {(previewData?.addedInjuries?.length ?? 0) > 0 && (
                <View style={s.previewSection}>
                  <Text style={[s.previewSectionLabel, { color: COLORS.status.error }]}>Injuries Being Added</Text>
                  <View style={s.previewChipRow}>
                    {previewData!.addedInjuries.map(inj => (
                      <View key={inj} style={[s.previewChip, s.previewChipRed]}>
                        <Text style={s.previewChipTextRed}>{inj}</Text>
                      </View>
                    ))}
                  </View>
                </View>
              )}
              {(previewData?.removedInjuries?.length ?? 0) > 0 && (
                <View style={s.previewSection}>
                  <Text style={[s.previewSectionLabel, { color: COLORS.status.success }]}>Injuries Resolved</Text>
                  <View style={s.previewChipRow}>
                    {previewData!.removedInjuries.map(inj => (
                      <View key={inj} style={[s.previewChip, s.previewChipGreen]}>
                        <Text style={s.previewChipTextGreen}>{inj}</Text>
                      </View>
                    ))}
                  </View>
                </View>
              )}
              {(previewData?.exercisesRestricted?.length ?? 0) > 0 && (
                <View style={s.previewSection}>
                  <Text style={s.previewSectionLabel}>⛔ Exercises Being Restricted</Text>
                  {previewData!.exercisesRestricted.map(ex => (
                    <View key={ex.name} style={s.previewExRow}>
                      <View style={s.previewExLeft}>
                        <Text style={s.previewExName}>{ex.name}</Text>
                        <Text style={s.previewExCat}>{ex.category}</Text>
                      </View>
                      <Text style={s.previewExReason}>{ex.reason}</Text>
                    </View>
                  ))}
                </View>
              )}
              {(previewData?.exercisesRestored?.length ?? 0) > 0 && (
                <View style={s.previewSection}>
                  <Text style={s.previewSectionLabel}>✅ Exercises Restored</Text>
                  {previewData!.exercisesRestored.map(ex => (
                    <View key={ex.name} style={s.previewExRow}>
                      <View style={s.previewExLeft}>
                        <Text style={s.previewExName}>{ex.name}</Text>
                        <Text style={s.previewExCat}>{ex.category}</Text>
                      </View>
                      <Text style={[s.previewExReason, { color: COLORS.status.success }]}>{ex.reason}</Text>
                    </View>
                  ))}
                </View>
              )}
              {(previewData?.exercisesRestricted?.length ?? 0) === 0 &&
               (previewData?.exercisesRestored?.length ?? 0) === 0 && (
                <View style={s.previewNoChange}>
                  <MaterialCommunityIcons name="check-circle-outline" size={24} color={COLORS.accent} />
                  <Text style={s.previewNoChangeText}>No specific exercises are affected by this change.</Text>
                </View>
              )}
            </ScrollView>

            <View style={s.previewActions}>
              <TouchableOpacity
                style={s.acceptBtn}
                onPress={doAcceptInjuryChanges}
                disabled={saving}
                activeOpacity={0.85}
              >
                {saving ? (
                  <ActivityIndicator size="small" color={COLORS.primary} />
                ) : (
                  <>
                    <MaterialCommunityIcons name="check" size={18} color={COLORS.primary} />
                    <Text style={s.acceptBtnText}>Accept & Apply Changes</Text>
                  </>
                )}
              </TouchableOpacity>
              <TouchableOpacity style={s.cancelPreviewBtn} onPress={() => setShowPreview(false)} activeOpacity={0.8}>
                <Text style={s.cancelPreviewText}>Cancel — Keep Editing</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

// ── Sub-components ────────────────────────────────────────────────────────────

function SectionHeader({ title }: { title: string }) {
  return (
    <Text style={sh.text}>{title}</Text>
  );
}
const sh = StyleSheet.create({
  text: {
    fontSize: 10, fontWeight: '700' as any, color: '#555',
    letterSpacing: 1.5, textTransform: 'uppercase',
    paddingHorizontal: SPACING.lg, paddingTop: SPACING.lg + 4, paddingBottom: SPACING.sm,
  },
});

const imp = StyleSheet.create({
  count: { color: COLORS.text.primary, fontSize: 26, fontWeight: '800', marginBottom: 2 },
  subtitle: { color: COLORS.text.secondary, fontSize: FONTS.sizes.sm, marginTop: 2 },
  row: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 6 },
  rowLabel: { color: COLORS.text.secondary, fontSize: FONTS.sizes.sm },
  rowValue: { color: COLORS.text.primary, fontSize: FONTS.sizes.sm, fontWeight: '700' },
  note: { color: COLORS.text.muted, fontSize: FONTS.sizes.xs, lineHeight: 16, marginTop: 6 },
  primaryBtn: { backgroundColor: '#C9A84C', borderRadius: RADIUS.lg, paddingVertical: 12, alignItems: 'center', marginTop: 14 },
  primaryBtnText: { color: '#000', fontSize: FONTS.sizes.sm, fontWeight: '800' },
  secondaryBtn: { borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)', borderRadius: RADIUS.lg, paddingVertical: 11, alignItems: 'center', marginTop: 8 },
  secondaryBtnText: { color: COLORS.text.primary, fontSize: FONTS.sizes.sm, fontWeight: '700' },
});

function InfoRow({ label, value, last }: { label: string; value: string; last?: boolean }) {
  return (
    <View style={[ir.row, !last && { borderBottomWidth: 1, borderBottomColor: '#1A1A1E' }]}>
      <Text style={ir.label}>{label}</Text>
      <Text style={ir.value}>{value}</Text>
    </View>
  );
}
const ir = StyleSheet.create({
  row:   { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 11 },
  label: { color: '#888', fontSize: 14 },
  value: { color: '#E8E8E6', fontWeight: '600' as any, fontSize: 14, maxWidth: '60%', textAlign: 'right' },
});

function SimpleNotifRow({ label, value, onToggle, last }: { label: string; value: boolean; onToggle: () => void; last?: boolean }) {
  return (
    <View style={[nr.row, !last && { borderBottomWidth: 1, borderBottomColor: '#1A1A1E' }]}>
      <Text style={nr.label}>{label}</Text>
      <Switch
        value={value}
        onValueChange={onToggle}
        trackColor={{ false: COLORS.surfaceHighlight, true: COLORS.accent }}
        thumbColor='#E8E8E6'
      />
    </View>
  );
}
const nr = StyleSheet.create({
  row:   { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 11 },
  label: { color: '#E8E8E6', fontSize: 14, fontWeight: '500' as any },
});

// ── Inline hour/minute picker (JS-only: the native build carries no
//    date-picker module, and Settings must stay OTA-updatable) ────────────────
function InlineTimePicker({ initialHour, initialMinute, onSet, onCancel }: {
  initialHour: number; initialMinute: number;
  onSet: (h: number, m: number) => void; onCancel: () => void;
}) {
  const [h, setH] = useState(initialHour);
  const [m, setM] = useState([0, 15, 30, 45].includes(initialMinute) ? initialMinute : 0);
  const fmt = (hh: number, mm: number) => `${((hh + 11) % 12) + 1}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`;
  return (
    <View style={tp.box}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
        {Array.from({ length: 17 }, (_, i) => i + 5).map(hr => (
          <TouchableOpacity key={hr} onPress={() => setH(hr)} style={[tp.chip, h === hr && tp.chipOn]}>
            <Text style={[tp.chipText, h === hr && tp.chipTextOn]}>{((hr + 11) % 12) + 1} {hr < 12 ? 'AM' : 'PM'}</Text>
          </TouchableOpacity>
        ))}
      </ScrollView>
      <View style={{ flexDirection: 'row', gap: 6, marginTop: 8 }}>
        {[0, 15, 30, 45].map(mm => (
          <TouchableOpacity key={mm} onPress={() => setM(mm)} style={[tp.chip, { flex: 1, alignItems: 'center' }, m === mm && tp.chipOn]}>
            <Text style={[tp.chipText, m === mm && tp.chipTextOn]}>:{String(mm).padStart(2, '0')}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
        <TouchableOpacity onPress={onCancel} style={[tp.btn, { borderWidth: 1, borderColor: '#2A2A2E' }]}>
          <Text style={[tp.chipText]}>Cancel</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={() => onSet(h, m)} style={[tp.btn, { backgroundColor: COLORS.accent }]}>
          <Text style={{ fontSize: 12, fontWeight: '800', color: '#141414' }}>Set {fmt(h, m)}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}
const tp = StyleSheet.create({
  timeRow:      { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 9, paddingLeft: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1E' },
  timeRowLabel: { color: COLORS.text.muted, fontSize: 13 },
  timeRowValue: { color: COLORS.accent, fontSize: 13, fontWeight: '700' as any },
  box:          { marginVertical: 8, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: '#2A2A2E', backgroundColor: '#141418' },
  chip:         { paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: '#2A2A2E' },
  chipOn:       { borderColor: COLORS.accent, backgroundColor: COLORS.accent + '22' },
  chipText:     { fontSize: 12, fontWeight: '700' as any, color: '#8A8A8E' },
  chipTextOn:   { color: COLORS.accent },
  btn:          { flex: 1, alignItems: 'center', paddingVertical: 10, borderRadius: 8 },
  // Per-day reminder time rows
  dayRow:       { flexDirection: 'row', alignItems: 'center', borderBottomWidth: 1, borderBottomColor: '#1A1A1E' },
  dayRowMain:   { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8, paddingLeft: 24 },
  dayRowLabel:  { color: COLORS.text.secondary, fontSize: 13 },
  dayRowDefault:{ color: COLORS.text.muted, fontSize: 12 },
  dayReset:     { paddingHorizontal: 12, paddingVertical: 8 },
  dayResetText: { color: '#8A8A8E', fontSize: 11, fontWeight: '700' as any },
});

// ── Styles ────────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  safe:    { flex: 1, backgroundColor: COLORS.background },
  scroll:  { paddingBottom: SPACING.lg },
  loading: { flex: 1, backgroundColor: COLORS.background, justifyContent: 'center', alignItems: 'center' },

  // Header
  header:       { flexDirection: 'row', alignItems: 'center', padding: SPACING.lg, paddingTop: SPACING.xl },
  headerBtn:    { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  headerSpacer: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  title:        { flex: 1, fontSize: FONTS.sizes.xl, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, letterSpacing: 2, textAlign: 'center' },

  // Profile card
  profileCard:    { marginHorizontal: SPACING.lg, backgroundColor: '#111114', borderRadius: 12, padding: SPACING.lg, borderWidth: 1, borderColor: '#1E1E22', marginBottom: SPACING.sm },
  profileRow:     { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, marginBottom: SPACING.md },
  avatar:         { width: 52, height: 52, borderRadius: 26, backgroundColor: 'rgba(201,168,76,0.12)', borderWidth: 2, borderColor: 'rgba(201,168,76,0.35)', justifyContent: 'center', alignItems: 'center' },
  avatarText:     { fontSize: FONTS.sizes.lg, fontWeight: FONTS.weights.heavy, color: COLORS.accent },
  profileName:    { fontSize: FONTS.sizes.xl, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, lineHeight: 26 },
  profileEmail:   { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, marginTop: 2 },
  editProfileBtn: { width: 34, height: 34, borderRadius: 17, backgroundColor: 'rgba(201,168,76,0.1)', borderWidth: 1, borderColor: 'rgba(201,168,76,0.25)', justifyContent: 'center', alignItems: 'center' },
  badgeRow:       { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  badge:          { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 100, backgroundColor: '#1E1E22', borderWidth: 1, borderColor: '#2A2A2E' },
  badgeGold:      { backgroundColor: 'rgba(201,168,76,0.08)', borderColor: 'rgba(201,168,76,0.25)' },
  badgeText:      { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, fontWeight: FONTS.weights.semibold },
  badgeTextGold:  { color: COLORS.accent },

  // Cards
  card: { marginHorizontal: SPACING.lg, backgroundColor: '#111114', borderRadius: 12, padding: SPACING.lg, borderWidth: 1, borderColor: '#1E1E22', marginBottom: SPACING.sm },

  // Chips (injuries + weaknesses)
  chipWrap:       { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm, marginBottom: SPACING.sm },
  injuryChip:     { flexDirection: 'row', alignItems: 'center', gap: 5, backgroundColor: 'rgba(229,87,87,0.1)', borderRadius: 100, paddingHorizontal: 12, paddingVertical: 7, borderWidth: 1, borderColor: 'rgba(229,87,87,0.25)' },
  injuryChipText: { fontSize: FONTS.sizes.xs, color: '#E55757', fontWeight: FONTS.weights.semibold },
  // Rich injury rows (severity + active/past)
  injDetailCard:     { backgroundColor: COLORS.surfaceHighlight, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: 'rgba(229,87,87,0.25)', padding: SPACING.md, gap: SPACING.sm },
  injDetailCardPast: { borderColor: COLORS.border, opacity: 0.75 },
  injDetailHeader:   { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  injDetailName:     { fontSize: FONTS.sizes.sm, color: '#E55757', fontWeight: FONTS.weights.semibold, flex: 1, marginRight: SPACING.sm },
  injSegRow:         { flexDirection: 'row', gap: SPACING.xs },
  injSegBtn:         { flex: 1, paddingVertical: 7, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, alignItems: 'center', justifyContent: 'center', minHeight: 30 },
  // Training-days editor
  dayChipRow:        { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm, marginTop: SPACING.md },
  dayChip:           { paddingVertical: 10, paddingHorizontal: 14, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, backgroundColor: 'transparent', minWidth: 52, alignItems: 'center' },
  dayChipActive:     { borderColor: COLORS.accent, backgroundColor: 'rgba(201,168,76,0.12)' },
  dayChipTxt:        { color: '#888', fontSize: 13, fontWeight: '600' as any },
  dayChipTxtActive:  { color: COLORS.accent },
  dayChipHint:       { color: COLORS.accent, fontSize: 12, marginTop: SPACING.md },
  dayChipNote:       { color: '#666', fontSize: 12, lineHeight: 17, marginTop: SPACING.md },
  injSegBtnActive:   { backgroundColor: 'rgba(201,168,76,0.15)', borderColor: COLORS.accent },
  injSegTxt:         { fontSize: 10, color: COLORS.text.secondary, fontWeight: FONTS.weights.medium },
  injSegTxtActive:   { color: COLORS.accent, fontWeight: FONTS.weights.semibold },
  // Pain-level 0-10 row (active injuries only)
  painRow:           { marginTop: SPACING.xs, gap: 6 },
  painLabel:         { fontSize: 10, color: COLORS.text.muted, fontWeight: FONTS.weights.medium, letterSpacing: 0.4, textTransform: 'uppercase' },
  painChipRow:       { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
  painChip:          { minWidth: 26, height: 26, paddingHorizontal: 6, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, alignItems: 'center', justifyContent: 'center' },
  painChipActive:    { backgroundColor: 'rgba(229,87,87,0.18)', borderColor: '#E55757' },
  painChipTxt:       { fontSize: 11, color: COLORS.text.secondary, fontWeight: FONTS.weights.medium },
  painChipTxtActive: { color: '#E55757', fontWeight: FONTS.weights.bold },
  // Coach memory transparency card
  memoryText: { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, lineHeight: 21 },
  memoryConfirmRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: SPACING.sm },
  memoryConfirmText: { fontSize: FONTS.sizes.xs, color: COLORS.status.success, fontWeight: FONTS.weights.medium },
  memoryActionsRow: { flexDirection: 'row', gap: SPACING.md, marginTop: SPACING.md },
  memoryGhostBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    paddingVertical: 8, paddingHorizontal: SPACING.md,
    borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border,
    minHeight: 34,
  },
  memoryGhostBtnText: { fontSize: FONTS.sizes.xs, color: COLORS.text.secondary, fontWeight: FONTS.weights.medium },
  memoryCorrectionWrap: { marginTop: SPACING.md },
  memoryInput: {
    backgroundColor: COLORS.surfaceHighlight, borderRadius: RADIUS.md,
    borderWidth: 1, borderColor: COLORS.border,
    color: COLORS.text.primary, fontSize: FONTS.sizes.sm,
    padding: SPACING.md, minHeight: 70, textAlignVertical: 'top',
  },
  memorySubmitBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    backgroundColor: COLORS.accent, borderRadius: RADIUS.md,
    paddingVertical: 8, paddingHorizontal: SPACING.lg, minHeight: 34,
  },
  memorySubmitBtnText: { fontSize: FONTS.sizes.xs, color: COLORS.primary, fontWeight: FONTS.weights.bold },
  weaknessChip:   { backgroundColor: 'rgba(201,168,76,0.08)', borderColor: 'rgba(201,168,76,0.2)' },
  weaknessChipText:{ color: COLORS.accent },

  addLink:     { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: SPACING.sm, marginTop: SPACING.xs },
  addLinkText: { fontSize: FONTS.sizes.sm, color: COLORS.accent, fontWeight: FONTS.weights.semibold },

  emptyRow:    { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, paddingVertical: SPACING.xs },
  emptyText:   { color: COLORS.text.muted, fontSize: FONTS.sizes.sm, fontStyle: 'italic' },

  saveInjuriesBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.sm, marginTop: SPACING.md, backgroundColor: COLORS.accent, borderRadius: 12, paddingVertical: 12 },
  saveInjuriesBtnText: { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.heavy, color: COLORS.primary },

  // Preferences
  settingRow:      { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: SPACING.md },
  settingLabel:    { color: '#E8E8E6', fontSize: 14, fontWeight: '600' as any, marginBottom: 2 },
  settingDesc:     { color: '#888', fontSize: FONTS.sizes.xs },
  unitToggleRow:   { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm },
  unitLabel:       { color: COLORS.text.muted, fontWeight: FONTS.weights.bold, fontSize: FONTS.sizes.sm },
  unitLabelActive: { color: COLORS.accent },

  // Account rows
  accountRow:      { flexDirection: 'row', alignItems: 'center', gap: SPACING.md, paddingVertical: SPACING.sm },
  accountIconWrap: { width: 32, height: 32, borderRadius: 16, justifyContent: 'center', alignItems: 'center' },
  accountRowLabel: { fontSize: 14, fontWeight: '600' as any, color: COLORS.text.primary, marginBottom: 2 },
  legalNote: { fontSize: 12, color: COLORS.text.muted, lineHeight: 17, paddingHorizontal: 14, paddingBottom: 12, paddingTop: 4 },
  accountRowDesc:  { fontSize: FONTS.sizes.xs, color: '#888' },
  signOutText:     { fontSize: 14, fontWeight: '600' as any, color: '#EF5350', flex: 1 },

  // App version
  appVersionRow:  { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, marginTop: SPACING.xl, marginBottom: SPACING.md },
  appVersionIcon: { width: 20, height: 20, opacity: 0.4 },
  appVersionText: { textAlign: 'center', fontSize: FONTS.sizes.xs, color: '#333' },

  // Edit Profile / Add modals shared
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' },
  modalSheet:   { backgroundColor: COLORS.surface, borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: SPACING.xl, paddingBottom: SPACING.xxl },
  modalHandle:  { width: 40, height: 4, borderRadius: 2, backgroundColor: '#3A3A3E', alignSelf: 'center', marginBottom: SPACING.lg },
  modalTitle:   { fontSize: FONTS.sizes.lg, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, marginBottom: SPACING.lg },
  modalChipWrap:{ flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm, paddingBottom: SPACING.lg },
  modalChip:    { paddingHorizontal: SPACING.md, paddingVertical: 10, borderRadius: 100, backgroundColor: '#1E1E22', borderWidth: 1.5, borderColor: '#2A2A2E' },
  modalChipText:{ fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, fontWeight: FONTS.weights.medium },

  // Edit profile modal fields
  fieldGroup:    { gap: SPACING.xs, marginBottom: SPACING.md },
  fieldLabel:    { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold, color: COLORS.text.muted, textTransform: 'uppercase', letterSpacing: 1, marginBottom: 4 },
  fieldInput:    { backgroundColor: '#1E1E22', borderRadius: 12, paddingHorizontal: SPACING.md, height: 48, fontSize: FONTS.sizes.base, color: COLORS.text.primary, borderWidth: 1, borderColor: '#2A2A2E' },
  fieldInputRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm },
  fieldUnit:     { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, fontWeight: FONTS.weights.bold },
  expChipsRow:   { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm, marginTop: SPACING.sm },
  expChip:       { paddingHorizontal: SPACING.md, paddingVertical: 9, borderRadius: 100, backgroundColor: '#1E1E22', borderWidth: 1.5, borderColor: '#2A2A2E' },
  expChipActive:    { backgroundColor: COLORS.accent, borderColor: COLORS.accent },
  expChipText:      { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, fontWeight: FONTS.weights.semibold },
  expChipTextActive:{ color: COLORS.primary, fontWeight: FONTS.weights.heavy },

  saveBtn:     { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.sm, backgroundColor: COLORS.accent, borderRadius: 16, height: 52, marginTop: SPACING.md },
  saveBtnText: { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.primary },
  cancelLink:  { height: 44, justifyContent: 'center', alignItems: 'center', marginTop: 4 },
  cancelLinkText:{ fontSize: FONTS.sizes.sm, color: COLORS.text.muted },

  // Injury preview modal
  previewOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.75)', justifyContent: 'flex-end' },
  previewSheet:   { backgroundColor: '#111115', borderTopLeftRadius: 28, borderTopRightRadius: 28, padding: SPACING.xl, maxHeight: '90%' },
  previewHeader:  { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginBottom: SPACING.sm },
  previewTitle:   { fontSize: FONTS.sizes.lg, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary },
  previewSummary: { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, marginBottom: SPACING.lg, lineHeight: 20 },
  previewScroll:  { maxHeight: 320, marginBottom: SPACING.lg },
  previewSection: { marginBottom: SPACING.lg },
  previewSectionLabel: { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold, color: COLORS.accent, letterSpacing: 1.2, textTransform: 'uppercase', marginBottom: SPACING.sm },
  previewChipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  previewChip:         { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 100 },
  previewChipRed:      { backgroundColor: 'rgba(229,87,87,0.12)', borderWidth: 1, borderColor: 'rgba(229,87,87,0.3)' },
  previewChipTextRed:  { fontSize: FONTS.sizes.xs, color: COLORS.status.error, fontWeight: FONTS.weights.semibold },
  previewChipGreen:     { backgroundColor: 'rgba(76,175,80,0.12)', borderWidth: 1, borderColor: 'rgba(76,175,80,0.3)' },
  previewChipTextGreen: { fontSize: FONTS.sizes.xs, color: COLORS.status.success, fontWeight: FONTS.weights.semibold },
  previewExRow:    { flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#1E1E22', gap: SPACING.sm },
  previewExLeft:   { flex: 1 },
  previewExName:   { fontSize: FONTS.sizes.sm, color: COLORS.text.primary, fontWeight: FONTS.weights.semibold },
  previewExCat:    { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, marginTop: 2 },
  previewExReason: { fontSize: FONTS.sizes.xs, color: COLORS.status.error, maxWidth: '40%', textAlign: 'right', lineHeight: 16 },
  previewNoChange: { alignItems: 'center', gap: SPACING.sm, paddingVertical: SPACING.xl },
  previewNoChangeText: { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, textAlign: 'center' },
  previewActions:  { gap: SPACING.sm },
  acceptBtn:       { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.sm, backgroundColor: COLORS.accent, borderRadius: 16, height: 52, shadowColor: COLORS.accent, shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.35, shadowRadius: 12, elevation: 6 },
  acceptBtnText:     { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.primary },
  cancelPreviewBtn:  { height: 44, justifyContent: 'center', alignItems: 'center' },
  cancelPreviewText: { fontSize: FONTS.sizes.sm, color: COLORS.text.muted },

  // Rebuild modal
  rebuildSection:       { borderRadius: 14, overflow: 'hidden' },
  rebuildSectionHeader: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, paddingHorizontal: SPACING.md, paddingVertical: 9, borderWidth: 1, borderRadius: 14, borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
  rebuildSectionLabel:  { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, letterSpacing: 1.2, textTransform: 'uppercase' },
  rebuildItem:          { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, paddingHorizontal: SPACING.md, paddingVertical: 8, backgroundColor: 'rgba(255,255,255,0.03)', borderBottomWidth: 1, borderBottomColor: 'rgba(255,255,255,0.05)' },
  rebuildItemText:      { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary },

  // Beta tester section
  betaCard:         { borderColor: 'rgba(239,83,80,0.2)', borderWidth: 1 },
  betaWarningRow:   { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm },
  betaWarningText:  { flex: 1, fontSize: FONTS.sizes.xs, color: '#EF5350', lineHeight: 18 },

  // Beta reset modal
  betaModalSheet:     { backgroundColor: '#110808' },
  betaModalHeader:    { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginBottom: SPACING.md },
  betaModalTitle:     { fontSize: FONTS.sizes.xl, fontWeight: FONTS.weights.heavy, color: '#EF5350', letterSpacing: 1.5 },
  betaModalWarning:   { fontSize: FONTS.sizes.sm, color: '#EF5350', marginBottom: SPACING.sm, lineHeight: 20, opacity: 0.9 },
  betaModalWarning2:  { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, marginBottom: SPACING.lg, lineHeight: 18, fontStyle: 'italic' },
  betaModalInputLabel:{ fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold, color: COLORS.text.muted, letterSpacing: 1.2, textTransform: 'uppercase', marginBottom: SPACING.sm },
  betaModalInput:     { backgroundColor: '#1E0808', borderRadius: 12, paddingHorizontal: SPACING.md, height: 52, fontSize: FONTS.sizes.xl, fontWeight: FONTS.weights.heavy, color: '#EF5350', borderWidth: 1.5, borderColor: 'rgba(239,83,80,0.3)', textAlign: 'center', letterSpacing: 4 },
  betaResetBtn:       { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: SPACING.sm, backgroundColor: '#EF5350', borderRadius: 16, height: 52 },
  betaResetBtnText:   { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: '#fff' },
});
