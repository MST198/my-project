import {
  addDays,
  buildICSExport,
  formatDayLabel,
  formatNextResetLabel,
  getISOWeekNumber,
  getPlannerCycle,
  toDateKey
} from './dateUtils.js';
import { parseVoiceCommand } from './voiceParser.js';
import {
  applySundayResetIfNeeded,
  createId,
  loadState,
  saveState
} from './storage.js';
import {
  playDoneChime,
  playPopSound,
  speakDutch,
  stopSpeaking
} from './audioFeedback.js';

const ENERGY_LABELS = {
  quick: '⚡ Snel (5m)',
  focus: '🎯 Focus',
  easy: '🪶 Rustig'
};

const PRAISE_PHRASES = [
  'Lekker bezig!',
  'Weer eentje klaar!',
  'Top gedaan!',
  'Heerlijk, afgevinkt!',
  'Stap voor stap vooruit!'
];

const uiState = {
  activeTab: 'today', // 'today' | 'planner' | 'box'
  plannerFilter: 'both', // 'both' | 'week1' | 'week2'
  showCompletedToday: false,
  triageActive: false,
  triageIndex: 0,
  assigningTaskId: null,
  selectedEnergy: '',
  voiceContinuous: false,
  isListening: false,
  bannerDismissed: false,
  undoSnapshot: null,
  toastTimer: null
};

let appState = loadState();
let recognition = null;
let lastTranscriptHandled = '';

// DOM refs
const mainContent = document.getElementById('mainContent');
const headerTitle = document.getElementById('headerTitle');
const headerSubtitle = document.getElementById('headerSubtitle');
const boxBadge = document.getElementById('boxBadge');
const resetBanner = document.getElementById('resetBanner');
const resetBannerTitle = document.getElementById('resetBannerTitle');
const resetBannerDesc = document.getElementById('resetBannerDesc');

const voiceModal = document.getElementById('voiceModal');
const btnMicOrb = document.getElementById('btnMicOrb');
const voiceStatusSub = document.getElementById('voiceStatusSub');
const voiceTranscriptText = document.getElementById('voiceTranscriptText');
const voiceResultArea = document.getElementById('voiceResultArea');
const chkContinuousVoice = document.getElementById('chkContinuousVoice');
const voiceTextForm = document.getElementById('voiceTextForm');
const voiceTextInput = document.getElementById('voiceTextInput');

const assignModal = document.getElementById('assignModal');
const assignTaskName = document.getElementById('assignTaskName');
const assignContent = document.getElementById('assignContent');

const addModal = document.getElementById('addModal');
const addTaskForm = document.getElementById('addTaskForm');
const inputTaskTitle = document.getElementById('inputTaskTitle');
const inputTaskDate = document.getElementById('inputTaskDate');
const inputTaskTime = document.getElementById('inputTaskTime');
const energyPicker = document.getElementById('energyPicker');

const settingsModal = document.getElementById('settingsModal');
const settingsContent = document.getElementById('settingsContent');

const toastEl = document.getElementById('toast');
const toastMsgEl = document.getElementById('toastMessage');
const toastUndoBtn = document.getElementById('toastUndo');
const confettiLayer = document.getElementById('confettiLayer');

function init() {
  registerServiceWorker();
  applyTheme();
  checkSundayReset(false);
  bindGlobalEvents();
  render();

  // Check periodically & on app foreground in case Sunday midnight/19:00 passes while open
  setInterval(() => {
    if (checkSundayReset(false)) render();
  }, 60_000);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && checkSundayReset(false)) {
      render();
    }
  });
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

function applyTheme() {
  const theme = appState.settings.theme || 'auto';
  if (theme === 'auto') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', theme);
  }
}

function commitState(nextState, saveSnapshot = true) {
  if (saveSnapshot) {
    uiState.undoSnapshot = JSON.stringify(appState);
  }
  appState = nextState;
  saveState(appState);
  render();
}

function checkSundayReset(force = false, sweepCurrentWeek = false) {
  const result = applySundayResetIfNeeded(appState, new Date(), {
    force,
    sweepAllScheduledBeforeNextWeek: sweepCurrentWeek
  });
  if (result.resetPerformed) {
    if (force) {
      uiState.undoSnapshot = JSON.stringify(appState);
    }
    appState = result.state;
    saveState(appState);
    if (result.movedCount > 0 || force) {
      uiState.bannerDismissed = false;
    }
    return true;
  }
  return false;
}

function getCycle() {
  return getPlannerCycle(new Date(), appState.settings.resetMode);
}

// ==========================================
// Task Mutations
// ==========================================

function addTask({ title, dueDate = null, time = null, energy = null }) {
  const cleanTitle = (title || '').trim();
  if (!cleanTitle) return null;

  const task = {
    id: createId(),
    title: cleanTitle,
    dueDate,
    time: time || null,
    energy: energy || null,
    focusTop: false,
    completed: false,
    completedAt: null,
    createdAt: new Date().toISOString(),
    movedFromReset: false,
    previousDate: null
  };

  commitState({
    ...appState,
    tasks: [task, ...appState.tasks]
  });
  playPopSound(appState.settings.soundEffects);
  return task;
}

function toggleTaskComplete(taskId, originElement = null) {
  const target = appState.tasks.find((t) => t.id === taskId);
  if (!target) return null;

  const becomingDone = !target.completed;
  const tasks = appState.tasks.map((t) =>
    t.id === taskId
      ? {
          ...t,
          completed: becomingDone,
          completedAt: becomingDone ? new Date().toISOString() : null
        }
      : t
  );

  const stats = {
    totalCompleted: Math.max(0, (appState.stats?.totalCompleted || 0) + (becomingDone ? 1 : -1)),
    weeklyCompleted: Math.max(0, (appState.stats?.weeklyCompleted || 0) + (becomingDone ? 1 : -1))
  };

  commitState({ ...appState, tasks, stats });

  if (becomingDone) {
    playDoneChime(appState.settings.soundEffects);
    spawnConfetti(originElement);
    const praise = PRAISE_PHRASES[Math.floor(Math.random() * PRAISE_PHRASES.length)];
    showToast(`✓ ${praise} "${target.title}"`, true);
  } else {
    showToast(`Heropend: "${target.title}"`, false);
  }

  return target;
}

