import { addDays, toDateKey, parseDateKey, capitalize } from './dateUtils.js';

const WEEKDAYS = {
  zondag: 0, zo: 0,
  maandag: 1, ma: 1,
  dinsdag: 2, di: 2,
  woensdag: 3, wo: 3,
  donderdag: 4, do: 4,
  vrijdag: 5, vr: 5,
  zaterdag: 6, za: 6
};

const STOPWORDS = new Set([
  'de', 'het', 'een', 'en', 'op', 'in', 'naar', 'voor', 'met', 'van',
  'ik', 'heb', 'ben', 'is', 'nog', 'even', 'graag', 'deze', 'die', 'dat',
  'taak', 'taken', 'af', 'klaar', 'gedaan', 'mijn', 'alsjeblieft', 'aub'
]);

/**
 * Parse a Dutch spoken command into structured action(s).
 * Returns:
 * - { type: 'read_today' }
 * - { type: 'read_box' }
 * - { type: 'complete', query: string, match: Task | null, candidates: Task[] }
 * - { type: 'move', query: string, match: Task | null, dueDate: string | null, time: string | null }
 * - { type: 'add', items: Array<{ title, dueDate, time, energy }> }
 * - { type: 'unknown', raw: string }
 */
export function parseVoiceCommand(rawInput, context) {
  const raw = (rawInput || '').trim();
  if (!raw) return { type: 'unknown', raw: '' };

  const normalized = normalizeSpeech(raw);
  const { tasks = [], cycle, defaultDate = null } = context;
  const openTasks = tasks.filter((t) => !t.completed);

  // 1. Read-back commands
  if (
    /^(wat staat er( vandaag)?|lees( mijn)? taken( voor)?|wat moet ik( vandaag)? doen|overzicht( vandaag)?|welke taken)/.test(
      normalized
    )
  ) {
    if (/(verzamelbox|inbox|box)/.test(normalized)) {
      return { type: 'read_box' };
    }
    return { type: 'read_today' };
  }

  if (/^(wat zit er in (de )?(verzamelbox|inbox)|lees (de )?(verzamelbox|inbox))/.test(normalized)) {
    return { type: 'read_box' };
  }

  // 2. Complete / check-off commands
  const completeQuery = extractCompleteQuery(normalized);
  if (completeQuery !== null) {
    const { best, candidates } = findBestTaskMatch(completeQuery, openTasks, cycle?.todayKey);
    return {
      type: 'complete',
      query: completeQuery,
      match: best,
      candidates
    };
  }

  // 3. Move / reschedule commands
  const moveMatch = normalized.match(
    /^(?:verplaats|schuif|zet)\s+(.+?)\s+(?:naar|op|in)\s+(.+)$/
  );
  if (moveMatch) {
    const candidateQuery = moveMatch[1].trim();
    const targetPhrase = moveMatch[2].trim();
    const parsedTarget = extractSchedule(targetPhrase, cycle, null);
    const { best, candidates } = findBestTaskMatch(candidateQuery, openTasks, cycle?.todayKey);
    // Only treat as 'move' if an existing task matches decently AND a valid target (day or box) was named
    if (best && (parsedTarget.explicitTarget || parsedTarget.time)) {
      return {
        type: 'move',
        query: candidateQuery,
        match: best,
        candidates,
        dueDate: parsedTarget.explicitBox ? null : parsedTarget.dueDate ?? best.dueDate,
        time: parsedTarget.time ?? best.time
      };
    }
  }

  // 4. Add one or more tasks (supports splitting on " en ook ", " daarnaast ", ";")
  const segments = raw
    .split(/\s*(?:;|\ben ook\b|\bdaarnaast\b|\btweede taak\b)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const items = [];
  for (const seg of segments) {
    const parsed = parseSingleTaskUtterance(seg, cycle, defaultDate);
    if (parsed && parsed.title) {
      items.push(parsed);
    }
  }

  if (items.length > 0) {
    return { type: 'add', items };
  }

  return { type: 'unknown', raw };
}

/**
 * Parse a single spoken utterance into a new task descriptor.
 */
export function parseSingleTaskUtterance(segment, cycle, defaultDate = null) {
  let text = segment.trim();

  // Strip common Dutch add prefixes
  text = text.replace(
    /^(?:voeg(?:\s+een)?\s+taak\s+toe(?:\s*[:,-])?|voeg\s+toe(?:\s*[:,-])?|nieuwe\s+taak(?:\s*[:,-])?|plan(?:\s+in)?(?:\s*[:,-])?|zet\s+(?:op|in)\s+(?:de\s+)?(?:agenda|planner)?(?:\s*[:,-])?|herinner\s+me\s+(?:om|aan)(?:\s*[:,-])?|ik\s+moet\s+(?:nog\s+)?)\s*/i,
    ''
  );

  const schedule = extractSchedule(text, cycle, defaultDate);
  let cleanedTitle = schedule.cleanedText;

  // If user framed the command as "Zet <task> in (de) verzamelbox", strip the wrapper "zet"
  if (schedule.explicitBox) {
    cleanedTitle = cleanedTitle.replace(/^zet\s+/i, '');
  }

  // Detect optional ADHD energy hints if explicitly used as suffix/tag
  let energy = null;
  const energyChecks = [
    { re: /\b(?:snelle taak|5 minuten|vijf minuten|kort klusje)\b/i, val: 'quick' },
    { re: /\b(?:focus taak|diepe focus|concentratie)\b/i, val: 'focus' },
    { re: /\b(?:makkelijke taak|lage energie|rustig klusje)\b/i, val: 'easy' }
  ];
  for (const check of energyChecks) {
    if (check.re.test(cleanedTitle)) {
      energy = check.val;
      cleanedTitle = cleanedTitle.replace(check.re, ' ');
    }
  }

  // Tidy leftover prepositions/punctuation at start/end
  cleanedTitle = cleanedTitle
    .replace(/^[\s,.:;-]+|[\s,.:;-]+$/g, '')
    .replace(/\s+(?:voor|op|om|in|naar)\s*$/i, '')
    .replace(/^(?:voor|op|om|in|de)\s+(?=[a-z0-9])/i, (m) => {
      // Only strip leading "voor " / "op " if it was orphaned by date removal
      return /^(?:voor|op|om)\s+$/i.test(m) ? '' : m;
    })
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!cleanedTitle) {
    cleanedTitle = segment.trim();
  }

  return {
    title: capitalize(cleanedTitle),
    dueDate: schedule.explicitBox ? null : schedule.dueDate,
    time: schedule.time,
    energy
  };
}

