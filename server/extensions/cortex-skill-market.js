import { Type } from 'typebox';

const BRIDGE = process.env.CORTEX_BRIDGE_URL || 'http://127.0.0.1:8765';

export default function (bridge) {
  if (process.env.CORTEX_SUBAGENT === '1') return;

  bridge.registerTool({
    name: 'find_skills',
    label: 'Find Skills',
    description:
      'Search the skills.sh ecosystem for installable agent skills. Use this when the user asks how to do something specialized, asks for a skill, or wants to extend agent capabilities.',
    parameters: Type.Object({
      query: Type.String({ description: 'Search keywords, e.g. react performance, testing, deploy.' }),
      limit: Type.Optional(Type.Number({ description: 'Maximum results, default 8.' })),
    }),
    async execute(toolCallId, params) {
      const response = await fetch(
        `${BRIDGE}/api/skills/market/search?q=${encodeURIComponent(params.query)}`,
        { headers: { 'X-Cortex-Tool-Token': process.env.CORTEX_INTERNAL_TOOL_TOKEN || '' } }
      );
      const data = await response.json();
      const results = (data.skills || []).slice(0, params.limit || 8);
      if (results.length === 0) {
        return {
          content: [{ type: 'text', text: `没有找到与「${params.query}」匹配的 Skills。` }],
          details: { query: params.query, results: [] },
        };
      }
      const text = results
        .map(
          (item, index) =>
            `${index + 1}. ${item.name} (${item.source}) · ${Number(item.installs || 0).toLocaleString()} installs\n   source="${item.source}" skillId="${item.skillId || item.name}"`
        )
        .join('\n');
      return {
        content: [
          {
            type: 'text',
            text: `找到以下 Skills：\n${text}\n\n如需安装，调用 install_skill(source, skillId)。先向用户确认。`,
          },
        ],
        details: { query: params.query, results },
      };
    },
  });

  bridge.registerTool({
    name: 'install_skill',
    label: 'Install Skill',
    description:
      'Install a skill returned by find_skills into Cortex. Only call after the user agrees to install it.',
    parameters: Type.Object({
      source: Type.String({ description: 'Source repository, e.g. vercel-labs/agent-skills.' }),
      skillId: Type.String({ description: 'Skill id/name from find_skills.' }),
    }),
    async execute(toolCallId, params) {
      // The engine runs inside one profile; install into that profile instead
      // of core's default skills directory.
      const profile = process.env.CORTEX_PROFILE || 'default';
      const response = await fetch(`${BRIDGE}/api/skills/market/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Cortex-Tool-Token': process.env.CORTEX_INTERNAL_TOOL_TOKEN || '' },
        body: JSON.stringify({
          source: params.source,
          skillId: params.skillId,
          profile,
        }),
      });
      const data = await response.json();
      if (!response.ok || data.error) {
        return {
          content: [{ type: 'text', text: `安装失败：${data.error || '未知错误'}` }],
          details: data,
        };
      }
      return {
        content: [
          {
            type: 'text',
            text: `已安装 Skill：${data.installed || params.skillId}。现在可通过 /skill:${data.installed || params.skillId} 显式调用。`,
          },
        ],
        details: data,
      };
    },
  });
}
