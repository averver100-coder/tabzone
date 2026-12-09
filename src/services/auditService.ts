import {
  addDoc,
  collection,
  getCountFromServer,
  getDocs,
  limit,
  orderBy,
  query,
} from 'firebase/firestore';
import { auth, db } from '../lib/firebase';
import { AuditLog } from '../types';

const AUDIT_COLLECTION = 'audit_logs';
const LOCAL_STORAGE_AUDIT_KEY = 'tabzone_audit_logs_cache';
const MAX_LOCAL_AUDIT_LOGS = 200;

// In-memory cache & deduplication (zero onSnapshot listeners)
let cachedAuditLogs: AuditLog[] | null = null;
let cachedAuditLogsCount: number | null = null;
let lastAuditFetchError: string | null = null;
let auditLogsFetchInFlight: Promise<AuditLog[]> | null = null;
let auditCountFetchInFlight: Promise<number> | null = null;

// Local-only listener for immediate UI reflection without re-reading Firestore
const auditListeners = new Set<(logs: AuditLog[]) => void>();

export function addAuditLogsLocalListener(
  callback: (logs: AuditLog[]) => void
): () => void {
  auditListeners.add(callback);
  return () => {
    auditListeners.delete(callback);
  };
}

export function getLastAuditFetchError(): string | null {
  return lastAuditFetchError;
}

function notifyLocalAuditLogs(logs: AuditLog[]) {
  auditListeners.forEach((listener) => {
    try {
      listener(logs);
    } catch {
      // Ignore listener errors
    }
  });
}

function getLogSortIso(log: Partial<AuditLog>): string {
  return (log.createdAt || log.timestamp || '').trim();
}

function normalizeAuditLog(raw: Partial<AuditLog>, docId?: string): AuditLog | null {
  if (!raw || typeof raw !== 'object') return null;
  const iso = getLogSortIso(raw) || new Date(0).toISOString();
  const id =
    (docId && docId.trim()) ||
    (typeof raw.id === 'string' && raw.id.trim()) ||
    `log_${iso}_${(raw.userEmail || '').trim()}_${(raw.action || '').trim()}`;

  return {
    id,
    userId: typeof raw.userId === 'string' ? raw.userId : 'system',
    userEmail: typeof raw.userEmail === 'string' ? raw.userEmail : 'system@tab.srider.kr',
    timestamp: iso,
    createdAt: iso,
    action: typeof raw.action === 'string' ? raw.action : '시스템 작업',
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    details: typeof raw.details === 'string' ? raw.details : '',
  };
}

function dedupeAndSortAuditLogs(logs: AuditLog[], maxKeep = MAX_LOCAL_AUDIT_LOGS): AuditLog[] {
  const map = new Map<string, AuditLog>();
  for (const item of logs) {
    const normalized = normalizeAuditLog(item, item?.id);
    if (!normalized) continue;
    if (!map.has(normalized.id)) {
      map.set(normalized.id, normalized);
    }
  }
  return Array.from(map.values())
    .sort((a, b) => {
      const timeDiff =
        (new Date(getLogSortIso(b)).getTime() || 0) -
        (new Date(getLogSortIso(a)).getTime() || 0);
      if (timeDiff !== 0) return timeDiff;
      return getLogSortIso(b).localeCompare(getLogSortIso(a));
    })
    .slice(0, maxKeep);
}

export function getLocalAuditLogs(): AuditLog[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_AUDIT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return dedupeAndSortAuditLogs(parsed as AuditLog[]);
      }
    }
  } catch {
    // Ignore error
  }
  return [];
}

function saveLocalAuditLogs(logs: AuditLog[]) {
  try {
    localStorage.setItem(
      LOCAL_STORAGE_AUDIT_KEY,
      JSON.stringify(dedupeAndSortAuditLogs(logs, MAX_LOCAL_AUDIT_LOGS))
    );
  } catch {
    // Ignore error
  }
}

/**
 * Append a new immutable audit log document using Firestore addDoc (auto unique ID).
 * Never overwrites existing logs; accumulates chronologically in both Firestore and local cache.
 */
