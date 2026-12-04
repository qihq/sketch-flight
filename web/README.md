# 彩绘飞翔 / Sketch Flight · Web 前端骨架

```bash
npm install          # 安装依赖（npm，非 pnpm）
npm run dev          # 开发服务器 http://localhost:5173（/api /media /ws 已代理到 127.0.0.1:8000）
npm run build        # 生产构建到 dist/（含 PWA Service Worker 与 manifest）
```

验收命令：`npm run typecheck`（`tsc --noEmit`）· `npm run preview`（预览 dist，端口 4173）· `npm run icons`（重新生成 PWA 图标）。

## 目录约定

```
web/
├─ index.html            # 唯一 HTML 入口（lang=zh-CN，PWA/移动端 meta 已配好）
├─ vite.config.ts        # 构建 + VitePWA manifest/workbox + dev proxy
├─ tailwind.config.js    # content 扫描 + 童趣动效(bounce-in/float/pulse-soft) + 中文字体栈
├─ tsconfig.json         # 应用代码(src)类型检查；tsconfig.node.json 检查 vite.config.ts
├─ public/               # 静态资源：favicon.svg、icons/（192/512/apple-touch 180）
├─ scripts/gen_icons.py  # Pillow 生成 PWA 图标（npm run icons）
└─ src/
   ├─ main.tsx           # 挂载入口
   ├─ App.tsx            # 首屏骨架（后续替换为真实页面/路由）
   ├─ index.css          # Tailwind 三件套 + 全屏/安全区/禁选中基础样式
   └─ vite-env.d.ts      # vite/client 类型
```

**约定**：接口一律用相对路径（`/api/...`、`/media/...`、`/ws`）走代理，便于与 FastAPI 同域部署；`src/App.tsx` 里的 `glass-pill` 毛玻璃胶囊可直接复用为 HUD 容器；业务功能请新建 `src/features/*`，不要继续堆在 App.tsx。
