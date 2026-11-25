import { invoke, isTauri } from '@tauri-apps/api/core';

export type CoreStartup =
  | { state: 'ready' }
  | { state: 'waiting' | 'legacy' | 'blocked'; message: string };

export function isDesktopCoreUrl(url: string): boolean {
  if (!isTauri()) return false;
  try {
    const parsed = new URL(url);
    return ['localhost', '127.0.0.1'].includes(parsed.hostname) && parsed.port === '8765' &&
      ['ws:', 'http:'].includes(parsed.protocol);
  } catch {
    return false;
  }
}

let check: Promise<CoreStartup> | null = null;
let readyUntil = 0;

export async function ensureDesktopCore(options: { refresh?: boolean; confirmLegacyRestart?: boolean } = {}): Promise<CoreStartup> {
  if (!isTauri()) return { state: 'ready' };
  if (options.confirmLegacyRestart && check) await check;
  if (check) return check;
  if (!options.refresh && !options.confirmLegacyRestart && Date.now() < readyUntil) return { state: 'ready' };
  readyUntil = 0;
  check = invoke<CoreStartup>('start_cortex_core', { confirmLegacyRestart: options.confirmLegacyRestart ?? false })
    .then((result) => {
      if (result.state === 'ready') readyUntil = Date.now() + 10_000;
      return result;
    })
    .catch((error): CoreStartup => ({ state: 'blocked', message: typeof error === 'string' ? error : '无法启动 Cortex Core。' }))
    .finally(() => { check = null; });
  return check;
}
