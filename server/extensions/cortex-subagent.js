/**
 * Cortex subagent tool, v2 (WS4).
 *
 * Behavior is adapted from Hermes' MIT-licensed `delegate_tool.py` (role and
 * depth policy, output schema correction, worktree isolation, durable state,
 * steer/stop/continue, group delivery, budgets), rewritten for the Cortex
 * engine's JSONL RPC protocol. No Python is copied.
 *
 * Policy functions are exported so `scripts/test-subagent-policy.mjs` can test
 * them without spawning a model. The durable registry lives in
 * `server/subagent-store.mjs`; because core copies only this extension into
 * `~/.cortex/agent/extensions`, the store is loaded from a set of candidate
 * paths and degrades to an in-memory registry (with an explicit note) when the
 * core integration has not copied it yet.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Type } from 'typebox';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

// ---- Budgets --------------------------------------------------------------

export const DEFAULT_MAX_CONCURRENT = 4;
export const DEFAULT_MAX_DEPTH = 2;
export const DEFAULT_TIMEOUT_MS = 300000;
export const DEFAULT_OUTPUT_CAP = 50000;
export const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_THINKING = 'medium';
const MAX_PATCH_BYTES = 10 * 1024 * 1024;
const MAX_CORRECTION_RAW = 20000;

function envInteger(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

/** Read all subagent budgets from an environment-like object. */
export function resolveBudget(env = process.env) {
  return {
    depth: envInteger(env.CORTEX_SUBAGENT_DEPTH, 0, 0, 32),
    maxDepth: envInteger(env.CORTEX_SUBAGENT_MAX_DEPTH, DEFAULT_MAX_DEPTH, 0, 8),
    maxConcurrent: envInteger(
      env.CORTEX_SUBAGENT_MAX_CONCURRENT,
      DEFAULT_MAX_CONCURRENT,
      1,
      16
    ),
    timeoutMs: envInteger(
      env.CORTEX_SUBAGENT_TIMEOUT_MS,
      DEFAULT_TIMEOUT_MS,
      1000,
      60 * 60 * 1000
    ),
    outputCap: envInteger(
      env.CORTEX_SUBAGENT_OUTPUT_CAP,
      DEFAULT_OUTPUT_CAP,
      1000,
      1000000
    ),
    ttlMs: envInteger(env.CORTEX_SUBAGENT_TTL_MS, DEFAULT_TTL_MS, 0, 365 * 24 * 60 * 60 * 1000),
  };
}

// ---- Role policy ----------------------------------------------------------

export const READ_ONLY_ROLES = Object.freeze([
  'scout',
  'planner',
  'reviewer',
  'security',
  'security_review',
]);
export const READ_ONLY_TOOLS = Object.freeze(['read', 'grep', 'find', 'ls']);
export const ORCHESTRATOR_ROLE = 'orchestrator';

// The child process never registers `subagent` (the extension returns early
// under CORTEX_SUBAGENT=1), and these tools either block unattended children
// or let them reach outside their delegated scope.
export const BLOCKED_CHILD_TOOLS = Object.freeze([
  'subagent',
  'redteam_delegate',
  'clarify',
  'ask_question',
  'memory',
  'send_message',
  'cronjob_manage',
]);

/** Normalize a requested role without granting anything. */
export function canonicalRole(agent) {
  const role = String(agent ?? '').trim().toLowerCase();
  return role || 'worker';
}

export function isReadOnlyRole(role) {
  return READ_ONLY_ROLES.includes(canonicalRole(role));
}

/**
 * Orchestrators may only delegate below the depth budget. Other roles never
 * gain or lose permission based on their name.
 */
export function shouldAllowRole(role, options = {}) {
  const depth = options.depth ?? 0;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  if (canonicalRole(role) !== ORCHESTRATOR_ROLE) return true;
  return Number(depth) < Number(maxDepth);
}

/**
 * Effective tool names for a role.
 * - read-only roles: always the fixed read-only allowlist, intersected with
 *   the parent's tools when known (never adds write tools);
 * - worker/orchestrator/other: inherit (null) or the parent's intersection;
 * - blocked child tools are removed whenever an explicit list is produced.
 */
export function effectiveTools(role, parentTools = null) {
  const readOnly = isReadOnlyRole(role);
  if (parentTools == null) {
    return readOnly ? [...READ_ONLY_TOOLS] : null;
  }
  const parent = [...new Set(parentTools.map((name) => String(name)))].filter(Boolean);
  if (readOnly) {
    return READ_ONLY_TOOLS.filter((name) => parent.includes(name));
  }
  const blocked = new Set(BLOCKED_CHILD_TOOLS);
  return parent.filter((name) => !blocked.has(name));
}

/** Resolve role escalation/degradation and the tool surface for one child. */
export function resolveRolePolicy(options = {}) {
  const depth = options.depth ?? 0;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const parentTools = options.parentTools ?? null;
  const requestedRole = canonicalRole(options.agent);
  const allowed = shouldAllowRole(requestedRole, { depth, maxDepth });
  let role = requestedRole;
  let degraded = false;
  let reason = null;
  if (requestedRole === ORCHESTRATOR_ROLE && !allowed) {
    role = 'worker';
    degraded = true;
    reason = `Orchestrator delegation is disabled at depth ${depth} (max ${maxDepth}); degraded to a leaf worker.`;
  }
  const readOnly = isReadOnlyRole(role);
  return {
    requestedRole,
    role,
    degraded,
    reason,
    readOnly,
    orchestrator: role === ORCHESTRATOR_ROLE,
    tools: effectiveTools(role, parentTools),
    noMcp: readOnly,
  };
}

/**
 * Engine CLI arguments that enforce a role's tool surface.
 * Read-only roles always receive `--tools read,grep,find,ls --no-mcp`.
 * Workers inherit the engine defaults (empty args) unless the parent tool list
 * is known, in which case the intersection is passed explicitly.
 */
export function roleArgs(role, options = {}) {
  const parentTools = options.parentTools ?? null;
  const readOnly = isReadOnlyRole(role);
  const tools = effectiveTools(role, parentTools);
  const args = [];
  if (tools === null) {
    return { args, tools: null, noMcp: false };
  }
  if (tools.length === 0) args.push('--no-tools');
  else args.push('--tools', tools.join(','));
  if (readOnly) {
    // Defense in depth: the allowlist already excludes writers, and the
    // denylist keeps them impossible if registry/allowlist behavior changes.
    args.push('--no-mcp', '--exclude-tools', 'bash,edit,write,powershell');
  }
  return { args, tools, noMcp: readOnly };
}

/** Complete engine args (without the entry path) for one child. */
export function buildSpawnArgs(options = {}) {
  const thinking = options.thinking || DEFAULT_THINKING;
  const roleSpec = roleArgs(options.role, { parentTools: options.parentTools ?? null });
  const args = ['--no-session', '--thinking', thinking, ...roleSpec.args];
  if (options.provider) args.push('--provider', options.provider);
  if (options.model) args.push('--model', options.model);
  return { ...roleSpec, args, thinking };
}

// ---- Output schema --------------------------------------------------------

function jsonType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesJsonType(value, type) {
  switch (type) {
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return false;
  }
}

function deepEqual(left, right) {
  if (left === right) return true;
  if (typeof left !== typeof right) return false;
  if (Array.isArray(left)) {
    return (
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => deepEqual(value, right[index]))
    );
  }
  if (left && right && typeof left === 'object') {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key])
    );
  }
  return false;
}

function propertyPointer(pointer, key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `${pointer}.${key}`
    : `${pointer}[${JSON.stringify(key)}]`;
}

function resolveJsonPointer(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#')) return undefined;
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return undefined;
  let current = root;
  for (const rawPart of ref.slice(2).split('/')) {
    const part = rawPart.replace(/~1/g, '/').replace(/~0/g, '~');
    if (current == null || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function validateSchemaNode(value, schema, pointer, errors, root, depth) {
  if (depth > 100) {
    errors.push({ path: pointer, message: 'schema nesting is too deep' });
    return;
  }
  if (schema === true || schema === undefined) return;
  if (schema === false) {
    errors.push({ path: pointer, message: 'no value is allowed here (schema is false)' });
    return;
  }
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    errors.push({ path: pointer, message: 'invalid JSON Schema node' });
    return;
  }
  if (typeof schema.$ref === 'string') {
    const target = resolveJsonPointer(root, schema.$ref);
    if (target === undefined) {
      errors.push({ path: pointer, message: `unresolved $ref ${schema.$ref}` });
      return;
    }
    validateSchemaNode(value, target, pointer, errors, root, depth + 1);
    return;
  }
  if (value === null && schema.nullable === true) return;

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesJsonType(value, type))) {
      errors.push({
        path: pointer,
        message: `expected ${types.join(' | ')}, got ${jsonType(value)}`,
      });
      return;
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((candidate) => deepEqual(candidate, value))) {
      errors.push({ path: pointer, message: 'value is not one of the allowed enum values' });
    }
  }
  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    if (!deepEqual(schema.const, value)) {
      errors.push({ path: pointer, message: 'value does not match const' });
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      validateSchemaNode(value, sub, pointer, errors, root, depth + 1);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const branchErrors = schema.anyOf.map((sub) => {
      const local = [];
      validateSchemaNode(value, sub, pointer, local, root, depth + 1);
      return local;
    });
    if (!branchErrors.some((local) => local.length === 0)) {
      errors.push({ path: pointer, message: 'value does not match anyOf' });
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((sub) => {
      const local = [];
      validateSchemaNode(value, sub, pointer, local, root, depth + 1);
      return local.length === 0;
    }).length;
    if (matches !== 1) {
      errors.push({ path: pointer, message: `value matches ${matches} oneOf branches, expected 1` });
    }
  }
  if (schema.not && typeof schema.not === 'object') {
    const local = [];
    validateSchemaNode(value, schema.not, pointer, local, root, depth + 1);
    if (local.length === 0) {
      errors.push({ path: pointer, message: 'value matches the forbidden "not" schema' });
    }
  }

  const type = jsonType(value);
  if (type === 'object') {
    const object = value;
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.prototype.hasOwnProperty.call(object, key)) {
          errors.push({ path: pointer, message: `missing required property "${key}"` });
        }
      }
    }
    const properties =
      schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    const known = new Set(Object.keys(properties));
    for (const [key, sub] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(object, key)) {
        validateSchemaNode(
          object[key],
          sub,
          propertyPointer(pointer, key),
          errors,
          root,
          depth + 1
        );
      }
    }
    for (const [key, subValue] of Object.entries(object)) {
      if (known.has(key)) continue;
      if (schema.additionalProperties === false) {
        errors.push({ path: pointer, message: `unexpected property "${key}"` });
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateSchemaNode(
          subValue,
          schema.additionalProperties,
          propertyPointer(pointer, key),
          errors,
          root,
          depth + 1
        );
      }
    }
    const count = Object.keys(object).length;
    if (Number.isFinite(schema.minProperties) && count < schema.minProperties) {
      errors.push({ path: pointer, message: `object has ${count} properties, minimum is ${schema.minProperties}` });
    }
    if (Number.isFinite(schema.maxProperties) && count > schema.maxProperties) {
      errors.push({ path: pointer, message: `object has ${count} properties, maximum is ${schema.maxProperties}` });
    }
  } else if (type === 'array') {
    const array = value;
    if (Array.isArray(schema.items)) {
      schema.items.forEach((sub, index) => {
        if (index < array.length) {
          validateSchemaNode(array[index], sub, `${pointer}[${index}]`, errors, root, depth + 1);
        }
      });
    } else if (schema.items && typeof schema.items === 'object') {
      array.forEach((item, index) => {
        validateSchemaNode(item, schema.items, `${pointer}[${index}]`, errors, root, depth + 1);
      });
    }
    if (Number.isFinite(schema.minItems) && array.length < schema.minItems) {
      errors.push({ path: pointer, message: `array has ${array.length} items, minimum is ${schema.minItems}` });
    }
    if (Number.isFinite(schema.maxItems) && array.length > schema.maxItems) {
      errors.push({ path: pointer, message: `array has ${array.length} items, maximum is ${schema.maxItems}` });
    }
    if (schema.uniqueItems === true) {
      for (let left = 0; left < array.length; left += 1) {
        for (let right = left + 1; right < array.length; right += 1) {
          if (deepEqual(array[left], array[right])) {
            errors.push({ path: pointer, message: 'array items are not unique' });
            left = array.length;
            break;
          }
        }
      }
    }
  } else if (type === 'string') {
    if (Number.isFinite(schema.minLength) && value.length < schema.minLength) {
      errors.push({ path: pointer, message: `string is shorter than ${schema.minLength} characters` });
    }
    if (Number.isFinite(schema.maxLength) && value.length > schema.maxLength) {
      errors.push({ path: pointer, message: `string is longer than ${schema.maxLength} characters` });
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push({ path: pointer, message: `string does not match pattern ${schema.pattern}` });
        }
      } catch (error) {
        errors.push({ path: pointer, message: `invalid schema pattern: ${error.message}` });
      }
    }
  } else if (type === 'number') {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) {
      errors.push({ path: pointer, message: `${value} is less than minimum ${schema.minimum}` });
    }
    if (Number.isFinite(schema.maximum) && value > schema.maximum) {
      errors.push({ path: pointer, message: `${value} is greater than maximum ${schema.maximum}` });
    }
    if (Number.isFinite(schema.exclusiveMinimum) && value <= schema.exclusiveMinimum) {
      errors.push({ path: pointer, message: `${value} must be greater than ${schema.exclusiveMinimum}` });
    }
    if (Number.isFinite(schema.exclusiveMaximum) && value >= schema.exclusiveMaximum) {
      errors.push({ path: pointer, message: `${value} must be less than ${schema.exclusiveMaximum}` });
    }
    if (Number.isFinite(schema.multipleOf) && schema.multipleOf > 0) {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        errors.push({ path: pointer, message: `${value} is not a multiple of ${schema.multipleOf}` });
      }
    }
  }
}

