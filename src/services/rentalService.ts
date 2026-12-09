import {
  collection,
  deleteDoc,
  doc,
  DocumentData,
  getCountFromServer,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  orderBy,
  query,
  QueryDocumentSnapshot,
  setDoc,
  startAfter,
  updateDoc,
  where,
} from 'firebase/firestore';
import { auth, db } from '../lib/firebase';
import { formatTimeHHMM } from '../lib/periodSchedule';
import { isValidSvgSignaturePath } from '../components/SignaturePad';
import { CartCapacity, CartType, Rental, RentalStatus } from '../types';
import { createAuditLog } from './auditService';
import { triggerAutoBackupIfNeeded } from './backupService';

export const CART_CAPACITY = 30; // 30 tablets each for A and B cart (Total 60)
export const RETURNED_HISTORY_PAGE_SIZE = 30;

const RENTALS_COLLECTION = 'rentals';
const LOCAL_STORAGE_RENTALS_KEY = 'tabzone_rentals_cache';

export interface RentalSummaryCounts {
  activeCount: number;
  returnedCount: number;
  totalCount: number;
}

export interface ReturnedRentalsPageResult {
  items: Rental[];
  hasMore: boolean;
}

// ============================================================================
// In-Memory Cache & Pagination State (Prevents Duplicate Firestore Reads)
// ============================================================================
let cachedActiveRentals: Rental[] | null = null;
let cachedReturnedRentals: Rental[] | null = null;
let returnedHistoryLoaded = false;
let hasMoreReturnedDocs = true;
const RETURNED_INDEX_FALLBACK_KEY = 'tabzone_returned_idx_fallback_v1';
let lastReturnedDocCursor: QueryDocumentSnapshot<DocumentData> | null = null;
let usedFallbackReturnedQuery = (() => {
  try {
    return (
      typeof localStorage !== 'undefined' &&
      localStorage.getItem(RETURNED_INDEX_FALLBACK_KEY) === '1'
    );
  } catch {
    return false;
  }
})();

let cachedSummaryCounts: RentalSummaryCounts | null = null;
let lastActiveRentalsSyncTs = 0;

let activeFetchInFlight: Promise<Rental[]> | null = null;
let returnedInitialFetchInFlight: Promise<ReturnedRentalsPageResult> | null = null;
let returnedMoreFetchInFlight: Promise<ReturnedRentalsPageResult> | null = null;
let summaryCountsInFlight: Promise<RentalSummaryCounts> | null = null;

export function getLastActiveRentalsSyncTs(): number {
  return lastActiveRentalsSyncTs;
}

function sortRentalsDesc(list: Rental[]): Rental[] {
  return [...list].sort((a, b) => {
    const tA = new Date(a.createdAt).getTime() || 0;
    const tB = new Date(b.createdAt).getTime() || 0;
    return tB - tA;
  });
}

export function uniqueRentals(list: Rental[]): Rental[] {
  const map = new Map<string, Rental>();
  for (const r of list) {
    if (r) {
      const key =
        r.id ||
        `${(r.teacherName || '').trim()}_${r.createdAt}_${(r.gradeClass || '').trim()}_${(
          r.period || ''
        ).trim()}`;
      map.set(key, r);
    }
  }
  return sortRentalsDesc(Array.from(map.values()));
}

function mergeRentalsById(primary: Rental[], secondary: Rental[]): Rental[] {
  const map = new Map<string, Rental>();
  for (const r of secondary) {
    if (r) {
      const key =
        r.id ||
        `${(r.teacherName || '').trim()}_${r.createdAt}_${(r.gradeClass || '').trim()}_${(
          r.period || ''
        ).trim()}`;
      map.set(key, r);
    }
  }
  for (const r of primary) {
    if (r) {
      const key =
        r.id ||
        `${(r.teacherName || '').trim()}_${r.createdAt}_${(r.gradeClass || '').trim()}_${(
          r.period || ''
        ).trim()}`;
      map.set(key, r);
    }
  }
  return sortRentalsDesc(Array.from(map.values()));
}

export function isStrictActiveRental(rental: Rental): boolean {
  return Boolean(
    rental &&
      rental.status === '대여 중' &&
      (!rental.returnedAt || rental.returnedAt === '') &&
      (rental.teacherName || '').trim().length > 0
  );
}

export function isExactTeacherMatch(rentalTeacher?: string | null, targetTeacher?: string | null): boolean {
  if (!rentalTeacher || !targetTeacher) return false;
  return rentalTeacher.trim().toLowerCase() === targetTeacher.trim().toLowerCase();
}

export function isActiveOrPartialRental(rental: Rental): boolean {
  if (!rental) return false;
  return isStrictActiveRental(rental) || isPartialUnreturnedRental(rental);
}

export function getLocalRentals(): Rental[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_RENTALS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? uniqueRentals(parsed) : [];
    }
  } catch {
    // Ignore error
  }
  return [];
}

function saveLocalRentals(rentals: Rental[]) {
  try {
    localStorage.setItem(
      LOCAL_STORAGE_RENTALS_KEY,
      JSON.stringify(uniqueRentals(rentals).slice(0, 200))
    );
  } catch {
    // Ignore error
  }
}

function syncCombinedCacheToLocalStorage() {
  const combined = getCachedCombinedRentals();
  saveLocalRentals(combined);
}

const PARTIAL_RESOLVED_NOTE_REGEX = /(잔여\s*회수\s*완료|전량\s*회수\s*완료|미반납\s*회수\s*완료|잔여\s*반납\s*완료)/;

/**
 * Parse unreturned tablet count from returnNotes (e.g. "1대 미반납", "2대 미반납", "미반납 3대").
 * Returns null if note mentions "미반납" without a specific tablet quantity (e.g. "S펜 분실/미반납").
 */
