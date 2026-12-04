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
  timeStr: string,       // "HH:MM" e.g. "07:00"
  currentWeek: number,
  programStartDate: string
): Promise<void> {
  if (Platform.OS === 'web') return;
  await cancelDailyReminder();

  const [hourStr, minuteStr] = timeStr.split(':');
  const hour = parseInt(hourStr, 10);
  const minute = parseInt(minuteStr, 10);

  // Generic reminder — the user's personalized session details are shown
  // on the Today page when they open the app. Notifications can't dynamically
  // change content per day, so we keep the message generic.
  const title = 'Training Tomorrow';
  const body = 'Check your program for tomorrow\'s session. Stay consistent!';

  const id = await Notifications.scheduleNotificationAsync({
    content: { title, body, sound: true },
    trigger: {
      type: Notifications.SchedulableTriggerInputTypes.DAILY,
      hour,
      minute,
    },
  });

  await AsyncStorage.setItem(NOTIF_KEYS.DAILY, id);
}

export async function cancelDailyReminder(): Promise<void> {
  if (Platform.OS === 'web') return;
  const id = await AsyncStorage.getItem(NOTIF_KEYS.DAILY);
  if (id) {
    await Notifications.cancelScheduledNotificationAsync(id);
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
      programStartDate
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
