import { create } from 'zustand';
import { PipelineStep } from '../types';

interface PipelineStore {
  steps: PipelineStep[];
  isPipelineRunning: boolean;
  setStepStatus: (id: string, status: PipelineStep['status'], durationMs?: number, details?: string) => void;
  resetPipeline: () => void;
  startPipeline: () => void;
}

const initialSteps: PipelineStep[] = [
  {
    id: 'step-1',
    title: '任务解析',
    subTitle: 'Task Analysis',
    description: '意图识别与指令结构化解析',
    status: 'pending',
  },
  {
    id: 'step-2',
    title: '上下文装配',
    subTitle: 'Context Assembly',
    description: '装配系统提示、工作区上下文与工具定义',
    status: 'pending',
  },
  {
    id: 'step-3',
    title: '工具调度与执行',
    subTitle: 'Tool Execution',
    description: '调度读取、编辑与命令工具',
    status: 'pending',
  },
  {
    id: 'step-4',
    title: '流式结果生成',
    subTitle: 'Synthesis',
    description: '流式合成最终回答',
    status: 'pending',
  },
];

export const usePipelineStore = create<PipelineStore>((set) => ({
  steps: initialSteps,
  isPipelineRunning: false,

  setStepStatus: (id, status, durationMs, details) =>
    set((state) => ({
      steps: state.steps.map((s) =>
        s.id === id
          ? {
              ...s,
              status,
              ...(durationMs !== undefined ? { durationMs } : {}),
              ...(details !== undefined ? { details } : {}),
            }
          : s
      ),
    })),

  resetPipeline: () =>
    set({
      steps: initialSteps.map((s) => ({ ...s, status: 'pending', durationMs: undefined })),
      isPipelineRunning: false,
    }),

  startPipeline: () =>
    set({
      isPipelineRunning: true,
      steps: initialSteps.map((s, idx) => ({
        ...s,
        status: idx === 0 ? 'running' : 'pending',
        durationMs: undefined,
      })),
    }),
}));
