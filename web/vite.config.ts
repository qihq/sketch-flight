import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

// 彩绘飞翔 · 前端构建配置（T06）
//
// 约定：
// - 后端为 FastAPI 单容器；开发期用 proxy 把 /api /media /ws 转发到 127.0.0.1:8000。
// - 前端代码一律相对路径（如 fetch('/api/xxx')），打包后与后端同域部署无需改配置。
// - `@/` 别名 → web/src/（与 tsconfig.json 的 paths 必须同时配置，见 CONTRACT §B.0）。
const srcDir = fileURLToPath(new URL('./src', import.meta.url))

/** 构建版本号（来自 package.json；运行期用于「版本砖 / 新版本提示」比对）。 */
const pkg = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as { version: string }

export default defineConfig({
  define: {
    // 只注入版本号字符串（不要整包注入），供 pwa.ts / SkyHud 使用
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [
    react(),
    VitePWA({
      // 新版本 SW 就绪后自动接管，避免家庭设备长期停留在旧版本
      registerType: 'autoUpdate',
      // 注册交给 web/src/pwa.ts（virtual:pwa-register）：它负责周期检查更新、
      // 版本比对与「发现新版本」提示；这里关闭自动注入的 registerSW.js，避免双注册。
      injectRegister: null,
      includeAssets: ['favicon.svg', 'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png'],
      manifest: {
        id: '/',
        name: '彩绘飞翔',
        short_name: '彩绘飞翔',
        description: '家庭私人版 teamLab 风格手绘飞机飞行',
        lang: 'zh-CN',
        dir: 'ltr',
        display: 'standalone',
        display_override: ['standalone', 'fullscreen'],
        orientation: 'any',
        theme_color: '#38bdf8',
        background_color: '#0284c7',
        start_url: '/',
        scope: '/',
        categories: ['kids', 'education', 'entertainment'],
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
        shortcuts: [
          {
            name: '大屏模式',
            short_name: '大屏',
            url: '/screen',
            description: '只读大屏 / TV 展示',
            icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }],
          },
        ],
      },
      workbox: {
        // 预缓存静态资源；离线打开也能看到骨架页（T06：任务书指定的 6 类扩展名）
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        navigateFallback: '/index.html',
        cleanupOutdatedCaches: true,
        // autoUpdate 语义：新 SW 立即接管已打开页面（页面侧再提示刷新）
        skipWaiting: true,
        clientsClaim: true,
        // v2.0.1：升级接管后强制刷新已受旧 SW 控制的窗口，解决「更新了但界面还是旧版」
        importScripts: ['/sw-extra.js'],
        // 后端接口 / 媒体 / WS 不进 SPA fallback，也不预缓存
        navigateFallbackDenylist: [/^\/api/, /^\/media/, /^\/ws/],
      },
      devOptions: {
        // 开发期不启用 SW，防止热更新被缓存干扰
        enabled: false,
      },
    }),
  ],

  // 路径别名：`@/xxx` → `web/src/xxx`（与 tsconfig.json paths 保持一致）
  resolve: {
    alias: {
      '@': srcDir,
    },
  },

  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': 'http://127.0.0.1:8000',
      '/media': 'http://127.0.0.1:8000',
      '/ws': { target: 'ws://127.0.0.1:8000', ws: true },
    },
  },

  preview: {
    host: '0.0.0.0',
    port: 4173,
    // 本机 4173 常被其它常驻服务占用（如 OpenMotion），允许自动顺延端口，避免验收直接失败
    strictPort: false,
  },

  build: {
    outDir: 'dist',
    sourcemap: false,
    // iOS Safari 15 / iPadOS 15 为最低基线（家庭旧 iPad）
    target: ['safari15', 'ios15'],
    cssTarget: 'safari15',
  },
})
