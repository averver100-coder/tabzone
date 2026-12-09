import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { APP_VERSION, isNewerVersion } from './lib/appVersion';

type AccessState = 'checking' | 'granted' | 'denied';

/**
 * NetworkFirstGate
 * - 앱 실행(홈 화면 PWA 실행 포함) 시 반드시 서버(/version.json)에 실시간 네트워크 요청을 먼저 수행합니다.
 * - Cloudflare WAF에 의해 차단(403 등)되거나 오프라인/네트워크 오류 발생 시,
 *   저장된 캐시 화면을 절대 렌더링하지 않고 "네트워크 접근이 거부되었습니다" 텍스트만 표시합니다.
 */
function isDevOrLocalHost(): boolean {
  if (import.meta.env.DEV || import.meta.env.MODE === 'development') {
    return true;
  }
  if (typeof window === 'undefined') {
    return false;
  }
  const hostname = window.location.hostname.toLowerCase();
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname.startsWith('ais-dev-')
  );
}

function checkAllowedHostOrDev(): boolean {
  if (isDevOrLocalHost()) {
    return true;
  }
  const hostname = window.location.hostname.toLowerCase();
  return hostname.endsWith('.srider.kr');
}

function NetworkFirstGate() {
  const isAllowedHost = checkAllowedHostOrDev();
  const isDevLocal = isDevOrLocalHost();

  const [accessState, setAccessState] = useState<AccessState>(isDevLocal ? 'granted' : 'checking');

  useEffect(() => {
    if (isDevLocal) {
      setAccessState('granted');
      // 개발/로컬 환경에 이전에 등록된 서비스 워커가 남아 네트워크를 가로채는 경우 자동 해제
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker
          .getRegistrations()
          .then((registrations) => {
            registrations.forEach((reg) => {
              reg.unregister().catch(() => {});
            });
          })
          .catch(() => {});
      }
      return;
    }

    if (!isAllowedHost) {
      setAccessState('denied');
      return;
    }

    let isMounted = true;

    const purgeServiceWorkerCaches = async () => {
      try {
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
      } catch {
        // Ignore cache cleanup errors
      }
    };

    const verifyServerAccess = async () => {
      // Offline state immediate rejection
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        await purgeServiceWorkerCaches();
        if (isMounted) setAccessState('denied');
        return;
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 7000);

      try {
        // Probe origin server directly, bypassing all browser/SW caches
        const res = await fetch(`/version.json?_waf_probe=${Date.now()}`, {
          method: 'GET',
          cache: 'no-store',
          credentials: 'same-origin',
          headers: {
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            Pragma: 'no-cache',
            Accept: 'application/json',
          },
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        // Blocked by Cloudflare WAF (403, 401, 503, etc.) or any non-200 status
        if (!res.ok || res.status !== 200) {
          await purgeServiceWorkerCaches();
          if (isMounted) setAccessState('denied');
          return;
        }

        // Verify payload is genuine JSON from our server (not a WAF HTML challenge page)
        const contentType = res.headers.get('content-type') || '';
        const data = await res.json().catch(() => null);
        if (!data || typeof data.version !== 'string' || contentType.includes('text/html')) {
          await purgeServiceWorkerCaches();
          if (isMounted) setAccessState('denied');
          return;
        }

        const serverVersion = data.version.trim();
        console.info('[TabZone][PWA] 배포 버전 확인:', {
          clientVersion: APP_VERSION,
          serverVersion,
        });

        // If browser/PWA is running an older cached bundle than /version.json,
        // purge Cache Storage + activate waiting SW and reload ONCE before mounting <App /> (0 Firestore reads).
        if (serverVersion && isNewerVersion(serverVersion, APP_VERSION)) {
          let alreadyReloadedForVer = false;
          try {
            alreadyReloadedForVer =
              sessionStorage.getItem('tabzone_auto_upgraded_ver') === serverVersion;
          } catch {
            alreadyReloadedForVer = false;
          }

          if (!alreadyReloadedForVer) {
            console.warn(
              `[TabZone][PWA] 이전 빌드 캐시 감지 (client=${APP_VERSION} < server=${serverVersion}) → 캐시/서비스워커 갱신 후 1회 리로드`
            );
            try {
              sessionStorage.setItem('tabzone_auto_upgraded_ver', serverVersion);
            } catch {
              // Ignore storage error
            }
            await purgeServiceWorkerCaches();
            try {
              if ('serviceWorker' in navigator) {
                const regs = await navigator.serviceWorker.getRegistrations();
                await Promise.all(
                  regs.map(async (reg) => {
                    await reg.update().catch(() => {});
                    if (reg.waiting) {
                      reg.waiting.postMessage({ type: 'SKIP_WAITING' });
                    }
                  })
                );
              }
            } catch {
              // Ignore SW update error
            }
            window.location.reload();
            return;
          }
        }

        if (isMounted) {
          setAccessState('granted');
        }
      } catch {
        clearTimeout(timeoutId);
        await purgeServiceWorkerCaches();
        if (isMounted) {
          setAccessState('denied');
        }
      }
    };

    verifyServerAccess();

    const handleOffline = () => {
      purgeServiceWorkerCaches();
      if (isMounted) setAccessState('denied');
    };

    const handlePageShow = (e: PageTransitionEvent) => {
      if (e.persisted) {
        // Re-verify WAF/network access in background without unmounting <App />
        // so kiosk wake-up does not reset in-memory state or re-read Firestore.
        verifyServerAccess();
      }
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('pageshow', handlePageShow);

    return () => {
      isMounted = false;
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('pageshow', handlePageShow);
    };
  }, [isAllowedHost]);

  // 0. 호스트명이 .srider.kr로 끝나지 않으면 빈 화면(차단) 반환
  if (!isAllowedHost) {
    return null;
  }

  // 1. 서버 확인 중에는 캐시된 화면이 노출되지 않도록 빈 화면 렌더링
  if (accessState === 'checking') {
    return <div className="min-h-screen bg-white" />;
  }

  // 2. Cloudflare WAF 차단(403 등) 또는 네트워크 실패 시 캐시 화면 대신 에러 텍스트만 렌더링
  if (accessState === 'denied') {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center p-6 text-center select-none">
        <p className="text-base sm:text-lg font-bold text-slate-800 tracking-tight">
          네트워크 접근이 거부되었습니다
        </p>
      </div>
    );
  }

  // 3. 서버 정상 응답 확인 후에만 앱 렌더링
  return <App />;
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <NetworkFirstGate />
  </React.StrictMode>
);
