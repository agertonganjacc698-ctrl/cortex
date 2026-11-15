import React, { useState, useEffect } from 'react';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { useChatStore } from '../../store/useChatStore';
import { useUIStore } from '../../store/useUIStore';

type DetailTarget = { kind: 'file' | 'diff'; path: string; name: string };

const BRIDGE = 'http://127.0.0.1:8765';

export const RightArtifactPanel: React.FC = () => {
  const {
    isRightPanelOpen,
    toggleRightPanel,
    projectName,
    modifiedCount,
    modifiedFiles,
    fetchWorkspaceInfo,
    artifacts,
    sources,
  } = useWorkspaceStore();
  const { setSettingsOpen, setSettingsActiveTab } = useUIStore();
  const activeSessionProjectId = useChatStore(
    (state) =>
      state.sessions.find((session) => session.id === state.activeSessionId)?.projectId
  );
  const activeProjectPath = useWorkspaceStore(
    (state) =>
      state.projects.find((project) => project.id === activeSessionProjectId)?.folderPath
  );

  const [expandedArtifacts, setExpandedArtifacts] = useState(false);
  const [showChangesList, setShowChangesList] = useState(false);
  const [detail, setDetail] = useState<DetailTarget | null>(null);
  const [detailData, setDetailData] = useState<any>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  useEffect(() => {
    fetchWorkspaceInfo(activeProjectPath);
    const interval = setInterval(() => fetchWorkspaceInfo(activeProjectPath), 10000);
    return () => clearInterval(interval);
  }, [fetchWorkspaceInfo, activeProjectPath]);

  if (!isRightPanelOpen) return null;

  const displayArtifacts = expandedArtifacts ? artifacts : artifacts.slice(0, 6);

  const getIcon = (type: string) => {
    switch (type) {
      case 'html':
        return 'description';
      case 'preview':
        return 'language';
      case 'image':
        return 'image';
      case 'code':
        return 'code';
      default:
        return 'draft';
    }
  };

  const openPath = async (target?: string) => {
    if (!target) return;
    try {
      await fetch(`${BRIDGE}/api/open-finder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: target }),
      });
    } catch {}
  };

  const loadDetail = async (target: DetailTarget) => {
    setDetail(target);
    setDetailData(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const workspaceQuery = activeProjectPath
        ? `&workspace=${encodeURIComponent(activeProjectPath)}`
        : '';
      const endpoint =
        target.kind === 'file'
          ? `${BRIDGE}/api/file?path=${encodeURIComponent(target.path)}${workspaceQuery}`
          : `${BRIDGE}/api/git/diff?path=${encodeURIComponent(target.path)}${workspaceQuery}`;
      const response = await fetch(endpoint);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '读取失败');
      setDetailData(data);
    } catch (error: any) {
      setDetailError(error?.message || '读取失败');
    } finally {
      setDetailLoading(false);
    }
  };

  const openArtifact = (artifact: (typeof artifacts)[number]) => {
    if (artifact.url) {
      window.open(artifact.url, '_blank');
      return;
    }
    if (artifact.path) {
      void loadDetail({ kind: 'file', path: artifact.path, name: artifact.name });
    }
  };

  const openChange = (file: string) => {
    void loadDetail({
      kind: 'diff',
      path: file,
      name: file.split('/').filter(Boolean).pop() || file,
    });
  };

  const openSource = (source: (typeof sources)[number]) => {
    if (source.path) {
      void openPath(source.path);
      return;
    }
    if (source.type === 'service') {
      setSettingsActiveTab('tab-general');
      setSettingsOpen(true);
    }
  };

  const closeDetail = () => {
    setDetail(null);
    setDetailData(null);
    setDetailError(null);
  };

  return (
    <aside className="w-64 h-full border-l border-slate-200/60 bg-white/45 backdrop-blur-xl flex flex-col select-none shrink-0 z-30 transition-all duration-200 text-slate-700">
      {/* Top Header - Aligned in height with TopBar (h-11) */}
      <div className="h-11 border-b border-slate-200/60 px-4 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-1.5 min-w-0">
          {detail && (
            <button
              onClick={closeDetail}
              className="w-5 h-5 rounded-md hover:bg-slate-200/60 text-slate-400 hover:text-slate-700 flex items-center justify-center shrink-0 cursor-pointer"
              title="返回列表"
            >
              <span className="material-symbols-outlined text-[15px]">arrow_back</span>
            </button>
          )}
          <span className="text-xs font-semibold text-slate-800 truncate">
            {detail ? detail.name : projectName}
          </span>
        </div>
        <div className="flex items-center gap-1 text-slate-400 shrink-0">
          <button
            onClick={() => (detail ? void loadDetail(detail) : fetchWorkspaceInfo())}
            className="w-6 h-6 rounded-md hover:bg-slate-200/60 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer ios-spring-press"
            title={detail ? '重新读取' : '刷新工作区状态'}
          >
            <span className="material-symbols-outlined text-[16px]">refresh</span>
          </button>
          <button
            onClick={toggleRightPanel}
            className="w-6 h-6 rounded-md hover:bg-slate-200/60 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer ios-spring-press"
            title="收起侧栏"
          >
            <span className="material-symbols-outlined text-[16px]">dock_to_right</span>
          </button>
        </div>
      </div>

      {detail ? (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="px-3 py-2 border-b border-slate-200/50 flex items-center gap-1.5 text-[10px] text-slate-400">
            <span className="font-mono truncate flex-1" title={detail.path}>
              {detail.path}
            </span>
            <button
              onClick={() => void navigator.clipboard?.writeText(detail.path)}
              className="w-6 h-6 rounded hover:bg-white/80 text-slate-400 hover:text-slate-700 flex items-center justify-center shrink-0"
              title="复制路径"
            >
              <span className="material-symbols-outlined text-[14px]">content_copy</span>
            </button>
            <button
              onClick={() => void openPath(detail.path)}
              className="w-6 h-6 rounded hover:bg-white/80 text-slate-400 hover:text-slate-700 flex items-center justify-center shrink-0"
              title="在 Finder 中显示"
            >
              <span className="material-symbols-outlined text-[14px]">folder_open</span>
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-auto no-scrollbar p-3">
            {detailLoading && (
              <div className="flex items-center gap-2 text-[11px] text-slate-400">
                <span className="material-symbols-outlined text-[15px] animate-spin">
                  progress_activity
                </span>
                正在读取...
              </div>
            )}
            {detailError && (
              <div className="text-[11px] text-rose-500 break-all">{detailError}</div>
            )}

            {!detailLoading && !detailError && detail.kind === 'diff' && (
              <pre className="text-[10px] leading-relaxed font-mono whitespace-pre-wrap break-all rounded-xl bg-slate-900 text-slate-200 p-3 min-h-[120px]">
                {(detailData?.diff || '').split('\n').map((line: string, index: number) => {
                  const isAdd = line.startsWith('+') && !line.startsWith('+++');
                  const isDel = line.startsWith('-') && !line.startsWith('---');
                  return (
                    <div
                      key={index}
                      className={
                        isAdd
                          ? 'text-emerald-300'
                          : isDel
                            ? 'text-rose-300'
                            : 'text-slate-300'
                      }
                    >
                      {line || ' '}
                    </div>
                  );
                })}
                {!detailData?.diff && (
                  <span className="text-slate-400">该文件没有可显示的差异</span>
                )}
              </pre>
            )}

            {!detailLoading && !detailError && detail.kind === 'file' && detailData && (
              <>
                {detailData.type === 'image' && (
                  <img
                    src={detailData.dataUrl}
                    alt={detailData.name}
                    className="w-full rounded-xl border border-slate-200 bg-white"
                  />
                )}
                {detailData.type === 'text' && (
                  <pre className="text-[10px] leading-relaxed font-mono whitespace-pre-wrap break-all rounded-xl bg-white/80 border border-slate-200 p-3 text-slate-700">
                    {detailData.content}
                  </pre>
                )}
                {detailData.type === 'binary' && (
                  <div className="text-[11px] text-slate-500 leading-relaxed">
                    该文件类型不支持内联预览（可能是二进制或超过大小限制）。
                    <button
                      onClick={() => void openPath(detail.path)}
                      className="ml-1 text-blue-600 underline"
                    >
                      用系统应用打开
                    </button>
                  </div>
                )}
                <p className="mt-2 text-[9px] text-slate-400 font-mono">
                  {(Number(detailData.size || 0) / 1024).toFixed(1)} KB
                  {detailData.truncated ? ' · 已截断显示' : ''}
                </p>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto no-scrollbar p-3 space-y-4">
          {/* Section 1: 变更 (Real Changes from Git / Workspace) */}
          <div>
            <button
              onClick={() => setShowChangesList(!showChangesList)}
              className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-xl hover:bg-white/80 text-xs font-medium text-slate-700 transition-colors cursor-pointer ios-spring-press-subtle"
            >
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-[16px] text-slate-400">
                  difference
                </span>
                <span>变更</span>
              </div>
              <span className="text-[10px] text-slate-500 font-mono">
                {modifiedCount > 0 ? `${modifiedCount} 个文件` : '工作区干净'}
              </span>
            </button>

            {showChangesList && modifiedFiles.length > 0 && (
              <div className="mt-1.5 pl-1 pr-1 py-1 space-y-0.5 max-h-48 overflow-y-auto no-scrollbar bg-white/40 rounded-lg border border-slate-100">
                {modifiedFiles.slice(0, 30).map((file) => (
                  <button
                    key={file}
                    onClick={() => openChange(file)}
                    className="w-full flex items-center gap-1.5 px-2 py-1 rounded-md text-[10px] font-mono text-slate-600 hover:bg-white hover:text-slate-900 transition-colors text-left cursor-pointer"
                    title={`查看差异：${file}`}
                  >
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" />
                    <span className="truncate">{file}</span>
                  </button>
                ))}
                {modifiedFiles.length > 30 && (
                  <span className="text-[9px] text-slate-400 pl-3">
                    +{modifiedFiles.length - 30} 更多文件
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="h-[1px] bg-slate-200/60 mx-1" />

          {/* Section 2: 输出内容 (Outputs / Artifacts) */}
          <div>
            <div className="flex items-center justify-between px-2.5 mb-1.5 text-xs font-semibold text-slate-500">
              <span>输出内容</span>
            </div>

            <div className="space-y-0.5">
              {displayArtifacts.map((art) => (
                <div
                  key={art.id}
                  onClick={() => openArtifact(art)}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-xl hover:bg-white text-xs cursor-pointer text-slate-600 hover:text-slate-900 transition-colors group ios-spring-press-subtle"
                  title={art.path || art.url || art.name}
                >
                  <span className="material-symbols-outlined text-[16px] text-slate-400 group-hover:text-blue-600 transition-colors shrink-0">
                    {getIcon(art.type)}
                  </span>
                  <span className="truncate flex-1 font-medium text-[11px]">{art.name}</span>
                  {art.type === 'preview' && (
                    <span className="text-[9px] px-1 py-0.2 rounded bg-blue-50 text-blue-600 font-medium border border-blue-100/80">
                      Live
                    </span>
                  )}
                </div>
              ))}
              {artifacts.length === 0 && (
                <p className="px-2.5 py-2 text-[10px] text-slate-400">
                  工作区还没有可预览的文件
                </p>
              )}

              {artifacts.length > 6 && (
                <button
                  onClick={() => setExpandedArtifacts(!expandedArtifacts)}
                  className="w-full text-left px-2.5 py-1 text-[11px] text-slate-400 hover:text-blue-600 transition-colors font-medium mt-1 cursor-pointer"
                >
                  {expandedArtifacts ? '收起列表' : `再显示 ${artifacts.length - 6} 个`}
                </button>
              )}
            </div>
          </div>

          <div className="h-[1px] bg-slate-200/60 mx-1" />

          {/* Section 3: 来源 (Sources & Context) */}
          <div>
            <div className="flex items-center justify-between px-2.5 mb-1.5 text-xs font-semibold text-slate-500">
              <span>来源</span>
            </div>

            <div className="space-y-0.5">
              {sources.map((src) => (
                <div
                  key={src.id}
                  onClick={() => openSource(src)}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-xl hover:bg-white text-xs text-slate-600 hover:text-slate-900 transition-colors group cursor-pointer"
                  title={src.path || src.title}
                >
                  <span className="material-symbols-outlined text-[15px] text-slate-400 group-hover:text-slate-700 shrink-0">
                    {src.type === 'service' ? 'dns' : 'folder_open'}
                  </span>
                  <span className="truncate flex-1 font-mono text-[10px] text-slate-500 group-hover:text-slate-800">
                    {src.title}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};

export default RightArtifactPanel;