export function parseUnreturnedQuantityFromNotes(
  notes?: string | null,
  maxQuantity?: number
): number | null {
  if (!notes || !notes.trim()) return null;
  const text = notes.trim();
  const matchBefore = text.match(/(\d+)\s*대\s*미반납/);
  const matchAfter = text.match(/미반납\s*[:(\-]?\s*(\d+)\s*대/);
  const rawNum = matchBefore ? Number(matchBefore[1]) : matchAfter ? Number(matchAfter[1]) : NaN;
  if (Number.isNaN(rawNum) || rawNum <= 0) return null;
  if (typeof maxQuantity === 'number' && maxQuantity > 0) {
    return Math.min(rawNum, maxQuantity);
  }
  return rawNum;
}

/**
 * Single Source of Truth for evaluating partial-unreturned status across filters,
 * badges, capacity calculations, and the '잔여 반납 완료' action button.
 * Pure in-memory evaluation (0 Firestore reads).
 */
export function getPartialUnreturnedInfo(rental: Rental): {
  isPartialUnreturned: boolean;
  unreturnedCount: number | null;
  isResolvedPartial: boolean;
} {
  if (!rental || rental.status !== '반납 완료') {
    return { isPartialUnreturned: false, unreturnedCount: 0, isResolvedPartial: false };
  }

  const notes = (rental.returnNotes || '').trim();
  const hasResolvedNote = Boolean(notes) && PARTIAL_RESOLVED_NOTE_REGEX.test(notes);
  const hasResolvedFlag =
    rental.partialReturnResolved === true ||
    Boolean(rental.partialReturnResolvedAt && String(rental.partialReturnResolvedAt).trim());

  const hasExplicitQty =
    rental.unreturnedQuantity !== null &&
    rental.unreturnedQuantity !== undefined &&
    !Number.isNaN(Number(rental.unreturnedQuantity));
  const explicitQty = hasExplicitQty ? Number(rental.unreturnedQuantity) : null;

  // 1. Authoritative completion markers always win — resolved records never show as unreturned again
  if (hasResolvedFlag || explicitQty === 0 || hasResolvedNote) {
    return {
      isPartialUnreturned: false,
      unreturnedCount: 0,
      isResolvedPartial: hasResolvedFlag || hasResolvedNote,
    };
  }

  // 2. Authoritative numeric remaining unreturned quantity (> 0)
  if (explicitQty !== null && explicitQty > 0) {
    return {
      isPartialUnreturned: true,
      unreturnedCount: Math.min(
        explicitQty,
        Math.max(1, Number(rental.quantity) || explicitQty)
      ),
      isResolvedPartial: false,
    };
  }

  // 3. Legacy fallback for older records that recorded "N대 미반납" only in returnNotes
  if (!notes || !notes.includes('미반납')) {
    return { isPartialUnreturned: false, unreturnedCount: 0, isResolvedPartial: false };
  }

  const parsedCount = parseUnreturnedQuantityFromNotes(notes, Number(rental.quantity) || undefined);
  return {
    isPartialUnreturned: true,
    unreturnedCount: parsedCount,
    isResolvedPartial: false,
  };
}

export function isPartialUnreturnedRental(rental: Rental): boolean {
  return getPartialUnreturnedInfo(rental).isPartialUnreturned;
}

export interface PartialUnreturnedSummary {
  totalCount: number;
  totalTablets: number;
  cartACount: number;
  cartATablets: number;
  cartBCount: number;
  cartBTablets: number;
}

export function getPartialUnreturnedSummary(rentals: Rental[]): PartialUnreturnedSummary {
  let totalCount = 0;
  let totalTablets = 0;
  let cartACount = 0;
  let cartATablets = 0;
  let cartBCount = 0;
  let cartBTablets = 0;

  for (const rental of rentals) {
    const info = getPartialUnreturnedInfo(rental);
    if (!info.isPartialUnreturned) continue;
    const tablets = info.unreturnedCount && info.unreturnedCount > 0 ? info.unreturnedCount : 0;
    totalCount += 1;
    totalTablets += tablets;

    const isCart1 = rental.cartUsed === '보관함 1' || rental.cartUsed === 'A보관함';
    if (isCart1) {
      cartACount += 1;
      cartATablets += tablets;
    } else {
      cartBCount += 1;
      cartBTablets += tablets;
    }
  }

  return {
    totalCount,
    totalTablets,
    cartACount,
    cartATablets,
    cartBCount,
    cartBTablets,
  };
}

/**
 * Returns currently cached rentals in memory (active + loaded returned + locally cached unresolved partial returns)
 * without any Firestore read.
 */
export function getCachedCombinedRentals(): Rental[] {
  const active = cachedActiveRentals ?? [];
  const returned =
    cachedReturnedRentals !== null
      ? cachedReturnedRentals
      : getLocalRentals().filter((r) => isPartialUnreturnedRental(r));
  return mergeRentalsById(active, returned);
}

export function isReturnedHistoryLoaded(): boolean {
  return returnedHistoryLoaded;
}

export function getHasMoreReturnedRentals(): boolean {
  return hasMoreReturnedDocs;
}

/**
 * Replace in-memory rental caches after a backup restore without extra Firestore reads
 */
export function setCachedRentalsFromRestore(allRentals: Rental[]): void {
  const sorted = sortRentalsDesc(allRentals);
  cachedActiveRentals = sorted.filter((r) => r.status === '대여 중');
  cachedReturnedRentals = sorted.filter((r) => r.status === '반납 완료');
  returnedHistoryLoaded = true;
  hasMoreReturnedDocs = false;
  lastReturnedDocCursor = null;
  cachedSummaryCounts = {
    activeCount: cachedActiveRentals.length,
    returnedCount: cachedReturnedRentals.length,
    totalCount: sorted.length,
  };
  lastActiveRentalsSyncTs = Date.now();
  saveLocalRentals(sorted);
}

export interface RentalDbInspectionResult {
  requestedId: string;
  docId: string;
  exists: boolean;
  foundViaLegacyField: boolean;
  serverFields: {
    status: unknown;
    unreturnedQuantity: unknown;
    partialReturnResolved: unknown;
    partialReturnResolvedAt: unknown;
    partialReturnResolvedBy: unknown;
    returnNotes: unknown;
    returnedAt: unknown;
    remainingCount: unknown;
    partialReturn: unknown;
    updatedByEmail: unknown;
  } | null;
  evaluated: {
    isPartialUnreturned: boolean;
    unreturnedCount: number | null;
    isResolvedPartial: boolean;
  };
  diagnosis: string;
  wasStaleLocalCache: boolean;
  refreshedRental: Rental | null;
  checkedAt: string;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Reconcile any locally cached unresolved partial-unreturned records against live Firestore.
 * Cost: 0 reads if no local partial-unreturned records exist; 1 getDocFromServer per cached item (max 10).
 * Fixes cross-origin/cross-device stale localStorage zombies (e.g., resolved on preview, still cached on tab.srider.kr).
 */
export async function reconcileLocalPartialUnreturnedWithServer(): Promise<Rental[]> {
  const localPartials = getLocalRentals()
    .filter((r) => isPartialUnreturnedRental(r))
    .slice(0, 10);

  if (localPartials.length === 0) {
    return [];
  }

  const updatedList: Rental[] = [];
  const deletedIds = new Set<string>();
  const resolvedMap = new Map<string, Rental>();

  await Promise.all(
    localPartials.map(async (localItem) => {
      const targetId = (localItem.id || '').trim();
      if (!targetId) return;
      try {
        const docRef = doc(db, RENTALS_COLLECTION, targetId);
        let snap;
        try {
          snap = await getDocFromServer(docRef);
        } catch {
          snap = await getDoc(docRef);
        }

        if (!snap.exists()) {
          // Check legacy id field before concluding deleted
          const legacySnap = await getDocs(
            query(collection(db, RENTALS_COLLECTION), where('id', '==', targetId), limit(1))
          );
          if (legacySnap.empty) {
            deletedIds.add(targetId);
            console.info(
              `[TabZone][reconcilePartial] 서버에 문서 없음(삭제됨) → 로컬 캐시 제거: ${targetId}`
            );
            return;
          }
          const legacyDoc = legacySnap.docs[0];
          const fresh = { ...(legacyDoc.data() as Rental), id: legacyDoc.id };
          resolvedMap.set(targetId, fresh);
          updatedList.push(fresh);
          return;
        }

        const fresh = { ...(snap.data() as Rental), id: snap.id };
        resolvedMap.set(targetId, fresh);
        updatedList.push(fresh);
      } catch (err: any) {
        console.warn('[TabZone][reconcilePartial] 서버 확인 보류:', {
          id: targetId,
          code: err?.code,
          message: err?.message,
        });
      }
    })
  );

  if (deletedIds.size > 0 || resolvedMap.size > 0) {
    const existingLocal = getLocalRentals();
    const nextLocal = existingLocal
      .filter((r) => !deletedIds.has(r.id))
      .map((r) => resolvedMap.get(r.id) ?? r);
    saveLocalRentals(nextLocal);

    if (cachedReturnedRentals !== null) {
      cachedReturnedRentals = uniqueRentals(
        cachedReturnedRentals
          .filter((r) => !deletedIds.has(r.id))
          .map((r) => resolvedMap.get(r.id) ?? r)
      );
    }
    if (cachedActiveRentals !== null) {
      cachedActiveRentals = cachedActiveRentals.filter((r) => {
        if (deletedIds.has(r.id)) return false;
        const fresh = resolvedMap.get(r.id);
        return !fresh || fresh.status === '대여 중';
      });
    }
  }

  return updatedList;
}

/**
 * On-demand live Firestore document inspection for a rental record (1 getDocFromServer read).
 * Reports exact DB fields and why the '부분 미반납' badge is (or is not) shown.
 * If the server document is already resolved, immediately updates local caches so stale UI clears.
 */
export async function inspectRentalDocument(rental: Rental): Promise<RentalDbInspectionResult> {
  const requestedId = (rental?.id || '').trim();
  const checkedAt = new Date().toISOString();

  if (!requestedId) {
    return {
      requestedId: '',
      docId: '',
      exists: false,
      foundViaLegacyField: false,
      serverFields: null,
      evaluated: { isPartialUnreturned: false, unreturnedCount: 0, isResolvedPartial: false },
      diagnosis: '대여 기록에 고유 문서 ID가 없습니다.',
      wasStaleLocalCache: false,
      refreshedRental: null,
      checkedAt,
    };
  }

  try {
    const docRef = doc(db, RENTALS_COLLECTION, requestedId);
    let snap;
    try {
      snap = await getDocFromServer(docRef);
    } catch {
      snap = await getDoc(docRef);
    }

    let foundViaLegacyField = false;
    let rawData: Record<string, unknown> | null = null;
    let actualDocId = requestedId;

    if (snap.exists()) {
      rawData = snap.data() as Record<string, unknown>;
      actualDocId = snap.id;
    } else {
      const legacySnap = await getDocs(
        query(collection(db, RENTALS_COLLECTION), where('id', '==', requestedId), limit(1))
      );
      if (!legacySnap.empty) {
        foundViaLegacyField = true;
        actualDocId = legacySnap.docs[0].id;
        rawData = legacySnap.docs[0].data() as Record<string, unknown>;
      }
    }

    if (!rawData) {
      // Purge stale non-existent record from localStorage
      const cleanedLocal = getLocalRentals().filter((r) => r.id !== requestedId);
      saveLocalRentals(cleanedLocal);
      const missingResult: RentalDbInspectionResult = {
        requestedId,
        docId: requestedId,
        exists: false,
        foundViaLegacyField: false,
        serverFields: null,
        evaluated: { isPartialUnreturned: false, unreturnedCount: 0, isResolvedPartial: false },
        diagnosis: `Firestore rentals/${requestedId} 문서가 존재하지 않습니다. (로컬 캐시 잔존 기록일 가능성 → 로컬 캐시 정리 완료)`,
        wasStaleLocalCache: true,
        refreshedRental: null,
        checkedAt,
      };
      console.info('[TabZone][DB조회] 문서 미존재:', missingResult);
      return missingResult;
    }

    const freshRental: Rental = {
      ...(rawData as unknown as Rental),
      id: actualDocId,
    };
    const evaluated = getPartialUnreturnedInfo(freshRental);
    const localWasPartial = isPartialUnreturnedRental(rental);
    const wasStaleLocalCache = localWasPartial && !evaluated.isPartialUnreturned;

    // Synchronize local caches with live server document immediately
    const nextLocal = uniqueRentals([
      freshRental,
      ...getLocalRentals().filter((r) => r.id !== requestedId && r.id !== actualDocId),
    ]);
    saveLocalRentals(nextLocal);
    if (cachedReturnedRentals !== null) {
      cachedReturnedRentals = uniqueRentals([
        freshRental,
        ...cachedReturnedRentals.filter((r) => r.id !== requestedId && r.id !== actualDocId),
      ]);
    }

    const serverFields = {
      status: rawData.status ?? null,
      unreturnedQuantity:
        'unreturnedQuantity' in rawData ? rawData.unreturnedQuantity : '(필드 없음)',
      partialReturnResolved:
        'partialReturnResolved' in rawData ? rawData.partialReturnResolved : '(필드 없음)',
      partialReturnResolvedAt:
        'partialReturnResolvedAt' in rawData ? rawData.partialReturnResolvedAt : '(필드 없음)',
      partialReturnResolvedBy:
        'partialReturnResolvedBy' in rawData ? rawData.partialReturnResolvedBy : '(필드 없음)',
      returnNotes: 'returnNotes' in rawData ? rawData.returnNotes : '(필드 없음)',
      returnedAt: 'returnedAt' in rawData ? rawData.returnedAt : '(필드 없음)',
      remainingCount: 'remainingCount' in rawData ? rawData.remainingCount : '(필드 없음)',
      partialReturn: 'partialReturn' in rawData ? rawData.partialReturn : '(필드 없음)',
      updatedByEmail: 'updatedByEmail' in rawData ? rawData.updatedByEmail : '(필드 없음)',
    };

    let diagnosis = '';
    if (!evaluated.isPartialUnreturned) {
      diagnosis = wasStaleLocalCache
        ? '서버 DB는 이미 전량 회수 완료 상태이나, 이 브라우저의 이전 localStorage 캐시가 남아 표시되었습니다. 방금 서버 최신 상태로 자동 동기화했습니다.'
        : '서버 DB 기준 전량 반납 완료 상태입니다.';
    } else if (
      typeof rawData.unreturnedQuantity === 'number' &&
      rawData.unreturnedQuantity > 0
    ) {
      diagnosis = `서버 DB의 unreturnedQuantity=${rawData.unreturnedQuantity}, partialReturnResolved=${String(
        rawData.partialReturnResolved
      )} 값이 미회수 상태로 남아 있어 '부분 미반납' 배지가 표시됩니다.`;
    } else if (
      typeof rawData.returnNotes === 'string' &&
      rawData.returnNotes.includes('미반납')
    ) {
      diagnosis = `서버 DB의 returnNotes="${rawData.returnNotes}"에 '미반납' 문구가 있고 partialReturnResolved/unreturnedQuantity=0 완료 필드가 아직 기록되지 않아 '부분 미반납' 배지가 표시됩니다.`;
    } else {
      diagnosis = '서버 DB 필드가 미반납 상태로 판정되었습니다.';
    }

    const result: RentalDbInspectionResult = {
      requestedId,
      docId: actualDocId,
      exists: true,
      foundViaLegacyField,
      serverFields,
      evaluated,
      diagnosis,
      wasStaleLocalCache,
      refreshedRental: freshRental,
      checkedAt,
    };
    console.info('[TabZone][DB조회] 대여 문서 실시간 필드:', result);
    return result;
  } catch (error: any) {
    const errorCode = error?.code || 'unknown';
    const errorMessage = error?.message || String(error);
    console.error('[TabZone][DB조회] 실패:', {
      requestedId,
      code: errorCode,
      message: errorMessage,
      error,
    });
    return {
      requestedId,
      docId: requestedId,
      exists: false,
      foundViaLegacyField: false,
      serverFields: null,
      evaluated: getPartialUnreturnedInfo(rental),
      diagnosis: `Firestore 실시간 조회 실패 [${errorCode}]: ${errorMessage}`,
      wasStaleLocalCache: false,
      refreshedRental: null,
      checkedAt,
      errorCode,
      errorMessage,
    };
  }
}

/**
 * 1. Fetch ONLY currently active rentals ('대여 중') using one-shot getDocs.
 * Uses in-memory cache and in-flight deduplication to avoid duplicate reads.
 * Also reconciles any locally cached unresolved partial-unreturned records against live Firestore.
 */
export async function fetchActiveRentals(forceRefresh = false): Promise<Rental[]> {
  if (!forceRefresh && cachedActiveRentals !== null) {
    return cachedActiveRentals;
  }
  if (!forceRefresh && activeFetchInFlight) {
    return activeFetchInFlight;
  }

  activeFetchInFlight = (async () => {
    try {
      const q = query(
        collection(db, RENTALS_COLLECTION),
        where('status', '==', '대여 중')
      );
      const [snapshot] = await Promise.all([
        getDocs(q),
        reconcileLocalPartialUnreturnedWithServer(),
      ]);
      const list: Rental[] = [];
      snapshot.forEach((docSnap) => {
        const item = docSnap.data() as Rental;
        if (item && (docSnap.id || item.id)) {
          list.push({ ...item, id: docSnap.id });
        }
      });

      const sorted = uniqueRentals(list);
      cachedActiveRentals = sorted;
      lastActiveRentalsSyncTs = Date.now();

      // Keep local summary counts aligned with actual active count
      if (cachedSummaryCounts) {
        cachedSummaryCounts = {
          ...cachedSummaryCounts,
          activeCount: sorted.length,
          totalCount: sorted.length + cachedSummaryCounts.returnedCount,
        };
      }

      syncCombinedCacheToLocalStorage();
      return sorted;
    } catch (error) {
      console.warn('Firestore fetchActiveRentals fallback to local cache:', error);
      const localActive = getLocalRentals().filter((r) => r.status === '대여 중');
      cachedActiveRentals = localActive;
      return localActive;
    } finally {
      activeFetchInFlight = null;
    }
  })();

  return activeFetchInFlight;
}

/**
 * 2. Fetch summary counts using Firestore aggregation getCountFromServer
 * (Counts returned documents server-side with minimal read cost instead of reading all docs)
 */
export async function fetchRentalSummaryCounts(
  forceRefresh = false
): Promise<RentalSummaryCounts> {
  if (!forceRefresh && cachedSummaryCounts !== null) {
    return cachedSummaryCounts;
  }
  if (!forceRefresh && summaryCountsInFlight) {
    return summaryCountsInFlight;
  }

  summaryCountsInFlight = (async () => {
    try {
      const returnedCountQuery = query(
        collection(db, RENTALS_COLLECTION),
        where('status', '==', '반납 완료')
      );

      let activeCount: number;
      if (cachedActiveRentals !== null) {
        activeCount = cachedActiveRentals.length;
      } else {
        const activeCountSnap = await getCountFromServer(
          query(collection(db, RENTALS_COLLECTION), where('status', '==', '대여 중'))
        );
        activeCount = activeCountSnap.data().count;
      }

      const returnedCountSnap = await getCountFromServer(returnedCountQuery);
      const returnedCount = returnedCountSnap.data().count;

      const summary: RentalSummaryCounts = {
        activeCount,
        returnedCount,
        totalCount: activeCount + returnedCount,
      };
      cachedSummaryCounts = summary;
      return summary;
    } catch (error) {
      console.warn('Firestore getCountFromServer fallback to local calculation:', error);
      const combined =
        cachedActiveRentals !== null || cachedReturnedRentals !== null
          ? getCachedCombinedRentals()
          : getLocalRentals();
      const activeCount = combined.filter((r) => r.status === '대여 중').length;
      const returnedCount = combined.filter((r) => r.status === '반납 완료').length;
      const fallback: RentalSummaryCounts = {
        activeCount,
        returnedCount,
        totalCount: activeCount + returnedCount,
      };
      cachedSummaryCounts = fallback;
      return fallback;
    } finally {
      summaryCountsInFlight = null;
    }
  })();

  return summaryCountsInFlight;
}

/**
 * Internal helper to query a page of returned rentals with strict limit(pageSize)
 * and automatic single-field index fallback if composite (status + createdAt) index is absent.
 */
async function queryReturnedRentalsPage(
  pageSize: number,
  cursor: QueryDocumentSnapshot<DocumentData> | null
): Promise<{
  items: Rental[];
  lastDoc: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}> {
  const runFallbackQuery = async () => {
    usedFallbackReturnedQuery = true;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(RETURNED_INDEX_FALLBACK_KEY, '1');
      }
    } catch {
      // Ignore storage error
    }
    const constraints = cursor
      ? [orderBy('createdAt', 'desc'), startAfter(cursor), limit(pageSize)]
      : [orderBy('createdAt', 'desc'), limit(pageSize)];
    const snap = await getDocs(query(collection(db, RENTALS_COLLECTION), ...constraints));
    const items: Rental[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data() as Rental;
      if (data && (docSnap.id || data.id) && data.status === '반납 완료') {
        items.push({ ...data, id: docSnap.id });
      }
    });
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : cursor;
    return {
      items,
      lastDoc,
      hasMore: snap.docs.length === pageSize,
    };
  };

  if (usedFallbackReturnedQuery) {
    return runFallbackQuery();
  }

  try {
    const constraints = cursor
      ? [
          where('status', '==', '반납 완료'),
          orderBy('createdAt', 'desc'),
          startAfter(cursor),
          limit(pageSize),
        ]
      : [
          where('status', '==', '반납 완료'),
          orderBy('createdAt', 'desc'),
          limit(pageSize),
        ];

    const snap = await getDocs(query(collection(db, RENTALS_COLLECTION), ...constraints));
    const items: Rental[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data() as Rental;
      if (data && (docSnap.id || data.id)) {
        items.push({ ...data, id: docSnap.id });
      }
    });
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : cursor;
    return {
      items,
      lastDoc,
      hasMore: snap.docs.length === pageSize,
    };
  } catch (err) {
    console.warn('Returned rentals composite index fallback (limit 30):', err);
    return runFallbackQuery();
  }
}

