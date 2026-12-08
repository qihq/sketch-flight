/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

/** 构建时注入的版本号（来自 web/package.json；见 vite.config.ts 的 define）。 */
declare const __APP_VERSION__: string
