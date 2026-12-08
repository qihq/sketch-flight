import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { initPwa } from './pwa'
import './index.css'

// Service Worker：注册 + 周期检查更新 + 「有新版本」提示（v2.0.1 修复旧缓存问题）
initPwa()

// 应用入口：挂载根组件
const container = document.getElementById('root')

if (!container) {
  throw new Error('未找到 #root 挂载节点，请检查 index.html')
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
