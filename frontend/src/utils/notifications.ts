import * as Notifications from 'expo-notifications';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { DELOAD_WEEKS } from './calculations';
import { AthleteProfile } from '../types';

// ── Notification identifier keys in AsyncStorage ───────────────────────────
const NOTIF_KEYS = {
  DAILY: 'notif_daily',
  CHECKIN: 'notif_checkin',
  DELOAD_PREFIX: 'notif_deload_',
};

// ── Configure default notification handler ────────────────────────────────
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: false,
  }),
});

// ── 1. Request permissions ─────────────────────────────────────────────────
export async function requestNotificationPermissions(): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  const { status: existing } = await Notifications.getPermissionsAsync();
  if (existing === 'granted') return true;
  const { status } = await Notifications.requestPermissionsAsync();
  return status === 'granted';
}

// ── 2. Daily training reminder ─────────────────────────────────────────────
export async function scheduleDailyReminder(
  timeStr: string,       // "HH:MM" e.g. "07:00" — the default time
  currentWeek: number,
  programStartDate: string,
  // Per-weekday overrides, JS getDay() keys as strings ('0'=Sun … '6'=Sat),
  // values "HH:MM". Days absent from the map use timeStr. Empty/undefined →
  // one plain daily trigger, exactly as before this option existed.
  dayTimes?: Record<string, string> | null,
): Promise<void> {
  if (Platform.OS === 'web') return;
  await cancelDailyReminder();

  const parse = (t: string): [number, number] => {
    const [h, m] = String(t || '').split(':');
    const hour = parseInt(h, 10);
    const minute = parseInt(m, 10);
    return [Number.isFinite(hour) ? hour : 7, Number.isFinite(minute) ? minute : 0];
  };

  // Generic reminder — the user's personalized session details are shown
  // on the Today page when they open the app. Notifications can't dynamically
  // change content per day, so we keep the message generic.
  const title = 'Training Tomorrow';
  const body = 'Check your program for tomorrow\'s session. Stay consistent!';

  const overrides = dayTimes && Object.keys(dayTimes).length > 0 ? dayTimes : null;

  if (!overrides) {
    const [hour, minute] = parse(timeStr);
    const id = await Notifications.scheduleNotificationAsync({
      content: { title, body, sound: true },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DAILY,
        hour,
        minute,
      },
    });
    await AsyncStorage.setItem(NOTIF_KEYS.DAILY, id);
    return;
  }

  // Per-day times: one weekly trigger per weekday at that day's effective time.
  const ids: string[] = [];
  for (let jsDay = 0; jsDay <= 6; jsDay++) {
    const [hour, minute] = parse(overrides[String(jsDay)] ?? timeStr);
    try {
      const id = await Notifications.scheduleNotificationAsync({
        content: { title, body, sound: true },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.WEEKLY,
          weekday: jsDay + 1, // expo weekly triggers: 1=Sunday … 7=Saturday
          hour,
          minute,
        },
      });
      ids.push(id);
    } catch { /* one bad day must not kill the rest */ }
  }
  await AsyncStorage.setItem(NOTIF_KEYS.DAILY, JSON.stringify(ids));
}

export async function cancelDailyReminder(): Promise<void> {
  if (Platform.OS === 'web') return;
  const raw = await AsyncStorage.getItem(NOTIF_KEYS.DAILY);
  if (raw) {
    // Either one plain id (single daily trigger) or a JSON array of ids
    // (per-day weekly triggers).
    let ids: string[] = [raw];
    if (raw.startsWith('[')) {
      try { ids = JSON.parse(raw); } catch { ids = [raw]; }
    }
    for (const id of ids) {
      try { await Notifications.cancelScheduledNotificationAsync(id); } catch {}
    }
    await AsyncStorage.removeItem(NOTIF_KEYS.DAILY);
  }
}

// ── 3. Deload week alerts ──────────────────────────────────────────────────
export async function scheduleDeloadAlerts(
  currentWeek: number,
  programStartDate: string
): Promise<void> {
  if (Platform.OS === 'web') return;
  await cancelDeloadAlerts();

  const startDate = new Date(programStartDate);
  const now = new Date();

  for (const deloadWeek of DELOAD_WEEKS) {
    if (deloadWeek <= currentWeek) continue; // skip past weeks

    // Monday of that deload week = startDate + (deloadWeek - 1) * 7 days
    const monday = new Date(startDate);
    monday.setDate(startDate.getDate() + (deloadWeek - 1) * 7);
    monday.setHours(7, 0, 0, 0);

    if (monday <= now) continue; // skip if already passed

    const id = await Notifications.scheduleNotificationAsync({
      content: {
        title: 'Deload Week',
        body: 'This is a deload week. Keep intensity low, move well.',
        sound: true,
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: monday,
      },
    });

    await AsyncStorage.setItem(`${NOTIF_KEYS.DELOAD_PREFIX}${deloadWeek}`, id);
  }
}

