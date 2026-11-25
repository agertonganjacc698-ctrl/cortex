import React from 'react';

interface AppErrorBoundaryProps {
  children: React.ReactNode;
  title?: string;
  compact?: boolean;
}

interface AppErrorBoundaryState {
  error: Error | null;
}

/**
 * Keeps a render error in one panel from blanking the whole desktop app.
 * Async/event-handler errors still need their own handling.
 */
export class AppErrorBoundary extends React.Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  constructor(props: AppErrorBoundaryProps) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[Cortex UI] 渲染错误:', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const { compact = false, title = '界面渲染出错' } = this.props;
    if (compact) {
      return (
        <div className="my-2 rounded-2xl border border-rose-200 bg-rose-50/80 px-3.5 py-2.5 text-xs text-rose-700">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[16px]">error</span>
            <span className="font-semibold">{title}</span>
          </div>
          <p className="mt-1 text-[10px] leading-relaxed break-words text-rose-600">
            {error.message || '未知错误'}
          </p>
          <div className="mt-2 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="px-2.5 py-1 rounded-lg bg-white border border-rose-200 text-rose-600 text-[10px] font-semibold"
            >
              重试
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-2.5 py-1 rounded-lg bg-rose-600 text-white text-[10px] font-semibold"
            >
              重新加载
            </button>
          </div>
        </div>
      );
    }

    return (
      <div className="fixed inset-0 z-[140] flex items-center justify-center bg-[#eef2f7] p-6 font-body">
        <div className="w-full max-w-lg rounded-3xl border border-rose-200 bg-white/95 p-6 shadow-2xl">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 shrink-0 rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center text-rose-600">
              <span className="material-symbols-outlined text-[22px]">error</span>
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-slate-800">{title}</h2>
              <p className="mt-1 text-[11px] leading-relaxed text-slate-500 break-words">
                {error.message || '未知错误'}
              </p>
            </div>
          </div>
          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="px-3 py-1.5 rounded-xl bg-white border border-slate-200 text-slate-600 text-xs font-semibold"
            >
              重试
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-3 py-1.5 rounded-xl bg-blue-600 text-white text-xs font-semibold"
            >
              重新加载
            </button>
          </div>
          <details className="mt-4">
            <summary className="cursor-pointer text-[10px] text-slate-400">
              错误详情
            </summary>
            <pre className="mt-1 max-h-56 overflow-auto rounded-xl bg-slate-900 p-3 text-[10px] leading-relaxed text-slate-100 whitespace-pre-wrap break-words">
              {error.stack || error.message}
            </pre>
          </details>
        </div>
      </div>
    );
  }
}

export default AppErrorBoundary;
