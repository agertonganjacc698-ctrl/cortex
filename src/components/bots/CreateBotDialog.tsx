import React, { useEffect, useMemo, useState } from 'react';
import { useBotsStore } from '../../store/useBotsStore';
import { useProfileStore } from '../../store/useProfileStore';
import { useUIStore } from '../../store/useUIStore';
import { listConnections, type AgentConnection } from '../../lib/capabilities';
import { workbenchError } from '../../lib/workbench';
import { SelectMenu } from '../layout/SelectMenu';

type SourceKind = 'profile' | 'external';

const transportLabels: Record<string, string> = {
  acp: 'ACP',
  codex: 'Codex',
  'claude-code': 'Claude Code',
};

function transportLabel(transport: string) {
  return transportLabels[transport] || transport;
}

interface CreateBotDialogProps {
  open: boolean;
  onClose: () => void;
}

/**
 * Create a Bot from an existing Profile or a registered external Agent.
 *
 * Source is immutable after creation, so it is chosen here and sent as a
 * structured `source` field. The settings entry point deliberately closes this
 * dialog before opening Settings; two stacked modals would otherwise compete
 * for Escape/focus handling.
 */
export const CreateBotDialog: React.FC<CreateBotDialogProps> = ({ open, onClose }) => {
  const createBot = useBotsStore((state) => state.createBot);
  const clearError = useBotsStore((state) => state.clearError);
  const actionKey = useBotsStore((state) => state.actionKey);
  const storeError = useBotsStore((state) => state.error);
  const profiles = useProfileStore((state) => state.profiles);
  const currentProfileId = useProfileStore((state) => state.currentProfileId);

  const [sourceKind, setSourceKind] = useState<SourceKind>('profile');
  const [profileId, setProfileId] = useState('');
  const [agentId, setAgentId] = useState('');

  const [connections, setConnections] = useState<AgentConnection[]>([]);
  const [connectionsLoading, setConnectionsLoading] = useState(false);
  const [connectionsError, setConnectionsError] = useState('');
  const [connectionsReload, setConnectionsReload] = useState(0);

  const busy = actionKey === 'createBot';

  useEffect(() => {
    if (!open) return;
    const profile = useProfileStore.getState();
    setSourceKind('profile');
    setProfileId(profile.currentProfileId || profile.profiles[0]?.id || '');
    setAgentId('');
    clearError();
  }, [open, clearError]);

  // Registered external Agents are a Settings concern. Load them only while the
  // dialog is open so the create form never invents an unregistered source.
  useEffect(() => {
    if (!open || sourceKind !== 'external') return;
    const controller = new AbortController();
    setConnectionsLoading(true);
    setConnectionsError('');
    listConnections(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setConnections(Array.isArray(data.connections) ? data.connections : []);
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        setConnections([]);
        setConnectionsError(workbenchError(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setConnectionsLoading(false);
      });
    return () => controller.abort();
  }, [open, sourceKind, connectionsReload]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy) return;
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onClose]);

  const selectedProfile = profiles.find(({ id }) => id === profileId)
    ?? profiles.find(({ id }) => id === currentProfileId)
    ?? profiles[0];
  const selectedConnection = connections.find(({ id }) => id === agentId) ?? connections[0];
  const sourceSelected = sourceKind === 'profile' ? Boolean(selectedProfile) : Boolean(selectedConnection);

  const profileOptions = useMemo(
    () =>
      profiles.map((profile) => ({
        value: profile.id,
        label:
          profile.id === currentProfileId
            ? `${profile.id} · 当前 Profile`
            : profile.description
              ? `${profile.id} · ${profile.description}`
              : profile.id,
      })),
    [profiles, currentProfileId]
  );
  const connectionOptions = useMemo(
    () =>
      connections.map((connection) => {
        const name = connection.name || connection.id;
        const protocol = transportLabel(connection.transport);
        return { value: connection.id, label: name === protocol ? name : `${name} · ${protocol}` };
      }),
    [connections]
  );

  if (!open) return null;

  const goToExternalAgentSettings = () => {
    // Close first: Settings and this child dialog must never be mounted as two
    // competing modals. Bots remains the destination underneath Settings.
    onClose();
    const ui = useUIStore.getState();
    ui.setSettingsActiveTab('tab-external-agents');
    ui.setSettingsOpen(true);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const input = sourceKind === 'profile'
      ? selectedProfile && {
          title: selectedProfile.id,
          source: { kind: 'profile' as const, profileId: selectedProfile.id },
        }
      : selectedConnection && {
          title: selectedConnection.name || selectedConnection.id,
          source: { kind: 'external' as const, agentId: selectedConnection.id },
        };
    if (!input) return;
    if (await createBot(input)) onClose();
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-bot-dialog-title"
      className="fixed inset-0 z-[160] flex items-center justify-center p-4 font-body select-none"
    >
      <div
        className="absolute inset-0 bg-slate-900/30 backdrop-blur-sm"
        onClick={() => {
          if (!busy) onClose();
        }}
      />
      <form
        data-bots-modal-child-dialog="true"
        onSubmit={(event) => void submit(event)}
        className="relative z-10 w-[560px] max-w-full max-h-full overflow-y-auto no-scrollbar rounded-3xl bg-white/95 border border-white shadow-2xl"
      >
        <header className="px-5 py-3.5 border-b border-slate-200/70 flex items-center gap-2 sticky top-0 bg-white/95 backdrop-blur z-10">
          <span className="material-symbols-outlined text-[19px] text-blue-600">
            smart_toy
          </span>
          <h3 id="create-bot-dialog-title" className="flex-1 text-sm font-semibold text-slate-900">新建 Bot</h3>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="w-7 h-7 rounded-full hover:bg-slate-100 text-slate-500 flex items-center justify-center disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
            title="关闭"
            aria-label="关闭新建 Bot"
          >
            <span className="material-symbols-outlined text-[16px]">close</span>
          </button>
        </header>

        <div className="px-5 py-4 space-y-3.5">
          <fieldset>
            <legend className="block text-[10px] font-semibold text-slate-500 mb-1">
              Bot 来源 <span className="text-rose-500">*</span>
            </legend>
            <div className="grid grid-cols-2 gap-2">
              <label
                className={`flex items-start gap-2 rounded-xl border px-3 py-2.5 cursor-pointer transition-colors focus-within:ring-2 focus-within:ring-blue-500/30 ${
                  sourceKind === 'profile'
                    ? 'border-blue-300 bg-blue-50/80'
                    : 'border-slate-200 bg-white/70 hover:bg-white'
                }`}
              >
                <input
                  type="radio"
                  name="bot-source-kind"
                  value="profile"
                  checked={sourceKind === 'profile'}
                  onChange={() => setSourceKind('profile')}
                  className="sr-only"
                />
                <span className="material-symbols-outlined text-[17px] text-blue-600 shrink-0">
                  account_circle
                </span>
                <span className="min-w-0">
                  <span className="block text-[11px] font-semibold text-slate-700">
                    Profile
                  </span>
                  <span className="block text-[9px] leading-relaxed text-slate-400">
                    继承模型、系统提示词和 Skills
                  </span>
                </span>
              </label>
              <label
                className={`flex items-start gap-2 rounded-xl border px-3 py-2.5 cursor-pointer transition-colors focus-within:ring-2 focus-within:ring-blue-500/30 ${
                  sourceKind === 'external'
                    ? 'border-violet-300 bg-violet-50/80'
                    : 'border-slate-200 bg-white/70 hover:bg-white'
                }`}
              >
                <input
                  type="radio"
                  name="bot-source-kind"
                  value="external"
                  checked={sourceKind === 'external'}
                  onChange={() => setSourceKind('external')}
                  className="sr-only"
                />
                <span className="material-symbols-outlined text-[17px] text-violet-600 shrink-0">
                  hub
                </span>
                <span className="min-w-0">
                  <span className="block text-[11px] font-semibold text-slate-700">
                    外部 Agent
                  </span>
                  <span className="block text-[9px] leading-relaxed text-slate-400">
                    使用设置中登记的本机 Agent 连接
                  </span>
                </span>
              </label>
            </div>
          </fieldset>

          {sourceKind === 'profile' ? (
            <div>
              <label className="block text-[10px] font-semibold text-slate-500 mb-1">
                Profile <span className="text-rose-500">*</span>
              </label>
              {profileOptions.length > 0 ? (
                <SelectMenu
                  value={selectedProfile?.id || ''}
                  options={profileOptions}
                  onChange={setProfileId}
                  ariaLabel="选择 Bot 来源 Profile"
                  placeholder="选择 Profile"
                />
              ) : (
                <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[10px] leading-relaxed text-amber-700">
                  当前没有可选 Profile。请先在「Profile 管理」中创建 Profile。
                </p>
              )}
              {selectedProfile?.model && <p className="mt-1.5 text-xs text-slate-600">模型 · {selectedProfile.model}</p>}
            </div>
          ) : (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700">外部 Agent</span>
                <button type="button" className="text-xs font-medium text-blue-700 hover:underline" onClick={goToExternalAgentSettings}>
                  扫描或管理连接
                </button>
              </div>
              {connectionsLoading && connections.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-white/70 px-3 py-2 text-[10px] text-slate-500 flex items-center gap-1.5">
                  <span className="material-symbols-outlined text-[14px] animate-spin">
                    progress_activity
                  </span>
                  正在读取已登记连接…
                </div>
              ) : connections.length > 0 ? (
                <SelectMenu
                  value={selectedConnection?.id || ''}
                  options={connectionOptions}
                  onChange={setAgentId}
                  ariaLabel="选择已登记的外部 Agent"
                  placeholder="选择外部 Agent"
                />
              ) : (
                <div className="rounded-xl border border-amber-200 bg-amber-50/90 px-3 py-2.5 space-y-2">
                  <p className="text-[10px] leading-relaxed text-amber-800">
                    {connectionsError
                      ? `读取外部 Agent 失败：${connectionsError}`
                      : '还没有已登记的外部 Agent。请先在设置中添加并测试连接。'}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {connectionsError && (
                      <button
                        type="button"
                        onClick={() => setConnectionsReload((value) => value + 1)}
                        disabled={busy || connectionsLoading}
                        className="px-2 py-1 rounded-lg text-amber-700 text-[9px] font-semibold hover:bg-amber-100 disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/30"
                      >
                        重试
                      </button>
                    )}
                  </div>
                </div>
              )}
              {connections.length > 0 && connectionsError && (
                <p className="mt-1 text-[9px] text-rose-600 break-words">
                  刷新连接失败：{connectionsError}
                </p>
              )}
            </div>
          )}

          {sourceSelected && (
            <p className="text-xs text-slate-600">
              Bot 会有独立的会话。名称和角色可在「Bot 管理」中调整。
            </p>
          )}

          {storeError && (
            <div
              role="alert"
              className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[10px] text-rose-700 whitespace-pre-wrap break-words"
            >
              {storeError}
            </div>
          )}
        </div>

        <footer className="px-5 py-3 border-t border-slate-200/70 flex items-center justify-end gap-2 sticky bottom-0 bg-white/95 backdrop-blur">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="px-3.5 py-1.5 rounded-xl text-[10px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={busy || !sourceSelected}
            className="px-4 py-1.5 rounded-xl text-[10px] font-semibold bg-blue-600 hover:bg-blue-500 text-white shadow-sm disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/30"
          >
            {busy ? '创建中…' : '创建 Bot'}
          </button>
        </footer>
      </form>
    </div>
  );
};

export default CreateBotDialog;
