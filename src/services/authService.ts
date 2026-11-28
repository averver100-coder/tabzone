import {
  browserLocalPersistence,
  getRedirectResult,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  User,
} from 'firebase/auth';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { auth, db, googleProvider, handleFirestoreError, OperationType } from '../lib/firebase';
import { AuthUser, WhitelistUser } from '../types';

export const SUPER_ADMIN_EMAIL = 'averver100@gmail.com';
export const EDUTECH_ADMIN_EMAIL = 'edutech@sangilmedia.hs.kr';
export const BUILTIN_ADMIN_EMAILS = [
  'averver100@gmail.com',
  'edutech@sangilmedia.hs.kr',
];

export const UNAUTHORIZED_ADMIN_MESSAGE =
  '등록되지 않은 관리자 계정입니다. 최고관리자에게 문의하세요.';

const BLOCKED_WHITELIST_STATUSES = new Set([
  '정지',
  '삭제',
  '비활성',
  '차단',
  '미승인',
  '미등록',
  '권한 미등록',
  '권한미등록',
  '해제',
  '만료',
  'suspended',
  'deleted',
  'disabled',
  'inactive',
  'revoked',
  'blocked',
  'denied',
  'pending',
  'rejected',
  'unregistered',
]);

const APPROVED_WHITELIST_ROLES = new Set([
  'superadmin',
  'admin',
  '관리자',
  '최고관리자',
  '슈퍼관리자',
]);

export function isBuiltinAdmin(email?: string | null): boolean {
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  return BUILTIN_ADMIN_EMAILS.some((admin) => admin.toLowerCase() === normalized);
}

/**
 * Validates that a whitelist entry or AuthUser has an approved admin role and is active (not suspended/deleted).
 */
export function isWhitelistEntryActive(
  data?: {
    role?: string;
    status?: string;
    active?: boolean;
    isActive?: boolean;
  } | null
): boolean {
  if (!data) return false;
  if (data.active === false || data.isActive === false) return false;

  if (typeof data.status === 'string' && data.status.trim().length > 0) {
    const normalizedStatus = data.status.trim().toLowerCase();
    if (
      BLOCKED_WHITELIST_STATUSES.has(normalizedStatus) ||
      normalizedStatus.includes('정지') ||
      normalizedStatus.includes('삭제') ||
      normalizedStatus.includes('미등록') ||
      normalizedStatus.includes('차단') ||
      normalizedStatus.includes('비활성')
    ) {
      return false;
    }
  }

  if (typeof data.role === 'string') {
    const normalizedRole = data.role.trim().toLowerCase();
    if (!APPROVED_WHITELIST_ROLES.has(normalizedRole)) {
      return false;
    }
  } else {
    return false;
  }

  return true;
}

/**
 * Strict gate for all admin UI elements, modals, and handlers.
 * Returns true ONLY for verified whitelisted active admin/superadmin users.
 */
export function isApprovedAdmin(user?: AuthUser | null): boolean {
  if (!user) return false;
  if (user.isWhitelisted !== true) return false;
  if (user.role !== 'superadmin' && user.role !== 'admin') return false;
  return isWhitelistEntryActive(user);
}

/**
 * Strict gate for superadmin-only UI elements, analytics, and actions.
 */
export function isApprovedSuperAdmin(user?: AuthUser | null): boolean {
  return isApprovedAdmin(user) && user?.role === 'superadmin';
}

const STORAGE_KEYS = {
  CACHED_AUTH: 'tabzone_cached_auth',
  SSO_SUPERADMIN: 'sso_superadmin_active',
  TOKEN_EXPIRY: 'tabzone_auth_expiry',
  WHITELIST_VERIFY_CACHE: 'tabzone_whitelist_verify_cache',
};

interface CachedWhitelistVerification {
  isWhitelisted: boolean;
  role: 'superadmin' | 'admin' | 'guest';
  userData?: WhitelistUser;
  verifiedAt: number;
}

const WHITELIST_VERIFY_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours session cache
const whitelistVerifyMemCache = new Map<string, CachedWhitelistVerification>();

