import { addDays, getPlannerCycle, toDateKey } from './dateUtils.js';

const STORAGE_KEY = 'focusflow_state_v1';

export const DEFAULT_SETTINGS = {
  resetMode: 'sunday-morning', // 'sunday-morning' (00:00 Zo-Za) | 'sunday-evening' (19:00 Ma-Zo)
  voiceReply: true,
  soundEffects: true,
  theme: 'auto', // 'auto' | 'light' | 'dark'
  showFocusOnly: false
};

export function createId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function loadState(now = new Date(), storage = globalThis.localStorage) {
  let raw = null;
  try {
    raw = storage ? storage.getItem(STORAGE_KEY) : null;
  } catch {
    raw = null;
  }

  if (!raw) {
    return createInitialState(now);
  }

  try {
    const parsed = JSON.parse(raw);
    return {
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
      lastCycleKey: parsed.lastCycleKey || null,
      lastResetSummary: parsed.lastResetSummary || null,
      stats: {
        totalCompleted: parsed.stats?.totalCompleted || 0,
        weeklyCompleted: parsed.stats?.weeklyCompleted || 0
      }
    };
  } catch {
    return createInitialState(now);
  }
}

export function saveState(state, storage = globalThis.localStorage) {
  if (!storage) return;
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (err) {
    console.warn('Kon gegevens niet opslaan:', err);
  }
}

/**
 * Friendly ADHD-focused starter tasks on first launch so the 2-week planner
 * and Verzamelbox are immediately intuitive. Users can complete or clear them in 1 tap.
 */
export function createInitialState(now = new Date()) {
  const settings = { ...DEFAULT_SETTINGS };
  const cycle = getPlannerCycle(now, settings.resetMode);
  const today = cycle.todayKey;
  const tomorrow = toDateKey(addDays(today, 1));
  const nextWeekDay = cycle.week2[1] || toDateKey(addDays(today, 8));
  const ts = now.toISOString();

  const tasks = [
    {
      id: createId(),
      title: 'Druk op Stem en zeg: "Rond af water drinken"',
      dueDate: today,
      time: null,
      energy: 'quick',
      focusTop: true,
      completed: false,
      completedAt: null,
      createdAt: ts,
      movedFromReset: false,
      previousDate: null
    },
    {
      id: createId(),
      title: 'Water drinken',
      dueDate: today,
      time: null,
      energy: 'quick',
      focusTop: false,
      completed: false,
      completedAt: null,
      createdAt: ts,
      movedFromReset: false,
      previousDate: null
    },
    {
      id: createId(),
      title: 'Spullen klaarleggen voor morgen',
      dueDate: tomorrow,
      time: '20:00',
      energy: 'easy',
      focusTop: false,
      completed: false,
      completedAt: null,
      createdAt: ts,
      movedFromReset: false,
      previousDate: null
    },
    {
      id: createId(),
      title: 'Tandarts bellen voor controle',
      dueDate: nextWeekDay,
      time: '10:00',
      energy: 'focus',
      focusTop: false,
      completed: false,
      completedAt: null,
      createdAt: ts,
      movedFromReset: false,
      previousDate: null
    },
    {
      id: createId(),
      title: 'Boodschappenlijstje maken',
      dueDate: null,
      time: null,
      energy: 'quick',
      focusTop: false,
      completed: false,
      completedAt: null,
      createdAt: ts,
      movedFromReset: false,
      previousDate: null
    },
    {
      id: createId(),
      title: 'Kledingkast één plank opruimen',
      dueDate: null,
      time: null,
      energy: 'easy',
      focusTop: false,
      completed: false,
      completedAt: null,
      createdAt: ts,
      movedFromReset: false,
      previousDate: null
    }
  ];

  return {
    tasks,
    settings,
    lastCycleKey: cycle.cycleKey,
    lastResetSummary: null,
    stats: {
      totalCompleted: 0,
      weeklyCompleted: 0
    }
  };
}

/**
 * Checks if a new Sunday reset cycle has started.
 * When triggered (automatically on Sunday or manually via `force = true`):
 * - Any incomplete tasks scheduled BEFORE the new cycle's week1StartKey
 *   (or when `forceSweepCurrentWeek = true`, also open tasks from the current past days/week)
 *   are moved to the Verzamelbox (dueDate = null, movedFromReset = true).
 * - Completed tasks from before the new cycle are cleared from active days so the new week stays crisp.
 */
export function applySundayResetIfNeeded(state, now = new Date(), options = {}) {
  const { force = false, sweepAllScheduledBeforeNextWeek = false } = options;
  const cycle = getPlannerCycle(now, state.settings.resetMode);

  if (!force && state.lastCycleKey === cycle.cycleKey) {
    return { state, resetPerformed: false, movedCount: 0, clearedCompleted: 0, cycle };
  }

  // Determine cutoff date: anything scheduled strictly before cutoff gets swept
  const cutoffKey = sweepAllScheduledBeforeNextWeek
    ? cycle.week2[0]
    : cycle.week1StartKey;

  let movedCount = 0;
  let clearedCompleted = 0;
  const nextTasks = [];

  for (const task of state.tasks) {
    if (!task.dueDate) {
      // Already in Verzamelbox: keep open tasks, clear old completed box tasks on reset
      if (task.completed) {
        clearedCompleted += 1;
      } else {
        nextTasks.push(task);
      }
      continue;
    }

    if (task.dueDate < cutoffKey) {
      if (task.completed) {
        clearedCompleted += 1;
      } else {
        movedCount += 1;
        nextTasks.push({
          ...task,
          previousDate: task.dueDate,
          dueDate: null,
          focusTop: false,
          movedFromReset: true
        });
      }
    } else {
      nextTasks.push(task);
    }
  }

  const nextState = {
    ...state,
    tasks: nextTasks,
    lastCycleKey: cycle.cycleKey,
    lastResetSummary:
      movedCount > 0 || force
        ? {
            at: now.toISOString(),
            movedCount,
            clearedCompleted,
            cycleKey: cycle.cycleKey
          }
        : state.lastResetSummary,
    stats: {
      ...state.stats,
      weeklyCompleted: 0
    }
  };

  return {
    state: nextState,
    resetPerformed: true,
    movedCount,
    clearedCompleted,
    cycle
  };
}