/**
 * Extract date ("vandaag", "morgen", "volgende week dinsdag", "verzamelbox") and time ("om 14:30", "om half 3")
 * from Dutch text, returning both the resolved values and the cleaned remaining text.
 */
export function extractSchedule(inputText, cycle, defaultDate = null) {
  let working = ` ${inputText} `;
  let dueDate = defaultDate;
  let explicitTarget = false;
  let explicitBox = false;
  let time = null;

  // 1. Explicit Verzamelbox / Inbox
  const boxRe = /\s+(?:in\s+(?:de\s+)?)?(?:verzamelbox|inbox|todo\s*box|later\s*bak|verzamelbak)\b/i;
  if (boxRe.test(working)) {
    working = working.replace(boxRe, ' ');
    dueDate = null;
    explicitTarget = true;
    explicitBox = true;
  }

  // 2. Time extraction ("om 14:30", "om 14 uur 30", "om 14 uur", "om half 3", "14:00")
  const halfHourMatch = working.match(/\s+(?:om\s+)?half\s+(\d{1,2})\b/i);
  if (halfHourMatch) {
    let h = parseInt(halfHourMatch[1], 10) - 1;
    if (h <= 0) h = 12;
    if (h >= 1 && h <= 6) h += 12; // Assume daytime afternoon for 1-6 (half 2 -> 13:30)
    time = `${String(h).padStart(2, '0')}:30`;
    working = working.replace(halfHourMatch[0], ' ');
  } else {
    const exactTimeMatch = working.match(
      /\s+(?:om\s+)?(\d{1,2})(?:[:.](\d{2})|\s*uur(?:\s*(\d{1,2}))?)\b/i
    );
    if (exactTimeMatch) {
      const hh = parseInt(exactTimeMatch[1], 10);
      const mm = exactTimeMatch[2]
        ? parseInt(exactTimeMatch[2], 10)
        : exactTimeMatch[3]
          ? parseInt(exactTimeMatch[3], 10)
          : 0;
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
        time = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
        working = working.replace(exactTimeMatch[0], ' ');
      }
    }
  }

  // 3. Date extraction (only override if not explicitly set to box)
  const todayKey = cycle?.todayKey || toDateKey(new Date());

  if (!explicitBox) {
    // "volgende week [dag]"
    const nextWeekDayRe = /\s+(?:voor\s+|op\s+)?volgende\s+week\s+(zondag|maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag)\b/i;
    const nwMatch = working.match(nextWeekDayRe);
    if (nwMatch) {
      const targetDow = WEEKDAYS[nwMatch[1].toLowerCase()];
      const resolved = findWeekdayInDays(cycle?.week2 || [], targetDow) || findNextWeekday(todayKey, targetDow, 7);
      dueDate = resolved;
      explicitTarget = true;
      working = working.replace(nwMatch[0], ' ');
    } else {
      // "deze week [dag]"
      const thisWeekDayRe = /\s+(?:voor\s+|op\s+)?deze\s+week\s+(zondag|maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag)\b/i;
      const twMatch = working.match(thisWeekDayRe);
      if (twMatch) {
        const targetDow = WEEKDAYS[twMatch[1].toLowerCase()];
        const resolved = findWeekdayInDays(cycle?.week1 || [], targetDow) || findNextWeekday(todayKey, targetDow, 0);
        dueDate = resolved;
        explicitTarget = true;
        working = working.replace(twMatch[0], ' ');
      } else {
        // "overmorgen"
        const overmorgenRe = /\s+(?:voor\s+|op\s+)?overmorgen\b/i;
        const morgenRe = /\s+(?:voor\s+|op\s+)?morgen(?:ochtend|middag|avond)?\b/i;
        const vandaagRe = /\s+(?:voor\s+|op\s+)?(?:vandaag|vanavond|vanochtend|vanmiddag|straks)\b/i;
        const nextWeekOnlyRe = /\s+(?:voor\s+|in\s+)?volgende\s+week\b/i;

        if (overmorgenRe.test(working)) {
          dueDate = toDateKey(addDays(todayKey, 2));
          explicitTarget = true;
          working = working.replace(overmorgenRe, ' ');
        } else if (morgenRe.test(working)) {
          dueDate = toDateKey(addDays(todayKey, 1));
          explicitTarget = true;
          working = working.replace(morgenRe, ' ');
        } else if (vandaagRe.test(working)) {
          dueDate = todayKey;
          explicitTarget = true;
          working = working.replace(vandaagRe, ' ');
        } else if (nextWeekOnlyRe.test(working)) {
          dueDate = cycle?.week2?.[0] || toDateKey(addDays(todayKey, 7));
          explicitTarget = true;
          working = working.replace(nextWeekOnlyRe, ' ');
        } else {
          // Plain weekday name: "maandag", "op vrijdag", etc.
          const dayRe = /\s+(?:voor\s+|op\s+)?(zondag|maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag)\b/i;
          const dMatch = working.match(dayRe);
          if (dMatch) {
            const targetDow = WEEKDAYS[dMatch[1].toLowerCase()];
            dueDate = findUpcomingInPlanner(cycle, todayKey, targetDow);
            explicitTarget = true;
            working = working.replace(dMatch[0], ' ');
          }
        }
      }
    }
  }

  return {
    dueDate,
    time,
    explicitTarget,
    explicitBox,
    cleanedText: working.trim()
  };
}