/** Validate a parsed JSON value against a JSON Schema subset. */
export function schemaValidate(value, schema) {
  const errors = [];
  validateSchemaNode(value, schema, '$', errors, schema, 0);
  return { valid: errors.length === 0, errors };
}

/**
 * Strict JSON extraction: the whole trimmed output, or one fenced block.
 * Prose around JSON is intentionally not accepted (it hides schema drift).
 */
export function extractJsonOutput(text) {
  const raw = String(text ?? '');
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, value: undefined, mode: 'empty', error: 'output is empty', raw };
  }
  try {
    return { ok: true, value: JSON.parse(trimmed), mode: 'json', error: null, raw };
  } catch (firstError) {
    const fence = /```[ \t]*(?:json)?[ \t]*\r?\n?([\s\S]*?)```/gi;
    let match;
    while ((match = fence.exec(raw)) !== null) {
      const candidate = match[1].trim();
      if (!candidate) continue;
      try {
        return { ok: true, value: JSON.parse(candidate), mode: 'fenced', error: null, raw };
      } catch {}
    }
    return {
      ok: false,
      value: undefined,
      mode: 'invalid',
      error: `strict JSON parse failed: ${firstError.message}`,
      raw,
    };
  }
}

/**
 * Parse and validate one child's final text. `raw` is always returned exactly
 * as received so the caller never has to choose between parsed and raw output.
 */
export function validateTaskOutput(text, schema) {
  const raw = String(text ?? '');
  if (schema === undefined || schema === null) {
    return {
      schema_valid: null,
      schema_errors: [],
      value: undefined,
      raw,
      mode: 'none',
      parse_error: null,
    };
  }
  const parsed = extractJsonOutput(raw);
  if (!parsed.ok) {
    return {
      schema_valid: false,
      schema_errors: [{ path: '$', message: parsed.error }],
      value: undefined,
      raw,
      mode: parsed.mode,
      parse_error: parsed.error,
    };
  }
  const validation = schemaValidate(parsed.value, schema);
  return {
    schema_valid: validation.valid,
    schema_errors: validation.errors,
    value: parsed.value,
    raw,
    mode: parsed.mode,
    parse_error: null,
  };
}

export function schemaContractPrompt(schema) {
  return [
    'OUTPUT CONTRACT:',
    'Your final response must be a single JSON value that satisfies this JSON Schema:',
    JSON.stringify(schema, null, 2),
    'Return the JSON value only. Do not wrap it in prose or markdown fences.',
  ].join('\n');
}

export function formatSchemaErrors(errors) {
  if (!Array.isArray(errors) || errors.length === 0) return '';
  return errors
    .map((error) => `${error?.path || '$'}: ${error?.message || String(error)}`)
    .join('\n');
}

/**
 * The bounded correction rule: exactly one correction turn, only for a child
 * that produced output and did not fail/stop. `correctionUsed` makes the
 * second call a no-op.
 */
export function shouldCorrectSchema(options = {}) {
  if (options.correctionUsed === true) return false;
  if (!options.schema) return false;
  if (options.validation?.schema_valid !== false) return false;
  if (options.error) return false;
  return String(options.raw || '').trim().length > 0;
}

/** Prompt for the single bounded correction turn. */
export function correctionPrompt(options = {}) {
  const raw = String(options.raw ?? '').slice(0, MAX_CORRECTION_RAW);
  const errors = formatSchemaErrors(options.errors) || '(no details)';
  const parts = [
    'Your previous final response did not satisfy the required output schema.',
    '',
    'Original task:',
    String(options.task || ''),
  ];
  if (options.context) parts.push('', 'Original context:', String(options.context));
  parts.push(
    '',
    'Previous response:',
    raw,
    '',
    'Schema validation errors:',
    errors,
    '',
    'Required JSON Schema:',
    JSON.stringify(options.schema ?? {}, null, 2),
    '',
    'Return only the corrected JSON value. Do not do additional work and do not add commentary.'
  );
  return parts.join('\n');
}

// ---- Group delivery -------------------------------------------------------

/**
 * Group results for delivery. Tasks sharing a group are emitted together at
 * the position of the first member; ungrouped tasks each get their own section.
 */
export function groupResults(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const sections = [];
  const byGroup = new Map();
  list.forEach((entry, index) => {
    const group = entry?.group ? String(entry.group) : '';
    if (!group) {
      sections.push({
        key: `subagent:${entry?.id ?? index}`,
        group: null,
        entries: [entry],
      });
      return;
    }
    if (!byGroup.has(group)) {
      const section = { key: `group:${group}`, group, entries: [] };
      byGroup.set(group, section);
      sections.push(section);
    }
    byGroup.get(group).entries.push(entry);
  });
  return sections;
}

export function deliveryMetadata(entries, deliveredAt = new Date().toISOString()) {
  return groupResults(entries).map((section) => ({
    key: section.key,
    group: section.group,
    ids: section.entries.map((entry) => entry.id),
    deliveredAt,
  }));
}

function statusLabel(result) {
  if (result.status === 'interrupted') return 'INTERRUPTED';
  if (result.status === 'failed') return 'FAILED';
  if (result.schema_valid === false) return 'COMPLETED, SCHEMA INVALID';
  return 'COMPLETED';
}

function resultBody(result) {
  const parts = [];
  const meta = [
    `id: ${result.id}`,
    `role: ${result.role}`,
    `isolation: ${result.isolation}`,
    `schema: ${
      result.schema_valid === true ? 'valid' : result.schema_valid === false ? 'invalid' : 'n/a'
    }`,
  ];
  if (result.correction_used) meta.push('correction: yes');
  parts.push(`- ${meta.join(' | ')}`);
  if (result.isolation_note) parts.push(`- isolation note: ${result.isolation_note}`);
  if (result.worktree?.patchPath) {
    const wt = result.worktree;
    parts.push(
      `- worktree patch: ${wt.patchPath} (${wt.changedFiles?.length || 0} files, +${wt.insertions || 0}/-${wt.deletions || 0})${
        wt.patchTruncated ? ' [truncated]' : ''
      }; changes were not applied`
    );
  } else if (result.worktree?.error) {
    parts.push(`- worktree summary error: ${result.worktree.error}`);
  }
  if (result.error) parts.push('', result.error);
  if (result.text && result.text !== result.error) {
    parts.push('', result.error ? 'Partial output:' : '', result.text);
  }
  if (!result.error && !result.text) parts.push('', '(no output)');
  if (result.schema_valid === false) {
    const details = formatSchemaErrors(result.schema_errors);
    if (details) parts.push('', 'Schema errors:', details);
  }
  if (result.raw_truncated) {
    parts.push('', `(output truncated at ${result.raw.length} characters)`);
  }
  return parts.filter((part) => part !== '').join('\n');
}

/** Render the synchronous tool result, grouped by `group`. */
export function buildResultReport(results) {
  const sections = groupResults(results);
  const lines = [];
  let counter = 0;
  for (const section of sections) {
    if (section.group) lines.push(`### Group: ${section.group}`);
    for (const result of section.entries) {
      counter += 1;
      const heading = section.group
        ? `#### Subagent ${counter} — ${result.role} (${statusLabel(result)})`
        : `### Subagent ${counter} — ${result.role} (${statusLabel(result)})`;
      lines.push(heading, resultBody(result), '');
    }
  }
  return lines.join('\n').trimEnd();
}

// ---- Worktree isolation ---------------------------------------------------

export function isPathInside(childPath, parentPath) {
  const child = path.resolve(childPath);
  const parent = path.resolve(parentPath);
  return child === parent || child.startsWith(`${parent}${path.sep}`);
}

// The K2 helper is a single read-only file packaged beside cortex-core, never
// bundled into this extension, so it is loaded dynamically via pathToFileURL
// and never with a static or source-relative import.
const WORKTREE_BINDING_MODULE_ENV = 'CORTEX_WORKTREE_BINDING_MODULE';
const WORKTREE_GIT_TIMEOUT_MS = 10000;
const GIT_REPOSITORY_ENV_KEYS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
]);