function assignTaskDate(taskId, dueDate, timeUpdate = undefined) {
  const target = appState.tasks.find((t) => t.id === taskId);
  if (!target) return null;

  const tasks = appState.tasks.map((t) =>
    t.id === taskId
      ? {
          ...t,
          dueDate,
          time: timeUpdate !== undefined ? timeUpdate : t.time,
          movedFromReset: false
        }
      : t
  );

  commitState({ ...appState, tasks });
  playPopSound(appState.settings.soundEffects);

  const cycle = getCycle();
  const destLabel = dueDate
    ? formatDayLabel(dueDate, cycle.todayKey).relative || formatDayLabel(dueDate, cycle.todayKey).fullLabel
    : 'Verzamelbox';
  showToast(`📅 Verplaatst naar ${destLabel}`, true);
  return target;
}

function toggleFocusStar(taskId) {
  const tasks = appState.tasks.map((t) =>
    t.id === taskId ? { ...t, focusTop: !t.focusTop } : t
  );
  commitState({ ...appState, tasks }, false);
}

function deleteTask(taskId) {
  const target = appState.tasks.find((t) => t.id === taskId);
  if (!target) return;
  commitState({
    ...appState,
    tasks: appState.tasks.filter((t) => t.id !== taskId)
  });
  showToast(`Verwijderd: "${target.title}"`, true);
}

function undoLastAction() {
  if (!uiState.undoSnapshot) return;
  try {
    appState = JSON.parse(uiState.undoSnapshot);
    uiState.undoSnapshot = null;
    saveState(appState);
    hideToast();
    render();
  } catch {
    // Ignore invalid snapshot
  }
}

// ==========================================
// Rendering
// ==========================================

function render() {
  const cycle = getCycle();
  const todayInfo = formatDayLabel(cycle.todayKey, cycle.todayKey);
  const boxOpenCount = appState.tasks.filter((t) => !t.completed && !t.dueDate).length;

  // Header
  const titles = {
    today: 'Vandaag',
    planner: '2-Weken Planner',
    box: 'Verzamelbox'
  };
  headerTitle.textContent = titles[uiState.activeTab];

  if (uiState.activeTab === 'today') {
    headerSubtitle.textContent = `${todayInfo.fullLabel} • Reset: ${formatNextResetLabel(new Date(), appState.settings.resetMode)}`;
  } else if (uiState.activeTab === 'planner') {
    const w1 = getISOWeekNumber(cycle.week1[0]);
    const w2 = getISOWeekNumber(cycle.week2[0]);
    headerSubtitle.textContent = `Week ${w1} & ${w2} • Reset elke zondag`;
  } else {
    headerSubtitle.textContent = `${boxOpenCount} open ${boxOpenCount === 1 ? 'taak' : 'taken'} om te verdelen`;
  }

  // Badge on Verzamelbox tab
  if (boxOpenCount > 0) {
    boxBadge.textContent = String(boxOpenCount);
    boxBadge.classList.remove('hidden');
  } else {
    boxBadge.classList.add('hidden');
  }

  // Nav active state
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === uiState.activeTab);
  });

  // Sunday reset banner
  const summary = appState.lastResetSummary;
  if (summary && !uiState.bannerDismissed && boxOpenCount > 0) {
    resetBannerTitle.textContent = 'Zondag-reset uitgevoerd';
    resetBannerDesc.textContent =
      summary.movedCount > 0
        ? `${summary.movedCount} onafgeronde ${summary.movedCount === 1 ? 'taak staat' : 'taken staan'} klaar in je Verzamelbox.`
        : 'Je nieuwe 2-weken planner staat klaar!';
    resetBanner.classList.remove('hidden');
  } else {
    resetBanner.classList.add('hidden');
  }

  // Render active tab view
  if (uiState.activeTab === 'today') {
    renderTodayView(cycle);
  } else if (uiState.activeTab === 'planner') {
    renderPlannerView(cycle);
  } else {
    renderBoxView(cycle);
  }
}

function renderTodayView(cycle) {
  const todayTasks = appState.tasks.filter((t) => t.dueDate === cycle.todayKey);
  const openTasks = sortTasks(todayTasks.filter((t) => !t.completed));
  const doneTasks = todayTasks.filter((t) => t.completed);
  const totalCount = todayTasks.length;
  const doneCount = doneTasks.length;
  const pct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 0;

  const focusOnly = appState.settings.showFocusOnly;
  const starredOpen = openTasks.filter((t) => t.focusTop);
  const visibleOpen = focusOnly && starredOpen.length > 0 ? starredOpen : openTasks;

  let encouragement = 'Voeg iets kleins toe of spreek een taak in.';
  if (totalCount > 0 && openTasks.length === 0) {
    encouragement = 'Alles voor vandaag afgerond! Even ademhalen.';
  } else if (openTasks.length === 1) {
    encouragement = 'Nog maar 1 taak te gaan vandaag!';
  } else if (openTasks.length > 1) {
    encouragement = `Kies er één rustig uit — ${openTasks.length} open vandaag.`;
  }

  const boxCount = appState.tasks.filter((t) => !t.completed && !t.dueDate).length;

  mainContent.innerHTML = `
    <section class="focus-hero">
      <div class="focus-hero-top">
        <div>
          <span class="hero-kicker">ADHD Focus</span>
          <p class="hero-message">${escapeHtml(encouragement)}</p>
        </div>
        <div class="progress-ring-pill">${doneCount}/${totalCount} klaar</div>
      </div>
      <div class="progress-bar-track" aria-hidden="true">
        <div class="progress-bar-fill" style="width: ${pct}%"></div>
      </div>
      <div class="hero-controls">
        <button id="btnToggleFocusOnly" class="btn btn-sm ${focusOnly ? 'btn-accent' : 'btn-surface'}" type="button">
          ${focusOnly ? '⭐ Alleen Top Focus aan' : '⭐ Filter: Top Focus'}
        </button>
        ${
          boxCount > 0
            ? `<button id="btnJumpToBox" class="btn btn-sm btn-soft" type="button">📥 Verzamelbox (${boxCount})</button>`
            : ''
        }
      </div>
    </section>

    <form id="inlineTodayForm" class="inline-add-bar">
      <input id="inlineTodayInput" type="text" placeholder="+ Snel toevoegen voor vandaag..." autocomplete="off">
      <button class="btn btn-sm btn-primary" type="submit">Zet erop</button>
    </form>

    <section class="task-list" id="todayOpenList">
      ${
        visibleOpen.length > 0
          ? visibleOpen.map((task) => renderTaskCard(task, cycle)).join('')
          : `<div class="empty-state">
              <strong>${openTasks.length === 0 ? 'Vandaag is leeg & rustig ✨' : 'Geen taken met ⭐ Top Focus'}</strong>
              <span>${
                openTasks.length === 0
                  ? 'Druk op de groene Stem-knop onderin of plan iets vanuit je Verzamelbox.'
                  : 'Tik op het sterretje bij een taak om hem als Top Focus te markeren, of zet het filter uit.'
              }</span>
            </div>`
      }
    </section>

    ${
      doneTasks.length > 0
        ? `
      <div>
        <button id="btnToggleDoneToday" class="completed-toggle" type="button">
          <span>✓ Afgerond vandaag (${doneTasks.length})</span>
          <span>${uiState.showCompletedToday ? 'Verbergen' : 'Bekijken'}</span>
        </button>
        ${
          uiState.showCompletedToday
            ? `<div class="task-list" style="margin-top: 10px;">
                ${doneTasks.map((task) => renderTaskCard(task, cycle)).join('')}
              </div>`
            : ''
        }
      </div>
    `
        : ''
    }
  `;

  document.getElementById('btnToggleFocusOnly')?.addEventListener('click', () => {
    commitState(
      {
        ...appState,
        settings: { ...appState.settings, showFocusOnly: !appState.settings.showFocusOnly }
      },
      false
    );
  });

  document.getElementById('btnJumpToBox')?.addEventListener('click', () => {
    uiState.activeTab = 'box';
    render();
  });

  document.getElementById('inlineTodayForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('inlineTodayInput');
    if (inp && inp.value.trim()) {
      addTask({ title: inp.value.trim(), dueDate: cycle.todayKey });
    }
  });

  document.getElementById('btnToggleDoneToday')?.addEventListener('click', () => {
    uiState.showCompletedToday = !uiState.showCompletedToday;
    render();
  });

  bindTaskCardEvents(mainContent);
}

