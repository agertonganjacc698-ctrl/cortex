/**
 * Cortex Skill Distillation (`/learn`) & Curator Lifecycle Store (T007).
 *
 * Adapted from `/tmp/ref-sources/hermes-agent/agent/learn_prompt.py` and
 * `/tmp/ref-sources/hermes-agent/agent/curator.py` (MIT):
 * - Enforces concise skill authoring rules (`name` lowercase-hyphenated slug,
 *   `description` <= 60 chars, literal `author: Cortex` without leaking host
 *   usernames, secret/injection scan via `scanMemoryContent`).
 * - Candidate drafts require explicit human review (`publishDraft` / `discardDraft`)
 *   before becoming active under `<skillsDir>/<name>/SKILL.md`.
 * - Never permanently deletes live skills: publishing over an existing skill or
 *   archiving moves the previous version cleanly into `<skillsDir>/.archive/`
 *   for one-click rollback (`restoreArchive`).
 * - Pinned skills bypass automatic staleness/archive lifecycle transitions.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scanMemoryContent } from './memory-store.mjs';

export const SKILL_DESC_MAX_CHARS = 60;
export const DEFAULT_STALE_AFTER_DAYS = 14;
export const DEFAULT_ARCHIVE_AFTER_DAYS = 30;

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const MAX_DRAFT_BYTES = 64 * 1024;
const MAX_ARCHIVES_PER_PROFILE = 50;

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

function curatorError(message, status = 400, code = 'CURATOR_ERROR') {
  return Object.assign(new Error(message), { status, code });
}

/**
 * Build the structured `/learn` prompt that distills recent conversation work,
 * docs, or pasted notes into a reusable Cortex Skill draft.
 */
export function buildLearnPrompt(topic = '', { descLimit = SKILL_DESC_MAX_CHARS } = {}) {
  const focus = String(topic || '').trim();
  const targetLine = focus
    ? `请围绕以下主题提炼一份可复用的 Cortex Skill 草案：${focus}`
    : '请基于当前对话刚刚完成并验证通过的流程，提炼一份可复用的 Cortex Skill 草案。';

  return [
    targetLine,
    '',
    '### Cortex Skill 编写硬性规范',
    `- \`name\`：小写字母、数字和短横线（\`a-z0-9-\`，最长 64 字符，不含空格）。`,
    `- \`description\`：一句话说明能力而非实现，严格 **<=${descLimit} 字符**，避免空泛营销词。`,
    '- `author`：固定写 `Cortex`（严禁填入本机用户名、邮箱或 git config 身份）。',
    '- 正文按精简结构组织：`# 标题`、`## 何时使用`、`## 前置条件`、`## 标准步骤`、`## 避坑要点`、`## 验收命令`（简明可扫读，尽量 <= 120 行；大文档资料请拆入 `references/`）。',
    '- 严禁把 API Key、Token、密码或私有路径写入 Skill 正文。',
    '- 输出一份完整的 `SKILL.md` 草案（含 YAML frontmatter），系统会自动收录到「设置 → 技能管理」待审区供用户预览并确认发布。',
  ].join('\n');
}

/**
 * Extract a candidate skill draft from an assistant `/learn` reply.
 * Supports either a fenced JSON object (`{ name, description, content, tags? }`)
 * or a YAML frontmatter markdown block (`--- name/description ---`).
 * Returns null if no valid candidate draft is present or validation fails.
 */
