import { useEffect, useMemo, useState } from 'react';
import {
  ProfileApiError,
  saveProfileConfig,
  type ProfileBoundary,
  type ProfileBoundaryToolMode,
  type ProfileConfig,
  type ProfileInfo,
} from '../../lib/profiles';

const DEFAULT_BOUNDARY: ProfileBoundary = {
  specialty: '',
  dutyEnforcementEnabled: false,
  primaryDuties: [],
  allowedAdjacentDuties: [],
  mustHandoffScopes: [],
  toolMode: 'full',
  allowedTools: [],
  disallowedTools: [],
  blockedCommands: [],
  maxTurnsPerRun: null,
  handoffTargets: [],
};

const TOOL_MODE_OPTIONS: ReadonlyArray<{
  value: ProfileBoundaryToolMode;
  label: string;
  hint: string;
}> = [
  { value: 'full', label: '完整读写（默认）', hint: '可使用全部工具与命令行' },
  { value: 'read_only', label: '仅只读检查', hint: '只允许读/搜/审查，拦截写改与命令' },
  { value: 'no_shell', label: '禁止命令行', hint: '允许文件读写，但禁止 bash/终端执行' },
  { value: 'custom', label: '自定义白名单', hint: '仅放行下方列出的工具名称' },
];

const field =
  'w-full rounded-xl border border-slate-200 bg-white/75 px-3 py-2 text-sm text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100';
const primary =
  'shrink-0 rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50';

