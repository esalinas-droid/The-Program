import React, { useState, useRef, useEffect } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity,
  SafeAreaView, Platform, Animated,
  TextInput, ActivityIndicator, Alert, Image,
  KeyboardAvoidingView, Dimensions, Linking, Modal,
} from 'react-native';
import { Calendar } from 'react-native-calendars';
import { WEAKNESS_IMAGES, EQUIPMENT_IMAGES, ANATOMY_IMAGES } from '../src/constants/onboardingAssets';
import { useRouter, useLocalSearchParams } from 'expo-router';
import * as Haptics from 'expo-haptics';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as FileSystem from 'expo-file-system';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { COLORS, SPACING, FONTS, RADIUS } from '../src/constants/theme';
import { saveProfile } from '../src/utils/storage';
import { programApi, profileApi, uploadApi, planApi } from '../src/utils/api';
import { getLocalDateString } from '../src/utils/dateHelpers';
import { getStoredUser, getAuthToken, storeUser } from '../src/utils/auth';

// Alert.alert is a no-op on react-native-web, so on web fall back to
// window.alert / window.confirm and still run the button callbacks.
type AlertButton = { text: string; style?: 'default' | 'cancel' | 'destructive'; onPress?: () => void };
const webSafeAlert = (title: string, message?: string, buttons?: AlertButton[]) => {
  if (Platform.OS === 'web') {
    const body = message ? `${title}\n\n${message}` : title;
    if (buttons && buttons.length > 1) {
      const confirmBtn = buttons.find(b => b.style !== 'cancel') || buttons[buttons.length - 1];
      const cancelBtn = buttons.find(b => b.style === 'cancel');
      if (window.confirm(body)) confirmBtn?.onPress?.();
      else cancelBtn?.onPress?.();
    } else {
      window.alert(body);
      buttons?.[0]?.onPress?.();
    }
    return;
  }
  Alert.alert(title, message, buttons);
};

// ── Competition-date helpers ──────────────────────────────────────────────────
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isoDaysFromNow = (days: number): string => {
  const t = new Date();
  t.setDate(t.getDate() + days);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
};
// Old profiles may hold free-text dates ("November 2025") — show those as-is.
const formatCompDate = (d: string): string => {
  if (!ISO_DATE_RE.test(d)) return d;
  const dt = new Date(`${d}T00:00:00`);
  return isNaN(dt.getTime())
    ? d
    : dt.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
};

// ── Types ──────────────────────────────────────────────────────────────────────
type StepConfig = {
  id:       number;
  key:      string;
  title:    string;
  validate: () => boolean;
  render:   () => React.JSX.Element | null;
};

// ── Constants ─────────────────────────────────────────────────────────────────

const STEP_META = [
  {
    greeting:  "Welcome to The Program.",
    question:  "What's your name?",
    subtext:   "So your coach knows who they're working with.",
    canSkip:   false,
  },
  {
    greeting:  "Let's get to know each other.",
    question:  "What's your primary\ntraining goal?",
    subtext:   "We'll build your entire program around this.",
    canSkip:   false,
  },
  {
    greeting:  "Good choice.",
    question:  "How long have you been\ntraining seriously?",
    subtext:   "This helps us calibrate intensity and volume.",
    canSkip:   false,
  },
  {
    greeting:  "Now let's talk numbers.",
    question:  "What are your current\nbest lifts?",
    subtext:   "Approximate is fine — we calibrate as you train.",
    canSkip:   true,
  },
  {
    greeting:  "Body composition matters.",
    question:  "What's your current\nbody weight?",
    subtext:   "Used to set intensity zones and track progress.",
    canSkip:   false,
  },
  {
    greeting:  "Let's plan your schedule.",
    question:  "How many days per week\ncan you train?",
    subtext:   "Be realistic. Consistency beats frequency every time.",
    canSkip:   false,
  },
  {
    greeting:  "Your program is more effective when we know this.",
    question:  "Where's your weakest/sticking\npoint on your lifts?",
    subtext:   "Select all that apply — your coach will target these directly.",
    canSkip:   true,
  },
  {
    greeting:  "Equipment shapes your exercise menu.",
    question:  "What specialty equipment\ndo you have access to?",
    subtext:   "Select all that apply. This determines your exercise variations.",
    canSkip:   true,
  },
  {
    greeting:  "Conditioning counts too.",
    question:  "How do you like\nto condition?",
    subtext:   "Pick any you enjoy — we'll work them into your conditioning days. Skip for coach's choice.",
    canSkip:   true,
  },
  {
    greeting:  "Your coach needs to know what to work around.",
    question:  "Any injuries or pain\nto manage?",
    subtext:   "Select all that apply. Your program will work around these.",
    canSkip:   true,
  },
  {
    greeting:  "This helps your coach keep you safe.",
    question:  "Any medical documents\nto share?",
    subtext:   "Upload X-rays, doctor's notes, or PT reports. Your coach will use these to protect you. Completely optional.",
    canSkip:   true,
  },
  {
    greeting:  "Recovery is where strength is made.",
    question:  "Tell me about your\nrecovery quality.",
    subtext:   "This directly affects your volume prescription.",
    canSkip:   false,
  },
  {
    greeting:  "Almost there.",
    question:  "Where do you train &\ndo you have a competition?",
    subtext:   "Gym environment + competition timeline shape your periodization.",
    canSkip:   false,
  },
  {
    greeting:  "One last thing.",
    question:  "Do you have a current\nworkout program?",
    subtext:   "Describe it and we'll build around what's already working for you. Or skip to let the AI design from scratch.",
    canSkip:   true,
  },
];

const TOTAL_STEPS = STEP_META.length; // 14

// ── The 6-question intake (launch decision) ──────────────────────────────────
// Program mode asks only these, in this order: goal, experience, days/week,
// best lifts (skippable), equipment, injuries. Positions map to the original
// step ids, so every render/validation switch below stays untouched and the
// dropped questions keep working for rebuild prefill and progressive capture
// (bodyweight → check-ins, recovery → readiness, meet → Home card, current
// program → the upload path).
const PROGRAM_STEP_IDS = [2, 3, 6, 4, 8, 10];

const GOALS = [
  { label: 'Strength',             icon: 'weight-lifter'    },
  { label: 'Hypertrophy',          icon: 'arm-flex-outline' },
  { label: 'Powerlifting',         icon: 'podium'           },
  { label: 'Strongman',            icon: 'dumbbell'         },
  { label: 'Athletic Performance', icon: 'run-fast'         },
  { label: 'General Fitness',      icon: 'heart-pulse'      },
];

const EXPERIENCE = [
  { label: 'Beginner',     detail: 'Less than 1 year — learning the patterns'          },
  { label: 'Intermediate', detail: '1–3 years — building consistent strength'           },
  { label: 'Advanced',     detail: '3+ years — optimizing every variable'               },
  { label: 'Elite',        detail: 'Competing in strength sports (or training to)'      },
];

const BASE_LIFT_FIELDS = [
  { key: 'squat',    label: 'Back Squat'          },
  { key: 'bench',    label: 'Bench Press'         },
  { key: 'deadlift', label: 'Deadlift'            },
  { key: 'ohp',      label: 'Overhead Press'      },
] as const;

// Labels must state the unit of measure. "Farmer's Walk" in particular is
// ambiguous — the generator prescribes farmer's PER HAND, so entering a combined
// total would double every prescribed load.
const STRONGMAN_LIFT_FIELDS = [
  { key: 'log_press',    label: 'Log Press — max'                        },
  { key: 'yoke_walk',    label: 'Yoke Walk — total weight (per 40 ft)'   },
  { key: 'atlas_stone',  label: 'Atlas Stone — stone weight (to 48")'    },
  { key: 'farmer_walk',  label: "Farmer's Walk — per hand (per 50 ft)"   },
] as const;

const TRAINING_DAYS = [
  { days: 2, desc: 'Minimum effective — full body'       },
  { days: 3, desc: 'Three days — simple and powerful'    },
  { days: 4, desc: 'Four days — upper / lower split'     },
  { days: 5, desc: 'Five days — high volume approach'    },
  { days: 6, desc: 'Six days — full frequency'           },
];

const PRIMARY_WEAKNESSES = [
  { label: 'Off the chest / bottom ROM',         icon: 'arrow-collapse-down'  },
  { label: 'Tricep lockout (top half)',           icon: 'lock-open-outline'    },
  { label: 'Shoulder girdle / pec tie-in',       icon: 'human-handsup'        },
  { label: 'Off the floor (deadlift / clean)',   icon: 'arrow-up-bold'        },
  { label: 'Knee / hip transition (mid-pull)',   icon: 'approximately-equal'  },
  { label: 'Lockout / hip drive (deadlift)',     icon: 'arrow-up-bold-circle' },
  { label: 'Squat depth / the hole',             icon: 'arrow-collapse-down'  },
  { label: 'Upper back rounding under load',     icon: 'human-queue'          },
  { label: 'Core stability / bracing',           icon: 'circle-double'        },
  { label: 'Hip mobility / achieving depth',     icon: 'rotate-left'          },
  { label: 'Shoulder / overhead mobility',       icon: 'arm-flex-outline'     },
  { label: 'Overhead lockout & stability',       icon: 'arrow-up-box-outline' },
  { label: 'Pressing strength (general upper)',  icon: 'weight-lifter'        },
  { label: 'Posterior chain (hamstrings/glutes)',icon: 'walk'                 },
  { label: 'Grip strength / forearm endurance', icon: 'hand-clap'            },
  { label: 'Conditioning / work capacity',       icon: 'heart-pulse'          },
  { label: 'Mental / confidence under maximal', icon: 'brain'                },
];

const SPECIALTY_EQUIPMENT = [
  { label: 'Safety Squat Bar (SSB)',    key: 'ssb'             },
  { label: 'Cambered Bar',              key: 'cambered_bar'    },
  { label: 'Trap Bar / Hex Bar',        key: 'trap_bar'        },
  { label: 'Axle Bar',                  key: 'axle'            },
  { label: 'Log Bar',                   key: 'log'             },
  { label: 'Resistance Bands',          key: 'bands'           },
  { label: 'Chains',                    key: 'chains'          },
  { label: 'Yoke',                      key: 'yoke'            },
  { label: 'Farmer Handles',            key: 'farmer_handles'  },
  { label: 'Atlas Stones',              key: 'atlas_stones'    },
  { label: 'Sled / Push Sled',          key: 'sled'            },
  { label: 'Kettlebells',               key: 'kettlebells'     },
  { label: 'Sandbag',                   key: 'sandbag'         },
  { label: 'GHR Machine',              key: 'ghr'             },
  { label: 'Reverse Hyper',             key: 'reverse_hyper'   },
  { label: 'Belt Squat Machine',        key: 'belt_squat'      },
  { label: 'Monolift',                  key: 'monolift'        },
  { label: 'Calibrated Plates',         key: 'calibrated'      },
  { label: 'None of the above',         key: 'none'            },
];

// Cardio / conditioning preferences — keys are the backend contract
// (cardioPreferences: string[]); selecting nothing means no preference.
const CARDIO_OPTIONS = [
  { label: 'Sled work',       key: 'sled_work'    },
  { label: 'Rowing',          key: 'rowing'       },
  { label: 'Assault bike',    key: 'assault_bike' },
  { label: 'Jump rope',       key: 'jump_rope'    },
  { label: 'Incline walking', key: 'incline_walk' },
  { label: 'Running',         key: 'running'      },
  { label: 'Boxing',          key: 'boxing'       },
  { label: 'Swimming',        key: 'swimming'     },
];

const INJURIES = [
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
  'Chronic / Systemic Pain',    'None',
];

const SLEEP_OPTIONS = [
  { label: '< 6 hrs',   value: '5', icon: 'weather-night',         detail: 'Severely limits recovery — high injury risk'   },
  { label: '6–7 hrs',   value: '6', icon: 'weather-cloudy',        detail: 'Below optimal — recovery is compromised'        },
  { label: '7–8 hrs',   value: '7', icon: 'weather-partly-cloudy', detail: 'Good baseline — most athletes adapt well here'  },
  { label: '8–9 hrs',   value: '8', icon: 'weather-sunny',         detail: 'Optimal — best adaptation and performance'      },
  { label: '9+ hrs',    value: '9', icon: 'star-circle-outline',   detail: 'Elite recovery — maximizes every training block'},
];

const STRESS_LEVELS = [
  { label: 'Low',       value: 'low',       detail: 'Life is calm — training is the priority', icon: 'battery-high'  },
  { label: 'Moderate',  value: 'moderate',  detail: 'Manageable — normal life demands',         icon: 'battery-medium'},
  { label: 'High',      value: 'high',      detail: 'Work/life feels heavy most days',           icon: 'battery-low'   },
  { label: 'Very High', value: 'very_high', detail: 'Survival mode — barely keeping up',         icon: 'battery-alert' },
];

const OCCUPATION_TYPES = [
  { label: 'Desk / Sedentary',          value: 'sedentary', detail: 'Minimal physical activity at work', icon: 'laptop'         },
  { label: 'Moderately Active',         value: 'active',    detail: 'On feet part of the day',           icon: 'walk'           },
  { label: 'Physically Demanding',      value: 'manual',    detail: 'Manual labor / trades / field work', icon: 'hammer-wrench'  },
];

const COMPETITION_TYPES = [
  { label: 'Powerlifting Meet',       icon: 'trophy'         },
  { label: 'Strongman Show',          icon: 'dumbbell'       },
  { label: 'Olympic Weightlifting',   icon: 'weight-lifter'  },
  { label: 'Highland Games',          icon: 'hammer'         },
  { label: 'Local / Charity Event',   icon: 'certificate'    },
  { label: 'General Performance',     icon: 'run-fast'       },
];

const GYM_TYPES = [
  'Commercial Gym',              'Strength / Powerlifting Gym',
  'Strongman Gym',               'CrossFit Box',
  'Olympic Weightlifting Gym',   'Home Gym',
  'Garage Gym',                  'College / University Gym',
  'Military / Base Gym',         'Outdoor / Field',
  'Multiple Locations',
];

// ── Goal → backend key map ────────────────────────────────────────────────────
const GOAL_MAP: Record<string, string> = {
  'Strength':            'Strength',
  'Hypertrophy':         'Hypertrophy',
  'Powerlifting':        'Powerlifting',
  'Strongman':           'Strongman',
  'Athletic Performance':'Athletic Performance',
  'General Fitness':     'General Fitness',
};

const DAY_MAP: Record<number, string[]> = {
  2: ['monday', 'thursday'],
  3: ['monday', 'wednesday', 'friday'],
  4: ['monday', 'tuesday', 'thursday', 'friday'],
  5: ['monday', 'tuesday', 'thursday', 'friday', 'saturday'],
  6: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'],
};

