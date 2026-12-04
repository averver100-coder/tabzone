import crypto from 'crypto';
import fs from 'fs';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';
import {VitePWA} from 'vite-plugin-pwa';

interface VersionInfo {
  buildDate: string;
  patchNum: number;
  patchStr: string;
  version: string;
  buildId: string;
  cacheName: string;
  sourceHash: string;
}

function getKstDateTimeString(): string {
  const now = new Date();
  const kstDate = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const year = kstDate.getUTCFullYear();
  const month = String(kstDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(kstDate.getUTCDate()).padStart(2, '0');
  const hours = String(kstDate.getUTCHours()).padStart(2, '0');
  const minutes = String(kstDate.getUTCMinutes()).padStart(2, '0');
  return `${year}.${month}.${day}.${hours}${minutes}`;
}

function collectFilesRecursively(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursively(fullPath, out);
    } else if (entry.isFile()) {
      out.push(fullPath);
    }
  }
  return out;
}

function computeSourceHash(root: string): string {
  const hash = crypto.createHash('sha256');
  const targets = [
    ...collectFilesRecursively(path.resolve(root, 'src')),
    path.resolve(root, 'index.html'),
    path.resolve(root, 'package.json'),
  ];
  for (const filePath of targets) {
    if (!fs.existsSync(filePath)) continue;
    const rel = path.relative(root, filePath).replace(/\\/g, '/');
    hash.update(rel);
    hash.update(fs.readFileSync(filePath));
  }
  return hash.digest('hex').slice(0, 16);
}

let cachedBuildVersionInfo: VersionInfo | null = null;

function resolveVersionInfo(command: 'build' | 'serve'): VersionInfo {
  if (cachedBuildVersionInfo) {
    return cachedBuildVersionInfo;
  }

  const root = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  const currentSourceHash = computeSourceHash(root);
  const versionTag = getKstDateTimeString(); // e.g. 2026.12.05.0403
  const version = `V${versionTag}`;
  const buildId = `tabzone-${version}`;
  const cacheName = `tabzone-cache-${version}`;

  cachedBuildVersionInfo = {
    buildDate: versionTag.slice(0, 10),
    patchNum: parseInt(versionTag.slice(11), 10),
    patchStr: versionTag.slice(11),
    version,
    buildId,
    cacheName,
    sourceHash: currentSourceHash,
  };

  return cachedBuildVersionInfo;
}

function versionJsonPlugin(versionInfo: VersionInfo, command: 'build' | 'serve') {
  return {
    name: 'version-json-sync',
    buildStart() {
      // 개발 서버 실행(serve) 시에는 version.json을 임의로 덮어쓰지 않아 빌드 버전과 충돌 방지
      if (command !== 'build') return;

      try {
        const root = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
        const publicDir = path.resolve(root, 'public');
        if (!fs.existsSync(publicDir)) {
          fs.mkdirSync(publicDir, { recursive: true });
        }
        const vPath = path.resolve(publicDir, 'version.json');

        fs.writeFileSync(
          vPath,
          JSON.stringify(
            {
              version: versionInfo.version,
              buildDate: versionInfo.buildDate,
              patch: versionInfo.patchNum,
              buildId: versionInfo.buildId,
              cacheName: versionInfo.cacheName,
              sourceHash: versionInfo.sourceHash,
              updatedAt: new Date().toISOString(),
            },
            null,
            2
          ),
          'utf-8'
        );

        // Service Worker(sw-waf-guard.js)의 APP_VERSION 및 CACHE_NAME 동기화
        const swGuardPath = path.resolve(publicDir, 'sw-waf-guard.js');
        if (fs.existsSync(swGuardPath)) {
          const swContent = fs.readFileSync(swGuardPath, 'utf-8');
          const updatedSwContent = swContent
            .replace(/const APP_VERSION = ['"][^'"]+['"];/, `const APP_VERSION = '${versionInfo.version}';`)
            .replace(/const CACHE_NAME = ['"][^'"]+['"];/, `const CACHE_NAME = '${versionInfo.cacheName}';`);
          if (updatedSwContent !== swContent) {
            fs.writeFileSync(swGuardPath, updatedSwContent, 'utf-8');
          }
        }
      } catch (e) {
        console.debug('Failed to sync version.json / sw-waf-guard.js:', e);
      }
    },
  };
}