function renderPlannerView(cycle) {
  const w1Num = getISOWeekNumber(cycle.week1[0]);
  const w2Num = getISOWeekNumber(cycle.week2[0]);
  const showW1 = uiState.plannerFilter === 'both' || uiState.plannerFilter === 'week1';
  const showW2 = uiState.plannerFilter === 'both' || uiState.plannerFilter === 'week2';

  mainContent.innerHTML = `
    <div class="segmented" role="tablist" aria-label="Weekselectie">
      <button class="seg-btn ${uiState.plannerFilter === 'both' ? 'active' : ''}" data-filter="both" type="button">Beide weken</button>
      <button class="seg-btn ${uiState.plannerFilter === 'week1' ? 'active' : ''}" data-filter="week1" type="button">Deze week</button>
      <button class="seg-btn ${uiState.plannerFilter === 'week2' ? 'active' : ''}" data-filter="week2" type="button">Volgende week</button>
    </div>

    <div class="card" style="padding: 12px 14px; display:flex; align-items:center; justify-content:space-between; gap:10px;">
      <div style="font-size:0.86rem;">
        <strong>Zondag-reset:</strong>
        <span style="color:var(--text-muted);">${escapeHtml(formatNextResetLabel(new Date(), appState.settings.resetMode))}</span>
      </div>
      <button id="btnPlannerToBox" class="btn btn-sm btn-soft" type="button">
        📥 Box (${appState.tasks.filter((t) => !t.completed && !t.dueDate).length})
      </button>
    </div>

    ${showW1 ? renderWeekSection(`Deze week (week ${w1Num})`, cycle.week1, cycle) : ''}
    ${showW2 ? renderWeekSection(`Volgende week (week ${w2Num})`, cycle.week2, cycle) : ''}
  `;

  mainContent.querySelectorAll('.seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.plannerFilter = btn.dataset.filter;
      render();
    });
  });

  document.getElementById('btnPlannerToBox')?.addEventListener('click', () => {
    uiState.activeTab = 'box';
    render();
  });

  mainContent.querySelectorAll('[data-add-day]').forEach((btn) => {
    btn.addEventListener('click', () => openAddModal(btn.dataset.addDay));
  });

  mainContent.querySelectorAll('[data-check-id]').forEach((btn) => {
    btn.addEventListener('click', () => toggleTaskComplete(btn.dataset.checkId, btn));
  });

  mainContent.querySelectorAll('[data-assign-id]').forEach((btn) => {
    btn.addEventListener('click', () => openAssignModal(btn.dataset.assignId));
  });
}

function renderWeekSection(title, dayKeys, cycle) {
  const weekTasks = appState.tasks.filter((t) => dayKeys.includes(t.dueDate));
  const doneInWeek = weekTasks.filter((t) => t.completed).length;

  return `
    <section class="week-section">
      <div class="week-header">
        <h2 class="week-title">${escapeHtml(title)}</h2>
        <span class="week-badge">${doneInWeek}/${weekTasks.length} klaar</span>
      </div>
      ${dayKeys.map((dayKey) => renderDayCard(dayKey, cycle)).join('')}
    </section>
  `;
}

function renderDayCard(dayKey, cycle) {
  const info = formatDayLabel(dayKey, cycle.todayKey);
  const isToday = dayKey === cycle.todayKey;
  const isPast = dayKey < cycle.todayKey;
  const dayTasks = sortTasks(appState.tasks.filter((t) => t.dueDate === dayKey));

  return `
    <article class="day-card ${isToday ? 'is-today' : ''} ${isPast ? 'is-past' : ''}">
      <div class="day-card-header">
        <div class="day-label-group">
          <span class="day-name">${info.dayName}</span>
          <span class="day-date">${info.dateShort}</span>
          ${isToday ? '<span class="today-pill">Vandaag</span>' : ''}
          ${info.relative === 'Morgen' ? '<span class="meta-chip">Morgen</span>' : ''}
        </div>
        <button class="btn btn-sm btn-ghost" data-add-day="${dayKey}" type="button" aria-label="Taak toevoegen op ${info.fullLabel}">
          + Plan
        </button>
      </div>
      ${
        dayTasks.length > 0
          ? `<div class="day-tasks">
              ${dayTasks
                .map(
                  (t) => `
                <div class="day-task-row ${t.completed ? 'is-done' : ''}">
                  <button class="check-circle-sm" data-check-id="${t.id}" type="button" aria-label="Rond taak af">
                    ${t.completed ? '✓' : ''}
                  </button>
                  <span class="day-task-title">
                    ${t.time ? `<strong style="color:var(--primary);margin-right:4px;">${t.time}</strong>` : ''}
                    ${escapeHtml(t.title)}
                  </span>
                  <button class="mini-icon-btn" data-assign-id="${t.id}" type="button" title="Verplaats naar andere dag">📅</button>
                </div>
              `
                )
                .join('')}
            </div>`
          : `<p class="day-empty-hint">Vrij — tik + Plan of wijs toe vanuit Verzamelbox</p>`
      }
    </article>
  `;
}

