#!/usr/bin/env node
/**
 * dsh-purge 作战台 —— 常驻只读面板（独立进程）
 *
 * 为什么独立：Cortex 的扩展只在会话的引擎进程里活着，会话一关面板就没了。
 * 这里做成脱离父进程的常驻服务：扩展加载时探测不到端口就 spawn 一个，
 * 端口占用即退出（天然单例），随系统登录/会话重启也无所谓，随时可再拉起。
 *
 * 只读：直接读 ~/.cortex/redteam 下的 SQLite，写操作仍然走 redteam_* 工具。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORTEX_DIR = path.join(os.homedir(), '.cortex');
const REDTEAM_HOME = path.join(CORTEX_DIR, 'redteam');
const PANEL = path.join(__dirname, 'panels', 'index.html');
const PORT = Number(process.env.CORTEX_DASHBOARD_PORT) || 8899;

const { RedteamStore } = await import(
  new URL('./redteam/store-core.js', import.meta.url).href
);

const store = new RedteamStore(REDTEAM_HOME);
const AGENT_DIR = path.join(CORTEX_DIR, 'agent');
const SKILLS_DIR = path.join(AGENT_DIR, 'skills');
const CONFIG_FILE = path.join(REDTEAM_HOME, 'config.json');
const PRESET_FILE = path.join(REDTEAM_HOME, 'preset.json');
const EXT_REGISTRY = path.join(CORTEX_DIR, 'extensions.json');

function mask(value) {
  const text = String(value || '');
  if (text.length <= 6) return text ? '*'.repeat(text.length) : '';
  return `${text.slice(0, 3)}${'*'.repeat(6)}${text.slice(-2)}`;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function frontmatter(text) {
  const match = text.match(/^---\s*\n([\s\S]*?)\n---/);
  const fields = {};
  if (!match) return fields;
  for (const line of match[1].split('\n')) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return fields;
}

function envSnapshot() {
  const config = readJson(CONFIG_FILE, {});
  const tools = config.tools || {};
  const toolkit = Object.entries(tools).map(([name, binPath]) => {
    let size = -1;
    try {
      size = fs.statSync(binPath).size;
    } catch {}
    return { name, path: binPath, size, stub: size >= 0 && size < 1024, missing: size < 0 };
  });

  let skills = [];
  try {
    skills = fs
      .readdirSync(SKILLS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('ext-dsh-purge--'))
      .map((entry) => {
        const file = path.join(SKILLS_DIR, entry.name, 'SKILL.md');
        const fields = fs.existsSync(file) ? frontmatter(fs.readFileSync(file, 'utf8')) : {};
        return {
          name: fields.name || entry.name.replace('ext-dsh-purge--', ''),
          description: fields.description || '',
          role: fields.role || '',
          whenToUse: fields.whenToUse || '',
        };
      });
  } catch {}

  const env = config.env || {};
  return {
    toolkit,
    real_tools: toolkit.filter((item) => !item.stub && !item.missing).length,
    total_tools: toolkit.length,
    skills,
    preset: readJson(PRESET_FILE, {}).name || 'lean',
    env: {
      FOFA_KEY: mask(env.FOFA_KEY),
      REDTEAM_VPS_HOST: env.REDTEAM_VPS_HOST || '',
      REDTEAM_VPS_KEY: mask(env.REDTEAM_VPS_KEY),
    },
    nuclei_templates: config.nucleiTemplatesDir || '',
    extensions: readJson(EXT_REGISTRY, { extensions: [] }).extensions.map((item) => ({
      id: item.id,
      version: item.version,
      enabled: item.enabled !== false,
    })),
  };
}
const html = fs.readFileSync(PANEL, 'utf8');

function pickList(value) {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  return [];
}

function snapshot(engagementId) {
  const engagements = store.listEngagements().map((item) => ({ id: item.id, name: item.name || item.id }));
  let id = engagementId;
  if (!id) {
    try {
      id = store.activeEngagementId() || undefined;
    } catch {}
  }
  if (!id && engagements.length > 0) id = engagements[0].id;
  if (!id) return { engagements, active: null, snapshot: null };

  let reportMarkdown = '';
  try {
    reportMarkdown = store.report(id, {}).markdown || '';
  } catch {}

  return {
    engagements,
    active: id,
    snapshot: {
      engagement: id,
      summary: store.stats(id),
      segments: store.listSegments(id),
      assets: pickList(store.listAssets(id, { limit: 500 })),
      vulns: pickList(store.listVulns(id, { limit: 500 })),
      creds: pickList(store.listCredentials(id, {})),
      accesses: pickList(store.listAccess(id, {})),
      webshells: pickList(store.listWebshells(id, {})),
      tunnels: pickList(store.listTunnels(id, {})),
      chain: pickList(store.listChain(id, 300)),
      score: store.scoreReport(id, { limit: 500 }),
      reportMarkdown,
    },
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }
  if (url.pathname === '/api/snapshot') {
    try {
      const data = snapshot(url.searchParams.get('engagement') || undefined);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (url.pathname === '/api/env') {
    try {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(envSnapshot()));
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error.message }));
    }
    return;
  }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, pid: process.pid, port: PORT }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('not found');
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    // 已有实例在跑：静默退出（单例语义）
    process.exit(0);
  }
  console.error('[panel] 启动失败:', error.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[panel] http://127.0.0.1:${PORT}/  pid=${process.pid}`);
});

process.on('SIGTERM', () => {
  try {
    store.close();
  } catch {}
  process.exit(0);
});
