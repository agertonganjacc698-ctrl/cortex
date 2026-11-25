import { coreFetch } from '../../lib/coreAuth';
import { useEffect, useState } from 'react';
import { WORKBENCH_HEADERS, workbenchError } from '../../lib/workbench';

export function GeneratedImageView({ src, label }: { src: string; label: string }) {
  const [state, setState] = useState<{ src: string; blob?: string; error?: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    coreFetch(src, { headers: WORKBENCH_HEADERS, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok || !response.headers.get('Content-Type')?.startsWith('image/')) throw new Error('无法读取这张图片');
        const content = await response.blob();
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(content);
        setState({ src, blob: url });
      })
      .catch((error) => {
        if (!controller.signal.aborted) setState({ src, error: workbenchError(error) });
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [src]);
  if (state?.src !== src) return <p role="status" className="text-xs text-slate-600">正在加载图片…</p>;
  if (state.error) return <p role="alert" className="text-xs text-rose-700">{state.error}</p>;
  return <figure className="w-fit max-w-full space-y-1">
    <img src={state.blob} alt={label} className="max-h-[440px] max-w-full rounded-lg object-contain" />
    <a href={state.blob} download className="text-xs font-medium text-blue-700 hover:underline">保存图片</a>
  </figure>;
}