function renderBoxView(cycle) {
  const boxOpen = appState.tasks.filter((t) => !t.completed && !t.dueDate);
  const boxDone = appState.tasks.filter((t) => t.completed && !t.dueDate);
  const tomorrowKey = toDateKey(addDays(cycle.todayKey, 1));

  // Clamp triage index safely
  if (boxOpen.length === 0) {
    uiState.triageActive = false;
    uiState.triageIndex = 0;
  } else if (uiState.triageIndex >= boxOpen.length) {
    uiState.triageIndex = 0;
  }

  const triageTask = uiState.triageActive ? boxOpen[uiState.triageIndex] : null;
  const quickDays = cycle.allDays
    .filter((d) => d >= cycle.todayKey)
    .slice(0, 6);

  mainContent.innerHTML = `
    <form id="inlineBoxForm" class="inline-add-bar">
      <input id="inlineBoxInput" type="text" placeholder="+ Snel dumpen in Verzamelbox..." autocomplete="off">
      <button class="btn btn-sm btn-primary" type="submit">Bewaar</button>
    </form>

    ${
      boxOpen.length > 0
        ? `
      <div class="card" style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
        <div>
          <strong>${uiState.triageActive ? 'Verdeel-modus actief' : 'Makkelijk verdelen zonder stress'}</strong>
          <p style="margin:2px 0 0;font-size:0.84rem;color:var(--text-muted);">
            ${
              uiState.triageActive
                ? `Taak ${uiState.triageIndex + 1} van ${boxOpen.length} — kies direct een dag`
                : 'Bekijk 1 taak tegelijk en tik direct op een dag.'
            }
          </p>
        </div>
        <button id="btnToggleTriage" class="btn btn-sm ${uiState.triageActive ? 'btn-surface' : 'btn-accent'}" type="button">
          ${uiState.triageActive ? 'Sluiten' : '✨ Verdeel 1-voor-1'}
        </button>
      </div>
    `
        : ''
    }

    ${
      triageTask
        ? `
      <section class="triage-card">
        <div>
          <span class="hero-kicker">Wat doen we met deze taak?</span>
          <h3 class="triage-task-title">${escapeHtml(triageTask.title)}</h3>
          ${triageTask.movedFromReset ? '<span class="meta-chip reset-tag" style="display:inline-block;margin-top:6px;">Van zondag-reset</span>' : ''}
        </div>
        <div class="triage-grid">
          ${quickDays
            .map((dKey) => {
              const info = formatDayLabel(dKey, cycle.todayKey);
              return `
                <button class="assign-day-btn" data-triage-day="${dKey}" type="button">
                  <strong>${info.relative || info.dayName}</strong>
                  <span>${info.compactLabel}</span>
                </button>
              `;
            })
            .join('')}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="btnTriagePickAny" class="btn btn-sm btn-soft" type="button">📅 Andere dag (2 weken)</button>
          <button id="btnTriageSkip" class="btn btn-sm btn-surface" type="button">Laat in box →</button>
          <button id="btnTriageDone" class="btn btn-sm btn-primary" type="button">✓ Al klaar</button>
        </div>
      </section>
    `
        : ''
    }

    <section class="task-list">
      ${
        boxOpen.length > 0
          ? boxOpen
              .map(
                (task) => `
              <article class="task-card">
                <button class="check-circle" data-check-id="${task.id}" type="button" aria-label="Taak afronden"></button>
                <div class="task-body">
                  <div class="task-title">${escapeHtml(task.title)}</div>
                  <div class="task-meta">
                    ${task.movedFromReset ? '<span class="meta-chip reset-tag">🌅 Van zondag-reset</span>' : ''}
                    ${task.energy ? `<span class="meta-chip">${ENERGY_LABELS[task.energy] || ''}</span>` : ''}
                  </div>
                  <div class="box-quick-assign">
                    <button class="chip-action primary" data-quick-assign="${task.id}" data-day="${cycle.todayKey}" type="button">Vandaag</button>
                    <button class="chip-action" data-quick-assign="${task.id}" data-day="${tomorrowKey}" type="button">Morgen</button>
                    <button class="chip-action" data-assign-id="${task.id}" type="button">📅 Kies dag...</button>
                  </div>
                </div>
                <div class="task-actions">
                  <button class="mini-icon-btn" data-delete-id="${task.id}" type="button" title="Verwijder" aria-label="Verwijder taak">🗑️</button>
                </div>
              </article>
            `
              )
              .join('')
          : `<div class="empty-state">
              <strong>Verzamelbox is helemaal leeg! 🎉</strong>
              <span>Spreek ideeën of losse klusjes in via Stem, of wacht tot de zondag-reset open taken netjes hier verzamelt.</span>
            </div>`
      }
    </section>

    ${
      boxDone.length > 0
        ? `<p style="font-size:0.84rem;color:var(--text-muted);text-align:center;">
            +${boxDone.length} afgeronde ${boxDone.length === 1 ? 'taak' : 'taken'} in de box (worden bij zondag-reset automatisch opgeruimd)
          </p>`
        : ''
    }
  `;

  document.getElementById('inlineBoxForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const inp = document.getElementById('inlineBoxInput');
    if (inp && inp.value.trim()) {
      addTask({ title: inp.value.trim(), dueDate: null });
    }
  });

  document.getElementById('btnToggleTriage')?.addEventListener('click', () => {
    uiState.triageActive = !uiState.triageActive;
    render();
  });

  if (triageTask) {
    mainContent.querySelectorAll('[data-triage-day]').forEach((btn) => {
      btn.addEventListener('click', () => {
        assignTaskDate(triageTask.id, btn.dataset.triageDay);
      });
    });
    document.getElementById('btnTriagePickAny')?.addEventListener('click', () => {
      openAssignModal(triageTask.id);
    });
    document.getElementById('btnTriageSkip')?.addEventListener('click', () => {
      uiState.triageIndex = (uiState.triageIndex + 1) % boxOpen.length;
      render();
    });
    document.getElementById('btnTriageDone')?.addEventListener('click', (e) => {
      toggleTaskComplete(triageTask.id, e.currentTarget);
    });
  }

  mainContent.querySelectorAll('[data-quick-assign]').forEach((btn) => {
    btn.addEventListener('click', () => {
      assignTaskDate(btn.dataset.quickAssign, btn.dataset.day);
    });
  });

  bindTaskCardEvents(mainContent);
}

