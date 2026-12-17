/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      // ---------- 语义色（UI.md §1.4；与 styles/tokens.css 一一对应） ----------
      colors: {
        ink: { DEFAULT: '#0b1b2b', soft: '#45596b', faint: '#647687' },
        paper: { DEFAULT: '#f2f4ef', dot: '#c9d3cb' },
        brand: {
          from: '#ff5a28',
          via: '#ff5a28',
          to: '#ff5a28',
          'soft-from': '#ff5a28',
          'soft-via': '#ff7448',
          'soft-to': '#ff7448',
        },
        success: { from: '#2fb57c', to: '#2a9e6c' },
        warn: { fg: '#b33209', bg: '#fff2ec', line: '#ffc9b4' },
        amber: { fg: '#7a4a00', bg: '#ffe9a8', line: '#e0a800' },
        danger: { fg: '#a92a20', bg: '#fff0ee', line: '#f0b6b0' },
        accent: { DEFAULT: '#1f6d8f', bg: '#e3f4fa' },
        ok: '#2f9e6a',
        off: '#cf4a39',
        sky: {
          top: '#bfe9fb',
          mid: '#8ad7f4',
          bot: '#dff3ec',
        },
        glass: {
          DEFAULT: 'rgba(255,255,255,0.95)',
          border: 'rgba(11,27,43,0.16)',
          tint: 'rgba(255,255,255,0.7)',
        },
      },

      // ---------- 圆角刻度 ----------
      borderRadius: {
        pill: '9999px',
        card: '16px',
        panel: '20px',
        btn: '10px',
        chip: '12px',
      },

      // ---------- 阴影刻度（纸切硬边投影） ----------
      boxShadow: {
        soft: '0 1px 0 rgba(11,27,43,.06), 4px 4px 0 rgba(11,27,43,.06)',
        card: '8px 8px 0 rgba(11,27,43,.14)',
        glass: '3px 3px 0 rgba(11,27,43,.14)',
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

      // ---------- 中文优先字体栈（窄体英文 + 中文黑体） ----------
      fontFamily: {
        sans: [
          '"Bahnschrift SemiCondensed"',
          '"Bahnschrift"',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei"',
          '"Noto Sans SC"',
          '"Segoe UI"',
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