/**
 * 3. Lazy-load the first page (limit 30) of returned rentals when history tab/modal opens.
 * Returns cached list immediately if already loaded unless forceRefresh is true.
 */
export async function fetchInitialReturnedRentals(
  pageSize = RETURNED_HISTORY_PAGE_SIZE,
  forceRefresh = false
): Promise<ReturnedRentalsPageResult> {
  if (!forceRefresh && returnedHistoryLoaded && cachedReturnedRentals !== null) {
    return {
      items: cachedReturnedRentals,
      hasMore: hasMoreReturnedDocs,
    };
  }
  if (!forceRefresh && returnedInitialFetchInFlight) {
    return returnedInitialFetchInFlight;
  }

  returnedInitialFetchInFlight = (async () => {
    try {
      const { items, lastDoc, hasMore } = await queryReturnedRentalsPage(pageSize, null);
      const sorted = sortRentalsDesc(items);
      cachedReturnedRentals = sorted;
      lastReturnedDocCursor = lastDoc;
      hasMoreReturnedDocs = hasMore;
      returnedHistoryLoaded = true;

      if (!hasMore && cachedSummaryCounts) {
        cachedSummaryCounts = {
          ...cachedSummaryCounts,
          returnedCount: sorted.length,
          totalCount: cachedSummaryCounts.activeCount + sorted.length,
        };
      }

      syncCombinedCacheToLocalStorage();
      return { items: sorted, hasMore };
    } catch (error) {
      console.warn('Firestore fetchInitialReturnedRentals fallback to local cache:', error);
      const localReturned = getLocalRentals()
        .filter((r) => r.status === '반납 완료')
        .slice(0, pageSize);
      cachedReturnedRentals = localReturned;
      returnedHistoryLoaded = true;
      hasMoreReturnedDocs = false;
      return { items: localReturned, hasMore: false };
    } finally {
      returnedInitialFetchInFlight = null;
    }
  })();

  return returnedInitialFetchInFlight;
}