function dedupeManifestLinkPlugin() {
  return {
    name: 'dedupe-manifest-link',
    enforce: 'post' as const,
    transformIndexHtml: {
      order: 'post' as const,
      handler(html: string) {
        let seen = false;
        return html.replace(/<link\b[^>]*\brel=["']manifest["'][^>]*\/?>/gi, (match) => {
          if (seen) return '';
          seen = true;
          return match;
        });
      },
    },
  };
}

export default defineConfig(({ command }) => {
  const versionInfo = resolveVersionInfo(command);

  return {
    define: {
      __APP_VERSION__: JSON.stringify(versionInfo.version),
      __BUILD_ID__: JSON.stringify(versionInfo.buildId),
      'import.meta.env.VITE_APP_BUILD_DATE': JSON.stringify(versionInfo.buildDate),
      'import.meta.env.VITE_APP_BUILD_PATCH': JSON.stringify(versionInfo.patchStr),
      'import.meta.env.VITE_APP_VERSION': JSON.stringify(versionInfo.version),
      'import.meta.env.VITE_BUILD_ID': JSON.stringify(versionInfo.buildId),
    },
    plugins: [
      versionJsonPlugin(versionInfo, command),
      react(),
      tailwindcss(),
      VitePWA({
        registerType: 'prompt',
        injectRegister: 'auto',
        manifestFilename: 'manifest.webmanifest',
        includeAssets: ['tab-logo.png'],
        manifest: {
          id: '/',
          name: '탭존 (TabZone) - 스마트 태블릿 대여 관리',
          short_name: '탭존',
          description: '상일미디어고등학교 스마트 태블릿 대여 및 반납 관리 시스템 (tab.srider.kr)',
          theme_color: '#1e3a8a',
          background_color: '#1e3a8a',
          display: 'standalone',
          display_override: ['fullscreen', 'standalone', 'window-controls-overlay'],
          orientation: 'any',
          lang: 'ko',
          prefer_related_applications: false,
          start_url: '/',
          scope: '/',
          icons: [
            {
              src: '/tab-logo.png?v=2',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
          ],
        },
        workbox: {
          cacheId: versionInfo.cacheName,
          maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          skipWaiting: true,
          navigateFallback: null,
          globPatterns: [],
          importScripts: ['/sw-waf-guard.js'],
          runtimeCaching: [
            {
              urlPattern: ({ request }) => request.mode === 'navigate',
              handler: 'NetworkFirst',
              options: {
                cacheName: `tabzone-pages-${versionInfo.version}`,
                networkTimeoutSeconds: 5,
                cacheableResponse: {
                  statuses: [200],
                },
              },
            },
            {
              urlPattern: ({ url }) => url.origin === self.location.origin,
              handler: 'NetworkFirst',
              options: {
                cacheName: `tabzone-assets-${versionInfo.version}`,
                networkTimeoutSeconds: 5,
                cacheableResponse: {
                  statuses: [200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.(?:googleapis|gstatic)\.com\/.*/i,
              handler: 'NetworkFirst',
              options: {
                cacheName: `google-fonts-${versionInfo.version}`,
                networkTimeoutSeconds: 5,
                cacheableResponse: {
                  statuses: [200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
          type: 'module',
        },
      }),
      dedupeManifestLinkPlugin(),
    ],
    resolve: {
      alias: {
        '@': path.resolve(typeof __dirname !== 'undefined' ? __dirname : process.cwd(), '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
