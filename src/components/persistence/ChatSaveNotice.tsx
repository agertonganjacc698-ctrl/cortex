import { useState } from 'react';
import { useProfileStore } from '../../store/useProfileStore';
import { DEFAULT_PROFILE_ID } from '../../lib/profiles';
import { useChatSaveStatus, type SaveChannelState } from '../../lib/chatSaveStatus';
import { chatSaveRecoveryData, retryChatSave } from '../../lib/chatPersistence';

const label: Record<SaveChannelState, string> = {
  idle: '尚无确认', pending: '等待保存', saved: '已保存', failed: '保存失败',
};

export function ChatSaveNotice() {
  const profiles = useChatSaveStatus((state) => state.profiles);
  const profile = useProfileStore((state) => state.currentProfileId) || DEFAULT_PROFILE_ID;
  const [copyError, setCopyError] = useState('');
  const entries = Object.entries(profiles).filter(([, state]) => state.local === 'failed' || state.core === 'failed' || state.volatile);
  if (!entries.length) return null;
  return <div role="alert" className="mx-4 mt-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 shrink-0">
    {entries.map(([id, state]) => <div key={id} className="flex flex-wrap items-center gap-2 py-1">
      <span className="flex-1">Profile {id}：本机缓存{label[state.local]}；Core {state.core === 'saved' ? '已确认请求' : label[state.core]}。
        {(state.volatile || (state.local !== 'saved' && state.core === 'failed')) && ' 内容可能仅在内存中，关闭或刷新会丢失，请先复制。'}
        {id !== profile && ' 切换到此 Profile 后可复制或重试本机缓存。'}
      </span>
      <button type="button" className="rounded border border-amber-400 px-2 py-1" onClick={() => retryChatSave(id)}>重试</button>
      {id === profile && <button type="button" className="rounded border border-amber-400 px-2 py-1" onClick={async () => {
        try {
          const data = chatSaveRecoveryData(id);
          if (!data) throw new Error('当前没有可复制的内容');
          await navigator.clipboard.writeText(data);
          setCopyError('已复制待保存内容');
        } catch { setCopyError('复制失败，请检查剪贴板权限'); }
      }}>复制待保存内容</button>}
    </div>)}
    {copyError && <div role="status">{copyError}</div>}
  </div>;
}
