export default function (bridge) {
  if (process.env.CORTEX_CAVEMAN !== '1') return;

  bridge.on('tool_result', async (event) => {
    if (event.isError) return;
    if (['read', 'edit', 'write'].includes(event.toolName)) return;

    const content = Array.isArray(event.content) ? event.content : [];
    const text = content
      .filter((part) => part?.type === 'text' && part.text)
      .map((part) => part.text)
      .join('\n');
    if (!text || text.length < 8000) return;

    const lines = text.split('\n');
    if (lines.length < 200) return;
    const head = lines.slice(0, 120).join('\n');
    const tail = lines.slice(-60).join('\n');
    const compressed = `${head}\n… [Caveman 精简：省略 ${lines.length - 180} 行 / ${text.length} 字符] …\n${tail}`;

    return {
      content: [{ type: 'text', text: compressed }],
      details: event.details,
    };
  });
}
