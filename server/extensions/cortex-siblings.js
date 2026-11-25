import { Type } from 'typebox';

// Code-type sessions may read sibling windows of the same project — but only
// the ones the user explicitly @-referenced in the input box. The allow-list
// is written by the bridge to CORTEX_MENTIONS_FILE before this tool can see
// anything. Work sessions never register this tool.
function textOf(m) {
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((c) => (c && c.text ? c.text : '')).join(' ');
  }
  return '';
}

export default function (bridge) {
  if (process.env.CORTEX_SUBAGENT === '1') return;
  // Registered for both code and work sessions: the mentions allow-list is the
  // only gate. A child window opened from another conversation reads its
  // opener (auto-granted); everything else stays private.

  bridge.registerTool({
    name: 'sibling_sessions',
    label: 'Sibling Sessions',
    description:
      'Read sibling conversations of the same project that the user explicitly referenced with @ in the current message. Only referenced windows are readable; everything else stays private. Returns their titles and latest user request / assistant reply.',
    parameters: Type.Object({
      sessionId: Type.Optional(
        Type.String({ description: 'A referenced window id to read in detail; omit to list all referenced windows.' })
      ),
    }),
    async execute(toolCallId, params) {
      const fs = await import('node:fs');

      let allowed = [];
      const mentionsFile = process.env.CORTEX_MENTIONS_FILE;
      try {
        if (mentionsFile && fs.existsSync(mentionsFile)) {
          allowed = JSON.parse(fs.readFileSync(mentionsFile, 'utf8'));
        }
      } catch {}

      if (!Array.isArray(allowed) || allowed.length === 0) {
        return {
          content: [
            {
              type: 'text',
              text: '当前消息没有用户 @ 引用的同项目窗口。请让用户在输入框输入 @ 并选择要引用的窗口后，再尝试阅读。',
            },
          ],
          details: { count: 0 },
        };
      }

      let sessionMap = {};
      const mapPath = process.env.CORTEX_SESSION_MAP;
      try {
        if (mapPath) {
          const parsed = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid session map');
          sessionMap = parsed;
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          return { content: [{ type: 'text', text: '会话映射读取失败，请检查恢复副本。' }], isError: true };
        }
      }

      const readBrief = (id) => {
        const file = sessionMap[id];
        if (!file || !fs.existsSync(file)) return '（暂无引擎会话记录）';
        try {
          let lastUser = '';
          let lastAssistant = '';
          const lines = fs.readFileSync(file, 'utf8').split('\n');
          for (const line of lines) {
            let d;
            try { d = JSON.parse(line); } catch { continue; }
            const m = d && d.message;
            if (!m) continue;
            if (m.role === 'user') lastUser = textOf(m).slice(-400);
            if (m.role === 'assistant') lastAssistant = textOf(m).slice(-400);
          }
          return { lastUser, lastAssistant };
        } catch (err) {
          return `（读取失败: ${err.message}）`;
        }
      };

      const wantId = params && params.sessionId ? String(params.sessionId) : null;
      let results;
      if (wantId) {
        const hit = allowed.find((s) => String(s.id) === wantId);
        if (!hit) {
          return {
            content: [
              {
                type: 'text',
                text: `窗口 ${wantId} 未被用户 @ 引用，无法阅读。`,
              },
            ],
            details: { denied: wantId },
          };
        }
        results = [
          { id: hit.id, title: hit.title || '（未命名）', brief: readBrief(hit.id) },
        ];
      } else {
        results = allowed.map((s) => ({
          id: String(s.id || ''),
          title: String(s.title || '（未命名）'),
          brief: readBrief(String(s.id || '')),
        }));
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
        details: { count: results.length },
      };
    },
  });
}