export function extractSkillDraftFromResponse(responseText, fallbackSummary = '') {
  const text = String(responseText || '').trim();
  if (!text) return null;

  // 1. Try fenced JSON draft block
  const jsonBlocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (const match of jsonBlocks) {
    const raw = (match[1] || '').trim();
    if (!raw.startsWith('{')) continue;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && obj.name && obj.description && obj.content) {
        const validated = validateSkillDraftInput({
          name: obj.name,
          description: obj.description,
          content: obj.content,
        });
        return {
          name: validated.cleanName,
          description: validated.cleanDesc,
          content: validated.cleanBody,
          tags: Array.isArray(obj.tags) ? obj.tags.map((t) => String(t).trim()).filter(Boolean) : [],
          sourceSummary: String(obj.sourceSummary || fallbackSummary || '').trim().slice(0, 300),
        };
      }
    } catch {
      // Try next block
    }
  }

  // 2. Try YAML frontmatter block (inside ```markdown/md/yaml fence or bare)
  const fmRegex = /---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]+)/;
  const candidateSources = [
    ...[...text.matchAll(/```(?:markdown|md|yaml)?\s*([\s\S]*?)```/gi)].map((m) => (m[1] || '').trim()),
    text,
  ];
  for (const candidate of candidateSources) {
    const fm = candidate.match(fmRegex);
    if (!fm) continue;
    const header = fm[1];
    const body = (fm[2] || '').trim();
    const nameMatch = header.match(/^\s*name:\s*["']?([^"'\n]+?)["']?\s*$/m);
    const descMatch = header.match(/^\s*description:\s*["']?([^"'\n]+?)["']?\s*$/m);
    if (!nameMatch || !descMatch || !body) continue;
    const tagsMatch = header.match(/^\s*tags:\s*\[([^\]]*)\]\s*$/m);
    const tags = tagsMatch
      ? tagsMatch[1]
          .split(',')
          .map((t) => t.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean)
      : [];
    try {
      const validated = validateSkillDraftInput({
        name: nameMatch[1],
        description: descMatch[1],
        content: body,
      });
      return {
        name: validated.cleanName,
        description: validated.cleanDesc,
        content: validated.cleanBody,
        tags,
        sourceSummary: String(fallbackSummary || '').trim().slice(0, 300),
      };
    } catch {
      // Validation failed (e.g., secret detected or bad slug); do not capture invalid draft
    }
  }
  return null;
}

function renderSkillMarkdown({ name, description, content, tags = [] }) {
  const body = String(content || '').trim();
  if (body.startsWith('---')) {
    return `${body}\n`;
  }
  const safeDesc = description.includes(':') ? JSON.stringify(description) : description;
  const tagLine =
    Array.isArray(tags) && tags.length > 0
      ? `\ntags: [${tags.map((t) => JSON.stringify(String(t).slice(0, 40))).join(', ')}]`
      : '';
  return [
    '---',
    `name: ${name}`,
    `description: ${safeDesc}`,
    'version: 0.1.0',
    `author: Cortex${tagLine}`,
    '---',
    '',
    body,
    '',
  ].join('\n');
}

function validateSkillDraftInput({ name, description, content }) {
  const cleanName = String(name || '').trim().toLowerCase();
  if (!SKILL_NAME_RE.test(cleanName)) {
    throw curatorError('技能标识必须是 2–64 位小写字母、数字或短横线（a-z0-9-）', 400, 'INVALID_SKILL_NAME');
  }
  const cleanDesc = String(description || '').replace(/[\r\n]+/g, ' ').trim();
  if (!cleanDesc) {
    throw curatorError('技能简介不能为空', 400, 'EMPTY_DESCRIPTION');
  }
  if (cleanDesc.length > SKILL_DESC_MAX_CHARS) {
    throw curatorError(
      `技能简介超过 ${SKILL_DESC_MAX_CHARS} 字符上限（当前 ${cleanDesc.length} 字符），请精简后再保存`,
      400,
      'DESCRIPTION_TOO_LONG'
    );
  }
  const cleanBody = String(content || '').trim();
  if (!cleanBody || Buffer.byteLength(cleanBody, 'utf8') > MAX_DRAFT_BYTES) {
    throw curatorError('技能正文为空或超过 64 KB 上限', 400, 'INVALID_SKILL_CONTENT');
  }
  const findings = scanMemoryContent(`${cleanDesc}\n${cleanBody}`);
  if (findings.length > 0) {
    throw curatorError(
      `技能草案未通过安全检查（命中：${findings.join(', ')}），请移除敏感信息或注入指令`,
      400,
      'SKILL_SECURITY_REJECTED'
    );
  }
  return { cleanName, cleanDesc, cleanBody };
}

/**
 * Create a Profile-scoped Skill Curator store under `<skillsDir>`.
 */