export async function cancelDeloadAlerts(): Promise<void> {
  if (Platform.OS === 'web') return;
  for (const deloadWeek of DELOAD_WEEKS) {
    const key = `${NOTIF_KEYS.DELOAD_PREFIX}${deloadWeek}`;
    const id = await AsyncStorage.getItem(key);
    if (id) {
      await Notifications.cancelScheduledNotificationAsync(id);
      await AsyncStorage.removeItem(key);
    }
  }
}

// ── 4. Weekly check-in reminder (Sundays) ─────────────────────────────────
export async function scheduleWeeklyCheckin(): Promise<void> {
  if (Platform.OS === 'web') return;
  await cancelWeeklyCheckin();

  const id = await Notifications.scheduleNotificationAsync({
    content: {
      title: 'Weekly Check-In',
      body: 'Time for your weekly check-in. Review the week and plan ahead.',
      sound: true,
    },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.WEEKLY,
      weekday: 2,  // 1=Sunday, 2=Monday in Expo's weekday numbering
      hour: 19,
      minute: 0,
    },
  });

  await AsyncStorage.setItem(NOTIF_KEYS.CHECKIN, id);
}

export async function cancelWeeklyCheckin(): Promise<void> {
  if (Platform.OS === 'web') return;
  const id = await AsyncStorage.getItem(NOTIF_KEYS.CHECKIN);
  if (id) {
    await Notifications.cancelScheduledNotificationAsync(id);
    await AsyncStorage.removeItem(NOTIF_KEYS.CHECKIN);
  }
}

// ── 5. PR alert (fires immediately) ───────────────────────────────────────
export async function sendPRAlert(
  exercise: string,
  weight: number,
  e1rm: number
): Promise<void> {
  if (Platform.OS === 'web') return;
  const granted = await requestNotificationPermissions();
  if (!granted) return;

  await Notifications.scheduleNotificationAsync({
    content: {
      title: 'New PR 🏆',
      body: `${exercise}: ${weight} lbs. e1RM ${e1rm} lbs.`,
      sound: true,
    },
    trigger: null,
  });
}

// ── 5b. Training-day reminders (date triggers, next 4 weeks) ───────────────
// Owned here so the Calendar screen and the Settings training-days editor
// schedule the exact same thing. Tagged data.type='training_reminder'; a
// reschedule first cancels every notification carrying that tag.
const DAY_TO_JS: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3,
  thursday: 4, friday: 5, saturday: 6,
};

export async function scheduleTrainingReminders(
  preferredDays: string[],
  hour: number,
  minute: number,
): Promise<void> {
  if (Platform.OS === 'web') return;
  // Cancel previous training reminders
  const scheduled = await Notifications.getAllScheduledNotificationsAsync();
  for (const n of scheduled) {
    if ((n.content.data as any)?.type === 'training_reminder') {
      await Notifications.cancelScheduledNotificationAsync(n.identifier);
    }
  }

  const now = new Date();
  // Schedule for next 4 weeks (iOS limits to 64 total notifications)
  for (let week = 0; week < 4; week++) {
    for (const dayName of preferredDays) {
      const jsDay = DAY_TO_JS[dayName.toLowerCase()];
      if (jsDay === undefined) continue;

      const d = new Date(now);
      const currentDay = d.getDay();
      let daysUntil = (jsDay - currentDay + 7) % 7;
      if (daysUntil === 0 && (d.getHours() > hour || (d.getHours() === hour && d.getMinutes() >= minute))) {
        daysUntil = 7;
      }
      d.setDate(d.getDate() + daysUntil + week * 7);
      d.setHours(hour, minute, 0, 0);

      if (d > now) {
        try {
          await Notifications.scheduleNotificationAsync({
            content: {
              title: '💪 Training Day',
              body: `Time to train! Open your program for today's session.`,
              sound: true,
              data: { type: 'training_reminder', day: dayName },
            },
            trigger: {
              type: Notifications.SchedulableTriggerInputTypes.DATE,
              date: d,
            },
          });
        } catch (err) {
          console.warn(`[Reminders] Failed to schedule for ${d.toISOString()}:`, err);
          // Don't throw — continue scheduling the rest
        }
      }
    }
  }
}

/**
 * Move existing training reminders onto a new set of days. Deliberately a
 * no-op unless notification permission is granted AND reminders are already
 * scheduled — changing training days must never turn reminders ON as a side
 * effect. Returns true when reminders were moved.
 */
export async function rescheduleTrainingRemindersIfActive(
  preferredDays: string[],
  hour: number,
  minute: number,
): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  try {
    const perm = await Notifications.getPermissionsAsync();
    if (!perm.granted) return false;
    const scheduled = await Notifications.getAllScheduledNotificationsAsync();
    const active = scheduled.some(n => (n.content.data as any)?.type === 'training_reminder');
    if (!active) return false;
    await scheduleTrainingReminders(preferredDays, hour, minute);
    return true;
  } catch {
    return false;
  }
}