/**
 * 4. Load the next page (30 more) of returned rentals via cursor pagination (startAfter).
 */
export async function fetchMoreReturnedRentals(
  pageSize = RETURNED_HISTORY_PAGE_SIZE
): Promise<ReturnedRentalsPageResult> {
  if (!returnedHistoryLoaded) {
    return fetchInitialReturnedRentals(pageSize, false);
  }
  if (!hasMoreReturnedDocs || !lastReturnedDocCursor) {
    return {
      items: cachedReturnedRentals ?? [],
      hasMore: false,
    };
  }
  if (returnedMoreFetchInFlight) {
    return returnedMoreFetchInFlight;
  }

  returnedMoreFetchInFlight = (async () => {
    try {
      const { items, lastDoc, hasMore } = await queryReturnedRentalsPage(
        pageSize,
        lastReturnedDocCursor
      );
      const merged = mergeRentalsById(items, cachedReturnedRentals ?? []);
      cachedReturnedRentals = merged;
      lastReturnedDocCursor = lastDoc;
      hasMoreReturnedDocs = hasMore;

      syncCombinedCacheToLocalStorage();
      return { items: merged, hasMore };
    } catch (error) {
      console.warn('Firestore fetchMoreReturnedRentals error:', error);
      return {
        items: cachedReturnedRentals ?? [],
        hasMore: hasMoreReturnedDocs,
      };
    } finally {
      returnedMoreFetchInFlight = null;
    }
  })();

  return returnedMoreFetchInFlight;
}

