import { coreFetch } from '../../lib/coreAuth';
import { useMemo, useState } from 'react';
import { useSettingsStore } from '../../store/useSettingsStore';
import { useSubagentStore } from '../../store/useSubagentStore';
import { WORKBENCH_BASE, workbenchError, workbenchJson, type WorkbenchContext, type WorkbenchScope } from '../../lib/workbench';
import type { Message, MessageArtifact } from '../../types';
import { BrowserCaptures } from './WorkspaceBrowser';
import { workbenchIcon as icon } from './WorkbenchLauncher';
import { StagedWorkflowStatus } from './StagedWorkflowStatus';

const buttonClass = 'rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800 focus-visible:outline-blue-500';
const rowClass = 'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-slate-700 hover:bg-white focus-visible:outline-blue-500';
const sectionClass = 'space-y-2 border-t border-slate-200/70 py-3 first:border-t-0';
const headingClass = 'text-xs font-semibold text-slate-800';

export async function revealWorkspacePath(path: string) {
  const response = await coreFetch(`${WORKBENCH_BASE}/api/open-finder`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }),
  });
  await workbenchJson(response, '无法打开目录');
}

export function WorkbenchActivity({ scope: options, context, messages, active, refresh, onArtifact, onDiff }: {
  scope: WorkbenchScope; context: WorkbenchContext; messages: Message[]; active: boolean; refresh: () => void;
  onArtifact: (artifact: MessageArtifact) => void; onDiff: (path: string) => void;
}) {
  const root = context.rootDir;
  const { profileId, sessionId, projectId } = options;
  const [more, setMore] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [rootFeedback, setRootFeedback] = useState('');
  const [progressError, setProgressError] = useState('');
  const memoryEnabled = useSettingsStore((state) => state.projectMemoryEnabled);
  const { agents, scopeKey: agentScope, selectedId, setSelectedId } = useSubagentStore();
  const selectedAgent = agentScope === JSON.stringify([profileId, sessionId])
    ? agents.find((agent) => agent.id === selectedId) : undefined;
  const artifacts = useMemo(() => {
    const items = new Map<string, MessageArtifact>();
    for (const message of messages) {
      for (const artifact of message.artifacts || []) {
        if (artifact.imageId || artifact.rootDir === root) {
          items.delete(artifact.path);
          items.set(artifact.path, artifact);
        }
      }
    }
    return Array.from(items.values()).reverse();
  }, [messages, root]);
  const artifactCount = more ? artifacts.length : 6;

  async function openFolder(path: string) {
    try { await revealWorkspacePath(path); setRootFeedback(''); }
    catch (reason) { setRootFeedback(workbenchError(reason)); }
  }
  async function clearProgress() {
    const query = new URLSearchParams({ workspace: root, profile: profileId, projectId: projectId || '' });
    try {
      await workbenchJson(await coreFetch(`${WORKBENCH_BASE}/api/project/memory?${query}`, { method: 'DELETE' }), '无法清空当前项目的进度');
      setProgressError('');
      refresh();
    } catch (reason) { setProgressError(workbenchError(reason)); }
  }
  if (selectedAgent) return (
    <section className={sectionClass + ' px-3'} aria-label="子 Agent 任务">
      <div className="flex items-center justify-between">
        <h2 className={headingClass}>子 Agent 任务</h2>
        <button type="button" title="关闭" className={buttonClass} onClick={() => setSelectedId(null)}>{icon('close')}</button>
      </div>
      <p className="whitespace-pre-wrap text-xs text-slate-700">{selectedAgent.task}</p>
      {selectedAgent.note && <p className="whitespace-pre-wrap text-xs text-slate-600">{selectedAgent.note}</p>}
    </section>
  );
  return <div className="px-3">
    <section className={sectionClass}>
      <h2 className={headingClass}>本对话产物</h2>
      {artifacts.slice(0, artifactCount).map((artifact) => (
        <button key={artifact.path} type="button" className={rowClass} title={artifact.path}
          onClick={() => onArtifact(artifact)}>
          {icon(artifact.type === 'image' ? 'image' : 'description')}<span className="truncate">{artifact.name}</span>
        </button>
      ))}
      {!artifacts.length && <p className="text-xs text-slate-600">这条对话还没有生成文件。</p>}
      {artifacts.length > 6 && (
        <button type="button" className="text-xs text-blue-700 hover:underline" onClick={() => setMore(!more)}>
          {more ? '收起' : `再显示 ${artifacts.length - 6} 个`}
        </button>
      )}
      <BrowserCaptures key={root} {...options} active={active} />
    </section>
    <section className={sectionClass}>
      <button type="button" className={`${rowClass} justify-between px-0`} aria-expanded={changesOpen}
        disabled={!context?.modifiedCount} onClick={() => setChangesOpen(!changesOpen)}>
        <span className={headingClass}>工作树变更</span>
        <span className="text-[11px] text-slate-600">{context?.gitError || (!context?.gitAvailable ? '无 Git 仓库' : context.modifiedCount ? `${context.modifiedCount} 个文件` : '无变更')}</span>
      </button>
      {changesOpen && context?.modifiedFiles.map((path) => (
        <button type="button" key={path} className={rowClass} title={path}
          onClick={() => onDiff(path)}>
          {icon('difference')}<span className="truncate">{path}</span>
        </button>
      ))}
      {changesOpen && context && context.modifiedCount > context.modifiedFiles.length &&
        <p className="text-[11px] text-slate-500">显示前 {context.modifiedFiles.length} 个文件</p>}
    </section>
    <section className={sectionClass}>
      <div className="flex items-center justify-between gap-2">
        <h2 className={headingClass}>项目进度</h2>
        {context?.progress && (
          <button type="button" title="清空当前项目进度" className={buttonClass} onClick={() => void clearProgress()}>
            {icon('delete')}
          </button>
        )}
      </div>
      <p className="max-h-52 overflow-auto whitespace-pre-wrap break-words text-xs leading-relaxed text-slate-600 select-text">
        {context?.progress || (memoryEnabled ? '这个工作区还没有进度记录。' : '项目进度记录在设置中处于关闭状态。')}
      </p>
      {progressError && <p role="status" className="text-xs text-slate-600">{progressError}</p>}
    </section>
    <StagedWorkflowStatus profileId={profileId} sessionId={sessionId} projectId={projectId}
      rootDir={context.rootDir} active={active} />
    <section className={sectionClass}>
      <button type="button" className={rowClass} title={root} onClick={() => void openFolder(root)}>
        {icon('folder_open')}<span className="truncate">{root}</span>
      </button>
      {rootFeedback && <p role="status" className="text-xs text-slate-600">{rootFeedback}</p>}
    </section>
  </div>;
}
