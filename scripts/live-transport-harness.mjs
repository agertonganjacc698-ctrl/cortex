import fs from 'node:fs';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const repo = fileURLToPath(new URL('../', import.meta.url));
const tsExtensions = ['.ts', '.tsx', '.mts', '.cts'];

let hooksInstalled = false;

/**
 * The app sources use bundler-style extensionless imports and TypeScript type
 * imports. Node's built-in type stripping cannot resolve the former and keeps
 * the latter as runtime imports, so tests transpile the sources with the repo's
 * own TypeScript devDependency through a synchronous module hook. Nothing is
 * written to disk and no dependency is added.
 */
function installTypeScriptHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        path.extname(specifier) === '' &&
        context.parentURL?.startsWith('file:')
      ) {
        const base = path.resolve(
          path.dirname(fileURLToPath(context.parentURL)),
          specifier
        );
        for (const candidate of [
          ...tsExtensions.map((ext) => base + ext),
          ...tsExtensions.map((ext) => path.join(base, 'index' + ext)),
        ]) {
          if (fs.existsSync(candidate)) {
            return { url: pathToFileURL(candidate).href, shortCircuit: true };
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith('file:') && /\.(ts|tsx|mts|cts)$/.test(url)) {
        const filename = fileURLToPath(url);
        let source = fs.readFileSync(filename, 'utf8');
        // Match Vite's compile-time dev value while executing the real auth module.
        if (filename.endsWith('/src/lib/coreAuth.ts')) source = source.replaceAll('import.meta.env.DEV', 'true');
        const output = ts.transpileModule(source, {
          fileName: filename,
          compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
            esModuleInterop: true,
            isolatedModules: true,
            sourceMap: false,
          },
        }).outputText;
        return { format: 'module', source: output, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

export class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];
  static autoAuthenticate = true;

  static reset() {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoAuthenticate = true;
  }

  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.closeCalls = 0;
    this.closeDelivered = false;
    this.sendHook = null;
    FakeWebSocket.instances.push(this);
  }

  send(raw) {
    const frame = JSON.parse(raw);
    if (this.sendHook) this.sendHook(frame, this);
    this.sent.push(frame);
    if (frame.type === 'auth' && FakeWebSocket.autoAuthenticate) {
      queueMicrotask(() => { if (this.readyState === FakeWebSocket.OPEN) this.message({ type: 'auth_ok' }); });
    }
  }

  close() {
    if (this.readyState === FakeWebSocket.CLOSED && this.closeDelivered) return;
    this.closeCalls += 1;
    this.readyState = FakeWebSocket.CLOSED;
    if (!this.closeDelivered) {
      this.closeDelivered = true;
      queueMicrotask(() => this.onclose?.({ type: 'close' }));
    }
  }

  /** Simulates the transport opening. */
  open() {
    if (this.readyState !== FakeWebSocket.CONNECTING) return;
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.({ type: 'open' });
  }

  /** Re-delivers an open callback that was queued by an older connection. */
  emitOpen() {
    this.onopen?.({ type: 'open' });
  }

  /** Re-delivers a close callback without changing the observable state. */
  emitClose() {
    this.onclose?.({ type: 'close' });
  }

  /** Re-delivers an error callback from an older connection. */
  emitError() {
    this.onerror?.({ type: 'error' });
  }

  /** Simulates the server closing an open socket. */
  serverClose() {
    if (this.closeDelivered) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.closeDelivered = true;
    queueMicrotask(() => this.onclose?.({ type: 'close' }));
  }

  message(payload) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  frames(type) {
    return this.sent.filter((frame) => frame.type === type);
  }
}

export function makeProject(id, folderPath) {
  return { id, name: id, folderPath, folderKind: 'code', isExpanded: true };
}

export function makeSession(id, projectId) {
  return {
    id,
    projectId,
    title: id,
    lastUpdated: '刚刚',
    lastUpdatedAt: Date.now(),
    messages: [],
    isPinned: false,
    isUnread: false,
  };
}

const MODEL = {
  id: 'fixture-model',
  name: 'Fixture Model',
  provider: 'deepseek',
  modelId: 'deepseek-flash',
  baseUrl: 'http://127.0.0.1:1',
  apiKey: 'fixture-key',
  contextWindow: '1M',
  description: '',
  isDefault: true,
  enabled: true,
  isConfigured: true,
  category: 'cloud',
};

