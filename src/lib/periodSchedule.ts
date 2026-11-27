import { Rental } from '../types';

export interface PeriodScheduleItem {
  id: string;
  label: string;
  shortNum: number | null; // 1~7 for regular class periods, null for lunch
  start: string; // 'HH:MM'
  end: string; // 'HH:MM'
}

/**
 * 교내 시종표 기준 (50분 수업, 2026.03.04 기준)
 */
export const PERIOD_SCHEDULE: PeriodScheduleItem[] = [
  { id: '1교시', label: '1교시', shortNum: 1, start: '08:30', end: '09:20' },
  { id: '2교시', label: '2교시', shortNum: 2, start: '09:30', end: '10:20' },
  { id: '3교시', label: '3교시', shortNum: 3, start: '10:30', end: '11:20' },
  { id: '4교시', label: '4교시', shortNum: 4, start: '11:30', end: '12:20' },
  { id: '점심 시간', label: '점심 시간', shortNum: null, start: '12:20', end: '13:15' },
  { id: '5교시', label: '5교시', shortNum: 5, start: '13:20', end: '14:10' },
  { id: '6교시', label: '6교시', shortNum: 6, start: '14:20', end: '15:10' },
  { id: '7교시', label: '7교시', shortNum: 7, start: '15:20', end: '16:10' },
];

export const TIMETABLE_PERIOD_LABELS = PERIOD_SCHEDULE.map((p) => p.label);

/**
 * Parses a period string (e.g. '1교시', '1~2교시', '5교시~6교시', '점심 시간')
 * and returns the index of the LAST period referenced in PERIOD_SCHEDULE.
 */
export function findLastPeriodIndex(periodStr?: string | null): number {
  if (!periodStr) return -1;
  const clean = periodStr.trim();
  if (!clean) return -1;

  // Check for numeric periods (e.g. '1교시', '1~2교시', '3~4교시 (연장)')
  const numMatches = Array.from(clean.matchAll(/([1-7])/g));
  if (numMatches.length > 0) {
    const lastNum = parseInt(numMatches[numMatches.length - 1][1], 10);
    const idx = PERIOD_SCHEDULE.findIndex((p) => p.shortNum === lastNum);
    if (idx >= 0) return idx;
  }

  if (clean.includes('점심')) {
    return PERIOD_SCHEDULE.findIndex((p) => p.id === '점심 시간');
  }

  return -1;
}

/**
 * Returns recommended 'HH:MM' return time based on chosen period.
 */
export function getRecommendedReturnTimeHHMM(periodStr?: string | null): string {
  const idx = findLastPeriodIndex(periodStr);
  if (idx >= 0) {
    return PERIOD_SCHEDULE[idx].end;
  }
  return '';
}

/**
 * Converts 'HH:MM' (local time on baseDate, defaulting to today) into an ISO string.
 */
export function buildExpectedReturnIso(timeHHMM: string, baseDate: Date = new Date()): string | null {
  const match = timeHHMM.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;

  const target = new Date(baseDate.getTime());
  target.setHours(hours, minutes, 0, 0);
  return target.toISOString();
}

/**
 * Formats an ISO timestamp or 'HH:MM' string into 'HH:MM'.
 */