function findWeekdayInDays(days, targetDow) {
  for (const key of days) {
    if (parseDateKey(key).getDay() === targetDow) return key;
  }
  return null;
}

function findNextWeekday(todayKey, targetDow, minOffsetDays = 0) {
  for (let i = minOffsetDays; i < minOffsetDays + 14; i++) {
    const candidate = addDays(todayKey, i);
    if (candidate.getDay() === targetDow) {
      return toDateKey(candidate);
    }
  }
  return todayKey;
}

function findUpcomingInPlanner(cycle, todayKey, targetDow) {
  const all = cycle?.allDays || [];
  for (const key of all) {
    if (key >= todayKey && parseDateKey(key).getDay() === targetDow) {
      return key;
    }
  }
  return findNextWeekday(todayKey, targetDow, 0);
}

function extractCompleteQuery(normalized) {
  // Leading triggers: "rond af X", "vink X af", "klaar met X", "streep X door", "check X", "gedaan X", "afgerond X"
  const patterns = [
    /^(?:rond|vink|streep)\s+(.+?)\s+(?:af|door)$/,
    /^(?:rond\s+af|vink\s+af|streep\s+door|check\s+af|check|afvinken|afronden|afgerond|gedaan|klaar\s+met|ik\s+ben\s+klaar\s+met)\s*[:,-]?\s+(.+)$/,
    /^ik\s+heb\s+(.+?)\s+(?:afgerond|gedaan|afgevinkt|klaar)$/,
    /^(.+?)\s+(?:is\s+klaar|is\s+afgerond|is\s+gedaan|afgevinkt|afronden|afvinken)$/
  ];

  for (const re of patterns) {
    const m = normalized.match(re);
    if (m && m[1] && m[1].trim().length >= 2) {
      return m[1].trim();
    }
  }
  return null;
}

/**
 * Fuzzy search for the best matching open task.
 */
export function findBestTaskMatch(query, openTasks, todayKey) {
  const qNorm = normalizeSpeech(query);
  const qTokens = tokenize(qNorm);
  if (!qNorm || openTasks.length === 0) {
    return { best: null, candidates: [] };
  }

  const scored = openTasks.map((task) => {
    const tNorm = normalizeSpeech(task.title);
    const tTokens = tokenize(tNorm);

    let score = 0;
    if (tNorm === qNorm) {
      score = 1.0;
    } else if (tNorm.includes(qNorm) || qNorm.includes(tNorm)) {
      score = 0.86;
    } else if (qTokens.length > 0 && tTokens.length > 0) {
      let hits = 0;
      for (const qt of qTokens) {
        if (tTokens.some((tt) => tt === qt || tt.startsWith(qt) || qt.startsWith(tt) || levenshtein(qt, tt) <= 1)) {
          hits += 1;
        }
      }
      const recall = hits / qTokens.length;
      const precision = hits / tTokens.length;
      score = recall * 0.7 + precision * 0.25;
    }

    // Small boost if the task is scheduled for today (most likely target in voice mode)
    if (score > 0.35 && todayKey && task.dueDate === todayKey) {
      score += 0.06;
    }

    return { task, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const candidates = scored.filter((s) => s.score >= 0.38).slice(0, 3).map((s) => s.task);
  const best = scored[0] && scored[0].score >= 0.45 ? scored[0].task : null;

  return { best, candidates };
}

function normalizeSpeech(str) {
  return str
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w\s:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(str) {
  return str
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[a.length][b.length];
}