function renderTaskCard(task, cycle) {
  return `
    <article class="task-card ${task.focusTop && !task.completed ? 'is-top' : ''} ${task.completed ? 'is-done' : ''}">
      <button class="check-circle" data-check-id="${task.id}" type="button" aria-label="${task.completed ? 'Heropen taak' : 'Rond taak af'}">
        ${task.completed ? '✓' : ''}
      </button>
      <div class="task-body">
        <div class="task-title">${escapeHtml(task.title)}</div>
        ${
          task.time || task.energy || task.movedFromReset
            ? `<div class="task-meta">
                ${task.time ? `<span class="meta-chip time">🕒 ${task.time}</span>` : ''}
                ${task.energy ? `<span class="meta-chip">${ENERGY_LABELS[task.energy]}</span>` : ''}
                ${task.movedFromReset ? '<span class="meta-chip reset-tag">Van vorige week</span>' : ''}
              </div>`
            : ''
        }
      </div>
      <div class="task-actions">
        ${
          !task.completed
            ? `<button class="mini-icon-btn ${task.focusTop ? 'starred' : ''}" data-star-id="${task.id}" type="button" title="Top Focus" aria-label="Markeer als Top Focus">
                ${task.focusTop ? '★' : '☆'}
              </button>`
            : ''
        }
        <button class="mini-icon-btn" data-assign-id="${task.id}" type="button" title="Verplaats naar dag" aria-label="Verplaats naar dag">📅</button>
        <button class="mini-icon-btn" data-delete-id="${task.id}" type="button" title="Verwijder" aria-label="Verwijder taak">🗑️</button>
      </div>
    </article>
  `;
}

function bindTaskCardEvents(container) {
  container.querySelectorAll('[data-check-id]').forEach((btn) => {
    btn.addEventListener('click', () => toggleTaskComplete(btn.dataset.checkId, btn));
  });
  container.querySelectorAll('[data-star-id]').forEach((btn) => {
    btn.addEventListener('click', () => toggleFocusStar(btn.dataset.starId));
  });
  container.querySelectorAll('[data-assign-id]').forEach((btn) => {
    btn.addEventListener('click', () => openAssignModal(btn.dataset.assignId));
  });
  container.querySelectorAll('[data-delete-id]').forEach((btn) => {
    btn.addEventListener('click', () => deleteTask(btn.dataset.deleteId));
  });
}

function sortTasks(list) {
  return [...list].sort((a, b) => {
    if (a.completed !== b.completed) return a.completed ? 1 : -1;
    if (a.focusTop !== b.focusTop) return a.focusTop ? -1 : 1;
    if (a.time && b.time) return a.time.localeCompare(b.time);
    if (a.time && !b.time) return -1;
    if (!a.time && b.time) return 1;
    return 0;
  });
}

// ==========================================
// Modals: Assign Day, Quick Add, Settings
// ==========================================

function openAssignModal(taskId) {
  const task = appState.tasks.find((t) => t.id === taskId);
  if (!task) return;
  uiState.assigningTaskId = taskId;
  assignTaskName.textContent = task.title;

  const cycle = getCycle();
  const w1 = getISOWeekNumber(cycle.week1[0]);
  const w2 = getISOWeekNumber(cycle.week2[0]);

  const renderGrid = (days) =>
    days
      .map((dKey) => {
        const info = formatDayLabel(dKey, cycle.todayKey);
        const count = appState.tasks.filter((t) => !t.completed && t.dueDate === dKey).length;
        const isCurrent = task.dueDate === dKey;
        return `
          <button class="assign-day-btn ${isCurrent ? 'is-current' : ''}" data-pick-day="${dKey}" type="button">
            <strong>${info.relative ? `${info.relative} (${info.shortDay})` : info.dayName}</strong>
            <span>${info.dateShort} • ${count} ${count === 1 ? 'taak' : 'taken'}</span>
          </button>
        `;
      })
      .join('');

  assignContent.innerHTML = `
    <button class="btn btn-soft btn-block" data-pick-day="" type="button" style="margin-bottom:8px;">
      📥 Zet in Verzamelbox (later verdelen)
    </button>
    <p class="assign-section-title">Deze week (week ${w1})</p>
    <div class="assign-day-grid">${renderGrid(cycle.week1)}</div>
    <p class="assign-section-title">Volgende week (week ${w2})</p>
    <div class="assign-day-grid">${renderGrid(cycle.week2)}</div>
  `;

  assignContent.querySelectorAll('[data-pick-day]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetDay = btn.dataset.pickDay || null;
      assignTaskDate(taskId, targetDay);
      closeAssignModal();
    });
  });

  assignModal.classList.remove('hidden');
}

function closeAssignModal() {
  assignModal.classList.add('hidden');
  uiState.assigningTaskId = null;
}

function openAddModal(prefillDate = null) {
  const cycle = getCycle();
  const defaultDate = prefillDate !== null ? prefillDate : uiState.activeTab === 'box' ? '' : cycle.todayKey;

  const options = [
    `<option value="">📥 Verzamelbox (nog geen dag)</option>`,
    ...cycle.allDays.map((dKey) => {
      const info = formatDayLabel(dKey, cycle.todayKey);
      const label = info.relative ? `${info.relative} — ${info.fullLabel}` : info.fullLabel;
      return `<option value="${dKey}">${label}</option>`;
    })
  ];
  inputTaskDate.innerHTML = options.join('');
  inputTaskDate.value = defaultDate;
  inputTaskTitle.value = '';
  inputTaskTime.value = '';
  uiState.selectedEnergy = '';
  energyPicker.querySelectorAll('.energy-pill').forEach((p) => {
    p.classList.toggle('active', p.dataset.energy === '');
  });

  addModal.classList.remove('hidden');
  setTimeout(() => inputTaskTitle.focus(), 80);
}

function closeAddModal() {
  addModal.classList.add('hidden');
}

