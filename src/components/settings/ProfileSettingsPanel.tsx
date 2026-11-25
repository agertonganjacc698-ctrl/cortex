import {
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type FormEvent,
  type KeyboardEvent,
  type SetStateAction,
} from 'react';
import {
  listProfileSkills,
  PROFILE_ID_PATTERN,
  ProfileApiError,
  readProfileConfig,
  saveProfileConfig,
  setProfileSkillEnabled,
  type ProfileBoundary,
  type ProfileBoundaryToolMode,
  type ProfileConfig,
  type ProfileInfo,
} from '../../lib/profiles';
import { saveWorkflowAccess, WORKFLOW_ACCESS_LIMIT } from '../../lib/workflow-access';
import { useProfileStore } from '../../store/useProfileStore';
import { useUIStore } from '../../store/useUIStore';
import type { SkillConfig } from '../../types';
import { WorkflowAccessSettings } from './WorkflowAccessSettings';

type Drafts = Record<string, string>;

interface PanelProps {
  editingProfileId: string | null;
  setEditingProfileId: (id: string | null) => void;
  drafts: Drafts;
  setDrafts: Dispatch<SetStateAction<Drafts>>;
}

const field =
  'w-full rounded-xl border border-slate-200/90 bg-white/85 px-3 py-2 text-xs text-slate-800 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100';
const primaryBtn =
  'shrink-0 rounded-xl bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-45 disabled:cursor-not-allowed transition-colors cursor-pointer shadow-2xs';
const subtleBtn =
  'shrink-0 rounded-xl px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100/90 disabled:opacity-45 transition-colors cursor-pointer';
const cardSection = 'liquid-glass rounded-2xl p-4 border border-white/90 space-y-3';
const limit = 16 * 1024;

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

const PRESET_DUTY_TAGS = [
  '架构设计',
  '代码审查',
  '前端开发',
  '后端开发',
  '资料调研',
  '测试验证',
  '文档写作',
  '安全审计',
];

const TOOL_MODE_OPTIONS: ReadonlyArray<{
  value: ProfileBoundaryToolMode;
  label: string;
  desc: string;
}> = [
  { value: 'full', label: '完整工具', desc: '可读写文件、执行命令与检索' },
  { value: 'read_only', label: '只读权限', desc: '仅阅读与检索，不改动工作区' },
  { value: 'no_shell', label: '禁终端', desc: '允许文件操作，禁止命令执行' },
  { value: 'custom', label: '自定义白名单', desc: '仅放行下方列出的工具名称' },
];

function readError(error: unknown) {
  return error instanceof Error ? error.message : '操作失败，请重试';
}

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