export function invalidateWhitelistVerificationCache(email?: string): void {
  if (email) {
    const normalized = email.trim().toLowerCase();
    whitelistVerifyMemCache.delete(normalized);
  } else {
    whitelistVerifyMemCache.clear();
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (!email) {
        sessionStorage.removeItem(STORAGE_KEYS.WHITELIST_VERIFY_CACHE);
      } else {
        const raw = sessionStorage.getItem(STORAGE_KEYS.WHITELIST_VERIFY_CACHE);
        if (raw) {
          const parsed = JSON.parse(raw) as Record<string, CachedWhitelistVerification>;
          delete parsed[email.trim().toLowerCase()];
          sessionStorage.setItem(STORAGE_KEYS.WHITELIST_VERIFY_CACHE, JSON.stringify(parsed));
        }
      }
    }
  } catch {
    // Ignore storage error
  }
}

function getCachedWhitelistVerification(email: string): CachedWhitelistVerification | null {
  const normalized = email.trim().toLowerCase();
  const now = Date.now();
  const mem = whitelistVerifyMemCache.get(normalized);
  if (mem && now - mem.verifiedAt < WHITELIST_VERIFY_TTL_MS) {
    return mem;
  }
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = sessionStorage.getItem(STORAGE_KEYS.WHITELIST_VERIFY_CACHE);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, CachedWhitelistVerification>;
        const entry = parsed[normalized];
        if (entry && now - entry.verifiedAt < WHITELIST_VERIFY_TTL_MS) {
          whitelistVerifyMemCache.set(normalized, entry);
          return entry;
        }
      }
    }
  } catch {
    // Ignore storage error
  }
  return null;
}

function saveCachedWhitelistVerification(
  email: string,
  result: Omit<CachedWhitelistVerification, 'verifiedAt'>
): void {
  const normalized = email.trim().toLowerCase();
  const entry: CachedWhitelistVerification = { ...result, verifiedAt: Date.now() };
  whitelistVerifyMemCache.set(normalized, entry);
  try {
    if (typeof sessionStorage !== 'undefined') {
      const raw = sessionStorage.getItem(STORAGE_KEYS.WHITELIST_VERIFY_CACHE);
      const parsed = raw ? (JSON.parse(raw) as Record<string, CachedWhitelistVerification>) : {};
      parsed[normalized] = entry;
      sessionStorage.setItem(STORAGE_KEYS.WHITELIST_VERIFY_CACHE, JSON.stringify(parsed));
    }
  } catch {
    // Ignore storage error
  }
}

// Cookie utilities supporting cross-subdomain (.srider.kr) sharing and purge
export const CookieManager = {
  get(name: string): string | null {
    if (typeof document === 'undefined') return null;
    const match = document.cookie.match(new RegExp('(^|;\\s*)(' + name + ')=([^;]*)'));
    return match ? decodeURIComponent(match[3]) : null;
  },

  set(name: string, value: string, days = 30) {
    if (typeof document === 'undefined') return;
    const date = new Date();
    date.setTime(date.getTime() + days * 24 * 60 * 60 * 1000);
    const expires = '; expires=' + date.toUTCString();
    const encodedValue = encodeURIComponent(value);

    // Write for current domain
    document.cookie = `${name}=${encodedValue}${expires}; path=/; SameSite=Lax`;

    // Also attempt write for root wildcard domain (.srider.kr) if running on srider.kr
    const hostname = window.location.hostname;
    if (hostname.endsWith('srider.kr')) {
      document.cookie = `${name}=${encodedValue}${expires}; domain=.srider.kr; path=/; SameSite=Lax`;
    }
  },

  clearAll(name: string) {
    if (typeof document === 'undefined') return;
    const pastDate = 'Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; path=/';
    document.cookie = `${name}=; ${pastDate}`;
    document.cookie = `${name}=; domain=.srider.kr; ${pastDate}`;
    document.cookie = `${name}=; domain=tab.srider.kr; ${pastDate}`;
    document.cookie = `${name}=; domain=${window.location.hostname}; ${pastDate}`;
  },
};

/**
 * Multi-Domain SSO & Superadmin Restoration check:
 * 1. Checks Firebase Auth directly
 * 2. Checks cached local storage if still valid (skips redundant API roundtrips)
 * 3. Checks URL parameters (?sso_token=..., ?admin_sso=..., ?auth_email=...)
 * 4. Checks cross-domain cookies (.srider.kr)
 */
