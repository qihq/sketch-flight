/**
 * ProfilePicker —— 多孩子档案选择页（CONTRACT §A.1 `web/src/profile/ProfilePicker.tsx`；UI.md §3.14）
 *
 * 契约 props：§B.13 `ProfilePickerProps { profiles; loading; offline; onCreate; onSelect; canCreate }`
 * 逐字实现；另加 6 个**可选**附加 props（当前档案高亮 / 作品数 / 上限 / 内部新建表单提交）。
 *
 * 需求口径（SPEC AC-17 / FR-59）：
 *   - 全屏页（非弹窗），首次进入出现，之后「记住上次」；
 *   - **无密码输入框**（D-02：选择即进入）；
 *   - 卡片 = emoji 头像 + 名字 + 作品数；整卡可点（命中 ≥150×180）；
 *   - 末尾「＋ 新建档案」大卡；满 8 个 → 禁用并提示 C-57「档案已满（最多 8 个）」；
 *   - 新建表单：名字 1–12 字 + 8 色 + 12 emoji（UI.md U-04 最简方案）。
 *
 * 纯展示：档案增删改由壳层（`lib/profiles.ts`）负责；本组件只回调：
 *   `onSelect(id)`、`onCreate()`（壳层自带表单时）或 `onCreateSubmit(input)`（组件内表单时）。
 */
import { useId, useRef, useState } from 'react';
import type * as React from 'react';
import type { Profile, ProfileCreateInput } from '../types';
import { BigButton, Check, Modal, Plus, Skeleton, cx } from '../ui';

/* ---------------------------------------------------------------------------
 * 常量（UI.md U-04：8 色 + 12 emoji 最简方案；名字 1–12 字；上限 8 个）
 * ------------------------------------------------------------------------- */

/** 8 个档案主色（`#RRGGBB`，与 BR-09 一致）。 */
const PROFILE_COLORS = [
  '#38bdf8',
  '#f472b6',
  '#34d399',
  '#fbbf24',
  '#a855f7',
  '#fb7185',
  '#60a5fa',
  '#f97316',
] as const;

/** 12 个 emoji 头像（单个 emoji，UTF-8 ≤ 8 字节）。 */
const PROFILE_EMOJIS = [
  '🐳',
  '🚀',
  '🦄',
  '🐱',
  '🐶',
  '🦊',
  '🐼',
  '🐰',
  '🐸',
  '🦋',
  '🐥',
  '⭐',
] as const;

/** 名字长度区间（BR-09：1–12 字符，按 Array.from 计）。 */
const NAME_MAX = 12;
/** 档案上限（SPEC：最多 8 个）。 */
const PROFILE_LIMIT = 8;

/** 按字素粗算长度（emoji/代理对按 1 个算），与 `lib/profiles.ts` 的 Array.from 口径一致。 */
function charCount(raw: string): number {
  return Array.from(raw).length;
}

export interface ProfilePickerProps {
  profiles: Profile[];
  /** 首屏加载中 → 骨架卡 */
  loading: boolean;
  /** 离线：新建档案需要联网（选择已有档案仍可用） */
  offline: boolean;
  /** 壳层自带新建表单时点击「新建档案」的入口 */
  onCreate(): void;
  /** 选择档案（无密码，点即进入） */
  onSelect(id: string): void;
  /** 是否还能新建（壳层按 `profiles.length < 8` 计算） */
  canCreate: boolean;

  /* ---- 附加可选 props（契约未定义） ---- */
  /** 上次使用的档案 id（记住上次：3px ink 环 + ✓） */
  currentProfileId?: string | null;
  /** 外部创建进行中 */
  creating?: boolean;
  /** 读取档案失败的文案（danger 空态） */
  error?: string | null;
  /** 每档案作品数（`Profile` 契约无 count 字段，由壳层预算后注入） */
  planeCounts?: Readonly<Record<string, number>>;
  /** 档案上限（缺省 8） */
  maxProfiles?: number;
  /** 提供时：点击「新建档案」打开组件内小表单，提交时回调本函数 */
  onCreateSubmit?(input: ProfileCreateInput): void | Promise<void>;
}

