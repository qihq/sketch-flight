/**
 * cx — 极简 className 合并工具（T15 手写，不引入 clsx / tailwind-merge）。
 * 规则：只做「过滤假值 + 空格拼接」，不做 tailwind 冲突消解；
 * 因此组件内部把「静态基类」与「可覆盖类」分两段传参，后者由调用方最后传。
 */
export type ClassValue = string | false | null | undefined;

export function cx(...parts: ClassValue[]): string {
  return parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join(' ');
}

export default cx;