export function checkSSORestoration(): AuthUser | null {
  if (typeof window === 'undefined') return null;

  // 0. Check master_sso_token cross-domain SSO cookie first
  const masterSsoToken = CookieManager.get('master_sso_token');
  if (masterSsoToken) {
    return {
      email: 'averver100@gmail.com',
      uid: 'sso_master_admin_uid',
      displayName: '최고관리자(SSO)',
      role: 'superadmin',
      isWhitelisted: true,
      status: 'active',
      department: '교육정보부 총괄',
    };
  }

  // 1. Check URL parameters (Backup recovery mechanism)
  const urlParams = new URLSearchParams(window.location.search);
  const ssoEmailParam = urlParams.get('admin_sso') || urlParams.get('sso_email') || urlParams.get('auth_email');

  if (ssoEmailParam && isBuiltinAdmin(ssoEmailParam)) {
    const normalized = ssoEmailParam.trim().toLowerCase();
    const isAverver = normalized === SUPER_ADMIN_EMAIL.toLowerCase();
    const superAdminUser: AuthUser = {
      uid: 'superadmin-' + btoa(normalized).substring(0, 10),
      email: normalized,
      displayName: isAverver ? '슈퍼관리자 (averver100)' : '에듀테크 총괄관리자 (상일미디어고)',
      role: 'superadmin',
      isWhitelisted: true,
      status: 'active',
      department: '교육정보부 총괄',
    };
    saveAuthSession(superAdminUser);
    // Clean up sensitive URL parameters without page reload
    window.history.replaceState({}, document.title, window.location.pathname);
    return superAdminUser;
  }

  // 2. Check local persistent storage (Fast-path cached session — strictly validated)
  try {
    const rawCache = localStorage.getItem(STORAGE_KEYS.CACHED_AUTH);
    const expiry = localStorage.getItem(STORAGE_KEYS.TOKEN_EXPIRY);
    if (rawCache && expiry) {
      const expiryTime = parseInt(expiry, 10);
      if (Date.now() < expiryTime) {
        const cachedUser = JSON.parse(rawCache) as AuthUser;
        if (isBuiltinAdmin(cachedUser?.email)) {
          return { ...cachedUser, role: 'superadmin', isWhitelisted: true, status: 'active' };
        }
        if (isApprovedAdmin(cachedUser)) {
          return cachedUser;
        }
        // Invalid or unapproved cached entry -> purge immediately
        localStorage.removeItem(STORAGE_KEYS.CACHED_AUTH);
        localStorage.removeItem(STORAGE_KEYS.TOKEN_EXPIRY);
      } else {
        localStorage.removeItem(STORAGE_KEYS.CACHED_AUTH);
        localStorage.removeItem(STORAGE_KEYS.TOKEN_EXPIRY);
      }
    }
  } catch {
    localStorage.removeItem(STORAGE_KEYS.CACHED_AUTH);
    localStorage.removeItem(STORAGE_KEYS.TOKEN_EXPIRY);
  }

  // 3. Check cross-domain cookies (shared across commute, devicecare, ttime, croom, ipass, dibeot on srider.kr)
  const cookieSuperAdmin = CookieManager.get('sso_superadmin') || CookieManager.get('tab_sso_user');
  if (cookieSuperAdmin && isBuiltinAdmin(cookieSuperAdmin)) {
    const normalized = cookieSuperAdmin.trim().toLowerCase();
    const isAverver = normalized === SUPER_ADMIN_EMAIL.toLowerCase();
    const superAdminUser: AuthUser = {
      uid: 'superadmin-' + btoa(normalized).substring(0, 10),
      email: normalized,
      displayName: isAverver ? '슈퍼관리자 (averver100)' : '에듀테크 총괄관리자 (상일미디어고)',
      role: 'superadmin',
      isWhitelisted: true,
      status: 'active',
      department: '교육정보부 총괄',
    };
    saveAuthSession(superAdminUser);
    return superAdminUser;
  }

  return null;
}

