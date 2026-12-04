/**
 * Toast —— 轻提示（UI.md §3.17）+ 全局宿主 `ToastHost` + 极简 store hook `useToast`
 *
 * props 权威：CONTRACT.md §B.13 `ToastProps` / `ToastKind`（逐字照抄，用于受控单条 Toast）。
 * 额外（由 UI.md §3.17 推导）：warn 音调、队列 ≤3、新替旧、错误 6s / 普通 2.4s。
 *
 * 纯展示边界：store 里只有「提示条文本」这一 UI 瞬时状态，不 fetch、不读写 IndexedDB；
 * 业务层用 `useToast().toast('文案', 'success')` 触发即可。
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type * as React from 'react';
import { createPortal } from 'react-dom';
import { cx } from './cx';
import { AlertTriangle, Check, Info } from './icons';

export type ToastKind = 'info' | 'success' | 'error';
/** 由 UI.md §3.17 推导：warn = amber 底（契约 ToastKind 只有 info/success/error） */
export type ToastTone = ToastKind | 'warn';

export interface ToastProps {
  message: string | null;
  kind: ToastKind;
  onDismiss(): void;
  durationMs?: number;
}

/* ------------------------------ 迷你 store ------------------------------ */

const MAX_QUEUE = 3;
let toastSeq = 0;
let toastQueue: readonly ToastItem[] = [];
const toastListeners = new Set<() => void>();

export interface ToastItem {
  id: number;
  message: string;
  kind: ToastTone;
  durationMs?: number;
}

function emitToastChange(): void {
  // 换引用，保证 useSyncExternalStore 的 getSnapshot 是稳定不可变快照
  toastQueue = [...toastQueue];
  toastListeners.forEach((listener) => listener());
}

function subscribeToast(listener: () => void): () => void {
  toastListeners.add(listener);
  return () => {
    toastListeners.delete(listener);
  };
}

function getToastSnapshot(): readonly ToastItem[] {
  return toastQueue;
}

/** 推一条 toast（队列 ≤3，新替旧）；返回 id。 */
export function pushToast(message: string, kind: ToastTone = 'info', durationMs?: number): number {
  toastSeq += 1;
  const item: ToastItem = { id: toastSeq, message, kind, durationMs };
  toastQueue = [...toastQueue, item].slice(-MAX_QUEUE);
  emitToastChange();
  return item.id;
}

/** 关闭指定 toast；不传 id 则清空队列。 */
export function dismissToast(id?: number): void {
  toastQueue = id === undefined ? [] : toastQueue.filter((item) => item.id !== id);
  emitToastChange();
}

/** 业务层触发 toast 的入口（组件内调用，无 Provider 依赖）。 */
export function useToast(): {
  toasts: readonly ToastItem[];
  toast(message: string, kind?: ToastTone, durationMs?: number): number;
  dismiss(id?: number): void;
} {
  const toasts = useSyncExternalStore(subscribeToast, getToastSnapshot, getToastSnapshot);
  return useMemo(
    () => ({
      toasts,
      toast: pushToast,
      dismiss: dismissToast,
    }),
    [toasts],
  );
}

/* ------------------------------ 展示层 ------------------------------ */

const TONE_CLASS: Record<ToastTone, string> = {
  info: 'bg-[rgba(15,23,42,0.88)] text-white',
  success: 'bg-[#047857] text-white',
  warn: 'bg-[color:var(--amber-bg)] text-[color:var(--amber-fg)]',
  error: 'bg-[color:var(--danger-bg)] text-[color:var(--danger-fg)] border border-[color:var(--danger-line)]',
};

const TONE_ICON: Record<ToastTone, React.ReactNode> = {
  info: <Info size={18} />,
  success: <Check size={18} />,
  warn: <AlertTriangle size={18} />,
  error: <AlertTriangle size={18} />,
};

/** 定位：默认在底部坞上方（UI.md §3.17）；面板内用 top 下沉 12 */
export type ToastPosition = 'dock' | 'panel';

const POSITION_CLASS: Record<ToastPosition, string> = {
  dock: 'bottom-[calc(var(--safe-bottom,0px)+72px+16px)]',
  panel: 'top-[calc(var(--safe-top,0px)+12px)]',
};

function ToastView({
  message,
  kind,
  position,
  onDismiss,
}: {
  message: string;
  kind: ToastTone;
  position: ToastPosition;
  onDismiss?(): void;
}) {
  return (
    <div
      role={kind === 'error' ? 'alert' : 'status'}
      aria-live={kind === 'error' ? 'assertive' : 'polite'}
      aria-atomic="true"
      onClick={onDismiss}
      className={cx(
        'fixed left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-full px-5 py-3',
        'max-w-[min(560px,calc(100vw-48px))] text-[16px] leading-6 font-medium',
        'shadow-[0_8px_24px_rgba(15,23,42,0.18)] animate-bounce-in motion-reduce:animate-none',
        TONE_CLASS[kind],
        POSITION_CLASS[position],
        onDismiss ? 'pointer-events-auto cursor-pointer' : 'pointer-events-none',
      )}
    >
      <span aria-hidden="true" className="inline-flex shrink-0">
        {TONE_ICON[kind]}
      </span>
      <span className="line-clamp-2">{message}</span>
    </div>
  );
}

function AutoDismissToast({
  item,
  position,
  onDismiss,
}: {
  item: ToastItem;
  position: ToastPosition;
  onDismiss(id: number): void;
}) {
  const { id, message, kind, durationMs } = item;
  useEffect(() => {
    const ms = durationMs ?? (kind === 'error' ? 6000 : 2400);
    const timer = window.setTimeout(() => onDismiss(id), ms);
    return () => window.clearTimeout(timer);
  }, [id, kind, durationMs, onDismiss]);

  return <ToastView message={message} kind={kind} position={position} onDismiss={() => onDismiss(id)} />;
}

export interface ToastHostProps {
  /** 默认 dock（天空/画室）；机库/校准弹窗内用 panel（避免被遮罩盖住） */
  position?: ToastPosition;
  className?: string;
}

/**
 * 全局 Toast 宿主：挂在 App 根节点一次即可。
 * 同时最多显示 1 条（队列最多 3 条，新替旧，符合 UI.md §3.17）。
 */
export function ToastHost({ position = 'dock' }: ToastHostProps) {
  const { toasts, dismiss } = useToast();
  const current = toasts.length > 0 ? toasts[toasts.length - 1] : null;
  if (!current) return null;
  const node = (
    <div className={cx('pointer-events-none fixed inset-0 z-50')} aria-live="off">
      <AutoDismissToast item={current} position={position} onDismiss={dismiss} />
    </div>
  );
  if (typeof document === 'undefined') return node;
  return createPortal(node, document.body);
}

/** CONTRACT §B.13 的受控单条 Toast（message=null 时不渲染）。 */
export function Toast({ message, kind, onDismiss, durationMs }: ToastProps) {
  useEffect(() => {
    if (message === null) return;
    const ms = durationMs ?? (kind === 'error' ? 6000 : 2400);
    const timer = window.setTimeout(onDismiss, ms);
    return () => window.clearTimeout(timer);
  }, [message, kind, durationMs, onDismiss]);

  if (message === null) return null;
  return <ToastView message={message} kind={kind} position="dock" />;
}

export default Toast;
