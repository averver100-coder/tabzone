import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  query,
  setDoc,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import { WhitelistUser } from '../types';
import { createAuditLog } from './auditService';
import {
  BUILTIN_ADMIN_EMAILS,
  invalidateWhitelistVerificationCache,
  isBuiltinAdmin,
  SUPER_ADMIN_EMAIL,
} from './authService';
import { triggerAutoBackupIfNeeded } from './backupService';

const WHITELIST_COLLECTION = 'whitelist';
const LOCAL_STORAGE_WHITELIST_KEY = 'tabzone_whitelist_cache';
const LOCAL_STORAGE_WHITELIST_TS_KEY = 'tabzone_whitelist_cache_ts';
const WHITELIST_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// In-memory cache & deduplication (zero onSnapshot listeners)
let cachedWhitelist: WhitelistUser[] | null = null;
let whitelistFetchInFlight: Promise<WhitelistUser[]> | null = null;

export function getDocIdForEmail(email: string): string {
  return email.trim().toLowerCase().replace(/[^a-zA-Z0-9]/g, '_');
}

function ensureAdmins(list: WhitelistUser[]): WhitelistUser[] {
  const result = [...list];
  BUILTIN_ADMIN_EMAILS.forEach((adminEmail) => {
    const exists = result.some(
      (u) => u.email.toLowerCase() === adminEmail.toLowerCase()
    );
    if (!exists) {
      const isSuper = adminEmail.toLowerCase() === SUPER_ADMIN_EMAIL.toLowerCase();
      result.unshift({
        email: adminEmail,
        name: isSuper ? '슈퍼관리자 (교육정보부)' : '에듀테크 총괄관리자 (상일미디어고)',
        role: 'superadmin',
        status: 'active',
        department: '교육정보부 총괄',
        createdAt: new Date().toISOString(),
        addedBy: '시스템 영구 보존',
      });
    }
  });
  return result;
}

export function getLocalWhitelist(): WhitelistUser[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_WHITELIST_KEY);
    if (raw) return ensureAdmins(JSON.parse(raw));
  } catch {
    // Ignore parse errors
  }
  return ensureAdmins([]);
}

function saveLocalWhitelist(users: WhitelistUser[]) {
  try {
    localStorage.setItem(LOCAL_STORAGE_WHITELIST_KEY, JSON.stringify(users));
    localStorage.setItem(LOCAL_STORAGE_WHITELIST_TS_KEY, String(Date.now()));
  } catch {
    // Ignore storage errors
  }
}

function isLocalWhitelistCacheFresh(): boolean {
  try {
    const tsRaw = localStorage.getItem(LOCAL_STORAGE_WHITELIST_TS_KEY);
    if (!tsRaw) return false;
    const ts = Number(tsRaw);
    return !Number.isNaN(ts) && Date.now() - ts < WHITELIST_CACHE_TTL_MS;
  } catch {
    return false;
  }
}

export function setCachedWhitelistFromRestore(users: WhitelistUser[]) {
  const finalList = ensureAdmins(users);
  cachedWhitelist = finalList;
  saveLocalWhitelist(finalList);
}

/**
 * One-shot fetch of whitelist using getDocs with in-memory cache.
 * Called lazily when Master Management modal is opened (not on kiosk boot).
 */
export async function fetchWhitelist(forceRefresh = false): Promise<WhitelistUser[]> {
  if (!forceRefresh && cachedWhitelist !== null) {
    return cachedWhitelist;
  }
  if (!forceRefresh && isLocalWhitelistCacheFresh()) {
    const local = getLocalWhitelist();
    if (local.length > 0) {
      cachedWhitelist = local;
      return local;
    }
  }
  if (!forceRefresh && whitelistFetchInFlight) {
    return whitelistFetchInFlight;
  }

  whitelistFetchInFlight = (async () => {
    try {
      const snapshot = await getDocs(query(collection(db, WHITELIST_COLLECTION)));
      const users: WhitelistUser[] = [];
      snapshot.forEach((docSnap) => {
        users.push(docSnap.data() as WhitelistUser);
      });

      users.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

      const finalList = ensureAdmins(users);
      cachedWhitelist = finalList;
      saveLocalWhitelist(finalList);
      return finalList;
    } catch (error) {
      console.warn('Firestore fetchWhitelist fallback to local cache:', error);
      const local = getLocalWhitelist();
      cachedWhitelist = local;
      return local;
    } finally {
      whitelistFetchInFlight = null;
    }
  })();

  return whitelistFetchInFlight;
}

/**
 * Add a new teacher to whitelist
 */
export async function addWhitelistUser(
  operator: { uid: string; email: string },
  newUser: {
    email: string;
    name: string;
    department: string;
    role?: 'admin' | 'superadmin';
  }
): Promise<void> {
  const normalizedEmail = newUser.email.trim().toLowerCase();
  const docId = getDocIdForEmail(normalizedEmail);
  const docRef = doc(db, WHITELIST_COLLECTION, docId);

  const userData: WhitelistUser = {
    email: normalizedEmail,
    name: newUser.name.trim(),
    department: newUser.department.trim() || '교무실',
    role: newUser.role || 'admin',
    status: 'active',
    createdAt: new Date().toISOString(),
    addedBy: operator.email,
  };

  const base = cachedWhitelist ?? getLocalWhitelist();
  const currentLocal = base.filter(
    (u) => u.email.toLowerCase() !== normalizedEmail
  );
  currentLocal.unshift(userData);
  const finalList = ensureAdmins(currentLocal);
  cachedWhitelist = finalList;
  saveLocalWhitelist(finalList);
  invalidateWhitelistVerificationCache(normalizedEmail);

  try {
    await setDoc(docRef, userData);
  } catch (error) {
    console.warn('Firestore setDoc notice for whitelist, stored in local cache:', error);
  }

  await createAuditLog(
    operator,
    '화이트리스트 등록',
    `교직원 계정 등록 (${userData.name} / ${userData.email})`,
    `권한: ${userData.role}, 부서: ${userData.department}`
  );

  triggerAutoBackupIfNeeded(operator, `화이트리스트 등록 (${userData.name})`).catch(() => {});
}

/**
 * Delete teacher from whitelist (Builtin admins are permanently preserved)
 */
export async function removeWhitelistUser(
  operator: { uid: string; email: string },
  emailToRemove: string
): Promise<void> {
  const normalizedEmail = emailToRemove.trim().toLowerCase();

  if (isBuiltinAdmin(normalizedEmail)) {
    throw new Error('기본 시스템 관리자 계정은 시스템 보안을 위해 삭제할 수 없습니다.');
  }

  const docId = getDocIdForEmail(normalizedEmail);
  const docRef = doc(db, WHITELIST_COLLECTION, docId);

  const base = cachedWhitelist ?? getLocalWhitelist();
  const updatedLocal = ensureAdmins(
    base.filter((u) => u.email.toLowerCase() !== normalizedEmail)
  );
  cachedWhitelist = updatedLocal;
  saveLocalWhitelist(updatedLocal);
  invalidateWhitelistVerificationCache(normalizedEmail);

  try {
    await deleteDoc(docRef);
  } catch (error) {
    console.warn('Firestore deleteDoc notice for whitelist, updated in local cache:', error);
  }

  await createAuditLog(
    operator,
    '화이트리스트 삭제',
    `교직원 계정 접근 권한 해제 (${normalizedEmail})`,
    `삭제 실행자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(operator, `화이트리스트 삭제 (${normalizedEmail})`).catch(() => {});
}
