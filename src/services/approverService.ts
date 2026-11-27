import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  setDoc,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { Approver } from '../types';
import { createAuditLog } from './auditService';
import { triggerAutoBackupIfNeeded } from './backupService';

const APPROVERS_COLLECTION = 'approvers';
const LOCAL_STORAGE_APPROVERS_KEY = 'tabzone_approvers_cache';
const LOCAL_STORAGE_APPROVERS_TS_KEY = 'tabzone_approvers_cache_ts';
const APPROVERS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// In-memory cache & deduplication (zero onSnapshot listeners)
let cachedApprovers: Approver[] | null = null;
let approversFetchInFlight: Promise<Approver[]> | null = null;

export function getLocalApprovers(): Approver[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_APPROVERS_KEY);
    if (raw !== null) {
      const parsed: Approver[] = JSON.parse(raw);
      const seen = new Set<string>();
      return parsed.filter((a) => {
        const key = `${a.name?.trim()}__${a.position?.trim()}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }
  } catch {
    // Ignore error
  }
  return [];
}

function saveLocalApprovers(approvers: Approver[]) {
  try {
    localStorage.setItem(LOCAL_STORAGE_APPROVERS_KEY, JSON.stringify(approvers));
    localStorage.setItem(LOCAL_STORAGE_APPROVERS_TS_KEY, String(Date.now()));
  } catch {
    // Ignore error
  }
}

function isLocalApproversCacheFresh(): boolean {
  try {
    const tsRaw = localStorage.getItem(LOCAL_STORAGE_APPROVERS_TS_KEY);
    if (!tsRaw) return false;
    const ts = Number(tsRaw);
    return !Number.isNaN(ts) && Date.now() - ts < APPROVERS_CACHE_TTL_MS;
  } catch {
    return false;
  }
}

export function setCachedApproversFromRestore(approvers: Approver[]) {
  cachedApprovers = [...approvers];
  saveLocalApprovers(cachedApprovers);
}

/**
 * One-shot fetch of approvers using getDocs with in-memory cache.
 */
export async function fetchApprovers(forceRefresh = false): Promise<Approver[]> {
  if (!forceRefresh && cachedApprovers !== null) {
    return cachedApprovers;
  }
  if (!forceRefresh && isLocalApproversCacheFresh()) {
    const local = getLocalApprovers();
    if (local.length > 0) {
      cachedApprovers = local;
      return local;
    }
  }
  if (!forceRefresh && approversFetchInFlight) {
    return approversFetchInFlight;
  }

  approversFetchInFlight = (async () => {
    try {
      const snapshot = await getDocs(query(collection(db, APPROVERS_COLLECTION)));
      const approversMap = new Map<string, Approver>();
      snapshot.forEach((docSnap) => {
        const a = docSnap.data() as Approver;
        if (a && a.id) {
          approversMap.set(a.id, a);
        }
      });

      const uniqueApprovers: Approver[] = [];
      const seen = new Set<string>();
      for (const a of approversMap.values()) {
        const key = `${a.name?.trim()}__${a.position?.trim()}`;
        if (!seen.has(key)) {
          seen.add(key);
          uniqueApprovers.push(a);
        }
      }

      cachedApprovers = uniqueApprovers;
      saveLocalApprovers(uniqueApprovers);
      return uniqueApprovers;
    } catch (error) {
      console.warn('Firestore fetchApprovers fallback to local cache:', error);
      const local = getLocalApprovers();
      cachedApprovers = local;
      return local;
    } finally {
      approversFetchInFlight = null;
    }
  })();

  return approversFetchInFlight;
}

export async function addApprover(
  operator: { uid: string; email: string },
  newApprover: { name: string; position: string }
): Promise<Approver> {
  const approverId = 'appr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
  const data: Approver = {
    id: approverId,
    name: newApprover.name.trim(),
    position: newApprover.position.trim() || '교육정보부',
    createdAt: new Date().toISOString(),
    addedBy: operator.email,
  };

  const base = cachedApprovers ?? getLocalApprovers();
  const current = base.filter(
    (a) => !(a.name.trim() === data.name.trim() && a.position.trim() === data.position.trim())
  );
  current.push(data);
  cachedApprovers = current;
  saveLocalApprovers(current);

  try {
    await setDoc(doc(db, APPROVERS_COLLECTION, approverId), data);
  } catch (error) {
    console.warn('Firestore addApprover notice:', error);
  }

  await createAuditLog(
    operator,
    '대여 승인자 등록',
    `대여 승인자 [${data.name} (${data.position})] 등록`,
    `등록자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(operator, `대여 승인자 등록 (${data.name})`).catch(() => {});

  return data;
}

export async function removeApprover(
  operator: { uid: string; email: string },
  approverId: string,
  approverName: string
): Promise<void> {
  const base = cachedApprovers ?? getLocalApprovers();
  const current = base.filter((a) => a.id !== approverId);
  cachedApprovers = current;
  saveLocalApprovers(current);

  try {
    await deleteDoc(doc(db, APPROVERS_COLLECTION, approverId));
  } catch (error) {
    console.warn('Firestore removeApprover notice:', error);
  }

  await createAuditLog(
    operator,
    '대여 승인자 삭제',
    `대여 승인자 [${approverName}] 삭제`,
    `삭제자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(operator, `대여 승인자 삭제 (${approverName})`).catch(() => {});
}
