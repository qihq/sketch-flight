/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      // ---------- 语义色（UI.md §1.4；与 styles/tokens.css 一一对应） ----------
      colors: {
        ink: { DEFAULT: '#0f172a', soft: '#475569', faint: '#64748b' },
        paper: { DEFAULT: '#fffdf9', dot: '#cbd5e1' },
        brand: {
          from: '#c2410c',
          via: '#be123c',
          to: '#be185d',
          'soft-from': '#fb923c',
          'soft-via': '#f43f5e',
          'soft-to': '#ec4899',
        },
        success: { from: '#047857', to: '#0f766e' },
        warn: { fg: '#be123c', bg: '#fff1f2', line: '#fecdd3' },
        amber: { fg: '#92400e', bg: '#fef3c7', line: '#f59e0b' },
        danger: { fg: '#b91c1c', bg: '#fef2f2', line: '#fecaca' },
        accent: { DEFAULT: '#0369a1', bg: '#e0f2fe' },
        ok: '#059669',
        off: '#dc2626',
        sky: {
          top: '#0284c7',
          mid: '#38bdf8',
          bot: '#bae6fd',
        },
        glass: {
          DEFAULT: 'rgba(255,255,255,0.88)',
          border: 'rgba(255,255,255,0.6)',
          tint: 'rgba(255,255,255,0.2)',
        },
      },

      // ---------- 圆角刻度（UI.md §1.3） ----------
      borderRadius: {
        pill: '9999px',
        card: '24px',
        panel: '28px',
        btn: '20px',
        chip: '14px',
      },

      // ---------- 阴影刻度（3 档） ----------
      boxShadow: {
        soft: '0 4px 12px rgba(15,23,42,.06)',
        card: '0 10px 30px rgba(15,23,42,.10)',
        glass: '0 8px 24px rgba(15,23,42,.14)',
      },

      // ---------- 字号 / 行高 / 字重（儿童可读性下限：正文 ≥16、按钮 ≥18） ----------
      fontSize: {
        display: ['34px', { lineHeight: '40px', fontWeight: '800' }],
        title: ['28px', { lineHeight: '36px', fontWeight: '800' }],
        heading: ['22px', { lineHeight: '30px', fontWeight: '800' }],
        brand: ['20px', { lineHeight: '24px', fontWeight: '800' }],
        btn: ['18px', { lineHeight: '24px', fontWeight: '700' }],
        'btn-lg': ['20px', { lineHeight: '26px', fontWeight: '800' }],
        body: ['16px', { lineHeight: '24px' }],
        meta: ['14px', { lineHeight: '20px' }],
      },

      // ---------- 动效曲线 / 时长（UI.md §1.6） ----------
      transitionTimingFunction: {
        spring: 'cubic-bezier(0.34,1.56,0.64,1)',
        out: 'cubic-bezier(0.22,1,0.36,1)',
      },
      transitionDuration: {
        fast: '140ms',
        mid: '240ms',
        slow: '420ms',
      },

      // ---------- 童趣动效：弹入 / 漂浮 / 柔和呼吸 / 计分 pop ----------
      keyframes: {
        'bounce-in': {
          '0%': { opacity: '0', transform: 'translateY(18px) scale(0.92)' },
          '60%': { opacity: '1', transform: 'translateY(-4px) scale(1.02)' },
          '100%': { opacity: '1', transform: 'translateY(0) scale(1)' },
        },
        float: {
          '0%, 100%': { transform: 'translateY(0)' },
          '50%': { transform: 'translateY(-12px)' },
        },
        'pulse-soft': {
          '0%, 100%': { opacity: '1', transform: 'scale(1)' },
          '50%': { opacity: '0.82', transform: 'scale(1.06)' },
        },
        'score-pop': {
          '0%': { opacity: '0', transform: 'scale(0.6)' },
          '55%': { opacity: '1', transform: 'scale(1.18)' },
          '100%': { opacity: '1', transform: 'scale(1)' },
        },
      },
      animation: {
        'bounce-in': 'bounce-in 420ms cubic-bezier(0.34, 1.56, 0.64, 1) both',
        float: 'float 6s ease-in-out infinite',
        'pulse-soft': 'pulse-soft 5s ease-in-out infinite',
        'score-pop': 'score-pop 240ms cubic-bezier(0.34, 1.56, 0.64, 1) both',
      },

      // ---------- 中文优先字体栈（Inter 兜底，不放第一位） ----------
      fontFamily: {
        sans: [
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei"',
          '"Noto Sans SC"',
          '"Inter"',
          'system-ui',
          '-apple-system',
          'sans-serif',
        ],
      },

      // ---------- 触控热区（FR-06 硬门槛） ----------
      minWidth: {
        hit: '44px',
      },
      minHeight: {
        hit: '44px',
      },

      // ---------- 响应式断点（UI.md §2.1；phone/tablet/desktop 用默认，tv 显式补） ----------
      screens: {
        tv: '1920px',
      },
    },
  },
  plugins: [],
}
