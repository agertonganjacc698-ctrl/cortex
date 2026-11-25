import React from 'react';
import { useUIStore } from '../../store/useUIStore';

interface SidebarRailProps {
  isPanelOpen: boolean;
  onTogglePanel: () => void;
  onOpenConversations: () => void;
}

type RailItemId = 'conversations' | 'bots';

interface RailItem {
  id: RailItemId;
  label: string;
  tooltip: string;
  icon: string;
  onClick: () => void;
}

const RAIL_BUTTON_BASE =
  'w-9 h-9 rounded-xl flex items-center justify-center border transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 focus-visible:ring-offset-2 focus-visible:ring-offset-white';

/**
 * Fixed 48px global icon rail. It stays mounted when the conversation panel
 * collapses so the top-level destinations and bottom controls remain always
 * available. Profile-scoped actions (task board, scheduled tasks) live in the
 * conversation workbench TopBar instead, next to the current Profile context.
 */
export const SidebarRail: React.FC<SidebarRailProps> = ({
  isPanelOpen,
  onTogglePanel,
  onOpenConversations,
}) => {
  const isBotsOpen = useUIStore((state) => state.isBotsOpen);
  const isSettingsOpen = useUIStore((state) => state.isSettingsOpen);
  const setBotsOpen = useUIStore((state) => state.setBotsOpen);
  const setSettingsOpen = useUIStore((state) => state.setSettingsOpen);
  const setSettingsActiveTab = useUIStore((state) => state.setSettingsActiveTab);

  // Follow the currently open global modal; otherwise the conversation
  // workspace is the active destination. Opening Conversations never selects
  // another chat. Workbench modals do not steal the rail's selected state.
  const activeItem: RailItemId | 'settings' = isBotsOpen
    ? 'bots'
    : isSettingsOpen
      ? 'settings'
      : 'conversations';

  const items: RailItem[] = [
    {
      id: 'conversations',
      label: '对话',
      tooltip: isPanelOpen ? '对话' : '展开对话',
      icon: 'forum',
      onClick: onOpenConversations,
    },
    {
      id: 'bots',
      label: 'Bots',
      tooltip: 'Bots / Bot Mode',
      icon: 'smart_toy',
      onClick: () => setBotsOpen(true),
    },
  ];

  return (
    <nav
      aria-label="Cortex 快捷导航"
      className="w-[47px] shrink-0 h-full flex flex-col items-center pt-3 pb-2"
    >
      <div className="flex flex-col items-center gap-1.5">
        {items.map((item) => {
          const isActive = activeItem === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={item.onClick}
              title={item.tooltip}
              aria-label={item.label}
              aria-current={isActive ? 'page' : undefined}
              className={`${RAIL_BUTTON_BASE} ${
                isActive
                  ? 'bg-blue-500/10 text-blue-700 border-blue-500/20 shadow-xs'
                  : 'text-slate-500 border-transparent hover:bg-white/60 hover:text-slate-800'
              }`}
            >
              <span
                aria-hidden="true"
                className="material-symbols-outlined text-[20px]"
              >
                {item.icon}
              </span>
            </button>
          );
        })}
      </div>

      <div className="mt-auto flex flex-col items-center gap-1.5 pt-2 w-full border-t border-slate-200/50">
        <button
          type="button"
          onClick={onTogglePanel}
          aria-label={isPanelOpen ? '收起对话面板' : '展开对话面板'}
          aria-expanded={isPanelOpen}
          aria-controls="sidebar-conversation-panel"
          title={isPanelOpen ? '收起对话面板' : '展开对话面板'}
          className={`${RAIL_BUTTON_BASE} text-slate-500 border-transparent hover:bg-white/60 hover:text-slate-800`}
        >
          <span
            aria-hidden="true"
            className={`material-symbols-outlined text-[20px] transition-transform duration-200 motion-reduce:transition-none ${
              isPanelOpen ? '' : 'rotate-180'
            }`}
          >
            chevron_left
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            setSettingsActiveTab('tab-general');
            setSettingsOpen(true);
          }}
          title="设置"
          aria-label="设置"
          aria-current={activeItem === 'settings' ? 'page' : undefined}
          className={`${RAIL_BUTTON_BASE} ${
            activeItem === 'settings'
              ? 'bg-blue-500/10 text-blue-700 border-blue-500/20 shadow-xs'
              : 'text-slate-500 border-transparent hover:bg-white/60 hover:text-slate-800'
          }`}
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[19px]">
            settings
          </span>
        </button>
      </div>
    </nav>
  );
};

export default SidebarRail;
