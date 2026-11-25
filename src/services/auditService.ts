import {
  collection,
  doc,
  getCountFromServer,
  getDocs,
  limit,
  orderBy,
  query,
  setDoc,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { AuditLog } from '../types';

const AUDIT_COLLECTION = 'audit_logs';
const LOCAL_STORAGE_AUDIT_KEY = 'tabzone_audit_logs_cache';

// In-memory cache & deduplication (zero onSnapshot listeners)
let cachedAuditLogs: AuditLog[] | null = null;
let cachedAuditLogsCount: number | null = null;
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

function notifyLocalAuditLogs(logs: AuditLog[]) {
  auditListeners.forEach((listener) => {
    try {
      listener(logs);
    } catch {
      // Ignore listener errors
    }
  });
}

export function getLocalAuditLogs(): AuditLog[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_AUDIT_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // Ignore error
  }
  return [];
}

function saveLocalAuditLogs(logs: AuditLog[]) {
  try {
    localStorage.setItem(
      LOCAL_STORAGE_AUDIT_KEY,
      JSON.stringify(logs.slice(0, 150))
    );
  } catch {
    // Ignore error
  }
}

/**
 * Record an audit log entry (Updates local memory cache & count immediately — 0 extra reads)
 */
export async function createAuditLog(
  user: { uid: string; email: string },
  action: string,
  summary: string,
  details?: string
): Promise<void> {
  const logId = 'log_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
  const newLog: AuditLog = {
    id: logId,
    userId: user.uid,
    userEmail: user.email,
    timestamp: new Date().toISOString(),
    action,
    summary,
    details: details || '',
  };

  const base = cachedAuditLogs ?? getLocalAuditLogs();
  const next = [newLog, ...base].slice(0, 150);
  if (cachedAuditLogs !== null) {
    cachedAuditLogs = next;
  }
  if (cachedAuditLogsCount !== null) {
    cachedAuditLogsCount += 1;
  }
  saveLocalAuditLogs(next);
  notifyLocalAuditLogs(next);

  try {
    const logDoc = doc(db, AUDIT_COLLECTION, logId);
    await setDoc(logDoc, newLog);
  } catch (error) {
    console.warn('Firestore audit log setDoc notice, recorded locally:', error);
  }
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
      cachedAuditLogsCount = fallback;
      return fallback;
    } finally {
      auditCountFetchInFlight = null;
    }
  })();

  return auditCountFetchInFlight;
}

/**
 * Lazy one-shot fetch of recent audit logs using getDocs + orderBy + limit(50).
 * Replaces full-collection onSnapshot to eliminate massive unnecessary reads.
 */
export async function fetchAuditLogs(
  maxEntries = 50,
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
      const q = query(
        collection(db, AUDIT_COLLECTION),
        orderBy('timestamp', 'desc'),
        limit(maxEntries)
      );
      const snapshot = await getDocs(q);
      const logs: AuditLog[] = [];
      snapshot.forEach((docSnap) => {
        logs.push(docSnap.data() as AuditLog);
      });

      logs.sort((a, b) => (b.timestamp || '').localeCompare(a.timestamp || ''));
      const sliced = logs.slice(0, maxEntries);
      cachedAuditLogs = sliced;
      saveLocalAuditLogs(sliced);
      notifyLocalAuditLogs(sliced);
      return sliced;
    } catch (error) {
      console.warn('Firestore fetchAuditLogs fallback to local cache:', error);
      const local = getLocalAuditLogs().slice(0, maxEntries);
      cachedAuditLogs = local;
      return local;
    } finally {
      auditLogsFetchInFlight = null;
    }
  })();

  return auditLogsFetchInFlight;
}