export async function loadRuntime() {
  installTypeScriptHooks();
  globalThis.WebSocket = FakeWebSocket;
  const storage = () => {
    const values = new Map();
    return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key), clear: () => values.clear() };
  };
  const localStorage = storage();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: localStorage });
  // Node's BroadcastChannel keeps the process alive; this harness tests one window.
  Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: undefined });
  globalThis.window = Object.assign(new EventTarget(), { location: { href: 'http://localhost:1420/', origin: 'http://localhost:1420' }, prompt: () => 'a'.repeat(64), localStorage, sessionStorage: storage(), setTimeout, clearTimeout });
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  // Tests must never reach a real Core/provider endpoint. Stores only fetch on
  // explicit actions; refusing requests keeps a stray profile subscription or
  // model refresh local.
  globalThis.fetch = async () => {
    throw new Error('network disabled in live transport tests');
  };
  const [engine, chat, settings, workspace, profile, ui] = await Promise.all([
    import('../src/lib/cortexEngine.ts'),
    import('../src/store/useChatStore.ts'),
    import('../src/store/useSettingsStore.ts'),
    import('../src/store/useWorkspaceStore.ts'),
    import('../src/store/useProfileStore.ts'),
    import('../src/store/useUIStore.ts'),
  ]);
  return {
    CortexEngineClient: engine.CortexEngineClient,
    chatStore: chat.useChatStore,
    settingsStore: settings.useSettingsStore,
    workspaceStore: workspace.useWorkspaceStore,
    profileStore: profile.useProfileStore,
    uiStore: ui.useUIStore,
    MODEL,
  };
}

export function resetRuntime(
  runtime,
  {
    sessions = [makeSession('s1', 'p1'), makeSession('s2', 'p2')],
    activeSessionId = sessions[0]?.id ?? 's1',
    projects = [makeProject('p1', '/tmp/fixture-alpha'), makeProject('p2', '/tmp/fixture-beta')],
    projectName = '',
    currentProfileId = 'default',
  } = {}
) {
  FakeWebSocket.reset();
  runtime.chatStore.setState({
    sessions,
    activeSessionId,
    isStreaming: false,
    abortController: null,
    streamingSessions: {},
    abortControllers: {},
    draftAttachments: [],
    draftPrompt: '',
  });
  runtime.workspaceStore.setState({ projects, projectName });
  // Select the profile first: the settings store subscribes to profile changes
  // and swaps in that profile's cached models. Writing the fixture models
  // afterwards makes the selected profile deterministic.
  runtime.profileStore.setState({
    currentProfileId,
    profiles:
      currentProfileId === 'default'
        ? [{ id: 'default', isDefault: true, home: '', description: '', model: null, createdAt: null }]
        : [
            { id: 'default', isDefault: true, home: '', description: '', model: null, createdAt: null },
            { id: currentProfileId, isDefault: false, home: '/tmp/fixture-home', description: '', model: null, createdAt: null },
          ],
  });
  runtime.settingsStore.setState({
    soundFeedback: false,
    models: [runtime.MODEL],
    modelsByProfile: { [currentProfileId]: [runtime.MODEL] },
    coreBridge: {
      mode: 'live',
      serverUrl: 'ws://127.0.0.1:5999/agent',
      isConnected: false,
      autoReconnect: true,
    },
  });
  runtime.uiStore.setState({ pendingApprovals: [] });
}

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function flush() {
  await Promise.resolve();
  await delay(0);
  await Promise.resolve();
}

export async function waitFor(read, label = 'condition', timeoutMs = 800) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const value = read();
      if (value) return value;
    } catch {}
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

export function assistantMessages(runtime, sessionId) {
  const session = runtime.chatStore
    .getState()
    .sessions.find((item) => item.id === sessionId);
  return (session?.messages || []).filter((message) => message.role === 'assistant');
}

export function lastAssistant(runtime, sessionId) {
  const messages = assistantMessages(runtime, sessionId);
  return messages[messages.length - 1];
}

export function activeRun(runtime, sessionId) {
  return runtime.chatStore.getState().abortControllers[sessionId] || null;
}

export async function cleanupEngine(engine) {
  engine.resetForProfileSwitch();
  for (const ws of FakeWebSocket.instances) {
    if (!ws.closeDelivered) ws.serverClose();
  }
  await flush();
}
