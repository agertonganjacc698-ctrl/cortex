import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useProfileStore } from '../../store/useProfileStore';
import { SelectMenu } from '../layout/SelectMenu';
import {
  DEFAULT_PROFILE_ID,
  PROFILE_ID_PATTERN,
  ProfileInfo,
} from '../../lib/profiles';

const FALLBACK_CURRENT: ProfileInfo = {
  id: 'default',
  isDefault: true,
  home: '',
  description: '',
  model: null,
  createdAt: null,
};

function friendlyError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === 'string' ? error : '操作失败';
}

const DialogShell: React.FC<{
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
}> = ({ title, subtitle, onClose, children }) => {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[999] flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs select-none font-body animate-in fade-in duration-150"
    >
      <div className="w-[min(440px,92vw)] bg-white rounded-3xl p-6 shadow-2xl border border-slate-200/90 ios-modal-spring text-slate-800 relative z-[1000]">
        <div className="flex items-start justify-between gap-3 pb-3">
          <div className="min-w-0">
            <h3 className="text-base font-bold text-slate-900 tracking-tight">{title}</h3>
            {subtitle && (
              <p className="mt-1 text-[11px] leading-relaxed text-slate-500">{subtitle}</p>
            )}
          </div>
          <button
            onClick={onClose}
            className="w-7 h-7 shrink-0 rounded-full hover:bg-slate-100 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer ios-spring-press"
            title="关闭"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body
  );
};

const ErrorBanner: React.FC<{ message: string }> = ({ message }) => (
  <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] leading-relaxed text-rose-700">
    <span className="material-symbols-outlined text-[15px] shrink-0">error</span>
    <span className="flex-1 break-words">{message}</span>
  </div>
);

