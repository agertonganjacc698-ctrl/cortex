import { coreFetch } from '../../lib/coreAuth';
import React, { useEffect, useRef, useState } from 'react';
import { useChatStore } from '../../store/useChatStore';
import { handleWindowDrag, handleWindowDoubleClick } from '../../lib/windowDrag';
import { useSubagentStore } from '../../store/useSubagentStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useProfileStore, DEFAULT_PROFILE_ID } from '../../store/useProfileStore';
import { useUIStore } from '../../store/useUIStore';
import { isCanonicalBotChatSession } from '../../lib/bots';
import { withProfileParam } from '../../lib/profiles';
import {
  coreHttpBase,
  type SupervisionPayload,
} from './SupervisionDrawer';

const ROLE_LABELS: Record<string, string> = {
  scout: '侦察',
  planner: '规划',
  worker: '执行',
  reviewer: '审查',
};

const TOPBAR_ACTION_BASE =
  'h-6 px-1.5 rounded-lg flex shrink-0 items-center gap-1 whitespace-nowrap text-[10px] font-semibold border transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40';

export const TopBar: React.FC = () => {
  const activeSessionTitle = useChatStore(
    (state) =>
      state.sessions.find((session) => session.id === state.activeSessionId)?.title
  );
  const { agents, refresh, setSelectedId } = useSubagentStore();
  const activeSessionId = useChatStore((state) => state.activeSessionId);
  const { setRightPanelOpen } = useWorkspaceStore();
  const currentProfileId =
    useProfileStore((state) => state.currentProfileId) || DEFAULT_PROFILE_ID;
  const profiles = useProfileStore((state) => state.profiles);
  const isTasksOpen = useUIStore((state) => state.isTasksOpen);
  const isKanbanOpen = useUIStore((state) => state.isKanbanOpen);
  const setTasksOpen = useUIStore((state) => state.setTasksOpen);
  const openKanbanView = useUIStore((state) => state.openKanbanView);
  // Bot identity is an exact id match, never the mutable session title.
  const activeSessionIsBotChat = isCanonicalBotChatSession(
    activeSessionId,
    currentProfileId
  );
  const [expanded, setExpanded] = useState(false);
  const [supervisionData, setSupervisionData] = useState<SupervisionPayload | null>(null);
  const queueContainerRef = useRef<HTMLDivElement>(null);

  const loadSupervision = React.useCallback(async () => {
    const profileSnapshot = currentProfileId;
    try {
      const res = await coreFetch(
        `${coreHttpBase()}${withProfileParam('/api/supervision', profileSnapshot)}`,
        { cache: 'no-store' }
      );
      if (!res.ok) return;
      const payload = (await res.json()) as SupervisionPayload;
      if (useProfileStore.getState().currentProfileId === profileSnapshot) {
        setSupervisionData(payload);
      }
    } catch {
      // Quietly ignore when Core bridge is restarting.
    }
  }, [currentProfileId]);

  useEffect(() => {
    void loadSupervision();
    const timer = setInterval(() => {
      void loadSupervision();
    }, 10_000);
    return () => clearInterval(timer);
  }, [loadSupervision]);

  const pendingSupervisionCount = supervisionData?.pendingCount ?? 0;

  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (event: MouseEvent) => {
      if (
        queueContainerRef.current &&
        !queueContainerRef.current.contains(event.target as Node)
      ) {
        setExpanded(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setExpanded(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [expanded]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [refresh, activeSessionId]);

  const activeAgents = agents.filter((agent) => agent.status === 'running' || agent.status === 'queued');
  const running = activeAgents.filter((agent) => agent.status === 'running');
  const queued = activeAgents.filter((agent) => agent.status === 'queued');
  const current = running[0] || queued[0];
  const currentRoleLabel = current ? ROLE_LABELS[current.role] || current.role : '';
  const queueLabel =
    `子 Agent 队列：${activeAgents.length} 个，${running.length} 个运行中，` +
    `${queued.length} 个排队${currentRoleLabel ? `，当前 ${currentRoleLabel}` : ''}`;

  // Task board and scheduled tasks are both stored per Profile on the backend.
  // The description is the human label the rest of the UI uses for a Profile.
  const currentProfileDescription =
    profiles.find((profile) => profile.id === currentProfileId)?.description?.trim() || '';
  const profileContext =
    currentProfileDescription && currentProfileDescription !== currentProfileId
      ? `${currentProfileId} · ${currentProfileDescription}`
      : currentProfileId;
  const profileScopeLabel = `当前 Profile：${profileContext}`;

  const actionButtonClass = (active: boolean) =>
    `${TOPBAR_ACTION_BASE} ${
      active
        ? 'bg-blue-500/10 text-blue-700 border-blue-500/20'
        : 'bg-transparent text-slate-600 border-transparent hover:bg-white hover:text-slate-800 hover:border-slate-200/70'
    }`;

  return (
    <div
      data-tauri-drag-region
      onMouseDown={handleWindowDrag}
      onDoubleClick={handleWindowDoubleClick}
      className="w-full z-20 h-11 flex items-center justify-between gap-2 px-4 xl:px-6 border-b border-slate-200/60 bg-white/50 backdrop-blur-md select-none text-slate-700 shrink-0 cursor-default"
    >
      {/* Left: Session Title */}
      <div
        className="flex items-center gap-2 min-w-0 flex-1 mr-1 pointer-events-none"
        data-tauri-drag-region
      >
        <span
          className="min-w-0 truncate text-xs font-semibold text-slate-800 tracking-tight"
          title={activeSessionTitle || 'Cortex'}
        >
          {activeSessionTitle || 'Cortex'}
        </span>
        {activeSessionIsBotChat && (
          <span
            className="flex items-center gap-1 min-w-0 max-w-[45%] px-1.5 py-0.5 rounded-md bg-blue-500/10 border border-blue-500/20 text-[9px] font-semibold text-blue-700"
            title={`Bot Chat · ${currentProfileId}`}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[12px]">
              smart_toy
            </span>
            <span className="truncate">Bot · {currentProfileId}</span>
          </span>
        )}
      </div>

      {/* Right area: Profile-scoped workbench actions + live subagent queue */}
      <div
        ref={queueContainerRef}
        className="relative flex items-center gap-1.5 xl:gap-2 shrink-0 pointer-events-auto"
        data-tauri-drag-region={false}
      >
        <div
          role="group"
          aria-label={`${profileScopeLabel}的任务入口`}
          data-no-drag
          onMouseDown={(event) => event.stopPropagation()}
          className="flex items-center gap-0.5 h-7 p-0.5 shrink-0 rounded-xl border border-slate-200/70 bg-white/70 shadow-xs"
        >
          <span
            aria-hidden="true"
            className="flex items-center gap-1 h-6 px-1 min-w-0 text-slate-500"
            title={profileScopeLabel}
          >
            <span className="material-symbols-outlined text-[14px] leading-none text-blue-600">
              person
            </span>
            <span className="hidden min-[1100px]:block max-w-[72px] xl:max-w-[160px] truncate text-[10px] font-medium text-slate-600">
              {currentProfileId}
            </span>
          </span>
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-slate-200/80" />
          <button
            type="button"
            onClick={() => {
              setExpanded(false);
              openKanbanView('board');
            }}
            aria-label={`任务板（当前 Profile：${profileContext}${
              pendingSupervisionCount > 0 ? `，${pendingSupervisionCount} 项待处理` : ''
            }）`}
            aria-haspopup="dialog"
            aria-expanded={isKanbanOpen}
            title={`任务板（含任务记录与待处理） · ${profileScopeLabel}`}
            className={`${TOPBAR_ACTION_BASE} ${
              isKanbanOpen
                ? 'bg-blue-500/10 text-blue-700 border-blue-500/20'
                : pendingSupervisionCount > 0
                  ? 'bg-amber-50/90 text-amber-800 border-amber-200/80 hover:bg-amber-100/80'
                  : 'bg-transparent text-slate-600 border-transparent hover:bg-white hover:text-slate-800 hover:border-slate-200/70'
            }`}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[14px] leading-none">
              view_kanban
            </span>
            <span>任务板</span>
            {pendingSupervisionCount > 0 && (
              <span className="ml-0.5 rounded-full bg-amber-500 px-1.5 text-[9.5px] font-bold leading-4 text-white tabular-nums">
                {pendingSupervisionCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setExpanded(false);
              setTasksOpen(true);
            }}
            aria-label={`定时任务（当前 Profile：${profileContext}）`}
            aria-haspopup="dialog"
            aria-expanded={isTasksOpen}
            title={`定时任务 · ${profileScopeLabel}`}
            className={actionButtonClass(isTasksOpen)}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[14px] leading-none">
              schedule
            </span>
            <span>定时任务</span>
          </button>
        </div>

        {activeAgents.length > 0 && (
          <button
            onClick={() => setExpanded((value) => !value)}
            onMouseDown={(event) => event.stopPropagation()}
            aria-label={queueLabel}
            aria-expanded={expanded}
            aria-controls="subagent-queue-panel"
            title={queueLabel}
            className="flex items-center gap-2 px-2.5 py-1 rounded-xl bg-white/70 hover:bg-white border border-slate-200/70 text-[11px] text-slate-700 shadow-xs transition-colors cursor-pointer shrink-0"
          >
            <span className={`w-2 h-2 rounded-full ${running.length > 0 ? 'bg-blue-500 animate-pulse' : 'bg-amber-400'}`} />
            <span className="font-semibold">
              子 Agent {activeAgents.length}
            </span>
            {current && (
              <span className="hidden xl:inline text-slate-500 truncate max-w-[180px]">
                {running.length > 0 ? '运行中' : '排队中'} · {currentRoleLabel}
              </span>
            )}
            {queued.length > 0 && running.length > 0 && (
              <span className="hidden xl:inline text-[10px] text-amber-600">+{queued.length} 排队</span>
            )}
            <span aria-hidden="true" className="material-symbols-outlined text-[14px] text-slate-400">
              {expanded ? 'expand_less' : 'expand_more'}
            </span>
          </button>
        )}

        {expanded && activeAgents.length > 0 && (
          <div
            id="subagent-queue-panel"
            data-no-drag
            className="absolute top-9 right-0 w-[340px] max-h-[300px] overflow-y-auto no-scrollbar rounded-2xl bg-white/95 backdrop-blur-xl border border-slate-200 shadow-2xl p-2 z-50 ios-spring-pop-tr"
          >
            <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              任务队列
            </div>
            {activeAgents.map((agent, index) => (
              <button
                key={agent.id}
                onClick={() => {
                  setSelectedId(agent.id);
                  setRightPanelOpen(true);
                  setExpanded(false);
                }}
                className="w-full flex items-start gap-2 px-2 py-2 rounded-xl hover:bg-blue-50/70 text-left transition-colors cursor-pointer"
              >
                <span className={`mt-0.5 w-5 h-5 rounded-full flex items-center justify-center text-[9px] font-bold ${
                  agent.status === 'running' ? 'bg-blue-100 text-blue-600' : 'bg-amber-100 text-amber-700'
                }`}>
                  {index + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] font-semibold text-slate-800">
                      {ROLE_LABELS[agent.role] || agent.role}
                    </span>
                    <span className={`text-[9px] px-1.5 py-0.2 rounded-full ${
                      agent.status === 'running'
                        ? 'bg-blue-50 text-blue-600'
                        : 'bg-amber-50 text-amber-700'
                    }`}>
                      {agent.status === 'running' ? '正在执行' : '排队中'}
                    </span>
                  </div>
                  <p className="text-[10px] text-slate-500 mt-0.5 line-clamp-2">{agent.task}</p>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default TopBar;