export async function createAuditLog(
  user: { uid?: string; email?: string },
  action: string,
  summary: string,
  details?: string
): Promise<AuditLog> {
  const nowIso = new Date().toISOString();
  const safeUserId = (user?.uid || auth.currentUser?.uid || 'system').trim().slice(0, 128);
  const safeUserEmail = (user?.email || auth.currentUser?.email || 'system@tab.srider.kr')
    .trim()
    .slice(0, 128);
  const safeAction = (action || '시스템 작업').trim().slice(0, 50);
  const safeSummary = (summary || '').trim().slice(0, 200);
  const safeDetails = (details || '').trim().slice(0, 1000);

  const payload = {
    userId: safeUserId,
    userEmail: safeUserEmail,
    timestamp: nowIso,
    createdAt: nowIso,
    action: safeAction,
    summary: safeSummary,
    details: safeDetails,
  };

  let persistedId = `local_log_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

  try {
    const docRef = await addDoc(collection(db, AUDIT_COLLECTION), payload);
    persistedId = docRef.id;
  } catch (error) {
    console.error('Firestore audit log addDoc error (preserved locally):', error);
  }

  const newLog: AuditLog = {
    id: persistedId,
    ...payload,
  };

  const base = cachedAuditLogs ?? getLocalAuditLogs();
  const next = dedupeAndSortAuditLogs([newLog, ...base], MAX_LOCAL_AUDIT_LOGS);
  if (cachedAuditLogs !== null) {
    cachedAuditLogs = next;
  }
  if (cachedAuditLogsCount !== null) {
    cachedAuditLogsCount = Math.max(cachedAuditLogsCount + 1, next.length);
  }
  saveLocalAuditLogs(next);
  notifyLocalAuditLogs(next);

  return newLog;
}

/**
 * Fetch exact audit logs total count using Firestore getCountFromServer (1 aggregation read)
 */
export async function fetchAuditLogsCount(forceRefresh = false): Promise<number> {
  if (!forceRefresh && cachedAuditLogsCount !== null) {
    return cachedAuditLogsCount;
  }
  if (!forceRefresh && auditCountFetchInFlight) {
    return auditCountFetchInFlight;
  }

  auditCountFetchInFlight = (async () => {
    try {
      const snap = await getCountFromServer(collection(db, AUDIT_COLLECTION));
      cachedAuditLogsCount = snap.data().count;
      return cachedAuditLogsCount;
    } catch (error) {
      console.warn('Firestore fetchAuditLogsCount fallback to local cache:', error);
      const fallback = (cachedAuditLogs ?? getLocalAuditLogs()).length;
      return fallback;
    } finally {
      auditCountFetchInFlight = null;
    }
  })();

  return auditCountFetchInFlight;
}

/**
 * One-shot fetch of accumulated audit logs ordered by createdAt desc (with backward compatibility
 * for legacy entries indexed by timestamp desc). Bounded by limit(maxEntries).
 */
export async function fetchAuditLogs(
  maxEntries = 100,
  forceRefresh = false
): Promise<AuditLog[]> {
  if (!forceRefresh && cachedAuditLogs !== null) {
    return cachedAuditLogs;
  }
  if (!forceRefresh && auditLogsFetchInFlight) {
    return auditLogsFetchInFlight;
  }

  auditLogsFetchInFlight = (async () => {
    try {
      const auditCol = collection(db, AUDIT_COLLECTION);
      const createdAtQuery = query(
        auditCol,
        orderBy('createdAt', 'desc'),
        limit(maxEntries)
      );
      const legacyTimestampQuery = query(
        auditCol,
        orderBy('timestamp', 'desc'),
        limit(maxEntries)
      );

      const [createdAtSnap, timestampSnap] = await Promise.all([
        getDocs(createdAtQuery),
        getDocs(legacyTimestampQuery),
      ]);

      const mergedRaw: AuditLog[] = [];
      createdAtSnap.forEach((docSnap) => {
        const normalized = normalizeAuditLog(docSnap.data() as Partial<AuditLog>, docSnap.id);
        if (normalized) mergedRaw.push(normalized);
      });
      timestampSnap.forEach((docSnap) => {
        const normalized = normalizeAuditLog(docSnap.data() as Partial<AuditLog>, docSnap.id);
        if (normalized) mergedRaw.push(normalized);
      });

      // Preserve any unsynced local-only entries (prefixed local_log_) without overwriting server history
      const localPending = getLocalAuditLogs().filter((l) => l.id.startsWith('local_log_'));
      const combined = dedupeAndSortAuditLogs([...mergedRaw, ...localPending], maxEntries);

      lastAuditFetchError = null;
      cachedAuditLogs = combined;
      saveLocalAuditLogs(combined);
      notifyLocalAuditLogs(combined);
      return combined;
    } catch (error: any) {
      const code = error?.code || '';
      if (code === 'permission-denied' && !auth.currentUser) {
        lastAuditFetchError =
          'Firebase 관리자 인증 세션이 연결되지 않아 서버 누적 감사로그를 불러올 수 없습니다. 우측 상단에서 Google 관리자 계정으로 다시 로그인해 주세요.';
      } else if (code === 'permission-denied') {
        lastAuditFetchError =
          '서버 감사로그 열람 권한이 거부되었습니다. 화이트리스트 관리자 권한을 확인해 주세요.';
      } else {
        lastAuditFetchError =
          '서버 감사로그 조회 중 오류가 발생하여 로컬 캐시 기록만 표시 중입니다.';
      }
      console.warn('Firestore fetchAuditLogs fallback to local cache:', error);
      // Do NOT freeze cachedAuditLogs on error so next modal open retries Firestore cleanly
      const local = getLocalAuditLogs().slice(0, maxEntries);
      notifyLocalAuditLogs(local);
      return local;
    } finally {
      auditLogsFetchInFlight = null;
    }
  })();

  return auditLogsFetchInFlight;
}