/**
 * Calculate available capacity for A and B storage units from local loaded active & partial-unreturned rentals
 */
export function calculateCartCapacities(rentals: Rental[]): {
  cartA: CartCapacity;
  cartB: CartCapacity;
  totalAvailable: number;
} {
  const deduplicated = uniqueRentals(rentals);
  const activeRentals = deduplicated.filter((r) => isStrictActiveRental(r));
  const partialSummary = getPartialUnreturnedSummary(deduplicated);

  const rentedA =
    activeRentals
      .filter((r) => r.cartUsed === '보관함 1' || r.cartUsed === 'A보관함')
      .reduce((sum, r) => sum + (Number(r.quantity) || 0), 0) + partialSummary.cartATablets;

  const rentedB =
    activeRentals
      .filter((r) => r.cartUsed === '보관함 2' || r.cartUsed === 'B보관함')
      .reduce((sum, r) => sum + (Number(r.quantity) || 0), 0) + partialSummary.cartBTablets;

  const availableA = Math.max(0, CART_CAPACITY - rentedA);
  const availableB = Math.max(0, CART_CAPACITY - rentedB);

  return {
    cartA: {
      total: CART_CAPACITY,
      rented: rentedA,
      available: availableA,
    },
    cartB: {
      total: CART_CAPACITY,
      rented: rentedB,
      available: availableB,
    },
    totalAvailable: availableA + availableB,
  };
}

/**
 * Determine recommended storage unit (Cart) based on last rental (Alternating usage)
 */
export function getRecommendedCart(rentals: Rental[]): CartType {
  if (!rentals || rentals.length === 0) {
    return '보관함 1';
  }

  const lastRental = rentals[0];
  if (lastRental && (lastRental.cartUsed === '보관함 1' || lastRental.cartUsed === 'A보관함')) {
    return '보관함 2';
  }
  return '보관함 1';
}

/**
 * Check if current time is after 16:30 (4:30 PM)
 */
export function isPastClosingTime(): boolean {
  const now = new Date();
  const hours = now.getHours();
  const minutes = now.getMinutes();
  return hours > 16 || (hours === 16 && minutes >= 30);
}

/**
 * Register a new tablet rental (Updates memory cache & local state immediately — 0 extra reads)
 */
export async function createRental(
  operator: { uid: string; email: string },
  data: {
    period: string;
    gradeClass: string;
    teacherName: string;
    studentRep: string;
    cartUsed: CartType;
    quantity: number;
    approver: string;
    expectedReturnAt?: string | null;
    studentSignature?: string | null;
  }
): Promise<Rental> {
  const rentalId = 'rent_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
  const docRef = doc(db, RENTALS_COLLECTION, rentalId);

  const safeExpectedReturnAt =
    data.expectedReturnAt && !Number.isNaN(new Date(data.expectedReturnAt).getTime())
      ? new Date(data.expectedReturnAt).toISOString()
      : null;
  const safeStudentSignature = isValidSvgSignaturePath(data.studentSignature)
    ? data.studentSignature!.trim()
    : null;

  const newRental: Rental = {
    id: rentalId,
    createdAt: new Date().toISOString(),
    period: data.period.trim(),
    gradeClass: data.gradeClass.trim(),
    teacherName: data.teacherName.trim(),
    studentRep: data.studentRep.trim(),
    cartUsed: data.cartUsed,
    quantity: Math.min(30, Math.max(1, Number(data.quantity) || 20)),
    approver: data.approver.trim(),
    status: '대여 중',
    expectedReturnAt: safeExpectedReturnAt,
    extendedCount: 0,
    studentSignature: safeStudentSignature,
    returnedAt: null,
    createdByEmail: operator.email,
  };

  // Immediately update in-memory cache & summary counts without re-reading Firestore
  cachedActiveRentals = [
    newRental,
    ...(cachedActiveRentals ?? []).filter((r) => r.id !== newRental.id),
  ];
  if (cachedSummaryCounts) {
    cachedSummaryCounts = {
      activeCount: cachedActiveRentals.length,
      returnedCount: cachedSummaryCounts.returnedCount,
      totalCount: cachedActiveRentals.length + cachedSummaryCounts.returnedCount,
    };
  }
  syncCombinedCacheToLocalStorage();

  try {
    await setDoc(docRef, newRental);
  } catch (error) {
    console.error('Firestore setDoc notice for rental, preserved locally:', error);
  }

  const expectedLabel = safeExpectedReturnAt
    ? `, 반납예정: ${formatTimeHHMM(safeExpectedReturnAt)}`
    : '';
  const signLabel = safeStudentSignature ? ', 수령서명: 완료' : '';

  await createAuditLog(
    operator,
    '대여 등록',
    `${data.teacherName} 선생님 (${data.gradeClass}) ${data.cartUsed} ${newRental.quantity}대 대여`,
    `교시: ${data.period}${expectedLabel}, 승인: ${data.approver}, 수령학생: ${newRental.studentRep}${signLabel}`
  );

  triggerAutoBackupIfNeeded(
    operator,
    `신규 대여 등록 (${data.teacherName} / ${data.gradeClass})`
  ).catch(() => {});

  return newRental;
}

/**
 * Extend an active rental for consecutive class / extra time.
 * Performs a single Firestore updateDoc (1 write, 0 reads) and immediately syncs local state & cache.
 */
