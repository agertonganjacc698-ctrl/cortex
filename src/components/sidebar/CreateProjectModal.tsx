import { coreFetch } from '../../lib/coreAuth';
import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { useWorkspaceStore, DEFAULT_PROJECT_ID } from '../../store/useWorkspaceStore';

interface CreateProjectModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreateProject: (
    name: string,
    folderPath?: string,
    memoryMode?: string,
    folderKind?: 'code' | 'work'
  ) => void;
}

export const CreateProjectModal: React.FC<CreateProjectModalProps> = ({
  isOpen,
  onClose,
  onCreateProject,
}) => {
  const [projectName, setProjectName] = useState('');
  const [selectedFolder, setSelectedFolder] = useState<string>('');
  const [showAddMenu, setShowAddMenu] = useState(false);
  const workspaceFolder = useWorkspaceStore(
    (state) => state.projects.find((project) => project.id === DEFAULT_PROJECT_ID)?.folderPath || ''
  );
  const workspaceName = useWorkspaceStore((state) => state.projectName);

  React.useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handlePickLocalFolder = async () => {
    setShowAddMenu(false);
    try {
      const response = await coreFetch('http://127.0.0.1:8765/api/pick-folder', { method: 'POST' });
      const data = await response.json();
      if (data.path) {
        setSelectedFolder(data.path);
        if (!projectName.trim()) {
          setProjectName(data.path.split('/').filter(Boolean).pop() || '新建项目');
        }
      }
    } catch {}
  };

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const finalName = projectName.trim() || '新项目';
    let folderPath = selectedFolder || undefined;
    if (!folderPath) {
      // No folder picked: ask the bridge to create a dedicated folder on the
      // Desktop so the project never falls back to the cortex workspace.
      try {
        const res = await coreFetch('http://127.0.0.1:8765/api/projects/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: finalName }),
        });
        const data = await res.json();
        if (res.ok && data.path) {
          folderPath = data.path;
          setSelectedFolder(data.path);
        }
      } catch {}
    }
    // Codex-style split: is this folder a code project or a plain work folder?
    let folderKind: 'code' | 'work' | undefined;
    if (folderPath) {
      try {
        const res = await coreFetch('http://127.0.0.1:8765/api/folder/kind', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: folderPath }),
        });
        const data = await res.json();
        if (res.ok && data.kind) folderKind = data.kind;
      } catch {}
    }
    onCreateProject(finalName, folderPath, undefined, folderKind);
    setProjectName('');
    setSelectedFolder('');
    onClose();
  };

  return createPortal(
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-[999] flex items-center justify-center p-4 bg-black/45 backdrop-blur-xs select-none font-body animate-in fade-in duration-150"
    >
      {/* Dialog Card strictly centered in window (media_1794683812684_22254039.png) */}
      <div className="w-[min(480px,92vw)] bg-white rounded-3xl p-6 shadow-2xl border border-slate-200/90 ios-modal-spring text-slate-800 relative z-[1000]">
        {/* Title Bar */}
        <div className="flex items-center justify-between pb-3">
          <h3 className="text-base font-bold text-slate-900 tracking-tight">创建项目</h3>
          <button
            onClick={onClose}
            className="w-7 h-7 rounded-full hover:bg-slate-100 text-slate-400 hover:text-slate-700 flex items-center justify-center transition-colors cursor-pointer ios-spring-press"
            title="关闭"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Section 1: 项目名称 */}
          <div>
            <label className="text-xs font-semibold text-slate-800 mb-1.5 block">项目名称</label>
            <div className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border border-blue-500 bg-white ring-2 ring-blue-500/10 transition-all">
              <span className="material-symbols-outlined text-[18px] text-slate-600">folder</span>
              <input
                type="text"
                autoFocus
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="哥本哈根之旅"
                className="w-full text-xs text-slate-800 placeholder-slate-400 outline-none bg-transparent font-medium"
              />
            </div>
          </div>

          {/* Section 2: 源文件夹 */}
          <div>
            <label className="text-xs font-semibold text-slate-800 mb-1.5 block">源文件夹</label>
            <div className="border border-slate-200 rounded-2xl p-5 bg-[#fafafa]/80 flex flex-col items-center justify-center gap-2.5 text-center min-h-[110px]">
              {selectedFolder ? (
                <div className="flex items-center justify-between w-full px-3 py-2 rounded-xl bg-white border border-slate-200 shadow-2xs">
                  <div className="flex items-center gap-2 truncate">
                    <span className="material-symbols-outlined text-blue-600 text-[18px]">
                      folder_open
                    </span>
                    <span className="text-xs font-medium text-slate-800 truncate">
                      {selectedFolder}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedFolder('')}
                    className="text-slate-400 hover:text-red-500 p-0.5 cursor-pointer transition-colors"
                    title="移除文件夹"
                  >
                    <span className="material-symbols-outlined text-[16px]">close</span>
                  </button>
                </div>
              ) : (
                <>
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setShowAddMenu(!showAddMenu)}
                      className="flex items-center gap-1 text-xs font-medium text-slate-700 hover:text-slate-900 transition-colors cursor-pointer"
                    >
                      <span>在此电脑上添加文件夹</span>
                      <span className="material-symbols-outlined text-[14px] text-slate-400">
                        keyboard_arrow_down
                      </span>
                    </button>

                    {showAddMenu && (
                      <div className="absolute top-6 left-1/2 -translate-x-1/2 w-48 bg-white rounded-xl p-1 shadow-lg border border-slate-200 z-10 text-left ios-spring-pop-top">
                        <button
                          type="button"
                          onClick={handlePickLocalFolder}
                          className="w-full px-2.5 py-1.5 rounded-lg text-xs hover:bg-slate-50 text-slate-700 flex items-center gap-2 cursor-pointer"
                        >
                          <span className="material-symbols-outlined text-[15px] text-blue-600">
                            upload_file
                          </span>
                          <span>浏览本地文件夹...</span>
                        </button>
                        <button
                          type="button"
                          disabled={!workspaceFolder}
                          onClick={() => {
                            setSelectedFolder(workspaceFolder);
                            if (!projectName.trim()) setProjectName(workspaceName || '新项目');
                            setShowAddMenu(false);
                          }}
                          className="w-full px-2.5 py-1.5 rounded-lg text-xs hover:bg-slate-50 text-slate-700 flex items-center gap-2 cursor-pointer disabled:opacity-40"
                        >
                          <span className="material-symbols-outlined text-[15px] text-slate-500">
                            home
                          </span>
                          <span>当前工作区 ({workspaceName || 'cortex'})</span>
                        </button>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={handlePickLocalFolder}
                    className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-full border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 shadow-2xs transition-all cursor-pointer active:scale-95"
                  >
                    <span className="material-symbols-outlined text-[15px]">create_new_folder</span>
                    <span>添加</span>
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Section 3: Callout / Tip Banner */}
          <div className="bg-[#f4f4f5] rounded-2xl p-3.5 flex items-start gap-2.5 text-slate-600 text-xs leading-relaxed">
            <span className="material-symbols-outlined text-[18px] text-slate-500 shrink-0 mt-0.5">
              lightbulb
            </span>
            <span className="text-[11px] text-slate-600">
              项目用于把会话分组，并可关联一个本地文件夹用于在 Finder 中定位。
            </span>
          </div>

          {/* Section 4: Footer Bar */}
          <div className="flex items-center justify-between pt-2">
            {/* Create Project Button */}
            <button
              type="submit"
              disabled={!projectName.trim()}
              className={`px-4 py-2 rounded-full text-xs font-semibold transition-all shadow-xs cursor-pointer ${
                projectName.trim()
                  ? 'bg-[#18181b] hover:bg-black text-white ios-spring-press'
                  : 'bg-[#e4e4e7] text-slate-400 cursor-not-allowed shadow-none'
              }`}
            >
              创建项目
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};

export default CreateProjectModal;