export function formatTimeHHMM(isoOrHHMM?: string | null): string {
  if (!isoOrHHMM) return '';
  const trimmed = isoOrHHMM.trim();
  if (/^\d{2}:\d{2}$/.test(trimmed)) return trimmed;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * Adds minutes to a Date (or current time) and returns { iso, hhmm }.
 */
export function addMinutesToTime(
  baseIsoOrDate: string | Date | null | undefined,
  addMinutes: number
): { iso: string; hhmm: string } {
  const baseMs =
    baseIsoOrDate instanceof Date
      ? baseIsoOrDate.getTime()
      : baseIsoOrDate
      ? new Date(baseIsoOrDate).getTime()
      : Date.now();
  const safeBaseMs = Number.isNaN(baseMs) ? Date.now() : Math.max(baseMs, Date.now());
  const nextDate = new Date(safeBaseMs + addMinutes * 60 * 1000);
  return {
    iso: nextDate.toISOString(),
    hhmm: `${String(nextDate.getHours()).padStart(2, '0')}:${String(
      nextDate.getMinutes()
    ).padStart(2, '0')}`,
  };
}

/**
 * Resolves the effective expected return timestamp (ms) for a rental.
 * Prefers explicitly stored `expectedReturnAt`; falls back cleanly to `createdAt` date + period end time.
 */
export function getExpectedReturnMs(rental: Rental): number | null {
  if (rental.expectedReturnAt) {
    const parsed = new Date(rental.expectedReturnAt).getTime();
    if (!Number.isNaN(parsed)) return parsed;
  }

  const fallbackHHMM = getRecommendedReturnTimeHHMM(rental.period);
  if (!fallbackHHMM) return null;

  const createdDate = rental.createdAt ? new Date(rental.createdAt) : new Date();
  if (Number.isNaN(createdDate.getTime())) return null;

  const iso = buildExpectedReturnIso(fallbackHHMM, createdDate);
  if (!iso) return null;
  return new Date(iso).getTime();
}

/**
 * Computes overdue status purely from local memory state and browser clock (0 Firestore reads).
 */
export function getRentalOverdueInfo(
  rental: Rental,
  nowMs: number = Date.now()
): {
  isOverdue: boolean;
  overdueMinutes: number;
  expectedHHMM: string;
  expectedMs: number | null;
} {
  const expectedMs = getExpectedReturnMs(rental);
  if (!expectedMs) {
    return { isOverdue: false, overdueMinutes: 0, expectedHHMM: '', expectedMs: null };
  }

  const expectedHHMM = formatTimeHHMM(new Date(expectedMs).toISOString());
  if (rental.status !== '대여 중') {
    return { isOverdue: false, overdueMinutes: 0, expectedHHMM, expectedMs };
  }

  const diffMs = nowMs - expectedMs;
  if (diffMs >= 60 * 1000) {
    return {
      isOverdue: true,
      overdueMinutes: Math.floor(diffMs / 60000),
      expectedHHMM,
      expectedMs,
    };
  }

  return { isOverdue: false, overdueMinutes: 0, expectedHHMM, expectedMs };
}

/**
 * Formats overdue minutes concisely (e.g., '15분', '1시간 20분').
 */
export function formatOverdueDuration(minutes: number): string {
  if (minutes < 60) return `${minutes}분`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}시간 ${m}분` : `${h}시간`;
}

export interface PeriodExtensionOption {
  label: string;
  targetPeriod: string;
  nextPeriodLabel: string;
  endHHMM: string;
  iso: string;
}

/**
 * Builds a clean extended period label (e.g. '1교시' + '2교시' => '1~2교시', '1~2교시' + '3교시' => '1~3교시').
 */
export function buildExtendedPeriodLabel(currentPeriod: string, targetPeriod: string): string {
  const cleanCurrent = currentPeriod.replace(/\s*\(.*\)/, '').trim();
  const startNumMatch = cleanCurrent.match(/^([1-7])/);
  const targetNumMatch = targetPeriod.match(/([1-7])/);

  if (startNumMatch && targetNumMatch) {
    const startNum = parseInt(startNumMatch[1], 10);
    const targetNum = parseInt(targetNumMatch[1], 10);
    if (targetNum > startNum) {
      return `${startNum}~${targetNum}교시`;
    }
  }

  if (cleanCurrent === targetPeriod) return cleanCurrent;
  return `${cleanCurrent}→${targetPeriod}`;
}

/**
 * Generates quick next-period extension options (up to 2 consecutive periods) for an active rental.
 */
export function getQuickPeriodExtensions(rental: Rental): PeriodExtensionOption[] {
  const currentIdx = findLastPeriodIndex(rental.period);
  const baseDate = rental.createdAt ? new Date(rental.createdAt) : new Date();
  const safeBaseDate = Number.isNaN(baseDate.getTime()) ? new Date() : baseDate;

  const options: PeriodExtensionOption[] = [];

  if (currentIdx >= 0) {
    // Pick next up to 2 class periods (skip lunch only if user wants next class, or include next 2 entries)
    for (let i = currentIdx + 1; i < PERIOD_SCHEDULE.length && options.length < 3; i++) {
      const item = PERIOD_SCHEDULE[i];
      const iso = buildExpectedReturnIso(item.end, safeBaseDate);
      if (!iso) continue;
      const nextPeriodLabel = buildExtendedPeriodLabel(rental.period, item.label);
      options.push({
        label: `${item.label}까지 (${item.end})`,
        targetPeriod: item.label,
        nextPeriodLabel,
        endHHMM: item.end,
        iso,
      });
    }
  } else {
    // Fallback: offer remaining periods of today after current time
    const now = new Date();
    const nowHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(
      now.getMinutes()
    ).padStart(2, '0')}`;
    for (const item of PERIOD_SCHEDULE) {
      if (item.end > nowHHMM && options.length < 3) {
        const iso = buildExpectedReturnIso(item.end, now);
        if (!iso) continue;
        options.push({
          label: `${item.label}까지 (${item.end})`,
          targetPeriod: item.label,
          nextPeriodLabel: buildExtendedPeriodLabel(rental.period, item.label),
          endHHMM: item.end,
          iso,
        });
      }
    }
  }

  return options;
}
