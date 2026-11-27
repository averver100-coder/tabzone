import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  setDoc,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { Teacher } from '../types';
import { createAuditLog } from './auditService';
import { triggerAutoBackupIfNeeded } from './backupService';

const TEACHERS_COLLECTION = 'teachers';
const LOCAL_STORAGE_TEACHERS_KEY = 'tabzone_teachers_cache';
const LOCAL_STORAGE_TEACHERS_TS_KEY = 'tabzone_teachers_cache_ts';
const TEACHERS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// In-memory cache & deduplication (zero onSnapshot listeners)
let cachedTeachers: Teacher[] | null = null;
let teachersFetchInFlight: Promise<Teacher[]> | null = null;

export function compareTeachers(a: Teacher, b: Teacher): number {
  const aName = (a.name || '').trim();
  const bName = (b.name || '').trim();
  const aIsUnregistered = aName.includes('미등록');
  const bIsUnregistered = bName.includes('미등록');

  if (aIsUnregistered && !bIsUnregistered) return 1;
  if (!aIsUnregistered && bIsUnregistered) return -1;
  return aName.localeCompare(bName, 'ko');
}

export function getLocalTeachers(): Teacher[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_TEACHERS_KEY);
    if (raw !== null) {
      const parsed: Teacher[] = JSON.parse(raw);
      const seen = new Set<string>();
      return parsed
        .filter((t) => {
          const key = `${t.name?.trim()}__${t.subject?.trim()}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        })
        .sort(compareTeachers);
    }
  } catch {
    // Ignore error
  }
  return [];
}

function saveLocalTeachers(teachers: Teacher[]) {
  try {
    localStorage.setItem(LOCAL_STORAGE_TEACHERS_KEY, JSON.stringify(teachers));
    localStorage.setItem(LOCAL_STORAGE_TEACHERS_TS_KEY, String(Date.now()));
  } catch {
    // Ignore error
  }
}

function isLocalTeachersCacheFresh(): boolean {
  try {
    const tsRaw = localStorage.getItem(LOCAL_STORAGE_TEACHERS_TS_KEY);
    if (!tsRaw) return false;
    const ts = Number(tsRaw);
    return !Number.isNaN(ts) && Date.now() - ts < TEACHERS_CACHE_TTL_MS;
  } catch {
    return false;
  }
}

export function setCachedTeachersFromRestore(teachers: Teacher[]) {
  const sorted = [...teachers].sort(compareTeachers);
  cachedTeachers = sorted;
  saveLocalTeachers(sorted);
}

/**
 * One-shot fetch of teachers using getDocs with in-memory cache.
 */
export async function fetchTeachers(forceRefresh = false): Promise<Teacher[]> {
  if (!forceRefresh && cachedTeachers !== null) {
    return cachedTeachers;
  }
  if (!forceRefresh && isLocalTeachersCacheFresh()) {
    const local = getLocalTeachers();
    if (local.length > 0) {
      cachedTeachers = local;
      return local;
    }
  }
  if (!forceRefresh && teachersFetchInFlight) {
    return teachersFetchInFlight;
  }

  teachersFetchInFlight = (async () => {
    try {
      const snapshot = await getDocs(query(collection(db, TEACHERS_COLLECTION)));
      const teachersMap = new Map<string, Teacher>();
      snapshot.forEach((docSnap) => {
        const t = docSnap.data() as Teacher;
        if (t && t.id) {
          teachersMap.set(t.id, t);
        }
      });

      const uniqueTeachers: Teacher[] = [];
      const seen = new Set<string>();
      for (const t of teachersMap.values()) {
        const key = `${t.name?.trim()}__${t.subject?.trim()}`;
        if (!seen.has(key)) {
          seen.add(key);
          uniqueTeachers.push(t);
        }
      }

      uniqueTeachers.sort(compareTeachers);
      cachedTeachers = uniqueTeachers;
      saveLocalTeachers(uniqueTeachers);
      return uniqueTeachers;
    } catch (error) {
      console.warn('Firestore fetchTeachers fallback to local cache:', error);
      const local = getLocalTeachers();
      cachedTeachers = local;
      return local;
    } finally {
      teachersFetchInFlight = null;
    }
  })();

  return teachersFetchInFlight;
}

export async function addTeacher(
  operator: { uid: string; email: string },
  newTeacher: { name: string; subject: string }
): Promise<Teacher> {
  const teacherId = 't_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
  const data: Teacher = {
    id: teacherId,
    name: newTeacher.name.trim(),
    subject: newTeacher.subject.trim() || '교과',
    createdAt: new Date().toISOString(),
    addedBy: operator.email,
  };

  const base = cachedTeachers ?? getLocalTeachers();
  const current = base.filter(
    (t) => !(t.name.trim() === data.name.trim() && t.subject.trim() === data.subject.trim())
  );
  current.push(data);
  current.sort(compareTeachers);
  cachedTeachers = current;
  saveLocalTeachers(current);

  try {
    await setDoc(doc(db, TEACHERS_COLLECTION, teacherId), data);
  } catch (error) {
    console.warn('Firestore addTeacher notice:', error);
  }

  await createAuditLog(
    operator,
    '담당 교사 등록',
    `담당 교사 [${data.name} (${data.subject})] 등록`,
    `등록자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(operator, `담당 교사 등록 (${data.name})`).catch(() => {});

  return data;
}

export async function removeTeacher(
  operator: { uid: string; email: string },
  teacherId: string,
  teacherName: string
): Promise<void> {
  const base = cachedTeachers ?? getLocalTeachers();
  const current = base.filter((t) => t.id !== teacherId);
  cachedTeachers = current;
  saveLocalTeachers(current);

  try {
    await deleteDoc(doc(db, TEACHERS_COLLECTION, teacherId));
  } catch (error) {
    console.warn('Firestore removeTeacher notice:', error);
  }

  await createAuditLog(
    operator,
    '담당 교사 삭제',
    `담당 교사 [${teacherName}] 삭제`,
    `삭제자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(operator, `담당 교사 삭제 (${teacherName})`).catch(() => {});
}