export const ProfileSwitcher: React.FC = () => {
  const {
    currentProfileId,
    profiles,
    loaded,
    loading,
    error,
    fetchProfiles,
    createProfile,
    removeProfile,
    switchProfile,
    clearError,
  } = useProfileStore();

  // The dropdown anchors to the whole visible row (icon, select, add, delete),
  // not just the combobox trigger.
  const rowRef = useRef<HTMLDivElement>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createId, setCreateId] = useState('');
  const [createDescription, setCreateDescription] = useState('');
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<ProfileInfo | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState('');
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!loaded) void fetchProfiles();
  }, [loaded, fetchProfiles]);

  const currentProfile = useMemo(() => {
    const found = profiles.find((profile) => profile.id === currentProfileId);
    if (found) return found;
    return currentProfileId === DEFAULT_PROFILE_ID
      ? FALLBACK_CURRENT
      : { ...FALLBACK_CURRENT, id: currentProfileId, isDefault: false };
  }, [profiles, currentProfileId]);

  // A persisted id may point at a profile the server no longer lists (for
  // example it was deleted from another window). Keep it visible until the
  // next successful refresh reconciles the selection instead of rendering a
  // blank select.
  const options = useMemo(() => {
    if (profiles.some((profile) => profile.id === currentProfileId)) return profiles;
    return [currentProfile, ...profiles];
  }, [profiles, currentProfile, currentProfileId]);

  const openCreate = () => {
    setCreateId('');
    setCreateDescription('');
    setCreateError(null);
    clearError();
    setCreateOpen(true);
  };

  const openDelete = () => {
    if (currentProfile.isDefault) return;
    setDeleteTarget(currentProfile);
    setDeleteConfirm('');
    setDeleteError(null);
    clearError();
  };

  const submitCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    const id = createId.trim();
    if (!PROFILE_ID_PATTERN.test(id)) {
      setCreateError(
        'ID 只能包含小写字母、数字、点、下划线或连字符，需以字母或数字开头，最长 64 位。'
      );
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      await createProfile({ id, description: createDescription.trim() || undefined });
      setCreateOpen(false);
      setCreateId('');
      setCreateDescription('');
    } catch (err) {
      setCreateError(friendlyError(err));
    } finally {
      setCreating(false);
    }
  };

  const submitDelete = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!deleteTarget) return;
    if (deleteConfirm !== deleteTarget.id) {
      setDeleteError(`请输入 ${deleteTarget.id} 以确认删除`);
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    try {
      await removeProfile(deleteTarget.id, deleteConfirm);
      setDeleteTarget(null);
      setDeleteConfirm('');
    } catch (err) {
      setDeleteError(friendlyError(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <>
      <div className="space-y-1">
        <div
          ref={rowRef}
          className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-white/55 border border-slate-200/60 hover:bg-white/75 focus-within:border-slate-300 transition-colors"
        >
          <span
            className="material-symbols-outlined text-[15px] text-indigo-500 shrink-0"
            title="Agent Profile（身份与状态隔离，不是沙箱）"
          >
            smart_toy
          </span>
          <SelectMenu
            value={currentProfileId}
            options={options.map((profile) => ({
              value: profile.id,
              label: profile.isDefault ? `${profile.id}（默认）` : profile.id,
            }))}
            onChange={(value) => switchProfile(value)}
            disabled={loading && !loaded}
            className="flex-1 min-w-0 disabled:cursor-wait"
            variant="ghost"
            title="切换 Agent Profile（切换后核心引擎会重建）"
            ariaLabel="Agent Profile"
            anchorRef={rowRef}
          />

          <button
            type="button"
            onClick={openCreate}
            className="w-5 h-5 rounded-full flex items-center justify-center hover:bg-slate-200/70 text-slate-500 hover:text-slate-800 transition-colors cursor-pointer shrink-0"
            title="新建 Profile"
          >
            <span className="material-symbols-outlined text-[15px]">add</span>
          </button>
          <button
            type="button"
            onClick={openDelete}
            disabled={currentProfile.isDefault}
            className="w-5 h-5 rounded-full flex items-center justify-center hover:bg-rose-50 text-slate-400 hover:text-rose-600 transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed shrink-0"
            title={
              currentProfile.isDefault
                ? '默认 Profile 不可删除'
                : `删除 Profile「${currentProfile.id}」`
            }
          >
            <span className="material-symbols-outlined text-[15px]">delete</span>
          </button>
        </div>

        {error && (
          <div className="flex items-start gap-1 px-1.5 text-[10px] leading-relaxed text-rose-600">
            <span className="flex-1 break-words">Profile：{error}</span>
            <button
              type="button"
              onClick={() => void fetchProfiles()}
              className="shrink-0 text-blue-600 hover:underline cursor-pointer"
            >
              重试
            </button>
            <button
              type="button"
              onClick={clearError}
              className="shrink-0 text-slate-400 hover:text-slate-600 cursor-pointer"
              title="忽略"
            >
              <span className="material-symbols-outlined text-[12px]">close</span>
            </button>
          </div>
        )}
      </div>

      {createOpen && (
        <DialogShell
          title="新建 Agent Profile"
          subtitle="每个 Profile 拥有独立的 agent 目录、会话、记忆与 Skills；它是状态隔离，不是沙箱。"
          onClose={() => (creating ? undefined : setCreateOpen(false))}
        >
          <form onSubmit={submitCreate} className="space-y-3.5">
            <div>
              <label className="text-xs font-semibold text-slate-800 mb-1.5 block">
                Profile ID
              </label>
              <div className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border border-blue-500 bg-white ring-2 ring-blue-500/10 transition-all">
                <span className="material-symbols-outlined text-[17px] text-slate-500">
                  badge
                </span>
                <input
                  type="text"
                  autoFocus
                  value={createId}
                  onChange={(event) => {
                    setCreateId(event.target.value);
                    setCreateError(null);
                  }}
                  placeholder="research"
                  spellCheck={false}
                  className="w-full text-xs text-slate-800 placeholder-slate-400 outline-none bg-transparent font-mono"
                />
              </div>
              <p className="mt-1.5 text-[10px] text-slate-400">
                小写字母/数字开头，可含 . _ -，最长 64 位；创建后不可改名。
              </p>
            </div>

            <div>
              <label className="text-xs font-semibold text-slate-800 mb-1.5 block">
                描述（可选）
              </label>
              <input
                type="text"
                value={createDescription}
                onChange={(event) => setCreateDescription(event.target.value)}
                placeholder="例如：研究资料检索与整理"
                className="w-full bg-white/70 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              />
            </div>

            {(createError || error) && <ErrorBanner message={createError || error || ''} />}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setCreateOpen(false)}
                disabled={creating}
                className="px-4 py-1.5 rounded-xl text-xs font-medium text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={creating || !createId.trim()}
                className="px-4 py-1.5 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-sm transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {creating ? '创建中...' : '创建 Profile'}
              </button>
            </div>
          </form>
        </DialogShell>
      )}

      {deleteTarget && (
        <DialogShell
          title={`删除 Profile「${deleteTarget.id}」`}
          subtitle="将删除该 Profile 的本地 agent 目录、会话、记忆、已删除 Bot 的对话和已解散群聊的历史。此操作不可恢复。"
          onClose={() => (deleting ? undefined : setDeleteTarget(null))}
        >
          <form onSubmit={submitDelete} className="space-y-3.5">
            <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-800 flex items-start gap-2">
              <span className="material-symbols-outlined text-[15px] shrink-0">warning</span>
              <span>
                如果该 Profile 正在其他窗口使用，删除会被拒绝。请先关闭占用它的窗口。
              </span>
            </div>

            <div>
              <label className="text-xs font-semibold text-slate-800 mb-1.5 block">
                输入 <span className="font-mono text-rose-600">{deleteTarget.id}</span> 以确认
              </label>
              <input
                type="text"
                autoFocus
                value={deleteConfirm}
                onChange={(event) => {
                  setDeleteConfirm(event.target.value);
                  setDeleteError(null);
                }}
                placeholder={deleteTarget.id}
                spellCheck={false}
                autoComplete="off"
                className="w-full bg-white/70 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs text-slate-800 placeholder-slate-300 focus:outline-none focus:ring-2 focus:ring-rose-500/20 font-mono"
              />
            </div>

            {(deleteError || error) && <ErrorBanner message={deleteError || error || ''} />}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
                className="px-4 py-1.5 rounded-xl text-xs font-medium text-slate-600 hover:bg-slate-100 transition-colors cursor-pointer disabled:opacity-40"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={deleting || deleteConfirm !== deleteTarget.id}
                className="px-4 py-1.5 rounded-xl text-xs font-semibold bg-rose-600 hover:bg-rose-500 text-white shadow-sm transition-all cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {deleting ? '删除中...' : '确认删除'}
              </button>
            </div>
          </form>
        </DialogShell>
      )}
    </>
  );
};

export default ProfileSwitcher;