function openSettingsModal() {
  const s = appState.settings;
  const openScheduledCount = appState.tasks.filter((t) => !t.completed && t.dueDate).length;

  settingsContent.innerHTML = `
    <div class="setting-group">
      <div class="setting-row">
        <div>
          <strong>Zondag-reset moment</strong>
          <p>Elke zondag reset de 2-weken planner en schuiven open taken naar je Verzamelbox.</p>
        </div>
      </div>
      <select id="selResetMode" class="text-input">
        <option value="sunday-morning" ${s.resetMode === 'sunday-morning' ? 'selected' : ''}>
          Zondagochtend 00:00 (weken Zo t/m Za)
        </option>
        <option value="sunday-evening" ${s.resetMode === 'sunday-evening' ? 'selected' : ''}>
          Zondagavond 19:00 (weken Ma t/m Zo)
        </option>
      </select>
      <button id="btnRunResetNow" class="btn btn-soft" type="button">
        🔄 Test / Voer Zondag-reset nu uit (${openScheduledCount} geplande taken → Box)
      </button>
    </div>

    <div class="setting-group">
      <label class="setting-row" style="cursor:pointer;">
        <div>
          <strong>Spraak-terugkoppeling</strong>
          <p>App bevestigt hardop in het Nederlands in Stem-modus</p>
        </div>
        <input id="chkVoiceReply" type="checkbox" ${s.voiceReply ? 'checked' : ''} style="width:20px;height:20px;accent-color:var(--primary);">
      </label>

      <label class="setting-row" style="cursor:pointer;">
        <div>
          <strong>Geluidjes bij afronden</strong>
          <p>Zacht dopamine-belletje als je een taak afvinkt</p>
        </div>
        <input id="chkSoundEffects" type="checkbox" ${s.soundEffects ? 'checked' : ''} style="width:20px;height:20px;accent-color:var(--primary);">
      </label>

      <div class="setting-row">
        <div>
          <strong>Thema</strong>
          <p>Kies rustig licht, donker of automatisch</p>
        </div>
        <select id="selTheme" class="text-input" style="width:auto;">
          <option value="auto" ${s.theme === 'auto' ? 'selected' : ''}>Automatisch</option>
          <option value="light" ${s.theme === 'light' ? 'selected' : ''}>Licht</option>
          <option value="dark" ${s.theme === 'dark' ? 'selected' : ''}>Donker</option>
        </select>
      </div>
    </div>

    <div class="setting-group">
      <div>
        <strong>📱 Zet op je iPhone beginscherm</strong>
        <p style="margin:4px 0 0;font-size:0.84rem;color:var(--text-muted);">
          Open deze app in Safari op je iPhone → tik onderin op <strong>Deel</strong> (vierkantje met pijl omhoog) → kies <strong>Zet op beginscherm</strong>. Dan voelt het als een echte iPhone-app!
        </p>
      </div>
    </div>

    <div class="setting-group">
      <strong>Backup & Apple Agenda</strong>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button id="btnExportICS" class="btn btn-sm btn-surface" type="button">📅 Exporteer naar Apple Agenda (.ics)</button>
        <button id="btnExportJSON" class="btn btn-sm btn-surface" type="button">💾 Backup (.json)</button>
      </div>
    </div>
  `;

  document.getElementById('selResetMode')?.addEventListener('change', (e) => {
    commitState(
      { ...appState, settings: { ...appState.settings, resetMode: e.target.value } },
      false
    );
    checkSundayReset(false);
    render();
  });

  document.getElementById('btnRunResetNow')?.addEventListener('click', () => {
    const didReset = checkSundayReset(true, true);
    if (didReset) {
      closeSettingsModal();
      uiState.activeTab = 'box';
      render();
      showToast('🔄 Zondag-reset uitgevoerd! Open taken staan in je Verzamelbox.', true);
    }
  });

  document.getElementById('chkVoiceReply')?.addEventListener('change', (e) => {
    commitState(
      { ...appState, settings: { ...appState.settings, voiceReply: e.target.checked } },
      false
    );
  });

  document.getElementById('chkSoundEffects')?.addEventListener('change', (e) => {
    commitState(
      { ...appState, settings: { ...appState.settings, soundEffects: e.target.checked } },
      false
    );
  });

  document.getElementById('selTheme')?.addEventListener('change', (e) => {
    commitState(
      { ...appState, settings: { ...appState.settings, theme: e.target.value } },
      false
    );
    applyTheme();
  });

  document.getElementById('btnExportICS')?.addEventListener('click', () => {
    const ics = buildICSExport(appState.tasks);
    downloadFile('focusflow-taken.ics', ics, 'text/calendar;charset=utf-8');
  });

  document.getElementById('btnExportJSON')?.addEventListener('click', () => {
    downloadFile('focusflow-backup.json', JSON.stringify(appState, null, 2), 'application/json');
  });

  settingsModal.classList.remove('hidden');
}

function closeSettingsModal() {
  settingsModal.classList.add('hidden');
}

// ==========================================
// Voice Mode (Stem-modus)
// ==========================================

function openVoiceModal() {
  voiceResultArea.classList.add('hidden');
  voiceResultArea.innerHTML = '';
  voiceTranscriptText.textContent = 'Tik op de microfoon en zeg wat je wilt doen...';
  voiceTranscriptText.classList.add('voice-transcript-placeholder');
  voiceModal.classList.remove('hidden');
  startListening();
}

function closeVoiceModal() {
  stopListening();
  stopSpeaking();
  voiceModal.classList.add('hidden');
}

function startListening() {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    voiceStatusSub.textContent =
      'Spraakherkenning wordt hier niet ondersteund — gebruik het typveld hieronder.';
    btnMicOrb.classList.remove('listening');
    uiState.isListening = false;
    return;
  }

  stopListening();
  lastTranscriptHandled = '';

  recognition = new SpeechRec();
  recognition.lang = 'nl-NL';
  recognition.interimResults = true;
  recognition.continuous = false;
  recognition.maxAlternatives = 1;

  recognition.onstart = () => {
    uiState.isListening = true;
    btnMicOrb.classList.add('listening');
    voiceStatusSub.textContent = 'Ik luister... spreek rustig in het Nederlands';
    voiceTranscriptText.textContent = 'Aan het luisteren...';
    voiceTranscriptText.classList.add('voice-transcript-placeholder');
  };

  recognition.onresult = (event) => {
    let interim = '';
    let finalStr = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      const res = event.results[i];
      if (res.isFinal) {
        finalStr += res[0].transcript;
      } else {
        interim += res[0].transcript;
      }
    }

    const display = (finalStr || interim).trim();
    if (display) {
      voiceTranscriptText.textContent = `“${display}”`;
      voiceTranscriptText.classList.remove('voice-transcript-placeholder');
    }

    if (finalStr.trim() && finalStr.trim() !== lastTranscriptHandled) {
      lastTranscriptHandled = finalStr.trim();
      handleVoiceCommand(finalStr.trim(), true);
    }
  };

  recognition.onerror = (event) => {
    uiState.isListening = false;
    btnMicOrb.classList.remove('listening');
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
      voiceStatusSub.textContent =
        'Microfoontoegang geweigerd. Sta microfoon toe in Safari-instellingen of typ hieronder.';
    } else if (event.error === 'no-speech') {
      voiceStatusSub.textContent = 'Niets gehoord. Tik op de microfoon om opnieuw te proberen.';
    } else {
      voiceStatusSub.textContent = 'Tik op de microfoon om te spreken.';
    }
  };

  recognition.onend = () => {
    uiState.isListening = false;
    btnMicOrb.classList.remove('listening');
    if (!lastTranscriptHandled) {
      voiceStatusSub.textContent = 'Tik op de microfoon om te spreken';
    }
  };

  try {
    recognition.start();
  } catch {
    uiState.isListening = false;
    btnMicOrb.classList.remove('listening');
  }
}

