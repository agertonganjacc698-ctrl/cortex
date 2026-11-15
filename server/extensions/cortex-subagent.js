import { spawn } from 'node:child_process';
import { Type } from 'typebox';

const MAX_CONCURRENCY = 4;
const CHILD_TIMEOUT = 300000;
const OUTPUT_CAP = 50000;

const ROLE_PROMPTS = {
  scout:
    'You are a Cortex scout subagent. Investigate the workspace and return a concise, factual report. Do not modify files.',
  planner:
    'You are a Cortex planner subagent. Inspect the workspace and produce a concrete, step-by-step implementation plan. Do not modify files.',
  worker:
    'You are a Cortex worker subagent. Complete the task in the current workspace, verify your work, and report what you changed.',
  reviewer:
    'You are a Cortex reviewer subagent. Review the requested code or change for correctness and risks. Do not modify files.',
};

function rolePrompt(agent) {
  return ROLE_PROMPTS[agent] || ROLE_PROMPTS.worker;
}

function runSubagent(agent, task, signal, ctx) {
  return new Promise((resolve) => {
    const entry = process.env.CORTEX_ENGINE_ENTRY;
    const node = process.env.CORTEX_NODE_BIN || 'node';
    if (!entry) {
      resolve({ text: '', error: 'Subagent engine entry is not configured.' });
      return;
    }

    const provider = ctx?.model?.provider || process.env.CORTEX_PROVIDER;
    const modelId = ctx?.model?.id || process.env.CORTEX_MODEL;
    const thinking = ctx?.thinkingLevel || process.env.PI_THINKING_LEVEL || 'medium';
    const args = [entry, '--no-session', '--thinking', thinking];
    if (provider) args.push('--provider', provider);
    if (modelId) args.push('--model', modelId);

    const child = spawn(node, args, {
      cwd: process.cwd(),
      env: { ...process.env, CORTEX_SUBAGENT: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let buffer = '';
    let text = '';
    let errors = '';
    let finished = false;

    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error && !errors) errors = String(error);
      resolve({ text: text.slice(0, OUTPUT_CAP), error: errors.slice(0, 4000) });
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
      finish('Subagent timed out');
    }, CHILD_TIMEOUT);

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        try {
          const event = JSON.parse(line);
          if (
            event.type === 'message_update' &&
            event.assistantMessageEvent?.type === 'text_delta'
          ) {
            text += event.assistantMessageEvent.delta || '';
          }
          if (event.type === 'message_end' && event.message?.role === 'assistant') {
            if (event.message.errorMessage) {
              errors = event.message.errorMessage;
            } else if (!text) {
              text += (event.message.content || [])
                .filter((part) => part.type === 'text')
                .map((part) => part.text)
                .join('');
            }
          }
          if (event.type === 'agent_settled') finish();
        } catch {}
      }
    });

    child.stderr.on('data', (chunk) => {
      errors += chunk.toString();
    });
    child.on('error', (error) => finish(`Spawn error: ${error.message}`));
    child.on('exit', (code) => {
      if (!finished) {
        if (code !== 0 && !errors) errors = `Subagent exited with code ${code}`;
        finish();
      }
    });

    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          try {
            child.kill('SIGTERM');
          } catch {}
          finish('Aborted');
        },
        { once: true }
      );
    }

    try {
      child.stdin.write(
        JSON.stringify({
          id: `subagent-${Date.now()}`,
          type: 'prompt',
          message: `${rolePrompt(agent)}\n\nTask:\n${task}`,
        }) + '\n'
      );
    } catch (error) {
      finish(`Write error: ${error.message}`);
    }
  });
}

export default function (pi) {
  // Never register subagents inside a subagent process.
  if (process.env.CORTEX_SUBAGENT === '1') return;

  pi.registerTool({
    name: 'subagent',
    label: 'Subagent',
    description:
      'Delegate one or more independent tasks to isolated Cortex subagents. Use this to plan or parallelize complex work: a scout for research, a planner for a plan, a worker for implementation, a reviewer for review. Each subagent has its own context and runs in the current workspace.',
    parameters: Type.Object({
      agent: Type.Optional(
        Type.String({
          description: 'Subagent role: scout, planner, worker, or reviewer.',
        })
      ),
      task: Type.Optional(Type.String({ description: 'Task for a single subagent.' })),
      tasks: Type.Optional(
        Type.Array(
          Type.Object({
            agent: Type.Optional(Type.String({ description: 'Subagent role.' })),
            task: Type.String({ description: 'Task for this subagent.' }),
          }),
          { description: 'Run multiple subagents in parallel.' }
        )
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const tasks =
        Array.isArray(params.tasks) && params.tasks.length > 0
          ? params.tasks
          : params.task
            ? [{ agent: params.agent || 'worker', task: params.task }]
            : [];

      if (tasks.length === 0) {
        return {
          content: [{ type: 'text', text: 'No task provided for the subagent.' }],
          details: {},
        };
      }

      const results = new Array(tasks.length);
      let nextIndex = 0;

      const runWorker = async () => {
        while (nextIndex < tasks.length) {
          const index = nextIndex++;
          const task = tasks[index];
          const agent = task.agent || 'worker';
          onUpdate?.({
            content: [
              {
                type: 'text',
                text: `Subagent ${index + 1}/${tasks.length} (${agent}) running...`,
              },
            ],
          });
          results[index] = await runSubagent(agent, task.task, signal, ctx);
          onUpdate?.({
            content: [
              {
                type: 'text',
                text: `Subagent ${index + 1}/${tasks.length} (${agent}) ${
                  results[index].error ? 'failed' : 'completed'
                }.`,
              },
            ],
          });
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(MAX_CONCURRENCY, tasks.length) }, () => runWorker())
      );

      const report = results
        .map((result, index) => {
          const agent = tasks[index].agent || 'worker';
          const status = result.error ? 'FAILED' : 'COMPLETED';
          return `### Subagent ${index + 1} — ${agent} (${status})\n${
            result.error || result.text || '(no output)'
          }`;
        })
        .join('\n\n');

      return {
        content: [{ type: 'text', text: report.slice(0, OUTPUT_CAP) }],
        details: { results },
      };
    },
  });
}