function suggestAgentId(name: string, existingIds: Set<string>): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const base = ascii && /^[a-z0-9]/.test(ascii) ? ascii : 'agent';
  if (!existingIds.has(base) && base !== 'default' && PROFILE_ID_PATTERN.test(base)) {
    return base;
  }
  for (let i = 1; i < 999; i += 1) {
    const candidate = `${base}-${i}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `agent-${Date.now().toString(36).slice(-5)}`;
}

export function formatAgentTitle(profile: Pick<ProfileInfo, 'id' | 'name' | 'isDefault'>): string {
  if (profile.isDefault || profile.id === 'default') return '默认 Agent';
  if (profile.name && profile.name.trim()) return profile.name.trim();
  const cleaned = profile.id.replace(/[-_]?agent$/i, '').trim();
  return `${cleaned || profile.id} Agent`;
}

function toolModeTag(mode?: string): string {
  switch (mode) {
    case 'read_only':
      return '只读权限';
    case 'no_shell':
      return '禁终端';
    case 'custom':
      return '自定义工具';
    case 'full':
    default:
      return '完整工具';
  }
}

function deriveAgentTags(profile: ProfileInfo, config?: ProfileConfig | null): string[] {
  const tags: string[] = [];
  const boundary = config?.boundary;

  if (boundary?.primaryDuties && boundary.primaryDuties.length > 0) {
    for (const duty of boundary.primaryDuties) {
      const text = duty.trim();
      if (text && !tags.includes(text)) tags.push(text);
      if (tags.length >= 3) break;
    }
  } else if (boundary?.specialty?.trim()) {
    const parts = boundary.specialty
      .split(/[\/、,，|]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (!tags.includes(part)) tags.push(part);
      if (tags.length >= 3) break;
    }
  }

  if (tags.length < 3 && config?.instructions?.trim()) {
    tags.push('已设提示词');
  }
  if (tags.length < 3 && boundary?.dutyEnforcementEnabled) {
    tags.push('职责约束');
  }
  if (tags.length < 3) {
    tags.push(toolModeTag(boundary?.toolMode));
  }
  if (tags.length === 1 && !profile.isDefault) {
    tags.unshift('独立隔离');
  }

  return tags.slice(0, 3);
}

export function ProfileSettingsPanel({
  editingProfileId,
  setEditingProfileId,
  drafts,
  setDrafts,
}: PanelProps) {
  const profiles = useProfileStore((state) => state.profiles);
  const currentProfile = useProfileStore((state) => state.currentProfileId);
  const createProfile = useProfileStore((state) => state.createProfile);
  const updateProfile = useProfileStore((state) => state.updateProfile);
  const removeProfile = useProfileStore((state) => state.removeProfile);
  const switchProfile = useProfileStore((state) => state.switchProfile);
  const setSettingsOpen = useUIStore((state) => state.setSettingsOpen);
  const setSettingsActiveTab = useUIStore((state) => state.setSettingsActiveTab);
  const setBotsOpen = useUIStore((state) => state.setBotsOpen);

  const [createMode, setCreateMode] = useState(false);
  const [error, setError] = useState('');
  const [configSummaries, setConfigSummaries] = useState<Record<string, ProfileConfig>>({});

  // Exclude the primary `default` profile from the specialized/identity Agent card list.
  const agentProfiles = profiles.filter((p) => !p.isDefault && p.id !== 'default');

  useEffect(() => {
    if (editingProfileId !== null) setCreateMode(false);
  }, [editingProfileId]);

  useEffect(() => {
    if (editingProfileId !== null || createMode || agentProfiles.length === 0) return;
    const controller = new AbortController();
    Promise.all(
      agentProfiles.map(async (profile) => {
        try {
          const cfg = await readProfileConfig(profile.id, controller.signal);
          return [profile.id, cfg] as const;
        } catch {
          return null;
        }
      })
    ).then((entries) => {
      if (controller.signal.aborted) return;
      const next: Record<string, ProfileConfig> = {};
      for (const entry of entries) {
        if (entry) next[entry[0]] = entry[1];
      }
      setConfigSummaries((prev) => ({ ...prev, ...next }));
    });
    return () => controller.abort();
  }, [editingProfileId, createMode, profiles]);

  if (profiles.length === 0) return null;

  const selected = editingProfileId
    ? profiles.find(({ id }) => id === editingProfileId) ?? null
    : null;

  const activate = (targetId: string, destination: 'chat' | 'skills') => {
    if (!switchProfile(targetId)) {
      setError('无法打开该 Agent，请重新选择。');
      return;
    }
    if (destination === 'chat') {
      setBotsOpen(false);
      setSettingsOpen(false);
    } else {
      setSettingsActiveTab('tab-skills');
    }
  };

  // ==================== Unified Create / Edit Agent Form ====================
  if (createMode || selected) {
    const mode = selected ? 'edit' : 'create';
    const profileId = selected?.id || '';
    return (
      <AgentUnifiedForm
        key={selected ? `edit-${selected.id}` : 'create-agent'}
        mode={mode}
        profile={selected}
        profiles={profiles}
        currentProfileId={currentProfile}
        draftInstructions={
          selected && Object.prototype.hasOwnProperty.call(drafts, selected.id)
            ? drafts[selected.id]
            : undefined
        }
        onDraftInstructionsChange={(val) => {
          if (!selected) return;
          setDrafts((prev) => ({ ...prev, [selected.id]: val }));
        }}
        onClearDraft={(savedText) => {
          if (!selected) return;
          setDrafts((prev) => {
            if (prev[selected.id] !== savedText) return prev;
            const next = { ...prev };
            delete next[selected.id];
            return next;
          });
        }}
        onSummaryUpdate={(id, cfg) =>
          setConfigSummaries((prev) => ({ ...prev, [id]: cfg }))
        }
        onBack={() => {
          setError('');
          setCreateMode(false);
          setEditingProfileId(null);
        }}
        onChat={() => {
          if (selected) activate(selected.id, 'chat');
        }}
        onManageSkills={() => {
          if (selected) activate(selected.id, 'skills');
        }}
        onCreateAgent={async (payload) => {
          const created = await createProfile({
            id: payload.id,
            name: payload.name,
            description: payload.description,
          });
          // Save initial prompt + full boundary configuration
          try {
            const controller = new AbortController();
            const initialCfg = await readProfileConfig(created.id, controller.signal);
            const savedCfg = await saveProfileConfig(
              created.id,
              payload.instructions,
              initialCfg.revision,
              payload.boundary
            );
            setConfigSummaries((prev) => ({ ...prev, [created.id]: savedCfg }));
          } catch {
            // Profile created; user can refine config in detail view.
          }
          // Save optional inbound workflow grants chosen during creation
          if (payload.inboundProfileIds.length > 0) {
            try {
              await saveWorkflowAccess(created.id, payload.inboundProfileIds);
            } catch {}
          }
          setCreateMode(false);
          setEditingProfileId(created.id);
        }}
        onUpdateProfile={async (id, patch) => {
          await updateProfile(id, patch);
        }}
        onDeleteProfile={async (id) => {
          await removeProfile(id, id);
          setEditingProfileId(null);
        }}
        workflowSection={
          selected ? (
            <div className="liquid-glass rounded-2xl p-4 border border-white/90 [&>section]:border-t-0 [&>section]:pt-0">
              <WorkflowAccessSettings key={`workflow-${profileId}`} profileId={profileId} profiles={profiles} />
            </div>
          ) : null
        }
      />
    );
  }

  // ==================== Specialized Agent Card Grid ====================
  const activeSpecialized = agentProfiles.find((p) => p.id === currentProfile);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-slate-500">
          共 <span className="font-mono font-semibold text-slate-700">{agentProfiles.length}</span> 个专业 Agent
          {activeSpecialized && (
            <>
              <span className="mx-1.5 text-slate-300">·</span>
              当前使用{' '}
              <span className="font-semibold text-slate-700">
                {formatAgentTitle(activeSpecialized)}
              </span>
            </>
          )}
        </p>
        <button
          type="button"
          className={primaryBtn + ' flex items-center gap-1 ios-spring-press-subtle'}
          onClick={() => {
            setError('');
            setCreateMode(true);
          }}
        >
          <span className="material-symbols-outlined text-[15px]">add</span>
          <span>新建 Agent</span>
        </button>
      </div>

      {error && (
        <p
          role="alert"
          className="text-xs text-rose-600 bg-rose-50 border border-rose-200/80 rounded-xl px-3 py-2"
        >
          {error}
        </p>
      )}

      {agentProfiles.length === 0 ? (
        <div className="liquid-glass rounded-2xl p-8 text-center border border-white/90 space-y-3">
          <div className="w-10 h-10 rounded-2xl bg-slate-100 flex items-center justify-center mx-auto text-slate-400">
            <span className="material-symbols-outlined text-[22px]">badge</span>
          </div>
          <div className="space-y-1">
            <p className="text-xs font-semibold text-slate-700">暂无专业 Agent</p>
            <p className="text-[11px] text-slate-400">
              为不同角色或专业分工创建独立 Agent，点击卡片即可统一配置名称、提示词、边界与技能
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setError('');
              setCreateMode(true);
            }}
            className={primaryBtn + ' inline-flex items-center gap-1 ios-spring-press-subtle'}
          >
            <span className="material-symbols-outlined text-[15px]">add</span>
            <span>新建 Agent</span>
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {agentProfiles.map((profile) => {
            const isCurrent = profile.id === currentProfile;
            const tags = deriveAgentTags(profile, configSummaries[profile.id]);
            const title = formatAgentTitle(profile);
            return (
              <button
                key={profile.id}
                type="button"
                onClick={() => {
                  setError('');
                  setEditingProfileId(profile.id);
                }}
                className={`group text-left rounded-2xl p-4 border transition-[transform,box-shadow,border-color,background-color] duration-200 cursor-pointer ios-spring-card flex flex-col justify-between gap-3.5 ${
                  isCurrent
                    ? 'bg-white/95 border-blue-200/90 shadow-[0_4px_18px_rgba(37,99,235,0.08)]'
                    : 'bg-white/80 hover:bg-white border-white/95 hover:border-slate-200/90 shadow-[0_2px_10px_rgba(15,23,42,0.04)] hover:shadow-[0_6px_18px_rgba(15,23,42,0.07)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <h4 className="text-[14px] font-bold text-slate-800 group-hover:text-blue-600 transition-colors truncate">
                      {title}
                    </h4>
                    {isCurrent && (
                      <span className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-50 text-blue-600 border border-blue-100">
                        <span className="w-1.5 h-1.5 rounded-full bg-blue-500" />
                        当前
                      </span>
                    )}
                  </div>
                  <span className="material-symbols-outlined text-[16px] text-slate-300 group-hover:text-blue-500 group-hover:translate-x-0.5 transition-all shrink-0">
                    chevron_right
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {tags.map((tag) => (
                    <span
                      key={tag}
                      className="px-2 py-0.5 rounded-md bg-slate-100/90 text-slate-600 text-[11px] font-medium"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// =============================================================================
// Unified Create & Edit Agent Form (100% identical sections, ONE single save CTA)
// =============================================================================

interface CreateAgentPayload {
  id: string;
  name: string;
  description: string;
  instructions: string;
  boundary: ProfileBoundary;
  inboundProfileIds: string[];
}

interface AgentUnifiedFormProps {
  mode: 'create' | 'edit';
  profile: ProfileInfo | null;
  profiles: ProfileInfo[];
  currentProfileId: string;
  draftInstructions?: string;
  onDraftInstructionsChange: (value: string) => void;
  onClearDraft: (savedValue: string) => void;
  onSummaryUpdate: (id: string, cfg: ProfileConfig) => void;
  onBack: () => void;
  onChat: () => void;
  onManageSkills: () => void;
  onCreateAgent: (payload: CreateAgentPayload) => Promise<void>;
  onUpdateProfile: (id: string, patch: { name: string; description: string }) => Promise<void>;
  onDeleteProfile: (id: string) => Promise<void>;
  workflowSection: React.ReactNode;
}

function AgentUnifiedForm({
  mode,
  profile,
  profiles,
  currentProfileId,
  draftInstructions,
  onDraftInstructionsChange,
  onClearDraft,
  onSummaryUpdate,
  onBack,
  onChat,
  onManageSkills,
  onCreateAgent,
  onUpdateProfile,
  onDeleteProfile,
  workflowSection,
}: AgentUnifiedFormProps) {
  const isEdit = mode === 'edit' && Boolean(profile);
  const profileId = profile?.id || '';
  const isCurrent = isEdit && profileId === currentProfileId;

  const existingIds = useMemo(() => new Set(profiles.map((p) => p.id)), [profiles]);
  const otherProfiles = useMemo(
    () => profiles.filter((p) => p.id !== profileId),
    [profiles, profileId]
  );

  // 1. Identity fields
  const [name, setName] = useState(profile?.name || '');
  const [idInput, setIdInput] = useState(profile?.id || '');
  const [idManuallyEdited, setIdManuallyEdited] = useState(isEdit);
  const [description, setDescription] = useState(profile?.description || '');

  // 2. Loaded config (edit mode)
  const [config, setConfig] = useState<ProfileConfig | null>(null);
  const [refreshConfigNonce, setRefreshConfigNonce] = useState(0);
  const [needsReload, setNeedsReload] = useState(false);

  // 3. Instructions
  const [localInstructions, setLocalInstructions] = useState(draftInstructions ?? '');

  // 4. Boundary & Tool Permissions (shared identically across Create & Edit)
  const [dutyTags, setDutyTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [specialtyNote, setSpecialtyNote] = useState('');
  const [dutyEnforcementEnabled, setDutyEnforcementEnabled] = useState(false);
  const [adjacentDutiesText, setAdjacentDutiesText] = useState('');
  const [mustHandoffText, setMustHandoffText] = useState('');
  const [toolMode, setToolMode] = useState<ProfileBoundaryToolMode>('full');
  const [allowedToolsText, setAllowedToolsText] = useState('');
  const [disallowedToolsText, setDisallowedToolsText] = useState('');
  const [blockedCommandsText, setBlockedCommandsText] = useState('');
  const [maxTurnsText, setMaxTurnsText] = useState('');
  const [handoffTargets, setHandoffTargets] = useState<string[]>([]);

  // 5. Create-mode inbound workflow grants (Edit mode mounts WorkflowAccessSettings directly)
  const [createInboundIds, setCreateInboundIds] = useState<string[]>([]);

  // 6. Skills (edit mode live list)
  const [skills, setSkills] = useState<SkillConfig[] | null>(null);
  const [skillsError, setSkillsError] = useState('');
  const [pendingSkillId, setPendingSkillId] = useState<string | null>(null);

  // 7. Unified save / delete status
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Sync identity inputs when profile prop updates
  useEffect(() => {
    if (!profile) return;
    setName(profile.name || '');
    setIdInput(profile.id);
    setDescription(profile.description || '');
  }, [profile?.id, profile?.name, profile?.description]);

  // Fetch existing config in edit mode
  useEffect(() => {
    if (!isEdit || !profileId) return;
    const controller = new AbortController();
    readProfileConfig(profileId, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setConfig(value);
        onSummaryUpdate(profileId, value);
        setNeedsReload(false);
        const b: ProfileBoundary = { ...DEFAULT_BOUNDARY, ...(value.boundary || {}) };
        setLocalInstructions(draftInstructions ?? value.instructions ?? '');
        setDutyTags(b.primaryDuties || []);
        setSpecialtyNote(b.specialty || '');
        setDutyEnforcementEnabled(Boolean(b.dutyEnforcementEnabled));
        setAdjacentDutiesText((b.allowedAdjacentDuties || []).join('\n'));
        setMustHandoffText((b.mustHandoffScopes || []).join('\n'));
        setToolMode(b.toolMode || 'full');
        setAllowedToolsText((b.allowedTools || []).join(', '));
        setDisallowedToolsText((b.disallowedTools || []).join(', '));
        setBlockedCommandsText((b.blockedCommands || []).join(', '));
        setMaxTurnsText(b.maxTurnsPerRun ? String(b.maxTurnsPerRun) : '');
        setHandoffTargets(b.handoffTargets || []);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(readError(cause));
      });
    return () => controller.abort();
  }, [isEdit, profileId, refreshConfigNonce]);

  // Fetch skills in edit mode
  useEffect(() => {
    if (!isEdit || !profileId) return;
    const controller = new AbortController();
    listProfileSkills(profileId, controller.signal)
      .then(({ skills }) => {
        if (!controller.signal.aborted) setSkills(skills);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setSkillsError(readError(cause));
      });
    return () => controller.abort();
  }, [isEdit, profileId]);

  const effectiveInstructions = isEdit ? draftInstructions ?? localInstructions : localInstructions;
  const instructionsBytes = new TextEncoder().encode(effectiveInstructions).length;

  const builtBoundary = useMemo<ProfileBoundary>(() => {
    const parsedMax = maxTurnsText.trim() ? Number(maxTurnsText.trim()) : null;
    const cleanedTags = dutyTags.map((t) => t.trim()).filter(Boolean);
    const cleanedSpecialty = (specialtyNote.trim() || cleanedTags.join(' / ')).slice(0, 200);
    const allowedAdjacentDuties = parseLineList(adjacentDutiesText);
    const mustHandoffScopes = parseLineList(mustHandoffText);
    return {
      specialty: cleanedSpecialty,
      dutyEnforcementEnabled:
        dutyEnforcementEnabled &&
        Boolean(cleanedSpecialty || cleanedTags.length > 0 || mustHandoffScopes.length > 0),
      primaryDuties: cleanedTags,
      allowedAdjacentDuties,
      mustHandoffScopes,
      toolMode,
      allowedTools: parseCsvList(allowedToolsText),
      disallowedTools: parseCsvList(disallowedToolsText),
      blockedCommands: parseCsvList(blockedCommandsText),
      maxTurnsPerRun:
        parsedMax !== null && Number.isInteger(parsedMax) && parsedMax >= 1 && parsedMax <= 500
          ? parsedMax
          : null,
      handoffTargets,
    };
  }, [
    dutyTags,
    specialtyNote,
    dutyEnforcementEnabled,
    adjacentDutiesText,
    mustHandoffText,
    toolMode,
    allowedToolsText,
    disallowedToolsText,
    blockedCommandsText,
    maxTurnsText,
    handoffTargets,
  ]);

  const persistedBoundary = useMemo<ProfileBoundary>(
    () => ({ ...DEFAULT_BOUNDARY, ...(config?.boundary || {}) }),
    [config]
  );

  const identityDirty =
    isEdit &&
    Boolean(profile) &&
    !profile!.isDefault &&
    (name.trim() !== (profile!.name || '') || description.trim() !== (profile!.description || ''));

  const instructionsDirty =
    isEdit && config !== null && effectiveInstructions !== config.instructions;

  const boundaryDirty =
    isEdit && config !== null && JSON.stringify(builtBoundary) !== JSON.stringify(persistedBoundary);

  const anyDirty = isEdit ? identityDirty || instructionsDirty || boundaryDirty : Boolean(name.trim());

  const handleNameChange = (nextName: string) => {
    setSavedToast(false);
    setName(nextName);
    if (!isEdit && !idManuallyEdited) {
      setIdInput(nextName.trim() ? suggestAgentId(nextName, existingIds) : '');
    }
  };

  const addTags = (raw: string) => {
    const pieces = raw
      .split(/[,，、/]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (pieces.length === 0) return;
    setSavedToast(false);
    setDutyTags((prev) => {
      const next = [...prev];
      for (const piece of pieces) {
        if (!next.includes(piece) && next.length < 8) {
          next.push(piece);
        }
      }
      return next;
    });
    setTagDraft('');
  };

  const handleTagKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
      event.preventDefault();
      addTags(tagDraft);
    } else if (event.key === 'Backspace' && !tagDraft && dutyTags.length > 0) {
      setSavedToast(false);
      setDutyTags((prev) => prev.slice(0, -1));
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || instructionsBytes > limit) return;

    // Flush any untokenized tag draft cleanly
    let finalTags = [...dutyTags];
    if (tagDraft.trim()) {
      for (const piece of tagDraft
        .split(/[,，、/]+/)
        .map((s) => s.trim())
        .filter(Boolean)) {
        if (!finalTags.includes(piece) && finalTags.length < 8) {
          finalTags.push(piece);
        }
      }
      setDutyTags(finalTags);
      setTagDraft('');
    }
    const finalBoundary: ProfileBoundary = {
      ...builtBoundary,
      primaryDuties: finalTags,
      specialty: (specialtyNote.trim() || finalTags.join(' / ')).slice(0, 200),
      dutyEnforcementEnabled:
        dutyEnforcementEnabled &&
        Boolean(
          specialtyNote.trim() ||
            finalTags.length > 0 ||
            builtBoundary.mustHandoffScopes?.length
        ),
    };

    if (!isEdit) {
      const trimmedName = name.trim();
      const finalId = (idInput.trim() || suggestAgentId(trimmedName, existingIds)).toLowerCase();
      if (!trimmedName) {
        setError('请填写 Agent 名称。');
        return;
      }
      if (!PROFILE_ID_PATTERN.test(finalId)) {
        setError('Agent 标识需以小写字母或数字开头，最多 64 个字符，仅支持字母、数字与 . _ -。');
        return;
      }
      if (finalId === 'default' || existingIds.has(finalId)) {
        setError(`标识「${finalId}」已被占用，请更换一个标识。`);
        return;
      }
      setError('');
      setSaving(true);
      try {
        await onCreateAgent({
          id: finalId,
          name: trimmedName,
          description: description.trim(),
          instructions: effectiveInstructions,
          boundary: finalBoundary,
          inboundProfileIds: createInboundIds,
        });
      } catch (cause) {
        setError(readError(cause));
        setSaving(false);
      }
      return;
    }

    // Edit mode: single unified save across identity + instructions + boundary
    if (!anyDirty || needsReload) return;
    setError('');
    setSaving(true);
    try {
      if (identityDirty && profile && !profile.isDefault) {
        await onUpdateProfile(profile.id, {
          name: name.trim(),
          description: description.trim(),
        });
      }
      if (config && (instructionsDirty || boundaryDirty || tagDraft.trim())) {
        const updated = await saveProfileConfig(
          profileId,
          effectiveInstructions,
          config.revision,
          finalBoundary
        );
        setConfig(updated);
        onSummaryUpdate(profileId, updated);
        setLocalInstructions(updated.instructions);
        onClearDraft(effectiveInstructions);
      }
      setSavedToast(true);
    } catch (cause) {
      setError(readError(cause));
      if (cause instanceof ProfileApiError && cause.status === 409) {
        setNeedsReload(true);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleSkill = async (skill: SkillConfig) => {
    if (!isEdit) return;
    setPendingSkillId(skill.id);
    setSkillsError('');
    try {
      const result = await setProfileSkillEnabled(profileId, skill.id, !skill.enabled);
      setSkills(
        (items) =>
          items?.map((item) =>
            item.id === skill.id
              ? { ...item, id: result.path, path: result.path, enabled: result.enabled }
              : item
          ) ?? null
      );
    } catch (cause) {
      setSkillsError(readError(cause));
    } finally {
      setPendingSkillId(null);
    }
  };

  const handleDelete = async () => {
    if (!profile || profile.isDefault) return;
    setDeleting(true);
    setError('');
    try {
      await onDeleteProfile(profile.id);
    } catch (cause) {
      setError(readError(cause));
      setDeleting(false);
      setConfirmDelete(false);
    }
  };

  const headerTitle = isEdit && profile ? formatAgentTitle({ ...profile, name }) : '新建专业 Agent';
  const enabledSkills = skills?.filter((s) => s.enabled);

  return (
    <form className="space-y-4 cortex-reveal pb-2" onSubmit={handleSubmit}>
      {/* Sticky Unified Top Action Bar — THE ONLY Primary Save / Create Button */}
      <div className="sticky top-0 z-20 liquid-glass rounded-2xl px-4 py-3 border border-white/95 shadow-[0_4px_16px_rgba(15,23,42,0.06)] flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-slate-100/90 hover:bg-slate-200/75 text-slate-600 hover:text-slate-900 text-xs font-medium transition-colors cursor-pointer ios-spring-press-subtle shrink-0"
          >
            <span className="material-symbols-outlined text-[15px]">arrow_back</span>
            <span>全部 Agent</span>
          </button>
          <div className="min-w-0 flex items-center gap-2">
            <h4 className="text-sm font-bold text-slate-800 truncate">{headerTitle}</h4>
            {isEdit && profile && !profile.isDefault && (
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-500 shrink-0">
                {profile.id}
              </span>
            )}
            {isCurrent && (
              <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-blue-50 text-blue-600 border border-blue-100 shrink-0">
                当前对话
              </span>
            )}
            {savedToast && !anyDirty && (
              <span role="status" className="text-[11px] font-medium text-emerald-600 shrink-0">
                已保存
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {isEdit && (
            <>
              <button
                type="button"
                onClick={onChat}
                className={subtleBtn + ' inline-flex items-center gap-1'}
                title="切换到此 Agent 开始对话"
              >
                <span className="material-symbols-outlined text-[15px]">chat</span>
                <span>试聊</span>
              </button>
              {profile && !profile.isDefault && (
                !confirmDelete ? (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(true)}
                    className="shrink-0 rounded-xl px-2.5 py-1.5 text-xs font-medium text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
                  >
                    删除
                  </button>
                ) : (
                  <div className="inline-flex items-center gap-1 bg-rose-50/90 border border-rose-200/80 rounded-xl px-1.5 py-0.5">
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => setConfirmDelete(false)}
                      className="text-[11px] px-2 py-1 rounded-lg text-slate-600 hover:bg-white cursor-pointer"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => void handleDelete()}
                      className="text-[11px] px-2 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold cursor-pointer disabled:opacity-50"
                    >
                      {deleting ? '删除中…' : '确认删除'}
                    </button>
                  </div>
                )
              )}
            </>
          )}
          <button
            type="submit"
            disabled={
              saving ||
              instructionsBytes > limit ||
              needsReload ||
              (isEdit ? !anyDirty : !name.trim())
            }
            className={primaryBtn + ' ios-spring-press-subtle'}
          >
            {saving
              ? isEdit
                ? '保存中…'
                : '创建中…'
              : isEdit
              ? '保存更改'
              : '创建 Agent'}
          </button>
        </div>
      </div>

      {error && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-rose-600 bg-rose-50 border border-rose-200/80 rounded-xl px-3.5 py-2">
          <p role="alert">{error}</p>
          {isEdit && (!config || needsReload) && (
            <button
              type="button"
              onClick={() => {
                setError('');
                setRefreshConfigNonce((n) => n + 1);
              }}
              className="px-2.5 py-1 rounded-lg bg-white border border-rose-200 text-rose-600 font-medium cursor-pointer"
            >
              重新读取
            </button>
          )}
        </div>
      )}

      {/* ==================== Section 1: 基本信息 ==================== */}
      <section className={cardSection}>
        <div>
          <h4 className="text-xs font-bold text-slate-800">基本信息</h4>
          <p className="text-[11px] text-slate-400 mt-0.5">
            设置 Agent 展示名称、唯一标识与备注
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block space-y-1 text-[11px] font-medium text-slate-600">
            <span>
              Agent 名称 {!isEdit && <span className="text-rose-500">*</span>}
            </span>
            <input
              type="text"
              required={!isEdit}
              maxLength={80}
              disabled={Boolean(profile?.isDefault)}
              value={name}
              onChange={(e) => handleNameChange(e.target.value)}
              placeholder={
                isEdit && profile
                  ? formatAgentTitle({ id: profile.id, name: '', isDefault: profile.isDefault })
                  : '例如：全栈开发 Agent、代码审计专家'
              }
              className={field}
            />
          </label>
          <label className="block space-y-1 text-[11px] font-medium text-slate-600">
            <span>Agent 标识（英文 ID）</span>
            <input
              type="text"
              maxLength={64}
              disabled={isEdit}
              value={idInput}
              onChange={(e) => {
                setIdManuallyEdited(true);
                setIdInput(e.target.value.toLowerCase());
              }}
              placeholder={suggestAgentId(name, existingIds)}
              className={`${field} font-mono ${isEdit ? 'opacity-65 cursor-not-allowed bg-slate-50' : ''}`}
            />
          </label>
        </div>
        <label className="block space-y-1 text-[11px] font-medium text-slate-600">
          <span>备注（可选）</span>
          <input
            type="text"
            maxLength={200}
            disabled={Boolean(profile?.isDefault)}
            value={description}
            onChange={(e) => {
              setSavedToast(false);
              setDescription(e.target.value);
            }}
            placeholder="例如：负责安全检查、接口评审与架构建议"
            className={field}
          />
        </label>
      </section>

      {/* ==================== Section 2: 补充提示词 ==================== */}
      <section className={cardSection}>
        <label className="block space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-bold text-slate-800">补充提示词</span>
            <span
              className={`text-[10.5px] font-mono ${
                instructionsBytes > limit ? 'text-rose-600 font-semibold' : 'text-slate-400'
              }`}
            >
              {instructionsBytes > limit
                ? '已超过 16 KB'
                : `${instructionsBytes.toLocaleString()} / 16,384 字节`}
            </span>
          </div>
          <span className="block text-[11px] text-slate-500">
            设定该 Agent 的角色定位、工作方式与输出要求，保存后从下一轮对话生效。
          </span>
          <textarea
            className={`${field} min-h-28 resize-y`}
            rows={5}
            spellCheck={false}
            value={effectiveInstructions}
            disabled={(isEdit && !config) || saving}
            aria-label="补充提示词"
            placeholder={
              !isEdit || config
                ? '例如：你是一名资深代码审查专家，给出结论前先核对来源，优先关注安全漏洞与边界条件。'
                : '正在读取提示词…'
            }
            onChange={(e) => {
              setSavedToast(false);
              setLocalInstructions(e.target.value);
              if (isEdit) onDraftInstructionsChange(e.target.value);
            }}
          />
        </label>
      </section>

      {/* ==================== Section 3: 专业边界与工具权限 ==================== */}
      <section className={cardSection}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h4 className="text-xs font-bold text-slate-800">专业边界与工具权限</h4>
            <p className="text-[11px] text-slate-400 mt-0.5">
              专业标签会显示在 Agent 卡片上，同时作为该 Agent 的主要职责与工具限制
            </p>
          </div>
          <span
            className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10.5px] font-medium border ${
              builtBoundary.dutyEnforcementEnabled
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200/80'
                : 'bg-slate-100/90 text-slate-500 border-slate-200/80'
            }`}
          >
            {builtBoundary.dutyEnforcementEnabled ? '职责约束已启用' : '职责约束未启用'}
          </span>
        </div>

        {/* Duty Tags Input + Quick Presets */}
        <div className="space-y-2">
          <span className="block text-[11px] font-medium text-slate-600">专业标签 / 核心职责</span>
          <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white/85 px-2.5 py-2 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-100">
            {dutyTags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 text-[11px] font-medium border border-blue-100"
              >
                <span>{tag}</span>
                <button
                  type="button"
                  onClick={() => {
                    setSavedToast(false);
                    setDutyTags((prev) => prev.filter((item) => item !== tag));
                  }}
                  className="text-blue-400 hover:text-blue-700 cursor-pointer flex items-center"
                  aria-label={`移除标签 ${tag}`}
                >
                  <span className="material-symbols-outlined text-[13px]">close</span>
                </button>
              </span>
            ))}
            <input
              type="text"
              value={tagDraft}
              onChange={(e) => setTagDraft(e.target.value)}
              onKeyDown={handleTagKeyDown}
              onBlur={() => addTags(tagDraft)}
              placeholder={dutyTags.length === 0 ? '输入标签后按回车添加（最多 8 个）' : '继续添加标签…'}
              className="flex-1 min-w-[140px] bg-transparent text-xs text-slate-800 outline-none placeholder:text-slate-400"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10.5px] text-slate-400">推荐：</span>
            {PRESET_DUTY_TAGS.map((preset) => {
              const active = dutyTags.includes(preset);
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setSavedToast(false);
                    setDutyTags((prev) =>
                      prev.includes(preset)
                        ? prev.filter((t) => t !== preset)
                        : prev.length < 8
                        ? [...prev, preset]
                        : prev
                    );
                  }}
                  className={`px-2 py-0.5 rounded-md text-[10.5px] font-medium transition-colors cursor-pointer ${
                    active
                      ? 'bg-blue-600 text-white'
                      : 'bg-slate-100/90 text-slate-600 hover:bg-slate-200/80'
                  }`}
                >
                  {preset}
                </button>
              );
            })}
          </div>
        </div>

        {/* Tool Mode Grid (4 Options) */}
        <div className="space-y-1.5 pt-1">
          <span className="block text-[11px] font-medium text-slate-600">工具权限模式</span>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {TOOL_MODE_OPTIONS.map((opt) => {
              const active = toolMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    setSavedToast(false);
                    setToolMode(opt.value);
                  }}
                  className={`text-left rounded-xl p-2.5 border transition-colors cursor-pointer ${
                    active
                      ? 'bg-blue-50/85 border-blue-300 text-blue-800'
                      : 'bg-white/75 border-slate-200/80 text-slate-700 hover:bg-white'
                  }`}
                >
                  <div className="text-xs font-semibold">{opt.label}</div>
                  <div className="text-[10px] text-slate-500 mt-0.5 leading-snug">{opt.desc}</div>
                </button>
              );
            })}
          </div>
          {toolMode === 'custom' && (
            <label className="block space-y-1 pt-1.5 text-[11px] font-medium text-slate-600">
              <span>允许的工具白名单（逗号分隔）</span>
              <input
                type="text"
                value={allowedToolsText}
                onChange={(e) => {
                  setSavedToast(false);
                  setAllowedToolsText(e.target.value);
                }}
                placeholder="例如：read, grep, find, ls, web_search"
                className={`${field} font-mono`}
              />
            </label>
          )}
        </div>

        {/* Duty Enforcement Toggle */}
        <label className="flex items-center justify-between gap-3 pt-1 cursor-pointer">
          <div>
            <span className="text-xs font-medium text-slate-700 block">启用专业职责准入拦截</span>
            <span className="text-[11px] text-slate-400 block">
              开启后，对直接请求与跨 Agent 委派统一生效，越界任务将被拦截或提示转交
            </span>
          </div>
          <div
            onClick={(e) => {
              e.preventDefault();
              setSavedToast(false);
              setDutyEnforcementEnabled((v) => !v);
            }}
            className={`liquid-toggle shrink-0 ${
              dutyEnforcementEnabled ? 'toggle-active' : 'toggle-inactive'
            }`}
          >
            <div className="liquid-toggle-knob" />
          </div>
        </label>

        {/* Advanced Boundary Controls (Collapsible, 100% identical in Create & Edit) */}
        <details className="pt-2 border-t border-slate-200/60">
          <summary className="cursor-pointer text-[11px] font-semibold text-slate-500 hover:text-slate-800 select-none">
            高级边界与运行限制（职责细则、黑名单、轮次上限、转交目标）
          </summary>
          <div className="mt-3 space-y-3">
            <label className="block space-y-1 text-[11px] font-medium text-slate-600">
              <span>专业职责概览（可选，留空自动按标签生成）</span>
              <input
                type="text"
                maxLength={200}
                value={specialtyNote}
                onChange={(e) => {
                  setSavedToast(false);
                  setSpecialtyNote(e.target.value);
                }}
                placeholder="例如：只读代码审计与安全审查 / 市场调研与竞品分析"
                className={field}
              />
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1 text-[11px] font-medium text-slate-600">
                <span>允许的邻近协作范围（每行一条）</span>
                <textarea
                  rows={2}
                  value={adjacentDutiesText}
                  onChange={(e) => {
                    setSavedToast(false);
                    setAdjacentDutiesText(e.target.value);
                  }}
                  placeholder="例如：补充测试建议&#10;梳理架构文档"
                  className={`${field} resize-y`}
                />
              </label>
              <label className="block space-y-1 text-[11px] font-medium text-slate-600">
                <span>必须转交的越界范围（每行一条）</span>
                <textarea
                  rows={2}
                  value={mustHandoffText}
                  onChange={(e) => {
                    setSavedToast(false);
                    setMustHandoffText(e.target.value);
                  }}
                  placeholder="例如：直接修改生产数据库&#10;发布线上版本"
                  className={`${field} resize-y`}
                />
              </label>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <label className="block space-y-1 text-[11px] font-medium text-slate-600">
                <span>禁用工具（逗号分隔）</span>
                <input
                  type="text"
                  value={disallowedToolsText}
                  onChange={(e) => {
                    setSavedToast(false);
                    setDisallowedToolsText(e.target.value);
                  }}
                  placeholder="例如：bash, write"
                  className={`${field} font-mono`}
                />
              </label>
              <label className="block space-y-1 text-[11px] font-medium text-slate-600">
                <span>拦截命令前缀（逗号分隔）</span>
                <input
                  type="text"
                  value={blockedCommandsText}
                  onChange={(e) => {
                    setSavedToast(false);
                    setBlockedCommandsText(e.target.value);
                  }}
                  placeholder="例如：rm -rf, git push"
                  className={`${field} font-mono`}
                />
              </label>
              <label className="block space-y-1 text-[11px] font-medium text-slate-600">
                <span>单次最大轮次（1–500）</span>
                <input
                  type="number"
                  min={1}
                  max={500}
                  value={maxTurnsText}
                  onChange={(e) => {
                    setSavedToast(false);
                    setMaxTurnsText(e.target.value);
                  }}
                  placeholder="不限"
                  className={`${field} font-mono`}
                />
              </label>
            </div>

            {otherProfiles.length > 0 && (
              <div className="space-y-1.5">
                <span className="block text-[11px] font-medium text-slate-600">
                  允许转交的目标 Agent（不选则默认不限制）
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {otherProfiles.map((target) => {
                    const checked = handoffTargets.includes(target.id);
                    return (
                      <button
                        key={target.id}
                        type="button"
                        onClick={() => {
                          setSavedToast(false);
                          setHandoffTargets((prev) =>
                            prev.includes(target.id)
                              ? prev.filter((item) => item !== target.id)
                              : [...prev, target.id]
                          );
                        }}
                        className={`px-2.5 py-1 rounded-xl text-[11px] font-medium border transition-colors cursor-pointer ${
                          checked
                            ? 'bg-blue-50 border-blue-300 text-blue-700'
                            : 'bg-white/75 border-slate-200/80 text-slate-600 hover:bg-white'
                        }`}
                      >
                        {formatAgentTitle(target)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </details>
      </section>

      {/* ==================== Section 4: 阶段协作入站授权 ==================== */}
      {isEdit ? (
        workflowSection
      ) : (
        <section className={cardSection}>
          <div className="space-y-0.5">
            <h4 className="text-xs font-bold text-slate-800">阶段协作入站授权</h4>
            <p className="text-[11px] text-slate-400">
              选择哪些本地 Agent 可以把阶段协作任务交给新建的 Agent 执行（未勾选则默认拒绝）
            </p>
          </div>
          {profiles.length === 0 ? (
            <p className="text-xs text-slate-400">暂无其他本地 Agent 可选择。</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {profiles.map((candidate) => {
                const checked = createInboundIds.includes(candidate.id);
                return (
                  <label
                    key={candidate.id}
                    className={`inline-flex items-center gap-2 rounded-xl border px-3 py-1.5 text-xs cursor-pointer transition-colors ${
                      checked
                        ? 'bg-blue-50/85 border-blue-300 text-blue-800 font-medium'
                        : 'bg-white/75 border-slate-200/80 text-slate-700 hover:bg-white'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setCreateInboundIds((prev) =>
                          prev.includes(candidate.id)
                            ? prev.filter((item) => item !== candidate.id)
                            : prev.length < WORKFLOW_ACCESS_LIMIT
                            ? [...prev, candidate.id]
                            : prev
                        )
                      }
                    />
                    <span>{formatAgentTitle(candidate)}</span>
                  </label>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* ==================== Section 5: Skills ==================== */}
      <section className={cardSection}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-bold text-slate-800">Skills</h4>
            <p className="text-[11px] text-slate-400 mt-0.5">
              {isEdit
                ? '独立管理此 Agent 可用的个人技能（开关即时生效）'
                : '创建后将自动为此 Agent 初始化独立 Skills 目录，可随时逐项启停'}
            </p>
          </div>
          {isEdit && (
            <button
              type="button"
              onClick={onManageSkills}
              className="text-xs font-semibold text-blue-600 hover:bg-blue-50 px-2.5 py-1 rounded-xl transition-colors cursor-pointer"
            >
              {isCurrent ? '打开 Skills 管理' : '切换并管理 Skills'}
            </button>
          )}
        </div>

        {isEdit ? (
          <>
            {skillsError && (
              <p role="alert" className="text-xs text-rose-600">
                {skillsError}
              </p>
            )}
            {!skills && !skillsError && <p className="text-xs text-slate-400">正在读取 Skills…</p>}
            {skills?.length === 0 && (
              <p className="text-xs text-slate-400">此 Agent 暂无已安装的个人 Skills。</p>
            )}
            {!!skills?.length && (
              <ul className="divide-y divide-slate-200/60">
                {skills.map((skill) => (
                  <li key={skill.id} className="flex min-w-0 items-center justify-between gap-4 py-2">
                    <div className="min-w-0">
                      <p className="break-words text-xs font-semibold text-slate-800">
                        {skill.name}
                      </p>
                      {skill.description && (
                        <p className="mt-0.5 break-words text-[11px] text-slate-500">
                          {skill.description}
                        </p>
                      )}
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label={skill.name}
                      aria-checked={skill.enabled}
                      disabled={pendingSkillId !== null}
                      className={`shrink-0 min-w-16 rounded-xl px-2.5 py-1 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 ${
                        skill.enabled
                          ? 'bg-blue-50 text-blue-600'
                          : 'bg-slate-100 text-slate-500'
                      }`}
                      onClick={() => void handleToggleSkill(skill)}
                    >
                      {pendingSkillId === skill.id
                        ? '更新中…'
                        : skill.enabled
                        ? '已启用'
                        : '已停用'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <div className="rounded-xl border border-dashed border-slate-200/90 bg-white/50 px-3 py-3 text-[11px] text-slate-400">
            完成创建后，即可在此处或左侧「Skills」页面为该 Agent 单独启停或安装专属技能。
          </div>
        )}
      </section>

      {/* Edit-only collapsible preview of effective config */}
      {isEdit && config && (
        <details className="liquid-glass rounded-2xl p-4 border border-white/90">
          <summary className="cursor-pointer text-xs font-bold text-slate-800">
            预览生效配置
          </summary>
          <div className="mt-3 space-y-2 text-xs text-slate-600">
            <p className="whitespace-pre-wrap break-words rounded-xl bg-white/80 border border-slate-200/70 p-3">
              {config.instructions || '暂无补充提示词。'}
            </p>
            <p className="break-words text-[11px] text-slate-500">
              已启用的个人 Skills ·{' '}
              {enabledSkills?.map((skill) => skill.name).join('、') ||
                (skills ? '无' : '暂不可用')}
            </p>
          </div>
        </details>
      )}
    </form>
  );
}
