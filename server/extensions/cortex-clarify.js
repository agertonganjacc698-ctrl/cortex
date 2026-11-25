import { Type } from 'typebox';

export default function (bridge) {
  if (process.env.CORTEX_SUBAGENT === '1') return;

  bridge.registerTool({
    name: 'ask_user',
    label: 'Ask User',
    description:
      'Ask the user a clarifying multiple-choice question before starting non-trivial work. Use this when requirements are ambiguous, incomplete, contradictory, or risky. Ask 2-6 concrete options. Repeat until the goal is clear; do not write code before that.',
    parameters: Type.Object({
      question: Type.String({ description: 'The clarification question.' }),
      options: Type.Array(Type.String(), {
        minItems: 2,
        maxItems: 6,
        description: 'Concrete choices for the user.',
      }),
      allowCustom: Type.Optional(
        Type.Boolean({ description: 'Allow the user to type a custom answer.' })
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const choice = await ctx.ui.select(params.question, params.options);
      const selected = choice ?? '未选择';
      return {
        content: [{ type: 'text', text: `用户选择：${selected}` }],
        details: { question: params.question, options: params.options, selected },
      };
    },
  });
}
