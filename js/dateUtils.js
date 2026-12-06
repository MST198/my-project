const DAY_NAMES_FULL = [
  'zondag',
  'maandag',
  'dinsdag',
  'woensdag',
  'donderdag',
  'vrijdag',
  'zaterdag'
];

const DAY_NAMES_SHORT = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];

const MONTH_NAMES_SHORT = [
  'jan', 'feb', 'mrt', 'apr', 'mei', 'jun',
  'jul', 'aug', 'sep', 'okt', 'nov', 'dec'
];

/**
 * Format a Date object as local YYYY-MM-DD without UTC shift.
 */
export function toDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Parse a YYYY-MM-DD string into a local Date at midnight.
 */
export function parseDateKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

/**
 * Add `days` calendar days to a YYYY-MM-DD key or Date.
 */
export function addDays(dateOrKey, days) {
  const base = typeof dateOrKey === 'string' ? parseDateKey(dateOrKey) : new Date(dateOrKey);
  base.setHours(0, 0, 0, 0);
  base.setDate(base.getDate() + days);
  return base;
}

/**
 * Compute the 2-week planner window and current reset cycle key.
 * - 'sunday-morning': Week starts on Sunday (00:00). Every Sunday a new cycle begins (Zo-Za).
 * - 'sunday-evening': Week runs Monday-Sunday, resetting every Sunday at 19:00 to the upcoming Monday.
 */
export function getPlannerCycle(now = new Date(), resetMode = 'sunday-morning') {
  const localNow = new Date(now);
  const todayKey = toDateKey(localNow);
  const dow = localNow.getDay(); // 0 = Sunday .. 6 = Saturday
  const hour = localNow.getHours();

  let week1Start;
  let cycleKey;

  if (resetMode === 'sunday-evening') {
    // Days since Monday (Mon=0, Tue=1, ..., Sun=6)
    const daysSinceMonday = (dow + 6) % 7;
    const currentMonday = addDays(todayKey, -daysSinceMonday);

    if (dow === 0 && hour >= 19) {
      // Sunday evening after 19:00 -> already shifted to upcoming Monday!
      week1Start = addDays(todayKey, 1);
      cycleKey = `eve-${todayKey}`;
    } else {
      week1Start = currentMonday;
      // Cycle key corresponds to the previous Sunday evening reset
      const prevSunday = addDays(currentMonday, -1);
      cycleKey = `eve-${toDateKey(prevSunday)}`;
    }
  } else {
    // 'sunday-morning': Week starts on Sunday
    const currentSunday = addDays(todayKey, -dow);
    week1Start = currentSunday;
    cycleKey = `sun-${toDateKey(currentSunday)}`;
  }

  const week1 = [];
  const week2 = [];
  for (let i = 0; i < 7; i++) {
    const d1 = addDays(week1Start, i);
    week1.push(toDateKey(d1));
  }
  for (let i = 7; i < 14; i++) {
    const d2 = addDays(week1Start, i);
    week2.push(toDateKey(d2));
  }

  return {
    cycleKey,
    week1StartKey: week1[0],
    todayKey,
    week1,
    week2,
    allDays: [...week1, ...week2]
  };
}

/**
 * ISO week number for Dutch display.
 */
export function getISOWeekNumber(dateOrKey) {
  const d = typeof dateOrKey === 'string' ? parseDateKey(dateOrKey) : new Date(dateOrKey);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const week1 = new Date(d.getFullYear(), 0, 4);
  return (
    1 +
    Math.round(
      ((d.getTime() - week1.getTime()) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7
    )
  );
}

/**
 * Format a date key into friendly Dutch labels.
 */
export function formatDayLabel(dateKey, todayKey = toDateKey(new Date())) {
  const d = parseDateKey(dateKey);
  const dayName = DAY_NAMES_FULL[d.getDay()];
  const shortDay = DAY_NAMES_SHORT[d.getDay()];
  const dayNum = d.getDate();
  const month = MONTH_NAMES_SHORT[d.getMonth()];

  const tomorrowKey = toDateKey(addDays(todayKey, 1));
  let relative = '';
  if (dateKey === todayKey) relative = 'Vandaag';
  else if (dateKey === tomorrowKey) relative = 'Morgen';

  return {
    dateKey,
    dayName: capitalize(dayName),
    shortDay: capitalize(shortDay),
    dateShort: `${dayNum} ${month}`,
    fullLabel: `${capitalize(dayName)} ${dayNum} ${month}`,
    compactLabel: `${capitalize(shortDay)} ${dayNum} ${month}`,
    relative
  };
}

/**
 * Format when the next Sunday reset happens in human-readable Dutch.
 */
export function formatNextResetLabel(now = new Date(), resetMode = 'sunday-morning') {
  const dow = now.getDay();
  const hour = now.getHours();
  if (resetMode === 'sunday-evening') {
    if (dow === 0 && hour < 19) return 'Vanavond om 19:00';
    const daysUntilSun = dow === 0 ? 7 : 7 - dow;
    const nextSun = addDays(toDateKey(now), daysUntilSun);
    return `Zondag ${nextSun.getDate()} ${MONTH_NAMES_SHORT[nextSun.getMonth()]} om 19:00`;
  }
  const daysUntilSun = dow === 0 ? 7 : 7 - dow;
  const nextSun = addDays(toDateKey(now), daysUntilSun);
  return `Zondag ${nextSun.getDate()} ${MONTH_NAMES_SHORT[nextSun.getMonth()]}`;
}

export function capitalize(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

/**
 * Build a minimal RFC 5545 .ics calendar export for scheduled open tasks.
 */
export function buildICSExport(tasks) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//FocusFlow//ADHD Planner//NL',
    'CALSCALE:GREGORIAN'
  ];

  const scheduled = tasks.filter((t) => !t.completed && t.dueDate);
  for (const task of scheduled) {
    const dateDigits = task.dueDate.replace(/-/g, '');
    const uid = `${task.id}@focusflow.local`;
    const summary = escapeICS(task.title);
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${uid}`);
    if (task.time) {
      const [hh, mm] = task.time.split(':');
      const start = `${dateDigits}T${hh}${mm}00`;
      const endHour = String((Number(hh) + 1) % 24).padStart(2, '0');
      const end = `${dateDigits}T${endHour}${mm}00`;
      lines.push(`DTSTART:${start}`);
      lines.push(`DTEND:${end}`);
    } else {
      const nextDay = toDateKey(addDays(task.dueDate, 1)).replace(/-/g, '');
      lines.push(`DTSTART;VALUE=DATE:${dateDigits}`);
      lines.push(`DTEND;VALUE=DATE:${nextDay}`);
    }
    lines.push(`SUMMARY:${summary}`);
    if (task.energy) {
      lines.push(`DESCRIPTION:FocusFlow label: ${escapeICS(task.energy)}`);
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

function escapeICS(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}
