import { Type } from 'typebox';

const VALID_STATUSES = new Set(['pending', 'in_progress', 'done', 'skipped', 'failed']);

function normalizeSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const out = [];
  for (const item of rawSteps.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 160) : '';
    if (!title) continue;
    const status = VALID_STATUSES.has(item.status) ? item.status : 'pending';
    out.push({ title, status });
  }
  return out;
}

export default function (bridge) {
  if (process.env.CORTEX_SUBAGENT === '1') return;

  bridge.registerTool({
    name: 'update_steps',
    label: 'Update Steps',
    description:
      'Show and update a live multi-step checklist (3 to 12 concise steps) in the chat UI while carrying out a complex task. Always pass the full ordered list of steps, mark the active step(s) as in_progress, update as steps finish, and mark every step done before your final reply. Skip for simple 1-2 step questions.',
    parameters: Type.Object({
      steps: Type.Array(
        Type.Object({
          title: Type.String({
            description: 'Short imperative step title (2-16 words).',
          }),
          status: Type.Union([
            Type.Literal('pending'),
            Type.Literal('in_progress'),
            Type.Literal('done'),
            Type.Literal('skipped'),
            Type.Literal('failed'),
          ]),
        }),
        {
          minItems: 1,
          maxItems: 12,
          description: 'Full ordered step list replacing the previous checklist.',
        }
      ),
      focus: Type.Optional(
        Type.String({
          description: 'Optional concise phrase describing the current active phase.',
        })
      ),
    }),
    async execute(_toolCallId, params) {
      const steps = normalizeSteps(params?.steps);
      const focus =
        typeof params?.focus === 'string' ? params.focus.trim().slice(0, 120) : undefined;
      return {
        content: [{ type: 'text', text: 'OK' }],
        details: { steps, ...(focus ? { focus } : {}) },
      };
    },
  });
}
