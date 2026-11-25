import { coreFetch } from '../../lib/coreAuth';
import { useState } from 'react';
import { WORKBENCH_BASE, workbenchError, workbenchJson } from '../../lib/workbench';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { SelectMenu } from '../layout/SelectMenu';

export function BotProjectPicker({ label, value, onChange, unboundLabel, disabled }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  unboundLabel: string;
  disabled?: boolean;
}) {
  const projects = useWorkspaceStore((state) => state.projects);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const choices = new Map<string, string>();
  for (const project of projects) {
    if (project.folderPath) choices.set(project.folderPath, project.name);
  }
  if (value && !choices.has(value)) {
    const pathKey = (directory: string) => directory.replace(/^\/private\/(?=(?:var|tmp)\/)/, '/').replace(/[\\/]+$/, '');
    const equivalent = [...choices].find(([directory]) => pathKey(directory) === pathKey(value));
    if (equivalent) choices.delete(equivalent[0]);
    choices.set(value, equivalent?.[1] || value.split(/[\\/]/).filter(Boolean).pop() || value);
  }

  async function pickFolder() {
    setPicking(true);
    setError('');
    try {
      const response = await coreFetch(WORKBENCH_BASE + '/api/pick-folder', { method: 'POST' });
      const result = await workbenchJson<{ path?: string }>(response, '无法打开项目文件夹选择器。');
      if (result.path) onChange(result.path);
    } catch (reason) {
      setError(workbenchError(reason));
    } finally {
      setPicking(false);
    }
  }

  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium text-slate-700">{label}</p>
      <div className="flex flex-wrap gap-2">
        <div className="min-w-36 flex-1">
          <SelectMenu ariaLabel={label} value={value} onChange={onChange} disabled={disabled || picking}
            options={[{ value: '', label: unboundLabel }, ...Array.from(choices, ([directory, name]) => ({ value: directory, label: name }))]} />
        </div>
        <button type="button" onClick={() => void pickFolder()} disabled={disabled || picking}
          className="rounded-lg border border-slate-200 bg-white/70 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-white disabled:opacity-45">
          {picking ? '选择中…' : '选择文件夹…'}
        </button>
      </div>
      {value && <p className="break-all text-xs text-slate-600">{value}</p>}
      {error && <p role="alert" className="text-xs text-rose-700">{error}</p>}
    </div>
  );
}
