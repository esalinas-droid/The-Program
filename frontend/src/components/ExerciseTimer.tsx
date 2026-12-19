/**
 * ExerciseTimer — stopwatch / countdown modal for timed exercises (planks,
 * carries, holds). Opened from a set row's timer button; on "Log time" it
 * hands the measured seconds back to the caller, which writes them into the
 * set's duration field exactly as if the user had typed them.
 *
 * Testing note 2: "Add timer as option to be able to do timed exercises such
 * as planks in the app."
 */
import { useEffect, useRef, useState } from 'react';
import {
  Modal,
  Text,
  TouchableOpacity,
  Vibration,
  View,
  StyleSheet,
} from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { COLORS, SPACING, FONTS, RADIUS } from '../constants/theme';

type Mode = 'stopwatch' | 'countdown';

const QUICK_TARGETS = [30, 45, 60, 90, 120];

function fmt(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

export default function ExerciseTimer({
  visible,
  onClose,
  onUse,
  exerciseName,
  initialTarget,
  useLabel,
}: {
  visible: boolean;
  onClose: () => void;
  /** Called with the measured whole seconds when the user taps "Log time". */
  onUse: (seconds: number) => void;
  exerciseName?: string;
  /** Pre-selects countdown mode with this target (seconds) when > 0. */
  initialTarget?: number;
  /** Overrides the "Log N sec" button text (e.g. "Done" when the timer is
      free-standing and nothing is written back); also keeps it enabled. */
  useLabel?: string;
}) {
  const [mode, setMode]       = useState<Mode>(initialTarget && initialTarget > 0 ? 'countdown' : 'stopwatch');
  const [target, setTarget]   = useState<number>(initialTarget && initialTarget > 0 ? initialTarget : 60);
  const [running, setRunning] = useState(false);
  const [elapsed, setElapsed] = useState(0);        // seconds, float
  const startRef    = useRef<number | null>(null);  // epoch ms of (re)start
  const baseRef     = useRef(0);                    // seconds accumulated before current run
  const tickRef     = useRef<ReturnType<typeof setInterval> | null>(null);
  const firedRef    = useRef(false);                // countdown-finished vibration latch

  // Reset everything whenever the modal opens fresh
  useEffect(() => {
    if (visible) {
      setRunning(false);
      setElapsed(0);
      baseRef.current  = 0;
      startRef.current = null;
      firedRef.current = false;
      if (initialTarget && initialTarget > 0) {
        setMode('countdown');
        setTarget(initialTarget);
      }
    }
  }, [visible, initialTarget]);

  // Drive the clock off wall time so background/foreground stays accurate
  useEffect(() => {
    if (!running) {
      if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
      return;
    }
    startRef.current = Date.now();
    tickRef.current = setInterval(() => {
      const now = baseRef.current + (Date.now() - (startRef.current ?? Date.now())) / 1000;
      setElapsed(now);
    }, 100);
    return () => {
      if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
    };
  }, [running]);

  const remaining = Math.max(0, target - elapsed);
  const countdownDone = mode === 'countdown' && elapsed >= target && target > 0;

  // Countdown finished: vibrate once and stop the clock
  useEffect(() => {
    if (mode === 'countdown' && countdownDone && !firedRef.current && (running || elapsed > 0)) {
      firedRef.current = true;
      Vibration.vibrate([0, 400, 150, 400]);
      if (running) handlePause();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [countdownDone]);

  const handleStart = () => {
    firedRef.current = false;
    setRunning(true);
  };
  const handlePause = () => {
    baseRef.current = baseRef.current + (Date.now() - (startRef.current ?? Date.now())) / 1000;
    setRunning(false);
  };
  const handleReset = () => {
    setRunning(false);
    baseRef.current  = 0;
    startRef.current = null;
    firedRef.current = false;
    setElapsed(0);
  };

  /** Seconds the set actually lasted: elapsed for stopwatch, capped at target for countdown. */
  const measured = Math.round(mode === 'countdown' ? Math.min(elapsed, target) : elapsed);

  const handleUse = () => {
    if (running) handlePause();
    onUse(measured > 0 ? measured : mode === 'countdown' ? target : 0);
    onClose();
  };

  const bigText = mode === 'countdown' ? fmt(remaining) : fmt(elapsed);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={s.backdrop}>
        <View style={s.card}>
          {/* Header */}
          <View style={s.headerRow}>
            <Text style={s.headerTitle} numberOfLines={1}>
              {exerciseName ? exerciseName.toUpperCase() : 'EXERCISE TIMER'}
            </Text>
            <TouchableOpacity onPress={onClose} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
              <MaterialCommunityIcons name="close" size={22} color={COLORS.text.muted} />
            </TouchableOpacity>
          </View>

          {/* Mode toggle */}
          <View style={s.modeRow}>
            {(['stopwatch', 'countdown'] as Mode[]).map(m => (
              <TouchableOpacity
                key={m}
                style={[s.modeBtn, mode === m && s.modeBtnActive]}
                onPress={() => { setMode(m); handleReset(); }}
                activeOpacity={0.8}
              >
                <MaterialCommunityIcons
                  name={m === 'stopwatch' ? 'timer-outline' : 'timer-sand'}
                  size={14}
                  color={mode === m ? '#000' : COLORS.text.secondary}
                />
                <Text style={[s.modeBtnText, mode === m && s.modeBtnTextActive]}>
                  {m === 'stopwatch' ? 'Stopwatch' : 'Countdown'}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {/* Countdown target picker */}
          {mode === 'countdown' && (
            <View style={s.targetRow}>
              {QUICK_TARGETS.map(t => (
                <TouchableOpacity
                  key={t}
                  style={[s.targetChip, target === t && s.targetChipActive]}
                  onPress={() => { setTarget(t); handleReset(); }}
                  activeOpacity={0.8}
                >
                  <Text style={[s.targetChipText, target === t && s.targetChipTextActive]}>{t}s</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}

          {/* Big clock */}
          <Text style={[s.clock, countdownDone && { color: COLORS.accent }]}>{bigText}</Text>
          {mode === 'countdown' && (
            <Text style={s.clockSub}>
              {countdownDone ? 'Time! Hold complete.' : `Target ${fmt(target)}`}
            </Text>
          )}
          {mode === 'stopwatch' && elapsed > 0 && !running && (
            <Text style={s.clockSub}>Paused at {fmt(elapsed)}</Text>
          )}

          {/* Controls */}
          <View style={s.controlsRow}>
            <TouchableOpacity style={s.resetBtn} onPress={handleReset} activeOpacity={0.8}>
              <MaterialCommunityIcons name="restart" size={20} color={COLORS.text.secondary} />
            </TouchableOpacity>
            <TouchableOpacity
              style={[s.startBtn, running && s.pauseBtn]}
              onPress={
                running ? handlePause
                // A finished countdown can't be resumed — it restarts from the top.
                : countdownDone ? () => { handleReset(); handleStart(); }
                : handleStart
              }
              activeOpacity={0.85}
            >
              <MaterialCommunityIcons name={running ? 'pause' : countdownDone ? 'restart' : 'play'} size={26} color="#000" />
              <Text style={s.startBtnText}>
                {running ? 'PAUSE' : countdownDone ? 'RESTART' : elapsed > 0 ? 'RESUME' : 'START'}
              </Text>
            </TouchableOpacity>
          </View>

          {/* Log the measured time */}
          <TouchableOpacity
            style={[s.useBtn, !useLabel && measured <= 0 && !(mode === 'countdown') && s.useBtnDisabled]}
            onPress={handleUse}
            disabled={!useLabel && measured <= 0 && mode !== 'countdown'}
            activeOpacity={0.85}
          >
            <MaterialCommunityIcons name="check" size={16} color={COLORS.text.primary} />
            <Text style={s.useBtnText}>
              {useLabel ?? (measured > 0 ? `Log ${measured} sec` : mode === 'countdown' ? `Log ${target} sec` : 'Log time')}
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.75)',
    justifyContent: 'center',
    padding: SPACING.xl,
  },
  card: {
    backgroundColor: COLORS.surface,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SPACING.xl,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: SPACING.md },
  headerTitle: { flex: 1, fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.heavy, color: COLORS.text.muted, letterSpacing: 2 },

  modeRow: { flexDirection: 'row', gap: SPACING.sm, marginBottom: SPACING.md },
  modeBtn: {
    flex: 1, flexDirection: 'row', gap: 6, height: 36, borderRadius: RADIUS.md,
    backgroundColor: COLORS.surfaceHighlight, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderColor: COLORS.border,
  },
  modeBtnActive: { backgroundColor: COLORS.accent, borderColor: COLORS.accent },
  modeBtnText: { fontSize: FONTS.sizes.xs, fontWeight: FONTS.weights.bold, color: COLORS.text.secondary },
  modeBtnTextActive: { color: '#000' },

  targetRow: { flexDirection: 'row', gap: 6, marginBottom: SPACING.sm, flexWrap: 'wrap' },
  targetChip: {
    paddingHorizontal: 12, height: 30, borderRadius: RADIUS.full, justifyContent: 'center',
    backgroundColor: COLORS.surfaceHighlight, borderWidth: 1, borderColor: COLORS.border,
  },
  targetChipActive: { borderColor: COLORS.accent, backgroundColor: COLORS.accent + '22' },
  targetChipText: { fontSize: FONTS.sizes.xs, color: COLORS.text.secondary, fontWeight: FONTS.weights.semibold },
  targetChipTextActive: { color: COLORS.accent },

  clock: {
    fontSize: 64, fontWeight: FONTS.weights.heavy, color: COLORS.text.primary,
    textAlign: 'center', fontVariant: ['tabular-nums'], marginTop: SPACING.sm,
  },
  clockSub: { textAlign: 'center', color: COLORS.text.muted, fontSize: FONTS.sizes.sm, marginBottom: SPACING.sm },

  controlsRow: { flexDirection: 'row', gap: SPACING.md, alignItems: 'center', marginTop: SPACING.md, marginBottom: SPACING.md },
  resetBtn: {
    width: 52, height: 52, borderRadius: 26, backgroundColor: COLORS.surfaceHighlight,
    alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: COLORS.border,
  },
  startBtn: {
    flex: 1, height: 52, borderRadius: 26, backgroundColor: COLORS.accent,
    flexDirection: 'row', gap: 8, alignItems: 'center', justifyContent: 'center',
  },
  pauseBtn: { backgroundColor: '#F5A623' },
  startBtnText: { fontSize: FONTS.sizes.base, fontWeight: FONTS.weights.heavy, color: '#000', letterSpacing: 1 },

  useBtn: {
    height: 46, borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.accent + '66',
    backgroundColor: COLORS.accent + '14', flexDirection: 'row', gap: 8,
    alignItems: 'center', justifyContent: 'center',
  },
  useBtnDisabled: { opacity: 0.4 },
  useBtnText: { fontSize: FONTS.sizes.sm, fontWeight: FONTS.weights.bold, color: COLORS.text.primary },
});
