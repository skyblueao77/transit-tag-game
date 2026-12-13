import path from 'node:path';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';

const RECAPTCHA_SITE_KEY_PATTERN = /^[A-Za-z0-9_-]{10,128}$/;

function recaptchaEnterpriseHeadPlugin(mode: string): Plugin {
  const env = loadEnv(mode, process.cwd(), '');
  const siteKey = (process.env.VITE_RECAPTCHA_ENTERPRISE_SITE_KEY ?? env.VITE_RECAPTCHA_ENTERPRISE_SITE_KEY ?? '').trim();
  const debugToken = (process.env.VITE_APPCHECK_DEBUG_TOKEN ?? env.VITE_APPCHECK_DEBUG_TOKEN ?? '').trim();
  const shouldInject = RECAPTCHA_SITE_KEY_PATTERN.test(siteKey) && !debugToken;

  return {
    name: 'inject-recaptcha-enterprise-head',
    transformIndexHtml() {
      if (!shouldInject) return [];
      return [
        {
          tag: 'script',
          attrs: {
            src: `https://www.google.com/recaptcha/enterprise.js?render=${siteKey}`,
            defer: true,
          },
          injectTo: 'head',
        },
      ];
    },
  };
}

export default defineConfig(({ mode }) => ({
  server: {
    port: 3000,
    host: '0.0.0.0',
  },
  plugins: [
    react(),
    tailwindcss(),
    recaptchaEnterpriseHeadPlugin(mode),
    VitePWA({
      registerType: 'prompt',
      includeAssets: ['favicon.svg', 'apple-touch-icon.png', 'pwa-192x192.png', 'pwa-512x512.png'],
      manifest: {
        name: '鉄道鬼ごっこ - TRANSIT TAG',
        short_name: '鉄道鬼ごっこ',
        description: '全国の鉄道路線を舞台にした大規模リアルタイム鬼ごっこゲーム',
        theme_color: '#0f172a',
        background_color: '#0f172a',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        scope: '/',
        icons: [
          {
            src: 'pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
          {
            src: 'favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,webp}'],
        globIgnores: ['data/stations.json'],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        runtimeCaching: [
          {
            urlPattern: /\/data\/stations\.json$/i,
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'stations-dataset',
              expiration: {
                maxEntries: 2,
                maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days
              },
              cacheableResponse: {
                statuses: [200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/cyberjapandata\.gsi\.go\.jp\/xyz\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'gsi-map-tiles',
              expiration: {
                maxEntries: 500,
                maxAgeSeconds: 60 * 60 * 24 * 7, // 7 days
              },
              cacheableResponse: {
                statuses: [200],
              },
            },
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, '.'),
    }
  },
  build: {
    chunkSizeWarningLimit: 700,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/firebase') || id.includes('node_modules/@firebase')) {
            return 'vendor-firebase';
          }
          if (
            id.includes('node_modules/react') ||
            id.includes('node_modules/react-dom') ||
            id.includes('node_modules/react-router-dom')
          ) {
            return 'vendor-react';
          }
          if (id.includes('node_modules/leaflet')) {
            return 'vendor-leaflet';
          }
        },
      },
    },
  },
}));