export function createSkillCuratorStore({ skillsDir } = {}) {
  if (!skillsDir || typeof skillsDir !== 'string') {
    throw new Error('skillsDir is required for createSkillCuratorStore');
  }
  const statePath = path.join(skillsDir, '.curator-state.json');
  const draftsDir = path.join(skillsDir, '.drafts');
  const archiveDir = path.join(skillsDir, '.archive');

  function loadState() {
    try {
      if (!fs.existsSync(statePath)) {
        return { version: 1, usage: {}, pinned: [], archives: [], drafts: [] };
      }
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return {
        version: 1,
        usage: parsed?.usage && typeof parsed.usage === 'object' ? parsed.usage : {},
        pinned: Array.isArray(parsed?.pinned) ? parsed.pinned : [],
        archives: Array.isArray(parsed?.archives) ? parsed.archives : [],
        drafts: Array.isArray(parsed?.drafts) ? parsed.drafts : [],
      };
    } catch {
      return { version: 1, usage: {}, pinned: [], archives: [], drafts: [] };
    }
  }

  function saveState(state) {
    atomicWrite(statePath, JSON.stringify(state, null, 2));
  }

  function recordUsage(skillName, { at = Date.now() } = {}) {
    const key = String(skillName || '').trim().toLowerCase();
    if (!key) return null;
    const state = loadState();
    const prev = state.usage[key] || { count: 0, lastUsedAt: null };
    const next = {
      count: Number(prev.count || 0) + 1,
      lastUsedAt: new Date(at).toISOString(),
    };
    state.usage[key] = next;
    saveState(state);
    return next;
  }

  function setPinned(skillName, pinned) {
    const key = String(skillName || '').trim().toLowerCase();
    if (!key) return [];
    const state = loadState();
    const set = new Set(state.pinned);
    if (pinned) set.add(key);
    else set.delete(key);
    state.pinned = [...set].sort();
    saveState(state);
    return state.pinned;
  }

  function evaluateLifecycle({
    skillNames = [],
    staleAfterDays = DEFAULT_STALE_AFTER_DAYS,
    archiveAfterDays = DEFAULT_ARCHIVE_AFTER_DAYS,
    now = () => Date.now(),
  } = {}) {
    const state = loadState();
    const pinnedSet = new Set(state.pinned);
    const nowMs = now();
    const staleMs = Math.max(1, staleAfterDays) * 86_400_000;
    const archiveMs = Math.max(staleAfterDays + 1, archiveAfterDays) * 86_400_000;

    return skillNames.map((rawName) => {
      const name = String(rawName || '').trim().toLowerCase();
      const usage = state.usage[name] || { count: 0, lastUsedAt: null };
      if (pinnedSet.has(name)) {
        return { name, lifecycle: 'pinned', ...usage };
      }
      const lastMs = usage.lastUsedAt ? Date.parse(usage.lastUsedAt) : null;
      if (!lastMs || !Number.isFinite(lastMs)) {
        return { name, lifecycle: 'active', ...usage };
      }
      const idleMs = Math.max(0, nowMs - lastMs);
      const lifecycle =
        idleMs >= archiveMs ? 'archive_candidate' : idleMs >= staleMs ? 'stale' : 'active';
      return { name, lifecycle, ...usage };
    });
  }

  function archiveExistingSkill(skillName, { reason = 'archived' } = {}) {
    const cleanName = String(skillName || '').trim().toLowerCase();
    if (!SKILL_NAME_RE.test(cleanName)) {
      throw curatorError('技能名称无效', 400, 'INVALID_SKILL_NAME');
    }
    const liveSkillFile = path.join(skillsDir, cleanName, 'SKILL.md');
    if (!fs.existsSync(liveSkillFile)) return null;

    const content = fs.readFileSync(liveSkillFile, 'utf8');
    const archiveId = `ska_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const snapRel = path.join(cleanName, `${archiveId}.SKILL.md`);
    atomicWrite(path.join(archiveDir, snapRel), content);

    const meta = {
      id: archiveId,
      skillName: cleanName,
      reason: String(reason || 'archived').slice(0, 80),
      file: snapRel,
      bytes: Buffer.byteLength(content, 'utf8'),
      archivedAt: new Date().toISOString(),
    };

    const state = loadState();
    state.archives.push(meta);
    while (state.archives.length > MAX_ARCHIVES_PER_PROFILE) {
      const evicted = state.archives.shift();
      if (evicted?.file) {
        try {
          fs.unlinkSync(path.join(archiveDir, evicted.file));
        } catch {}
      }
    }
    saveState(state);
    return meta;
  }

  function archiveSkill(skillName, { reason = 'manual_archive', removeLive = true } = {}) {
    const cleanName = String(skillName || '').trim().toLowerCase();
    const state = loadState();
    if (state.pinned.includes(cleanName) && reason === 'auto_inactive') {
      return { archived: false, reason: 'pinned' };
    }
    const meta = archiveExistingSkill(cleanName, { reason });
    if (!meta) return { archived: false, reason: 'not_found' };
    if (removeLive) {
      try {
        fs.rmSync(path.join(skillsDir, cleanName), { recursive: true, force: true });
      } catch {}
    }
    return { archived: true, archive: meta };
  }

  function restoreArchive(archiveId) {
    const state = loadState();
    const entry = state.archives.find((a) => a.id === archiveId);
    if (!entry) throw curatorError('未找到对应的技能归档版本', 404, 'ARCHIVE_NOT_FOUND');

    const snapPath = path.join(archiveDir, entry.file);
    if (!fs.existsSync(snapPath)) {
      throw curatorError('技能归档快照文件不存在', 404, 'ARCHIVE_FILE_MISSING');
    }
    const content = fs.readFileSync(snapPath, 'utf8');

    // Archive current live version before restoring so rollback is always reversible.
    const previousBackup = archiveExistingSkill(entry.skillName, {
      reason: `pre-restore:${archiveId}`,
    });

    const targetFile = path.join(skillsDir, entry.skillName, 'SKILL.md');
    atomicWrite(targetFile, content);
    return {
      ok: true,
      restoredId: entry.id,
      skillName: entry.skillName,
      targetFile,
      previousArchiveId: previousBackup?.id || null,
      restoredAt: new Date().toISOString(),
    };
  }

  function createDraft({ name, description, content, tags = [], sourceSummary = '' } = {}) {
    const { cleanName, cleanDesc, cleanBody } = validateSkillDraftInput({
      name,
      description,
      content,
    });
    const id = `skd_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const markdown = renderSkillMarkdown({
      name: cleanName,
      description: cleanDesc,
      content: cleanBody,
      tags,
    });
    const draftFile = `${id}.md`;
    atomicWrite(path.join(draftsDir, draftFile), markdown);

    const draftMeta = {
      id,
      name: cleanName,
      description: cleanDesc,
      tags: Array.isArray(tags) ? tags.slice(0, 8).map((t) => String(t).slice(0, 40)) : [],
      sourceSummary: String(sourceSummary || '').trim().slice(0, 300),
      file: draftFile,
      preview: markdown.slice(0, 1200),
      status: 'pending_review',
      createdAt: new Date().toISOString(),
    };

    const state = loadState();
    state.drafts.push(draftMeta);
    saveState(state);
    return draftMeta;
  }

  function listDrafts() {
    return loadState().drafts.slice().reverse();
  }

  function listArchives(skillName = null) {
    let list = loadState().archives.slice().reverse();
    if (skillName) {
      const key = String(skillName).trim().toLowerCase();
      list = list.filter((a) => a.skillName === key);
    }
    return list;
  }

  function publishDraft(draftId) {
    const state = loadState();
    const idx = state.drafts.findIndex((d) => d.id === draftId);
    if (idx < 0) throw curatorError('未找到对应的技能草案', 404, 'DRAFT_NOT_FOUND');

    const draft = state.drafts[idx];
    const draftPath = path.join(draftsDir, draft.file);
    if (!fs.existsSync(draftPath)) {
      throw curatorError('技能草案文件已丢失', 404, 'DRAFT_FILE_MISSING');
    }
    const markdown = fs.readFileSync(draftPath, 'utf8');
    // Archive any pre-existing live skill version before publishing.
    const previousArchive = archiveExistingSkill(draft.name, {
      reason: `before-publish:${draft.id}`,
    });

    const liveFile = path.join(skillsDir, draft.name, 'SKILL.md');
    atomicWrite(liveFile, markdown);

    // Reload fresh state (archiveExistingSkill may have updated archives) and drop published draft.
    const latestState = loadState();
    latestState.drafts = latestState.drafts.filter((d) => d.id !== draftId);
    saveState(latestState);
    try {
      fs.unlinkSync(draftPath);
    } catch {}

    return {
      ok: true,
      publishedSkill: draft.name,
      liveFile,
      previousArchiveId: previousArchive?.id || null,
      publishedAt: new Date().toISOString(),
    };
  }

  function discardDraft(draftId) {
    const state = loadState();
    const draft = state.drafts.find((d) => d.id === draftId);
    if (!draft) throw curatorError('未找到对应的技能草案', 404, 'DRAFT_NOT_FOUND');
    state.drafts = state.drafts.filter((d) => d.id !== draftId);
    saveState(state);
    try {
      fs.unlinkSync(path.join(draftsDir, draft.file));
    } catch {}
    return { ok: true, discardedId: draftId };
  }

  function getSnapshot() {
    const state = loadState();
    return {
      drafts: state.drafts.slice().reverse(),
      archives: state.archives.slice().reverse(),
      pinned: state.pinned,
      usage: state.usage,
    };
  }

  return {
    createDraft,
    listDrafts,
    publishDraft,
    discardDraft,
    recordUsage,
    setPinned,
    evaluateLifecycle,
    archiveSkill,
    listArchives,
    restoreArchive,
    getSnapshot,
  };
}