// ── 6. Cancel a single notification by identifier ─────────────────────────
export async function cancelNotification(id: string): Promise<void> {
  if (Platform.OS === 'web') return;
  await Notifications.cancelScheduledNotificationAsync(id);
}

// ── 7. Master setup — called on app start ─────────────────────────────────
export async function setupAllNotifications(profile: AthleteProfile): Promise<void> {
  if (Platform.OS === 'web') return;

  const granted = await requestNotificationPermissions();
  if (!granted) return;

  const { notifications, currentWeek, programStartDate } = profile;

  if (notifications?.dailyReminder) {
    await scheduleDailyReminder(
      notifications.dailyReminderTime || '07:00',
      currentWeek,
      programStartDate,
      (notifications as any)?.dailyReminderDayTimes || null
    );
  } else {
    await cancelDailyReminder();
  }

  if (notifications?.deloadAlert) {
    await scheduleDeloadAlerts(currentWeek, programStartDate);
  } else {
    await cancelDeloadAlerts();
  }

  if (notifications?.weeklyCheckin) {
    await scheduleWeeklyCheckin();
  } else {
    await cancelWeeklyCheckin();
  }

  // PR alerts are fire-and-forget (triggered per log entry) — no scheduling needed here
}

// ── 8. Standing rest-day reminders (Eric, Dec 24) ──────────────────────────
// Weekly local notifications on the plan's rest weekdays at a chosen time,
// shared by the Today rest-day card and Settings. Alert-free: callers show
// their own UI from the returned status.
import { calendarApi } from './api';

const STANDING_REST_KEY = 'rest_reminder_standing';

export type StandingRestInfo = { hour: number; minute: number; label: string; ids: string[]; lastSync: string; skippedFor?: string };

export async function getStandingRestReminder(): Promise<StandingRestInfo | null> {
  try {
    const raw = await AsyncStorage.getItem(STANDING_REST_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

export async function cancelStandingRestRemindersUtil(): Promise<void> {
  if (Platform.OS === 'web') return;
  try {
    const prev = await getStandingRestReminder();
    for (const id of (prev?.ids || [])) {
      try { await Notifications.cancelScheduledNotificationAsync(id); } catch {}
    }
    await AsyncStorage.removeItem(STANDING_REST_KEY);
  } catch {}
}

/** skipJsDay (JS getDay(), 0=Sun…6=Sat): leave that weekday out of this round —
    used once something is already logged today; the daily resync restores it. */
export async function scheduleStandingRestRemindersUtil(
  hour: number, minute: number, label: string, skipJsDay: number | null = null,
): Promise<{ status: 'ok'; restCount: number } | { status: 'no-permission' | 'no-plan' | 'schedule-unavailable' | 'error' }> {
  if (Platform.OS === 'web') return { status: 'error' };
  try {
    const granted = await requestNotificationPermissions();
    if (!granted) return { status: 'no-permission' };
    // This week's dates, Monday-first, from the local date.
    const now = new Date();
    const monday = new Date(now);
    monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
    const fmt = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const sunday = new Date(monday); sunday.setDate(monday.getDate() + 6);
    const planWeekdays = new Set<number>(); // JS getDay(): 0=Sun…6=Sat
    try {
      const resp: any = await calendarApi.getEvents(fmt(monday), fmt(sunday));
      for (const ev of (resp?.events || [])) {
        if (ev?.kind === 'logged' || !ev?.date) continue;
        planWeekdays.add(new Date(ev.date + 'T12:00:00').getDay());
      }
    } catch { return { status: 'schedule-unavailable' }; }
    if (planWeekdays.size === 0) return { status: 'no-plan' };
    await cancelStandingRestRemindersUtil();
    const ids: string[] = [];
    for (let jsDay = 0; jsDay <= 6; jsDay++) {
      if (planWeekdays.has(jsDay)) continue;              // training day
      if (skipJsDay !== null && jsDay === skipJsDay) continue; // already logged today
      const id = await Notifications.scheduleNotificationAsync({
        content: {
          title: 'Active rest day',
          body: 'Walk, stretch or do something light — log it in The Program.',
          sound: true,
        },
        trigger: {
          type: Notifications.SchedulableTriggerInputTypes.WEEKLY,
          weekday: jsDay + 1, // expo weekly triggers: 1=Sunday … 7=Saturday
          hour, minute,
        } as any,
      });
      ids.push(id);
    }
    const today = new Date();
    const localDate = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    await AsyncStorage.setItem(STANDING_REST_KEY, JSON.stringify({
      hour, minute, label, ids, lastSync: localDate,
      ...(skipJsDay !== null ? { skippedFor: localDate } : {}),
    }));
    return { status: 'ok', restCount: 7 - planWeekdays.size };
  } catch { return { status: 'error' }; }
}
