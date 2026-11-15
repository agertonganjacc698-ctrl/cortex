import React, { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';

interface ThinkingBlockProps {
  content: string;
  isFinished: boolean;
  durationMs?: number;
}

export const ThinkingBlock: React.FC<ThinkingBlockProps> = ({
  content,
  isFinished,
  durationMs,
}) => {
  const [isExpanded, setIsExpanded] = useState(true);

  if (!content) return null;

  return (
    <div className="mb-3 rounded-2xl liquid-glass-subtle border border-white/60 overflow-hidden shadow-sm transition-all text-xs">
      <button
        onClick={() => setIsExpanded(!isExpanded)}
        className="w-full px-3.5 py-2 flex items-center justify-between text-slate-500 hover:text-slate-800 hover:bg-white/40 transition-colors cursor-pointer ios-spring-press-subtle"
      >
        <div className="flex items-center gap-2 font-medium">
          <span
            className={`material-symbols-outlined text-[16px] text-blue-500 ${
              !isFinished ? 'animate-spin' : ''
            }`}
          >
            {isFinished ? 'psychology' : 'progress_activity'}
          </span>
          <span>
            {isFinished
              ? `思考过程 ${durationMs ? `(${durationMs}ms)` : '已完成'}`
              : '正在深度思考推理...'}
          </span>
        </div>
        <span
          className={`material-symbols-outlined text-[16px] transition-transform duration-300 ${
            isExpanded ? 'rotate-180' : ''
          }`}
        >
          expand_more
        </span>
      </button>

      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ type: 'spring', damping: 26, stiffness: 320, mass: 0.8 }}
            className="px-4 py-2.5 border-t border-white/40 bg-white/20 font-mono text-[11px] text-slate-600 leading-relaxed whitespace-pre-wrap select-text"
          >
            {content}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