function stopListening() {
  if (recognition) {
    try {
      recognition.onend = null;
      recognition.stop();
    } catch {
      // Ignore
    }
    recognition = null;
  }
  uiState.isListening = false;
  btnMicOrb.classList.remove('listening');
}

async function handleVoiceCommand(rawText, fromMic = false) {
  if (fromMic) stopListening();

  const cycle = getCycle();
  const defaultDate = uiState.activeTab === 'today' ? cycle.todayKey : null;
  const parsed = parseVoiceCommand(rawText, {
    tasks: appState.tasks,
    cycle,
    defaultDate
  });

  voiceTranscriptText.textContent = `“${rawText}”`;
  voiceTranscriptText.classList.remove('voice-transcript-placeholder');

  let spokenMessage = '';

  if (parsed.type === 'read_today') {
    const openToday = sortTasks(
      appState.tasks.filter((t) => !t.completed && t.dueDate === cycle.todayKey)
    );
    if (openToday.length === 0) {
      spokenMessage = 'Je hebt vandaag geen open taken meer. Lekker rustig!';
      showVoiceFeedback(
        `<strong>Vandaag is leeg ✨</strong><p style="margin:4px 0 0;">Geen open taken meer voor vandaag.</p>`
      );
    } else {
      const names = openToday.map((t) => t.title);
      spokenMessage = `Je hebt vandaag ${openToday.length} ${openToday.length === 1 ? 'taak' : 'taken'}: ${names.join(', ')}. Zeg rond af gevolgd door de taak om af te vinken.`;
      showVoiceFeedback(
        `<strong>Open vandaag (${openToday.length}):</strong>
        <ul style="margin:6px 0 0;padding-left:18px;">
          ${openToday.map((t) => `<li>${escapeHtml(t.title)}</li>`).join('')}
        </ul>
        <p style="margin:8px 0 0;font-size:0.82rem;color:var(--text-muted);">Zeg bijv. “Rond af ${escapeHtml(openToday[0].title)}”</p>`
      );
    }
  } else if (parsed.type === 'read_box') {
    const openBox = appState.tasks.filter((t) => !t.completed && !t.dueDate);
    if (openBox.length === 0) {
      spokenMessage = 'Je verzamelbox is helemaal leeg.';
      showVoiceFeedback('<strong>Verzamelbox is leeg</strong>');
    } else {
      spokenMessage = `In je verzamelbox zitten ${openBox.length} taken: ${openBox.slice(0, 5).map((t) => t.title).join(', ')}.`;
      showVoiceFeedback(
        `<strong>In de Verzamelbox (${openBox.length}):</strong>
        <ul style="margin:6px 0 0;padding-left:18px;">
          ${openBox.slice(0, 6).map((t) => `<li>${escapeHtml(t.title)}</li>`).join('')}
        </ul>`
      );
    }
  } else if (parsed.type === 'complete') {
    if (parsed.match) {
      toggleTaskComplete(parsed.match.id, btnMicOrb);
      spokenMessage = `Afgerond: ${parsed.match.title}. Lekker bezig!`;
      showVoiceFeedback(
        `<strong>✅ Afgerond: ${escapeHtml(parsed.match.title)}</strong>
        <div style="margin-top:8px;">
          <button id="btnVoiceUndo" class="btn btn-sm btn-surface" type="button">↩️ Ongedaan maken</button>
        </div>`
      );
      document.getElementById('btnVoiceUndo')?.addEventListener('click', () => {
        undoLastAction();
        showVoiceFeedback('<strong>↩️ Taak weer heropend</strong>');
      });
    } else if (parsed.candidates.length > 0) {
      spokenMessage = `Welke taak wil je afronden? Tik hem aan.`;
      showVoiceFeedback(
        `<strong>Bedoel je een van deze?</strong>
        <div class="chip-row" style="margin-top:8px;">
          ${parsed.candidates
            .map(
              (c) =>
                `<button class="chip-action primary" data-voice-complete="${c.id}" type="button">✓ ${escapeHtml(c.title)}</button>`
            )
            .join('')}
        </div>`
      );
      voiceResultArea.querySelectorAll('[data-voice-complete]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const done = toggleTaskComplete(btn.dataset.voiceComplete, btn);
          if (done) {
            showVoiceFeedback(`<strong>✅ Afgerond: ${escapeHtml(done.title)}</strong>`);
          }
        });
      });
    } else {
      spokenMessage = `Ik vond geen open taak die lijkt op ${parsed.query}.`;
      showVoiceFeedback(
        `<strong>Geen open taak gevonden voor “${escapeHtml(parsed.query)}”</strong>
        <p style="margin:4px 0 0;font-size:0.84rem;">Zeg “Wat staat er vandaag?” om je lijst te horen.</p>`
      );
    }
  } else if (parsed.type === 'move') {
    if (parsed.match) {
      assignTaskDate(parsed.match.id, parsed.dueDate, parsed.time);
      const destLabel = parsed.dueDate
        ? formatDayLabel(parsed.dueDate, cycle.todayKey).relative ||
          formatDayLabel(parsed.dueDate, cycle.todayKey).fullLabel
        : 'de Verzamelbox';
      spokenMessage = `Verplaatst: ${parsed.match.title} staat nu op ${destLabel}.`;
      showVoiceFeedback(
        `<strong>📅 Verplaatst naar ${escapeHtml(destLabel)}</strong>
        <p style="margin:4px 0 0;">${escapeHtml(parsed.match.title)}</p>`
      );
    } else {
      spokenMessage = 'Ik kon die taak niet vinden om te verplaatsen.';
      showVoiceFeedback('<strong>Taak niet gevonden om te verplaatsen</strong>');
    }
  } else if (parsed.type === 'add') {
    const created = parsed.items.map((item) => addTask(item)).filter(Boolean);
    if (created.length === 1) {
      const t = created[0];
      const destLabel = t.dueDate
        ? formatDayLabel(t.dueDate, cycle.todayKey).relative ||
          formatDayLabel(t.dueDate, cycle.todayKey).fullLabel
        : 'de Verzamelbox';
      const timeNote = t.time ? ` om ${t.time}` : '';
      spokenMessage = `Toegevoegd aan ${destLabel}${timeNote}: ${t.title}.`;
      showVoiceFeedback(
        `<strong>➕ Ingepland op ${escapeHtml(destLabel)}${escapeHtml(timeNote)}</strong>
        <p style="margin:4px 0 0;">${escapeHtml(t.title)}</p>
        <div style="margin-top:8px;">
          <button id="btnVoiceUndo" class="btn btn-sm btn-surface" type="button">↩️ Ongedaan maken</button>
        </div>`
      );
      document.getElementById('btnVoiceUndo')?.addEventListener('click', () => {
        undoLastAction();
        showVoiceFeedback('<strong>↩️ Toevoegen ongedaan gemaakt</strong>');
      });
    } else if (created.length > 1) {
      spokenMessage = `${created.length} taken toegevoegd.`;
      showVoiceFeedback(
        `<strong>➕ ${created.length} taken toegevoegd:</strong>
        <ul style="margin:6px 0 0;padding-left:18px;">
          ${created.map((t) => `<li>${escapeHtml(t.title)}</li>`).join('')}
        </ul>`
      );
    }
  } else {
    spokenMessage = 'Ik begreep het niet helemaal. Probeer het nog eens.';
    showVoiceFeedback('<strong>Niet herkend — probeer een korte zin zoals “Morgen boodschappen doen”.</strong>');
  }

  voiceStatusSub.textContent = 'Klaar! Tik op de microfoon voor nog een commando';

  if (spokenMessage && appState.settings.voiceReply) {
    await speakDutch(spokenMessage, true);
  }

  // Optional continuous conversation mode
  if (
    uiState.voiceContinuous &&
    !voiceModal.classList.contains('hidden') &&
    (window.SpeechRecognition || window.webkitSpeechRecognition)
  ) {
    startListening();
  }
}