/** Git must select the repository from the explicit cwd, not inherited env. */
function sanitizedGitEnvironment(source = process.env) {
  const env = { ...(source && typeof source === 'object' ? source : {}) };
  for (const key of GIT_REPOSITORY_ENV_KEYS) delete env[key];
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/**
 * Stable (profileId, taskId) binding identity for one subagent lineage.
 * The hash keeps the helper's <=256 character, whitespace-free identity
 * contract regardless of session/root id contents.
 */
export function deriveWorktreeTaskId(sessionId, rootId) {
  const lineage = `${String(sessionId ?? '')}\0${String(rootId ?? '')}`;
  return `sub-${createHash('sha256').update(lineage, 'utf8').digest('hex')}`;
}

/**
 * Production candidates for the dynamically imported binding helper.
 *
 * Only one trusted path is ever considered: the absolute
 * CORTEX_WORKTREE_BINDING_MODULE supplied by Core. There is deliberately no
 * module-dir or cwd fallback, because a copied Profile extension must never be
 * able to pick up a mutable Profile-local replacement. An absent or relative
 * value yields no candidates, and the caller fails closed for worktree
 * isolation.
 *
 * Direct tests inject a concrete path through `options.candidates` on
 * `loadWorktreeBindingModule` (or through a scoped env object); production
 * behavior is unchanged by those seams.
 */
export function worktreeBindingModuleCandidates(env = process.env) {
  const configured = env?.[WORKTREE_BINDING_MODULE_ENV];
  if (
    typeof configured === 'string' &&
    configured.length > 0 &&
    !configured.includes('\0') &&
    path.isAbsolute(configured)
  ) {
    return [configured];
  }
  return [];
}

/**
 * Load the read-only worktree binding helper through a dynamic import.
 * A candidate is accepted only when the loaded module exports a callable
 * `bindWorktree`; otherwise the helper is reported as unavailable so callers
 * can fail closed instead of falling back to the shared checkout.
 * `options.candidates` is an explicit test seam; it never adds production
 * fallbacks (production uses exactly worktreeBindingModuleCandidates()).
 */
export async function loadWorktreeBindingModule(options = {}) {
  const env = options.env || process.env;
  const candidates = Array.isArray(options.candidates)
    ? options.candidates.filter(
        (candidate) =>
          typeof candidate === 'string' &&
          candidate.length > 0 &&
          !candidate.includes('\0') &&
          path.isAbsolute(candidate)
      )
    : worktreeBindingModuleCandidates(env);
  const importModule =
    typeof options.importModule === 'function' ? options.importModule : (url) => import(url);
  let lastError = null;
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const module = await importModule(pathToFileURL(candidate).href);
      if (module && typeof module.bindWorktree === 'function') {
        return { module, path: candidate, candidates, error: null };
      }
      lastError = new Error(`${candidate} does not export a bindWorktree function`);
    } catch (error) {
      lastError = error;
    }
    // The configured helper is authoritative: a broken file is reported as
    // unavailable instead of silently loading a different candidate.
    break;
  }
  return {
    module: null,
    path: null,
    candidates,
    error: lastError
      ? String(lastError.message || lastError)
      : candidates.length === 0
        ? `${WORKTREE_BINDING_MODULE_ENV} must be an absolute path to the packaged worktree-binding.mjs`
        : `worktree-binding.mjs was not found; looked for ${candidates.join(', ')}`,
  };
}

/**
 * Resolve the Git top-level for the explicitly supplied session directory.
 * Worktree isolation must never fall back to process.cwd(); every rejected
 * input returns a stable code plus an actionable message that names the cwd.
 */
export function detectExplicitGitRoot(cwd, runner = spawnSync) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    return {
      ok: false,
      code: 'WORKTREE_CWD_REQUIRED',
      message:
        'worktree isolation requires an explicit session working directory (ctx.cwd); none was provided',
    };
  }
  if (!path.isAbsolute(cwd)) {
    return {
      ok: false,
      code: 'WORKTREE_CWD_NOT_ABSOLUTE',
      message: `ctx.cwd must be an absolute path for worktree isolation: ${cwd}`,
    };
  }
  let stats;
  try {
    stats = fs.statSync(cwd);
  } catch (error) {
    const errorCode = error && error.code;
    return {
      ok: false,
      code: errorCode === 'ENOENT' ? 'WORKTREE_CWD_MISSING' : 'WORKTREE_CWD_UNAVAILABLE',
      message: `ctx.cwd cannot be used for worktree isolation: ${cwd} (${errorCode || (error && error.message) || 'unknown error'})`,
    };
  }
  if (!stats.isDirectory()) {
    return {
      ok: false,
      code: 'WORKTREE_CWD_NOT_DIRECTORY',
      message: `ctx.cwd is not a directory: ${cwd}`,
    };
  }

  let result;
  try {
    result = runner('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      env: sanitizedGitEnvironment(),
      encoding: 'utf8',
      timeout: WORKTREE_GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (error) {
    return {
      ok: false,
      code: 'WORKTREE_NOT_GIT',
      message: `ctx.cwd is not inside a Git working tree: ${cwd} (${error && error.message ? error.message : error})`,
    };
  }
  if (!result || result.error || result.status !== 0) {
    const detail = String(
      result?.stderr || (result?.error && result.error.message) || ''
    )
      .trim()
      .slice(-2000);
    return {
      ok: false,
      code: 'WORKTREE_NOT_GIT',
      message: `ctx.cwd is not inside a Git working tree: ${cwd}${detail ? ` (${detail})` : ''}`,
    };
  }
  // Git appends one line ending; preserve any path-internal/trailing spaces.
  const topLevel = String(result.stdout || '').replace(/\r?\n$/, '');
  if (!topLevel) {
    return {
      ok: false,
      code: 'WORKTREE_ROOT_UNRESOLVED',
      message: `Git returned an empty top-level for ctx.cwd: ${cwd}`,
    };
  }
  let repoRoot;
  try {
    repoRoot =
      typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(topLevel)
        : fs.realpathSync(topLevel);
  } catch (error) {
    return {
      ok: false,
      code: 'WORKTREE_ROOT_UNRESOLVED',
      message: `Git top-level for ctx.cwd ${cwd} cannot be canonicalized: ${topLevel} (${error && error.code ? error.code : error})`,
    };
  }
  return { ok: true, code: null, message: null, cwd, repoRoot };
}

/**
 * Bind (or reuse) the managed worktree for one subagent lineage. This runs
 * before any child is spawned and is fully fail-closed: unavailable helper,
 * explicit-cwd/Git failures and binding errors return `{ ok: false, code,
 * message }` so the caller can fail the task without a shared-checkout run.
 */
export async function prepareWorktreeBinding(options = {}) {
  const {
    cwd,
    stateDir,
    sessionId,
    rootId,
    env = process.env,
    runner = spawnSync,
    loadModule = loadWorktreeBindingModule,
  } = options;

  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir) || stateDir.includes('\0')) {
    return {
      ok: false,
      code: 'WORKTREE_STATE_DIR_INVALID',
      message: `the durable subagent state directory must be an absolute path for managed worktrees: ${stateDir}`,
    };
  }
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.includes('\0')) {
    return {
      ok: false,
      code: 'WORKTREE_SESSION_INVALID',
      message: 'a stable parent session id is required for worktree binding',
    };
  }
  if (typeof rootId !== 'string' || rootId.length === 0 || rootId.includes('\0')) {
    return {
      ok: false,
      code: 'WORKTREE_ROOT_ID_INVALID',
      message: 'a stable subagent lineage root id is required for worktree binding',
    };
  }

  const gitRoot = detectExplicitGitRoot(cwd, runner);
  if (!gitRoot.ok) {
    return { ...gitRoot, repoRoot: null, worktreePath: null };
  }

  const loaded = await loadModule({ env });
  if (!loaded || !loaded.module || typeof loaded.module.bindWorktree !== 'function') {
    return {
      ok: false,
      code: 'WORKTREE_BINDING_MODULE_UNAVAILABLE',
      message: `the worktree binding helper could not be loaded (${WORKTREE_BINDING_MODULE_ENV} must be an absolute path to worktree-binding.mjs): ${
        (loaded && loaded.error) || 'no bindWorktree export'
      }`,
      repoRoot: gitRoot.repoRoot,
      worktreePath: null,
      candidates: (loaded && loaded.candidates) || [],
    };
  }

  const profileId = String((env && env.CORTEX_PROFILE) || 'default');
  const taskId = deriveWorktreeTaskId(sessionId, rootId);
  const worktreeRoot = path.join(stateDir, 'subagents', 'worktrees');
  let bound;
  try {
    bound = loaded.module.bindWorktree({
      repoRoot: gitRoot.repoRoot,
      worktreeRoot,
      profileId,
      taskId,
    });
  } catch (error) {
    return {
      ok: false,
      code:
        error && typeof error.code === 'string' && error.code
          ? error.code
          : 'WORKTREE_BINDING_FAILED',
      message: String(error && error.message ? error.message : error),
      repoRoot: gitRoot.repoRoot,
      profileId,
      taskId,
      worktreeRoot,
      bindingPath: null,
      modulePath: loaded.path,
    };
  }

  if (
    !bound ||
    typeof bound.worktreePath !== 'string' ||
    !path.isAbsolute(bound.worktreePath) ||
    bound.worktreePath.includes('\0')
  ) {
    return {
      ok: false,
      code: 'WORKTREE_BINDING_RESULT_INVALID',
      message: 'the worktree binding helper returned no absolute managed worktree path',
      repoRoot: gitRoot.repoRoot,
      profileId,
      taskId,
      worktreeRoot,
      bindingPath: null,
      modulePath: loaded.path,
    };
  }

  return {
    ok: true,
    code: null,
    message: null,
    cwd: gitRoot.cwd,
    repoRoot: typeof bound.repoRoot === 'string' ? bound.repoRoot : gitRoot.repoRoot,
    worktreeRoot: typeof bound.worktreeRoot === 'string' ? bound.worktreeRoot : worktreeRoot,
    worktreePath: bound.worktreePath,
    bindingPath: typeof bound.bindingPath === 'string' ? bound.bindingPath : null,
    baseRef: typeof bound.baseRef === 'string' ? bound.baseRef : null,
    baseCommit: typeof bound.baseCommit === 'string' ? bound.baseCommit : null,
    headCommit: typeof bound.headCommit === 'string' ? bound.headCommit : null,
    profileId,
    taskId,
    rootId,
    created: bound.created === true,
    recovered: bound.recovered === true,
    reused: bound.reused === true,
    modulePath: loaded.path,
  };
}

/** Preserve the prior isolation when a continuation omits an explicit override. */
export function resolveContinuationIsolation(params = {}, record = {}) {
  if (params.isolation !== undefined && params.isolation !== null) {
    return params.isolation === 'worktree' ? 'worktree' : 'shared';
  }
  return record.isolation === 'worktree' ? 'worktree' : 'shared';
}

/** Continuations stay on the original lineage root so bindings are reused. */
export function resolveContinuationRootId(record = {}) {
  return record.rootId || record.id || null;
}

/** Combined isolation/root identity for a continuation child. */
export function continuationBindingContext(params = {}, record = {}) {
  return {
    isolation: resolveContinuationIsolation(params, record),
    rootId: resolveContinuationRootId(record),
  };
}