function parseCsvList(text: string): string[] {
  return text
    .split(/[,\n，]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseLineList(text: string): string[] {
  return text
    .split(/[\n；;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function boundaryEquals(a: ProfileBoundary, b: ProfileBoundary): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

interface ProfileBoundaryCardProps {
  profileId: string;
  profiles: ProfileInfo[];
  config: ProfileConfig | null;
  onConfigUpdated: (next: ProfileConfig) => void;
  onNeedsReload: () => void;
}

/**
 * L2 Settings card for structured Profile capability boundaries:
 * keeps specialty + tool permission mode upfront and folds advanced deny/budget
 * controls by default to avoid UI noise.
 */
export function ProfileBoundaryCard({
  profileId,
  profiles,
  config,
  onConfigUpdated,
  onNeedsReload,
}: ProfileBoundaryCardProps) {
  const persisted = useMemo<ProfileBoundary>(
    () => ({ ...DEFAULT_BOUNDARY, ...(config?.boundary || {}) }),
    [config]
  );

  const [specialty, setSpecialty] = useState(persisted.specialty);
  const [dutyEnforcementEnabled, setDutyEnforcementEnabled] = useState(
    Boolean(persisted.dutyEnforcementEnabled)
  );
  const [primaryDutiesText, setPrimaryDutiesText] = useState(
    (persisted.primaryDuties || []).join('\n')
  );
  const [adjacentDutiesText, setAdjacentDutiesText] = useState(
    (persisted.allowedAdjacentDuties || []).join('\n')
  );
  const [mustHandoffText, setMustHandoffText] = useState(
    (persisted.mustHandoffScopes || []).join('\n')
  );
  const [toolMode, setToolMode] = useState<ProfileBoundaryToolMode>(persisted.toolMode);
  const [allowedText, setAllowedText] = useState(persisted.allowedTools.join(', '));
  const [disallowedText, setDisallowedText] = useState(persisted.disallowedTools.join(', '));
  const [blockedCmdsText, setBlockedCmdsText] = useState(persisted.blockedCommands.join(', '));
  const [maxTurnsText, setMaxTurnsText] = useState(
    persisted.maxTurnsPerRun ? String(persisted.maxTurnsPerRun) : ''
  );
  const [handoffTargets, setHandoffTargets] = useState<string[]>(persisted.handoffTargets);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setSpecialty(persisted.specialty);
    setDutyEnforcementEnabled(Boolean(persisted.dutyEnforcementEnabled));
    setPrimaryDutiesText((persisted.primaryDuties || []).join('\n'));
    setAdjacentDutiesText((persisted.allowedAdjacentDuties || []).join('\n'));
    setMustHandoffText((persisted.mustHandoffScopes || []).join('\n'));
    setToolMode(persisted.toolMode);
    setAllowedText(persisted.allowedTools.join(', '));
    setDisallowedText(persisted.disallowedTools.join(', '));
    setBlockedCmdsText(persisted.blockedCommands.join(', '));
    setMaxTurnsText(persisted.maxTurnsPerRun ? String(persisted.maxTurnsPerRun) : '');
    setHandoffTargets(persisted.handoffTargets);
    setError('');
  }, [profileId, persisted]);

  const draftBoundary = useMemo<ProfileBoundary>(() => {
    const parsedMax = maxTurnsText.trim() ? Number(maxTurnsText.trim()) : null;
    const primaryDuties = parseLineList(primaryDutiesText);
    const allowedAdjacentDuties = parseLineList(adjacentDutiesText);
    const mustHandoffScopes = parseLineList(mustHandoffText);
    return {
      specialty: specialty.trim().slice(0, 200),
      dutyEnforcementEnabled:
        dutyEnforcementEnabled &&
        Boolean(specialty.trim() || primaryDuties.length > 0 || mustHandoffScopes.length > 0),
      primaryDuties,
      allowedAdjacentDuties,
      mustHandoffScopes,
      toolMode,
      allowedTools: parseCsvList(allowedText),
      disallowedTools: parseCsvList(disallowedText),
      blockedCommands: parseCsvList(blockedCmdsText),
      maxTurnsPerRun:
        parsedMax !== null && Number.isInteger(parsedMax) && parsedMax >= 1 && parsedMax <= 500
          ? parsedMax
          : null,
      handoffTargets,
    };
  }, [
    specialty,
    dutyEnforcementEnabled,
    primaryDutiesText,
    adjacentDutiesText,
    mustHandoffText,
    toolMode,
    allowedText,
    disallowedText,
    blockedCmdsText,
    maxTurnsText,
    handoffTargets,
  ]);

  const dirty = config !== null && !boundaryEquals(draftBoundary, persisted);
  const otherProfiles = profiles.filter((p) => p.id !== profileId);

  const toggleTarget = (id: string) => {
    setSaved(false);
    setHandoffTargets((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleSave = async () => {
    if (!config || saving || !dirty) return;
    setSaving(true);
    setError('');
    try {
      const updated = await saveProfileConfig(
        profileId,
        config.instructions,
        config.revision,
        draftBoundary
      );
      onConfigUpdated(updated);
      setSaved(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存专业边界失败');
      if (cause instanceof ProfileApiError && cause.status === 409) {
        onNeedsReload();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-3 border-t border-slate-200/80 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold text-slate-800">专业边界与工具权限</h4>
          <p className="mt-0.5 text-xs text-slate-600">
            声明此 Profile 的专业分工与运行时工具限制（保存后从下一轮生效，并在运行时强制拦截越界调用）。
          </p>
        </div>
        <span
          className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
            config?.dutyPolicyStatus?.enabled
              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
              : 'bg-slate-100 text-slate-600 border border-slate-200'
          }`}
        >
          {config?.dutyPolicyStatus?.label || '职责约束未启用'}
        </span>
      </div>

      <label className="block space-y-1">
        <span className="text-xs font-medium text-slate-700">专业职责概览（可选）</span>
        <input
          type="text"
          maxLength={200}
          className={field}
          disabled={!config || saving}
          value={specialty}
          placeholder="例如：只读代码审计与安全审查 / 市场调研与竞品分析"
          onChange={(e) => {
            setSaved(false);
            setSpecialty(e.target.value);
          }}
        />
      </label>

      <div className="rounded-xl border border-slate-200/80 bg-white/60 p-3 space-y-2.5">
        <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            checked={dutyEnforcementEnabled}
            disabled={!config || saving}
            onChange={(e) => {
              setSaved(false);
              setDutyEnforcementEnabled(e.target.checked);
            }}
            className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
          />
          <span>启用专业职责准入拦截（对直接请求与跨 Profile 委派统一生效）</span>
        </label>
        <p className="text-[11px] text-slate-500">
          未启用或未配置职责范围时，本 Profile 保持通用兼容模式，不会自动拦截越职请求。
        </p>
        <div className="grid grid-cols-1 gap-2.5">
          <label className="block space-y-1">
            <span className="text-xs text-slate-600">主要职责（每行或分号分隔）</span>
            <textarea
              rows={2}
              className={field}
              disabled={!config || saving}
              value={primaryDutiesText}
              placeholder="每行一条主要职责说明"
              onChange={(e) => {
                setSaved(false);
                setPrimaryDutiesText(e.target.value);
              }}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-600">允许承担的周边工作（可选，每行或分号分隔）</span>
            <textarea
              rows={2}
              className={field}
              disabled={!config || saving}
              value={adjacentDutiesText}
              placeholder="例如：配合本职做轻量格式整理与目录归档"
              onChange={(e) => {
                setSaved(false);
                setAdjacentDutiesText(e.target.value);
              }}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-600">必须转交的工作范围（每行或分号分隔）</span>
            <textarea
              rows={2}
              className={field}
              disabled={!config || saving}
              value={mustHandoffText}
              placeholder="每行一条明确不属于本 Profile 的工作范围"
              onChange={(e) => {
                setSaved(false);
                setMustHandoffText(e.target.value);
              }}
            />
          </label>
        </div>
      </div>

      <div className="space-y-1.5">
        <span className="block text-xs font-medium text-slate-700">工具权限模式</span>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {TOOL_MODE_OPTIONS.map((opt) => {
            const active = toolMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={!config || saving}
                onClick={() => {
                  setSaved(false);
                  setToolMode(opt.value);
                }}
                className={`rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-50 ${
                  active
                    ? 'border-blue-500 bg-blue-50/75 text-blue-900'
                    : 'border-slate-200 bg-white/70 text-slate-700 hover:border-slate-300 hover:bg-white'
                }`}
              >
                <div className="text-xs font-semibold">{opt.label}</div>
                <div className="mt-0.5 text-[11px] text-slate-500">{opt.hint}</div>
              </button>
            );
          })}
        </div>
      </div>

      {toolMode === 'custom' && (
        <label className="block space-y-1">
          <span className="text-xs font-medium text-slate-700">允许的工具白名单（逗号分隔）</span>
          <input
            type="text"
            className={field}
            disabled={!config || saving}
            value={allowedText}
            placeholder="例如：read, grep, find, ls, session_search"
            onChange={(e) => {
              setSaved(false);
              setAllowedText(e.target.value);
            }}
          />
        </label>
      )}

      <details className="rounded-xl border border-slate-200/80 bg-white/55 px-3 py-2">
        <summary className="cursor-pointer text-xs font-medium text-slate-700">
          高级边界选项（禁用工具、禁用命令、步数上限、可交接目标）
        </summary>
        <div className="mt-3 space-y-3">
          <label className="block space-y-1">
            <span className="text-xs text-slate-600">始终禁止的工具（逗号分隔，优先级高于白名单）</span>
            <input
              type="text"
              className={field}
              disabled={!config || saving}
              value={disallowedText}
              placeholder="例如：bash, write, edit"
              onChange={(e) => {
                setSaved(false);
                setDisallowedText(e.target.value);
              }}
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-slate-600">命令行禁用指令（逗号分隔）</span>
            <input
              type="text"
              className={field}
              disabled={!config || saving}
              value={blockedCmdsText}
              placeholder="例如：rm, sudo, curl"
              onChange={(e) => {
                setSaved(false);
                setBlockedCmdsText(e.target.value);
              }}
            />
          </label>

          <label className="block space-y-1">
            <span className="text-xs text-slate-600">单次执行最大步数（1–500，留空继承默认）</span>
            <input
              type="number"
              min={1}
              max={500}
              className={field}
              disabled={!config || saving}
              value={maxTurnsText}
              placeholder="默认不限制"
              onChange={(e) => {
                setSaved(false);
                setMaxTurnsText(e.target.value);
              }}
            />
          </label>

          {otherProfiles.length > 0 && (
            <div className="space-y-1.5">
              <span className="block text-xs text-slate-600">
                允许交接的目标 Profile（不勾选则沿用工作流授权设置）
              </span>
              <div className="flex flex-wrap gap-2">
                {otherProfiles.map((p) => {
                  const checked = handoffTargets.includes(p.id);
                  return (
                    <label
                      key={p.id}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs cursor-pointer ${
                        checked
                          ? 'border-blue-400 bg-blue-50 text-blue-800'
                          : 'border-slate-200 bg-white text-slate-600'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!config || saving}
                        onChange={() => toggleTarget(p.id)}
                        className="h-3.5 w-3.5 rounded border-slate-300 text-blue-600"
                      />
                      <span>{p.isDefault ? `${p.id}（默认）` : p.id}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </details>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          {saved && !dirty && (
            <p role="status" className="text-xs text-emerald-700">
              专业边界已保存
            </p>
          )}
          {error && (
            <p role="alert" className="text-xs text-red-700">
              {error}
            </p>
          )}
        </div>
        <button
          type="button"
          className={primary}
          disabled={!dirty || saving || !config}
          onClick={() => void handleSave()}
        >
          {saving ? '正在保存…' : '保存专业边界'}
        </button>
      </div>
    </section>
  );
}

export default ProfileBoundaryCard;