export function ProfilePicker({
  profiles,
  loading,
  offline,
  onCreate,
  onSelect,
  canCreate,
  currentProfileId = null,
  creating = false,
  error = null,
  planeCounts,
  maxProfiles = PROFILE_LIMIT,
  onCreateSubmit,
}: ProfilePickerProps) {
  const uid = useId();
  const nameId = `${uid}-profile-name`;
  const errorId = `${uid}-profile-name-error`;
  const groupRef = useRef<HTMLDivElement | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState('');
  const [color, setColor] = useState<string>(PROFILE_COLORS[0]);
  const [avatar, setAvatar] = useState<string>(PROFILE_EMOJIS[0]);
  const [nameError, setNameError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const full = !canCreate || profiles.length >= maxProfiles;
  const createDisabled = full || offline;

  const closeForm = (): void => {
    setFormOpen(false);
    setName('');
    setNameError(null);
    setSubmitting(false);
  };

  const openForm = (): void => {
    if (createDisabled) return;
    setName('');
    setNameError(null);
    setColor(PROFILE_COLORS[0]);
    setAvatar(PROFILE_EMOJIS[0]);
    setFormOpen(true);
  };

  const handleCreateClick = (): void => {
    if (createDisabled) return;
    if (onCreateSubmit) {
      openForm();
      return;
    }
    onCreate();
  };

  const submit = async (): Promise<void> => {
    if (!onCreateSubmit || submitting) return;
    const trimmed = name.trim();
    const length = charCount(trimmed);
    if (length < 1 || length > NAME_MAX) {
      setNameError(`名字要 1–${NAME_MAX} 个字哦`);
      return;
    }
    setNameError(null);
    setSubmitting(true);
    try {
      await onCreateSubmit({ name: trimmed, color, avatar });
      closeForm();
    } catch {
      setNameError('创建失败了，请再试一次');
      setSubmitting(false);
    }
  };

  /** 方向键在档案卡之间移动（UI.md §3.14 键盘要求；Enter/Space 由 button 原生触发）。 */
  const handleGroupKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const delta =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? -1
          : 0;
    if (delta === 0) return;
    const nodes = Array.from(
      groupRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]:not([disabled])') ?? [],
    );
    if (nodes.length === 0) return;
    const index = nodes.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    nodes[(index + delta + nodes.length) % nodes.length]?.focus();
  };

  return (
    <div
      className={cx(
        'sky-gradient relative flex min-h-full w-full flex-col items-center overflow-y-auto',
        'px-4 pt-[calc(2rem+env(safe-area-inset-top,0px))] pb-[calc(1.5rem+env(safe-area-inset-bottom,0px))]',
      )}
    >
      {/* 页底压暗 18% 提对比（UI.md §3.14） */}
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[rgba(15,23,42,0.18)]" />

      <div className="relative z-10 w-full max-w-[880px]">
        {/* ---------- 标题（C-58） ---------- */}
        <header className="mb-6 text-center">
          <h1 className="text-[28px] leading-9 font-extrabold text-white drop-shadow-[0_2px_8px_rgba(15,23,42,0.35)]">
            今天是谁来画呀？
          </h1>
          <p className="mt-1 text-[14px] leading-5 text-white/85">
            点一下自己的头像就能开始 · 不需要密码
          </p>
        </header>

        {error ? (
          <div
            role="alert"
            className="mx-auto mb-4 max-w-[560px] rounded-[14px] border border-[color:var(--danger-line)] bg-[color:var(--danger-bg)] px-3 py-2 text-[14px] leading-5 text-[color:var(--danger-fg)]"
          >
            {error}
          </div>
        ) : null}

        {offline ? (
          <p className="mx-auto mb-4 max-w-[560px] rounded-[14px] bg-[rgba(255,255,255,0.22)] px-3 py-2 text-center text-[14px] leading-5 text-white">
            当前离线：可以选择已有档案，新建档案需要联网
          </p>
        ) : null}

        {/* ---------- 档案网格（手机 2 列 / ≥768 4 列；auto-fill minmax(150px,1fr)） ---------- */}
        <div
          ref={groupRef}
          role="radiogroup"
          aria-label="选择孩子档案"
          aria-busy={loading || undefined}
          onKeyDown={handleGroupKeyDown}
          className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3 md:gap-4"
        >
          {loading
            ? Array.from({ length: 4 }, (_, index) => (
                <Skeleton key={index} rounded="card" className="aspect-[3/4] min-h-[180px]" />
              ))
            : profiles.map((profile) => {
                const selected = currentProfileId === profile.id;
                const count = planeCounts?.[profile.id];
                return (
                  <button
                    key={profile.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={`${profile.name}${
                      typeof count === 'number' ? `，${count} 架作品` : ''
                    }`}
                    onClick={() => onSelect(profile.id)}
                    style={{
                      borderColor: profile.color,
                      borderWidth: '4px',
                      boxShadow: selected ? '0 0 0 3px var(--ink)' : undefined,
                    }}
                    className={cx(
                      'relative flex aspect-[3/4] min-h-[180px] w-full flex-col items-center justify-center gap-2 rounded-[24px] p-3',
                      'bg-[rgba(255,255,255,0.88)] shadow-[var(--shadow-glass)] backdrop-blur-[var(--glass-blur)]',
                      'select-none touch-manipulation',
                      'transition-transform duration-150 ease-[cubic-bezier(.34,1.56,.64,1)] motion-reduce:transition-none',
                      'hover:-translate-y-0.5 active:scale-95',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2',
                    )}
                  >
                    <span aria-hidden="true" className="text-[64px] leading-none">
                      {profile.avatar || '🙂'}
                    </span>
                    <span className="max-w-full truncate text-[22px] leading-[30px] font-extrabold text-[color:var(--ink)]">
                      {profile.name}
                    </span>
                    {typeof count === 'number' ? (
                      <span className="text-[13px] leading-4 font-medium tabular-nums text-[color:var(--ink-faint)]">
                        {count} 架作品
                      </span>
                    ) : null}
                    {selected ? (
                      <span
                        aria-hidden="true"
                        className="absolute top-2 right-2 grid size-6 place-items-center rounded-full bg-[color:var(--ink)] text-white"
                      >
                        <Check size={16} />
                      </span>
                    ) : null}
                  </button>
                );
              })}

          {/* ---------- 末尾「＋ 新建档案」大卡（C-59；满 8 个 → C-57） ---------- */}
          {!loading ? (
            <button
              type="button"
              aria-label="新建孩子档案"
              aria-disabled={createDisabled || undefined}
              disabled={createDisabled}
              onClick={handleCreateClick}
              className={cx(
                'flex aspect-[3/4] min-h-[180px] w-full flex-col items-center justify-center gap-2 rounded-[24px] p-3 text-center',
                'border-[3px] border-dashed select-none touch-manipulation transition-colors duration-150',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2',
                createDisabled
                  ? 'cursor-not-allowed border-white/40 bg-[rgba(255,255,255,0.16)] text-white/75'
                  : 'border-white/70 bg-[rgba(255,255,255,0.22)] text-white hover:bg-[rgba(255,255,255,0.3)]',
              )}
            >
              <Plus size={32} aria-hidden="true" />
              <span className="text-[18px] leading-6 font-extrabold">新建档案</span>
              {full ? (
                <span className="text-[13px] leading-4 font-bold">
                  {`档案已满（最多 ${maxProfiles} 个）`}
                </span>
              ) : offline ? (
                <span className="text-[13px] leading-4">离线时不能新建</span>
              ) : (
                <span className="text-[12px] leading-4 text-white/80">{`最多 ${maxProfiles} 个`}</span>
              )}
            </button>
          ) : null}
        </div>

        {profiles.length === 0 && !loading ? (
          <p className="mt-4 text-center text-[14px] leading-5 text-white/85">
            还没有档案，点上面的「新建档案」给自己起个名字吧
          </p>
        ) : null}
      </div>

      {/* ---------- 新建档案小表单（组件内表单；壳层提供 onCreateSubmit 时才可用） ---------- */}
      <Modal
        open={formOpen}
        onClose={closeForm}
        variant="dialog"
        title="新建档案"
        closeLabel="关闭新建档案"
        maxHeightVh={90}
      >
        <div className="flex flex-col gap-4">
          <div>
            <label
              htmlFor={nameId}
              className="mb-1 block text-[16px] leading-6 font-bold text-[color:var(--ink)]"
            >
              名字（1–{NAME_MAX} 字）
            </label>
            <input
              id={nameId}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                if (nameError) setNameError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void submit();
                }
              }}
              maxLength={NAME_MAX}
              autoComplete="off"
              enterKeyHint="done"
              placeholder="例如：小鲸鱼"
              aria-invalid={nameError ? true : undefined}
              aria-describedby={nameError ? errorId : undefined}
              className={cx(
                'min-h-12 w-full rounded-[14px] border bg-white px-3 text-[18px] font-bold text-[color:var(--ink)]',
                'border-[color:var(--paper-line,#e2e8f0)] outline-none',
                'focus:ring-2 focus:ring-[color:var(--focus-ring)]',
              )}
            />
            {nameError ? (
              <p id={errorId} role="alert" className="mt-1 text-[14px] leading-5 text-[color:var(--danger-fg)]">
                {nameError}
              </p>
            ) : null}
          </div>

          <fieldset className="min-w-0">
            <legend className="mb-2 text-[16px] leading-6 font-bold text-[color:var(--ink)]">
              选个颜色
            </legend>
            <div className="flex flex-wrap gap-2">
              {PROFILE_COLORS.map((crayon) => (
                <button
                  key={crayon}
                  type="button"
                  aria-label={`颜色 ${crayon}`}
                  aria-pressed={color === crayon}
                  onClick={() => setColor(crayon)}
                  style={{ backgroundColor: crayon }}
                  className={cx(
                    'size-11 rounded-full select-none touch-manipulation transition-transform duration-150',
                    color === crayon
                      ? 'scale-110 ring-[3px] ring-[color:var(--ink)] ring-offset-2'
                      : 'hover:scale-105',
                  )}
                />
              ))}
            </div>
          </fieldset>

          <fieldset className="min-w-0">
            <legend className="mb-2 text-[16px] leading-6 font-bold text-[color:var(--ink)]">
              选个头像
            </legend>
            <div className="flex flex-wrap gap-1.5">
              {PROFILE_EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  aria-label={`头像 ${emoji}`}
                  aria-pressed={avatar === emoji}
                  onClick={() => setAvatar(emoji)}
                  className={cx(
                    'grid size-11 place-items-center rounded-full text-[24px] leading-none select-none touch-manipulation',
                    avatar === emoji
                      ? 'bg-[color:var(--accent-bg)] ring-2 ring-[color:var(--accent)]'
                      : 'hover:bg-[rgba(15,23,42,0.06)]',
                  )}
                >
                  {emoji}
                </button>
              ))}
            </div>
          </fieldset>

          <div className="flex gap-2">
            <button
              type="button"
              onClick={closeForm}
              className={cx(
                'min-h-12 min-w-11 flex-1 rounded-[14px] px-3 text-[16px] font-bold select-none touch-manipulation',
                'border border-[color:var(--paper-line,#e2e8f0)] bg-[color:var(--paper)] text-[color:var(--ink)]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--focus-ring)] focus-visible:ring-offset-2',
              )}
            >
              取消
            </button>
            <BigButton
              variant="primary"
              size="md"
              fullWidth
              loading={submitting || creating}
              disabled={charCount(name.trim()) < 1}
              onClick={() => {
                void submit();
              }}
            >
              创建
            </BigButton>
          </div>
        </div>
      </Modal>
    </div>
  );
}

export default ProfilePicker;
