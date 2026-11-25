import { Type } from 'typebox';

export default function registerWorkspaceBrowser(engine) {
  const token = process.env.CORTEX_WORKBENCH_BROWSER_TOKEN;
  const base = process.env.CORTEX_WORKBENCH_BROWSER_URL;
  if (!token || !base || process.env.CORTEX_SUBAGENT === '1') return;
  engine.registerTool({
    name: 'workspace_browser',
    label: '工作区浏览器',
    description: 'Open and inspect the user-authorized local development page in the visible Cortex workspace. Can click a CSS selector, scroll, or save a screenshot. Operates only on local development pages.',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('navigate'), Type.Literal('inspect'), Type.Literal('click'),
        Type.Literal('scroll'), Type.Literal('snapshot'),
      ]),
      url: Type.Optional(Type.String()),
      selector: Type.Optional(Type.String()),
      deltaY: Type.Optional(Type.Number()),
    }),
    async execute(_toolCallId, params, signal) {
      const response = await fetch(base, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json', 'X-Cortex-Workbench': token },
        body: JSON.stringify(params),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || '工作区浏览器请求失败');
      return { content: [{ type: 'text', text: JSON.stringify(data) }], details: data };
    },
  });
}