export async function extendRental(
  operator: { uid: string; email: string },
  rental: Rental,
  extensionData: {
    period: string;
    expectedReturnAt: string;
  }
): Promise<Rental> {
  const docRef = doc(db, RENTALS_COLLECTION, rental.id);
  const nextPeriod = (extensionData.period || rental.period).trim().slice(0, 50);
  const nextExpectedIso = new Date(extensionData.expectedReturnAt).toISOString();
  const nextExtendedCount = (Number(rental.extendedCount) || 0) + 1;

  const updatedRental: Rental = {
    ...rental,
    period: nextPeriod,
    expectedReturnAt: nextExpectedIso,
    extendedCount: nextExtendedCount,
    updatedByEmail: operator.email,
  };

  // Immediately update active cache & localStorage without any Firestore read
  cachedActiveRentals = sortRentalsDesc([
    updatedRental,
    ...(cachedActiveRentals ?? []).filter((r) => r.id !== rental.id),
  ]);
  syncCombinedCacheToLocalStorage();

  try {
    await updateDoc(docRef, {
      period: nextPeriod,
      expectedReturnAt: nextExpectedIso,
      extendedCount: nextExtendedCount,
      updatedByEmail: operator.email,
    });
  } catch (error) {
    console.warn('Firestore extendRental updateDoc notice, updated locally:', error);
  }

  const nextHHMM = formatTimeHHMM(nextExpectedIso);
  await createAuditLog(
    operator,
    '대여 연장',
    `${rental.teacherName} 선생님 (${rental.gradeClass}) ${rental.cartUsed} ${rental.quantity}대 연강 연장 (${nextPeriod} / ~${nextHHMM})`,
    `기존교시: ${rental.period} → 변경교시: ${nextPeriod}, 예정반납: ${nextHHMM}, 연장횟수: ${nextExtendedCount}회, 처리자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(
    operator,
    `태블릿 연강 연장 (${rental.teacherName} / ${rental.gradeClass} → ${nextPeriod})`
  ).catch(() => {});

  return updatedRental;
}

/**
 * Process return for a rental (Updates memory cache & summary counts immediately — 0 extra reads)
 */
export async function returnRental(
  operator: { uid: string; email: string },
  rental: Rental,
  returnData?: {
    returnApprover?: string;
    returnNotes?: string;
  }
): Promise<Rental> {
  const docRef = doc(db, RENTALS_COLLECTION, rental.id);
  const returnedAt = new Date().toISOString();
  const returnApprover = (returnData?.returnApprover || rental.approver || '').trim();
  const returnNotes = (returnData?.returnNotes || '').trim() || null;

  const hasUnreturnedInNotes =
    Boolean(returnNotes) &&
    returnNotes!.includes('미반납') &&
    !PARTIAL_RESOLVED_NOTE_REGEX.test(returnNotes!);
  const parsedUnreturnedQty = hasUnreturnedInNotes
    ? parseUnreturnedQuantityFromNotes(returnNotes, Number(rental.quantity) || undefined)
    : null;

  const updatedRental: Rental = {
    ...rental,
    status: '반납 완료',
    returnedAt,
    returnApprover,
    returnNotes,
    ...(hasUnreturnedInNotes
      ? {
          unreturnedQuantity: parsedUnreturnedQty,
          partialReturnResolved: false,
        }
      : {
          unreturnedQuantity: 0,
          partialReturnResolved: true,
        }),
    updatedByEmail: operator.email,
  };

  // Move from active cache to returned cache immediately (zero Firestore re-read)
  cachedActiveRentals = (cachedActiveRentals ?? []).filter((r) => r.id !== rental.id);
  const baseReturned =
    cachedReturnedRentals ?? getLocalRentals().filter((r) => isPartialUnreturnedRental(r));
  cachedReturnedRentals = sortRentalsDesc([
    updatedRental,
    ...baseReturned.filter((r) => r.id !== rental.id),
  ]);

  if (cachedSummaryCounts) {
    const nextReturned =
      rental.status === '대여 중'
        ? cachedSummaryCounts.returnedCount + 1
        : cachedSummaryCounts.returnedCount;
    cachedSummaryCounts = {
      activeCount: cachedActiveRentals.length,
      returnedCount: nextReturned,
      totalCount: cachedActiveRentals.length + nextReturned,
    };
  }
  syncCombinedCacheToLocalStorage();

  try {
    await updateDoc(docRef, {
      status: '반납 완료',
      returnedAt,
      returnApprover,
      returnNotes,
      unreturnedQuantity: hasUnreturnedInNotes ? parsedUnreturnedQty : 0,
      partialReturnResolved: !hasUnreturnedInNotes,
      updatedByEmail: operator.email,
    });
  } catch (error) {
    console.warn('Firestore return updateDoc notice, updated locally:', error);
  }

  const memoText = returnNotes ? ` [비고: ${returnNotes}]` : '';
  await createAuditLog(
    operator,
    hasUnreturnedInNotes ? '부분 반납 (미반납)' : '반납 완료',
    `${rental.teacherName} 선생님 (${rental.gradeClass}) ${rental.cartUsed} ${rental.quantity}대 반납 확인${memoText}`,
    `반납시각: ${new Date(returnedAt).toLocaleTimeString('ko-KR')}, 대여승인자: ${rental.approver}, 반납승인자: ${returnApprover}${
      returnNotes ? `, 특이사항: ${returnNotes}` : ''
    }, 처리자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(
    operator,
    `태블릿 반납 완료 (${rental.teacherName} / ${rental.gradeClass})`
  ).catch(() => {});

  return updatedRental;
}

/**
 * Mark remaining partial-unreturned items as fully recovered in Firestore FIRST.
 * Guarantees the original rental document is updated before updating local state/cache
 * or writing an audit log. Throws a descriptive error if the document is missing or update fails.
 */
export async function completePartialReturn(
  operator: { uid: string; email: string; displayName?: string },
  rental: Rental
): Promise<Rental> {
  const targetId = (rental?.id || '').trim();
  if (!targetId) {
    throw new Error('잔여 반납 완료 처리할 대여 기록의 고유 ID를 확인할 수 없습니다.');
  }

  const resolvedAt = new Date().toISOString();
  const resolvedBy = (
    (operator.displayName || '').trim() ||
    rental.returnApprover ||
    rental.approver ||
    operator.email
  ).slice(0, 128);
  const resolvedTimeLabel = formatTimeHHMM(resolvedAt);
  const partialInfo = getPartialUnreturnedInfo(rental);

  const existingNotes = (rental.returnNotes || '').trim();
  const resolvedSuffix = `잔여 회수 완료 (${resolvedTimeLabel})`;
  const rawNextNotes = existingNotes
    ? PARTIAL_RESOLVED_NOTE_REGEX.test(existingNotes)
      ? existingNotes
      : `${existingNotes} → ${resolvedSuffix}`
    : resolvedSuffix;
  const nextReturnNotes =
    rawNextNotes.length <= 200
      ? rawNextNotes
      : `${existingNotes.slice(0, Math.max(0, 200 - resolvedSuffix.length - 4))}… → ${resolvedSuffix}`.slice(
          0,
          200
        );

  const resolvedReturnedAt = rental.returnedAt || resolvedAt;
  const resolvedReturnApprover = (rental.returnApprover || resolvedBy).slice(0, 50);

  const updatePayload = {
    status: '반납 완료' as RentalStatus,
    returnedAt: resolvedReturnedAt,
    returnApprover: resolvedReturnApprover,
    returnNotes: nextReturnNotes,
    unreturnedQuantity: 0,
    partialReturnResolved: true,
    partialReturnResolvedAt: resolvedAt,
    partialReturnResolvedBy: resolvedBy,
    updatedByEmail: operator.email,
  };

  let authoritativeId = targetId;
  let verifiedServerData: Record<string, unknown> | null = null;

  console.info('[TabZone][completePartialReturn] Firestore updateDoc 시작:', {
    docId: targetId,
    authUserEmail: auth.currentUser?.email || null,
    operatorEmail: operator.email,
    payload: updatePayload,
  });

  // 1. Update original Firestore document FIRST — never mutate local cache or write audit logs on failure
  try {
    const docRef = doc(db, RENTALS_COLLECTION, targetId);
    let updatedRef = docRef;
    try {
      await updateDoc(docRef, updatePayload);
    } catch (directError: any) {
      if (directError?.code === 'not-found') {
        // Fallback: locate legacy/migrated document whose stored `id` field matches targetId
        const legacySnap = await getDocs(
          query(collection(db, RENTALS_COLLECTION), where('id', '==', targetId), limit(5))
        );
        if (legacySnap.empty) {
          const notFoundErr: any = new Error(
            `[not-found] 서버에서 원본 대여 문서를 찾을 수 없습니다 (ID: ${targetId}). 이미 삭제되었거나 동기화되지 않은 기록입니다.`
          );
          notFoundErr.code = 'not-found';
          throw notFoundErr;
        }
        await Promise.all(
          legacySnap.docs.map((matchedDoc) => updateDoc(matchedDoc.ref, updatePayload))
        );
        authoritativeId = legacySnap.docs[0].id;
        updatedRef = legacySnap.docs[0].ref;
      } else {
        throw directError;
      }
    }

    // Read back committed server document (1 targeted read) to verify exact persisted DB fields
    try {
      const verifySnap = await getDocFromServer(updatedRef);
      if (verifySnap.exists()) {
        verifiedServerData = verifySnap.data() as Record<string, unknown>;
      }
    } catch {
      const verifySnap = await getDoc(updatedRef).catch(() => null);
      if (verifySnap?.exists()) {
        verifiedServerData = verifySnap.data() as Record<string, unknown>;
      }
    }

    console.info('[TabZone][completePartialReturn] Firestore updateDoc 성공:', {
      docId: authoritativeId,
      verifiedFields: verifiedServerData
        ? {
            status: verifiedServerData.status,
            unreturnedQuantity: verifiedServerData.unreturnedQuantity,
            partialReturnResolved: verifiedServerData.partialReturnResolved,
            partialReturnResolvedAt: verifiedServerData.partialReturnResolvedAt,
            partialReturnResolvedBy: verifiedServerData.partialReturnResolvedBy,
            returnNotes: verifiedServerData.returnNotes,
            remainingCount: verifiedServerData.remainingCount ?? null,
            partialReturn: verifiedServerData.partialReturn ?? null,
          }
        : updatePayload,
    });
  } catch (error: any) {
    const code = error?.code || 'unknown';
    const rawMessage = error?.message || String(error);
    console.error('[TabZone][completePartialReturn] Firestore updateDoc 실패:', {
      docId: targetId,
      code,
      message: rawMessage,
      authUserEmail: auth.currentUser?.email || null,
      error,
    });
    if (code === 'permission-denied') {
      throw new Error(
        `[permission-denied] 서버 보안 규칙에 의해 원본 대여 문서 갱신이 거부되었습니다 (${rawMessage}). 최신 앱 버전 배포 여부와 관리자 로그인 상태를 확인해 주세요.`
      );
    }
    if (code === 'not-found' && rawMessage.includes('원본 대여 문서를 찾을 수 없습니다')) {
      throw error;
    }
    throw new Error(
      `[${code}] 원본 대여 문서 상태를 서버에 저장하지 못했습니다 (${rawMessage}). 잠시 후 다시 시도해 주세요.`
    );
  }

  const updatedRental: Rental = {
    ...rental,
    id: authoritativeId,
    ...updatePayload,
  };

  // 2. Only AFTER Firestore updateDoc succeeds, update in-memory caches & localStorage cleanly
  if (cachedActiveRentals !== null) {
    cachedActiveRentals = cachedActiveRentals.filter(
      (r) => r.id !== targetId && r.id !== authoritativeId
    );
  }

  if (cachedReturnedRentals !== null) {
    cachedReturnedRentals = uniqueRentals([
      updatedRental,
      ...cachedReturnedRentals.filter((r) => r.id !== targetId && r.id !== authoritativeId),
    ]);
    syncCombinedCacheToLocalStorage();
  } else {
    const cleanedLocal = getLocalRentals().filter(
      (r) => r.id !== targetId && r.id !== authoritativeId
    );
    saveLocalRentals(uniqueRentals([updatedRental, ...cleanedLocal]));
  }

  const tabletDetail =
    partialInfo.unreturnedCount && partialInfo.unreturnedCount > 0
      ? `잔여 ${partialInfo.unreturnedCount}대 전량 회수`
      : '미반납 잔여 건 회수 완료';

  // 3. Append immutable audit log ONLY after Firestore document update succeeded
  await createAuditLog(
    operator,
    '잔여 반납 완료',
    `${rental.teacherName} 선생님 (${rental.gradeClass}) ${rental.cartUsed} ${tabletDetail}`,
    `문서ID: ${authoritativeId}, 회수시각: ${new Date(resolvedAt).toLocaleTimeString('ko-KR')}, 확인자: ${resolvedBy}, 기존비고: ${
      existingNotes || '-'
    }, 처리자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(
    operator,
    `잔여 반납 완료 (${rental.teacherName} / ${rental.gradeClass})`
  ).catch(() => {});

  return updatedRental;
}

export interface RentalUpdateInput {
  period: string;
  gradeClass: string;
  teacherName: string;
  studentRep: string;
  cartUsed: CartType;
  quantity: number;
  approver: string;
  status: RentalStatus;
  returnedAt?: string | null;
  returnApprover?: string | null;
  returnNotes?: string | null;
}

/**
 * Update rental and/or return details by Admin / Superadmin (0 extra Firestore reads)
 */
export async function updateRentalRecord(
  operator: { uid: string; email: string },
  originalRental: Rental,
  updates: RentalUpdateInput
): Promise<Rental> {
  const docRef = doc(db, RENTALS_COLLECTION, originalRental.id);

  const isReturned = updates.status === '반납 완료';
  const resolvedReturnedAt = isReturned
    ? updates.returnedAt || originalRental.returnedAt || new Date().toISOString()
    : null;
  const resolvedReturnApprover = isReturned
    ? (updates.returnApprover || originalRental.returnApprover || updates.approver || '').trim()
    : null;
  const resolvedReturnNotes = isReturned
    ? (updates.returnNotes || '').trim() || null
    : null;

  const nextQty = Math.min(30, Math.max(1, Number(updates.quantity) || originalRental.quantity || 20));
  const hasUnreturnedNote =
    isReturned &&
    Boolean(resolvedReturnNotes) &&
    resolvedReturnNotes!.includes('미반납') &&
    !PARTIAL_RESOLVED_NOTE_REGEX.test(resolvedReturnNotes!);
  const parsedUnreturnedQty = hasUnreturnedNote
    ? parseUnreturnedQuantityFromNotes(resolvedReturnNotes, nextQty)
    : 0;

  const updatedRental: Rental = {
    ...originalRental,
    period: updates.period.trim(),
    gradeClass: updates.gradeClass.trim(),
    teacherName: updates.teacherName.trim(),
    studentRep: updates.studentRep.trim(),
    cartUsed: updates.cartUsed,
    quantity: nextQty,
    approver: updates.approver.trim(),
    status: updates.status,
    returnedAt: resolvedReturnedAt,
    returnApprover: resolvedReturnApprover,
    returnNotes: resolvedReturnNotes,
    unreturnedQuantity: isReturned ? parsedUnreturnedQty : null,
    partialReturnResolved: isReturned ? !hasUnreturnedNote : false,
    updatedByEmail: operator.email,
  };

  // Update active & returned caches cleanly based on status transition
  const prevActive = (cachedActiveRentals ?? []).filter((r) => r.id !== originalRental.id);
  const prevReturned = (cachedReturnedRentals ?? []).filter((r) => r.id !== originalRental.id);

  if (updatedRental.status === '대여 중') {
    cachedActiveRentals = sortRentalsDesc([updatedRental, ...prevActive]);
    cachedReturnedRentals = prevReturned;
  } else {
    cachedActiveRentals = prevActive;
    cachedReturnedRentals = sortRentalsDesc([updatedRental, ...prevReturned]);
  }

  if (cachedSummaryCounts) {
    let returnedDelta = 0;
    if (originalRental.status !== '반납 완료' && updatedRental.status === '반납 완료') {
      returnedDelta = 1;
    } else if (originalRental.status === '반납 완료' && updatedRental.status !== '반납 완료') {
      returnedDelta = -1;
    }
    const nextReturned = Math.max(0, cachedSummaryCounts.returnedCount + returnedDelta);
    cachedSummaryCounts = {
      activeCount: cachedActiveRentals.length,
      returnedCount: nextReturned,
      totalCount: cachedActiveRentals.length + nextReturned,
    };
  }
  syncCombinedCacheToLocalStorage();

  try {
    await setDoc(docRef, updatedRental, { merge: true });
  } catch (error) {
    console.warn('Firestore updateRentalRecord notice, updated locally:', error);
  }

  // Build human-readable diff for audit log
  const changes: string[] = [];
  if (originalRental.teacherName !== updatedRental.teacherName) {
    changes.push(`담당교사: ${originalRental.teacherName} → ${updatedRental.teacherName}`);
  }
  if (originalRental.gradeClass !== updatedRental.gradeClass) {
    changes.push(`학년반: ${originalRental.gradeClass} → ${updatedRental.gradeClass}`);
  }
  if (originalRental.period !== updatedRental.period) {
    changes.push(`교시: ${originalRental.period} → ${updatedRental.period}`);
  }
  if (originalRental.studentRep !== updatedRental.studentRep) {
    changes.push(`수령자: ${originalRental.studentRep} → ${updatedRental.studentRep}`);
  }
  if (originalRental.approver !== updatedRental.approver) {
    changes.push(`대여승인자: ${originalRental.approver} → ${updatedRental.approver}`);
  }
  if (originalRental.cartUsed !== updatedRental.cartUsed) {
    changes.push(`보관함: ${originalRental.cartUsed} → ${updatedRental.cartUsed}`);
  }
  if (originalRental.quantity !== updatedRental.quantity) {
    changes.push(`수량: ${originalRental.quantity}대 → ${updatedRental.quantity}대`);
  }
  if (originalRental.status !== updatedRental.status) {
    changes.push(`상태: ${originalRental.status} → ${updatedRental.status}`);
  }
  if ((originalRental.returnApprover || '') !== (updatedRental.returnApprover || '')) {
    changes.push(
      `반납승인자: ${originalRental.returnApprover || '-'} → ${updatedRental.returnApprover || '-'}`
    );
  }
  if ((originalRental.returnNotes || '') !== (updatedRental.returnNotes || '')) {
    changes.push(
      `반납비고: ${originalRental.returnNotes || '-'} → ${updatedRental.returnNotes || '-'}`
    );
  }
  if (
    isReturned &&
    originalRental.returnedAt !== updatedRental.returnedAt &&
    updatedRental.returnedAt
  ) {
    changes.push(`반납시각: ${new Date(updatedRental.returnedAt).toLocaleString('ko-KR')}`);
  }

  const changeDetails = changes.length > 0 ? changes.join(', ') : '기존 정보 재저장';

  await createAuditLog(
    operator,
    '대여/반납 수정',
    `${updatedRental.teacherName} 선생님 (${updatedRental.gradeClass}) 대여·반납 내역 수정`,
    `변경내역: [${changeDetails}], 수정자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(
    operator,
    `대여·반납 정보 수정 (${updatedRental.teacherName} / ${updatedRental.gradeClass})`
  ).catch(() => {});

  return updatedRental;
}

/**
 * Permanently delete a rental record from Firestore first.
 * Never mutates local state/cache or records an audit log if backend deletion fails.
 */
export async function deleteRentalRecord(
  operator: { uid: string; email: string },
  rental: Rental
): Promise<void> {
  const targetId = (rental?.id || '').trim();
  if (!targetId) {
    throw new Error('삭제할 대여 기록의 고유 ID를 확인할 수 없습니다.');
  }

  const docRef = doc(db, RENTALS_COLLECTION, targetId);

  try {
    // 1. Delete exact document by authoritative Firestore document ID
    await deleteDoc(docRef);

    // 2. Safety sweep: if a legacy/migrated doc stored the same `id` field under a different key, delete it too
    const legacyMatchSnap = await getDocs(
      query(collection(db, RENTALS_COLLECTION), where('id', '==', targetId), limit(10))
    );
    if (!legacyMatchSnap.empty) {
      await Promise.all(legacyMatchSnap.docs.map((matchDoc) => deleteDoc(matchDoc.ref)));
    }
  } catch (error: any) {
    const code = error?.code || '';
    console.error('Firestore permanent deleteRentalRecord failed:', error);
    if (code === 'permission-denied') {
      if (!auth.currentUser) {
        throw new Error(
          'Firebase 관리자 인증 세션이 연결되지 않아 서버 삭제가 거부되었습니다. 우측 상단에서 Google 관리자 계정으로 다시 로그인한 뒤 삭제해 주세요.'
        );
      }
      throw new Error(
        '서버 삭제 권한(permission-denied)이 거부되었습니다. 화이트리스트 승인 관리자 권한을 확인해 주세요.'
      );
    }
    throw new Error(
      `서버에서 대여 기록을 삭제하지 못했습니다 (${code || error?.message || '네트워크 오류'}). 잠시 후 다시 시도해 주세요.`
    );
  }

  // 3. Only after Firestore permanent deletion succeeds, update in-memory & localStorage caches
  if (cachedActiveRentals !== null) {
    cachedActiveRentals = cachedActiveRentals.filter((r) => r.id !== targetId);
  }
  if (cachedReturnedRentals !== null) {
    cachedReturnedRentals = cachedReturnedRentals.filter((r) => r.id !== targetId);
  }

  if (cachedSummaryCounts) {
    const nextActive =
      cachedActiveRentals !== null
        ? cachedActiveRentals.length
        : rental.status === '대여 중'
        ? Math.max(0, cachedSummaryCounts.activeCount - 1)
        : cachedSummaryCounts.activeCount;
    const nextReturned =
      rental.status === '반납 완료'
        ? Math.max(0, cachedSummaryCounts.returnedCount - 1)
        : cachedSummaryCounts.returnedCount;
    cachedSummaryCounts = {
      activeCount: nextActive,
      returnedCount: nextReturned,
      totalCount: nextActive + nextReturned,
    };
  }

  // Remove permanently from localStorage cache as well
  const cleanedLocal = getLocalRentals().filter((r) => r.id !== targetId);
  saveLocalRentals(mergeRentalsById(getCachedCombinedRentals(), cleanedLocal).filter((r) => r.id !== targetId));

  // 4. Append immutable audit log ONLY after deletion succeeds
  await createAuditLog(
    operator,
    '대여 기록 삭제',
    `${rental.teacherName} 선생님 (${rental.gradeClass}) ${rental.cartUsed} ${rental.quantity}대 기록 영구 삭제`,
    `문서ID: ${targetId}, 교시: ${rental.period}, 수령자: ${rental.studentRep}, 상태: ${rental.status}, 삭제자: ${operator.email}`
  );

  triggerAutoBackupIfNeeded(
    operator,
    `대여 기록 삭제 (${rental.teacherName} / ${rental.gradeClass})`
  ).catch(() => {});
}