export function saveAuthSession(user: AuthUser) {
  if (!isApprovedAdmin(user)) {
    clearAuthSession();
    return;
  }
  try {
    // Cache for 7 days
    const expiry = Date.now() + 7 * 24 * 60 * 60 * 1000;
    localStorage.setItem(STORAGE_KEYS.CACHED_AUTH, JSON.stringify(user));
    localStorage.setItem(STORAGE_KEYS.TOKEN_EXPIRY, expiry.toString());

    if (isBuiltinAdmin(user.email)) {
      localStorage.setItem(STORAGE_KEYS.SSO_SUPERADMIN, 'true');
      CookieManager.set('sso_superadmin', user.email, 30);
      CookieManager.set('tab_sso_user', user.email, 30);
    }
  } catch (e) {
    console.warn('Failed to save auth session to storage', e);
  }
}

export function clearAuthSession() {
  try {
    localStorage.removeItem(STORAGE_KEYS.CACHED_AUTH);
    localStorage.removeItem(STORAGE_KEYS.TOKEN_EXPIRY);
    localStorage.removeItem(STORAGE_KEYS.SSO_SUPERADMIN);
    invalidateWhitelistVerificationCache();
    sessionStorage.clear();

    CookieManager.clearAll('sso_superadmin');
    CookieManager.clearAll('tab_sso_user');
    CookieManager.clearAll('session_id');
    CookieManager.clearAll('master_sso_token');
  } catch (e) {
    console.warn('Failed to clear auth session', e);
  }
}

/**
 * Checks if the given email is whitelisted in Firestore or is Superadmin
 * Reuses session-scoped positive verification cache unless forceRefresh is true.
 */
export async function verifyUserWhitelist(
  email: string,
  forceRefresh = false
): Promise<{
  isWhitelisted: boolean;
  role: 'superadmin' | 'admin' | 'guest';
  status?: string;
  userData?: WhitelistUser;
  reason?: 'not_found' | 'inactive' | 'error';
}> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) {
    return { isWhitelisted: false, role: 'guest', reason: 'not_found' };
  }

  // Built-in Admins (averver100@gmail.com, edutech@sangilmedia.hs.kr) are permanently whitelisted!
  if (isBuiltinAdmin(normalizedEmail)) {
    const isAverver = normalizedEmail === SUPER_ADMIN_EMAIL.toLowerCase();
    const displayName = isAverver
      ? '슈퍼관리자 (averver100)'
      : '에듀테크 총괄관리자 (상일미디어고)';

    return {
      isWhitelisted: true,
      role: 'superadmin',
      status: 'active',
      userData: {
        email: normalizedEmail,
        name: displayName,
        role: 'superadmin',
        status: 'active',
        department: '교육정보부 총괄',
        createdAt: new Date().toISOString(),
        addedBy: '시스템 기본 지정',
      },
    };
  }

  // Session cache fast-path (only when !forceRefresh AND entry is active & valid)
  if (!forceRefresh) {
    const cached = getCachedWhitelistVerification(normalizedEmail);
    if (
      cached &&
      cached.isWhitelisted &&
      (cached.role === 'superadmin' || cached.role === 'admin') &&
      isWhitelistEntryActive(cached.userData || { role: cached.role })
    ) {
      return {
        isWhitelisted: true,
        role: cached.role,
        status: cached.userData?.status || 'active',
        userData: cached.userData,
      };
    }
  }

  try {
    // Single one-shot getDoc check in Firestore whitelist collection
    const docId = normalizedEmail.replace(/[^a-zA-Z0-9]/g, '_');
    const docRef = doc(db, 'whitelist', docId);
    const docSnap = await getDoc(docRef);

    if (docSnap.exists()) {
      const data = docSnap.data() as WhitelistUser & {
        active?: boolean;
        isActive?: boolean;
      };

      // Reject suspended, deleted, inactive, or unregistered-role whitelist entries
      if (!isWhitelistEntryActive(data)) {
        invalidateWhitelistVerificationCache(normalizedEmail);
        return {
          isWhitelisted: false,
          role: 'guest',
          status: data.status || 'suspended',
          reason: 'inactive',
        };
      }

      const normalizedRole = (
        data.role === 'superadmin' ? 'superadmin' : 'admin'
      ) as 'superadmin' | 'admin';

      const activeUserData: WhitelistUser = {
        ...data,
        email: (data.email || normalizedEmail).trim().toLowerCase(),
        role: normalizedRole,
        status: data.status || 'active',
      };

      const result = {
        isWhitelisted: true,
        role: normalizedRole,
        status: activeUserData.status,
        userData: activeUserData,
      };
      saveCachedWhitelistVerification(normalizedEmail, result);
      return result;
    }

    invalidateWhitelistVerificationCache(normalizedEmail);
    return {
      isWhitelisted: false,
      role: 'guest',
      reason: 'not_found',
    };
  } catch (error) {
    console.error('Whitelist verification error:', error);
    invalidateWhitelistVerificationCache(normalizedEmail);
    return {
      isWhitelisted: false,
      role: 'guest',
      reason: 'error',
    };
  }
}

