import { doc, getDoc, setDoc } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { createAuditLog } from './auditService';

export interface OperatingHoursSchedule {
  mon: string; // "16:30"
  tue: string; // "16:30"
  wed: string; // "16:00"
  thu: string; // "16:00"
  fri: string; // "16:00"
  sat: string; // "16:00"
  sun: string; // "16:00"
  autoReleaseWakeLockOnClosing: boolean; // default true
}

export const DEFAULT_OPERATING_HOURS: OperatingHoursSchedule = {
  mon: '16:00',
  tue: '16:00',
  wed: '15:30',
  thu: '15:30',
  fri: '15:30',
  sat: '15:30',
  sun: '15:30',
  autoReleaseWakeLockOnClosing: true,
};

const SETTINGS_DOC_REF = doc(db, 'settings', 'operatingHours');
const LOCAL_STORAGE_HOURS_KEY = 'tabzone_operating_hours';
const LOCAL_STORAGE_HOURS_TS_KEY = 'tabzone_operating_hours_ts';
const HOURS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

let cachedOperatingHours: OperatingHoursSchedule | null = null;
let operatingHoursFetchInFlight: Promise<OperatingHoursSchedule> | null = null;

/**
 * Get cached operating hours schedule from localStorage or defaults
 */
export function getLocalOperatingHours(): OperatingHoursSchedule {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_HOURS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return { ...DEFAULT_OPERATING_HOURS, ...parsed };
    }
  } catch (e) {
    console.warn('Failed to parse local operating hours, using default:', e);
  }
  return DEFAULT_OPERATING_HOURS;
}

/**
 * Save operating hours schedule to localStorage
 */
export function saveLocalOperatingHours(schedule: OperatingHoursSchedule) {
  try {
    localStorage.setItem(LOCAL_STORAGE_HOURS_KEY, JSON.stringify(schedule));
    localStorage.setItem(LOCAL_STORAGE_HOURS_TS_KEY, String(Date.now()));
  } catch (e) {
    console.warn('Failed to save operating hours to localStorage:', e);
  }
}

function isLocalHoursCacheFresh(): boolean {
  try {
    const tsRaw = localStorage.getItem(LOCAL_STORAGE_HOURS_TS_KEY);
    if (!tsRaw) return false;
    const ts = Number(tsRaw);
    return !Number.isNaN(ts) && Date.now() - ts < HOURS_CACHE_TTL_MS;
  } catch {
    return false;
  }
}

/**
 * One-shot fetch of operating hours schedule using getDoc with in-memory cache.
 * Replaces real-time onSnapshot listener.
 */
export async function fetchOperatingHours(
  forceRefresh = false
): Promise<OperatingHoursSchedule> {
  if (!forceRefresh && cachedOperatingHours !== null) {
    return cachedOperatingHours;
  }
  if (!forceRefresh && isLocalHoursCacheFresh()) {
    const local = getLocalOperatingHours();
    cachedOperatingHours = local;
    return local;
  }
  if (!forceRefresh && operatingHoursFetchInFlight) {
    return operatingHoursFetchInFlight;
  }

  operatingHoursFetchInFlight = (async () => {
    try {
      const snapshot = await getDoc(SETTINGS_DOC_REF);
      if (snapshot.exists()) {
        const data = snapshot.data() as Partial<OperatingHoursSchedule>;
        const merged: OperatingHoursSchedule = { ...DEFAULT_OPERATING_HOURS, ...data };
        cachedOperatingHours = merged;
        saveLocalOperatingHours(merged);
        return merged;
      }
      await setDoc(SETTINGS_DOC_REF, DEFAULT_OPERATING_HOURS, { merge: true }).catch(() => {});
      cachedOperatingHours = DEFAULT_OPERATING_HOURS;
      saveLocalOperatingHours(DEFAULT_OPERATING_HOURS);
      return DEFAULT_OPERATING_HOURS;
    } catch (error) {
      console.warn('Firestore fetchOperatingHours fallback to local cache:', error);
      const local = getLocalOperatingHours();
      cachedOperatingHours = local;
      return local;
    } finally {
      operatingHoursFetchInFlight = null;
    }
  })();

  return operatingHoursFetchInFlight;
}

/**
 * Update operating hours schedule in Firestore and local storage
 */
export async function updateOperatingHours(
  schedule: OperatingHoursSchedule,
  updatedByEmail: string
): Promise<void> {
  cachedOperatingHours = schedule;
  saveLocalOperatingHours(schedule);

  try {
    await setDoc(SETTINGS_DOC_REF, schedule, { merge: true });
    await createAuditLog(
      { uid: updatedByEmail, email: updatedByEmail },
      'UPDATE_OPERATING_HOURS',
      '요일별 마감 시간 변경',
      `월/화: ${schedule.mon}/${schedule.tue}, 수/목/금: ${schedule.wed}/${schedule.thu}/${schedule.fri}`
    );
  } catch (e) {
    console.error('Failed to save operating hours schedule to Firestore:', e);
  }
}

/**
 * Get closing time HH:mm string for today's day of week
 */
export function getTodayClosingTime(
  schedule: OperatingHoursSchedule = cachedOperatingHours || getLocalOperatingHours()
): string {
  const day = new Date().getDay(); // 0 = Sun, 1 = Mon, ..., 6 = Sat
  switch (day) {
    case 1:
      return schedule.mon || '16:30';
    case 2:
      return schedule.tue || '16:30';
    case 3:
      return schedule.wed || '16:00';
    case 4:
      return schedule.thu || '16:00';
    case 5:
      return schedule.fri || '16:00';
    case 6:
      return schedule.sat || '16:00';
    case 0:
    default:
      return schedule.sun || '16:00';
  }
}

/**
 * Check if the current time has passed today's closing time
 */
export function isPastClosingTime(
  schedule: OperatingHoursSchedule = cachedOperatingHours || getLocalOperatingHours()
): boolean {
  const now = new Date();
  const closingTimeStr = getTodayClosingTime(schedule);
  const [targetH, targetM] = closingTimeStr.split(':').map(Number);

  const curH = now.getHours();
  const curM = now.getMinutes();

  if (curH > targetH) return true;
  if (curH === targetH && curM >= targetM) return true;
  return false;
}