// ── Main Component ────────────────────────────────────────────────────────────

export default function OnboardingIntake() {
  const router = useRouter();
  const { mode, path } = useLocalSearchParams<{ mode?: string; path?: string }>();
  const isRebuildMode = mode === 'rebuild';
  const isFreeMode    = path === 'free';
  const FREE_TOTAL    = 3;  // free mode shows only 3 steps

  // ── Core state ──────────────────────────────────────────────────────────────
  const [step,         setStep]        = useState(1);
  const [saving,       setSaving]      = useState(false);

  // Step 1 — Name
  const [userName,     setUserName]    = useState('');

  // Step 2 — Goal
  const [goal,         setGoal]        = useState('');

  // Step 2 — Experience
  const [experience,   setExperience]  = useState('');

  // Step 3 — Lifts
  const [lifts, setLifts] = useState<Record<string, string>>({
    squat: '', bench: '', deadlift: '', ohp: '',
    log_press: '', yoke_walk: '', atlas_stone: '', farmer_walk: '',
  });
  const [liftUnit, setLiftUnit] = useState<'lbs' | 'kg'>('lbs');

  // Step 4 — Bodyweight
  const [bodyweight,    setBodyweight]   = useState('');
  const [bw12WeekGoal,  setBw12Week]     = useState('');

  // Step 5 — Training frequency
  const [trainingDays, setDays] = useState(0);
  const [selectedDays, setSelectedDays] = useState<string[]>([]);

  // Step 6 — Primary weaknesses
  const [primaryWeaknesses, setPrimaryWeaknesses] = useState<string[]>([]);

  // Step 7 — Specialty equipment
  const [specialtyEquipment, setSpecialtyEquipment] = useState<string[]>([]);

  // Cardio preferences (optional — feeds conditioning days; [] = no preference)
  const [cardioPreferences, setCardioPreferences] = useState<string[]>([]);

  // Step 8 — Injuries
  const [injuries, setInjuries] = useState<string[]>([]);
  // Per-injury severity + status (defaults: moderate / active)
  const [injuryMeta, setInjuryMeta] = useState<Record<string, { severity: 'mild' | 'moderate' | 'severe'; status: 'active' | 'past' }>>({});
  // Per-injury current pain level 0–10 (optional; only asked for active injuries)
  const [injuryPain, setInjuryPain] = useState<Record<string, number>>({});
  const [bodyMapGender, setBodyMapGender] = useState<'male'|'female'>('male');

  // Step 11 — Recovery profile (sleep / stress / occupation)
  const [selectedSleep,    setSelectedSleep]   = useState('');
  const [stressLevel,      setStressLevel]     = useState('');
  const [occupationType,   setOccupationType]  = useState('');

  // Step 13 — Gym + Competition (last step before Build My Program)
  const [gymTypes,         setGymTypes]        = useState<string[]>([]);
  const [hasCompetition,   setHasCompetition]  = useState<boolean | null>(null);
  const [competitionType,  setCompetitionType] = useState('');
  const [competitionDate,  setCompetitionDate] = useState('');
  const [showCompDatePicker, setShowCompDatePicker] = useState(false);

  // Step 12 — Current Program (optional)
  const [currentProgram,   setCurrentProgram]  = useState('');
  const [programFiles,     setProgramFiles]    = useState<{uri: string; name: string; type: string}[]>([]);
  const [programMode,      setProgramMode]     = useState<'upload'|'type'|'skip'|null>(null);
  const [showParseTips,    setShowParseTips]   = useState(false);
  const [analyzingProgram, setAnalyzingProgram] = useState(false);

  // Step 10 — Medical Documents (optional)
  const [medicalFiles,     setMedicalFiles]    = useState<{uri: string; name: string; type: string}[]>([]);
  const [analyzingMedical, setAnalyzingMedical] = useState(false);
  const [medicalAnalysis,  setMedicalAnalysis] = useState<string>('');

  // ── Animation refs ──────────────────────────────────────────────────────────
  const containerFade = useRef(new Animated.Value(1)).current;
  const greetFade     = useRef(new Animated.Value(0)).current;
  const greetSlide    = useRef(new Animated.Value(20)).current;
  const qFade         = useRef(new Animated.Value(0)).current;
  const qSlide        = useRef(new Animated.Value(20)).current;
  const oFade         = useRef(new Animated.Value(0)).current;
  const oSlide        = useRef(new Animated.Value(20)).current;

  // Deterministic entrance animation: fires on mount (step=1) and on every
  // step change. Replaces the old rAF+setTimeout chain that could leave
  // inner views at opacity 0 if the callback was dropped (Android-common).
  // animateIn only touches stable useRef values — safe to omit from deps.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { animateIn(); }, [step]);

  // Warm up the backend as soon as onboarding starts. The hosting proxy can
  // 404 on a cold-start, so we trigger a wake-up call now while the user
  // spends a few minutes filling out the form. We don't care about the
  // result — just that the container is awake by the time the user submits.
  useEffect(() => {
    profileApi.get().catch(() => { /* warmup-only; ignore errors */ });
  }, []);

  // ── Rebuild mode: pre-populate from existing profile ─────────────────────────
  useEffect(() => {
    if (!isRebuildMode) return;
    (async () => {
      try {
        const p: any = await profileApi.get();
        if (!p) return;

        // Step 1 — Name. An athlete rebuilding a program has already told us
        // their name; asking again is the app forgetting who they are. Skip
        // straight past it rather than showing a pre-filled field they have to
        // dismiss.
        if (p.name) {
          setUserName(p.name);
          setStep(prev => (prev === 1 ? 2 : prev));
        }

        // Step 2 — Goal (direct match, GOAL_MAP values equal labels)
        if (p.goal) setGoal(p.goal);

        // Step 3 — Experience
        if (p.experience) setExperience(p.experience);

        // Step 4 — Lifts (basePRs → string map). Keys must match BASE_LIFT_FIELDS /
        // STRONGMAN_LIFT_FIELDS or the inputs render uncontrolled and the saved
        // strongman maxes disappear when an existing athlete rebuilds a program.
        if (p.basePRs) {
          const restored: Record<string, string> = {};
          for (const { key } of [...BASE_LIFT_FIELDS, ...STRONGMAN_LIFT_FIELDS]) {
            const v = (p.basePRs as any)[key];
            restored[key] = v ? String(v) : '';
          }
          setLifts(restored);
        }
        if (p.units) setLiftUnit(p.units as 'lbs' | 'kg');

        // Step 5 — Bodyweight
        if (p.currentBodyweight) setBodyweight(String(p.currentBodyweight));
        if (p.bw12WeekGoal)      setBw12Week(String(p.bw12WeekGoal));

        // Step 6 — Training frequency & days
        const daysCount = p.trainingDaysCount || 4;
        setDays(daysCount);
        setSelectedDays(p.preferredDays?.length ? p.preferredDays : (DAY_MAP[daysCount] || []));

        // Steps 7/8/9/13 — the SITUATIONAL answers (weaknesses, equipment,
        // cardio, injuries, where you train). These change between programs,
        // so silently pre-selecting last time's answers made every new program
        // inherit stale choices. Facts above (name, maxes, bodyweight, …) are
        // still pre-filled; these are offered as an explicit choice instead.
        const hadSituational =
          (p.primaryWeaknesses?.length || p.specialtyEquipment?.length ||
           p.cardioPreferences?.length || p.gymTypes?.length ||
           p.injuryFlags?.length || (p as any).injuryDetails?.length);
        const applyPreviousAnswers = () => {
          // Step 7 — Primary weaknesses
          if (p.primaryWeaknesses?.length) setPrimaryWeaknesses(p.primaryWeaknesses);

          // Step 8 — Specialty equipment
          if (p.specialtyEquipment?.length) setSpecialtyEquipment(p.specialtyEquipment);

          // Cardio preferences
          if (p.cardioPreferences?.length) setCardioPreferences(p.cardioPreferences);

          // Step 9 — Injuries (ensure at least 'None' so canContinue passes)
          const inj: string[] = p.injuryFlags || [];
          const dets: any[] = (p as any).injuryDetails || [];
          const injNames = Array.from(new Set([...inj, ...dets.map((d: any) => d.name).filter(Boolean)]));
          setInjuries(injNames.length > 0 ? injNames : ['None']);
          if (dets.length) {
            const meta: Record<string, any> = {};
            const pain: Record<string, number> = {};
            dets.forEach((d: any) => {
              if (d?.name) meta[d.name] = { severity: d.severity || 'moderate', status: d.status || 'active' };
              if (d?.name && typeof d?.painLevel === 'number') pain[d.name] = d.painLevel;
            });
            setInjuryMeta(meta);
            if (Object.keys(pain).length) setInjuryPain(pain);
          }

          // Step 13 — Where you train
          if (p.gymTypes?.length) setGymTypes(p.gymTypes);
        };
        if (hadSituational) {
          webSafeAlert(
            'Use your previous answers?',
            'Want to pre-fill what you told us last time about weaknesses, equipment, injuries, and where you train? You can still change anything.',
            [
              { text: 'Start fresh', style: 'cancel' },
              { text: 'Use previous answers', onPress: applyPreviousAnswers },
            ],
          );
        }

        // Step 11 — Recovery
        if (p.sleepHours != null) {
          const h = p.sleepHours;
          setSelectedSleep(h < 6 ? '5' : h < 7 ? '6' : h < 8 ? '7' : h < 9 ? '8' : '9');
        }
        if (p.stressLevel)    setStressLevel(p.stressLevel);
        if (p.occupationType) setOccupationType(p.occupationType);

        // Step 13 — Competition
        if (p.hasCompetition != null) setHasCompetition(p.hasCompetition);
        if (p.competitionType) setCompetitionType(p.competitionType);
        if (p.competitionDate) setCompetitionDate(p.competitionDate);

        console.log('[Onboarding Rebuild] ✅ Pre-populated from profile:', p.name);
      } catch (err) {
        console.warn('[Onboarding Rebuild] Could not pre-populate:', err);
      }
    })();
  }, [isRebuildMode]);

  const animateIn = () => {
    greetFade.setValue(0); greetSlide.setValue(20);
    qFade.setValue(0);     qSlide.setValue(20);
    oFade.setValue(0);     oSlide.setValue(20);
    // containerFade stays at 1 permanently — never set to 0
    Animated.stagger(120, [
      Animated.parallel([
        Animated.timing(greetFade,  { toValue: 1, duration: 350, useNativeDriver: true }),
        Animated.timing(greetSlide, { toValue: 0, duration: 350, useNativeDriver: true }),
      ]),
      Animated.parallel([
        Animated.timing(qFade,  { toValue: 1, duration: 350, useNativeDriver: true }),
        Animated.timing(qSlide, { toValue: 0, duration: 350, useNativeDriver: true }),
      ]),
      Animated.parallel([
        Animated.timing(oFade,  { toValue: 1, duration: 350, useNativeDriver: true }),
        Animated.timing(oSlide, { toValue: 0, duration: 350, useNativeDriver: true }),
      ]),
    ]).start();
  };

  const transition = (newStep: number) => {
    // Fade only the inner content out — the container (containerFade) stays at
    // opacity 1 permanently, so the screen can NEVER go fully black even if an
    // animation callback is dropped (common on Android).
    Animated.parallel([
      Animated.timing(greetFade, { toValue: 0, duration: 100, useNativeDriver: true }),
      Animated.timing(qFade,     { toValue: 0, duration: 100, useNativeDriver: true }),
      Animated.timing(oFade,     { toValue: 0, duration: 100, useNativeDriver: true }),
    ]).start(() => {
      setStep(newStep);
      // animateIn() is triggered deterministically by useEffect([step]) below.
    });
  };

  const haptic = () => {
    try { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); } catch {}
  };

  // ── Validation ─────────────────────────────────────────────────────────────
  const canContinue = (): boolean => {
    // ── Free mode: 3 simplified steps ────────────────────────────────────
    if (isFreeMode) {
      switch (step) {
        case 1: return userName.trim().length >= 2 && !!experience;
        case 2: return bodyweight.trim() !== '' && parseFloat(bodyweight) > 0;
        case 3: return true; // injuries optional, always skippable
        default: return false;
      }
    }
    // ── Full mode: validate by the original step id ───────────────────────
    switch (PROGRAM_STEP_IDS[step - 1] ?? step) {
      case 1:  return userName.trim().length >= 2;
      case 2:  return !!goal;
      case 3:  return !!experience;
      case 4:  return Object.values(lifts).some(v => v.trim() !== '');
      case 5:  return bodyweight.trim() !== '' && parseFloat(bodyweight) > 0;
      case 6:  return trainingDays > 0 && selectedDays.length === trainingDays;
      case 7:  return true; // optional, can skip
      case 8:  return true; // optional, can skip
      case 9:  return true; // optional, can skip — cardio preferences ([] = coach's choice)
      case 10: return injuries.length > 0;
      case 11: return true; // optional — medical documents
      case 12: return !!selectedSleep && !!stressLevel && !!occupationType;
      case 13: {
        if (gymTypes.length === 0 || hasCompetition === null) return false;
        if (hasCompetition === true) return competitionType !== '' && competitionDate.trim() !== '';
        return true; // hasCompetition === false → no date needed
      }
      case 14: return true; // optional, can skip — current program
      default: return false;
    }
  };

  const _totalSteps = isFreeMode ? FREE_TOTAL : PROGRAM_STEP_IDS.length;

  // ── Navigation ─────────────────────────────────────────────────────────────
  const goNext = () => {
    if (step === _totalSteps) { handleComplete(); return; }
    if (!canContinue()) return;
    transition(step + 1);
  };
  const goBack = () => { if (step > 1) transition(step - 1); };
  const goSkip = () => {
    if (step === _totalSteps) { handleComplete(); return; }
    transition(step + 1);
  };

  // ── Multi-select helpers ──────────────────────────────────────────────────
  const toggleInjury = (item: string) => {
    haptic();
    if (item === 'None') { setInjuries(['None']); return; }
    setInjuries(prev => {
      const clean = prev.filter(i => i !== 'None');
      return clean.includes(item) ? clean.filter(i => i !== item) : [...clean, item];
    });
  };

  const toggleWeakness = (item: string) => {
    haptic();
    setPrimaryWeaknesses(prev =>
      prev.includes(item) ? prev.filter(w => w !== item) : [...prev, item]
    );
  };

  const toggleEquipment = (item: string) => {
    haptic();
    if (item === 'None of the above') { setSpecialtyEquipment(['None of the above']); return; }
    setSpecialtyEquipment(prev => {
      const clean = prev.filter(e => e !== 'None of the above');
      return clean.includes(item) ? clean.filter(e => e !== item) : [...clean, item];
    });
  };

  const toggleCardio = (key: string) => {
    haptic();
    setCardioPreferences(prev =>
      prev.includes(key) ? prev.filter(c => c !== key) : [...prev, key]
    );
  };

  const toggleGym = (item: string) => {
    haptic();
    setGymTypes(prev => prev.includes(item) ? prev.filter(g => g !== item) : [...prev, item]);
  };

  // ── Complete & submit ──────────────────────────────────────────────────────
  const handleComplete = async () => {
    setSaving(true);
    try {
      // BUG 3B: Fetch user's registered name so Home tab greeting is populated
      const authUser = await getStoredUser();

      // Build from the SAME keys the inputs are stored under (BASE_LIFT_FIELDS /
      // STRONGMAN_LIFT_FIELDS). These used to be hand-written as 'log'/'axle'/'yoke',
      // which matched nothing — so every strongman event max was silently discarded
      // and the generator derived event loads from the barbell squat/bench instead.
      const currentLifts: Record<string, number> = {};
      for (const { key } of [...BASE_LIFT_FIELDS, ...STRONGMAN_LIFT_FIELDS]) {
        const raw = lifts[key];
        if (raw) {
          const n = parseFloat(raw);
          if (!isNaN(n) && n > 0) currentLifts[key] = n;
        }
      }

      const cleanInjuries = injuries.includes('None') ? [] : injuries;
      // Rich injury records — severity + active/past status + optional current pain per injury
      const nowIso = new Date().toISOString();
      const injuryDetails = cleanInjuries.map(n => {
        const status = injuryMeta[n]?.status || 'active';
        const rec: any = {
          name:     n,
          severity: injuryMeta[n]?.severity || 'moderate',
          status,
        };
        // Only carry a pain level for ACTIVE injuries — past injuries don't ask.
        const pl = injuryPain[n];
        if (status === 'active' && typeof pl === 'number' && pl >= 0 && pl <= 10) {
          rec.painLevel   = pl;
          rec.painLevelAt = nowIso;
        }
        return rec;
      });
      // Only ACTIVE injuries feed injuryFlags / plan generation (past = resolved)
      const activeInjuries = injuryDetails.filter(d => d.status === 'active').map(d => d.name);
      const bwNum         = parseFloat(bodyweight);
      const bw12wNum      = parseFloat(bw12WeekGoal) || 0;
      const sleepNum      = parseFloat(selectedSleep);
      const cleanEquip    = specialtyEquipment.filter(e => e !== 'None of the above');
      // The 6-question intake no longer asks these — use safe defaults so the
      // generator never sees NaN/empty; they're refined later via check-ins,
      // readiness and the "Add a meet" card (progressive capture).
      const bwSafe        = !isNaN(bwNum) && bwNum > 0 ? bwNum : undefined;
      const sleepSafe     = !isNaN(sleepNum) && sleepNum > 0 ? sleepNum : 7;
      const gymSafe       = gymTypes.length > 0 ? gymTypes : ['Commercial gym'];

      console.log('[Onboarding] Step 1 — Saving profile locally...');

      // 1a. Process uploaded files (non-blocking — results saved to profile by backend)
      if (programFiles.length > 0 || medicalFiles.length > 0) {
        console.log('[Onboarding] Processing uploaded files...');
        try {
          const convertToBase64 = async (files: {uri: string; name: string; type: string}[]) => {
            const results = [];
            for (const f of files) {
              try {
                const base64 = await FileSystem.readAsStringAsync(f.uri, { encoding: FileSystem.EncodingType.Base64 });
                results.push({ data: base64, name: f.name, mimeType: f.type });
              } catch (err) { console.warn('[Onboarding] File read failed:', f.name, err); }
            }
            return results;
          };
          if (programFiles.length > 0) {
            const b64Files = await convertToBase64(programFiles);
            if (b64Files.length > 0) {
              uploadApi.analyzeProgram(b64Files, currentProgram.trim() || undefined).catch(err =>
                console.warn('[Onboarding] Program upload analysis failed (non-critical):', err)
              );
            }
          }
          if (medicalFiles.length > 0) {
            const b64Files = await convertToBase64(medicalFiles);
            if (b64Files.length > 0) {
              uploadApi.analyzeMedical(b64Files).catch(err =>
                console.warn('[Onboarding] Medical upload analysis failed (non-critical):', err)
              );
            }
          }
        } catch (uploadErr) {
          console.warn('[Onboarding] Upload processing failed (non-critical):', uploadErr);
        }
      }

      // ── ORDER OF OPERATIONS (matters!) ─────────────────────────────────────
      // Previously this saved local profile with onboardingComplete=true BEFORE
      // calling the backend. If the backend call failed for any reason, the
      // user was permanently stuck "post-onboarding" locally with no plan on
      // the server — they'd see an empty Schedule tab forever.
      //
      // Now we:
      //   1. Build the payload
      //   2. Save local profile WITHOUT onboardingComplete (offline cache only)
      //   3. Call backend submitIntake — this is the source of truth
      //   4. Only after backend confirms, set onboardingComplete locally and
      //      sync the cached AuthUser via storeUser()
      // ────────────────────────────────────────────────────────────────────────

      // 1. Save locally (no onboardingComplete yet — backend hasn't confirmed)
      await saveProfile({
        name:            userName.trim() || authUser?.name || 'Athlete',
        goal:            GOAL_MAP[goal] || goal,
        experience,
        basePRs:         currentLifts,
        units:           liftUnit,
        injuryFlags:     activeInjuries,
        injuryDetails,
        gymTypes:        gymSafe,
        currentBodyweight: bwSafe,
        bw12WeekGoal:    bw12wNum,
        primaryWeaknesses,
        specialtyEquipment: cleanEquip,
        cardioPreferences,
        sleepHours:      sleepSafe,
        stressLevel:     stressLevel || 'moderate',
        occupationType,
        hasCompetition:  !!hasCompetition,
        competitionDate: hasCompetition ? competitionDate : undefined,
        competitionType: hasCompetition ? competitionType : undefined,
        trainingDaysCount: trainingDays,
        currentWeek:     1,
        programStartDate: getLocalDateString(),
        // onboardingComplete intentionally omitted — set only after backend success
        notifications: {
          dailyReminder:     true,
          dailyReminderTime: '08:00',
          deloadAlert:       true,
          prAlert:           true,
          weeklyCheckin:     true,
        },
        loseitConnected: false,
      } as any);

      // 2. Generate plan via backend with auth (saves under correct userId)
      const payload = {
        goal:               GOAL_MAP[goal] || goal,
        experience:         experience,           // keep Title Case (matches ExperienceLevel enum)
        lifts:              currentLifts,
        liftUnit,
        frequency:          trainingDays,
        injuries:           activeInjuries,
        // Severity / active status / pain score used to be stripped here and sent
        // only to the profile, so the generator saw bare injury names — a "mild,
        // past" issue and a "severe, active" one produced identical programs.
        injuryDetails,
        gym:                gymSafe,
        bodyweight:         bwSafe,
        primaryWeaknesses,
        specialtyEquipment: cleanEquip,
        cardioPreferences,
        sleepHours:         sleepSafe,
        stressLevel:        stressLevel || undefined,
        occupationType:     occupationType || undefined,
        competitionDate:    hasCompetition ? competitionDate : undefined,
        competitionType:    hasCompetition ? competitionType : undefined,
        preferredDays:      selectedDays,
        hasCompetition:     !!hasCompetition,
        currentProgram:     currentProgram.trim() || undefined,
      };
      // CHECK 3: Verify auth token exists before calling backend
      const _token = await getAuthToken();
      console.log('[Onboarding] AUTH TOKEN EXISTS:', !!_token, '| prefix:', _token?.substring(0, 20));

      // ── REBUILD MODE: use /plans/rebuild — preserve all history ────────────
      if (isRebuildMode) {
        console.log('[Onboarding Rebuild] Calling planApi.rebuild...');
        await planApi.rebuild(payload);

        // Persist rich injury records (backend derives injuryFlags from these)
        try {
          await profileApi.update({ injuryDetails } as any);
        } catch (e) {
          console.warn('[Onboarding Rebuild] injuryDetails sync failed (non-critical):', e);
        }

        // Update local profile (keep history fields intact)
        await saveProfile({
          goal:              GOAL_MAP[goal] || goal,
          experience,
          basePRs:           currentLifts,
          units:             liftUnit,
          injuryFlags:       activeInjuries,
          injuryDetails,
          gymTypes,
          currentBodyweight: bwNum,
          bw12WeekGoal:      bw12wNum,
          primaryWeaknesses,
          specialtyEquipment: cleanEquip,
          cardioPreferences,
          sleepHours:         sleepNum,
          stressLevel,
          occupationType,
          hasCompetition:    !!hasCompetition,
          competitionDate:   hasCompetition ? competitionDate : undefined,
          competitionType:   hasCompetition ? competitionType : undefined,
          trainingDaysCount: trainingDays,
          onboardingComplete: true,
        } as any);

        webSafeAlert(
          'Program Rebuilt! 🎉',
          'Your new workout plan is ready. All training history, PRs, streaks, and logs are preserved.',
          [{ text: "Let's Go", onPress: () => router.replace('/(tabs)') }]
        );
        setSaving(false);
        return;
      }
      // ── FREE MODE: save profile only — no plan generated ──────────────────
      if (isFreeMode) {
        console.log('[Onboarding Free] Saving free-mode profile...');
        await profileApi.update({
          name: userName.trim(),
          experience,
          currentBodyweight: parseFloat(bodyweight) || undefined,
          units: liftUnit,
          injuryFlags: activeInjuries,
          injuryDetails,
          training_mode: 'free',
          has_imported_program: false,
          onboardingComplete: true,
        } as any);
        await saveProfile({
          name: userName.trim(),
          experience,
          currentBodyweight: parseFloat(bodyweight) || undefined,
          units: liftUnit,
          injuryFlags: activeInjuries,
          injuryDetails,
          training_mode: 'free',
          has_imported_program: false,
          onboardingComplete: true,
        } as any);
        setSaving(false);
        router.replace('/(tabs)');
        return;
      }
      // ──────────────────────────────────────────────────────────────────────

      const response = await programApi.submitIntake(payload);
      console.log('[Onboarding] Step 2 — Response received:', JSON.stringify(response, null, 2));

      // ── BACKEND CONFIRMED — now safe to mark onboarding complete locally ───
      // Update three things together so launch-flow checks all agree:
      //   (a) local profile (used by isOnboardingComplete()/getProfile())
      //   (b) cached AuthUser (used by index.tsx's storedUser?.onboardingComplete)
      //   (c) backend profile (used by /api/auth/me)
      // If any of these later disagree, the launch flow can self-heal.
      try {
        await saveProfile({ onboardingComplete: true } as any);
      } catch (e) {
        console.warn('[Onboarding] Local onboardingComplete save failed:', e);
      }

      try {
        const currentUser = await getStoredUser();
        if (currentUser) {
          await storeUser({ ...currentUser, onboardingComplete: true });
        }
      } catch (e) {
        console.warn('[Onboarding] storeUser sync failed (non-critical):', e);
      }

      // 3. Sync all new fields to MongoDB profile (non-blocking)
      try {
        await profileApi.update({
          name:              userName.trim() || 'Athlete',
          experience,
          currentBodyweight: bwNum,
          bw12WeekGoal:      bw12wNum,
          basePRs:           currentLifts,
          injuryFlags:       activeInjuries,
          injuryDetails,
          gymTypes,
          goal:              GOAL_MAP[goal] || goal,  // Title Case — no toLowerCase
          primaryWeaknesses,
          specialtyEquipment: cleanEquip,
          cardioPreferences,
          sleepHours:         sleepNum,
          stressLevel,
          occupationType,
          hasCompetition:     !!hasCompetition,
          competitionDate:    hasCompetition ? competitionDate : '',
          competitionType:    hasCompetition ? competitionType : '',
          trainingDaysCount:  trainingDays,
          weaknesses:         primaryWeaknesses,
          onboardingComplete: true,
        } as any);
      } catch (syncErr) {
        console.log('[Onboarding] MongoDB sync non-critical error:', syncErr);
      }

      // 4. Navigate to reveal screen
      console.log('[Onboarding] Step 4 — Navigating to program-reveal with:', {
        userId: response.profile?.userId || response.userId,
        planId: response.plan?.planId,
        planName: response.plan?.planName,
      });
      router.replace({
        pathname: '/program-reveal',
        params: {
          userId:  response.profile?.userId || response.userId,
          planId:  response.plan?.planId,
          planName: response.plan?.planName,
        },
      });
    } catch (_error: any) {
      console.error('[Onboarding] ❌ ERROR in handleComplete:', _error);
      console.error('[Onboarding] Error message:', _error?.message);
      console.error('[Onboarding] Error stack:', _error?.stack);
      webSafeAlert(
        'Onboarding Error',
        _error?.message || 'Failed to generate program. Please try again.',
        [{ text: 'OK' }],
      );
      // Do NOT redirect — let the user fix and retry
    } finally {
      setSaving(false);
    }
  };

  // ── Step renderers ─────────────────────────────────────────────────────────

  // A.3 — Name step
  const renderNameStep = () => (
    <View style={{ paddingHorizontal: 4 }}>
      <TextInput
        style={[s.nameInput, userName.trim().length >= 2 && s.nameInputActive]}
        value={userName}
        onChangeText={setUserName}
        placeholder="Your first name"
        placeholderTextColor={COLORS.text.muted}
        autoFocus
        autoCapitalize="words"
        autoCorrect={false}
        returnKeyType="next"
        onSubmitEditing={() => { if (userName.trim().length >= 2) goNext(); }}
      />
      <Text style={s.nameHint}>Just a first name is fine</Text>
    </View>
  );

  // A.4 — Goal
  const renderStep1 = () => (
    <View style={s.pillGrid}>
      {GOALS.map(({ label, icon }) => {
        const active = goal === label;
        return (
          <TouchableOpacity
            key={label}
            style={[s.goalPill, active && s.goalPillActive]}
            onPress={() => { haptic(); setGoal(label); }}
            activeOpacity={0.8}
          >
            <View style={[s.goalIconRing, active && s.goalIconRingActive]}>
              <MaterialCommunityIcons name={icon as any} size={26} color={active ? COLORS.primary : COLORS.accent} />
            </View>
            <Text style={[s.goalPillText, active && s.pillTextActive]}>{label}</Text>
            {active && (
              <View style={s.goalCheck}>
                <MaterialCommunityIcons name="check" size={11} color={COLORS.primary} />
              </View>
            )}
          </TouchableOpacity>
        );
      })}
    </View>
  );

  // A.5 — Experience
  const renderStep2 = () => (
    <View style={s.expList}>
      {EXPERIENCE.map(({ label, detail }, idx) => {
        const active = experience === label;
        const tiers = ['#555', '#888', COLORS.accent, '#FFD700'];
        return (
          <TouchableOpacity
            key={label}
            style={[s.expPill, active && s.expPillActive]}
            onPress={() => { haptic(); setExperience(label); }}
            activeOpacity={0.8}
          >
            <View style={[s.expTierBar, { backgroundColor: tiers[idx] }]} />
            <View style={s.expLeft}>
              <Text style={[s.expLabel, active && s.pillTextActive]}>{label}</Text>
              <Text style={[s.expDetail, active && s.expDetailActive]}>{detail}</Text>
            </View>
            <View style={[s.expCheckWrap, active && s.expCheckWrapActive]}>
              {active
                ? <MaterialCommunityIcons name="check" size={14} color={COLORS.primary} />
                : <Text style={s.expBadge}>{idx + 1}</Text>
              }
            </View>
          </TouchableOpacity>
        );
      })}
    </View>
  );

  // Step 3 — Lifts
  const renderStep3 = () => {
    const isStrongman = goal === 'Strongman';
    return (
      <View>
        <View style={s.unitToggleRow}>
          <View style={s.unitToggle}>
            {(['lbs', 'kg'] as const).map(u => (
              <TouchableOpacity
                key={u}
                style={[s.unitBtn, liftUnit === u && s.unitBtnActive]}
                onPress={() => { haptic(); setLiftUnit(u); }}
              >
                <Text style={[s.unitBtnText, liftUnit === u && s.unitBtnTextActive]}>{u.toUpperCase()}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        {BASE_LIFT_FIELDS.map(({ key, label }) => (
          <View key={key} style={s.liftRow}>
            <Text style={s.liftLabel}>{label}</Text>
            <View style={s.liftRight}>
              <TextInput
                style={s.liftInput}
                value={lifts[key]}
                onChangeText={(v) => setLifts(prev => ({ ...prev, [key]: v.replace(/[^0-9.]/g, '') }))}
                keyboardType="decimal-pad"
                placeholder="—"
                placeholderTextColor={COLORS.text.muted}
                returnKeyType="next"
                selectTextOnFocus
              />
              <Text style={s.liftUnitText}>{liftUnit}</Text>
            </View>
          </View>
        ))}

        {isStrongman && (
          <>
            <View style={s.liftDivider}>
              <View style={s.liftDividerLine} />
              <Text style={s.liftDividerText}>STRONGMAN EVENTS — OPTIONAL</Text>
              <View style={s.liftDividerLine} />
            </View>
            {STRONGMAN_LIFT_FIELDS.map(({ key, label }) => (
              <View key={key} style={s.liftRow}>
                <Text style={s.liftLabel}>{label}</Text>
                <View style={s.liftRight}>
                  <TextInput
                    style={s.liftInput}
                    value={lifts[key]}
                    onChangeText={(v) => setLifts(prev => ({ ...prev, [key]: v.replace(/[^0-9.]/g, '') }))}
                    keyboardType="decimal-pad"
                    placeholder="—"
                    placeholderTextColor={COLORS.text.muted}
                    returnKeyType="next"
                    selectTextOnFocus
                  />
                  <Text style={s.liftUnitText}>{liftUnit}</Text>
                </View>
              </View>
            ))}
          </>
        )}
      </View>
    );
  };

  // Step 4 — Bodyweight
  const renderStep4 = () => {
    // Compute pace label from (12-week goal − current)
    const cur  = parseFloat(bodyweight);
    const goal12 = parseFloat(bw12WeekGoal);
    const hasBoth = cur > 0 && goal12 > 0;
    let paceLabel = '';
    let paceColor = COLORS.text.muted;
    if (hasBoth) {
      const delta = goal12 - cur;
      const pct   = (delta / cur) * 100;
      if (Math.abs(pct) <= 2)       { paceLabel = 'Maintain — recomp pace';      paceColor = '#4DCEA6'; }
      else if (delta > 0 && pct <= 5)  { paceLabel = 'Lean gain pace';              paceColor = '#5B9BF5'; }
      else if (delta > 0)              { paceLabel = 'Aggressive gain';             paceColor = COLORS.accent; }
      else if (delta < 0 && pct >= -8) { paceLabel = 'Sustainable cut pace';        paceColor = '#5B9BF5'; }
      else                             { paceLabel = 'Aggressive cut';              paceColor = '#FF6B6B'; }
    }

    return (
      <View>
        <View style={s.bwRow}>
          <View style={{ flex: 1 }}>
            <Text style={s.bwLabel}>Current weight</Text>
            <View style={s.bwInputWrap}>
              <TextInput
                style={s.bwInput}
                value={bodyweight}
                onChangeText={v => setBodyweight(v.replace(/[^0-9.]/g, ''))}
                keyboardType="decimal-pad"
                placeholder="0"
                placeholderTextColor={COLORS.text.muted}
                selectTextOnFocus
              />
              <Text style={s.bwUnit}>{liftUnit}</Text>
            </View>
          </View>
          <View style={{ flex: 1 }}>
            <Text style={s.bwLabel}>12-week goal (optional)</Text>
            <View style={s.bwInputWrap}>
              <TextInput
                style={[s.bwInput, s.bwInputSecondary]}
                value={bw12WeekGoal}
                onChangeText={v => setBw12Week(v.replace(/[^0-9.]/g, ''))}
                keyboardType="decimal-pad"
                placeholder="0"
                placeholderTextColor={COLORS.text.muted}
                selectTextOnFocus
              />
              <Text style={s.bwUnit}>{liftUnit}</Text>
            </View>
          </View>
        </View>

        {/* Live delta chip — appears when both values are entered */}
        {hasBoth && paceLabel ? (
          <View style={[s.paceDeltaChip, { borderColor: paceColor + '60', backgroundColor: paceColor + '12' }]}>
            <MaterialCommunityIcons
              name={goal12 > cur ? 'trending-up' : goal12 < cur ? 'trending-down' : 'swap-horizontal'}
              size={14}
              color={paceColor}
            />
            <Text style={[s.paceDeltaLabel, { color: paceColor }]}>{paceLabel}</Text>
            <Text style={[s.paceDeltaDiff, { color: paceColor + 'CC' }]}>
              {goal12 >= cur ? '+' : ''}{(goal12 - cur).toFixed(1)} {liftUnit}
            </Text>
          </View>
        ) : null}

        <View style={s.bwNote}>
          <MaterialCommunityIcons name="information-outline" size={13} color={COLORS.accent} />
          <Text style={s.bwNoteText}>
            Body weight is used to scale volume, track weekly compliance, and set safe loading zones for accessory work.
          </Text>
        </View>
      </View>
    );
  };

  // Step 5 — Training frequency + day picker
  const DAYS_OF_WEEK = [
    { key: 'monday',    abbr: 'Mon' }, { key: 'tuesday',   abbr: 'Tue' },
    { key: 'wednesday', abbr: 'Wed' }, { key: 'thursday',  abbr: 'Thu' },
    { key: 'friday',    abbr: 'Fri' }, { key: 'saturday',  abbr: 'Sat' },
    { key: 'sunday',    abbr: 'Sun' },
  ];

  const handleSetDays = (n: number) => {
    haptic();
    setDays(n);
    // Apply smart defaults
    const defaults: Record<number, string[]> = {
      2: ['monday', 'thursday'],
      3: ['monday', 'wednesday', 'friday'],
      4: ['monday', 'tuesday', 'thursday', 'friday'],
      5: ['monday', 'tuesday', 'thursday', 'friday', 'saturday'],
      6: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'],
    };
    setSelectedDays(defaults[n] || []);
  };

  const toggleDay = (key: string) => {
    haptic();
    setSelectedDays(prev => {
      if (prev.includes(key)) return prev.filter(d => d !== key);
      if (prev.length >= trainingDays) return [...prev.slice(1), key]; // replace oldest
      return [...prev, key];
    });
  };

  const renderStep5 = () => (
    <View>
      <View style={s.dayGrid}>
        {TRAINING_DAYS.map(({ days, desc }) => {
          const active = trainingDays === days;
          return (
            <TouchableOpacity
              key={days}
              style={[s.dayCard, active && s.dayCardActive]}
              onPress={() => handleSetDays(days)}
              activeOpacity={0.8}
            >
              {active && (
                <View style={s.dayCheck}>
                  <MaterialCommunityIcons name="check" size={12} color={COLORS.primary} />
                </View>
              )}
              <Text style={[s.dayNum, active && s.dayNumActive]}>{days}</Text>
              <Text style={[s.dayWord, active && s.dayWordActive]}>days/week</Text>
              <Text style={[s.dayDesc, active && s.dayDescActive]}>{desc}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* ── Day Picker ── appears once frequency is chosen */}
      {trainingDays > 0 && (
        <View style={s.dayPickerSection}>
          <View style={s.dayPickerHeader}>
            <MaterialCommunityIcons name="calendar-week" size={15} color={COLORS.accent} />
            <Text style={s.dayPickerTitle}>Which days?</Text>
            <View style={s.dayPickerBadge}>
              <Text style={s.dayPickerBadgeTxt}>
                {selectedDays.length}/{trainingDays} selected
              </Text>
            </View>
          </View>
          <Text style={s.dayPickerSub}>
            Choose your {trainingDays} training day{trainingDays !== 1 ? 's' : ''} — defaults set for you, tap to change
          </Text>
          <View style={s.dayPickerRow}>
            {DAYS_OF_WEEK.map(({ key, abbr }) => {
              const selected = selectedDays.includes(key);
              return (
                <TouchableOpacity
                  key={key}
                  style={[s.dayPill, selected && s.dayPillActive]}
                  onPress={() => toggleDay(key)}
                  activeOpacity={0.75}
                >
                  <Text style={[s.dayPillText, selected && s.dayPillTextActive]}>{abbr}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
          {selectedDays.length < trainingDays && (
            <Text style={s.dayPickerHint}>
              Select {trainingDays - selectedDays.length} more day{trainingDays - selectedDays.length !== 1 ? 's' : ''}
            </Text>
          )}
          {selectedDays.length === trainingDays && (
            <View style={s.dayPickerConfirmed}>
              <MaterialCommunityIcons name="check-circle" size={13} color="#4CAF50" />
              <Text style={s.dayPickerConfirmedTxt}>
                Schedule: {selectedDays.map(d => d.charAt(0).toUpperCase() + d.slice(1, 3)).join(' · ')}
              </Text>
            </View>
          )}
        </View>
      )}
    </View>
  );

  // A.9 — Primary weaknesses — PHOTO GRID
  const renderStep6 = () => (
    <View>
      <Text style={s.photoGridHint}>Select all that apply — your coach targets these directly</Text>
      <View style={s.photoGrid}>
        {PRIMARY_WEAKNESSES.map(({ label }) => {
          const active = primaryWeaknesses.includes(label);
          const img    = WEAKNESS_IMAGES[label];
          return (
            <TouchableOpacity
              key={label}
              style={[s.photoCard, active && s.photoCardActive]}
              onPress={() => toggleWeakness(label)}
              activeOpacity={0.82}
            >
              {img && (
                <View style={s.photoCardImgWrap}>
                  <Image source={img} style={s.photoCardImg} resizeMode="cover" />
                  {active && <View style={s.photoCardOverlay} />}
                  {active && (
                    <View style={s.photoCardCheckBadge}>
                      <MaterialCommunityIcons name="check" size={12} color={COLORS.primary} />
                    </View>
                  )}
                </View>
              )}
              <View style={s.photoCardFooter}>
                <Text style={[s.photoCardLabel, active && s.photoCardLabelActive]} numberOfLines={2}>
                  {label}
                </Text>
              </View>
            </TouchableOpacity>
          );
        })}
      </View>
      {primaryWeaknesses.length > 0 && (
        <View style={s.selectionPill}>
          <MaterialCommunityIcons name="check-circle" size={13} color={COLORS.accent} />
          <Text style={s.selectionPillTxt}>{primaryWeaknesses.length} selected</Text>
        </View>
      )}
    </View>
  );

  // A.10 — Specialty equipment — PHOTO GRID + text chips
  const renderStep7 = () => {
    const withPhoto = SPECIALTY_EQUIPMENT.filter(({ label }) => !!EQUIPMENT_IMAGES[label]);
    const noPhoto   = SPECIALTY_EQUIPMENT.filter(({ label }) => !EQUIPMENT_IMAGES[label]);
    return (
      <View>
        {/* Photo grid for items with photos */}
        <View style={s.photoGrid}>
          {withPhoto.map(({ label }) => {
            const active = specialtyEquipment.includes(label);
            const img    = EQUIPMENT_IMAGES[label];
            return (
              <TouchableOpacity
                key={label}
                style={[s.photoCard, active && s.photoCardActive]}
                onPress={() => toggleEquipment(label)}
                activeOpacity={0.82}
              >
                <View style={s.equipPhotoWrap}>
                  <Image source={img} style={s.photoCardImg} resizeMode="cover" />
                  {active && <View style={s.photoCardOverlay} />}
                  {/* Name sits on the photo over a dark fade (full-photo card) */}
                  <View style={s.photoCardLabelScrim}>
                    <Text style={[s.photoCardLabel, s.photoCardLabelOnPhoto, active && s.photoCardLabelActive]} numberOfLines={2}>
                      {label}
                    </Text>
                  </View>
                  {active && (
                    <View style={s.photoCardCheckBadge}>
                      <MaterialCommunityIcons name="check" size={12} color={COLORS.primary} />
                    </View>
                  )}
                </View>
              </TouchableOpacity>
            );
          })}
        </View>

        {/* Text chips for items without photos */}
        {noPhoto.length > 0 && (
          <>
            <Text style={s.equipTextHeader}>Other equipment</Text>
            <View style={s.chipWrap}>
              {noPhoto.map(({ label }) => {
                const active = specialtyEquipment.includes(label);
                const isNone = label === 'None of the above';
                return (
                  <TouchableOpacity
                    key={label}
                    style={[s.chip, active && s.pillActive, isNone && s.noneChip, active && isNone && s.noneChipActive]}
                    onPress={() => toggleEquipment(label)}
                    activeOpacity={0.8}
                  >
                    {active && (
                      <MaterialCommunityIcons
                        name="check" size={12}
                        color={isNone ? COLORS.status.success : COLORS.primary}
                        style={{ marginRight: 4 }}
                      />
                    )}
                    <Text style={[s.chipText, active && s.pillTextActive, active && isNone && s.noneChipText]}>
                      {label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </>
        )}

        {specialtyEquipment.filter(e => e !== 'None of the above').length > 0 && (
          <View style={s.selectionPill}>
            <MaterialCommunityIcons name="check-circle" size={13} color={COLORS.accent} />
            <Text style={s.selectionPillTxt}>{specialtyEquipment.filter(e => e !== 'None of the above').length} selected</Text>
          </View>
        )}
      </View>
    );
  };

  // Cardio preferences — chips (optional, nothing selected = coach's choice)
  const renderCardioStep = () => (
    <View>
      <View style={s.chipWrap}>
        {CARDIO_OPTIONS.map(({ label, key }) => {
          const active = cardioPreferences.includes(key);
          return (
            <TouchableOpacity
              key={key}
              style={[s.chip, active && s.pillActive]}
              onPress={() => toggleCardio(key)}
              activeOpacity={0.8}
            >
              {active && (
                <MaterialCommunityIcons name="check" size={12} color={COLORS.primary} style={{ marginRight: 4 }} />
              )}
              <Text style={[s.chipText, active && s.pillTextActive]}>{label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
      {cardioPreferences.length > 0 && (
        <View style={s.selectionPill}>
          <MaterialCommunityIcons name="check-circle" size={13} color={COLORS.accent} />
          <Text style={s.selectionPillTxt}>{cardioPreferences.length} selected</Text>
        </View>
      )}
    </View>
  );

  // A.11 — Injuries — BODY MAP reference + chips
  const renderStep8 = () => (
    <View>
      {/* Body-map reference: gender toggle + anatomy images */}
      <View style={s.bodyMapSection}>
        <View style={s.bodyMapGenderToggle}>
          {(['male', 'female'] as const).map(g => (
            <TouchableOpacity
              key={g}
              style={[s.bodyMapGenderBtn, bodyMapGender === g && s.bodyMapGenderBtnActive]}
              onPress={() => setBodyMapGender(g)}
              activeOpacity={0.8}
            >
              <MaterialCommunityIcons
                name={g === 'male' ? 'gender-male' : 'gender-female'}
                size={15}
                color={bodyMapGender === g ? COLORS.primary : COLORS.text.muted}
              />
              <Text style={[s.bodyMapGenderTxt, bodyMapGender === g && s.bodyMapGenderTxtActive]}>
                {g === 'male' ? 'Male' : 'Female'}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
        <View style={s.bodyMapImages}>
          <Image source={ANATOMY_IMAGES[bodyMapGender].front} style={s.bodyMapImg} resizeMode="contain" />
          <Image source={ANATOMY_IMAGES[bodyMapGender].back}  style={s.bodyMapImg} resizeMode="contain" />
        </View>
        <Text style={s.bodyMapCaption}>Visual reference — select all current limitations below</Text>
      </View>

      {/* Injury chips */}
      <View style={s.chipWrap}>
        {INJURIES.map(item => {
          const active = injuries.includes(item);
          const isNone = item === 'None';
          return (
            <TouchableOpacity
              key={item}
              style={[s.chip, active && s.pillActive, isNone && s.noneChip, active && isNone && s.noneChipActive]}
              onPress={() => toggleInjury(item)}
              activeOpacity={0.8}
            >
              {active && (
                <MaterialCommunityIcons
                  name="check" size={12}
                  color={isNone ? COLORS.status.success : COLORS.primary}
                  style={{ marginRight: 4 }}
                />
              )}
              <Text style={[s.chipText, active && s.pillTextActive, active && isNone && s.noneChipText]}>
                {item}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* Per-injury severity + status */}
      {injuries.filter(i => i !== 'None').length > 0 && (
        <View style={{ marginTop: SPACING.lg, gap: SPACING.sm }}>
          <Text style={s.injDetailHint}>Set how each one affects you right now</Text>
          {injuries.filter(i => i !== 'None').map(item => {
            const meta = injuryMeta[item] || { severity: 'moderate' as const, status: 'active' as const };
            return (
              <View key={item} style={s.injDetailCard}>
                <Text style={s.injDetailName}>{item}</Text>
                <View style={s.injSegRow}>
                  {(['mild', 'moderate', 'severe'] as const).map(sev => (
                    <TouchableOpacity
                      key={sev}
                      style={[s.injSegBtn, meta.severity === sev && s.injSegBtnActive]}
                      onPress={() => { haptic(); setInjuryMeta(prev => ({ ...prev, [item]: { ...meta, severity: sev } })); }}
                      activeOpacity={0.8}
                    >
                      <Text style={[s.injSegTxt, meta.severity === sev && s.injSegTxtActive]}>
                        {sev.charAt(0).toUpperCase() + sev.slice(1)}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
                <View style={s.injSegRow}>
                  {(['active', 'past'] as const).map(st => (
                    <TouchableOpacity
                      key={st}
                      style={[s.injSegBtn, meta.status === st && s.injSegBtnActive]}
                      onPress={() => { haptic(); setInjuryMeta(prev => ({ ...prev, [item]: { ...meta, status: st } })); }}
                      activeOpacity={0.8}
                    >
                      <Text style={[s.injSegTxt, meta.status === st && s.injSegTxtActive]}>
                        {st === 'active' ? 'Current issue' : 'Past / healed'}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>

                {/* Pain level 0–10 — active only, optional, skippable */}
                {meta.status === 'active' && (
                  <View style={s.painRow}>
                    <Text style={s.painLabel}>Pain right now (optional)</Text>
                    <View style={s.painChipRow}>
                      {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => {
                        const selected = injuryPain[item] === n;
                        return (
                          <TouchableOpacity
                            key={n}
                            testID={`onboarding-pain-${item}-${n}`}
                            style={[s.painChip, selected && s.painChipActive]}
                            onPress={() => {
                              haptic();
                              setInjuryPain(prev => {
                                if (selected) { const { [item]: _, ...rest } = prev; return rest; }
                                return { ...prev, [item]: n };
                              });
                            }}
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
            );
          })}
        </View>
      )}
    </View>
  );

  // Step 9 — Recovery profile
  const renderStep9 = () => (
    <View style={{ gap: SPACING.xl }}>
      {/* Sleep — card layout matching Stress/Job sections */}
      <View>
        <Text style={s.sectionLabel}>Sleep</Text>
        <View style={{ gap: SPACING.sm }}>
          {SLEEP_OPTIONS.map(({ label, value, icon, detail }) => {
            const active = selectedSleep === value;
            return (
              <TouchableOpacity
                key={value}
                style={[s.recoveryCard, active && s.recoveryCardActive]}
                onPress={() => { haptic(); setSelectedSleep(value); }}
                activeOpacity={0.8}
              >
                <MaterialCommunityIcons
                  name={icon as any} size={20}
                  color={active ? COLORS.primary : COLORS.accent}
                />
                <View style={{ flex: 1 }}>
                  <Text style={[s.recoveryCardLabel, active && s.pillTextActive]}>{label}</Text>
                  <Text style={[s.recoveryCardDetail, active && s.recoveryCardDetailActive]}>{detail}</Text>
                </View>
                {active && (
                  <MaterialCommunityIcons name="check-circle" size={18} color={COLORS.primary} />
                )}
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      {/* Stress */}
      <View>
        <Text style={s.sectionLabel}>Stress</Text>
        <View style={{ gap: SPACING.sm }}>
          {STRESS_LEVELS.map(({ label, value, detail, icon }) => {
            const active = stressLevel === value;
            return (
              <TouchableOpacity
                key={value}
                style={[s.recoveryCard, active && s.recoveryCardActive]}
                onPress={() => { haptic(); setStressLevel(value); }}
                activeOpacity={0.8}
              >
                <MaterialCommunityIcons
                  name={icon as any} size={20}
                  color={active ? COLORS.primary : COLORS.accent}
                />
                <View style={{ flex: 1 }}>
                  <Text style={[s.recoveryCardLabel, active && s.pillTextActive]}>{label}</Text>
                  <Text style={[s.recoveryCardDetail, active && s.recoveryCardDetailActive]}>{detail}</Text>
                </View>
                {active && (
                  <MaterialCommunityIcons name="check-circle" size={18} color={COLORS.primary} />
                )}
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      {/* Job */}
      <View>
        <Text style={s.sectionLabel}>Job</Text>
        <View style={{ gap: SPACING.sm }}>
          {OCCUPATION_TYPES.map(({ label, value, detail, icon }) => {
            const active = occupationType === value;
            return (
              <TouchableOpacity
                key={value}
                style={[s.recoveryCard, active && s.recoveryCardActive]}
                onPress={() => { haptic(); setOccupationType(value); }}
                activeOpacity={0.8}
              >
                <MaterialCommunityIcons
                  name={icon as any} size={20}
                  color={active ? COLORS.primary : COLORS.accent}
                />
                <View style={{ flex: 1 }}>
                  <Text style={[s.recoveryCardLabel, active && s.pillTextActive]}>{label}</Text>
                  <Text style={[s.recoveryCardDetail, active && s.recoveryCardDetailActive]}>{detail}</Text>
                </View>
                {active && (
                  <MaterialCommunityIcons name="check-circle" size={18} color={COLORS.primary} />
                )}
              </TouchableOpacity>
            );
          })}
        </View>
      </View>
    </View>
  );

  // ── File picker helpers ─────────────────────────────────────────────────────
  const pickDocument = async (target: 'program' | 'medical') => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: [
          'application/pdf',
          'image/*',
          'application/vnd.ms-excel',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'text/plain',
          'text/csv',
        ],
        copyToCacheDirectory: true,
      });
      if (!result.canceled && result.assets?.[0]) {
        const asset = result.assets[0];
        const file = { uri: asset.uri, name: asset.name || 'document', type: asset.mimeType || 'application/octet-stream' };
        if (target === 'program') setProgramFiles(prev => [...prev, file]);
        else setMedicalFiles(prev => [...prev, file]);
        haptic();
      }
    } catch (err) { console.warn('Document pick failed:', err); }
  };

  const pickImage = async (target: 'program' | 'medical', source: 'camera' | 'library') => {
    try {
      if (source === 'camera') {
        const perm = await ImagePicker.requestCameraPermissionsAsync();
        if (!perm.granted) { webSafeAlert('Camera Permission', 'Please enable camera access in Settings.'); return; }
      }
      const result = source === 'camera'
        ? await ImagePicker.launchCameraAsync({ quality: 0.8 })
        : await ImagePicker.launchImageLibraryAsync({ quality: 0.8 });
      if (!result.canceled && result.assets?.[0]) {
        const asset = result.assets[0];
        const name = asset.fileName || `photo_${Date.now()}.jpg`;
        const file = { uri: asset.uri, name, type: asset.mimeType || 'image/jpeg' };
        if (target === 'program') setProgramFiles(prev => [...prev, file]);
        else setMedicalFiles(prev => [...prev, file]);
        haptic();
      }
    } catch (err) { console.warn('Image pick failed:', err); }
  };

  // ── Medical documents step ────────────────────────────────────────────────
  const renderMedicalStep = () => (
    <View style={{ paddingHorizontal: 4 }}>
      {/* Privacy notice */}
      <View style={{ backgroundColor: '#5B9BF515', borderRadius: RADIUS.lg, padding: SPACING.md, marginBottom: SPACING.lg, flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}>
        <MaterialCommunityIcons name="lock-outline" size={18} color="#5B9BF5" />
        <View style={{ flex: 1 }}>
          <Text style={{ fontSize: 12, fontWeight: '700', color: '#5B9BF5', marginBottom: 2 }}>Your data is private</Text>
          <Text style={{ fontSize: 11, color: COLORS.text.secondary, lineHeight: 16 }}>
            Medical documents are encrypted and only used by the AI to personalize your program. Never shared or sold.
          </Text>
          <TouchableOpacity
            onPress={() => Linking.openURL('https://theprogramapp.com/privacy')}
            activeOpacity={0.7}
            style={{ marginTop: 6 }}
          >
            <Text style={{ fontSize: 11, color: COLORS.accent, fontWeight: FONTS.weights.semibold }}>
              Learn more about how your data is stored →
            </Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Upload area */}
      <View style={{ borderWidth: 2, borderStyle: 'dashed', borderColor: medicalFiles.length > 0 ? '#FF6B6B' : COLORS.border, borderRadius: RADIUS.lg, padding: SPACING.xl, alignItems: 'center', marginBottom: SPACING.lg }}>
        <MaterialCommunityIcons name="hospital-box-outline" size={40} color={COLORS.text.muted} />
        <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text.primary, marginTop: SPACING.sm }}>Upload medical documents</Text>
        <Text style={{ fontSize: 12, color: COLORS.text.muted, textAlign: 'center', marginTop: 4 }}>X-rays, MRIs, doctor's notes, PT reports</Text>
        <View style={{ flexDirection: 'row', gap: 8, marginTop: SPACING.lg }}>
          <TouchableOpacity onPress={() => pickImage('medical', 'camera')} style={{ backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <MaterialCommunityIcons name="camera" size={16} color={COLORS.text.primary} />
            <Text style={{ fontSize: 12, color: COLORS.text.primary, fontWeight: '600' }}>Camera</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => pickDocument('medical')} style={{ backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <MaterialCommunityIcons name="file-document-outline" size={16} color={COLORS.text.primary} />
            <Text style={{ fontSize: 12, color: COLORS.text.primary, fontWeight: '600' }}>Files</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => pickImage('medical', 'library')} style={{ backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <MaterialCommunityIcons name="image-outline" size={16} color={COLORS.text.primary} />
            <Text style={{ fontSize: 12, color: COLORS.text.primary, fontWeight: '600' }}>Photos</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Uploaded files list with metadata chips */}
      {medicalFiles.length > 0 && (
        <View style={{ marginBottom: SPACING.md }}>
          <Text style={{ fontSize: 10, fontWeight: '800', color: COLORS.text.muted, letterSpacing: 1.5, marginBottom: 8 }}>UPLOADED ({medicalFiles.length})</Text>
          {medicalFiles.map((f, i) => {
            const ext = f.name.split('.').pop()?.toUpperCase() ?? 'FILE';
            const isImg = f.type.includes('image');
            const isPdf = f.type.includes('pdf');
            const iconName: any = isPdf ? 'file-pdf-box' : isImg ? 'image' : 'file-document-outline';
            const typeChip = isPdf ? 'PDF' : isImg ? 'Scan / Photo' : 'Document';
            return (
              <View key={i} style={{ backgroundColor: COLORS.surface, borderRadius: 10, padding: 12, marginBottom: 6, borderWidth: 1, borderColor: COLORS.border }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 7 }}>
                  <MaterialCommunityIcons name={iconName} size={24} color="#FF6B6B" />
                  <Text style={{ flex: 1, fontSize: 13, fontWeight: '600', color: COLORS.text.primary }} numberOfLines={1}>{f.name}</Text>
                  <TouchableOpacity onPress={() => setMedicalFiles(prev => prev.filter((_, idx) => idx !== i))}>
                    <MaterialCommunityIcons name="close-circle" size={20} color={COLORS.text.muted} />
                  </TouchableOpacity>
                </View>
                {/* Detected-metadata chips */}
                <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
                  {[typeChip, ext, '🔒 Encrypted', 'Flagged for AI review'].map(chip => (
                    <View key={chip} style={{ backgroundColor: 'rgba(255,107,107,0.1)', borderWidth: 1, borderColor: 'rgba(255,107,107,0.25)', borderRadius: 10, paddingHorizontal: 8, paddingVertical: 3 }}>
                      <Text style={{ fontSize: 10, fontWeight: '600', color: '#FF6B6B' }}>{chip}</Text>
                    </View>
                  ))}
                </View>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );

  // Current Program step (optional) — with file upload
  const renderProgramStep = () => (
    <View style={{ paddingHorizontal: 4 }}>
      {!programMode && (
        <View style={{ gap: 10 }}>
          <TouchableOpacity onPress={() => setProgramMode('upload')} style={{ backgroundColor: COLORS.surface, borderWidth: 1.5, borderColor: COLORS.border, borderRadius: 14, padding: 16, flexDirection: 'row', alignItems: 'center', gap: 12 }} activeOpacity={0.8}>
            <MaterialCommunityIcons name="file-upload-outline" size={28} color={COLORS.accent} />
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.text.primary }}>Upload Program Files</Text>
              <Text style={{ fontSize: 12, color: COLORS.text.secondary, marginTop: 2 }}>Photos, PDFs, spreadsheets of your current routine</Text>
            </View>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setProgramMode('type')} style={{ backgroundColor: COLORS.surface, borderWidth: 1.5, borderColor: COLORS.border, borderRadius: 14, padding: 16, flexDirection: 'row', alignItems: 'center', gap: 12 }} activeOpacity={0.8}>
            <MaterialCommunityIcons name="keyboard-outline" size={28} color={COLORS.accent} />
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.text.primary }}>Type / Paste It</Text>
              <Text style={{ fontSize: 12, color: COLORS.text.secondary, marginTop: 2 }}>Describe your current split in your own words</Text>
            </View>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setProgramMode('skip')} style={{ backgroundColor: COLORS.surface, borderWidth: 1.5, borderColor: COLORS.border, borderRadius: 14, padding: 16, flexDirection: 'row', alignItems: 'center', gap: 12 }} activeOpacity={0.8}>
            <MaterialCommunityIcons name="forward" size={28} color={COLORS.accent} />
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 15, fontWeight: '700', color: COLORS.text.primary }}>Skip</Text>
              <Text style={{ fontSize: 12, color: COLORS.text.secondary, marginTop: 2 }}>No existing program — I'll start fresh</Text>
            </View>
          </TouchableOpacity>
        </View>
      )}

      {programMode === 'upload' && (
        <View>
          <View style={{ borderWidth: 2, borderStyle: 'dashed', borderColor: programFiles.length > 0 ? COLORS.accent : COLORS.border, borderRadius: RADIUS.lg, padding: SPACING.xl, alignItems: 'center', marginBottom: SPACING.lg }}>
            <MaterialCommunityIcons name="file-plus-outline" size={40} color={COLORS.text.muted} />
            <Text style={{ fontSize: 14, fontWeight: '700', color: COLORS.text.primary, marginTop: SPACING.sm }}>Upload your workout program</Text>
            <Text style={{ fontSize: 12, color: COLORS.text.muted, textAlign: 'center', marginTop: 4 }}>PDF, images, Excel, screenshots — anything with your program</Text>
            <View style={{ flexDirection: 'row', gap: 8, marginTop: SPACING.lg }}>
              <TouchableOpacity onPress={() => pickImage('program', 'camera')} style={{ backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <MaterialCommunityIcons name="camera" size={16} color={COLORS.text.primary} />
                <Text style={{ fontSize: 12, color: COLORS.text.primary, fontWeight: '600' }}>Camera</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => pickDocument('program')} style={{ backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <MaterialCommunityIcons name="file-document-outline" size={16} color={COLORS.text.primary} />
                <Text style={{ fontSize: 12, color: COLORS.text.primary, fontWeight: '600' }}>Files</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => pickImage('program', 'library')} style={{ backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <MaterialCommunityIcons name="image-outline" size={16} color={COLORS.text.primary} />
                <Text style={{ fontSize: 12, color: COLORS.text.primary, fontWeight: '600' }}>Photos</Text>
              </TouchableOpacity>
            </View>
          </View>

          {/* ── Parse tips (ⓘ expandable) ─────────────────────────────────── */}
          <TouchableOpacity
            onPress={() => setShowParseTips(prev => !prev)}
            activeOpacity={0.75}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginBottom: SPACING.sm, alignSelf: 'flex-start' }}
          >
            <MaterialCommunityIcons name="information-outline" size={14} color={COLORS.accent} />
            <Text style={{ fontSize: 12, color: COLORS.accent, fontWeight: '600' }}>Tips for best results</Text>
            <MaterialCommunityIcons name={showParseTips ? 'chevron-up' : 'chevron-down'} size={13} color={COLORS.accent} />
          </TouchableOpacity>

          {showParseTips && (
            <View style={{ backgroundColor: COLORS.surface, borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.lg, padding: SPACING.md, marginBottom: SPACING.md }}>
              <Text style={{ fontSize: 10, fontWeight: '800', color: COLORS.text.muted, letterSpacing: 1.5, marginBottom: SPACING.sm }}>BEST PARSE RESULTS</Text>
              {[
                'Structured tables with columns for Week, Day, Exercise, Sets, Reps, Weight/RPE',
                'Bullet/numbered lists per day — e.g. "Day 1: Squat 5×5 @ 80%, Bench 5×5..."',
                'Multi-week programs with clear week labels ("Week 1", "Week 2" headers)',
              ].map((tip, i) => (
                <View key={i} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 7, marginBottom: 5 }}>
                  <MaterialCommunityIcons name="check-circle-outline" size={13} color={COLORS.status.success} style={{ marginTop: 2 }} />
                  <Text style={{ fontSize: 12, color: COLORS.text.secondary, flex: 1, lineHeight: 17 }}>{tip}</Text>
                </View>
              ))}
              <Text style={{ fontSize: 10, fontWeight: '800', color: COLORS.text.muted, letterSpacing: 1.5, marginTop: SPACING.sm, marginBottom: SPACING.sm }}>RISKY</Text>
              {[
                'Heavy prose paragraphs with no structure',
                'Image-only PDFs (screenshots or scans without OCR)',
                'Programs without clear day or week markers',
              ].map((tip, i) => (
                <View key={i} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 7, marginBottom: 5 }}>
                  <MaterialCommunityIcons name="alert-circle-outline" size={13} color={COLORS.status.warning} style={{ marginTop: 2 }} />
                  <Text style={{ fontSize: 12, color: COLORS.text.secondary, flex: 1, lineHeight: 17 }}>{tip}</Text>
                </View>
              ))}
            </View>
          )}

          {programFiles.length > 0 && (
            <View style={{ marginBottom: SPACING.md }}>
              <Text style={{ fontSize: 10, fontWeight: '800', color: COLORS.text.muted, letterSpacing: 1.5, marginBottom: 8 }}>UPLOADED ({programFiles.length})</Text>
              {programFiles.map((f, i) => {
                const ext = f.name.split('.').pop()?.toUpperCase() ?? 'FILE';
                const isImg = f.type.includes('image');
                const isPdf = f.type.includes('pdf');
                const isXls = f.type.includes('excel') || f.type.includes('spreadsheet');
                const iconName: any = isPdf ? 'file-pdf-box' : isImg ? 'image' : isXls ? 'file-excel-box' : 'file-document-outline';
                const detectedType = isPdf ? 'PDF document' : isImg ? 'Photo / scan' : isXls ? 'Spreadsheet' : 'Text file';
                const metaChips = [ext, detectedType, 'Will be parsed at build'];
                return (
                  <View key={i} style={{ backgroundColor: COLORS.surface, borderRadius: 10, padding: 12, marginBottom: 6, borderWidth: 1, borderColor: COLORS.border }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 7 }}>
                      <MaterialCommunityIcons name={iconName} size={24} color={COLORS.accent} />
                      <Text style={{ flex: 1, fontSize: 13, fontWeight: '600', color: COLORS.text.primary }} numberOfLines={1}>{f.name}</Text>
                      <TouchableOpacity onPress={() => setProgramFiles(prev => prev.filter((_, idx) => idx !== i))}>
                        <MaterialCommunityIcons name="close-circle" size={20} color={COLORS.text.muted} />
                      </TouchableOpacity>
                    </View>
                    {/* Detected-metadata chips */}
                    <View style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}>
                      {metaChips.map(chip => (
                        <View key={chip} style={{ backgroundColor: 'rgba(201,168,76,0.1)', borderWidth: 1, borderColor: 'rgba(201,168,76,0.25)', borderRadius: 10, paddingHorizontal: 8, paddingVertical: 3 }}>
                          <Text style={{ fontSize: 10, fontWeight: '600', color: COLORS.accent }}>{chip}</Text>
                        </View>
                      ))}
                    </View>
                  </View>
                );
              })}
            </View>
          )}

          <View style={{ flexDirection: 'row', gap: 10 }}>
            <TouchableOpacity onPress={() => { setProgramMode(null); setProgramFiles([]); }} style={{ flex: 1, padding: 14, borderWidth: 1, borderColor: COLORS.border, borderRadius: 12, alignItems: 'center' }}>
              <Text style={{ color: COLORS.text.secondary, fontSize: 14, fontWeight: '600' }}>Back</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {programMode === 'type' && (
        <View>
          <TextInput
            style={{ backgroundColor: '#1A1A1E', borderWidth: 1.5, borderColor: currentProgram.trim() ? COLORS.accent : COLORS.border, borderRadius: RADIUS.lg, padding: SPACING.lg, fontSize: 15, color: COLORS.text.primary, minHeight: 160, textAlignVertical: 'top', lineHeight: 22 }}
            value={currentProgram}
            onChangeText={setCurrentProgram}
            placeholder={"Monday: Squat 5x5, RDL 3x10, Leg Press 3x12\nTuesday: Bench 5x5, OHP 3x8, Rows 4x10\nThursday: Deadlift 3x3, Front Squat 3x8\nFriday: Incline Press 4x8, Pull-ups 4x8"}
            placeholderTextColor={COLORS.text.muted + '80'}
            multiline
            autoFocus
            autoCorrect={false}
          />
          <Text style={{ fontSize: 12, color: COLORS.text.muted, marginTop: SPACING.sm, textAlign: 'center' }}>
            Include exercises, sets, reps, and which days
          </Text>
          <TouchableOpacity onPress={() => setProgramMode(null)} style={{ marginTop: SPACING.md, padding: 14, borderWidth: 1, borderColor: COLORS.border, borderRadius: 12, alignItems: 'center' }}>
            <Text style={{ color: COLORS.text.secondary, fontSize: 14, fontWeight: '600' }}>Back</Text>
          </TouchableOpacity>
        </View>
      )}

      {programMode === 'skip' && (
        <View style={{ alignItems: 'center', padding: 30 }}>
          <MaterialCommunityIcons name="auto-fix" size={48} color={COLORS.accent} />
          <Text style={{ fontSize: 16, fontWeight: '700', color: COLORS.text.primary, marginTop: SPACING.md }}>We'll build your program from scratch</Text>
          <Text style={{ fontSize: 13, color: COLORS.text.secondary, marginTop: 8, textAlign: 'center' }}>Based on your goals, experience, and schedule</Text>
        </View>
      )}
    </View>
  );

  // Step 10 — Gym types + Competition
  const renderStep10 = () => (
    <View style={{ gap: SPACING.xl }}>
      {/* Gym type */}
      <View>
        <Text style={s.sectionLabel}>Training environment</Text>
        <View style={s.chipWrap}>
          {GYM_TYPES.map(item => {
            const active = gymTypes.includes(item);
            return (
              <TouchableOpacity
                key={item}
                style={[s.chip, active && s.pillActive]}
                onPress={() => toggleGym(item)}
                activeOpacity={0.8}
              >
                {active && (
                  <MaterialCommunityIcons name="check" size={12} color={COLORS.primary} style={{ marginRight: 4 }} />
                )}
                <Text style={[s.chipText, active && s.pillTextActive]}>{item}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      {/* Competition */}
      <View>
        <Text style={s.sectionLabel}>Competition calendar</Text>
        <View style={s.compToggleRow}>
          {[{ label: 'Yes, I compete', value: true }, { label: 'No competition', value: false }].map(({ label, value }) => (
            <TouchableOpacity
              key={String(value)}
              style={[s.compToggleBtn, hasCompetition === value && s.compToggleBtnActive]}
              onPress={() => { haptic(); setHasCompetition(value); }}
              activeOpacity={0.8}
            >
              <MaterialCommunityIcons
                name={value ? 'trophy-outline' : 'calendar-remove-outline'}
                size={18}
                color={hasCompetition === value ? COLORS.primary : COLORS.accent}
              />
              <Text style={[s.compToggleTxt, hasCompetition === value && s.pillTextActive]}>{label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        {hasCompetition === true && (
          <View style={{ gap: SPACING.md, marginTop: SPACING.md }}>
            <Text style={s.bwLabel}>Competition type</Text>
            <View style={s.chipWrap}>
              {COMPETITION_TYPES.map(({ label, icon }) => {
                const active = competitionType === label;
                return (
                  <TouchableOpacity
                    key={label}
                    style={[s.chip, active && s.pillActive]}
                    onPress={() => { haptic(); setCompetitionType(label); }}
                    activeOpacity={0.8}
                  >
                    {active && (
                      <MaterialCommunityIcons name="check" size={12} color={COLORS.primary} style={{ marginRight: 4 }} />
                    )}
                    <Text style={[s.chipText, active && s.pillTextActive]}>{label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            <Text style={[s.bwLabel, { marginTop: SPACING.sm }]}>Target competition date</Text>
            {/* A real picker instead of free text: the generator fits the whole
                program to this date, so a typo used to silently produce the
                generic 52-week template. ISO output parses first on the server. */}
            <TouchableOpacity
              style={s.liftRow}
              onPress={() => { haptic(); setShowCompDatePicker(true); }}
              activeOpacity={0.8}
            >
              <MaterialCommunityIcons name="calendar-month-outline" size={18} color={COLORS.accent} />
              <Text style={{ flex: 1, marginLeft: SPACING.sm, fontSize: FONTS.sizes.base, color: competitionDate ? COLORS.text.primary : COLORS.text.muted }}>
                {competitionDate ? formatCompDate(competitionDate) : 'Pick the date'}
              </Text>
              <MaterialCommunityIcons name="chevron-down" size={18} color={COLORS.text.muted} />
            </TouchableOpacity>

            <Modal visible={showCompDatePicker} transparent animationType="fade" onRequestClose={() => setShowCompDatePicker(false)}>
              <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', padding: SPACING.lg }}>
                <View style={{ backgroundColor: COLORS.surface, borderRadius: RADIUS.xl, padding: SPACING.md }}>
                  <Calendar
                    minDate={isoDaysFromNow(7)}
                    maxDate={isoDaysFromNow(365)}
                    current={ISO_DATE_RE.test(competitionDate) ? competitionDate : undefined}
                    markedDates={ISO_DATE_RE.test(competitionDate)
                      ? { [competitionDate]: { selected: true, selectedColor: COLORS.accent } }
                      : {}}
                    onDayPress={(day: { dateString: string }) => {
                      haptic();
                      setCompetitionDate(day.dateString);
                      setShowCompDatePicker(false);
                    }}
                    theme={{
                      calendarBackground: COLORS.surface,
                      dayTextColor: COLORS.text.primary,
                      monthTextColor: COLORS.text.primary,
                      textDisabledColor: COLORS.text.muted,
                      arrowColor: COLORS.accent,
                      todayTextColor: COLORS.accent,
                      selectedDayBackgroundColor: COLORS.accent,
                      selectedDayTextColor: '#000',
                    }}
                  />
                  <TouchableOpacity onPress={() => setShowCompDatePicker(false)} style={{ alignItems: 'center', paddingVertical: SPACING.md }}>
                    <Text style={{ color: COLORS.text.secondary, fontWeight: '600' }}>Cancel</Text>
                  </TouchableOpacity>
                </View>
              </View>
            </Modal>
          </View>
        )}
      </View>
    </View>
  );

  // ── Free mode: combined Name + Experience step ───────────────────────────
  const renderFreeStep1 = () => (
    <View>
      {/* Name */}
      {renderNameStep()}
      {/* Experience — shown right below name in free mode */}
      <Text style={[s.stepLabel, { marginTop: 28, marginBottom: 8 }]}>Experience level</Text>
      {renderStep2()}
    </View>
  );

  const renderContent = () => {
    if (isFreeMode) {
      switch (step) {
        case 1: return renderFreeStep1();    // Name + Experience
        case 2: return renderStep4();        // Bodyweight + units
        case 3: return renderStep8();        // Injuries
        default: return null;
      }
    }
    switch (PROGRAM_STEP_IDS[step - 1] ?? step) {
      case 1:  return renderNameStep();
      case 2:  return renderStep1();
      case 3:  return renderStep2();
      case 4:  return renderStep3();
      case 5:  return renderStep4();
      case 6:  return renderStep5();
      case 7:  return renderStep6();
      case 8:  return renderStep7();
      case 9:  return renderCardioStep();
      case 10: return renderStep8();
      case 11: return renderMedicalStep();
      case 12: return renderStep9();
      case 13: return renderStep10();
      case 14: return renderProgramStep();
      default: return null;
    }
  };

  // ── Render ─────────────────────────────────────────────────────────────────
  const meta       = isFreeMode ? { title: ['Set up your profile', 'Body weight', 'Injuries'][step - 1] || '' } : STEP_META[(PROGRAM_STEP_IDS[step - 1] ?? step) - 1];
  const isLastStep = step === _totalSteps;
  const active     = canContinue();

  return (
    <SafeAreaView style={s.safe}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        {/* ── Top bar ── */}
        <View style={s.topBar}>
          {step > 1 ? (
            <TouchableOpacity style={s.topBtn} onPress={goBack} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
              <MaterialCommunityIcons name="arrow-left" size={24} color={COLORS.text.secondary} />
            </TouchableOpacity>
          ) : (
            <View style={s.topBtn} />
          )}

          <View style={s.dotsRow}>
            {Array.from({ length: _totalSteps }, (_, i) => {
              const n = i + 1;
              return (
                <View
                  key={n}
                  style={[
                    s.dot,
                    n < step  && s.dotDone,
                    n === step && s.dotActive,
                  ]}
                />
              );
            })}
          </View>

          {meta.canSkip ? (
            <TouchableOpacity style={[s.topBtn, s.topBtnRight]} onPress={goSkip} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
              <Text style={s.skipText}>Skip</Text>
            </TouchableOpacity>
          ) : (
            <View style={s.topBtn} />
          )}
        </View>

        {/* ── Scrollable content ── */}
        {/* ── Rebuild mode banner ── */}
        {isRebuildMode && (
          <View style={s.rebuildBanner}>
            <MaterialCommunityIcons name="update" size={13} color={COLORS.accent} />
            <Text style={s.rebuildBannerText}>REBUILD MODE — history &amp; logs are safe</Text>
          </View>
        )}
        {/* ── Free mode banner ── */}
        {isFreeMode && (
          <View style={[s.rebuildBanner, { backgroundColor: 'rgba(42,157,143,0.06)', borderBottomColor: 'rgba(42,157,143,0.18)' }]}>
            <MaterialCommunityIcons name="notebook-outline" size={13} color="#2A9D8F" />
            <Text style={[s.rebuildBannerText, { color: '#2A9D8F' }]}>FREE TRAINING — no plan generated</Text>
          </View>
        )}
        <Animated.View style={[s.contentWrap, { opacity: containerFade }]}>
          <ScrollView
            style={s.scroll}
            contentContainerStyle={s.scrollContent}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            automaticallyAdjustKeyboardInsets={Platform.OS === 'ios'}
            keyboardDismissMode="on-drag"
            contentInset={{ bottom: 120 }}
          >
            <Animated.View style={{ opacity: greetFade, transform: [{ translateY: greetSlide }] }}>
              <Text style={s.greeting}>{meta.greeting}</Text>
            </Animated.View>

            <Animated.View style={{ opacity: qFade, transform: [{ translateY: qSlide }], marginBottom: SPACING.xl }}>
              <Text style={s.question}>{meta.question}</Text>
              {meta.subtext ? <Text style={s.subtext}>{meta.subtext}</Text> : null}
            </Animated.View>

            <Animated.View style={{ opacity: oFade, transform: [{ translateY: oSlide }] }}>
              {renderContent()}
            </Animated.View>

            <View style={{ height: 120 }} />
          </ScrollView>
        </Animated.View>

        {/* ── Footer ── */}
        <View style={s.footer}>
          <TouchableOpacity
            style={[s.ctaBtn, active && isLastStep && s.ctaBtnFinal, !active && s.ctaBtnOff]}
            onPress={goNext}
            disabled={saving || !active}
            activeOpacity={0.88}
          >
            {saving ? (
              <ActivityIndicator size="small" color={COLORS.primary} />
            ) : (
              <>
                <Text style={[s.ctaText, !active && s.ctaTextOff]}>
                  {isLastStep
                    ? (isRebuildMode ? 'Rebuild My Program' : isFreeMode ? 'Done' : 'Build My Program')
                    : (isFreeMode && step === _totalSteps - 1 ? 'Almost done' : 'Continue')}
                </Text>
                {(active || isLastStep) && (
                  <MaterialCommunityIcons
                    name={isLastStep ? 'rocket-launch-outline' : 'arrow-right'}
                    size={18}
                    color={isLastStep ? '#0D0D0D' : COLORS.primary}
                    style={{ marginLeft: 6 }}
                  />
                )}
              </>
            )}
          </TouchableOpacity>
          <Text style={s.stepCounter}>{step} of {_totalSteps}</Text>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────
const BG      = '#0A0A0C';
const SCREEN_W = Dimensions.get('window').width;
// Photo card dimensions — responsive 2-column grid
const CARD_W   = Math.floor((SCREEN_W - 48 - 10) / 2); // 24px side padding each + 10px grid gap
const PHOTO_H  = Math.min(128, Math.floor(CARD_W * 0.76));

const s = StyleSheet.create({
  safe:          { flex: 1, backgroundColor: BG },
  contentWrap:   { flex: 1 },
  scroll:        { flex: 1 },
  scrollContent: { paddingHorizontal: SPACING.xl, paddingTop: SPACING.lg, paddingBottom: SPACING.xxl },

  topBar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md,
  },
  topBtn:      { width: 44, height: 44, justifyContent: 'center' },
  topBtnRight: { alignItems: 'flex-end' },
  skipText:    { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, fontWeight: FONTS.weights.medium },

  dotsRow:   { flexDirection: 'row', alignItems: 'center', gap: 4 },
  dot:       { width: 6, height: 6, borderRadius: 3, backgroundColor: '#252528' },
  dotDone:   { backgroundColor: COLORS.accent },
  dotActive: { width: 18, height: 6, borderRadius: 3, backgroundColor: COLORS.accent },

  greeting: {
    fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.accent,
    letterSpacing: 2.5, textTransform: 'uppercase', marginBottom: SPACING.md,
  },
  question: {
    fontSize: FONTS.sizes.hero, fontWeight: FONTS.weights.heavy,
    color: COLORS.text.primary, lineHeight: 42, marginBottom: SPACING.sm,
  },
  subtext: { fontSize: FONTS.sizes.base, color: COLORS.text.muted, lineHeight: 22 },

  pillActive:     { backgroundColor: COLORS.accent, borderColor: COLORS.accent },
  pillTextActive: { color: COLORS.primary, fontWeight: FONTS.weights.heavy },

  pillGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  goalPill: {
    width: '47.5%', backgroundColor: '#161618', borderRadius: 18, padding: SPACING.lg,
    alignItems: 'center', gap: SPACING.sm, borderWidth: 1.5, borderColor: '#2A2A2E',
    minHeight: 96, justifyContent: 'center',
  },
  goalPillText: { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, color: COLORS.text.secondary, textAlign: 'center' },

  expList: { gap: SPACING.sm },
  expPill: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    backgroundColor: '#161618', borderRadius: 18, padding: SPACING.lg,
    borderWidth: 1.5, borderColor: '#2A2A2E',
  },
  expLeft:         { gap: 3 },
  expLabel:        { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold, color: COLORS.text.primary },
  expDetail:       { fontSize: FONTS.sizes.sm, color: COLORS.text.muted },
  expDetailActive: { color: 'rgba(13,13,13,0.65)' },
  checkCircle: {
    width: 26, height: 26, borderRadius: 13,
    backgroundColor: 'rgba(0,0,0,0.18)', justifyContent: 'center', alignItems: 'center',
  },

  unitToggleRow: { marginBottom: SPACING.lg },
  unitToggle: {
    flexDirection: 'row', backgroundColor: '#161618', borderRadius: 12,
    padding: 3, alignSelf: 'flex-start', borderWidth: 1, borderColor: '#2A2A2E',
  },
  unitBtn:           { paddingHorizontal: SPACING.lg, paddingVertical: 8, borderRadius: 9 },
  unitBtnActive:     { backgroundColor: COLORS.accent },
  unitBtnText:       { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.bold, color: COLORS.text.muted },
  unitBtnTextActive: { color: COLORS.primary },

  liftRow: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: '#161618',
    borderRadius: 16, paddingHorizontal: SPACING.lg, paddingVertical: SPACING.md,
    marginBottom: SPACING.sm, borderWidth: 1, borderColor: '#2A2A2E',
  },
  liftLabel:    { flex: 1, fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, fontWeight: FONTS.weights.medium },
  liftRight:    { flexDirection: 'row', alignItems: 'center', gap: 8 },
  liftInput: {
    width: 88, height: 48, backgroundColor: '#242428', borderRadius: 12,
    textAlign: 'center', fontSize: FONTS.sizes.xl, fontWeight: FONTS.weights.heavy,
    color: COLORS.accent, borderWidth: 1.5, borderColor: COLORS.accent,
  },
  liftUnitText: { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, width: 30 },
  liftDivider: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm, marginVertical: SPACING.md },
  liftDividerLine: { flex: 1, height: 1, backgroundColor: '#2A2A2E' },
  liftDividerText: { fontSize: FONTS.sizes.xs, color: COLORS.accent, fontWeight: FONTS.weights.bold, letterSpacing: 1.5, textTransform: 'uppercase' },

  bwRow:        { flexDirection: 'row', gap: SPACING.md, marginBottom: SPACING.md },
  bwLabel:      { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, fontWeight: FONTS.weights.bold, letterSpacing: 1, textTransform: 'uppercase', marginBottom: SPACING.sm },
  bwInputWrap:  { flexDirection: 'row', alignItems: 'center', backgroundColor: '#161618', borderRadius: 16, borderWidth: 1.5, borderColor: '#2A2A2E', paddingHorizontal: SPACING.md, height: 56 },
  bwInput: { flex: 1, fontSize: FONTS.sizes.xl, fontWeight: FONTS.weights.heavy, color: COLORS.accent, textAlign: 'center' },
  bwInputSecondary: { color: COLORS.text.secondary },
  bwUnit:       { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, marginLeft: 4 },
  bwNote: { flexDirection: 'row', gap: SPACING.sm, backgroundColor: 'rgba(201,168,76,0.06)', borderRadius: 12, padding: SPACING.md, borderWidth: 1, borderColor: 'rgba(201,168,76,0.15)', alignItems: 'flex-start' },
  bwNoteText: { flex: 1, fontSize: FONTS.sizes.xs, color: COLORS.text.muted, lineHeight: 18 },

  dayGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  dayCard: {
    width: '47.5%', backgroundColor: '#161618', borderRadius: 22, padding: SPACING.xl,
    alignItems: 'center', borderWidth: 1.5, borderColor: '#2A2A2E', minHeight: 130, justifyContent: 'center', position: 'relative',
  },
  dayCardActive: { backgroundColor: COLORS.accent, borderColor: COLORS.accent },
  dayCheck: {
    position: 'absolute', top: 10, right: 10, width: 22, height: 22, borderRadius: 11,
    backgroundColor: 'rgba(0,0,0,0.2)', justifyContent: 'center', alignItems: 'center',
  },
  dayNum:        { fontSize: 52, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, lineHeight: 58 },
  dayNumActive:  { color: COLORS.primary },
  dayWord:       { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, letterSpacing: 0.3 },
  dayWordActive: { color: 'rgba(13,13,13,0.65)' },
  dayDesc:       { fontSize: 10, color: COLORS.text.muted, textAlign: 'center', marginTop: 5 },
  dayDescActive: { color: 'rgba(13,13,13,0.55)' },

  // Day picker — which specific days of the week
  dayPickerSection:    { marginTop: SPACING.lg, backgroundColor: '#161618', borderWidth: 1.5, borderColor: '#2A2A2E', borderRadius: 18, padding: SPACING.md },
  dayPickerHeader:     { flexDirection: 'row', alignItems: 'center', gap: SPACING.xs, marginBottom: 4 },
  dayPickerTitle:      { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary, flex: 1 },
  dayPickerBadge:      { backgroundColor: COLORS.accent + '22', borderRadius: 20, paddingHorizontal: 9, paddingVertical: 3 },
  dayPickerBadgeTxt:   { fontSize: 11, color: COLORS.accent, fontWeight: FONTS.weights.bold },
  dayPickerSub:        { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, marginBottom: SPACING.md, lineHeight: 18 },
  dayPickerRow:        { flexDirection: 'row', justifyContent: 'space-between', gap: 5 },
  dayPill:             { flex: 1, alignItems: 'center', paddingVertical: 11, borderRadius: 12, backgroundColor: '#0D0D0D', borderWidth: 1.5, borderColor: '#2A2A2E' },
  dayPillActive:       { backgroundColor: COLORS.accent, borderColor: COLORS.accent },
  dayPillText:         { fontSize: 11, fontWeight: FONTS.weights.semibold, color: COLORS.text.muted },
  dayPillTextActive:   { color: COLORS.primary },
  dayPickerHint:       { marginTop: SPACING.sm, fontSize: FONTS.sizes.xs, color: COLORS.text.muted, textAlign: 'center' },
  dayPickerConfirmed:  { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: SPACING.sm },
  dayPickerConfirmedTxt: { fontSize: FONTS.sizes.xs, color: '#4CAF50', fontWeight: FONTS.weights.medium, flex: 1 },

  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  chip: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: SPACING.md, paddingVertical: 10,
    borderRadius: 100, backgroundColor: '#161618',
    borderWidth: 1.5, borderColor: '#2A2A2E',
  },
  chipText: { fontSize: FONTS.sizes.sm, color: COLORS.text.secondary, fontWeight: FONTS.weights.medium },
  noneChip:       { borderColor: '#3A3A3E' },
  noneChipActive: { backgroundColor: 'rgba(76,175,80,0.12)', borderColor: COLORS.status.success },
  noneChipText:   { color: COLORS.status.success },

  sectionLabel: {
    fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold, color: COLORS.accent,
    letterSpacing: 1.5, textTransform: 'uppercase', marginBottom: SPACING.sm,
  },

  sleepRow:      { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.sm },
  sleepChip: {
    paddingHorizontal: SPACING.md, paddingVertical: 12, borderRadius: 12,
    backgroundColor: '#161618', borderWidth: 1.5, borderColor: '#2A2A2E',
  },
  sleepChipText: { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, color: COLORS.text.secondary },

  recoveryCard: {
    flexDirection: 'row', alignItems: 'center', gap: SPACING.md,
    backgroundColor: '#161618', borderRadius: 16, padding: SPACING.lg,
    borderWidth: 1.5, borderColor: '#2A2A2E',
  },
  recoveryCardActive: { backgroundColor: COLORS.accent, borderColor: COLORS.accent },
  recoveryCardLabel:  { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold, color: COLORS.text.primary },
  recoveryCardDetail: { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, marginTop: 2 },
  recoveryCardDetailActive: { color: 'rgba(13,13,13,0.6)' },

  compToggleRow: { flexDirection: 'row', gap: SPACING.sm },
  compToggleBtn: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: '#161618', borderRadius: 16, paddingVertical: SPACING.lg,
    borderWidth: 1.5, borderColor: '#2A2A2E',
  },
  compToggleBtnActive: { backgroundColor: COLORS.accent, borderColor: COLORS.accent },
  compToggleTxt: { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold, color: COLORS.text.secondary },

  uploadZone: {
    borderWidth: 2, borderColor: COLORS.accent, borderStyle: 'dashed', borderRadius: 22,
    paddingVertical: SPACING.xxl + 8, alignItems: 'center', gap: SPACING.md,
    backgroundColor: 'rgba(201,168,76,0.03)', marginBottom: SPACING.lg,
  },
  uploadZoneDone:    { borderColor: COLORS.status.success, backgroundColor: 'rgba(76,175,80,0.03)' },
  uploadIconRing:    { width: 80, height: 80, borderRadius: 40, backgroundColor: 'rgba(201,168,76,0.07)', justifyContent: 'center', alignItems: 'center', marginBottom: SPACING.sm },
  uploadIconRingDone:{ backgroundColor: 'rgba(76,175,80,0.07)' },
  uploadTitle:       { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.bold, color: COLORS.text.primary },
  uploadSub:         { fontSize: FONTS.sizes.sm, color: COLORS.text.muted },
  uploadOptRow:      { flexDirection: 'row', alignItems: 'center', gap: 5, justifyContent: 'center' },
  uploadOptText:     { fontSize: FONTS.sizes.sm, color: COLORS.text.muted, fontStyle: 'italic' },

  footer:     { paddingHorizontal: SPACING.xl, paddingTop: SPACING.sm, paddingBottom: SPACING.lg, gap: SPACING.sm, backgroundColor: BG, borderTopWidth: 1, borderTopColor: COLORS.border },
  ctaBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    backgroundColor: COLORS.accent, borderRadius: 16, paddingVertical: 17, gap: 4,
  },
  ctaBtnFinal: {
    backgroundColor: COLORS.accent, shadowColor: COLORS.accent,
    shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.4, shadowRadius: 12, elevation: 8,
  },
  ctaBtnOff:    { backgroundColor: '#1E1E22' },
  ctaText:      { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: COLORS.primary, letterSpacing: 0.5 },
  ctaTextOff:   { color: COLORS.text.muted },
  stepCounter:  { textAlign: 'center', fontSize: FONTS.sizes.sm, color: COLORS.text.muted },

  // Rebuild mode banner
  rebuildBanner: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    backgroundColor: 'rgba(201,168,76,0.07)', borderBottomWidth: 1,
    borderBottomColor: 'rgba(201,168,76,0.18)', paddingVertical: 9,
  },
  rebuildBannerText: {
    fontSize: 11, color: COLORS.accent, fontWeight: FONTS.weights.bold as any,
    letterSpacing: 1.2, textTransform: 'uppercase',
  },

  // ── A.7 Pace delta chip ──────────────────────────────────────────────────────
  paceDeltaChip: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    alignSelf: 'flex-start', marginVertical: SPACING.md,
    borderWidth: 1.5, borderRadius: 20,
    paddingHorizontal: SPACING.md, paddingVertical: 8,
  },
  paceDeltaLabel: { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.bold as any },
  paceDeltaDiff:  { fontSize: 11, fontWeight: FONTS.weights.semibold as any },

  // ── A.3 Name input ─────────────────────────────────────────────────────────
  nameInput: {
    backgroundColor: '#1A1A1E', borderWidth: 1.5, borderColor: COLORS.border,
    borderRadius: RADIUS.xl, paddingVertical: SPACING.lg, paddingHorizontal: SPACING.xl,
    fontSize: 28, fontWeight: '700' as any, color: COLORS.text.primary, textAlign: 'center',
  },
  nameInputActive: { borderColor: COLORS.accent, shadowColor: COLORS.accent, shadowOffset: { width: 0, height: 0 }, shadowOpacity: 0.25, shadowRadius: 10, elevation: 4 },
  nameHint: { textAlign: 'center', fontSize: FONTS.sizes.sm, color: COLORS.text.muted, marginTop: SPACING.sm },

  // ── A.4 Goal cards ─────────────────────────────────────────────────────────
  goalPillActive: { backgroundColor: COLORS.accent, borderColor: COLORS.accent },
  goalIconRing: {
    width: 52, height: 52, borderRadius: 26,
    backgroundColor: 'rgba(201,168,76,0.08)', justifyContent: 'center', alignItems: 'center',
    marginBottom: SPACING.xs,
  },
  goalIconRingActive: { backgroundColor: 'rgba(13,13,13,0.18)' },
  goalCheck: {
    position: 'absolute', top: 10, right: 10,
    width: 20, height: 20, borderRadius: 10,
    backgroundColor: 'rgba(0,0,0,0.2)', justifyContent: 'center', alignItems: 'center',
  },

  // ── A.5 Experience cards ────────────────────────────────────────────────────
  expPillActive: { backgroundColor: COLORS.accent, borderColor: COLORS.accent },
  expTierBar: { width: 3, alignSelf: 'stretch', borderRadius: 2, marginRight: 2 },
  expCheckWrap: {
    width: 28, height: 28, borderRadius: 14,
    backgroundColor: '#252528', justifyContent: 'center', alignItems: 'center',
  },
  expCheckWrapActive: { backgroundColor: 'rgba(0,0,0,0.22)' },
  expBadge: { fontSize: 12, fontWeight: FONTS.weights.heavy as any, color: COLORS.text.muted },

  // ── A.9/A.10 Photo grid ──────────────────────────────────────────────────────
  photoGridHint: {
    fontSize: FONTS.sizes.xs, color: COLORS.text.muted, marginBottom: SPACING.md,
    lineHeight: 18,
  },
  photoGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  photoCard: {
    width: CARD_W,
    backgroundColor: '#161618',
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 1.5,
    borderColor: '#2A2A2E',
  },
  photoCardActive: {
    borderColor: COLORS.accent,
    shadowColor: COLORS.accent,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.35,
    shadowRadius: 8,
    elevation: 5,
  },
  photoCardImgWrap: { width: '100%', height: PHOTO_H, backgroundColor: '#0D0D0D' },
  // Equipment cards: the square photo IS the card (full-photo card, no footer)
  equipPhotoWrap:   { width: '100%', aspectRatio: 1, backgroundColor: '#0D0D0D' },
  photoCardLabelScrim: {
    position: 'absolute', left: 0, right: 0, bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.55)',
    paddingHorizontal: SPACING.sm,
    paddingTop: 7, paddingBottom: 8,
  },
  photoCardImg:     { width: '100%', height: '100%' },
  photoCardOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(201,168,76,0.22)',
  },
  photoCardCheckBadge: {
    position: 'absolute', top: 7, right: 7,
    width: 22, height: 22, borderRadius: 11,
    backgroundColor: COLORS.accent,
    justifyContent: 'center', alignItems: 'center',
  },
  photoCardFooter: {
    paddingHorizontal: SPACING.sm,
    paddingVertical: SPACING.sm,
    minHeight: 44,
    justifyContent: 'center',
  },
  photoCardLabel: {
    fontSize: 11, fontWeight: FONTS.weights.semibold as any,
    color: COLORS.text.secondary, lineHeight: 15,
  },
  photoCardLabelOnPhoto: { color: 'rgba(255,255,255,0.92)' },
  photoCardLabelActive: { color: COLORS.accent },
  equipTextHeader: {
    fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold as any, color: COLORS.accent,
    letterSpacing: 1.5, textTransform: 'uppercase',
    marginTop: SPACING.xl, marginBottom: SPACING.sm,
  },
  selectionPill: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    alignSelf: 'flex-start',
    marginTop: SPACING.lg,
    backgroundColor: 'rgba(201,168,76,0.08)',
    borderRadius: 20, paddingHorizontal: SPACING.md, paddingVertical: 7,
    borderWidth: 1, borderColor: 'rgba(201,168,76,0.2)',
  },
  selectionPillTxt: { fontSize: FONTS.sizes.sm, color: COLORS.accent, fontWeight: FONTS.weights.bold as any },

  // ── A.11 Body map ───────────────────────────────────────────────────────────
  bodyMapSection: {
    backgroundColor: '#111113', borderRadius: 18, padding: SPACING.lg,
    marginBottom: SPACING.lg, borderWidth: 1, borderColor: '#2A2A2E', alignItems: 'center',
  },
  bodyMapGenderToggle: {
    flexDirection: 'row', backgroundColor: '#0D0D0D', borderRadius: 10,
    padding: 3, marginBottom: SPACING.md, borderWidth: 1, borderColor: '#1E1E22',
  },
  bodyMapGenderBtn: {
    flexDirection: 'row', alignItems: 'center', gap: 5,
    paddingHorizontal: SPACING.lg, paddingVertical: 8, borderRadius: 8,
  },
  bodyMapGenderBtnActive: { backgroundColor: COLORS.accent },
  bodyMapGenderTxt: { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.semibold as any, color: COLORS.text.muted },
  bodyMapGenderTxtActive: { color: COLORS.primary },
  bodyMapImages: { flexDirection: 'row', gap: SPACING.lg, justifyContent: 'center', marginBottom: SPACING.sm },
  bodyMapImg: { width: Math.min((SCREEN_W - 96) / 2, 150), height: 170, borderRadius: RADIUS.md, backgroundColor: '#15171B', borderWidth: 1, borderColor: COLORS.border },
  bodyMapCaption: { fontSize: 10, color: COLORS.text.muted, textAlign: 'center', marginTop: 2 },
  // Per-injury severity + status selectors
  injDetailHint: { fontSize: FONTS.sizes.xs, color: COLORS.text.muted, marginBottom: 2 },
  injDetailCard: { backgroundColor: COLORS.surface, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: COLORS.border, padding: SPACING.md, gap: SPACING.sm },
  injDetailName: { fontSize: FONTS.sizes.sm, color: COLORS.text.primary, fontWeight: FONTS.weights.semibold },
  injSegRow:     { flexDirection: 'row', gap: SPACING.xs },
  injSegBtn:     { flex: 1, paddingVertical: 8, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, alignItems: 'center', justifyContent: 'center', minHeight: 34 },
  injSegBtnActive: { backgroundColor: 'rgba(201,168,76,0.15)', borderColor: COLORS.accent },
  injSegTxt:       { fontSize: FONTS.sizes.xs, color: COLORS.text.secondary, fontWeight: FONTS.weights.medium },
  injSegTxtActive: { color: COLORS.accent, fontWeight: FONTS.weights.semibold },
  // Pain level 0–10 chip row
  painRow:           { marginTop: SPACING.xs, gap: 6 },
  painLabel:         { fontSize: 10, color: COLORS.text.muted, fontWeight: FONTS.weights.medium, letterSpacing: 0.4, textTransform: 'uppercase' },
  painChipRow:       { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
  painChip:          { minWidth: 28, height: 28, paddingHorizontal: 6, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border, alignItems: 'center', justifyContent: 'center' },
  painChipActive:    { backgroundColor: 'rgba(229,87,87,0.18)', borderColor: '#E55757' },
  painChipTxt:       { fontSize: 12, color: COLORS.text.secondary, fontWeight: FONTS.weights.medium },
  painChipTxtActive: { color: '#E55757', fontWeight: FONTS.weights.bold },
});