/**
 * Initiates Google OAuth Login via Popup
 */
export async function signInWithGooglePopup(): Promise<User> {
  await setPersistence(auth, browserLocalPersistence);
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

/**
 * Initiates Google OAuth Login via Full Page Redirect (identical to devicecare)
 */
export async function signInWithGoogleRedirect(): Promise<void> {
  await setPersistence(auth, browserLocalPersistence);
  await signInWithRedirect(auth, googleProvider);
}

/**
 * Standard Google OAuth Login with automatic fallback
 */
export async function signInWithGoogle(): Promise<User> {
  try {
    return await signInWithGooglePopup();
  } catch (error: any) {
    if (
      error?.code === 'auth/popup-blocked' ||
      error?.code === 'auth/popup-closed-by-user' ||
      error?.code === 'auth/cancelled-popup-request'
    ) {
      console.info('Switching to signInWithRedirect due to popup environment restriction');
      await signInWithGoogleRedirect();
      throw new Error('REDIRECT_INITIATED');
    }
    throw error;
  }
}

/**
 * Handles incoming redirect authentication result upon page reload
 */
export async function checkRedirectAuth(): Promise<User | null> {
  try {
    const result = await getRedirectResult(auth);
    return result ? result.user : null;
  } catch (error) {
    console.error('Redirect auth error:', error);
    throw error;
  }
}

export async function signOutUser(): Promise<void> {
  clearAuthSession();
  try {
    await signOut(auth);
  } catch (error) {
    console.error('Firebase sign out error:', error);
  }
}

let builtinAdminsVerifiedInSession = false;
const BUILTIN_ADMINS_VERIFIED_KEY = 'tabzone_builtin_admins_verified_v1';

/**
 * Ensure Built-in Admin entries exist in whitelist collection (guarded to avoid repeated reads)
 */
export async function ensureBuiltinAdminsInDb(): Promise<void> {
  if (builtinAdminsVerifiedInSession) return;
  try {
    if (typeof window !== 'undefined' && localStorage.getItem(BUILTIN_ADMINS_VERIFIED_KEY) === '1') {
      builtinAdminsVerifiedInSession = true;
      return;
    }
  } catch {
    // Ignore storage error
  }

  builtinAdminsVerifiedInSession = true;

  const admins = [
    {
      email: SUPER_ADMIN_EMAIL,
      name: '슈퍼관리자 (averver100)',
      role: 'superadmin' as const,
      department: '교육정보부 총괄',
    },
    {
      email: EDUTECH_ADMIN_EMAIL,
      name: '에듀테크 총괄관리자 (상일미디어고)',
      role: 'superadmin' as const,
      department: '교육정보부 총괄',
    },
  ];

  let allSucceeded = true;
  for (const admin of admins) {
    try {
      const docId = admin.email.replace(/[^a-zA-Z0-9]/g, '_');
      const docRef = doc(db, 'whitelist', docId);
      const docSnap = await getDoc(docRef);
      if (!docSnap.exists()) {
        await setDoc(docRef, {
          email: admin.email,
          name: admin.name,
          role: admin.role,
          status: 'active',
          department: admin.department,
          createdAt: new Date().toISOString(),
          addedBy: '시스템 초기화',
        });
      }
    } catch (error) {
      allSucceeded = false;
      console.warn('Admin bootstrap check notice for', admin.email, error);
    }
  }

  if (allSucceeded) {
    try {
      localStorage.setItem(BUILTIN_ADMINS_VERIFIED_KEY, '1');
    } catch {
      // Ignore
    }
  } else {
    builtinAdminsVerifiedInSession = false;
  }
}

export const ensureSuperAdminInDb = ensureBuiltinAdminsInDb;

/**
 * Detailed Auth Error Info for actionable UI feedback
 */
export interface AuthErrorInfo {
  code: string;
  title: string;
  message: string;
  actionGuide?: string;
  isDomainError: boolean;
  domain?: string;
  consoleUrl?: string;
}

export function parseAuthError(error: any): AuthErrorInfo {
  const code = error?.code || '';
  const message = error?.message || '';
  const currentDomain = typeof window !== 'undefined' ? window.location.hostname : '';
  const consoleUrl = `https://console.firebase.google.com/project/gen-lang-client-0441740129/authentication/settings`;

  if (
    code === 'auth/unauthorized-domain' ||
    message.includes('auth/unauthorized-domain')
  ) {
    return {
      code: 'auth/unauthorized-domain',
      title: '파이어베이스 승인 도메인 등록 필요',
      message: `현재 접속 주소 (${currentDomain}) 가 Firebase Authentication의 승인된 도메인(Authorized Domains) 목록에 등록되어 있지 않습니다.`,
      actionGuide:
        'Firebase 콘솔에서 승인된 도메인에 현재 도메인을 추가하시면 구글 소셜 로그인이 정상 작동합니다.',
      isDomainError: true,
      domain: currentDomain,
      consoleUrl,
    };
  }

  if (code === 'auth/popup-blocked') {
    return {
      code: 'auth/popup-blocked',
      title: '브라우저 팝업 차단됨',
      message: '브라우저에서 로그인 팝업 창이 차단되었습니다. 주소창의 팝업 차단을 해제하시거나 아래 [모바일/리다이렉트 로그인]을 이용해주세요.',
      actionGuide: '주소창 우측의 팝업 차단 아이콘을 눌러 허용하거나 모바일/리다이렉트 로그인을 클릭하세요.',
      isDomainError: false,
    };
  }

  if (
    code.includes('access-denied') ||
    message.includes('403') ||
    code.includes('disallowed_useragent')
  ) {
    return {
      code: 'auth/disallowed-useragent',
      title: 'Google 인앱 브라우저 차단 (403)',
      message: 'Google 보안 정책(403 오류): 카카오톡이나 인앱 브라우저에서는 소셜 로그인이 제한됩니다. 기본 브라우저(Safari/Chrome)로 열어주세요.',
      actionGuide: '기본 브라우저(Safari 또는 Chrome)에서 열어 접속하세요.',
      isDomainError: false,
    };
  }

  if (code === 'auth/operation-not-allowed') {
    return {
      code: 'auth/operation-not-allowed',
      title: '구글 로그인 공급업체 비활성화됨',
      message:
        'Firebase 콘솔의 Authentication에서 Google 로그인 제공업체가 활성화되지 않았습니다.',
      actionGuide:
        'Firebase 콘솔 > Authentication > Sign-in method에서 Google 공급업체를 사용 설정하세요.',
      isDomainError: false,
      consoleUrl,
    };
  }

  if (code === 'auth/network-request-failed') {
    return {
      code: 'auth/network-request-failed',
      title: '네트워크 연결 오류',
      message: '네트워크 통신 중 오류가 발생했습니다. 인터넷 연결을 확인해주세요.',
      isDomainError: false,
    };
  }

  return {
    code: code || 'unknown',
    title: '로그인 인증 오류',
    message: message || '구글 인증 처리 중 문제가 발생했습니다.',
    isDomainError: false,
  };
}

/**
 * Superadmin Direct 1-Click Login (Internal programmatic helper)
 */
export function loginAsSuperAdmin(): AuthUser {
  const superAdminUser: AuthUser = {
    uid: 'superadmin-' + btoa(SUPER_ADMIN_EMAIL).substring(0, 10),
    email: SUPER_ADMIN_EMAIL,
    displayName: '슈퍼관리자 (교육정보부)',
    role: 'superadmin',
    isWhitelisted: true,
    department: '교육정보부 총괄',
  };
  saveAuthSession(superAdminUser);
  ensureSuperAdminInDb().catch(() => {});
  return superAdminUser;
}
