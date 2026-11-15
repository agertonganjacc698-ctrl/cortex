import React from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useUIStore } from '../../store/useUIStore';
import { usePipelineStore } from '../../store/usePipelineStore';

export const ExecutionDrawer: React.FC = () => {
  const { isDrawerOpen, setDrawerOpen } = useUIStore();
  const { steps, isPipelineRunning } = usePipelineStore();

  return (
    <AnimatePresence>
      {isDrawerOpen && (
        <>
          {/* Overlay */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setDrawerOpen(false)}
            className="fixed inset-0 bg-slate-900/15 backdrop-blur-[2px] z-[60]"
          />

          {/* Drawer Window */}
          <motion.div
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'spring', damping: 28, stiffness: 240 }}
            className="fixed top-0 right-0 w-[440px] h-full liquid-glass-extreme z-[70] border-l border-white/80 shadow-[0_0_80px_rgba(0,0,0,0.12)] flex flex-col rounded-l-[32px] overflow-hidden select-none"
          >
            {/* Header */}
            <div className="p-6 border-b border-white/50 flex justify-between items-center bg-white/20">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-blue-600 text-[20px]">
                  account_tree
                </span>
                <h2 className="text-base font-semibold text-slate-800">
                  工作详情与执行链路
                </h2>
              </div>
              <button
                onClick={() => setDrawerOpen(false)}
                className="w-8 h-8 rounded-full hover:bg-white/60 text-slate-500 hover:text-slate-800 transition-colors flex items-center justify-center cursor-pointer ios-spring-press"
              >
                <span className="material-symbols-outlined text-[18px]">close</span>
              </button>
            </div>

            {/* Content List */}
            <div className="p-6 flex-1 overflow-y-auto no-scrollbar">
              <div className="mb-5 flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">
                  系统推理管线 (System Pipeline)
                </span>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                    isPipelineRunning
                      ? 'bg-blue-100 text-blue-700 animate-pulse'
                      : 'bg-emerald-100 text-emerald-700'
                  }`}
                >
                  {isPipelineRunning ? '执行中...' : '准备就绪'}
                </span>
              </div>

              <div className="relative flex flex-col gap-0 mt-3">
                {/* Timeline Connect Line */}
                <div className="absolute left-[17px] top-4 bottom-6 w-[2px] bg-gradient-to-b from-emerald-500 via-blue-500 to-slate-200" />

                {steps.map((step, idx) => {
                  const isCompleted = step.status === 'completed';
                  const isRunning = step.status === 'running';
                  const isFailed = step.status === 'failed';

                  return (
                    <div
                      key={step.id}
                      className={`relative flex items-start gap-4 ${
                        idx !== steps.length - 1 ? 'pb-8' : ''
                      }`}
                    >
                      {/* Node Icon */}
                      <div
                        className={`relative z-10 w-9 h-9 rounded-full flex items-center justify-center border-2 border-white transition-all shadow-md ${
                          isCompleted
                            ? 'bg-emerald-500 text-white shadow-emerald-500/20'
                            : isFailed
                            ? 'bg-rose-500 text-white shadow-rose-500/20'
                            : isRunning
                            ? 'bg-blue-500 text-white shadow-blue-500/30 animate-pulse'
                            : 'bg-slate-200 text-slate-400'
                        }`}
                      >
                        {isCompleted && (
                          <span className="material-symbols-outlined text-[17px] font-bold">
                            check
                          </span>
                        )}
                        {isFailed && (
                          <span className="material-symbols-outlined text-[17px] font-bold">
                            close
                          </span>
                        )}
                        {isRunning && (
                          <span className="material-symbols-outlined text-[17px] animate-spin">
                            refresh
                          </span>
                        )}
                        {!isCompleted && !isRunning && !isFailed && (
                          <span className="material-symbols-outlined text-[16px]">
                            pending
                          </span>
                        )}
                      </div>

                      {/* Step Content */}
                      <div className="flex flex-col pt-0.5 flex-1 min-w-0">
                        <h4
                          className={`text-xs font-semibold ${
                            isRunning ? 'text-blue-600' : 'text-slate-800'
                          }`}
                        >
                          {step.title} ({step.subTitle})
                        </h4>
                        <p className="text-[11px] text-slate-500 mt-0.5 leading-relaxed">
                          {step.description}
                        </p>
                        {step.details && (
                          <span className="text-[10px] text-blue-500 mt-1 font-mono">
                            {step.details}
                          </span>
                        )}
                        {step.durationMs && (
                          <span className="text-[10px] text-slate-400 mt-0.5 font-mono">
                            耗时: {step.durationMs}ms
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
};