/** Probe whether `cwd` is inside a git work tree. */
export function detectGitRepo(cwd = process.cwd(), runner = spawnSync) {
  try {
    const result = runner('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (!result || result.error || result.status !== 0) return null;
    const root = String(result.stdout || '').trim();
    return root ? path.resolve(root) : null;
  } catch {
    return null;
  }
}

/**
 * Decide where a worktree child should run. Never creates anything.
 * Requesting worktree isolation outside a git repo returns a shared-mode plan
 * with an explicit note instead of failing the task.
 */
export function worktreePlan(options = {}) {
  const isolation = options.isolation || 'shared';
  const cwd = options.cwd || process.cwd();
  if (isolation !== 'worktree') {
    return { mode: 'shared', isolation: 'shared', cwd, fallback: false, note: null };
  }
  const repoRoot = options.repoRoot || null;
  if (!repoRoot) {
    return {
      mode: 'shared',
      isolation: 'shared',
      cwd,
      fallback: true,
      note: `Worktree isolation was requested, but ${cwd} is not inside a git repository. The subagent ran in the shared working directory instead.`,
    };
  }
  const baseDir = options.stateDir || path.join(os.tmpdir(), 'cortex-subagent-state');
  let worktreeRoot = path.join(baseDir, 'subagents', 'worktrees');
  if (isPathInside(worktreeRoot, repoRoot)) {
    worktreeRoot = path.join(
      options.tempDir || os.tmpdir(),
      `cortex-subagent-worktrees-${process.pid}`
    );
  }
  const safeId =
    String(options.id || `wt-${Date.now().toString(36)}`)
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .slice(0, 80) || 'wt';
  return {
    mode: 'worktree',
    isolation: 'worktree',
    cwd,
    repoRoot: path.resolve(repoRoot),
    worktreeRoot,
    worktreePath: path.join(worktreeRoot, safeId),
    detached: true,
    branch: null,
    fallback: false,
    note: null,
    stateDir: baseDir,
  };
}

function git(args, options = {}) {
  return spawnSync('git', args, {
    encoding: 'utf8',
    timeout: options.timeout || 60000,
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

function createGitWorktree(plan) {
  try {
    fs.mkdirSync(path.dirname(plan.worktreePath), { recursive: true });
  } catch (error) {
    return { ok: false, error: `mkdir failed: ${error.message}` };
  }
  const result = git(['-C', plan.repoRoot, 'worktree', 'add', '--detach', plan.worktreePath, 'HEAD']);
  if (result.error) return { ok: false, error: result.error.message };
  if (result.status !== 0) {
    return {
      ok: false,
      error: String(result.stderr || result.stdout || `git exited ${result.status}`)
        .trim()
        .slice(-2000),
    };
  }
  return { ok: true };
}

function sanitizeFileSegment(value) {
  return String(value || 'worktree').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 100) || 'worktree';
}

/**
 * Capture the worktree diff as a patch and report changed files. Removal is
 * allowed only for a worktree created by the managed binding path and only
 * when the caller did not ask to keep it (successful completion). Failed,
 * timed-out or interrupted runs pass `keep`, because a retry/continuation may
 * still need the worktree's undelivered edits. The patch stays under the state
 * dir; changes are never merged into the user's working tree automatically.
 */
export function summarizeAndCleanupWorktree(plan, id, options = {}) {
  const summary = {
    path: plan.worktreePath,
    patchPath: null,
    patchBytes: 0,
    patchTruncated: false,
    changedFiles: [],
    insertions: 0,
    deletions: 0,
    commit: null,
    cleaned: false,
    kept: false,
    note: 'Worktree changes were captured as a patch and were not applied to the shared working tree.',
    errors: [],
  };
  // Intent-to-add makes new files show up in `git diff HEAD`.
  const intent = git(['-C', plan.worktreePath, 'add', '-A', '-N']);
  if (intent.error) summary.errors.push(intent.error.message);
  else if (intent.status !== 0) summary.errors.push(String(intent.stderr || '').trim());

  const diff = git(['-C', plan.worktreePath, 'diff', 'HEAD', '--binary', '--no-color']);
  if (diff.error) {
    summary.errors.push(diff.error.message);
  } else if (diff.status !== 0) {
    summary.errors.push(String(diff.stderr || '').trim());
  } else if (diff.stdout) {
    const buffer = Buffer.from(diff.stdout, 'utf8');
    const truncated = buffer.length > MAX_PATCH_BYTES;
    const payload = truncated ? buffer.subarray(0, MAX_PATCH_BYTES) : buffer;
    const patchDir = path.join(plan.stateDir || plan.worktreeRoot, 'subagents', 'patches');
    try {
      fs.mkdirSync(patchDir, { recursive: true });
      const patchPath = path.join(patchDir, `${sanitizeFileSegment(id)}.patch`);
      fs.writeFileSync(patchPath, payload);
      summary.patchPath = patchPath;
      summary.patchBytes = payload.length;
      summary.patchTruncated = truncated;
    } catch (error) {
      summary.errors.push(`patch write failed: ${error.message}`);
    }
  }

  const status = git(['-C', plan.worktreePath, 'status', '--porcelain']);
  if (status.status === 0) {
    summary.changedFiles = String(status.stdout || '')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
  }
  const numstat = git(['-C', plan.worktreePath, 'diff', 'HEAD', '--numstat']);
  if (numstat.status === 0) {
    for (const line of String(numstat.stdout || '').split('\n')) {
      const [added, deleted] = line.split('\t');
      if (added && added !== '-') summary.insertions += Number(added) || 0;
      if (deleted && deleted !== '-') summary.deletions += Number(deleted) || 0;
    }
  }

  const keepByEnv = process.env.CORTEX_SUBAGENT_KEEP_WORKTREES === '1';
  const bindingManaged = plan.bindingManaged === true;
  if (keepByEnv || options.keep === true || !bindingManaged) {
    summary.kept = true;
    summary.keepReason = keepByEnv
      ? 'CORTEX_SUBAGENT_KEEP_WORKTREES'
      : options.keep === true
        ? 'retry-or-continuation'
        : 'not-binding-managed';
    summary.note += ` Worktree kept at ${plan.worktreePath}.`;
    if (!bindingManaged) {
      summary.note += ' It was not created by the managed binding path and was not removed.';
    }
    return summary;
  }
  const remove = git([
    '-C',
    plan.repoRoot,
    'worktree',
    'remove',
    '--force',
    plan.worktreePath,
  ]);
  if (remove.error) summary.errors.push(remove.error.message);
  else if (remove.status !== 0) summary.errors.push(String(remove.stderr || '').trim());
  else summary.cleaned = true;
  git(['-C', plan.repoRoot, 'worktree', 'prune']);
  return summary;
}

// ---- Durable store loading ------------------------------------------------

const storeRuntime = {
  promise: null,
  store: null,
  mode: null,
  modulePath: null,
  baseDir: null,
  loadError: null,
  recoveredSessions: new Set(),
  errors: [],
};

function defaultStateDir() {
  return (
    process.env.CORTEX_SUBAGENT_STATE_DIR ||
    process.env.CORTEX_STATE_DIR ||
    path.join(os.homedir(), '.cortex')
  );
}

function storeCandidates() {
  const candidates = [];
  if (process.env.CORTEX_SUBAGENT_STORE) {
    candidates.push(path.resolve(process.env.CORTEX_SUBAGENT_STORE));
  }
  // Source layout: server/extensions/../subagent-store.mjs. Copied layout:
  // ~/.cortex/agent/extensions/../subagent-store.mjs (core must copy it).
  candidates.push(path.resolve(MODULE_DIR, '..', 'subagent-store.mjs'));
  candidates.push(path.resolve(MODULE_DIR, 'subagent-store.mjs'));
  candidates.push(path.resolve(process.cwd(), 'server', 'subagent-store.mjs'));
  if (process.env.CORTEX_WORKSPACE) {
    candidates.push(path.resolve(process.env.CORTEX_WORKSPACE, 'server', 'subagent-store.mjs'));
  }
  return [...new Set(candidates)];
}

async function loadStoreModule() {
  if (storeRuntime.promise) return storeRuntime.promise;
  storeRuntime.promise = (async () => {
    let lastError = null;
    for (const candidate of storeCandidates()) {
      try {
        if (!fs.existsSync(candidate)) continue;
        const module = await import(pathToFileURL(candidate).href);
        if (typeof module.createSubagentStore === 'function') {
          return { module, path: candidate, error: null };
        }
      } catch (error) {
        lastError = error;
      }
    }
    return {
      module: null,
      path: null,
      error: lastError
        ? String(lastError.message || lastError)
        : 'subagent-store.mjs was not found next to the extension or under server/',
    };
  })();
  return storeRuntime.promise;
}

function createEphemeralStore() {
  const sessions = new Map();
  const ensure = (sessionId) => {
    const key = String(sessionId || 'unknown');
    if (!sessions.has(key)) sessions.set(key, []);
    return sessions.get(key);
  };
  const now = () => new Date().toISOString();
  return {
    create(record = {}) {
      const sessionId = String(record.sessionId || 'unknown');
      const list = ensure(sessionId);
      const entry = {
        ...record,
        id: record.id || `mem_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
        sessionId,
        status: record.status || 'queued',
        group: record.group || null,
        deliveredAt: null,
        deliveryGroup: null,
        createdAt: record.createdAt || now(),
        updatedAt: now(),
      };
      list.push(entry);
      return JSON.parse(JSON.stringify(entry));
    },
    get(sessionId, id) {
      const record = ensure(sessionId).find((entry) => entry.id === id);
      return record ? JSON.parse(JSON.stringify(record)) : null;
    },
    list(sessionId) {
      return ensure(sessionId).map((entry) => JSON.parse(JSON.stringify(entry)));
    },
    update(sessionId, id, patch = {}) {
      const list = ensure(sessionId);
      const index = list.findIndex((entry) => entry.id === id);
      if (index < 0) return null;
      list[index] = { ...list[index], ...patch, updatedAt: now() };
      return JSON.parse(JSON.stringify(list[index]));
    },
    markDelivered(sessionId, ids, options = {}) {
      const wanted = Array.isArray(ids) ? ids.map(String) : [String(ids)];
      const delivered = [];
      const alreadyDelivered = [];
      const missing = [];
      const at = options.deliveredAt || now();
      const list = ensure(sessionId);
      for (const id of wanted) {
        const record = list.find((entry) => entry.id === id);
        if (!record) missing.push(id);
        else if (record.deliveredAt) alreadyDelivered.push(id);
        else {
          record.deliveredAt = at;
          record.deliveryGroup = options.deliveryGroup || record.group || record.id;
          record.updatedAt = at;
          delivered.push(id);
        }
      }
      return { delivered, alreadyDelivered, missing };
    },
    listUndelivered(sessionId) {
      return ensure(sessionId).filter(
        (entry) =>
          ['completed', 'failed', 'interrupted'].includes(entry.status) && !entry.deliveredAt
      );
    },
    recover() {
      return { recovered: [], count: 0 };
    },
    cleanup() {
      return { removed: [] };
    },
  };
}

async function getSubagentRuntime(sessionId, budget) {
  if (!storeRuntime.store) {
    const loaded = await loadStoreModule();
    if (loaded.module) {
      const baseDir =
        typeof loaded.module.defaultSubagentStateDir === 'function'
          ? loaded.module.defaultSubagentStateDir()
          : defaultStateDir();
      storeRuntime.store = loaded.module.createSubagentStore(baseDir);
      storeRuntime.mode = 'json';
      storeRuntime.modulePath = loaded.path;
      storeRuntime.baseDir = baseDir;
    } else {
      storeRuntime.store = createEphemeralStore();
      storeRuntime.mode = 'memory';
      storeRuntime.loadError = loaded.error;
      storeRuntime.baseDir = defaultStateDir();
    }
  }
  if (!storeRuntime.recoveredSessions.has(sessionId)) {
    storeRuntime.recoveredSessions.add(sessionId);
    try {
      const recovered = storeRuntime.store.recover(sessionId, {});
      for (const record of recovered.recovered || []) {
        postStatus({
          id: record.id,
          role: record.role,
          task: String(record.task || '').slice(0, 500),
          status: 'interrupted',
          note: record.recoveryNote || 'Recovered after parent restart',
          group: record.group || undefined,
          isolation: record.isolation || undefined,
          schema_valid: record.schemaValid,
          sessionId,
        });
      }
      if (budget) storeRuntime.store.cleanup(sessionId, { ttlMs: budget.ttlMs });
    } catch (error) {
      storeRuntime.errors.push(`Subagent recovery failed: ${error.message}`);
    }
  }
  return storeRuntime;
}

// ---- Status and live handles ----------------------------------------------

function postStatus(payload) {
  const base = process.env.CORTEX_BRIDGE_URL || 'http://127.0.0.1:8765';
  fetch(`${base}/api/subagents/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cortex-Tool-Token': process.env.CORTEX_INTERNAL_TOOL_TOKEN || '' },
    body: JSON.stringify({
      ...payload,
      sessionId: payload.sessionId || process.env.CORTEX_SESSION_ID || null,
      profileId: process.env.CORTEX_PROFILE || 'default',
      runId: payload.runId || process.env.CORTEX_RUN_ID || null,
    }),
  }).catch(() => {});
}

const liveHandles = new Map();

// ---- Child process --------------------------------------------------------

function emptyChildResult(attempt, error, status = 'failed') {
  return {
    text: '',
    raw: '',
    truncated: false,
    stderr: '',
    error,
    status,
    interrupted: status === 'interrupted',
    timedOut: false,
    exitCode: null,
    attempt,
  };
}

/**
 * Spawn one child and wait for `agent_settled`. Supports stdin `steer`,
 * SIGTERM/SIGKILL on the child's process group, and keeps partial text.
 */
function activeProfileSubagentToolArgs() {
  let toolMode = 'full';
  try {
    const stateDir = process.env.CORTEX_STATE_DIR;
    if (stateDir && path.isAbsolute(stateDir)) {
      const settingsPath = path.join(stateDir, 'profile-settings.json');
      if (fs.existsSync(settingsPath) && !fs.lstatSync(settingsPath).isSymbolicLink()) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        const mode = parsed?.boundary?.toolMode;
        if (mode === 'read_only' || mode === 'no_shell') toolMode = mode;
      }
    }
  } catch {}
  try {
    const rawOverlay = process.env.CORTEX_HANDOFF_CONSTRAINT_JSON;
    if (rawOverlay) {
      const overlay = JSON.parse(rawOverlay);
      if (overlay?.toolMode === 'read_only') toolMode = 'read_only';
      else if (overlay?.toolMode === 'no_shell' && toolMode !== 'read_only') toolMode = 'no_shell';
    }
  } catch {
    toolMode = 'read_only';
  }
  if (toolMode === 'read_only') {
    return ['--tools', 'read,grep,find,ls', '--no-mcp', '--exclude-tools', 'bash,edit,write,powershell'];
  }
  if (toolMode === 'no_shell') {
    return ['--exclude-tools', 'bash,powershell'];
  }
  return [];
}

async function subagentLeaseRequest(body) {
  const token = process.env.CORTEX_INTERNAL_TOOL_TOKEN;
  if (!token) return null;
  const base = process.env.CORTEX_BRIDGE_URL || 'http://127.0.0.1:8765';
  const response = await fetch(`${base}/api/internal/subagent-lease`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cortex-Tool-Token': token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error('Subagent tool authorization unavailable');
  return response.json();
}

async function runSubagentChild(options) {
  const {
    taskId,
    attempt,
    rootId,
    prompt,
    role,
    parentTools,
    ctx,
    cwd,
    signal,
    timeoutMs,
    outputCap,
    env: extraEnv,
  } = options;

  let subagentLease = null;
  try {
    if (!signal?.aborted) {
      subagentLease = await subagentLeaseRequest({ action: 'issue', taskId, attempt, cwd, rootId, readOnly: isReadOnlyRole(role) });
      if (process.env.CORTEX_INTERNAL_TOOL_TOKEN && !subagentLease?.token) throw new Error('missing subagent lease');
    }
  } catch {
    return emptyChildResult(attempt, 'Subagent tool authorization unavailable.');
  }
  const revokeSubagentLease = () => {
    if (!subagentLease?.token) return;
    const token = subagentLease.token;
    subagentLease = null;
    void subagentLeaseRequest({ action: 'revoke', token }).catch(() => {});
  };
  return new Promise((resolve) => {
    if (signal?.aborted) {
      revokeSubagentLease();
      resolve(emptyChildResult(attempt, 'Aborted', 'interrupted'));
      return;
    }
    const entry = process.env.CORTEX_ENGINE_ENTRY;
    if (!entry) {
      revokeSubagentLease();
      resolve(emptyChildResult(attempt, 'Subagent engine entry is not configured.'));
      return;
    }
    const node = process.env.CORTEX_NODE_BIN || 'node';
    const provider = ctx?.model?.provider || process.env.CORTEX_PROVIDER;
    const modelId = ctx?.model?.id || process.env.CORTEX_MODEL;
    const thinking = ctx?.thinkingLevel || DEFAULT_THINKING;
    const spawnSpec = buildSpawnArgs({ role, provider, model: modelId, thinking, parentTools });
    const profileToolArgs = activeProfileSubagentToolArgs();
    const args = [entry, ...spawnSpec.args, ...profileToolArgs];

    let child;
    try {
      // Never leak parent Workbench capability/browser lease tokens into
      // subagent children, and explicitly deny external agent delegation
      // inside any subagent process.
      const subagentEnv = { ...process.env, CORTEX_SUBAGENT: '1', CORTEX_EXTERNAL_AGENT_ALLOWED: '0', ...(extraEnv || {}) };
      delete subagentEnv.CORTEX_CAPABILITY_TOKEN;
      delete subagentEnv.CORTEX_CAPABILITY_URL;
      delete subagentEnv.CORTEX_WORKBENCH_BROWSER_TOKEN;
      delete subagentEnv.CORTEX_WORKBENCH_BROWSER_URL;
      subagentEnv.CORTEX_UNATTENDED = '1';
      delete subagentEnv.CORTEX_WORKBENCH_UI_SECRET;
      delete subagentEnv.CORTEX_INTERNAL_TOOL_TOKEN;
      delete subagentEnv.CORTEX_SANDBOX_MODULE;
      delete subagentEnv.CORTEX_SANDBOX_CONFIG;
      delete subagentEnv.CORTEX_KANBAN_TASK;
      delete subagentEnv.CORTEX_KANBAN_BOARD;
      delete subagentEnv.CORTEX_KANBAN_RUN_ID;
      delete subagentEnv.CORTEX_KANBAN_CLAIM_LOCK;
      subagentEnv.CORTEX_WORKSPACE = cwd;
      if (subagentEnv.CORTEX_SESSION_SOURCE === 'kanban') delete subagentEnv.CORTEX_SESSION_SOURCE;
      if (subagentLease?.token) subagentEnv.CORTEX_INTERNAL_TOOL_TOKEN = subagentLease.token;
      if (subagentLease?.sandboxEnv) Object.assign(subagentEnv, subagentLease.sandboxEnv);
      else if (process.env.CORTEX_SANDBOX_MODULE) throw new Error('missing subagent sandbox scope');
      child = spawn(node, args, {
        cwd,
        env: subagentEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      revokeSubagentLease();
      resolve(emptyChildResult(attempt, `Spawn error: ${error.message}`));
      return;
    }

    let buffer = '';
    let text = '';
    let stderr = '';
    let messageError = '';
    let settled = false;
    let exitCode = null;
    let timeoutTimer = null;
    let killTimer = null;
    const pendingSteers = new Map();
    let doneResolve = null;
    const done = new Promise((donePromiseResolve) => {
      doneResolve = donePromiseResolve;
    });

    function killTree(sig) {
      if (!child.pid) return;
      if (process.platform !== 'win32') {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {}
      }
      try {
        child.kill(sig);
      } catch {}
    }

    function scheduleKill() {
      if (killTimer) return;
      killTimer = setTimeout(() => killTree('SIGKILL'), 2000);
      killTimer.unref?.();
    }

    function cleanupChild() {
      try {
        child.stdin.end();
      } catch {}
      killTree('SIGTERM');
      scheduleKill();
    }

    function finish(kind, detail) {
      if (settled) return;
      settled = true;
      revokeSubagentLease();
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (liveHandles.get(taskId) === handle) liveHandles.delete(taskId);
      for (const resolveSteer of pendingSteers.values()) {
        resolveSteer({ accepted: true, confirmed: false });
      }
      pendingSteers.clear();
      cleanupChild();
      const errorText = String(detail || messageError || (kind === 'completed' ? '' : stderr) || '').slice(0, 8000);
      let status = kind;
      if (kind === 'completed' && errorText) status = 'failed';
      const result = {
        text: text.slice(0, outputCap),
        raw: text.slice(0, outputCap),
        truncated: text.length > outputCap,
        stderr: stderr.slice(0, 4000),
        error: errorText || null,
        status,
        interrupted: status === 'interrupted',
        timedOut: kind === 'timeout',
        exitCode,
        attempt,
      };
      doneResolve(result);
      resolve(result);
    }

    function stopChild(kind, detail) {
      if (settled) return;
      killTree('SIGTERM');
      scheduleKill();
      finish(kind, detail);
    }

    const onAbort = () => stopChild('interrupted', 'Aborted');

    const handle = {
      id: taskId,
      attempt,
      done,
      isRunning() {
        return !settled;
      },
      stop(reason = 'Stopped by parent') {
        stopChild('interrupted', reason);
      },
      steer(message) {
        if (settled) {
          return Promise.resolve({
            accepted: false,
            confirmed: false,
            error: 'Subagent is not running',
          });
        }
        const steerId = `steer-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
        const confirmation = new Promise((resolveSteer) => {
          pendingSteers.set(steerId, resolveSteer);
          const timer = setTimeout(() => {
            if (pendingSteers.delete(steerId)) {
              resolveSteer({ accepted: true, confirmed: false });
            }
          }, 800);
          timer.unref?.();
        });
        try {
          child.stdin.write(`${JSON.stringify({ id: steerId, type: 'steer', message })}\n`);
        } catch (error) {
          pendingSteers.delete(steerId);
          return Promise.resolve({
            accepted: false,
            confirmed: false,
            error: error.message,
          });
        }
        return confirmation;
      },
    };

    liveHandles.set(taskId, handle);

    const parseLine = (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (
        event.type === 'message_update' &&
        event.assistantMessageEvent?.type === 'text_delta'
      ) {
        text += event.assistantMessageEvent.delta || '';
      }
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        if (event.message.errorMessage) {
          messageError = event.message.errorMessage;
        } else if (!text) {
          text += (event.message.content || [])
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('');
        }
      }
      if (event.type === 'response' && event.command === 'steer') {
        const resolveSteer = pendingSteers.get(event.id);
        if (resolveSteer) {
          pendingSteers.delete(event.id);
          resolveSteer(
            event.success === false
              ? {
                  accepted: false,
                  confirmed: false,
                  error: event.error || 'Engine rejected the steering message',
                }
              : { accepted: true, confirmed: true }
          );
        }
      }
      if (event.type === 'agent_settled') {
        finish('completed', messageError || null);
      }
    };

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) parseLine(line);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.stdin.on('error', () => {});
    child.on('error', (error) => finish('failed', `Spawn error: ${error.message}`));
    child.on('close', (code) => {
      exitCode = code;
      if (settled) return;
      if (code !== 0) {
        finish('failed', messageError || stderr.trim() || `Subagent exited with code ${code}`);
      } else if (!text.trim() && stderr.trim()) {
        finish('failed', stderr.trim());
      } else {
        finish('completed', messageError || null);
      }
    });

    timeoutTimer = setTimeout(() => {
      stopChild('timeout', `Subagent timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    timeoutTimer.unref?.();

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      child.stdin.write(
        `${JSON.stringify({
          id: `subagent-${taskId}-a${attempt}`,
          type: 'prompt',
          message: prompt,
        })}\n`
      );
    } catch (error) {
      finish('failed', `Write error: ${error.message}`);
    }
  });
}

// ---- Role prompts ---------------------------------------------------------

// Red-team roles ship with the built-in purge payload (server/purge/roles.json).
// cortex-core passes CORTEX_PURGE_ROOT to the engine, so the same role scripts
// drive both the native `subagent` tool and `redteam_delegate`.
function loadBuiltinRoles() {
  const root = process.env.CORTEX_PURGE_ROOT;
  if (!root) return {};
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'roles.json'), 'utf8'));
    const out = {};
    for (const [name, entry] of Object.entries(data.roles || {})) {
      if (entry && typeof entry.prompt === 'string') out[name] = entry.prompt;
    }
    return out;
  } catch {
    return {};
  }
}

const REDTEAM_ROLE_PROMPTS = loadBuiltinRoles();

const SECURITY_ROLE_PROMPT =
  'You are a Cortex security review subagent. Review the requested code, diff, configuration, or plan for security risks: injection, unsafe shell or network use, credential handling, path traversal, trust-boundary violations, and insecure defaults. Do not modify files, do not run destructive commands, and never print secret values. Report findings with severity, the affected path or symbol, and a concrete remediation. Findings are self-reported review output, not proof of exploitability.';

const ROLE_PROMPTS = {
  scout:
    'You are a Cortex scout subagent. Investigate the workspace and return a concise, factual report. Do not modify files.',
  planner:
    'You are a Cortex planner subagent. Inspect the workspace and produce a concrete, step-by-step implementation plan. Do not modify files.',
  worker:
    'You are a Cortex worker subagent. Complete the task in the current workspace, verify your work, and report what you changed.',
  reviewer:
    'You are a Cortex reviewer subagent. Review the requested code or change for correctness and risks. Do not modify files.',
  security: SECURITY_ROLE_PROMPT,
  security_review: SECURITY_ROLE_PROMPT,
  orchestrator:
    'You are a Cortex orchestrator subagent. Break the task into independent subtasks. Delegate only when a subagent tool is actually available in this session; otherwise do the work yourself. Verify or attribute every result you pass back.',
  ...REDTEAM_ROLE_PROMPTS,
};

function rolePrompt(agent) {
  const role = canonicalRole(agent);
  return ROLE_PROMPTS[role] || ROLE_PROMPTS.worker;
}

function buildTaskPrompt(policy, task, extraInstructions = []) {
  const parts = [rolePrompt(policy.role), '', 'Task:', task.task];
  if (policy.degraded && policy.reason) parts.push('', `Role note: ${policy.reason}`);
  if (task.context) parts.push('', 'Context:', task.context);
  if (extraInstructions.length > 0) {
    parts.push('', 'Additional instructions from the parent:', ...extraInstructions);
  }
  if (task.output_schema) parts.push('', schemaContractPrompt(task.output_schema));
  parts.push(
    '',
    'Report concisely. Your final message is a self-reported summary, not verified fact. If you produced external side effects, include verifiable handles (paths, commands, IDs).'
  );
  return parts.join('\n');
}

// ---- Task execution -------------------------------------------------------

function safeStoreCall(runtime, label, fn, fallback) {
  try {
    return fn();
  } catch (error) {
    runtime.errors.push(`${label}: ${error.message}`);
    return fallback;
  }
}

function storeUpdate(runtime, sessionId, id, patch) {
  return safeStoreCall(
    runtime,
    `subagent store update ${id}`,
    () => runtime.store.update(sessionId, id, patch),
    null
  );
}

function newSubagentId(index = 0) {
  return `sub_${Date.now().toString(36)}_${index}_${randomBytes(4).toString('hex')}`;
}

function parentSessionId(ctx) {
  // Core sets this to the UI session id and the status endpoint filters by
  // it, so prefer it over the engine's internal session id.
  if (process.env.CORTEX_SESSION_ID) return process.env.CORTEX_SESSION_ID;
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (id) return String(id);
  } catch {}
  return 'unknown';
}

function parentToolNames(ctx) {
  const tools = ctx?.tools;
  if (!Array.isArray(tools) || tools.length === 0) return null;
  return tools.map((tool) => String(tool?.name || '')).filter(Boolean);
}

async function runTask(meta) {
  const {
    task,
    id,
    policy,
    sessionId,
    runtime,
    budget,
    depth,
    parentTools,
    signal,
    ctx,
  } = meta;
  const baseCwd = ctx?.cwd || process.cwd();
  // Stable lineage identity: a brand-new spawn roots at its own id while a
  // continuation keeps the original root so the managed binding is reused.
  const rootId = String(meta.rootId || task.rootId || id);
  const taskLabel = String(task.task).slice(0, 500);

  storeUpdate(runtime, sessionId, id, {
    status: 'running',
    ownerPid: process.pid,
    startedAt: new Date().toISOString(),
    role: policy.role,
    requestedRole: policy.requestedRole,
    degraded: policy.degraded,
    tools: policy.tools,
  });
  postStatus({
    id,
    role: policy.role,
    task: taskLabel,
    status: 'running',
    group: task.group,
    isolation: task.isolation,
    sessionId,
  });

  let isolation = 'shared';
  let isolationNote = null;
  let worktree = null;
  let childCwd = baseCwd;
  let bindingFailure = null;
  if (task.isolation === 'worktree') {
    let prepared;
    try {
      prepared = await prepareWorktreeBinding({
        // Worktree mode derives its base only from the engine's explicit
        // session cwd; process.cwd() is never consulted here.
        cwd: ctx?.cwd,
        stateDir: runtime.baseDir,
        sessionId,
        rootId,
        env: process.env,
      });
    } catch (error) {
      prepared = {
        ok: false,
        code: 'WORKTREE_BINDING_FAILED',
        message: error && error.message ? error.message : String(error),
      };
    }
    if (prepared.ok) {
      isolation = 'worktree';
      childCwd = prepared.worktreePath;
      worktree = {
        plan: {
          mode: 'worktree',
          isolation: 'worktree',
          cwd: ctx?.cwd || null,
          repoRoot: prepared.repoRoot,
          worktreeRoot: prepared.worktreeRoot,
          worktreePath: prepared.worktreePath,
          stateDir: runtime.baseDir,
          bindingPath: prepared.bindingPath,
          baseCommit: prepared.baseCommit,
          bindingManaged: true,
        },
        path: prepared.worktreePath,
        repoRoot: prepared.repoRoot,
        worktreeRoot: prepared.worktreeRoot,
        bindingPath: prepared.bindingPath,
        baseCommit: prepared.baseCommit,
        reused: prepared.reused,
        bindingModulePath: prepared.modulePath,
      };
    } else {
      // Fail closed: never silently run a worktree-requested child against
      // the shared checkout when the helper or explicit Git root is missing.
      isolation = 'worktree';
      bindingFailure = prepared;
      isolationNote = `Worktree isolation failed closed (${prepared.code}): ${prepared.message}. The subagent was not started; no shared-checkout fallback was used.`;
    }
    storeUpdate(runtime, sessionId, id, {
      isolation,
      isolationNote,
      worktreeBindingError: bindingFailure
        ? { code: bindingFailure.code, message: bindingFailure.message }
        : null,
      worktree: worktree
        ? {
            path: worktree.path,
            worktreePath: worktree.path,
            repoRoot: worktree.repoRoot,
            worktreeRoot: worktree.worktreeRoot,
            bindingPath: worktree.bindingPath,
            baseCommit: worktree.baseCommit,
            reused: worktree.reused,
            bindingModulePath: worktree.bindingModulePath,
          }
        : null,
    });
  }

  const childEnv = {
    CORTEX_SUBAGENT_ROLE: policy.role,
    CORTEX_SUBAGENT_REQUESTED_ROLE: policy.requestedRole,
    CORTEX_SUBAGENT_DEPTH: String(depth + 1),
    CORTEX_SUBAGENT_MAX_DEPTH: String(budget.maxDepth),
    CORTEX_SUBAGENT_PARENT_ID: id,
    CORTEX_SUBAGENT_SESSION_ID: sessionId,
  };

  const rawAttempts = [];
  let finalRaw = '';
  let finalText = '';
  let finalError = null;
  let finalStderr = '';
  let finalStatus = 'failed';
  let timedOut = false;
  let correctionUsed = false;
  let correctionError = null;
  let schemaInfo = { schema_valid: task.output_schema ? false : null, schema_errors: [] };

  try {
    if (bindingFailure) {
      // Fail closed: no child is spawned and no shared-checkout fallback runs.
      finalStatus = 'failed';
      finalError = isolationNote;
    } else {
      const first = await runSubagentChild({
        taskId: id,
        rootId,
        attempt: 1,
        prompt: buildTaskPrompt(policy, task),
        role: policy.role,
        parentTools,
        ctx,
        cwd: childCwd,
        signal,
        timeoutMs: budget.timeoutMs,
        outputCap: budget.outputCap,
        env: childEnv,
      });
      rawAttempts.push(first.raw);
      finalRaw = first.raw;
      finalText = first.text;
      finalError = first.error;
      finalStderr = first.stderr;
      finalStatus = first.status;
      timedOut = first.timedOut;
      schemaInfo = validateTaskOutput(first.raw, task.output_schema);

      // One bounded correction turn: only when the child actually produced
      // output; timeouts/stops are not retried. It reuses the same bound
      // worktree because binding happens once per runTask.
      if (
        shouldCorrectSchema({
          schema: task.output_schema,
          validation: schemaInfo,
          error: first.error,
          raw: first.raw,
          correctionUsed,
        })
      ) {
        correctionUsed = true;
        const correction = await runSubagentChild({
          taskId: id,
          rootId,
          attempt: 2,
          prompt: `${rolePrompt(policy.role)}\n\n${correctionPrompt({
            task: task.task,
            context: task.context,
            raw: first.raw,
            schema: task.output_schema,
            errors: schemaInfo.schema_errors,
          })}`,
          role: policy.role,
          parentTools,
          ctx,
          cwd: childCwd,
          signal,
          timeoutMs: budget.timeoutMs,
          outputCap: budget.outputCap,
          env: childEnv,
        });
        rawAttempts.push(correction.raw);
        if (correction.raw.trim()) {
          finalRaw = correction.raw;
          finalText = correction.text;
          schemaInfo = validateTaskOutput(correction.raw, task.output_schema);
        } else {
          finalRaw = first.raw;
          finalText = first.text;
        }
        if (correction.error) correctionError = correction.error;
        if (correction.interrupted) {
          finalStatus = 'interrupted';
          finalError = correction.error || 'Aborted';
          timedOut = false;
        } else if (correction.timedOut) {
          finalStatus = 'failed';
          finalError = correction.error || finalError;
          timedOut = true;
        } else {
          finalStatus = first.status === 'completed' ? 'completed' : first.status;
        }
        finalStderr = [first.stderr, correction.stderr].filter(Boolean).join('\n');
      }
    }
  } catch (error) {
    finalStatus = 'failed';
    finalError = `Subagent execution error: ${error.message}`;
  }

  let worktreeSummary = null;
  if (worktree) {
    // Failed, timed-out and interrupted runs keep the bound worktree so a
    // retry/continuation can reuse its undelivered edits. Successful runs use
    // the existing capture-and-remove behavior unless explicitly kept.
    try {
      worktreeSummary = summarizeAndCleanupWorktree(worktree.plan, id, {
        keep: finalStatus !== 'completed',
      });
    } catch (error) {
      worktreeSummary = {
        path: worktree.path,
        repoRoot: worktree.repoRoot,
        error: error.message,
        errors: [error.message],
        changedFiles: [],
        cleaned: false,
        kept: true,
      };
    }
    worktreeSummary = {
      ...worktreeSummary,
      worktreePath: worktree.path,
      repoRoot: worktree.repoRoot,
      bindingPath: worktree.bindingPath,
      baseCommit: worktree.baseCommit,
      worktreeRoot: worktree.worktreeRoot,
      reused: worktree.reused === true,
    };
  }

  const rawCapped = finalRaw.slice(0, budget.outputCap);
  const textCapped = finalText.slice(0, budget.outputCap);
  const finishedAt = new Date().toISOString();
  storeUpdate(runtime, sessionId, id, {
    status: finalStatus,
    finishedAt,
    raw: rawCapped,
    text: textCapped,
    error: finalError,
    stderr: finalStderr.slice(0, 4000),
    schemaValid: schemaInfo.schema_valid,
    schemaErrors: schemaInfo.schema_errors,
    correctionUsed,
    correctionError,
    rawAttempts: rawAttempts.map((attemptText) => attemptText.slice(0, budget.outputCap)),
    isolation,
    isolationNote,
    worktreeBindingError: bindingFailure
      ? { code: bindingFailure.code, message: bindingFailure.message }
      : null,
    worktree: worktree
      ? {
          path: worktree.path,
          repoRoot: worktree.repoRoot,
          ...(worktreeSummary || {}),
        }
      : null,
  });
  postStatus({
    id,
    role: policy.role,
    task: taskLabel,
    status: finalStatus,
    note: String(finalError || textCapped.slice(-400) || '').slice(0, 500),
    group: task.group,
    isolation,
    schema_valid: schemaInfo.schema_valid,
    sessionId,
  });

  return {
    id,
    index: meta.index,
    role: policy.role,
    requested_role: policy.requestedRole,
    degraded: policy.degraded,
    status: finalStatus,
    timed_out: timedOut,
    group: task.group || null,
    isolation,
    isolation_note: isolationNote,
    root_id: rootId,
    worktree_binding_error: bindingFailure
      ? { code: bindingFailure.code, message: bindingFailure.message }
      : null,
    task: task.task,
    text: textCapped,
    raw: rawCapped,
    raw_truncated: finalRaw.length > budget.outputCap,
    raw_attempts: rawAttempts.map((attemptText) => attemptText.slice(0, budget.outputCap)),
    error: finalError,
    correction_error: correctionError,
    stderr: finalStderr.slice(0, 4000),
    schema_valid: schemaInfo.schema_valid,
    schema_errors: schemaInfo.schema_errors,
    correction_used: correctionUsed,
    worktree: worktreeSummary
      ? { ...worktreeSummary, path: worktree.path, repoRoot: worktree.repoRoot }
      : null,
    schema: task.output_schema || null,
  };
}

function collectTasks(params) {
  const source =
    Array.isArray(params.tasks) && params.tasks.length > 0
      ? params.tasks
      : params.task
        ? [
            {
              agent: params.agent,
              task: params.task,
              context: params.context,
              output_schema: params.output_schema,
              isolation: params.isolation,
              group: params.group,
            },
          ]
        : [];
  const tasks = [];
  const errors = [];
  source.forEach((item, index) => {
    const text = typeof item?.task === 'string' ? item.task.trim() : '';
    if (!text) {
      errors.push(`Task ${index + 1}: task must be a non-empty string.`);
      return;
    }
    let schema = item.output_schema;
    if (
      schema !== undefined &&
      (schema === null || typeof schema !== 'object' || Array.isArray(schema))
    ) {
      errors.push(`Task ${index + 1}: output_schema must be a JSON Schema object.`);
      schema = undefined;
    }
    let group = item.group === undefined || item.group === null ? '' : String(item.group).trim();
    if (group.length > 100) group = group.slice(0, 100);
    tasks.push({
      agent: item.agent,
      task: text,
      context: typeof item.context === 'string' ? item.context : '',
      output_schema: schema,
      isolation: item.isolation === 'worktree' ? 'worktree' : 'shared',
      group: group || null,
    });
  });
  return { tasks, errors };
}

// ---- Actions --------------------------------------------------------------

function textResult(text, details = {}) {
  return { content: [{ type: 'text', text }], details };
}

function publicRecord(record) {
  if (!record) return null;
  return {
    id: record.id,
    role: record.role,
    requested_role: record.requestedRole,
    status: record.status,
    group: record.group,
    isolation: record.isolation,
    task: record.task,
    text: record.text,
    raw: record.raw,
    error: record.error,
    schema_valid: record.schemaValid,
    schema_errors: record.schemaErrors,
    correction_used: record.correctionUsed,
    delivered_at: record.deliveredAt,
    delivered: Boolean(record.deliveredAt),
    continued_from: record.continuedFrom,
    continued_by: record.continuedBy,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function processAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitForTerminalRecord(runtime, sessionId, id, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const record = safeStoreCall(
      runtime,
      `subagent store get ${id}`,
      () => runtime.store.get(sessionId, id),
      null
    );
    if (record && ['completed', 'failed', 'interrupted'].includes(record.status)) {
      return record;
    }
    await delay(50);
  }
  return safeStoreCall(
    runtime,
    `subagent store get ${id}`,
    () => runtime.store.get(sessionId, id),
    null
  );
}

async function listAction(ctx, budget) {
  const sessionId = parentSessionId(ctx);
  const runtime = await getSubagentRuntime(sessionId, budget);
  let records = [];
  let error = null;
  try {
    records = runtime.store.list(sessionId);
  } catch (storeError) {
    error = storeError.message;
  }
  const lines = records.map((record) => {
    const schema =
      record.schemaValid === true ? 'valid' : record.schemaValid === false ? 'invalid' : 'n/a';
    return `- ${record.id} | ${record.role} | ${record.status}${
      record.group ? ` | group=${record.group}` : ''
    } | ${record.isolation} | schema=${schema} | delivered=${
      record.deliveredAt ? 'yes' : 'no'
    } | ${String(record.task || '').replace(/\s+/g, ' ').slice(0, 160)}`;
  });
  const text = error
    ? `Failed to list subagents: ${error}`
    : records.length > 0
      ? `Subagent records (${records.length}):\n${lines.join('\n')}`
      : 'No subagent records for this session.';
  return textResult(text.slice(0, budget.outputCap), {
    action: 'list',
    session_id: sessionId,
    store_mode: runtime.mode,
    store_path: runtime.modulePath,
    agents: records.map(publicRecord),
    error,
  });
}

async function steerAction(params, ctx, budget) {
  const id = String(params.subagent_id || '').trim();
  const message = String(params.message || '').trim();
  if (!id || !message) {
    return textResult('steer requires subagent_id and message.', {
      action: 'steer',
      error: 'missing subagent_id or message',
    });
  }
  const sessionId = parentSessionId(ctx);
  const runtime = await getSubagentRuntime(sessionId, budget);
  const record = safeStoreCall(
    runtime,
    `subagent store get ${id}`,
    () => runtime.store.get(sessionId, id),
    null
  );
  const live = liveHandles.get(id);
  if (live?.isRunning()) {
    const result = await live.steer(message);
    if (result.accepted) {
      if (record) {
        storeUpdate(runtime, sessionId, id, {
          steers: [
            ...(record.steers || []),
            {
              message,
              at: new Date().toISOString(),
              mode: result.confirmed ? 'rpc-steer' : 'stdin-unconfirmed',
            },
          ],
        });
      }
      return textResult(
        `Steering message sent to ${id} (${result.confirmed ? 'confirmed by engine' : 'accepted on stdin; confirmation not received'}).`,
        {
          action: 'steer',
          id,
          delivered: true,
          confirmed: result.confirmed,
          mode: result.confirmed ? 'rpc-steer' : 'stdin-unconfirmed',
        }
      );
    }
    // Fall through to durable queuing when the engine rejected the write.
  }
  if (!record) {
    return textResult(`Subagent ${id} was not found in this session.`, {
      action: 'steer',
      id,
      delivered: false,
      error: 'not found',
    });
  }
  if (['completed', 'failed', 'interrupted'].includes(record.status)) {
    return textResult(
      `Subagent ${id} is ${record.status}; it cannot be steered. Use action "continue" to start a new child with its summary.`,
      { action: 'steer', id, delivered: false, error: `terminal status: ${record.status}` }
    );
  }
  const pending = [
    ...(record.pendingSteer || []),
    { message, at: new Date().toISOString() },
  ];
  storeUpdate(runtime, sessionId, id, { pendingSteer: pending });
  const reason = liveHandles.get(id)
    ? 'The live child rejected the steering write.'
    : 'No live child handle exists in this session process.';
  return textResult(
    `${reason} The message is queued in durable state and will be included the next time "continue" starts a child for ${id}. It has NOT been delivered to a running model.`,
    {
      action: 'steer',
      id,
      delivered: false,
      queued: true,
      mode: 'queued',
      reason,
    }
  );
}

async function stopAction(params, ctx, budget) {
  const id = String(params.subagent_id || '').trim();
  if (!id) {
    return textResult('stop requires subagent_id.', { action: 'stop', error: 'missing subagent_id' });
  }
  const sessionId = parentSessionId(ctx);
  const runtime = await getSubagentRuntime(sessionId, budget);
  const live = liveHandles.get(id);
  if (live?.isRunning()) {
    live.stop('Stopped by parent');
    await Promise.race([live.done, delay(3000)]);
  }
  let record = await waitForTerminalRecord(runtime, sessionId, id);
  if (!record) {
    return textResult(`Subagent ${id} was not found in this session.`, {
      action: 'stop',
      id,
      error: 'not found',
    });
  }
  if (!live || !['queued', 'running'].includes(record.status)) {
    if (record.status === 'queued' || record.status === 'running') {
      if (record.ownerPid && processAlive(record.ownerPid) && record.ownerPid !== process.pid) {
        return textResult(
          `Subagent ${id} is ${record.status} but is owned by process ${record.ownerPid}; this process has no live handle and did not terminate it.`,
          { action: 'stop', id, stopped: false, reason: 'owned by another live process' }
        );
      }
      record = storeUpdate(runtime, sessionId, id, {
        status: 'interrupted',
        finishedAt: new Date().toISOString(),
        error: record.error || 'Stopped by parent',
      });
      postStatus({
        id,
        role: record?.role,
        task: String(record?.task || '').slice(0, 500),
        status: 'interrupted',
        note: 'Stopped by parent',
        sessionId,
      });
    }
  }
  const partial = String(record?.text || record?.raw || '').slice(0, budget.outputCap);
  return textResult(
    `Subagent ${id} is ${record?.status || 'unknown'}.${
      partial ? '\n\nPartial output:\n' + partial : ''
    }`,
    {
      action: 'stop',
      id,
      stopped: record?.status === 'interrupted',
      status: record?.status,
      partial_output: partial,
      error: record?.error || null,
    }
  );
}

async function continueAction(params, ctx, budget, signal) {
  const id = String(params.subagent_id || '').trim();
  if (!id) {
    return textResult('continue requires subagent_id.', {
      action: 'continue',
      error: 'missing subagent_id',
    });
  }
  const sessionId = parentSessionId(ctx);
  const runtime = await getSubagentRuntime(sessionId, budget);
  const record = safeStoreCall(
    runtime,
    `subagent store get ${id}`,
    () => runtime.store.get(sessionId, id),
    null
  );
  if (!record) {
    return textResult(`Subagent ${id} was not found in this session.`, {
      action: 'continue',
      id,
      error: 'not found',
    });
  }
  const live = liveHandles.get(id);
  if (live?.isRunning() || record.status === 'queued' || record.status === 'running') {
    return textResult(
      `Subagent ${id} is still ${record.status}; use action "steer" while it runs or "stop" first.`,
      { action: 'continue', id, error: `still ${record.status}` }
    );
  }

  // Continuations default to the previous record's isolation and always keep
  // the original lineage root so the same (profileId, taskId) binding and its
  // managed worktree (including undelivered edits) are reused.
  const continuationBinding = continuationBindingContext(params, record);
  const instruction =
    String(params.message || '').trim() ||
    'Continue the task from where the previous subagent stopped. Re-check the current workspace state before acting; the previous summary is self-reported.';
  const pending = Array.isArray(record.pendingSteer) ? record.pendingSteer : [];
  const previous = String(record.text || record.raw || record.error || '(no output)').slice(
    0,
    4000
  );
  const promptParts = [
    `Continuation of subagent ${record.id}.`,
    '',
    'Original task:',
    record.task || '',
    '',
    'Previous result (self-reported):',
    previous,
  ];
  if (record.error) promptParts.push('', `Previous error: ${record.error}`);
  if (pending.length > 0) {
    promptParts.push(
      '',
      'Queued steering messages from the parent:',
      ...pending.map((entry) => `- ${entry.message}`)
    );
  }
  if (record.worktree?.patchPath) {
    promptParts.push(
      '',
      `Previous worktree changes were saved to ${record.worktree.patchPath} and were not applied to the working tree.`
    );
  }
  const priorWorktreePath = record.worktree?.worktreePath || record.worktree?.path;
  if (record.worktree?.kept === true && priorWorktreePath) {
    promptParts.push(
      '',
      `The managed worktree at ${priorWorktreePath} was kept and is reused for this continuation; inspect it for uncommitted prior edits.`
    );
  }
  promptParts.push('', 'New instruction:', instruction);
  const continuationTask = {
    agent: record.requestedRole || record.role,
    task: promptParts.join('\n'),
    context: record.context || '',
    output_schema: params.output_schema ?? record.outputSchema ?? undefined,
    isolation: continuationBinding.isolation,
    rootId: continuationBinding.rootId,
    group: params.group ?? record.group ?? null,
  };
  const policy = resolveRolePolicy({
    agent: continuationTask.agent,
    depth: budget.depth,
    maxDepth: budget.maxDepth,
    parentTools: parentToolNames(ctx),
  });
  const newId = newSubagentId(0);
  safeStoreCall(
    runtime,
    `subagent store create ${newId}`,
    () =>
      runtime.store.create({
        id: newId,
        sessionId,
        role: policy.role,
        requestedRole: policy.requestedRole,
        task: `Continue ${id}: ${instruction}`.slice(0, 1000),
        context: continuationTask.context,
        group: continuationTask.group,
        isolation: continuationTask.isolation,
        outputSchema: continuationTask.output_schema,
        depth: budget.depth + 1,
        tools: policy.tools,
        ownerPid: process.pid,
        continuedFrom: id,
        rootId: continuationBinding.rootId,
        sessionReused: false,
        status: 'queued',
      }),
    null
  );
  storeUpdate(runtime, sessionId, id, {
    continuedBy: newId,
    pendingSteer: [],
  });
  postStatus({
    id: newId,
    role: policy.role,
    task: String(continuationTask.task).slice(0, 500),
    status: 'queued',
    group: continuationTask.group,
    isolation: continuationTask.isolation,
    sessionId,
  });

  const result = await runTask({
    task: continuationTask,
    id: newId,
    index: 0,
    rootId: continuationBinding.rootId,
    policy,
    sessionId,
    runtime,
    budget,
    depth: budget.depth,
    parentTools: parentToolNames(ctx),
    signal,
    ctx,
  });
  const deliveredAt = new Date().toISOString();
  safeStoreCall(
    runtime,
    `subagent markDelivered ${newId}`,
    () =>
      runtime.store.markDelivered(sessionId, [newId], {
        deliveredAt,
        deliveryGroup: result.group || newId,
      }),
    null
  );
  const report = buildResultReport([result]);
  return textResult(
    `${report}\n\nSession reused: no (children run with --no-session; a new isolated child was started with the previous summary).`,
    {
      action: 'continue',
      id,
      new_id: newId,
      continued_from: id,
      root_id: record.rootId || record.id,
      session_reused: false,
      store_mode: runtime.mode,
      results: [result],
    }
  );
}

// ---- Tool registration ----------------------------------------------------

export default function (bridge) {
  // Never register subagents inside a subagent or delegated cross-Profile handoff child.
  if (process.env.CORTEX_SUBAGENT === '1' || process.env.CORTEX_HANDOFF_CHILD === '1') return;

  // Recover records left running by a previous engine process even if the
  // first thing the parent does is not a subagent call. This keeps the
  // durable registry honest after a restart.
  const startupSessionId = process.env.CORTEX_SESSION_ID;
  if (startupSessionId) {
    getSubagentRuntime(startupSessionId, resolveBudget()).catch(() => {});
  }

  bridge.registerTool({
    name: 'subagent',
    label: 'Subagent',
    description:
      'Delegate one or more independent tasks to isolated Cortex subagents. Read-only roles (scout, planner, reviewer, security, security_review) are enforced with a read/grep/find/ls toolset and no MCP. worker writes; orchestrator may delegate only below the depth budget. Supports output_schema validation with one correction, worktree isolation, durable state, and actions list/steer/stop/continue. Each subagent has its own context; results are self-reported. Red-team roles recon / assess / vuln-scan / exploit / internal are also available.',
    parameters: Type.Object({
      agent: Type.Optional(
        Type.String({
          description:
            'Subagent role: scout, planner, worker, reviewer, security, security_review, orchestrator, or a red-team role.',
        })
      ),
      task: Type.Optional(Type.String({ description: 'Task for a single subagent.' })),
      context: Type.Optional(Type.String({ description: 'Extra context for a single subagent.' })),
      output_schema: Type.Optional(
        Type.Object({}, { description: 'JSON Schema the single subagent output must satisfy.' })
      ),
      isolation: Type.Optional(
        Type.Union([Type.Literal('shared'), Type.Literal('worktree')], {
          description: 'Use a temporary git worktree for a single subagent.',
        })
      ),
      group: Type.Optional(
        Type.String({ description: 'Single-subagent result delivery group.' })
      ),
      tasks: Type.Optional(
        Type.Array(
          Type.Object({
            agent: Type.Optional(Type.String({ description: 'Subagent role.' })),
            task: Type.String({ description: 'Task for this subagent.' }),
            context: Type.Optional(Type.String({ description: 'Extra context.' })),
            output_schema: Type.Optional(
              Type.Object({}, { description: 'JSON Schema the output must satisfy.' })
            ),
            isolation: Type.Optional(
              Type.Union([Type.Literal('shared'), Type.Literal('worktree')], {
                description: 'shared (default) or worktree.',
              })
            ),
            group: Type.Optional(
              Type.String({ description: 'Tasks with the same group are returned together.' })
            ),
          }),
          { description: 'Run multiple subagents in parallel.' }
        )
      ),
      action: Type.Optional(
        Type.Union(
          [
            Type.Literal('spawn'),
            Type.Literal('list'),
            Type.Literal('steer'),
            Type.Literal('stop'),
            Type.Literal('continue'),
          ],
          { description: 'spawn (default) or act on a durable subagent record.' }
        )
      ),
      subagent_id: Type.Optional(
        Type.String({ description: 'Durable subagent id for list/steer/stop/continue actions.' })
      ),
      message: Type.Optional(
        Type.String({ description: 'Steering message or continuation instruction.' })
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const budget = resolveBudget();
      const action = params.action || 'spawn';
      if (action === 'list') return listAction(ctx, budget);
      if (action === 'steer') return steerAction(params, ctx, budget);
      if (action === 'stop') return stopAction(params, ctx, budget);
      if (action === 'continue') return continueAction(params, ctx, budget, signal);

      const { tasks, errors } = collectTasks(params);
      if (errors.length > 0) {
        return textResult(`No subagents were started:\n- ${errors.join('\n- ')}`, {
          errors,
        });
      }
      if (tasks.length === 0) {
        return textResult('No task provided for the subagent.', {});
      }

      const sessionId = parentSessionId(ctx);
      const runtime = await getSubagentRuntime(sessionId, budget);
      const parentTools = parentToolNames(ctx);
      const metas = tasks.map((task, index) => {
        const policy = resolveRolePolicy({
          agent: task.agent,
          depth: budget.depth,
          maxDepth: budget.maxDepth,
          parentTools,
        });
        const id = newSubagentId(index);
        const createdAt = new Date().toISOString();
        safeStoreCall(
          runtime,
          `subagent store create ${id}`,
          () => {
            runtime.store.create({
              id,
              sessionId,
              role: policy.role,
              requestedRole: policy.requestedRole,
              task: task.task.slice(0, 2000),
              context: task.context,
              group: task.group,
              isolation: task.isolation,
              outputSchema: task.output_schema,
              depth: budget.depth + 1,
              tools: policy.tools,
              ownerPid: process.pid,
              // A brand-new spawn roots its own lineage.
              rootId: id,
              status: 'queued',
              createdAt,
            });
            return null;
          },
          null
        );
        postStatus({
          id,
          role: policy.role,
          task: task.task.slice(0, 500),
          status: 'queued',
          group: task.group,
          isolation: task.isolation,
          sessionId,
        });
        return { task: { ...task, rootId: id }, policy, id, index, rootId: id };
      });

      const results = new Array(tasks.length);
      let nextIndex = 0;
      const runOne = async () => {
        while (nextIndex < tasks.length) {
          const index = nextIndex;
          nextIndex += 1;
          const meta = metas[index];
          onUpdate?.({
            content: [
              {
                type: 'text',
                text: `Subagent ${index + 1}/${tasks.length} (${meta.policy.role}) running...`,
              },
            ],
          });
          results[index] = await runTask({
            ...meta,
            sessionId,
            runtime,
            budget,
            depth: budget.depth,
            parentTools,
            signal,
            ctx,
          });
          onUpdate?.({
            content: [
              {
                type: 'text',
                text: `Subagent ${index + 1}/${tasks.length} (${meta.policy.role}) ${
                  results[index].status
                }.`,
              },
            ],
          });
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(budget.maxConcurrent, tasks.length) },
          () => runOne()
        )
      );

      const deliveredAt = new Date().toISOString();
      let deliveryResult = null;
      try {
        deliveryResult = runtime.store.markDelivered(
          sessionId,
          results.map((result) => result.id),
          { deliveredAt }
        );
      } catch (error) {
        runtime.errors.push(`subagent markDelivered: ${error.message}`);
      }

      let report = buildResultReport(results);
      if (runtime.mode === 'memory') {
        report += `\n\n_Durable subagent state is unavailable in this deployment (${storeRuntime.loadError}); results were kept in memory only. Core integration must copy server/subagent-store.mjs next to the extension or set CORTEX_SUBAGENT_STORE._`;
      }
      if (runtime.errors.length > 0) {
        report += `\n\nStore diagnostics:\n- ${[...new Set(runtime.errors)].slice(-8).join('\n- ')}`;
      }

      return textResult(report.slice(0, budget.outputCap), {
        action: 'spawn',
        session_id: sessionId,
        store_mode: runtime.mode,
        store_path: runtime.modulePath,
        results,
        groups: deliveryMetadata(results, deliveredAt),
        delivery: {
          mode: runtime.mode,
          store_path: runtime.modulePath,
          delivered: deliveryResult?.delivered || [],
          already_delivered: deliveryResult?.alreadyDelivered || [],
          missing: deliveryResult?.missing || [],
        },
        budget: {
          max_concurrent: budget.maxConcurrent,
          max_depth: budget.maxDepth,
          depth: budget.depth,
          timeout_ms: budget.timeoutMs,
          output_cap: budget.outputCap,
        },
        tool_call_id: toolCallId,
      });
    },
  });
}