function showVoiceFeedback(html) {
  voiceResultArea.innerHTML = html;
  voiceResultArea.classList.remove('hidden');
}

// ==========================================
// Toast, Confetti & Helpers
// ==========================================

function showToast(msg, canUndo = false) {
  toastMsgEl.textContent = msg;
  toastUndoBtn.classList.toggle('hidden', !canUndo || !uiState.undoSnapshot);
  toastEl.classList.remove('hidden');

  if (uiState.toastTimer) clearTimeout(uiState.toastTimer);
  uiState.toastTimer = setTimeout(hideToast, 4500);
}

function hideToast() {
  toastEl.classList.add('hidden');
}

function spawnConfetti(originEl) {
  const rect = originEl?.getBoundingClientRect
    ? originEl.getBoundingClientRect()
    : { left: window.innerWidth / 2, top: window.innerHeight / 2, width: 0, height: 0 };

  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const colors = ['#2E6F5E', '#E28743', '#4BB883', '#F2C14E', '#5B8FB9'];

  for (let i = 0; i < 14; i++) {
    const dot = document.createElement('span');
    dot.className = 'confetti-dot';
    const angle = (Math.PI * 2 * i) / 14 + (Math.random() - 0.5) * 0.4;
    const dist = 36 + Math.random() * 58;
    dot.style.left = `${cx}px`;
    dot.style.top = `${cy}px`;
    dot.style.background = colors[i % colors.length];
    dot.style.setProperty('--dx', `${Math.cos(angle) * dist}px`);
    dot.style.setProperty('--dy', `${Math.sin(angle) * dist - 14}px`);
    confettiLayer.appendChild(dot);
    setTimeout(() => dot.remove(), 800);
  }
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ==========================================
// Global Event Bindings
// ==========================================

function bindGlobalEvents() {
  // Bottom tabs
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      uiState.activeTab = btn.dataset.tab;
      render();
    });
  });

  // Reset banner
  document.getElementById('btnBannerTriage')?.addEventListener('click', () => {
    uiState.activeTab = 'box';
    uiState.triageActive = true;
    uiState.triageIndex = 0;
    uiState.bannerDismissed = true;
    render();
  });

  document.getElementById('btnDismissResetBanner')?.addEventListener('click', () => {
    uiState.bannerDismissed = true;
    render();
  });

  // Toast undo
  toastUndoBtn.addEventListener('click', undoLastAction);

  // Voice modal
  document.getElementById('btnVoiceNav')?.addEventListener('click', openVoiceModal);
  document.getElementById('btnCloseVoice')?.addEventListener('click', closeVoiceModal);
  btnMicOrb.addEventListener('click', () => {
    if (uiState.isListening) stopListening();
    else startListening();
  });

  chkContinuousVoice.addEventListener('change', (e) => {
    uiState.voiceContinuous = e.target.checked;
  });

  voiceTextForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = voiceTextInput.value.trim();
    if (!val) return;
    voiceTextInput.value = '';
    handleVoiceCommand(val, false);
  });

  document.querySelectorAll('.example-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      handleVoiceCommand(chip.dataset.cmd, false);
    });
  });

  // Quick Add modal
  document.getElementById('btnOpenQuickAdd')?.addEventListener('click', () => openAddModal(null));
  document.getElementById('btnCloseAdd')?.addEventListener('click', closeAddModal);
  energyPicker.querySelectorAll('.energy-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      uiState.selectedEnergy = pill.dataset.energy;
      energyPicker.querySelectorAll('.energy-pill').forEach((p) => {
        p.classList.toggle('active', p === pill);
      });
    });
  });

  addTaskForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = inputTaskTitle.value.trim();
    if (!title) return;
    addTask({
      title,
      dueDate: inputTaskDate.value || null,
      time: inputTaskTime.value || null,
      energy: uiState.selectedEnergy || null
    });
    closeAddModal();
  });

  // Assign & Settings modals
  document.getElementById('btnCloseAssign')?.addEventListener('click', closeAssignModal);
  document.getElementById('btnOpenSettings')?.addEventListener('click', openSettingsModal);
  document.getElementById('btnCloseSettings')?.addEventListener('click', closeSettingsModal);

  // Backdrop tap-to-close
  [voiceModal, assignModal, addModal, settingsModal].forEach((modal) => {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) {
        if (modal === voiceModal) closeVoiceModal();
        else if (modal === assignModal) closeAssignModal();
        else if (modal === addModal) closeAddModal();
        else if (modal === settingsModal) closeSettingsModal();
      }
    });
  });
}

init();
