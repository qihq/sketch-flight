/**
 * Modal —— 通用弹窗（UI.md §3.12）
 *
 * props 权威：CONTRACT.md §B.13 `ModalProps`（逐字照抄）。
 * 额外可选 props 均来自 §3.12 交互条款：closeOnScrim（危险弹窗传 false）、closeLabel、ariaLabel。
 *
 * 能力：遮罩 240ms 淡入 + 面板 420ms bounce-in、ESC 关闭、点遮罩关闭（可关）、
 *      body 滚动锁、焦点陷阱（Tab 在面板内循环）、关闭后焦点还原到触发元素。
 * 纯展示：不 fetch、不读 IndexedDB，全部交互走 props 回调。
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type * as React from 'react';
import { createPortal } from 'react-dom';
import { cx } from './cx';
import { IconButton } from './IconButton';
import { X } from './icons';

export interface ModalProps {
  open: boolean;
  onClose(): void;
  title?: string;
  variant: 'sheet' | 'dialog';
  children: React.ReactNode;
  maxHeightVh?: number;
}

export interface ExtendedModalProps extends ModalProps {
  /** 由 UI.md §3.12 推导：危险确认弹窗点遮罩不关闭 */
  closeOnScrim?: boolean;
  closeLabel?: string;
  ariaLabel?: string;
  className?: string;
  /** 由 UI.md §3.12 推导：busy 时禁用关闭（提交中） */
  busy?: boolean;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export function Modal({
  open,
  onClose,
  title,
  variant,
  children,
  maxHeightVh = 92,
  closeOnScrim = true,
  closeLabel = '关闭',
  ariaLabel,
  className,
  busy = false,
}: ExtendedModalProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [entered, setEntered] = useState(false);

  const requestClose = useCallback(() => {
    if (busy) return;
    onClose();
  }, [busy, onClose]);

  /* 遮罩淡入：挂载后下一帧切到 opacity-100 */
  useEffect(() => {
    if (!open) return;
    const id = window.requestAnimationFrame(() => setEntered(true));
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  /* 滚动锁 + 焦点管理 + 焦点还原（UI.md §3.12） */
  useEffect(() => {
    if (!open) return;
    const active = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    const prevTouchAction = document.body.style.touchAction;
    document.body.style.overflow = 'hidden';
    document.body.style.touchAction = 'none';

    const timer = window.setTimeout(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const first = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (first ?? panel).focus();
    }, 0);

    return () => {
      window.clearTimeout(timer);
      document.body.style.overflow = prevOverflow;
      document.body.style.touchAction = prevTouchAction;
      setEntered(false);
      if (active && typeof active.focus === 'function') active.focus();
    };
  }, [open]);

  /* 焦点陷阱（简化版）：Tab / Shift+Tab 在面板内循环，ESC 关闭 */
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        requestClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const panel = panelRef.current;
      if (!panel) return;
      const nodes = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.offsetParent !== null,
      );
      if (nodes.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const current = document.activeElement;
      if (event.shiftKey && (current === first || current === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && current === last) {
        event.preventDefault();
        first.focus();
      }
    },
    [requestClose],
  );

  if (!open) return null;

  const panel = (
    <div
      className={cx(
        'fixed inset-0 z-40 flex justify-center overflow-hidden',
        variant === 'sheet' ? 'items-end sm:items-center p-0 sm:p-4' : 'items-center p-4',
      )}
      onKeyDown={handleKeyDown}
    >
      {/* 遮罩：scrim + blur(4px)，240ms 淡入 */}
      <div
        aria-hidden="true"
        onClick={() => {
          if (closeOnScrim) requestClose();
        }}
        className={cx(
          'absolute inset-0 bg-[color:var(--scrim)] backdrop-blur-[4px]',
          'transition-opacity duration-[240ms] ease-out motion-reduce:transition-none',
          entered ? 'opacity-100' : 'opacity-0',
        )}
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        aria-label={title ? undefined : (ariaLabel ?? '弹窗')}
        tabIndex={-1}
        style={{ maxHeight: `${maxHeightVh}vh` }}
        className={cx(
          'relative flex w-full max-w-[560px] flex-col overflow-hidden outline-none',
          'bg-[color:var(--glass-bg-strong)] backdrop-blur-[var(--glass-blur)]',
          'border border-[rgba(255,255,255,0.7)] shadow-[var(--glass-shadow)]',
          'animate-bounce-in motion-reduce:animate-none',
          variant === 'sheet' ? 'rounded-t-[28px] sm:rounded-[28px]' : 'rounded-[28px]',
          className,
        )}
      >
        {(title || !busy) && (
          <div className="flex shrink-0 items-center gap-3 px-6 pt-5 pb-2">
            {title ? (
              <h2
                id={titleId}
                className="min-w-0 flex-1 truncate text-[22px] leading-[30px] font-bold text-[color:var(--ink)]"
              >
                {title}
              </h2>
            ) : (
              <span className="flex-1" />
            )}
            {!busy && (
              <IconButton ariaLabel={closeLabel} onClick={requestClose}>
                <X size={20} />
              </IconButton>
            )}
          </div>
        )}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-6">{children}</div>
      </div>
    </div>
  );

  // 遮罩层级挂在 body 上，避免被父级 transform/filter 创建的包含块裁切
  if (typeof document === 'undefined') return panel;
  return createPortal(panel, document.body);
}

export default Modal;
