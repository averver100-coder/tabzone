/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { onAuthStateChanged, User } from 'firebase/auth';
import {
  AlertTriangle,
  BarChart3,
  Building,
  CheckCircle,
  HelpCircle,
  Info,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
  Tablet,
  Users,
} from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { APP_VERSION, isNewerVersion } from './lib/appVersion';
import { playRentalSuccessSound, playReturnSuccessSound } from './utils/sound';
import { AdminAnalyticsModal } from './components/AdminAnalyticsModal';
import { AuditLogModal } from './components/AuditLogModal';
import { DashboardStatus } from './components/DashboardStatus';
import { Header } from './components/Header';
import { IdleSplashScreen } from './components/IdleSplashScreen';
import { LoginModal } from './components/LoginModal';
import { PWAUpdatePrompt } from './components/PWAUpdatePrompt';
import { RentalFormModal } from './components/RentalFormModal';
import { RentalList } from './components/RentalList';
import { ScrollToTopButton } from './components/ScrollToTopButton';
import { WhitelistModal } from './components/WhitelistModal';
import { useIdleTimer } from './hooks/useIdleTimer';
import { auth, testFirestoreConnection } from './lib/firebase';
import {
  addApprover,
  fetchApprovers,
  getLocalApprovers,
  removeApprover,
  setCachedApproversFromRestore,
} from './services/approverService';
import {
  addAuditLogsLocalListener,
  fetchAuditLogs,
  fetchAuditLogsCount,
  getLocalAuditLogs,
} from './services/auditService';
import {
  AuthErrorInfo,
  checkRedirectAuth,
  checkSSORestoration,
  clearAuthSession,
  ensureBuiltinAdminsInDb,
  ensureSuperAdminInDb,
  isApprovedAdmin,
  isApprovedSuperAdmin,
  isBuiltinAdmin,
  parseAuthError,
  saveAuthSession,
  signInWithGooglePopup,
  signInWithGoogleRedirect,
  signOutUser,
  SUPER_ADMIN_EMAIL,
  UNAUTHORIZED_ADMIN_MESSAGE,
  verifyUserWhitelist,
} from './services/authService';
import {
  calculateCartCapacities,
  createRental,
  deleteRentalRecord,
  extendRental,
  fetchActiveRentals,
  fetchInitialReturnedRentals,
  fetchMoreReturnedRentals,
  fetchRentalSummaryCounts,
  getCachedCombinedRentals,
  getHasMoreReturnedRentals,
  getLastActiveRentalsSyncTs,
  getLocalRentals,
  getRecommendedCart,
  isReturnedHistoryLoaded,
  RentalSummaryCounts,
  RentalUpdateInput,
  RETURNED_HISTORY_PAGE_SIZE,
  returnRental,
  setCachedRentalsFromRestore,
  updateRentalRecord,
} from './services/rentalService';
import { formatTimeHHMM } from './lib/periodSchedule';
import {
  addTeacher,
  compareTeachers,
  fetchTeachers,
  getLocalTeachers,
  removeTeacher,
  setCachedTeachersFromRestore,
} from './services/teacherService';
import {
  addWhitelistUser,
  fetchWhitelist,
  getLocalWhitelist,
  removeWhitelistUser,
  setCachedWhitelistFromRestore,
} from './services/whitelistService';
import {
  addDevicesLocalListener,
  compareDevices,
  fetchDevices,
  getLocalDevices,
  setCachedDevicesFromRestore,
} from './services/deviceService';
import {
  Approver,
  AuditLog,
  AuthUser,
  BackupPayloadData,
  CartType,
  Rental,
  TabletDevice,
  Teacher,
  WhitelistUser,
} from './types';

function getCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const cookies = document.cookie ? document.cookie.split('; ') : [];
  for (const cookie of cookies) {
    const eqIndex = cookie.indexOf('=');
    if (eqIndex === -1) continue;
    const cookieName = decodeURIComponent(cookie.slice(0, eqIndex).trim());
    if (cookieName === name) {
      const value = cookie.slice(eqIndex + 1).trim();
      return value ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

function isAllowedAccessEnvironment(): boolean {
  // 1. Vite 개발 환경(import.meta.env.DEV)일 경우 도메인 검사 건너뜀
  if (import.meta.env.DEV || import.meta.env.MODE === 'development') {
    return true;
  }

  if (typeof window === 'undefined') {
    return true;
  }

  const hostname = window.location.hostname.toLowerCase();

  // 2. localhost, 127.0.0.1, [::1] 또는 개발 서버 호스트인 경우 무조건 렌더링 허용
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname.startsWith('ais-dev-')
  ) {
    return true;
  }

  // 3. 운영 환경(Production)에서는 .srider.kr로 끝나는 호스트네임만 허용
  return hostname.endsWith('.srider.kr');
}

export default function App() {
  // 실제 운영 환경(Production)이면서 .srider.kr로 끝나지 않는 우회 도메인 접속 시 차단
  if (!isAllowedAccessEnvironment()) {
    return null;
  }

  return <AppContent />;
}

function AppContent() {
  // Auth & User State
  const [currentUser, setCurrentUser] = useState<AuthUser | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [loginStatusText, setLoginStatusText] = useState<string>('');
  const [authError, setAuthError] = useState<AuthErrorInfo | string | null>(null);
  const [rejectedEmail, setRejectedEmail] = useState<string | null>(null);

  // App Business State (initialized from localStorage cache; synced via one-shot getDocs)
  const [devices, setDevices] = useState<TabletDevice[]>(() => getLocalDevices());
  const [rentals, setRentals] = useState<Rental[]>(() =>
    getLocalRentals().filter((r) => r.status === '대여 중')
  );
  const [rentalSummaryCounts, setRentalSummaryCounts] = useState<RentalSummaryCounts>(() => {
    const local = getLocalRentals();
    const active = local.filter((r) => r.status === '대여 중').length;
    const returned = local.filter((r) => r.status === '반납 완료').length;
    return { activeCount: active, returnedCount: returned, totalCount: active + returned };
  });
  const [isRefreshingData, setIsRefreshingData] = useState(false);
  const [isLoadingReturned, setIsLoadingReturned] = useState(false);
  const [isLoadingMoreReturned, setIsLoadingMoreReturned] = useState(false);
  const [hasMoreReturned, setHasMoreReturned] = useState<boolean>(() =>
    getHasMoreReturnedRentals()
  );

  const [whitelistUsers, setWhitelistUsers] = useState<WhitelistUser[]>(() => getLocalWhitelist());
  const [teachers, setTeachers] = useState<Teacher[]>(() => getLocalTeachers());
  const [approvers, setApprovers] = useState<Approver[]>(() => getLocalApprovers());
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>(() => getLocalAuditLogs());
  const [auditLogsTotalCount, setAuditLogsTotalCount] = useState<number>(
    () => getLocalAuditLogs().length
  );
  const [isLoadingAuditLogs, setIsLoadingAuditLogs] = useState(false);

  const initialDataLoadedRef = useRef(false);
  const devicesLoadedRef = useRef(false);
  const teachersApproversLoadedRef = useRef(false);
  const isRefreshingRef = useRef(false);
  const isSyncingActiveRef = useRef(false);
  const authVerifyInFlightRef = useRef<string | null>(null);
  const verifiedApprovedUidRef = useRef<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Modals & Action State
  const [isRentalModalOpen, setIsRentalModalOpen] = useState(false);
  const [isWhitelistModalOpen, setIsWhitelistModalOpen] = useState(false);
  const [isAuditLogsModalOpen, setIsAuditLogsModalOpen] = useState(false);
  const [isAnalyticsModalOpen, setIsAnalyticsModalOpen] = useState(false);
  const [isLoginModalOpen, setIsLoginModalOpen] = useState(false);
  const [isSubmittingRental, setIsSubmittingRental] = useState(false);
  const [returningId, setReturningId] = useState<string | null>(null);
  const [extendingId, setExtendingId] = useState<string | null>(null);
  const extendingLockRef = useRef<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [idleResetSignal, setIdleResetSignal] = useState(0);

  // Inactivity Kiosk ScreenSaver (30s)
  // On idle transition, only resets local UI state in memory (0 Firestore reads).
  const isAnyModalOpen =
    isRentalModalOpen ||
    isLoginModalOpen ||
    isWhitelistModalOpen ||
    isAuditLogsModalOpen ||
    isAnalyticsModalOpen;

  const handleEnterIdle = useCallback(() => {
    setIdleResetSignal((prev) => prev + 1);
  }, []);

  const { isIdle, setIsIdle, wakeUp } = useIdleTimer({
    timeoutMs: 30000,
    disabled: isAnyModalOpen,
    onIdle: handleEnterIdle,
  });

  // 1. App Startup: Connection test & SSO Restoration check
  useEffect(() => {
    testFirestoreConnection();

    // 0. SSO 마스터 쿠키 최우선 검사: 발견 시 Firebase Auth 소셜 로그인 검사 완전 건너뛰기 및 최고관리자 Mock User 주입
    const masterSsoToken = getCookie('master_sso_token');
    if (masterSsoToken) {
      const mockMasterUser: AuthUser = {
        email: 'averver100@gmail.com',
        uid: 'sso_master_admin_uid',
        displayName: '최고관리자(SSO)',
        role: 'superadmin',
        isWhitelisted: true,
        status: 'active',
        department: '교육정보부 총괄',
      };
      setCurrentUser(mockMasterUser);
      setAuthError(null);
      setRejectedEmail(null);
      setIsLoginModalOpen(false);
      setIsAuthLoading(false);
      return;
    }

    // Fast-path: Restore ONLY built-in superadmin SSO immediately;
    // non-builtin cached sessions MUST pass live Firestore whitelist verification on auth restoration.
    const ssoUser = checkSSORestoration();
    const isBuiltinSSORestored = Boolean(ssoUser && isBuiltinAdmin(ssoUser.email));
    if (isBuiltinSSORestored && ssoUser) {
      setCurrentUser(ssoUser);
      setIsAuthLoading(false);
    }

    // Deduplication guard to avoid concurrent race between checkRedirectAuth & onAuthStateChanged
    let authHandledUid: string | null = null;
    const handleAuthOnce = async (u: User, fromRestore = false) => {
      if (!u || authHandledUid === u.uid) return;
      if (fromRestore && verifiedApprovedUidRef.current === u.uid) return;
      authHandledUid = u.uid;
      await handlePostAuthUser(u, { fromRestore });
    };

    // Check redirect auth result (for mobile/tablet browsers or redirect login)
    checkRedirectAuth()
      .then(async (redirectUser) => {
        if (redirectUser) {
          setIsLoggingIn(true);
          setLoginStatusText('Google 리다이렉트 인증 완료, 권한 확인 중...');
          await handleAuthOnce(redirectUser, false);
        }
      })
      .catch((error) => {
        console.error('getRedirectResult error:', error);
        const msg = error?.message || '';
        const code = error?.code || '';
        if (code.includes('access-denied') || msg.includes('403') || code.includes('disallowed_useragent')) {
          setAuthError('Google 보안 정책(403 오류): 카카오톡이나 인앱 브라우저에서는 소셜 로그인이 제한됩니다. 기본 브라우저(Safari/Chrome)로 열어주세요.');
          setIsLoginModalOpen(true);
        } else if (code !== 'auth/popup-closed-by-user') {
          setAuthError('Google 리다이렉트 로그인 처리 중 오류가 발생했습니다: ' + (msg || code));
          setIsLoginModalOpen(true);
        }
      })
      .finally(() => {
        setIsLoggingIn(false);
        setLoginStatusText('');
      });

    // Listen to Firebase Auth state (always verifies non-builtin accounts against Firestore whitelist on restore)
    const unsubscribeAuth = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        await handleAuthOnce(firebaseUser, true);
      } else {
        authHandledUid = null;
        verifiedApprovedUidRef.current = null;
        if (!isBuiltinSSORestored) {
          clearAuthSession();
          setCurrentUser(null);
          setIsWhitelistModalOpen(false);
          setIsAuditLogsModalOpen(false);
          setIsAnalyticsModalOpen(false);
        }
      }
      setIsAuthLoading(false);
    });

    return () => {
      unsubscribeAuth();
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
    };
  }, []);

  // Smart Plug Power-Linked Screen Wake Lock
  // - Plugged In / Charging (Smart Plug ON): Keep screen awake continuously for kiosk use
  // - Unplugged / Discharging (Smart Plug OFF): Release Wake Lock immediately so Android screen timeout turns off screen natively
  useEffect(() => {
    let wakeLock: any = null;
    let isMounted = true;
    let isCharging = true; // Default until Battery API responds
    let retryTimerId: ReturnType<typeof setTimeout> | null = null;
    let batteryObj: any = null;
    let onChargingChangeHandler: (() => void) | null = null;

    const clearRetryTimer = () => {
      if (retryTimerId) {
        clearTimeout(retryTimerId);
        retryTimerId = null;
      }
    };

    const scheduleWakeLockRetry = (delayMs: number) => {
      clearRetryTimer();
      if (!isMounted || !isCharging) return;
      retryTimerId = setTimeout(() => {
        retryTimerId = null;
        void requestWakeLock();
      }, delayMs);
    };

    const releaseWakeLock = async () => {
      clearRetryTimer();
      if (wakeLock && typeof wakeLock.release === 'function' && !wakeLock.released) {
        try {
          await wakeLock.release();
        } catch (_) {}
      }
      wakeLock = null;
    };

    const requestWakeLock = async () => {
      if (!isMounted) return;
      // If smart plug is OFF (not charging), do NOT hold wake lock
      if (!isCharging) {
        await releaseWakeLock();
        return;
      }

      if (typeof navigator !== 'undefined' && 'wakeLock' in navigator) {
        try {
          if (!wakeLock || wakeLock.released) {
            wakeLock = await (navigator as any).wakeLock.request('screen');
            if (wakeLock) {
              wakeLock.addEventListener('release', () => {
                wakeLock = null;
                if (isMounted && isCharging) {
                  scheduleWakeLockRetry(1000);
                }
              });
            }
          }
        } catch (err) {
          if (isMounted && isCharging) {
            scheduleWakeLockRetry(3000);
          }
        }
      }
    };

    // Monitor Battery Charging Status (Smart Plug ON/OFF detection)
    if (typeof navigator !== 'undefined' && 'getBattery' in (navigator as any)) {
      (navigator as any)
        .getBattery()
        .then((battery: any) => {
          if (!isMounted) return;
          batteryObj = battery;
          isCharging = battery.charging;

          if (isCharging) {
            requestWakeLock();
          } else {
            releaseWakeLock();
          }

          const onChargingChange = () => {
            if (!isMounted) return;
            isCharging = battery.charging;
            if (isCharging) {
              requestWakeLock();
            } else {
              releaseWakeLock();
            }
          };

          onChargingChangeHandler = onChargingChange;
          battery.addEventListener('chargingchange', onChargingChange);
        })
        .catch(() => {
          // If Battery API is unavailable, maintain wake lock
          requestWakeLock();
        });
    } else {
      requestWakeLock();
    }

    const handleVisibilityChange = async () => {
      if (document.visibilityState === 'visible' && isCharging) {
        await requestWakeLock();
      }
    };

    const handleUserInteraction = () => {
      if (isCharging && (!wakeLock || wakeLock.released)) {
        requestWakeLock();
      }
    };

    // Periodic WakeLock health check ONLY (no Firestore reads)
    const periodicTimer = setInterval(() => {
      if (isCharging) {
        if (!wakeLock || wakeLock.released) {
          requestWakeLock();
        }
      } else {
        releaseWakeLock();
      }
    }, 10000);

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pointerdown', handleUserInteraction);
    window.addEventListener('touchstart', handleUserInteraction);

    return () => {
      isMounted = false;
      clearRetryTimer();
      releaseWakeLock();
      clearInterval(periodicTimer);
      if (batteryObj && onChargingChangeHandler) {
        try {
          batteryObj.removeEventListener('chargingchange', onChargingChangeHandler);
        } catch {
          // Ignore cleanup error
        }
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pointerdown', handleUserInteraction);
      window.removeEventListener('touchstart', handleUserInteraction);
    };
  }, []);

  // 2. Initial One-Shot Fetch (Essential Kiosk Data ONLY: active rentals + summary counts)
  // Devices (60 docs), teachers, approvers, whitelist are served from 24h localStorage TTL cache
  // and lazy-loaded only when their respective modal/tab is opened.
  // Zero real-time onSnapshot listeners and zero periodic Firestore polling.
  useEffect(() => {
    const unsubLocalDevices = addDevicesLocalListener((deviceList) => {
      setDevices(deviceList);
    });
    const unsubLocalAudit = addAuditLogsLocalListener((logs) => {
      setAuditLogs(logs);
      setAuditLogsTotalCount((prev) => Math.max(prev + 1, logs.length));
    });

    if (!initialDataLoadedRef.current) {
      initialDataLoadedRef.current = true;
      (async () => {
        try {
          const activeList = await fetchActiveRentals(false);
          setRentals(getCachedCombinedRentals());

          // Fetch returned/total summary counts via getCountFromServer (1 aggregation read)
          const counts = await fetchRentalSummaryCounts(false);
          setRentalSummaryCounts({
            activeCount: activeList.length,
            returnedCount: counts.returnedCount,
            totalCount: activeList.length + counts.returnedCount,
          });
        } catch (err) {
          console.warn('Initial essential kiosk fetch notice:', err);
        }
      })();
    }

    const handleBackupRestored = (event: Event) => {
      const detail = (event as CustomEvent<BackupPayloadData>).detail;
      if (!detail) return;
      if (Array.isArray(detail.devices)) {
        const sortedDevices = [...detail.devices].sort(compareDevices);
        setCachedDevicesFromRestore(sortedDevices);
        setDevices(sortedDevices);
      }
      if (Array.isArray(detail.rentals)) {
        setCachedRentalsFromRestore(detail.rentals);
        setRentals(getCachedCombinedRentals());
        const activeCount = detail.rentals.filter((r) => r.status === '대여 중').length;
        const returnedCount = detail.rentals.filter((r) => r.status === '반납 완료').length;
        setRentalSummaryCounts({
          activeCount,
          returnedCount,
          totalCount: activeCount + returnedCount,
        });
        setHasMoreReturned(false);
      }
      if (Array.isArray(detail.whitelist)) {
        setCachedWhitelistFromRestore(detail.whitelist);
        setWhitelistUsers(detail.whitelist);
      }
      if (Array.isArray(detail.teachers)) {
        const sortedTeachers = [...detail.teachers].sort(compareTeachers);
        setCachedTeachersFromRestore(sortedTeachers);
        setTeachers(sortedTeachers);
      }
      if (Array.isArray(detail.approvers)) {
        setCachedApproversFromRestore(detail.approvers);
        setApprovers(detail.approvers);
      }
    };
    window.addEventListener('tabzone-backup-restored', handleBackupRestored);

    return () => {
      unsubLocalDevices();
      unsubLocalAudit();
      window.removeEventListener('tabzone-backup-restored', handleBackupRestored);
    };
  }, []);

  // Lazy-load helpers (in-memory cached inside each service -> 0 duplicate reads on reopen/tab switch)
  const ensureTeachersAndApproversLoaded = useCallback(async (forceRefresh = false) => {
    try {
      const [teacherList, approverList] = await Promise.all([
        fetchTeachers(forceRefresh),
        fetchApprovers(forceRefresh),
      ]);
      teachersApproversLoadedRef.current = true;
      setTeachers(teacherList);
      setApprovers(approverList);
    } catch (err) {
      console.warn('Lazy fetch teachers/approvers notice:', err);
    }
  }, []);

  const ensureApproversLoaded = useCallback(async (forceRefresh = false) => {
    try {
      const approverList = await fetchApprovers(forceRefresh);
      setApprovers(approverList);
    } catch (err) {
      console.warn('Lazy fetch approvers notice:', err);
    }
  }, []);

  const ensureReturnedRentalsLoaded = useCallback(async (forceRefresh = false) => {
    if (!forceRefresh && isReturnedHistoryLoaded()) {
      setRentals(getCachedCombinedRentals());
      setHasMoreReturned(getHasMoreReturnedRentals());
      return;
    }
    setIsLoadingReturned(true);
    try {
      const res = await fetchInitialReturnedRentals(RETURNED_HISTORY_PAGE_SIZE, forceRefresh);
      setRentals(getCachedCombinedRentals());
      setHasMoreReturned(res.hasMore);
    } catch (err) {
      console.warn('Lazy fetch returned rentals notice:', err);
    } finally {
      setIsLoadingReturned(false);
    }
  }, []);

  const handleLoadMoreReturned = useCallback(async () => {
    if (isLoadingMoreReturned) return;
    setIsLoadingMoreReturned(true);
    try {
      const res = await fetchMoreReturnedRentals(RETURNED_HISTORY_PAGE_SIZE);
      setRentals(getCachedCombinedRentals());
      setHasMoreReturned(res.hasMore);
    } catch (err) {
      console.warn('Load more returned rentals notice:', err);
    } finally {
      setIsLoadingMoreReturned(false);
    }
  }, [isLoadingMoreReturned]);

  const handleRentalTabChange = useCallback(
    (tab: 'active' | 'returned' | 'all') => {
      if (tab === 'returned' || tab === 'all') {
        void ensureReturnedRentalsLoaded(false);
      }
    },
    [ensureReturnedRentalsLoaded]
  );

  // Event-driven lightweight sync: called ONLY when user actually clicks Rental or Return
  // after stale idle time (> 60s), ensuring fresh cart counts with 0 reads while idle.
  const refreshActiveRentalsIfStale = useCallback(async () => {
    const ACTIVE_STALE_MS = 60 * 1000;
    if (Date.now() - getLastActiveRentalsSyncTs() < ACTIVE_STALE_MS) return;
    if (isSyncingActiveRef.current) return;
    isSyncingActiveRef.current = true;
    try {
      const activeList = await fetchActiveRentals(true);
      setRentals(getCachedCombinedRentals());
      setRentalSummaryCounts((prev) => ({
        ...prev,
        activeCount: activeList.length,
        totalCount: activeList.length + prev.returnedCount,
      }));
    } catch (err) {
      console.warn('Event-driven active rental sync notice:', err);
    } finally {
      isSyncingActiveRef.current = false;
    }
  }, []);

  const handleOpenRentalModal = useCallback(() => {
    setIsRentalModalOpen(true);
    void ensureTeachersAndApproversLoaded(false);
    void refreshActiveRentalsIfStale();
  }, [ensureTeachersAndApproversLoaded, refreshActiveRentalsIfStale]);

  const handleOpenReturnModal = useCallback(() => {
    void ensureApproversLoaded(false);
    void refreshActiveRentalsIfStale();
  }, [ensureApproversLoaded, refreshActiveRentalsIfStale]);

  const handleOpenWhitelistModal = useCallback(() => {
    if (!isApprovedAdmin(currentUser)) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      return;
    }
    setIsWhitelistModalOpen(true);
    void (async () => {
      try {
        const [users, deviceList, auditCount] = await Promise.all([
          fetchWhitelist(false),
          fetchDevices(false),
          fetchAuditLogsCount(false),
          ensureTeachersAndApproversLoaded(false),
          ensureReturnedRentalsLoaded(false),
        ]);
        devicesLoadedRef.current = true;
        setWhitelistUsers(users);
        setDevices(deviceList);
        setAuditLogsTotalCount(auditCount);
      } catch (err) {
        console.warn('Lazy fetch master management data notice:', err);
      }
    })();
  }, [currentUser, ensureTeachersAndApproversLoaded, ensureReturnedRentalsLoaded]);

  const handleOpenAuditLogsModal = useCallback(() => {
    if (!isApprovedAdmin(currentUser)) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      return;
    }
    setIsAuditLogsModalOpen(true);
    setIsLoadingAuditLogs(true);
    void fetchAuditLogs(30, false)
      .then((logs) => {
        setAuditLogs(logs);
      })
      .finally(() => {
        setIsLoadingAuditLogs(false);
      });
  }, [currentUser]);

  const handleRefreshAuditLogs = useCallback(async () => {
    if (!isApprovedAdmin(currentUser)) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      return;
    }
    setIsLoadingAuditLogs(true);
    try {
      const [logs, count] = await Promise.all([
        fetchAuditLogs(30, true),
        fetchAuditLogsCount(true),
      ]);
      setAuditLogs(logs);
      setAuditLogsTotalCount(count);
    } finally {
      setIsLoadingAuditLogs(false);
    }
  }, [currentUser]);

  const handleOpenAnalyticsModal = useCallback(() => {
    if (!isApprovedSuperAdmin(currentUser)) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      return;
    }
    setIsAnalyticsModalOpen(true);
    void Promise.all([
      ensureReturnedRentalsLoaded(false),
      ensureTeachersAndApproversLoaded(false),
    ]);
  }, [currentUser, ensureReturnedRentalsLoaded, ensureTeachersAndApproversLoaded]);

  // Manual Refresh button handler (On-demand one-shot sync for kiosk screen; guarded by useRef)
  const handleManualRefresh = useCallback(async () => {
    if (isRefreshingRef.current) return;
    isRefreshingRef.current = true;
    setIsRefreshingData(true);
    try {
      const tasks: Promise<unknown>[] = [fetchActiveRentals(true)];
      if (isReturnedHistoryLoaded()) {
        tasks.push(fetchInitialReturnedRentals(RETURNED_HISTORY_PAGE_SIZE, true));
      }
      if (devicesLoadedRef.current) {
        tasks.push(fetchDevices(true));
      }
      if (teachersApproversLoadedRef.current) {
        tasks.push(fetchTeachers(true), fetchApprovers(true));
      }

      const results = await Promise.all(tasks);
      const activeList = results[0] as Rental[];
      const counts = await fetchRentalSummaryCounts(true);

      if (devicesLoadedRef.current) {
        setDevices(getLocalDevices());
      }
      setRentals(getCachedCombinedRentals());
      setHasMoreReturned(getHasMoreReturnedRentals());
      setRentalSummaryCounts({
        activeCount: activeList.length,
        returnedCount: counts.returnedCount,
        totalCount: activeList.length + counts.returnedCount,
      });

      if (teachersApproversLoadedRef.current) {
        setTeachers(getLocalTeachers());
        setApprovers(getLocalApprovers());
      }

      showToast('🔄 최신 태블릿 대여·반납 현황을 불러왔습니다.');
    } catch (err) {
      console.warn('Manual refresh error:', err);
      showToast('⚠️ 새로고침 중 일시적인 오류가 발생했습니다.');
    } finally {
      isRefreshingRef.current = false;
      setIsRefreshingData(false);
    }
  }, []);

  // Unauthorized Account Immediate Kickout: destroy Firebase session, purge caches, close admin UI, return to kiosk
  const rejectUnauthorizedAccount = async (email: string) => {
    verifiedApprovedUidRef.current = null;
    await signOutUser();
    setCurrentUser(null);
    setIsWhitelistModalOpen(false);
    setIsAuditLogsModalOpen(false);
    setIsAnalyticsModalOpen(false);
    setIsLoginModalOpen(false);
    setRejectedEmail(email || null);
    setAuthError(UNAUTHORIZED_ADMIN_MESSAGE);
    showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
  };

  // Post-Authentication Handler with Strict Firestore Whitelist & Active-Status Verification
  const handlePostAuthUser = async (user: User, options?: { fromRestore?: boolean }) => {
    const userEmail = (user.email || '').trim().toLowerCase();
    if (!userEmail) {
      await rejectUnauthorizedAccount('');
      return;
    }

    // Concurrency guard to avoid duplicate Firestore getDoc calls for the same uid
    if (authVerifyInFlightRef.current === user.uid) {
      return;
    }
    authVerifyInFlightRef.current = user.uid;

    try {
      // 1. Built-in Admin check (averver100@gmail.com, edutech@sangilmedia.hs.kr)
      if (isBuiltinAdmin(userEmail)) {
        const isAverver = userEmail === SUPER_ADMIN_EMAIL.toLowerCase();
        const adminUser: AuthUser = {
          uid: user.uid,
          email: userEmail,
          displayName:
            user.displayName ||
            (isAverver ? '최고 관리자 (averver100)' : '에듀테크 총괄관리자 (상일미디어고)'),
          photoURL: user.photoURL || undefined,
          role: 'superadmin',
          isWhitelisted: true,
          status: 'active',
          department: '교육정보부 총괄',
        };
        verifiedApprovedUidRef.current = user.uid;
        saveAuthSession(adminUser);
        setCurrentUser(adminUser);
        setAuthError(null);
        setRejectedEmail(null);
        setIsLoginModalOpen(false);
        ensureBuiltinAdminsInDb().catch(() => {});
        if (!options?.fromRestore) {
          showToast(`${adminUser.displayName} 권한으로 로그인되었습니다.`);
        }
        return;
      }

      // 2. Always verify Firestore whitelist active/approved status on both login & auth restoration (single getDoc)
      if (!options?.fromRestore) {
        setLoginStatusText('Firestore 최신 서버 화이트리스트 승인 상태를 확인하는 중...');
      }
      const verification = await verifyUserWhitelist(userEmail, true);
      if (
        verification.isWhitelisted &&
        (verification.role === 'superadmin' || verification.role === 'admin')
      ) {
        const authUser: AuthUser = {
          uid: user.uid,
          email: userEmail,
          displayName: user.displayName || verification.userData?.name || userEmail.split('@')[0],
          photoURL: user.photoURL || undefined,
          role: verification.role,
          isWhitelisted: true,
          status: verification.status || 'active',
          department: verification.userData?.department,
        };
        verifiedApprovedUidRef.current = user.uid;
        saveAuthSession(authUser);
        setCurrentUser(authUser);
        setAuthError(null);
        setRejectedEmail(null);
        setIsLoginModalOpen(false);
        if (!options?.fromRestore) {
          showToast(`${authUser.displayName} 선생님 로그인 완료`);
        }
      } else {
        // 3. Rejected: Not in whitelist or suspended/deleted -> immediately destroy session & return to kiosk
        await rejectUnauthorizedAccount(userEmail);
      }
    } finally {
      if (authVerifyInFlightRef.current === user.uid) {
        authVerifyInFlightRef.current = null;
      }
    }
  };

  // Google Popup Login (devicecare logic)
  const handleGooglePopupLogin = async () => {
    setIsLoggingIn(true);
    setLoginStatusText('Google 계정 인증 창을 여는 중...');
    setAuthError(null);
    setRejectedEmail(null);
    try {
      const user = await signInWithGooglePopup();
      if (user) {
        setLoginStatusText('Firestore 최신 서버 화이트리스트 인가 권한을 확인하는 중...');
        await handlePostAuthUser(user, { fromRestore: false });
      }
    } catch (err: any) {
      console.warn('Google Popup Login Notice:', err);
      setIsLoggingIn(false);
      setLoginStatusText('');
      const code = err?.code || '';
      const msg = err?.message || '';
      if (code === 'auth/popup-closed-by-user') {
        return;
      }
      if (code === 'auth/popup-blocked') {
        setAuthError(
          '브라우저에서 로그인 팝업 창이 차단되었습니다. 주소창의 팝업 차단을 해제하시거나 아래 [모바일/리다이렉트 로그인]을 이용해주세요.'
        );
        return;
      }
      if (msg.includes('403') || code.includes('disallowed_useragent')) {
        setAuthError(
          'Google 보안 정책(403): 인앱 브라우저에서는 로그인이 제한됩니다. 기본 브라우저(Safari/Chrome)로 열어주세요.'
        );
        return;
      }
      const parsed = parseAuthError(err);
      setAuthError(
        parsed.message ||
          'Google 로그인 창 연결 중 오류가 발생했습니다. 모바일 환경이거나 팝업이 차단된 경우 아래 [모바일/리다이렉트 로그인]을 이용하세요.'
      );
    } finally {
      setIsLoggingIn(false);
      setLoginStatusText('');
    }
  };

  // Google Redirect Login (devicecare logic)
  const handleGoogleRedirectLogin = async () => {
    setIsLoggingIn(true);
    setLoginStatusText('Google 로그인 페이지로 이동합니다...');
    setAuthError(null);
    setRejectedEmail(null);
    try {
      await signInWithGoogleRedirect();
    } catch (err: any) {
      console.error('Google Redirect Login error:', err);
      setIsLoggingIn(false);
      setLoginStatusText('');
      const msg = err?.message || '';
      if (msg.includes('403')) {
        setAuthError(
          'Google 보안 정책(403): 인앱 브라우저에서는 로그인이 제한됩니다. 기본 브라우저(Safari/Chrome)로 열어주세요.'
        );
      } else {
        setAuthError(
          'Google 리다이렉트 페이지 연결 중 오류가 발생했습니다: ' + (msg || '다시 시도해 주세요.')
        );
      }
    }
  };

  // Cross-Domain srider.kr SSO Session Restoration (strictly verified)
  const handleCheckSSO = (): boolean => {
    const ssoUser = checkSSORestoration();
    if (ssoUser && isBuiltinAdmin(ssoUser.email)) {
      setCurrentUser(ssoUser);
      setIsLoginModalOpen(false);
      showToast(`${ssoUser.displayName} 계정으로 통합 세션이 연결되었습니다.`);
      return true;
    }
    if (ssoUser && isApprovedAdmin(ssoUser)) {
      // Verify cached non-builtin user against Firestore whitelist asynchronously before granting access
      void verifyUserWhitelist(ssoUser.email, true).then(async (verification) => {
        if (
          verification.isWhitelisted &&
          (verification.role === 'superadmin' || verification.role === 'admin')
        ) {
          const verifiedUser: AuthUser = {
            ...ssoUser,
            role: verification.role,
            isWhitelisted: true,
            status: verification.status || 'active',
          };
          saveAuthSession(verifiedUser);
          setCurrentUser(verifiedUser);
          setIsLoginModalOpen(false);
          showToast(`${verifiedUser.displayName} 계정으로 통합 세션이 연결되었습니다.`);
        } else {
          await rejectUnauthorizedAccount(ssoUser.email);
        }
      });
      return true;
    } else {
      setAuthError('다른 srider.kr 앱의 로그인 세션을 발견하지 못했습니다. Google 계정으로 로그인해 주세요.');
      return false;
    }
  };

  // Logout (destroy session and purge cross-domain cookies)
  const handleLogout = async () => {
    if (typeof document !== 'undefined') {
      document.cookie =
        'master_sso_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; domain=.srider.kr; path=/';
      document.cookie =
        'master_sso_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; path=/';
    }
    verifiedApprovedUidRef.current = null;
    await signOutUser();
    setCurrentUser(null);
    setIsWhitelistModalOpen(false);
    setIsAuditLogsModalOpen(false);
    setIsAnalyticsModalOpen(false);
    showToast('로그아웃되었습니다. (세션 및 도메인 쿠키 완전 삭제)');
  };

  // Toast notice helper (tracks timer to avoid leaks/overlap)
  const showToast = (text: string, durationMs = 3500) => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
    }
    setActionNotice(text);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setActionNotice(null);
    }, durationMs);
  };

  // Submit Rental Form
  const handleCreateRental = async (data: {
    period: string;
    gradeClass: string;
    teacherName: string;
    studentRep: string;
    cartUsed: CartType;
    quantity: number;
    approver: string;
    expectedReturnAt?: string | null;
    studentSignature?: string | null;
  }) => {
    setIsSubmittingRental(true);
    try {
      const operator = currentUser
        ? { uid: currentUser.uid, email: currentUser.email }
        : { uid: 'kiosk-student-rep', email: 'kiosk@tab.srider.kr' };

      const newRental = await createRental(operator, data);
      playRentalSuccessSound();
      setRentals((prev) => [newRental, ...prev.filter((r) => r.id !== newRental.id)]);
      setRentalSummaryCounts((prev) => ({
        activeCount: prev.activeCount + 1,
        returnedCount: prev.returnedCount,
        totalCount: prev.totalCount + 1,
      }));
      const expectedSuffix = newRental.expectedReturnAt
        ? ` (반납예정 ${formatTimeHHMM(newRental.expectedReturnAt)})`
        : '';
      showToast(
        `✅ ${data.teacherName} (${data.gradeClass}) ${data.cartUsed} ${data.quantity}대 대여가 완료되었습니다!${expectedSuffix}`
      );
    } catch (err: any) {
      console.error('Failed to create rental', err);
      throw err;
    } finally {
      setIsSubmittingRental(false);
    }
  };

  // One-click Consecutive Class Extension (1 write, 0 reads, concurrency-locked)
  const handleExtendRental = async (
    rental: Rental,
    extensionData: { period: string; expectedReturnAt: string }
  ) => {
    if (extendingLockRef.current === rental.id) return;
    extendingLockRef.current = rental.id;
    setExtendingId(rental.id);
    try {
      const operator = currentUser
        ? { uid: currentUser.uid, email: currentUser.email }
        : { uid: 'kiosk-extend', email: 'extend@tab.srider.kr' };

      const extendedRecord = await extendRental(operator, rental, extensionData);
      setRentals((prev) =>
        prev.map((r) => (r.id === rental.id ? extendedRecord : r))
      );
      showToast(
        `⏩ ${rental.teacherName} (${rental.gradeClass}) ${extendedRecord.period} (반납예정 ${formatTimeHHMM(
          extendedRecord.expectedReturnAt
        )})으로 연장되었습니다.`
      );
    } catch (err: any) {
      console.error('Extend rental error:', err);
      showToast('❌ 대여 연장 처리 중 오류가 발생했습니다.');
      throw err;
    } finally {
      extendingLockRef.current = null;
      setExtendingId(null);
    }
  };

  // Process Return with returnApprover and returnNotes
  const handleReturnRental = async (
    rental: Rental,
    returnData: { returnApprover: string; returnNotes: string }
  ) => {
    setReturningId(rental.id);
    try {
      const operator = currentUser
        ? { uid: currentUser.uid, email: currentUser.email }
        : { uid: 'kiosk-return', email: 'return@tab.srider.kr' };

      const returnedRecord = await returnRental(operator, rental, returnData);
      setRentals((prev) =>
        prev.map((r) => (r.id === rental.id ? returnedRecord : r))
      );
      setRentalSummaryCounts((prev) => ({
        activeCount: Math.max(0, prev.activeCount - 1),
        returnedCount: prev.returnedCount + 1,
        totalCount: prev.totalCount,
      }));
      playReturnSuccessSound();
      const notePreview = returnData.returnNotes ? ` [비고: ${returnData.returnNotes}]` : '';
      showToast(
        `📦 ${rental.teacherName} (${rental.gradeClass}) ${rental.cartUsed} ${rental.quantity}대 반납이 완료되었습니다. (반납승인: ${returnData.returnApprover})${notePreview}`
      );
    } catch (err: any) {
      console.error('Return error:', err);
      showToast('❌ 반납 처리 중 오류가 발생했습니다.');
    } finally {
      setReturningId(null);
    }
  };

  // Admin & Superadmin: Update rental or return details in Master Management
  const handleUpdateRental = async (
    originalRental: Rental,
    updates: RentalUpdateInput
  ) => {
    if (!isApprovedAdmin(currentUser) || !currentUser) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      throw new Error(UNAUTHORIZED_ADMIN_MESSAGE);
    }
    const operator = { uid: currentUser.uid, email: currentUser.email };

    const updated = await updateRentalRecord(operator, originalRental, updates);
    setRentals((prev) => prev.map((r) => (r.id === originalRental.id ? updated : r)));
    if (originalRental.status !== updated.status) {
      setRentalSummaryCounts((prev) => {
        const activeDelta = updated.status === '대여 중' ? 1 : -1;
        const returnedDelta = updated.status === '반납 완료' ? 1 : -1;
        const nextActive = Math.max(0, prev.activeCount + activeDelta);
        const nextReturned = Math.max(0, prev.returnedCount + returnedDelta);
        return {
          activeCount: nextActive,
          returnedCount: nextReturned,
          totalCount: nextActive + nextReturned,
        };
      });
    }
    showToast(
      `✏️ [${updated.teacherName} / ${updated.gradeClass}] 대여·반납 정보가 수정되었습니다.`
    );
  };

  // Admin & Superadmin: Delete rental record in Master Management
  const handleDeleteRental = async (rental: Rental) => {
    if (!isApprovedAdmin(currentUser) || !currentUser) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      throw new Error(UNAUTHORIZED_ADMIN_MESSAGE);
    }
    const operator = { uid: currentUser.uid, email: currentUser.email };

    await deleteRentalRecord(operator, rental);
    setRentals((prev) => prev.filter((r) => r.id !== rental.id));
    setRentalSummaryCounts((prev) => {
      const nextActive =
        rental.status === '대여 중' ? Math.max(0, prev.activeCount - 1) : prev.activeCount;
      const nextReturned =
        rental.status === '반납 완료' ? Math.max(0, prev.returnedCount - 1) : prev.returnedCount;
      return {
        activeCount: nextActive,
        returnedCount: nextReturned,
        totalCount: nextActive + nextReturned,
      };
    });
    showToast(`🗑️ [${rental.teacherName} / ${rental.gradeClass}] 대여 기록이 삭제되었습니다.`);
  };

  // Whitelist management handlers (Verified Approved Admins)
  const handleAddWhitelist = async (newUser: {
    email: string;
    name: string;
    department: string;
  }) => {
    if (!isApprovedAdmin(currentUser) || !currentUser) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      throw new Error(UNAUTHORIZED_ADMIN_MESSAGE);
    }
    const operator = { uid: currentUser.uid, email: currentUser.email };
    await addWhitelistUser(operator, newUser);
    setWhitelistUsers((prev) => {
      const filtered = prev.filter((u) => u.email.toLowerCase() !== newUser.email.toLowerCase());
      return [
        {
          email: newUser.email.trim().toLowerCase(),
          name: newUser.name.trim(),
          department: newUser.department.trim() || '교무실',
          role: 'admin',
          status: 'active',
          createdAt: new Date().toISOString(),
          addedBy: operator.email,
        },
        ...filtered,
      ];
    });
    showToast(`교직원 [${newUser.name}] 계정이 화이트리스트에 등록되었습니다.`);
  };

  const handleRemoveWhitelist = async (email: string) => {
    if (!isApprovedAdmin(currentUser) || !currentUser) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      throw new Error(UNAUTHORIZED_ADMIN_MESSAGE);
    }
    const operator = { uid: currentUser.uid, email: currentUser.email };
    await removeWhitelistUser(operator, email);
    setWhitelistUsers((prev) => prev.filter((u) => u.email.toLowerCase() !== email.toLowerCase()));
    showToast(`교직원 [${email}] 계정 접근 권한이 해제되었습니다.`);
  };

  // Teacher management handlers
  const handleAddTeacher = async (newTeacher: { name: string; subject: string }) => {
    if (!isApprovedAdmin(currentUser) || !currentUser) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      throw new Error(UNAUTHORIZED_ADMIN_MESSAGE);
    }
    const operator = { uid: currentUser.uid, email: currentUser.email };
    const createdTeacher = await addTeacher(operator, newTeacher);
    setTeachers((prev) => {
      if (
        prev.some(
          (t) =>
            t.id === createdTeacher.id ||
            (t.name.trim() === createdTeacher.name.trim() &&
              t.subject.trim() === createdTeacher.subject.trim())
        )
      ) {
        return prev;
      }
      const updated = [...prev, createdTeacher];
      return updated.sort(compareTeachers);
    });
    showToast(`담당 교사 [${newTeacher.name}] 선생님이 등록되었습니다.`);
  };

  const handleRemoveTeacher = async (teacherId: string, name: string) => {
    if (!isApprovedAdmin(currentUser) || !currentUser) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      throw new Error(UNAUTHORIZED_ADMIN_MESSAGE);
    }
    const operator = { uid: currentUser.uid, email: currentUser.email };
    await removeTeacher(operator, teacherId, name);
    setTeachers((prev) => prev.filter((t) => t.id !== teacherId));
    showToast(`담당 교사 [${name}] 선생님이 목록에서 삭제되었습니다.`);
  };

  // Approver management handlers
  const handleAddApprover = async (newApprover: { name: string; position: string }) => {
    if (!isApprovedAdmin(currentUser) || !currentUser) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      throw new Error(UNAUTHORIZED_ADMIN_MESSAGE);
    }
    const operator = { uid: currentUser.uid, email: currentUser.email };
    const createdApprover = await addApprover(operator, newApprover);
    setApprovers((prev) => {
      if (
        prev.some(
          (a) =>
            a.id === createdApprover.id ||
            (a.name.trim() === createdApprover.name.trim() &&
              a.position.trim() === createdApprover.position.trim())
        )
      ) {
        return prev;
      }
      return [...prev, createdApprover];
    });
    showToast(`대여 승인자 [${newApprover.name}]님이 등록되었습니다.`);
  };

  const handleRemoveApprover = async (approverId: string, name: string) => {
    if (!isApprovedAdmin(currentUser) || !currentUser) {
      showToast(`⛔ ${UNAUTHORIZED_ADMIN_MESSAGE}`, 5500);
      throw new Error(UNAUTHORIZED_ADMIN_MESSAGE);
    }
    const operator = { uid: currentUser.uid, email: currentUser.email };
    await removeApprover(operator, approverId, name);
    setApprovers((prev) => prev.filter((a) => a.id !== approverId));
    showToast(`대여 승인자 [${name}]님이 목록에서 삭제되었습니다.`);
  };

  // Compute storage capacities and recommended alternating cart
  const { cartA, cartB, totalAvailable } = calculateCartCapacities(rentals);
  const recommendedCart = getRecommendedCart(rentals);
  const activeRentals = rentals.filter((r) => r.status === '대여 중');
  const isAuthorizedAdmin = isApprovedAdmin(currentUser);
  const isAuthorizedSuperAdmin = isApprovedSuperAdmin(currentUser);


  return (
    <div className="min-h-screen md:h-screen md:max-h-screen md:overflow-hidden bg-slate-50 flex flex-col font-sans">
      {/* 5-layer loop protected PWA Update Prompt */}
      <PWAUpdatePrompt />

      {/* Header */}
      <Header
        currentUser={currentUser}
        onOpenLogin={() => setIsLoginModalOpen(true)}
        onOpenWhitelist={handleOpenWhitelistModal}
        onOpenAuditLogs={handleOpenAuditLogsModal}
        onLogout={handleLogout}
        onTriggerScreensaver={() => setIsIdle(true)}
        onRefresh={handleManualRefresh}
        isRefreshing={isRefreshingData}
      />

      {/* Floating Action Notice Toast */}
      {actionNotice && (
        <div className="fixed top-18 left-1/2 -translate-x-1/2 z-50 animate-in fade-in slide-in-from-top-3 duration-200">
          <div
            className={`px-5 py-3 rounded-2xl text-white text-xs sm:text-sm font-bold shadow-xl border flex items-center gap-2 backdrop-blur-md ${
              actionNotice.startsWith('⛔')
                ? 'bg-rose-950/95 border-rose-500/70'
                : 'bg-slate-900/95 border-slate-700'
            }`}
          >
            {actionNotice.startsWith('⛔') ? (
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            ) : (
              <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
            )}
            <span>{actionNotice}</span>
          </div>
        </div>
      )}

      {/* Main Content Area (Galaxy Tab S6 Lite 5:3 Landscape & Desktop Single-Viewport Optimized) */}
      <main className="flex-1 md:min-h-0 md:overflow-hidden max-w-[1440px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-2 sm:py-2.5 flex flex-col gap-2">

        {/* Superadmin Analytics Quick Access Banner (Strictly verified superadmin only) */}
        {isAuthorizedSuperAdmin && (
          <div className="px-3 sm:px-3.5 py-1.5 sm:py-2 rounded-xl bg-gradient-to-r from-slate-900 via-indigo-950 to-blue-950 text-white border border-indigo-800/40 shadow-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 shrink-0 animate-in fade-in">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="w-8 h-8 rounded-lg bg-indigo-500/25 border border-indigo-400/30 flex items-center justify-center shrink-0">
                <BarChart3 className="w-4 h-4 text-indigo-300" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-xs sm:text-sm font-black text-white leading-tight whitespace-nowrap">
                    슈퍼관리자 대여 통계 분석 대시보드
                  </h3>
                  <span className="px-2 py-0.2 rounded-full bg-purple-500/20 text-purple-200 text-[10px] font-bold border border-purple-400/30 whitespace-nowrap">
                    누적 {Math.max(rentalSummaryCounts.totalCount, rentals.length)}건 집계
                  </span>
                </div>
                <p className="text-[11px] text-indigo-200 leading-tight truncate hidden lg:block">
                  요일별·시간대(교시)별 빈도, 누적·주간·월간 추이, 선생님 및 학급별 대여 순위 차트와 기간별 검색 및 엑셀(.xlsx) 추출
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleOpenAnalyticsModal}
              className="flex items-center gap-1.5 h-8 px-3 rounded-lg bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 active:scale-95 text-white font-bold text-xs shadow-sm transition cursor-pointer whitespace-nowrap shrink-0"
            >
              <BarChart3 className="w-3.5 h-3.5" />
              <span>정밀 분석 대시보드 열기</span>
            </button>
          </div>
        )}

        {/* Dashboard Status Cards (A/B Storage & Capacity) */}
        <DashboardStatus
          cartA={cartA}
          cartB={cartB}
          totalAvailable={totalAvailable}
          recommendedCart={recommendedCart}
          activeRentalsCount={activeRentals.length}
          onOpenRentalModal={handleOpenRentalModal}
        />

        {/* Rentals List (Active rentals loaded immediately; past history lazy-loaded 30 per page) */}
        <RentalList
          rentals={rentals}
          approvers={approvers}
          summaryCounts={rentalSummaryCounts}
          onTabChange={handleRentalTabChange}
          isLoadingReturned={isLoadingReturned}
          isLoadingMoreReturned={isLoadingMoreReturned}
          hasMoreReturned={hasMoreReturned}
          onLoadMoreReturned={handleLoadMoreReturned}
          onOpenReturnModal={handleOpenReturnModal}
          idleResetSignal={idleResetSignal}
          onReturn={handleReturnRental}
          returningId={returningId}
          onExtend={handleExtendRental}
          extendingId={extendingId}
        />
      </main>

      {/* Footer */}
      <footer className="mt-auto py-1.5 sm:py-2 border-t border-slate-200/80 bg-white text-center text-xs text-slate-500 font-normal select-none shrink-0">
        <div className="max-w-[1440px] mx-auto px-4 flex flex-wrap items-center justify-center gap-2 sm:gap-2.5">
          <span className="text-slate-500 font-normal tracking-tight">
            Copyright 2026 버버&amp;싱글라이더
          </span>

          <span
            className="px-2 py-0.5 rounded-md bg-slate-100/90 border border-slate-200/90 text-slate-600 font-mono text-[11px] font-medium tracking-tight"
            title={`현재 배포 버전: ${APP_VERSION}`}
          >
            {APP_VERSION}
          </span>

          <button
            type="button"
            onClick={async () => {
              showToast(`업데이트를 확인하는 중입니다... (${APP_VERSION})`);
              try {
                let hasRealUpdate = false;
                let remoteVersion: string | null = null;
                try {
                  const res = await fetch(`/version.json?_t=${Date.now()}`, {
                    cache: 'no-store',
                    headers: { 'Cache-Control': 'no-cache, no-store' },
                  });
                  if (res.ok) {
                    const data = await res.json();
                    const candidate =
                      typeof data?.version === 'string' ? data.version.trim() : null;
                    if (candidate && isNewerVersion(candidate, APP_VERSION)) {
                      hasRealUpdate = true;
                      remoteVersion = candidate;
                    }
                  }
                } catch {}

                if ('serviceWorker' in navigator) {
                  const reg = await navigator.serviceWorker.getRegistration();
                  if (reg) {
                    await reg.update().catch(() => {});
                    if (hasRealUpdate && reg.waiting) {
                      reg.waiting.postMessage({ type: 'SKIP_WAITING' });
                    }
                  }
                }

                if (hasRealUpdate && remoteVersion) {
                  showToast(`새로운 업데이트가 있습니다. (${remoteVersion})`);
                  window.dispatchEvent(
                    new CustomEvent('pwa-show-update-prompt', {
                      detail: { force: true, version: remoteVersion },
                    })
                  );
                  return;
                }

                setTimeout(() => {
                  showToast(`최신 버전을 사용 중입니다. (${APP_VERSION})`);
                }, 300);
              } catch (e) {
                showToast(`최신 버전을 사용 중입니다. (${APP_VERSION})`);
              }
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-100 hover:bg-slate-200/80 active:scale-95 text-slate-700 transition cursor-pointer font-semibold text-xs"
            title={`최신 버전 확인 (현재 릴리즈: ${APP_VERSION})`}
            aria-label="업데이트 확인"
          >
            <RefreshCw className="w-3 h-3 text-slate-600" />
            <span>업데이트 확인</span>
          </button>

          <button
            type="button"
            onClick={() => (isAuthorizedAdmin ? handleOpenWhitelistModal() : setIsLoginModalOpen(true))}
            className="w-6.5 h-6.5 rounded-full bg-slate-100/70 hover:bg-slate-200/80 active:scale-95 text-slate-400 hover:text-slate-600 transition flex items-center justify-center cursor-pointer"
            title="관리자 설정 (교직원 로그인)"
            aria-label="관리자 설정"
          >
            <Lock className="w-3 h-3" />
          </button>
        </div>
      </footer>

      {/* Modals */}
      {isRentalModalOpen && (
        <RentalFormModal
          isOpen={isRentalModalOpen}
          onClose={() => setIsRentalModalOpen(false)}
          recommendedCart={recommendedCart}
          cartA={cartA}
          cartB={cartB}
          teachers={teachers}
          approvers={approvers}
          onSubmit={handleCreateRental}
          isSubmitting={isSubmittingRental}
          rentals={rentals}
        />
      )}

      <LoginModal
        isOpen={isLoginModalOpen}
        onClose={() => setIsLoginModalOpen(false)}
        onGooglePopupLogin={handleGooglePopupLogin}
        onGoogleRedirectLogin={handleGoogleRedirectLogin}
        onCheckSSO={handleCheckSSO}
        authError={authError}
        isLoggingIn={isLoggingIn}
        loginStatusText={loginStatusText}
        onClearErrors={() => {
          setAuthError(null);
          setRejectedEmail(null);
          setLoginStatusText('');
        }}
      />

      {isWhitelistModalOpen && isAuthorizedAdmin && (
        <WhitelistModal
          isOpen={isWhitelistModalOpen}
          onClose={() => setIsWhitelistModalOpen(false)}
          currentUser={currentUser}
          devices={devices}
          rentals={rentals}
          onUpdateRental={handleUpdateRental}
          onDeleteRental={handleDeleteRental}
          whitelistUsers={whitelistUsers}
          onAddUser={handleAddWhitelist}
          onRemoveUser={handleRemoveWhitelist}
          teachers={teachers}
          onAddTeacher={handleAddTeacher}
          onRemoveTeacher={handleRemoveTeacher}
          approvers={approvers}
          onAddApprover={handleAddApprover}
          onRemoveApprover={handleRemoveApprover}
          auditLogsCount={auditLogsTotalCount}
          totalRentalsCount={Math.max(rentalSummaryCounts.totalCount, rentals.length)}
        />
      )}

      {isAuditLogsModalOpen && isAuthorizedAdmin && (
        <AuditLogModal
          isOpen={isAuditLogsModalOpen}
          onClose={() => setIsAuditLogsModalOpen(false)}
          currentUser={currentUser}
          auditLogs={auditLogs}
          isLoading={isLoadingAuditLogs}
          onRefresh={handleRefreshAuditLogs}
        />
      )}

      {isAnalyticsModalOpen && isAuthorizedSuperAdmin && (
        <AdminAnalyticsModal
          isOpen={isAnalyticsModalOpen}
          onClose={() => setIsAnalyticsModalOpen(false)}
          rentals={rentals}
          teachers={teachers}
          approvers={approvers}
          currentUser={currentUser}
        />
      )}

      {/* 30-Second Inactivity Kiosk Splash Screen */}
      <IdleSplashScreen
        isOpen={isIdle}
        onWakeUp={wakeUp}
        onOpenRental={() => {
          wakeUp();
          handleOpenRentalModal();
        }}
        rentals={rentals}
      />

      {/* Global Scroll-to-Top Floating Button (Main Page & Rental Tabs) */}
      <ScrollToTopButton hidden={isAnyModalOpen || isIdle} />
    </div>
  );
}
