import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const APP_URI = 'ui://agent-group-chat/app.html';
const APP_MIME = 'text/html;profile=mcp-app';
const MAX_CONCURRENCY = 4;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_AVATAR_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_DISPATCH_DEPTH = 4;
const FREE_MODE_MAX_ROUNDS = 6;
const FREE_MODE_MIN_ROUNDS = 1;
const FREE_MODE_MAX_ROUNDS_LIMIT = 50;
const FREE_MODE_BID_MODEL = 'gpt-6-luna';
const ADMIN_PROMPT_VERSION = 2;
const GROUP_FORMAT_VERSION = 4;
const CODEX_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 min with ZERO output
const CODEX_MODELS_IDLE_TIMEOUT_MS = 90 * 1000; // 90s with ZERO output
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 60 * 1000; // 60s cooldown
const agentCircuitBreakers = new Map(); // key: `${agentName}::${model || 'default'}` -> { consecutiveFailures, openUntil }
const activeRunHandles = new Map(); // runKey -> AbortController
const stopGenerations = new Map(); // runKey -> number
const EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const MODEL_LOADING_PLACEHOLDER = '加载模型列表中…';
let cachedModels = null;
let cachedModelsAt = 0;

const AVATAR_COLORS = [
  '#2563EB',
  '#7C3AED',
  '#0891B2',
  '#D97706',
  '#DC2626',
  '#059669',
  '#DB2777',
  '#4F46E5',
  '#0D9488',
  '#EA580C',
];

const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv', '.tsv',
  '.xml', '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.java', '.c', '.cpp', '.h', '.hpp', '.cs', '.go', '.rs', '.rb', '.php',
  '.sh', '.ps1', '.bat', '.sql', '.tex', '.log', '.ini', '.conf', '.env',
]);

const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
};

const AVATAR_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

const avatarDataUrlCache = new Map(); // filePath -> { mtimeMs, dataUrl }

function isImageFile(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return Boolean(IMAGE_MIME_BY_EXT[ext]);
}

function getCodexHome() {
  const envHome = String(process.env.CODEX_HOME || '').trim();
  return envHome || path.join(os.homedir(), '.codex');
}

function parseArgs(argv) {
  let dataDir =
    String(process.env.AGENT_GROUP_CHAT_DATA_DIR || '').trim() ||
    path.join(getCodexHome(), 'plugin_data', 'agent-group-chat');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val && !/\$\{[^}]+\}/.test(val)) {
        dataDir = val;
      }
    } else if (arg === '--data-dir' && argv[i + 1]) {
      const val = String(argv[++i] || '').trim();
      if (val && !/\$\{[^}]+\}/.test(val)) {
        dataDir = val;
      }
    }
  }
  return { dataDir };
}

const { dataDir } = parseArgs(process.argv.slice(2));
fs.mkdirSync(dataDir, { recursive: true });
const filesRootDir = path.join(dataDir, 'files');
fs.mkdirSync(filesRootDir, { recursive: true });
const announcementsRootDir = path.join(dataDir, 'announcements');
fs.mkdirSync(announcementsRootDir, { recursive: true });
const dmFilesRootDir = path.join(dataDir, 'dm_files');
fs.mkdirSync(dmFilesRootDir, { recursive: true });
const avatarsRootDir = path.join(dataDir, 'avatars');
fs.mkdirSync(avatarsRootDir, { recursive: true });
const stateFilePath = path.join(dataDir, 'state.json');

function loadAvatarDataUrl(filePath) {
  if (!filePath) return null;
  try {
    const resolved = path.resolve(filePath);
    const rootPrefix = normalizePathKey(avatarsRootDir) + path.sep;
    if (!normalizePathKey(resolved).startsWith(rootPrefix)) return null;
    if (!fs.existsSync(resolved)) {
      avatarDataUrlCache.delete(resolved);
      return null;
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = AVATAR_MIME_BY_EXT[ext];
    if (!mime) return null;
    const st = fs.statSync(resolved);
    const cached = avatarDataUrlCache.get(resolved);
    if (cached && cached.mtimeMs === st.mtimeMs) {
      return cached.dataUrl;
    }
    const buf = fs.readFileSync(resolved);
    if (buf.length > MAX_AVATAR_BYTES) return null;
    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
    avatarDataUrlCache.set(resolved, { mtimeMs: st.mtimeMs, dataUrl });
    return dataUrl;
  } catch {
    return null;
  }
}

function removeAvatarFileSafe(filePath) {
  if (!filePath) return;
  try {
    const resolved = path.resolve(filePath);
    const rootPrefix = normalizePathKey(avatarsRootDir) + path.sep;
    if (normalizePathKey(resolved).startsWith(rootPrefix)) {
      avatarDataUrlCache.delete(resolved);
      if (fs.existsSync(resolved)) {
        fs.unlinkSync(resolved);
      }
    }
  } catch {
    // ignore
  }
}

function normalizeAgentAvatars(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const agentName = String(k || '').trim();
    if (!agentName || !v || typeof v !== 'object') continue;
    const entry = {};
    if (typeof v.avatarText === 'string' && v.avatarText.trim()) {
      entry.avatarText = v.avatarText.trim().slice(0, 2);
    }
    if (typeof v.avatarColor === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(v.avatarColor.trim())) {
      entry.avatarColor = v.avatarColor.trim();
    }
    if (typeof v.avatarImagePath === 'string' && v.avatarImagePath.trim()) {
      entry.avatarImagePath = v.avatarImagePath.trim();
    }
    if (entry.avatarText || entry.avatarColor || entry.avatarImagePath) {
      out[agentName] = entry;
    }
  }
  return out;
}

function getPublicAgentAvatars() {
  const raw = state.agentAvatars && typeof state.agentAvatars === 'object' ? state.agentAvatars : {};
  const result = {};
  for (const [agentName, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object') continue;
    const avatarImageUrl = entry.avatarImagePath ? loadAvatarDataUrl(entry.avatarImagePath) : null;
    if (entry.avatarText || entry.avatarColor || avatarImageUrl) {
      result[agentName] = {
        ...(entry.avatarText ? { avatarText: entry.avatarText } : {}),
        ...(entry.avatarColor ? { avatarColor: entry.avatarColor } : {}),
        ...(avatarImageUrl ? { avatarImageUrl } : {}),
      };
    }
  }
  return result;
}

function applyAvatarOverride(agentName, fallbackText, fallbackColor) {
  const entry = state.agentAvatars?.[agentName];
  return {
    avatarText: entry?.avatarText || fallbackText,
    avatarColor: entry?.avatarColor || fallbackColor,
  };
}

function getGroupFilesDir(groupId) {
  const safeId = String(groupId).replace(/[^A-Za-z0-9_-]/g, '_');
  const dir = path.join(filesRootDir, safeId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getDmRootDir(dmId) {
  const safeId = String(dmId).replace(/[^A-Za-z0-9_-]/g, '_');
  const dir = path.join(dmFilesRootDir, safeId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getDmSessionFilesDir(dmId, sessionId) {
  const safeDm = String(dmId).replace(/[^A-Za-z0-9_-]/g, '_');
  const safeSess = String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_');
  const dir = path.join(dmFilesRootDir, safeDm, safeSess);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getGroupAnnouncementDir(groupId) {
  const safeId = String(groupId).replace(/[^A-Za-z0-9_-]/g, '_');
  const dir = path.join(announcementsRootDir, safeId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function syncAnnouncementFileToDisk(group) {
  const dir = getGroupAnnouncementDir(group.id);
  const mdPath = path.join(dir, 'AGENTS.md');
  const text = (group.announcement || '').trim();
  if (text) {
    fs.writeFileSync(mdPath, text + '\n', 'utf8');
  } else if (fs.existsSync(mdPath)) {
    try {
      fs.unlinkSync(mdPath);
    } catch {
      // ignore
    }
  }
}

function sanitizeFileName(rawName, defaultExt = '.md') {
  let base = path.basename(String(rawName || '').trim());
  base = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '');
  if (!base) {
    base = `note_${Date.now()}${defaultExt}`;
  }
  return base.slice(0, 120);
}

function isTextFile(fileName) {
  const ext = path.extname(fileName || '').toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

function extractAutoSummary(fileName, textContent) {
  if (!textContent) {
    const ext = path.extname(fileName).toLowerCase().replace('.', '').toUpperCase();
    return ext ? `${ext} 文件` : '群文件';
  }
  const stripped = textContent
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
    .replace(/```[\s\S]*?```/g, ' ');
  const lines = stripped
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
    .filter((l) => l.length > 0);
  const joined = lines.slice(0, 2).join('；');
  if (!joined) return 'Markdown 文档';
  return joined.length > 80 ? joined.slice(0, 79) + '…' : joined;
}

function resolveCodexBinary() {
  const home = os.homedir();
  const targetTriple =
    process.platform === 'win32'
      ? process.arch === 'arm64'
        ? 'aarch64-pc-windows-msvc'
        : 'x86_64-pc-windows-msvc'
      : process.platform === 'darwin'
        ? process.arch === 'arm64'
          ? 'aarch64-apple-darwin'
          : 'x86_64-apple-darwin'
        : process.arch === 'arm64'
          ? 'aarch64-unknown-linux-musl'
          : 'x86_64-unknown-linux-musl';
  const platformPkg =
    process.platform === 'win32'
      ? process.arch === 'arm64'
        ? '@openai/codex-win32-arm64'
        : '@openai/codex-win32-x64'
      : process.platform === 'darwin'
        ? process.arch === 'arm64'
          ? '@openai/codex-darwin-arm64'
          : '@openai/codex-darwin-x64'
        : process.arch === 'arm64'
          ? '@openai/codex-linux-arm64'
          : '@openai/codex-linux-x64';
  const binName = process.platform === 'win32' ? 'codex.exe' : 'codex';

  const nodeModuleRoots = [
    path.join(path.dirname(process.execPath), 'node_modules'),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node_modules') : null,
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'node_modules') : null,
    '/usr/local/lib/node_modules',
    '/opt/homebrew/lib/node_modules',
  ].filter(Boolean);

  const vendorCandidates = [];
  for (const nmRoot of nodeModuleRoots) {
    vendorCandidates.push(
      path.join(nmRoot, '@openai', 'codex', 'node_modules', ...platformPkg.split('/'), 'vendor', targetTriple, 'bin', binName),
      path.join(nmRoot, ...platformPkg.split('/'), 'vendor', targetTriple, 'bin', binName),
      path.join(nmRoot, '@openai', 'codex', 'vendor', targetTriple, 'bin', binName),
    );
  }

  const candidates = [
    process.env.CODEX_BIN,
    process.env.CODEX_CLI_PATH,
    ...vendorCandidates,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'codex.cmd') : null,
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'codex.cmd') : null,
    path.join(home, '.local', 'bin', binName),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // ignore
    }
  }
  return 'codex';
}

function hashColor(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function makeAvatarText(name, explicitAvatar) {
  if (explicitAvatar && explicitAvatar.trim()) {
    return explicitAvatar.trim().slice(0, 2);
  }
  const clean = name.replace(/[-_]+/g, ' ').trim();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase() || 'AI';
}

function parseFrontmatter(rawText) {
  const match = rawText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: rawText.trim() };
  }
  const yamlBlock = match[1];
  const body = match[2].trim();
  const meta = {};
  const lines = yamlBlock.split(/\r?\n/);
  let currentKey = null;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) {
      currentKey = kv[1];
      let val = kv[2].trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (val === '>-' || val === '|' || val === '>') {
        meta[currentKey] = '';
      } else {
        meta[currentKey] = val;
      }
    } else if (currentKey && /^\s+/.test(line)) {
      meta[currentKey] = (meta[currentKey] ? meta[currentKey] + ' ' : '') + line.trim();
    }
  }
  return { meta, body };
}

function unescapeTomlBasicString(str) {
  return String(str || '').replace(/\\([btnfr"\\]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})/g, (_, esc) => {
    if (esc === 'b') return '\b';
    if (esc === 't') return '\t';
    if (esc === 'n') return '\n';
    if (esc === 'f') return '\f';
    if (esc === 'r') return '\r';
    if (esc === '"') return '"';
    if (esc === '\\') return '\\';
    if (esc.startsWith('u') || esc.startsWith('U')) {
      const cp = parseInt(esc.slice(1), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    }
    return esc;
  });
}

function parseAgentToml(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '');
  const meta = {};
  let i = 0;
  const len = text.length;

  const skipSpaces = () => {
    while (i < len && (text[i] === ' ' || text[i] === '\t')) i++;
  };
  const skipLine = () => {
    while (i < len && text[i] !== '\n') i++;
    if (i < len && text[i] === '\n') i++;
  };

  while (i < len) {
    skipSpaces();
    if (i >= len) break;
    if (text[i] === '\r' || text[i] === '\n') {
      i++;
      continue;
    }
    if (text[i] === '#') {
      skipLine();
      continue;
    }
    if (text[i] === '[') {
      // Stop reading top-level keys once a TOML table section starts
      break;
    }
    const keyStart = i;
    while (i < len && /[A-Za-z0-9_-]/.test(text[i])) i++;
    const key = text.slice(keyStart, i).trim();
    skipSpaces();
    if (!key || text[i] !== '=') {
      skipLine();
      continue;
    }
    i++; // consume '='
    skipSpaces();
    if (i >= len) break;

    if (text.startsWith('"""', i)) {
      i += 3;
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
      else if (text[i] === '\n') i += 1;
      let val = '';
      while (i < len) {
        if (text[i] === '\\' && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
          i++;
          while (i < len && (text[i] === '\r' || text[i] === '\n' || text[i] === ' ' || text[i] === '\t')) i++;
          continue;
        }
        if (text.startsWith('"""', i) && text[i - 1] !== '\\') {
          i += 3;
          break;
        }
        val += text[i++];
      }
      meta[key] = unescapeTomlBasicString(val).trim();
      skipLine();
    } else if (text.startsWith("'''", i)) {
      i += 3;
      if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
      else if (text[i] === '\n') i += 1;
      const endIdx = text.indexOf("'''", i);
      if (endIdx >= 0) {
        meta[key] = text.slice(i, endIdx).trim();
        i = endIdx + 3;
      } else {
        meta[key] = text.slice(i).trim();
        i = len;
      }
      skipLine();
    } else if (text[i] === '"') {
      i++;
      let val = '';
      while (i < len && text[i] !== '\n') {
        if (text[i] === '\\' && i + 1 < len) {
          val += text[i] + text[i + 1];
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i++;
          break;
        }
        val += text[i++];
      }
      meta[key] = unescapeTomlBasicString(val).trim();
      skipLine();
    } else if (text[i] === "'") {
      i++;
      const start = i;
      while (i < len && text[i] !== "'" && text[i] !== '\n') i++;
      meta[key] = text.slice(start, i).trim();
      if (text[i] === "'") i++;
      skipLine();
    } else {
      const start = i;
      while (i < len && text[i] !== '\n' && text[i] !== '#') i++;
      meta[key] = text.slice(start, i).trim();
      skipLine();
    }
  }

  const body = (meta.developer_instructions || meta.instructions || meta.prompt || '').trim();
  return { meta, body };
}

function collectAgentFiles(dirPath, sourceLabel, results) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    let filePath = null;
    let fallbackName = null;
    let format = 'md';
    if (entry.isFile() && entry.name.endsWith('.toml')) {
      filePath = path.join(dirPath, entry.name);
      fallbackName = entry.name.slice(0, -5);
      format = 'toml';
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      filePath = path.join(dirPath, entry.name);
      fallbackName = entry.name.slice(0, -3);
      format = 'md';
    } else if (entry.isDirectory()) {
      const nestedToml = path.join(dirPath, entry.name, 'agent.toml');
      const nestedMd = path.join(dirPath, entry.name, 'agent.md');
      if (fs.existsSync(nestedToml)) {
        filePath = nestedToml;
        fallbackName = entry.name;
        format = 'toml';
      } else if (fs.existsSync(nestedMd)) {
        filePath = nestedMd;
        fallbackName = entry.name;
        format = 'md';
      }
    }
    if (!filePath) continue;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const { meta, body } = format === 'toml' ? parseAgentToml(raw) : parseFrontmatter(raw);
      const name = (meta.name || fallbackName || '').trim();
      if (!name) continue;
      results.push({
        name,
        description: (meta.description || '').trim(),
        avatarText: makeAvatarText(name, meta.avatar),
        avatarColor:
          meta.color && /^#[0-9a-fA-F]{3,8}$/.test(meta.color) ? meta.color : hashColor(name),
        source: sourceLabel,
        filePath,
        mainAgent: true,
        defaultModel: typeof meta.model === 'string' ? meta.model.trim() : '',
        defaultEffort: typeof meta.model_reasoning_effort === 'string'
          ? meta.model_reasoning_effort.trim().toLowerCase()
          : '',
        body,
      });
    } catch {
      // skip unreadable file
    }
  }
}

function scanCustomAgents() {
  const collected = [];
  const codexHome = getCodexHome();
  const cwd = process.cwd();

  collectAgentFiles(path.join(cwd, '.codex', 'agents'), 'workspace', collected);
  collectAgentFiles(path.join(cwd, '.agents', 'agents'), 'workspace', collected);
  collectAgentFiles(path.join(codexHome, 'agents'), 'global', collected);

  const pluginsCacheDir = path.join(codexHome, 'plugins', 'cache');
  if (fs.existsSync(pluginsCacheDir)) {
    try {
      for (const mpEntry of fs.readdirSync(pluginsCacheDir, { withFileTypes: true })) {
        if (!mpEntry.isDirectory()) continue;
        const mpPath = path.join(pluginsCacheDir, mpEntry.name);
        for (const pEntry of fs.readdirSync(mpPath, { withFileTypes: true })) {
          if (!pEntry.isDirectory()) continue;
          const pPath = path.join(mpPath, pEntry.name);
          collectAgentFiles(path.join(pPath, 'agents'), `plugin:${pEntry.name}`, collected);
          for (const verEntry of fs.readdirSync(pPath, { withFileTypes: true })) {
            if (!verEntry.isDirectory()) continue;
            collectAgentFiles(
              path.join(pPath, verEntry.name, 'agents'),
              `plugin:${pEntry.name}`,
              collected,
            );
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const seen = new Map();
  for (const agent of collected) {
    if (!seen.has(agent.name)) {
      seen.set(agent.name, agent);
    }
  }
  return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function validateWorkspaceDir(rawDir) {
  const trimmed = String(rawDir || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  if (!trimmed) return '';
  const resolved = path.resolve(trimmed);
  if (!fs.existsSync(resolved)) {
    throw new Error(`工作区目录不存在：${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`该路径不是文件夹：${resolved}`);
  }
  return resolved;
}

function revealInFileExplorer(targetPath, selectFile = true) {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`路径不存在：${resolved}`);
  }
  if (process.platform === 'win32') {
    if (selectFile) {
      const child = spawn('explorer.exe', [`/select,"${resolved.replace(/"/g, '')}"`], {
        detached: true,
        stdio: 'ignore',
        windowsVerbatimArguments: true,
      });
      child.unref();
    } else {
      const child = spawn('explorer.exe', [resolved], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
    }
    return resolved;
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', selectFile ? ['-R', resolved] : [resolved], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return resolved;
  }
  const dirToOpen = selectFile ? path.dirname(resolved) : resolved;
  const child = spawn('xdg-open', [dirToOpen], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  return resolved;
}

function openFileInEditor(targetPath) {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`文件不存在：${resolved}`);
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const editorCandidates = [
      path.join(localAppData, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
      path.join(localAppData, 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor.cmd'),
    ];
    const cmdEditor = editorCandidates.find((p) => fs.existsSync(p));
    if (cmdEditor) {
      const child = spawn('cmd.exe', ['/c', cmdEditor, resolved], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      return resolved;
    }
    const child = spawn('notepad.exe', [resolved], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return resolved;
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', [resolved], { detached: true, stdio: 'ignore' });
    child.unref();
    return resolved;
  }
  const child = spawn('xdg-open', [resolved], { detached: true, stdio: 'ignore' });
  child.unref();
  return resolved;
}

function pickFolderDialog(initialDir = '') {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ canceled: true, path: '', error: '当前仅支持 Windows 系统文件夹选择器，请手动输入路径。' });
      return;
    }
    const safeInit =
      initialDir && fs.existsSync(initialDir) ? path.resolve(initialDir).replace(/'/g, "''") : '';
    const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(-32000, -32000)
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.ShowInTaskbar = $false
$owner.Show()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择工作区文件夹'
$dlg.ShowNewFolderButton = $true
${safeInit ? `$dlg.SelectedPath = '${safeInit}'` : ''}
$res = $dlg.ShowDialog($owner)
$owner.Close()
$owner.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  Write-Output $dlg.SelectedPath
}
`;
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', psScript],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      resolve({ canceled: true, path: '', error: err.message });
    });
    child.on('close', () => {
      const picked = stdout.trim();
      if (picked && fs.existsSync(picked)) {
        resolve({ canceled: false, path: picked });
      } else {
        resolve({ canceled: true, path: '', error: stderr.trim() || '' });
      }
    });
  });
}

function makeNewGroupSession(title = '默认会话') {
  const now = Date.now();
  return {
    id: `gs_${now}_${Math.random().toString(36).slice(2, 7)}`,
    title: String(title || '默认会话').trim() || '默认会话',
    createdAt: now,
    updatedAt: now,
    messages: [],
    pendingReviews: [],
    memberStates: {},
  };
}

function makeForkTitle(srcTitle) {
  const base = String(srcTitle || '新对话').replace(/^(分叉[:：]\s*)+/, '').trim() || '新对话';
  const full = `分叉：${base}`;
  return full.length > 24 ? full.slice(0, 23) + '…' : full;
}

function formatQuestionnaireTranscriptNote(q) {
  if (!q || !Array.isArray(q.questions) || q.questions.length === 0) return '';
  const qs = q.questions.map((item, i) => `${i + 1}. ${item.question}`).join('；');
  return ` [发起了${q.sourceLabel || '群问卷'}「${q.title || '问卷'}」：${qs}]`;
}

function formatMessagesAsTranscript(messages) {
  const relevant = (messages || []).filter(
    (m) => (m.role === 'user' || m.role === 'agent') && !m.error,
  );
  if (relevant.length === 0) return '';
  return relevant
    .slice(-200)
    .map((m) => {
      const who = m.role === 'user' ? '用户' : m.sender;
      const imgNote =
        Array.isArray(m.images) && m.images.length > 0
          ? ` [发送了图片: ${m.images.map((img) => `${img.name}（${img.summary || '图片'}）`).join('、')}]`
          : '';
      const attachNote =
        Array.isArray(m.attachments) && m.attachments.length > 0
          ? ` [附文件: ${m.attachments.map((a) => `${a.name}（${a.summary || '无概要'}）`).join('、')}]`
          : '';
      const qNote = m.questionnaire ? formatQuestionnaireTranscriptNote(m.questionnaire) : '';
      return `${who}: ${m.text || ''}${qNote}${imgNote}${attachNote}`.trim();
    })
    .join('\n\n');
}

function cloneJsonSafe(val) {
  return JSON.parse(JSON.stringify(val));
}

function normalizeGroupSession(s) {
  const now = Date.now();
  return {
    id: s?.id || `gs_${now}_${Math.random().toString(36).slice(2, 7)}`,
    title: typeof s?.title === 'string' && s.title.trim() ? s.title.trim() : '默认会话',
    createdAt: s?.createdAt || now,
    updatedAt: s?.updatedAt || s?.createdAt || now,
    messages: Array.isArray(s?.messages) ? s.messages : [],
    pendingReviews: Array.isArray(s?.pendingReviews) ? s.pendingReviews : [],
    memberStates:
      s?.memberStates && typeof s.memberStates === 'object' ? { ...s.memberStates } : {},
    forkHistoryEndIndex: Number(s?.forkHistoryEndIndex) || 0,
    forkedFromSessionId: s?.forkedFromSessionId || null,
    forkedFromTitle: typeof s?.forkedFromTitle === 'string' ? s.forkedFromTitle : '',
  };
}

function normalizeFreeModeMaxRounds(val) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n) || n < FREE_MODE_MIN_ROUNDS) return FREE_MODE_MAX_ROUNDS;
  return Math.min(FREE_MODE_MAX_ROUNDS_LIMIT, n);
}

function getGroupFreeModeMaxRounds(group) {
  return normalizeFreeModeMaxRounds(group?.freeModeMaxRounds);
}

function makeNewGroup(name = 'Agent 群聊', workspaceDir = '', unrestrictedMode = false) {
  const now = Date.now();
  const firstSession = makeNewGroupSession('默认会话');
  return {
    id: `g_${now}_${Math.random().toString(36).slice(2, 7)}`,
    name: name.trim() || 'Agent 群聊',
    workspaceDir: typeof workspaceDir === 'string' ? workspaceDir.trim() : '',
    unrestrictedMode: Boolean(unrestrictedMode),
    freeMode: false,
    freeModeMaxRounds: FREE_MODE_MAX_ROUNDS,
    announcement: '',
    announcementVersion: 0,
    createdAt: now,
    updatedAt: now,
    unreadCount: 0,
    members: [],
    files: [],
    activeSessionId: firstSession.id,
    sessions: [firstSession],
  };
}

function normalizeGroup(g) {
  const now = Date.now();
  const members = Array.isArray(g?.members) ? g.members : [];
  let sessions;
  let activeSessionId;

  if (Array.isArray(g?.sessions) && g.sessions.length > 0) {
    sessions = g.sessions.map(normalizeGroupSession);
    activeSessionId = sessions.some((s) => s.id === g.activeSessionId)
      ? g.activeSessionId
      : sessions[0].id;
  } else {
    // Migrate legacy single-session group -> sessions[0] preserving all history & member states
    const migrated = makeNewGroupSession('默认会话');
    migrated.createdAt = g?.createdAt || now;
    migrated.messages = Array.isArray(g?.messages) ? g.messages : [];
    migrated.pendingReviews = Array.isArray(g?.pendingReviews) ? g.pendingReviews : [];
    const lastMsg = migrated.messages[migrated.messages.length - 1];
    migrated.updatedAt = lastMsg?.timestamp || g?.updatedAt || migrated.createdAt;
    const firstUserMsg = migrated.messages.find((m) => m.role === 'user' && m.text);
    if (firstUserMsg?.text) {
      const clean = firstUserMsg.text.replace(/\s+/g, ' ').trim();
      migrated.title = clean.length > 20 ? clean.slice(0, 19) + '…' : clean;
    }
    for (const m of members) {
      if (!m?.name) continue;
      migrated.memberStates[m.name] = {
        conversationId: m.conversationId || null,
        fallbackMode: Boolean(m.fallbackMode),
        lastSeenMsgIndex: Number(m.lastSeenMsgIndex) || 0,
        seenAnnouncementVersion:
          m.seenAnnouncementVersion !== undefined ? Number(m.seenAnnouncementVersion) : -1,
        seenAdminStatus: m.seenAdminStatus !== undefined ? m.seenAdminStatus : null,
        seenAdminPromptVersion: Number(m.seenAdminPromptVersion) || 0,
        seenGroupFormatVersion: Number(m.seenGroupFormatVersion) || 0,
        seenWorkspaceDir: typeof m.seenWorkspaceDir === 'string' ? m.seenWorkspaceDir : '',
      };
    }
    sessions = [migrated];
    activeSessionId = migrated.id;
  }

  return {
    id: g?.id || `g_${now}_${Math.random().toString(36).slice(2, 7)}`,
    name: g?.name || 'Agent 群聊',
    workspaceDir: typeof g?.workspaceDir === 'string' ? g.workspaceDir : '',
    unrestrictedMode: Boolean(g?.unrestrictedMode),
    freeMode: Boolean(g?.freeMode),
    freeModeMaxRounds: normalizeFreeModeMaxRounds(g?.freeModeMaxRounds),
    announcement: typeof g?.announcement === 'string' ? g.announcement : '',
    announcementVersion: Number(g?.announcementVersion) || 0,
    createdAt: g?.createdAt || now,
    updatedAt: g?.updatedAt || g?.createdAt || now,
    unreadCount: Number(g?.unreadCount) || 0,
    members: members.map((m) => ({
      name: m.name,
      description: m.description || '',
      avatarText: m.avatarText || makeAvatarText(m.name || 'AI'),
      avatarColor: m.avatarColor || hashColor(m.name || 'AI'),
      source: m.source || 'global',
      isAdmin: Boolean(m.isAdmin),
      model: typeof m.model === 'string' ? m.model : '',
      effort: typeof m.effort === 'string' ? m.effort : '',
    })),
    files: Array.isArray(g?.files) ? g.files : [],
    activeSessionId,
    sessions,
  };
}

function getGroupSession(group, sessionId) {
  if (!group) return null;
  if (!Array.isArray(group.sessions) || group.sessions.length === 0) {
    const fresh = makeNewGroupSession('默认会话');
    group.sessions = [fresh];
    group.activeSessionId = fresh.id;
  }
  if (sessionId) {
    const found = group.sessions.find((s) => s.id === sessionId);
    if (found) return found;
  }
  const active = group.sessions.find((s) => s.id === group.activeSessionId) || group.sessions[0];
  group.activeSessionId = active.id;
  if (!Array.isArray(active.messages)) active.messages = [];
  if (!Array.isArray(active.pendingReviews)) active.pendingReviews = [];
  if (!active.memberStates || typeof active.memberStates !== 'object') active.memberStates = {};
  return active;
}

function getMemberSessionState(session, agentName) {
  if (!session.memberStates || typeof session.memberStates !== 'object') {
    session.memberStates = {};
  }
  if (!session.memberStates[agentName]) {
    session.memberStates[agentName] = {
      conversationId: null,
      fallbackMode: false,
      lastSeenMsgIndex: 0,
      seenAnnouncementVersion: -1,
      seenAdminStatus: null,
      seenAdminPromptVersion: 0,
      seenGroupFormatVersion: 0,
      seenWorkspaceDir: '',
    };
  }
  return session.memberStates[agentName];
}

function formatGroupHistoryForDm(group, groupSession = null) {
  const sess = groupSession || getGroupSession(group);
  const relevant = (sess?.messages || []).filter(
    (m) => m.role === 'user' || m.role === 'agent',
  );
  if (relevant.length === 0) return '';
  return relevant
    .slice(-150)
    .map((m) => {
      const who = m.role === 'user' ? '用户' : m.sender;
      const imgNote =
        Array.isArray(m.images) && m.images.length > 0
          ? ` [发送了图片: ${m.images.map((img) => `${img.name}（${img.summary || '图片'}）`).join('、')}]`
          : '';
      const attachNote =
        Array.isArray(m.attachments) && m.attachments.length > 0
          ? ` [附文件: ${m.attachments.map((a) => `${a.name}（${a.summary || '无概要'}）`).join('、')}]`
          : '';
      const qNote = m.questionnaire ? formatQuestionnaireTranscriptNote(m.questionnaire) : '';
      return `${who}: ${m.text || ''}${qNote}${imgNote}${attachNote}`.trim();
    })
    .join('\n\n');
}

function formatGroupFilesNoteForDm(group) {
  const validFiles = (group.files || []).filter((f) => f.path && fs.existsSync(f.path));
  if (validFiles.length === 0) return '';
  const rows = validFiles.map(
    (f, i) =>
      `${i + 1}. ${f.name} — 概要：${f.summary || '无'}（上传者：${f.uploader}，路径：${f.path}）`,
  );
  return `【原群聊中的参考文件（如有需要可按需读取）】\n${rows.join('\n')}`;
}

function makeNewDmSession({
  title = '新对话',
  mode = 'standalone',
  sourceGroup = null,
  sourceMember = null,
  workspaceDir = '',
  model = '',
  effort = '',
} = {}) {
  const now = Date.now();
  const session = {
    id: `s_${now}_${Math.random().toString(36).slice(2, 7)}`,
    title: String(title || '新对话').trim() || '新对话',
    mode: mode === 'from_group' ? 'from_group' : 'standalone',
    workspaceDir: typeof workspaceDir === 'string' ? workspaceDir.trim() : '',
    seenWorkspaceDir: '',
    model: typeof model === 'string' ? model.trim() : '',
    effort: typeof effort === 'string' ? effort.trim() : '',
    sourceGroupId: null,
    sourceGroupName: '',
    sourceGroupMsgCount: 0,
    sourceGroupAnnVer: 0,
    seededAnnouncement: '',
    seededGroupTranscript: '',
    seededGroupFilesNote: '',
    conversationId: null,
    fallbackMode: false,
    createdAt: now,
    updatedAt: now,
    messages: [],
    files: [],
  };
  if (mode === 'from_group' && sourceGroup) {
    const srcSession = getGroupSession(sourceGroup);
    session.sourceGroupId = sourceGroup.id;
    session.sourceGroupSessionId = srcSession?.id || null;
    session.sourceGroupName = sourceGroup.name || '群聊';
    session.workspaceDir = (sourceGroup.workspaceDir || '').trim();
    if (sourceMember) {
      session.model = (sourceMember.model || '').trim();
      session.effort = (sourceMember.effort || '').trim();
    }
    session.sourceGroupMsgCount = (srcSession?.messages || []).length;
    session.sourceGroupAnnVer = Number(sourceGroup.announcementVersion) || 0;
    session.seededAnnouncement = (sourceGroup.announcement || '').trim();
    session.seededGroupTranscript = formatGroupHistoryForDm(sourceGroup, srcSession);
    session.seededGroupFilesNote = formatGroupFilesNoteForDm(sourceGroup);
    session.title = `来自「${session.sourceGroupName}」`;
    const wsNote = session.workspaceDir ? `，已继承群工作区` : '';
    session.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'system',
      sender: 'system',
      text: `已从群聊「${session.sourceGroupName}」进入私聊（将在首条消息时自动注入该群历史聊天记录与群公告${wsNote}，不带群聊规范）`,
      timestamp: now,
    });
  }
  return session;
}

function makeNewDm(agentDef, initialSessionOptions = {}, unrestrictedMode = false) {
  const now = Date.now();
  const firstSession = makeNewDmSession(initialSessionOptions);
  return {
    id: `dm_${now}_${Math.random().toString(36).slice(2, 7)}`,
    agentName: agentDef.name,
    description: agentDef.description || '',
    avatarText: agentDef.avatarText || makeAvatarText(agentDef.name),
    avatarColor: agentDef.avatarColor || hashColor(agentDef.name),
    source: agentDef.source || 'global',
    unrestrictedMode: Boolean(unrestrictedMode),
    createdAt: now,
    updatedAt: now,
    unreadCount: 0,
    activeSessionId: firstSession.id,
    sessions: [firstSession],
  };
}

function normalizeDmSession(s) {
  const now = Date.now();
  return {
    id: s?.id || `s_${now}_${Math.random().toString(36).slice(2, 7)}`,
    title: typeof s?.title === 'string' && s.title.trim() ? s.title.trim() : '新对话',
    mode: s?.mode === 'from_group' ? 'from_group' : 'standalone',
    workspaceDir: typeof s?.workspaceDir === 'string' ? s.workspaceDir : '',
    seenWorkspaceDir: typeof s?.seenWorkspaceDir === 'string' ? s.seenWorkspaceDir : '',
    model: typeof s?.model === 'string' ? s.model : '',
    effort: typeof s?.effort === 'string' ? s.effort : '',
    sourceGroupId: s?.sourceGroupId || null,
    sourceGroupName: typeof s?.sourceGroupName === 'string' ? s.sourceGroupName : '',
    sourceGroupMsgCount: Number(s?.sourceGroupMsgCount) || 0,
    sourceGroupAnnVer: Number(s?.sourceGroupAnnVer) || 0,
    seededAnnouncement: typeof s?.seededAnnouncement === 'string' ? s.seededAnnouncement : '',
    seededGroupTranscript:
      typeof s?.seededGroupTranscript === 'string' ? s.seededGroupTranscript : '',
    seededGroupFilesNote:
      typeof s?.seededGroupFilesNote === 'string' ? s.seededGroupFilesNote : '',
    seededForkTranscript:
      typeof s?.seededForkTranscript === 'string' ? s.seededForkTranscript : '',
    forkedFromSessionId: s?.forkedFromSessionId || null,
    forkedFromTitle: typeof s?.forkedFromTitle === 'string' ? s.forkedFromTitle : '',
    conversationId: s?.conversationId || null,
    fallbackMode: Boolean(s?.fallbackMode),
    createdAt: s?.createdAt || now,
    updatedAt: s?.updatedAt || s?.createdAt || now,
    messages: Array.isArray(s?.messages) ? s.messages : [],
    files: Array.isArray(s?.files) ? s.files : [],
  };
}

function normalizeDm(d) {
  const now = Date.now();
  const rawSessions = Array.isArray(d?.sessions) && d.sessions.length > 0
    ? d.sessions.map(normalizeDmSession)
    : [makeNewDmSession()];
  const activeSessionId = rawSessions.some((s) => s.id === d?.activeSessionId)
    ? d.activeSessionId
    : rawSessions[0].id;
  return {
    id: d?.id || `dm_${now}_${Math.random().toString(36).slice(2, 7)}`,
    agentName: String(d?.agentName || '').trim(),
    description: typeof d?.description === 'string' ? d.description : '',
    avatarText: d?.avatarText || makeAvatarText(d?.agentName || 'AI'),
    avatarColor: d?.avatarColor || hashColor(d?.agentName || 'AI'),
    source: d?.source || 'global',
    unrestrictedMode: Boolean(d?.unrestrictedMode),
    createdAt: d?.createdAt || now,
    updatedAt: d?.updatedAt || d?.createdAt || now,
    unreadCount: Number(d?.unreadCount) || 0,
    activeSessionId,
    sessions: rawSessions,
  };
}

function isValidModelId(val) {
  const s = String(val || '').trim();
  return Boolean(s) && s !== MODEL_LOADING_PLACEHOLDER;
}

function normalizeAgentModels(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const agentName = String(k || '').trim();
    if (!agentName || !v || typeof v !== 'object') continue;
    const model = isValidModelId(v.model) ? String(v.model).trim() : '';
    const rawEffort = String(v.effort || '').trim().toLowerCase();
    const effort = EFFORT_LEVELS.includes(rawEffort) ? rawEffort : '';
    if (model || effort) {
      out[agentName] = { model, effort };
    }
  }
  return out;
}

function inferAgentModelsFromChats(groups, dms) {
  const latest = new Map(); // agentName -> { model, effort, updatedAt }
  const consider = (agentName, rawModel, rawEffort, updatedAt) => {
    const name = String(agentName || '').trim();
    if (!name) return;
    if (String(rawModel || '').trim() === MODEL_LOADING_PLACEHOLDER) return;
    const model = isValidModelId(rawModel) ? String(rawModel).trim() : '';
    const eff = String(rawEffort || '').trim().toLowerCase();
    const effort = EFFORT_LEVELS.includes(eff) ? eff : '';
    if (!model && !effort) return;
    const ts = Number(updatedAt) || 0;
    const prev = latest.get(name);
    if (!prev || ts >= prev.updatedAt) {
      latest.set(name, { model, effort, updatedAt: ts });
    }
  };
  for (const g of groups || []) {
    for (const m of g?.members || []) {
      consider(m?.name, m?.model, m?.effort, g?.updatedAt || g?.createdAt || 0);
    }
  }
  for (const d of dms || []) {
    for (const s of d?.sessions || []) {
      consider(d?.agentName, s?.model, s?.effort, s?.updatedAt || s?.createdAt || d?.updatedAt || 0);
    }
  }
  const out = {};
  for (const [name, entry] of latest.entries()) {
    out[name] = { model: entry.model, effort: entry.effort };
  }
  return out;
}

function normalizeModelCache(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { models: [], updatedAt: 0 };
  }
  const rawModels = Array.isArray(raw.models) ? raw.models : [];
  const models = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!id) continue;
    const label = String(item.label || id).trim() || id;
    const efforts = Array.isArray(item.efforts)
      ? item.efforts
          .map((e) => String(e || '').trim().toLowerCase())
          .filter((e) => EFFORT_LEVELS.includes(e))
      : [];
    const variants = {};
    if (item.variants && typeof item.variants === 'object' && !Array.isArray(item.variants)) {
      for (const [ek, ev] of Object.entries(item.variants)) {
        const cleanK = String(ek || '').trim().toLowerCase();
        const cleanV = String(ev || '').trim();
        if (EFFORT_LEVELS.includes(cleanK) && cleanV) {
          variants[cleanK] = cleanV;
        }
      }
    }
    models.push({ id, label, efforts, variants });
  }
  const updatedAt = Number(raw.updatedAt) || 0;
  return { models, updatedAt: models.length > 0 ? updatedAt : 0 };
}

function getSavedAgentModel(agentName) {
  const name = String(agentName || '').trim();
  const entry = name ? state.agentModels?.[name] : null;
  const model = isValidModelId(entry?.model) ? String(entry.model).trim() : '';
  const rawEffort = String(entry?.effort || '').trim().toLowerCase();
  const effort = EFFORT_LEVELS.includes(rawEffort) ? rawEffort : '';
  return { model, effort };
}

function setSavedAgentModel(agentName, model, effort) {
  const name = String(agentName || '').trim();
  if (!name) return;
  if (!state.agentModels || typeof state.agentModels !== 'object') {
    state.agentModels = {};
  }
  const cleanModel = isValidModelId(model) ? String(model).trim() : '';
  const rawEffort = String(effort || '').trim().toLowerCase();
  const cleanEffort = EFFORT_LEVELS.includes(rawEffort) ? rawEffort : '';
  if (cleanModel || cleanEffort) {
    state.agentModels[name] = { model: cleanModel, effort: cleanEffort };
  } else {
    delete state.agentModels[name];
  }
}

function loadState() {
  try {
    if (fs.existsSync(stateFilePath)) {
      const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
      const dms = Array.isArray(parsed.dms)
        ? parsed.dms.map(normalizeDm).filter((d) => d.agentName)
        : [];
      const agentAvatars = normalizeAgentAvatars(parsed.agentAvatars);
      const modelCache = normalizeModelCache(parsed.modelCache);
      const hasExplicitAgentModels =
        parsed.agentModels && typeof parsed.agentModels === 'object' && !Array.isArray(parsed.agentModels);
      if (Array.isArray(parsed.groups) && parsed.groups.length > 0) {
        const groups = parsed.groups.map(normalizeGroup);
        const agentModels = hasExplicitAgentModels
          ? normalizeAgentModels(parsed.agentModels)
          : inferAgentModelsFromChats(groups, dms);
        const activeGroupId = groups.some((g) => g.id === parsed.activeGroupId)
          ? parsed.activeGroupId
          : groups[0].id;
        const activeDmId = dms.some((d) => d.id === parsed.activeDmId)
          ? parsed.activeDmId
          : dms[0]?.id || null;
        const activeChatType =
          parsed.activeChatType === 'dm' && activeDmId ? 'dm' : 'group';
        return {
          activeChatType,
          activeGroupId,
          activeDmId,
          defaultUnrestrictedMode: Boolean(parsed.defaultUnrestrictedMode),
          notificationsEnabled: parsed.notificationsEnabled !== false,
          groups,
          dms,
          agentAvatars,
          agentModels,
          modelCache,
        };
      }
      if (Array.isArray(parsed.members) || Array.isArray(parsed.messages)) {
        const g = normalizeGroup({
          name: 'Agent 群聊',
          members: Array.isArray(parsed.members) ? parsed.members : [],
          messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        });
        const agentModels = hasExplicitAgentModels
          ? normalizeAgentModels(parsed.agentModels)
          : inferAgentModelsFromChats([g], dms);
        return {
          activeChatType: 'group',
          activeGroupId: g.id,
          activeDmId: null,
          defaultUnrestrictedMode: Boolean(parsed.defaultUnrestrictedMode),
          notificationsEnabled: parsed.notificationsEnabled !== false,
          groups: [g],
          dms,
          agentAvatars,
          agentModels,
          modelCache,
        };
      }
    }
  } catch {
    // start fresh on corrupt state
  }
  const initial = makeNewGroup('Agent 群聊');
  return {
    activeChatType: 'group',
    activeGroupId: initial.id,
    activeDmId: null,
    defaultUnrestrictedMode: false,
    notificationsEnabled: true,
    groups: [initial],
    dms: [],
    agentAvatars: {},
    agentModels: {},
    modelCache: { models: [], updatedAt: 0 },
  };
}

let state = loadState();
if (state.modelCache && Array.isArray(state.modelCache.models) && state.modelCache.models.length > 0) {
  cachedModels = state.modelCache.models;
  cachedModelsAt = Number(state.modelCache.updatedAt) || 0;
}

function saveState() {
  const tmpPath = stateFilePath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(tmpPath, stateFilePath);
}

function getGroup(groupId) {
  if (groupId) {
    const found = state.groups.find((g) => g.id === groupId);
    if (found) return found;
  }
  let active = state.groups.find((g) => g.id === state.activeGroupId);
  if (!active) {
    if (state.groups.length === 0) {
      const fresh = makeNewGroup('Agent 群聊');
      state.groups.push(fresh);
    }
    active = state.groups[0];
    state.activeGroupId = active.id;
  }
  if (!Array.isArray(active.files)) active.files = [];
  getGroupSession(active);
  return active;
}

// Live file ownership claims inside groupFilesDir to prevent concurrent agents from claiming each other's disk files:
// Map<normalizedPathKey, { agentName: string, mtimeMs: number, updatedAt: number }>
const groupDirClaimedByAgent = new Map();

function upsertGroupFile(group, { name, buffer, summary, uploader }) {
  const dir = getGroupFilesDir(group.id);
  const safeName = sanitizeFileName(name, '.md');
  const fullPath = path.join(dir, safeName);
  fs.writeFileSync(fullPath, buffer);
  let diskMtimeMs = Date.now();
  try {
    diskMtimeMs = fs.statSync(fullPath).mtimeMs;
  } catch {
    // ignore
  }
  groupDirClaimedByAgent.set(normalizePathKey(fullPath), {
    agentName: uploader,
    mtimeMs: diskMtimeMs,
    updatedAt: Date.now(),
  });

  const textForSummary = isTextFile(safeName) ? buffer.toString('utf8') : '';
  const finalSummary =
    (summary && String(summary).trim()) || extractAutoSummary(safeName, textForSummary);

  const now = Date.now();
  const existing = group.files.find((f) => f.name === safeName);
  if (existing) {
    existing.path = fullPath;
    existing.summary = finalSummary;
    existing.uploader = uploader;
    existing.size = buffer.length;
    existing.uploadedAt = now;
    existing.diskMtimeMs = diskMtimeMs;
    return existing;
  }

  const record = {
    id: `f_${now}_${Math.random().toString(36).slice(2, 7)}`,
    name: safeName,
    path: fullPath,
    summary: finalSummary,
    uploader,
    size: buffer.length,
    uploadedAt: now,
    diskMtimeMs,
  };
  group.files.unshift(record);
  return record;
}

function syncExternalFilesFromDisk(group, uploaderName, knownFileMtimes, thisTurnTouchedPaths = null) {
  const dir = getGroupFilesDir(group.id);
  const added = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return added;
  }
  const touchedSet = thisTurnTouchedPaths instanceof Set ? thisTurnTouchedPaths : new Set();

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(dir, entry.name);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    const prevMtime = knownFileMtimes.get(entry.name);
    if (prevMtime !== undefined && prevMtime === stat.mtimeMs) continue;

    const pathKey = normalizePathKey(fullPath);
    const touchedByThisAgent = touchedSet.has(pathKey);
    const existingRecord = group.files.find((f) => f.name === entry.name);

    // If this exact file version on disk was already recorded by another agent, the user,
    // or an earlier upsert in this turn (e.g. mid-turn progress <group_file>), do NOT re-claim it!
    if (
      !touchedByThisAgent &&
      existingRecord &&
      existingRecord.diskMtimeMs !== undefined &&
      existingRecord.diskMtimeMs === stat.mtimeMs
    ) {
      continue;
    }

    // If another concurrent agent explicitly claimed this path via a live write/edit tool call,
    // do NOT steal attribution while the other agent is still running!
    const liveClaim = groupDirClaimedByAgent.get(pathKey);
    if (!touchedByThisAgent && liveClaim && liveClaim.agentName !== uploaderName) {
      continue;
    }

    // Newly created or modified directly on disk by this agent
    let summary = '';
    if (isTextFile(entry.name)) {
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const { meta, body } = parseFrontmatter(raw);
        summary = (meta.summary || meta.description || '').trim() || extractAutoSummary(entry.name, body);
      } catch {
        summary = '群文件';
      }
    } else {
      summary = extractAutoSummary(entry.name, '');
    }

    const now = Date.now();
    let record = existingRecord;
    if (record) {
      record.path = fullPath;
      record.size = stat.size;
      record.summary = summary;
      record.uploader = uploaderName;
      record.uploadedAt = now;
      record.diskMtimeMs = stat.mtimeMs;
    } else {
      record = {
        id: `f_${now}_${Math.random().toString(36).slice(2, 7)}`,
        name: entry.name,
        path: fullPath,
        summary,
        uploader: uploaderName,
        size: stat.size,
        uploadedAt: now,
        diskMtimeMs: stat.mtimeMs,
      };
      group.files.unshift(record);
    }
    groupDirClaimedByAgent.set(pathKey, {
      agentName: uploaderName,
      mtimeMs: stat.mtimeMs,
      updatedAt: now,
    });
    added.push(record);
  }
  return added;
}

function snapshotDirMtimes(groupId) {
  const dir = getGroupFilesDir(groupId);
  const map = new Map();
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const stat = fs.statSync(path.join(dir, entry.name));
      map.set(entry.name, stat.mtimeMs);
    }
  } catch {
    // ignore
  }
  return map;
}

function extractGroupFileBlocks(responseText) {
  const extracted = [];
  const regex = /<group_file\s+([^>]+)>([\s\S]*?)<\/group_file>/gi;
  const cleaned = responseText.replace(regex, (_, attrsStr, content) => {
    const nameMatch = attrsStr.match(/name\s*=\s*["']([^"']+)["']/i);
    const summaryMatch = attrsStr.match(/summary\s*=\s*["']([^"']+)["']/i);
    let fileName = (nameMatch?.[1] || '').trim();
    if (fileName && !path.extname(fileName)) {
      fileName += '.md';
    }
    extracted.push({
      name: fileName || `detail_${Date.now()}.md`,
      summary: (summaryMatch?.[1] || '').trim(),
      content: content.replace(/^\r?\n/, '').replace(/\r?\n$/, '') + '\n',
    });
    return '';
  });
  return {
    cleanedText: cleaned.trim(),
    extractedFiles: extracted,
  };
}

// Per-group-session pending agents: Map<`${groupId}::${sessionId}`, Set<agentName>>
const pendingByGroupSession = new Map();
// Per-group-session-agent live activity: Map<`${groupId}::${sessionId}::${agentName}`, { status, phase, updatedAt }>
const agentActivityByGroupSession = new Map();
const agentQueues = new Map();
// Per-DM-session pending keys: Set<`${dmId}::${sessionId}`>
const pendingDmSessions = new Set();
// Per-DM-session live activity: Map<`${dmId}::${sessionId}`, { status, phase, updatedAt }>
const dmActivityBySession = new Map();
const dmSessionQueues = new Map();
// Live interactive permission requests awaiting user decision in ACP mode:
// Map<permId, { id, scope, groupId, dmId, sessionId, agentName, toolName, title, detail, options, createdAt, resolve }>
const pendingPermissionRequests = new Map();
// Free discussion mode runtime state per group session: Map<`${groupId}::${sessionId}`, runtimeObj>
const freeModeRuntimeBySession = new Map();
let activeGlobalRuns = 0;
const globalWaiters = [];

function getDm(dmId) {
  if (!Array.isArray(state.dms)) state.dms = [];
  if (dmId) {
    const found = state.dms.find((d) => d.id === dmId);
    if (found) return found;
  }
  if (state.activeDmId) {
    const found = state.dms.find((d) => d.id === state.activeDmId);
    if (found) return found;
  }
  return state.dms[0] || null;
}

function getDmSession(dm, sessionId) {
  if (!dm) return null;
  if (!Array.isArray(dm.sessions) || dm.sessions.length === 0) {
    const fresh = makeNewDmSession();
    dm.sessions = [fresh];
    dm.activeSessionId = fresh.id;
  }
  if (sessionId) {
    const found = dm.sessions.find((s) => s.id === sessionId);
    if (found) return found;
  }
  const active = dm.sessions.find((s) => s.id === dm.activeSessionId) || dm.sessions[0];
  dm.activeSessionId = active.id;
  if (!Array.isArray(active.files)) active.files = [];
  if (!Array.isArray(active.messages)) active.messages = [];
  return active;
}

function isDmSessionPending(dmId, sessionId) {
  return pendingDmSessions.has(`${dmId}::${sessionId}`);
}

function isDmPending(dmId) {
  const prefix = `${dmId}::`;
  for (const key of pendingDmSessions) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function getPendingSet(groupId, sessionId) {
  const key = `${groupId}::${sessionId}`;
  let set = pendingByGroupSession.get(key);
  if (!set) {
    set = new Set();
    pendingByGroupSession.set(key, set);
  }
  return set;
}

function getGroupPendingAgents(groupId) {
  const prefix = `${groupId}::`;
  const names = new Set();
  for (const [key, set] of pendingByGroupSession.entries()) {
    if (key.startsWith(prefix)) {
      for (const n of set) names.add(n);
    }
  }
  return Array.from(names);
}

function setGroupAgentActivity(groupId, sessionId, agentName, status, phase = 'thinking') {
  if (!groupId || !sessionId || !agentName || !status) return;
  agentActivityByGroupSession.set(`${groupId}::${sessionId}::${agentName}`, {
    status: String(status).trim(),
    phase: String(phase || 'thinking'),
    updatedAt: Date.now(),
  });
}

function clearGroupAgentActivity(groupId, sessionId, agentName) {
  agentActivityByGroupSession.delete(`${groupId}::${sessionId}::${agentName}`);
}

function getGroupSessionPendingActivities(groupId, sessionId) {
  const pSet = pendingByGroupSession.get(`${groupId}::${sessionId}`);
  if (!pSet || pSet.size === 0) return [];
  const items = [];
  for (const agentName of pSet) {
    const act = agentActivityByGroupSession.get(`${groupId}::${sessionId}::${agentName}`);
    items.push({
      agentName,
      status: act?.status || '正在思考…',
      phase: act?.phase || 'thinking',
    });
  }
  return items;
}

function getGroupPendingActivities(groupId) {
  const prefix = `${groupId}::`;
  const byAgent = new Map();
  for (const [key, set] of pendingByGroupSession.entries()) {
    if (!key.startsWith(prefix)) continue;
    const sessionId = key.slice(prefix.length);
    for (const agentName of set) {
      const act = agentActivityByGroupSession.get(`${groupId}::${sessionId}::${agentName}`);
      const prev = byAgent.get(agentName);
      if (!prev || (act && act.updatedAt >= prev.updatedAt)) {
        byAgent.set(agentName, {
          agentName,
          status: act?.status || '正在思考…',
          phase: act?.phase || 'thinking',
          updatedAt: act?.updatedAt || 0,
        });
      }
    }
  }
  return Array.from(byAgent.values()).map(({ agentName, status, phase }) => ({
    agentName,
    status,
    phase,
  }));
}

function setDmSessionActivity(dmId, sessionId, status, phase = 'thinking') {
  if (!dmId || !sessionId || !status) return;
  dmActivityBySession.set(`${dmId}::${sessionId}`, {
    status: String(status).trim(),
    phase: String(phase || 'thinking'),
    updatedAt: Date.now(),
  });
}

function clearDmSessionActivity(dmId, sessionId) {
  dmActivityBySession.delete(`${dmId}::${sessionId}`);
}

function getDmSessionPendingActivity(dmId, sessionId) {
  const key = `${dmId}::${sessionId}`;
  if (!pendingDmSessions.has(key)) return null;
  const act = dmActivityBySession.get(key);
  return {
    status: act?.status || '正在思考…',
    phase: act?.phase || 'thinking',
  };
}

function getDmPendingActivity(dmId) {
  const prefix = `${dmId}::`;
  let latest = null;
  for (const key of pendingDmSessions) {
    if (!key.startsWith(prefix)) continue;
    const act = dmActivityBySession.get(key);
    const candidate = {
      status: act?.status || '正在思考…',
      phase: act?.phase || 'thinking',
      updatedAt: act?.updatedAt || 0,
    };
    if (!latest || candidate.updatedAt >= latest.updatedAt) {
      latest = candidate;
    }
  }
  return latest ? { status: latest.status, phase: latest.phase } : null;
}

let lastDesktopNotifyAt = 0;
let lastDesktopNotifyKind = '';

function escapeXmlText(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sendDesktopNotification({ title = 'Agent Group', body = '', kind = 'done', force = false } = {}) {
  if (!force && state.notificationsEnabled === false) return false;
  const cleanTitle = truncateInline(title || 'Agent Group', 64);
  const cleanBody = truncateInline(body || '有新的消息更新', 140);
  const now = Date.now();
  // Prevent overlapping duplicate chimes within 1.2s for the same kind (still allow awaiting to interrupt done)
  if (!force && now - lastDesktopNotifyAt < 1200 && lastDesktopNotifyKind === kind) {
    return false;
  }
  lastDesktopNotifyAt = now;
  lastDesktopNotifyKind = kind;

  const logFile = process.env.AGENT_GROUP_CHAT_NOTIFY_LOG;
  if (logFile) {
    try {
      fs.appendFileSync(
        logFile,
        JSON.stringify({ ts: now, kind, title: cleanTitle, body: cleanBody }) + '\n',
        'utf8',
      );
    } catch {
      // ignore
    }
  }
  if (process.env.AGENT_GROUP_CHAT_DISABLE_NOTIFY === '1') {
    return true;
  }

  try {
    if (process.platform === 'win32') {
      const wavName =
        kind === 'awaiting'
          ? 'Windows Notify Calendar.wav'
          : kind === 'error'
            ? 'Windows Notify System Generic.wav'
            : 'Windows Notify Messaging.wav';
      const fallbackSound =
        kind === 'awaiting' ? 'Exclamation' : kind === 'error' ? 'Hand' : 'Asterisk';
      const toastXml = `<toast><visual><binding template="ToastGeneric"><text>${escapeXmlText(cleanTitle)}</text><text>${escapeXmlText(cleanBody)}</text></binding></visual><audio silent="true"/></toast>`;
      const psEsc = (s) => String(s || '').replace(/'/g, "''");
      const psScript = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'SilentlyContinue'
$shown = $false
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
  $xml.LoadXml('${psEsc(toastXml)}')
  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
  $shown = $true
} catch {}
if (-not $shown) {
  try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $ni = New-Object System.Windows.Forms.NotifyIcon
    $ni.Icon = [System.Drawing.SystemIcons]::Information
    $ni.Visible = $true
    $ni.ShowBalloonTip(5000, '${psEsc(cleanTitle)}', '${psEsc(cleanBody)}', [System.Windows.Forms.ToolTipIcon]::Info)
    Start-Sleep -Milliseconds 300
  } catch {}
}
try {
  $wav = Join-Path $env:WINDIR 'Media\\${psEsc(wavName)}'
  if (Test-Path $wav) {
    (New-Object System.Media.SoundPlayer $wav).PlaySync()
  } else {
    [System.Media.SystemSounds]::${fallbackSound}.Play()
    Start-Sleep -Milliseconds 600
  }
} catch {}
if ($ni) {
  try { $ni.Visible = $false; $ni.Dispose() } catch {}
}
`;
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
        { detached: true, stdio: 'ignore', windowsHide: true },
      );
      child.unref();
      return true;
    }

    if (process.platform === 'darwin') {
      const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const sound = kind === 'awaiting' ? 'Ping' : 'Glass';
      const child = spawn(
        'osascript',
        ['-e', `display notification "${esc(cleanBody)}" with title "${esc(cleanTitle)}" sound name "${sound}"`],
        { detached: true, stdio: 'ignore' },
      );
      child.unref();
      return true;
    }

    const child = spawn('notify-send', [cleanTitle, cleanBody], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function formatPermissionDetail(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return '';
  const params = toolCall.args || toolCall.rawInput || {};
  const cmd = getToolParam(params, ['CommandLine', 'command', 'cmd']);
  if (cmd) return cmd.slice(0, 400);
  const fp = getToolParam(params, ['Path', 'TargetFile', 'AbsolutePath', 'path', 'file_path']);
  if (fp) {
    const summary = getToolParam(params, ['toolSummary', 'description']);
    return summary ? `${summary} (${fp})` : fp;
  }
  const url = getToolParam(params, ['Url', 'url']);
  if (url) return url;
  if (toolCall.title && typeof toolCall.title === 'string') {
    return toolCall.title.slice(0, 300);
  }
  try {
    const s = JSON.stringify(params);
    return s && s !== '{}' ? s.slice(0, 300) : '';
  } catch {
    return '';
  }
}

function registerPermissionRequest({
  scope,
  groupId = '',
  dmId = '',
  sessionId = '',
  agentName = '',
  toolCall = null,
  options = [],
  signal = null,
}) {
  const permId = `perm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const toolName = String(toolCall?.name || '').trim() || 'tool';
  const desc = describeToolActivity(toolName, toolCall?.args || toolCall?.rawInput || null);
  const normalizedOptions = Array.isArray(options)
    ? options
        .filter((o) => o && typeof o.optionId === 'string')
        .map((o) => ({
          optionId: o.optionId,
          name: String(o.name || o.optionId),
          kind: String(o.kind || ''),
        }))
    : [];
  const promise = new Promise((resolve) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      pendingPermissionRequests.delete(permId);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(val);
    };
    const onAbort = () => done(null);
    if (signal) {
      if (signal.aborted) {
        done(null);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    pendingPermissionRequests.set(permId, {
      id: permId,
      scope,
      groupId,
      dmId,
      sessionId,
      agentName,
      toolName,
      summary: desc.active,
      title: String(toolCall?.title || toolName),
      detail: formatPermissionDetail(toolCall),
      options: normalizedOptions,
      createdAt: Date.now(),
      resolve: done,
    });
    const chatLabel =
      scope === 'dm'
        ? agentName || '私聊'
        : state.groups.find((g) => g.id === groupId)?.name || '群聊';
    sendDesktopNotification({
      kind: 'awaiting',
      title: `待你确认权限 · ${chatLabel}`,
      body: `${agentName}：${desc.active}`,
    });
  });
  return { permId, promise };
}

function serializePermissionRequest(entry) {
  return {
    id: entry.id,
    scope: entry.scope,
    groupId: entry.groupId,
    dmId: entry.dmId,
    sessionId: entry.sessionId,
    agentName: entry.agentName,
    toolName: entry.toolName,
    summary: entry.summary,
    title: entry.title,
    detail: entry.detail,
    options: entry.options,
    createdAt: entry.createdAt,
  };
}

function getPendingPermissionsForGroupSession(groupId, sessionId) {
  const list = [];
  for (const entry of pendingPermissionRequests.values()) {
    if (entry.scope === 'group' && entry.groupId === groupId && entry.sessionId === sessionId) {
      list.push(serializePermissionRequest(entry));
    }
  }
  return list.sort((a, b) => a.createdAt - b.createdAt);
}

function getPendingPermissionsForDmSession(dmId, sessionId) {
  const list = [];
  for (const entry of pendingPermissionRequests.values()) {
    if (entry.scope === 'dm' && entry.dmId === dmId && entry.sessionId === sessionId) {
      list.push(serializePermissionRequest(entry));
    }
  }
  return list.sort((a, b) => a.createdAt - b.createdAt);
}

function pickAutoApproveOptionId(options) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const allowAlways = options.find((o) => String(o?.kind || '').toLowerCase() === 'allow_always');
  if (allowAlways?.optionId) return allowAlways.optionId;
  const allowOnce = options.find((o) => String(o?.kind || '').toLowerCase() === 'allow_once');
  if (allowOnce?.optionId) return allowOnce.optionId;
  const byName = options.find((o) => /^allow/i.test(String(o?.optionId || o?.name || '')));
  return byName?.optionId || options[0]?.optionId || null;
}

function autoApprovePendingPermissionsMatching(predicate) {
  for (const entry of Array.from(pendingPermissionRequests.values())) {
    if (predicate(entry)) {
      const optId = pickAutoApproveOptionId(entry.options);
      entry.resolve(optId);
    }
  }
}

function cancelPendingPermissionsMatching(predicate) {
  for (const entry of Array.from(pendingPermissionRequests.values())) {
    if (predicate(entry)) {
      entry.resolve(null);
    }
  }
}

function getFreeModeKey(groupId, sessionId) {
  return `${groupId}::${sessionId}`;
}

function getFreeModeRuntime(groupId, sessionId) {
  const key = getFreeModeKey(groupId, sessionId);
  const group = state.groups.find((g) => g.id === groupId);
  const configuredMax = getGroupFreeModeMaxRounds(group);
  let rt = freeModeRuntimeBySession.get(key);
  if (!rt) {
    rt = {
      generation: 0,
      round: 0,
      maxRounds: configuredMax,
      phase: 'idle', // 'idle' | 'bidding' | 'selected' | 'paused' | 'exhausted' | 'ended'
      paused: false,
      exhausted: false,
      biddingAgents: [],
      bids: [],
      winner: '',
      triggerKind: '', // 'dice' | 'mention'
      statusText: '',
      missCounts: {},
      waveRemaining: 0,
      waveLastSpeaker: '',
      waveTriggeredMention: false,
      abortController: null,
    };
    freeModeRuntimeBySession.set(key, rt);
  } else {
    rt.maxRounds = configuredMax;
  }
  return rt;
}

function abortFreeModeBidding(rt) {
  if (rt && rt.abortController) {
    try {
      rt.abortController.abort();
    } catch {
      // ignore
    }
    rt.abortController = null;
  }
}

function resetFreeModeSession(groupId, sessionId, { keepMissCounts = false } = {}) {
  const rt = getFreeModeRuntime(groupId, sessionId);
  const group = state.groups.find((g) => g.id === groupId);
  abortFreeModeBidding(rt);
  rt.generation += 1;
  rt.round = 0;
  rt.maxRounds = getGroupFreeModeMaxRounds(group);
  rt.phase = 'idle';
  rt.paused = false;
  rt.exhausted = false;
  rt.biddingAgents = [];
  rt.bids = [];
  rt.winner = '';
  rt.triggerKind = '';
  rt.statusText = '';
  rt.waveRemaining = 0;
  rt.waveLastSpeaker = '';
  rt.waveTriggeredMention = false;
  if (!keepMissCounts) {
    rt.missCounts = {};
  }
  return rt;
}

function serializeFreeModeStatus(groupId, sessionId) {
  const group = state.groups.find((g) => g.id === groupId);
  const configuredMax = getGroupFreeModeMaxRounds(group);
  const rt = freeModeRuntimeBySession.get(getFreeModeKey(groupId, sessionId));
  if (!rt) {
    return {
      round: 0,
      maxRounds: configuredMax,
      phase: 'idle',
      paused: false,
      exhausted: false,
      biddingAgents: [],
      bids: [],
      winner: '',
      triggerKind: '',
      statusText: '',
    };
  }
  return {
    round: rt.round,
    maxRounds: configuredMax,
    phase: rt.phase,
    paused: Boolean(rt.paused),
    exhausted: Boolean(rt.exhausted),
    biddingAgents: Array.isArray(rt.biddingAgents) ? [...rt.biddingAgents] : [],
    bids: Array.isArray(rt.bids) ? rt.bids : [],
    winner: rt.winner || '',
    triggerKind: rt.triggerKind || '',
    statusText: rt.statusText || '',
  };
}

function clearGroupPending(groupId) {
  const prefix = `${groupId}::`;
  for (const key of Array.from(pendingByGroupSession.keys())) {
    if (key.startsWith(prefix)) pendingByGroupSession.delete(key);
  }
  for (const key of Array.from(agentActivityByGroupSession.keys())) {
    if (key.startsWith(prefix)) agentActivityByGroupSession.delete(key);
  }
  for (const [key, rt] of Array.from(freeModeRuntimeBySession.entries())) {
    if (key.startsWith(prefix)) {
      abortFreeModeBidding(rt);
      freeModeRuntimeBySession.delete(key);
    }
  }
  cancelPendingPermissionsMatching((e) => e.scope === 'group' && e.groupId === groupId);
}

function clearGroupSessionPending(groupId, sessionId) {
  const prefix = `${groupId}::${sessionId}`;
  pendingByGroupSession.delete(prefix);
  for (const key of Array.from(agentActivityByGroupSession.keys())) {
    if (key.startsWith(`${prefix}::`)) agentActivityByGroupSession.delete(key);
  }
  const rt = freeModeRuntimeBySession.get(prefix);
  if (rt) {
    abortFreeModeBidding(rt);
    freeModeRuntimeBySession.delete(prefix);
  }
  cancelPendingPermissionsMatching(
    (e) => e.scope === 'group' && e.groupId === groupId && e.sessionId === sessionId,
  );
}

function hasAnyPending() {
  if (pendingDmSessions.size > 0 || pendingPermissionRequests.size > 0) return true;
  for (const set of pendingByGroupSession.values()) {
    if (set.size > 0) return true;
  }
  for (const rt of freeModeRuntimeBySession.values()) {
    if (rt.phase === 'bidding') return true;
  }
  return false;
}

async function acquireSlot() {
  if (activeGlobalRuns < MAX_CONCURRENCY) {
    activeGlobalRuns++;
    return;
  }
  await new Promise((resolve) => globalWaiters.push(resolve));
  activeGlobalRuns++;
}

function releaseSlot() {
  activeGlobalRuns = Math.max(0, activeGlobalRuns - 1);
  const next = globalWaiters.shift();
  if (next) next();
}

function getCircuitKey(agentName, model) {
  return `${String(agentName || '').trim()}::${String(model || '').trim() || 'default'}`;
}

function checkCircuitBreaker(agentName, model) {
  const key = getCircuitKey(agentName, model);
  const entry = agentCircuitBreakers.get(key);
  if (!entry) return { open: false, remainingMs: 0, consecutiveFailures: 0 };
  const now = Date.now();
  if (entry.openUntil && now < entry.openUntil) {
    return {
      open: true,
      remainingMs: entry.openUntil - now,
      consecutiveFailures: entry.consecutiveFailures || CIRCUIT_FAILURE_THRESHOLD,
    };
  }
  // Cooldown expired -> allow half-open probe
  if (entry.openUntil && now >= entry.openUntil) {
    entry.openUntil = 0;
  }
  return { open: false, remainingMs: 0, consecutiveFailures: entry.consecutiveFailures || 0 };
}

function recordAgentSuccess(agentName, model) {
  agentCircuitBreakers.delete(getCircuitKey(agentName, model));
}

function recordAgentFailure(agentName, model) {
  const key = getCircuitKey(agentName, model);
  const prev = agentCircuitBreakers.get(key) || { consecutiveFailures: 0, openUntil: 0 };
  const nextCount = prev.consecutiveFailures + 1;
  let opened = false;
  let openUntil = 0;
  if (nextCount >= CIRCUIT_FAILURE_THRESHOLD) {
    opened = true;
    openUntil = Date.now() + CIRCUIT_COOLDOWN_MS;
  }
  agentCircuitBreakers.set(key, { consecutiveFailures: nextCount, openUntil });
  return { opened, consecutiveFailures: nextCount, cooldownMs: CIRCUIT_COOLDOWN_MS };
}

function clearAgentCircuitBreaker(agentName) {
  const prefix = `${String(agentName || '').trim()}::`;
  for (const key of Array.from(agentCircuitBreakers.keys())) {
    if (key.startsWith(prefix)) {
      agentCircuitBreakers.delete(key);
    }
  }
}

function pushGroupSystemError(groupId, sessionId, agentName, err) {
  try {
    const group = state.groups.find((g) => g.id === groupId);
    if (!group) return;
    const session = (group.sessions || []).find((s) => s.id === sessionId);
    if (!session) return;
    if (!Array.isArray(session.messages)) session.messages = [];
    const member = group.members.find((m) => m.name === agentName);
    const now = Date.now();
    const detail = (err && (err.message || String(err))) || '未知异常';
    session.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'agent',
      sender: member?.name || agentName,
      senderIsAdmin: Boolean(member?.isAdmin),
      avatarText: member?.avatarText || makeAvatarText(agentName),
      avatarColor: member?.avatarColor || hashColor(agentName),
      text: `[系统异常] ${detail}`,
      timestamp: now,
      error: true,
    });
    session.updatedAt = now;
    group.updatedAt = now;
    if (state.activeChatType !== 'group' || state.activeGroupId !== group.id) {
      group.unreadCount = (group.unreadCount || 0) + 1;
    }
    saveState();
  } catch {
    // Never let error reporting break queue cleanup
  }
}

function pushDmSystemError(dmId, sessionId, err) {
  try {
    const dm = (state.dms || []).find((d) => d.id === dmId);
    if (!dm) return;
    const session = (dm.sessions || []).find((s) => s.id === sessionId);
    if (!session) return;
    if (!Array.isArray(session.messages)) session.messages = [];
    const now = Date.now();
    const detail = (err && (err.message || String(err))) || '未知异常';
    session.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'agent',
      sender: dm.agentName,
      avatarText: dm.avatarText,
      avatarColor: dm.avatarColor,
      text: `[系统异常] ${detail}`,
      timestamp: now,
      error: true,
    });
    session.updatedAt = now;
    dm.updatedAt = now;
    if (state.activeChatType !== 'dm' || state.activeDmId !== dm.id) {
      dm.unreadCount = (dm.unreadCount || 0) + 1;
    }
    saveState();
  } catch {
    // Never let error reporting break queue cleanup
  }
}

function getGroupRunKey(groupId, sessionId, agentName) {
  return `group::${groupId}::${sessionId}::${agentName}`;
}

function getDmRunKey(dmId, sessionId) {
  return `dm::${dmId}::${sessionId}`;
}

function getStopGeneration(runKey) {
  return stopGenerations.get(runKey) || 0;
}

function requestStopRun(runKey) {
  stopGenerations.set(runKey, getStopGeneration(runKey) + 1);
  const ctrl = activeRunHandles.get(runKey);
  if (ctrl) {
    try {
      ctrl.abort();
    } catch {
      // ignore
    }
    return true;
  }
  return false;
}

function enqueueForAgent(groupId, sessionId, agentName, taskFn) {
  const key = `${groupId}::${sessionId}::${agentName}`;
  const runKey = getGroupRunKey(groupId, sessionId, agentName);
  const enqueuedGen = getStopGeneration(runKey);
  const prev = agentQueues.get(key) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const pSet = getPendingSet(groupId, sessionId);
      if (getStopGeneration(runKey) !== enqueuedGen) {
        return;
      }
      pSet.add(agentName);
      if (activeGlobalRuns >= MAX_CONCURRENCY) {
        setGroupAgentActivity(groupId, sessionId, agentName, '排队等待中…', 'queued');
      } else if (!agentActivityByGroupSession.has(`${groupId}::${sessionId}::${agentName}`)) {
        setGroupAgentActivity(groupId, sessionId, agentName, '正在思考…', 'thinking');
      }
      const ctrl = new AbortController();
      activeRunHandles.set(runKey, ctrl);
      try {
        await acquireSlot();
        if (ctrl.signal.aborted || getStopGeneration(runKey) !== enqueuedGen) {
          return;
        }
        setGroupAgentActivity(groupId, sessionId, agentName, '正在思考…', 'thinking');
        try {
          await taskFn(ctrl.signal);
        } catch (err) {
          pushGroupSystemError(groupId, sessionId, agentName, err);
        } finally {
          releaseSlot();
        }
      } finally {
        if (activeRunHandles.get(runKey) === ctrl) {
          activeRunHandles.delete(runKey);
        }
        clearGroupAgentActivity(groupId, sessionId, agentName);
        pSet.delete(agentName);
      }
    });
  agentQueues.set(key, next);
  return next;
}

function enqueueForDmSession(dmId, sessionId, taskFn) {
  const key = `${dmId}::${sessionId}`;
  const runKey = getDmRunKey(dmId, sessionId);
  const enqueuedGen = getStopGeneration(runKey);
  const prev = dmSessionQueues.get(key) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      if (getStopGeneration(runKey) !== enqueuedGen) {
        return;
      }
      pendingDmSessions.add(key);
      if (activeGlobalRuns >= MAX_CONCURRENCY) {
        setDmSessionActivity(dmId, sessionId, '排队等待中…', 'queued');
      } else if (!dmActivityBySession.has(key)) {
        setDmSessionActivity(dmId, sessionId, '正在思考…', 'thinking');
      }
      const ctrl = new AbortController();
      activeRunHandles.set(runKey, ctrl);
      try {
        await acquireSlot();
        if (ctrl.signal.aborted || getStopGeneration(runKey) !== enqueuedGen) {
          return;
        }
        setDmSessionActivity(dmId, sessionId, '正在思考…', 'thinking');
        try {
          await taskFn(ctrl.signal);
        } catch (err) {
          pushDmSystemError(dmId, sessionId, err);
        } finally {
          releaseSlot();
        }
      } finally {
        if (activeRunHandles.get(runKey) === ctrl) {
          activeRunHandles.delete(runKey);
        }
        clearDmSessionActivity(dmId, sessionId);
        pendingDmSessions.delete(key);
      }
    });
  dmSessionQueues.set(key, next);
  return next;
}

const AGY_HIDDEN_LAUNCHER = path.join(__dirname, 'bin', 'agy-hidden.exe');

function encodeHiddenLauncherPayload(cwd, exe, args) {
  const parts = [];
  const pushStr = (s) => {
    const b = Buffer.from(String(s ?? ''), 'utf8');
    const len = Buffer.alloc(4);
    len.writeInt32LE(b.length, 0);
    parts.push(len, b);
  };
  pushStr(cwd || '');
  pushStr(exe || '');
  const cnt = Buffer.alloc(4);
  cnt.writeInt32LE(args.length, 0);
  parts.push(cnt);
  for (const a of args) pushStr(a);
  return Buffer.concat(parts);
}

function formatIdleDuration(ms) {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} 分钟`;
  return `${Math.max(1, Math.round(ms / 1000))} 秒`;
}

function getDefaultIdleTimeoutMs() {
  const envVal = Number(process.env.AGC_IDLE_TIMEOUT_MS);
  return Number.isFinite(envVal) && envVal > 0 ? envVal : CODEX_IDLE_TIMEOUT_MS;
}

function spawnCodexAppServer(codexBin, cwd = '') {
  const effectiveCwd = cwd && fs.existsSync(cwd) ? cwd : undefined;
  const binStr = String(codexBin || 'codex');
  const needsCmdWrapper =
    process.platform === 'win32' &&
    (/\.(cmd|bat)$/i.test(binStr) || !/[\\/]/.test(binStr));
  const spawnCmd = needsCmdWrapper ? 'cmd.exe' : binStr;
  const spawnArgs = needsCmdWrapper
    ? ['/d', '/s', '/c', binStr, 'app-server', '--stdio']
    : ['app-server', '--stdio'];
  return spawn(spawnCmd, spawnArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    cwd: effectiveCwd,
    env: process.env,
  });
}

function normalizeCodexUserInputQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  const out = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i];
    if (!q || typeof q !== 'object') continue;
    const header = String(q.header || '').trim();
    const qText = String(q.question || '').trim();
    const fullQuestion = header && qText && !qText.startsWith(header)
      ? `${header}：${qText}`
      : (qText || header);
    if (!fullQuestion) continue;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = rawOpts
      .map((o) => {
        if (typeof o === 'string') return o.trim();
        if (!o || typeof o !== 'object') return '';
        const label = String(o.label || '').trim();
        const desc = String(o.description || '').trim();
        return label && desc ? `${label} — ${desc}` : (label || desc);
      })
      .filter((s) => s.length > 0);
    out.push({
      id: `qi_${i}`,
      question: fullQuestion,
      options,
      isMultiSelect: false,
    });
  }
  return out;
}

function execAgy(agyBin, args, options = {}) {
  return new Promise((resolve) => {
    const signal = options.signal || null;
    if (signal && signal.aborted) {
      resolve({ code: -1, timedOut: false, aborted: true, stdout: '', stderr: '已手动终止' });
      return;
    }
    const cwd = options.cwd && fs.existsSync(options.cwd) ? options.cwd : '';
    const idleTimeoutMs =
      Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
        ? options.idleTimeoutMs
        : getDefaultIdleTimeoutMs();
    const useHiddenLauncher =
      process.platform === 'win32' && fs.existsSync(AGY_HIDDEN_LAUNCHER);
    const spawnOpts = {
      stdio: [useHiddenLauncher ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: process.env,
    };
    if (!useHiddenLauncher && cwd) {
      spawnOpts.cwd = cwd;
    }
    const child = useHiddenLauncher
      ? spawn(AGY_HIDDEN_LAUNCHER, [], spawnOpts)
      : spawn(agyBin, args, spawnOpts);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let idleTimer = null;
    let forceKillTimer = null;

    const killChildWithFallback = (onForceFinish) => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      if (forceKillTimer) clearTimeout(forceKillTimer);
      forceKillTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        onForceFinish();
      }, 2000);
    };

    const clearTimers = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      clearTimers();
      killChildWithFallback(() => {
        finish({ code: -1, timedOut: false, aborted: true, stdout, stderr: '已手动终止' });
      });
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(result);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const resetIdleTimer = () => {
      if (settled || aborted || idleTimeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (settled || aborted) return;
        timedOut = true;
        killChildWithFallback(() => {
          finish({
            code: -1,
            timedOut: true,
            aborted: false,
            stdout,
            stderr: `调用超时：连续 ${formatIdleDuration(idleTimeoutMs)} 无任何输出，已终止卡死进程${stderr ? `\n${stderr}` : ''}`,
          });
        });
      }, idleTimeoutMs);
    };

    resetIdleTimer();

    let stdoutLineBuf = '';
    const onLine = typeof options.onLine === 'function' ? options.onLine : null;

    child.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stdout += str;
      resetIdleTimer();
      if (onLine) {
        stdoutLineBuf += str;
        let nl;
        while ((nl = stdoutLineBuf.indexOf('\n')) >= 0) {
          const line = stdoutLineBuf.slice(0, nl).trim();
          stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
          if (line) {
            try {
              onLine(line);
            } catch {
              // ignore callback errors
            }
          }
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      resetIdleTimer();
    });
    child.on('error', (err) => {
      finish({ code: -1, timedOut: false, aborted, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      if (onLine && stdoutLineBuf.trim()) {
        try {
          onLine(stdoutLineBuf.trim());
        } catch {
          // ignore
        }
        stdoutLineBuf = '';
      }
      if (aborted) {
        finish({ code: -1, timedOut: false, aborted: true, stdout, stderr: '已手动终止' });
        return;
      }
      if (timedOut) {
        finish({
          code: -1,
          timedOut: true,
          aborted: false,
          stdout,
          stderr: `调用超时：连续 ${formatIdleDuration(idleTimeoutMs)} 无任何输出，已终止卡死进程${stderr ? `\n${stderr}` : ''}`,
        });
        return;
      }
      finish({ code: code ?? -1, timedOut: false, aborted: false, stdout, stderr });
    });
    if (useHiddenLauncher && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(encodeHiddenLauncherPayload(cwd, agyBin, args));
    }
  });
}

function normalizeAskQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  const out = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const q = rawQuestions[i];
    if (!q || typeof q !== 'object') continue;
    const questionText = String(q.question || '').trim();
    if (!questionText) continue;
    const rawOpts = Array.isArray(q.options) ? q.options : [];
    const options = rawOpts
      .map((o) => String(o ?? '').trim())
      .filter((o) => o.length > 0);
    out.push({
      id: `qi_${i}`,
      question: questionText,
      options,
      isMultiSelect: Boolean(q.is_multi_select ?? q.isMultiSelect),
    });
  }
  return out;
}

function stripRecommendedPrefix(opt) {
  return String(opt || '')
    .replace(/^\(\s*Recommended\s*\)\s*/i, '')
    .replace(/^（\s*推荐\s*）\s*/i, '')
    .trim();
}

function buildQuestionnairePayload(questions, preambleText, agentName, isDm) {
  const now = Date.now();
  const qList = normalizeAskQuestions(questions);
  const sourceLabel = isDm ? '确认问卷' : '群问卷';
  let title = '';
  let description = '';

  if (qList.length === 1) {
    title = truncateInline(qList[0].question, 52);
    const optPreview = qList[0].options.map(stripRecommendedPrefix).slice(0, 4).join(' / ');
    const kindLabel = qList[0].isMultiSelect ? '多选' : '单选';
    description = optPreview
      ? `${kindLabel} · 选项：${optPreview}（支持自定义回答）`
      : `${kindLabel} · 点击卡片查看并填写`;
  } else {
    title = `${agentName} 发起的${sourceLabel}（共 ${qList.length} 题）`;
    description = qList.map((q, idx) => `${idx + 1}. ${q.question}`).join('；');
    if (description.length > 140) {
      description = description.slice(0, 139) + '…';
    }
  }

  return {
    id: `q_${now}_${Math.random().toString(36).slice(2, 7)}`,
    title,
    description,
    sourceLabel,
    agentName,
    questions: qList,
    status: 'pending', // 'pending' | 'submitted' | 'skipped'
    answers: null,
    submittedAt: null,
    createdAt: now,
  };
}

function runCodexAppServerTurn({
  codexBin,
  prompt,
  cwd = '',
  addDirs = [],
  developerInstructions = '',
  conversationId = null,
  model = '',
  effort = '',
  ephemeral = false,
  readOnly = false,
  signal = null,
  idleTimeoutMs = getDefaultIdleTimeoutMs(),
  isUnrestricted = null,
  onActivity = null,
  onProgressMessage = null,
  onToolFileTouched = null,
  onPermissionRequest = null,
}) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve({
        code: -1,
        timedOut: false,
        aborted: true,
        stdout: '',
        stderr: '已手动终止',
        conversation_id: conversationId || null,
        response: null,
        askQuestion: null,
        textBeforeAsk: '',
        createdPaths: [],
        editedPaths: [],
      });
      return;
    }

    const effectiveCwd = cwd && fs.existsSync(cwd) ? cwd : '';
    const sessionCwd = effectiveCwd || process.cwd();
    const writableRoots = [];
    const seenDirs = new Set();
    for (const d of [sessionCwd, ...(addDirs || [])]) {
      if (!d || !fs.existsSync(d)) continue;
      const resolved = path.resolve(d);
      const key = normalizePathKey(resolved);
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      writableRoots.push(resolved);
    }

    const child = spawnCodexAppServer(codexBin, effectiveCwd);

    let settled = false;
    let timedOut = false;
    let aborted = false;
    let idleTimer = null;
    let forceKillTimer = null;
    let waitingPermissionCount = 0;
    let activeThreadId = conversationId || null;
    let activeTurnId = null;
    let stderr = '';
    let stdoutBuf = '';
    let nextRpcId = 1;
    const pendingRpc = new Map();

    let responseText = '';
    let currentStepId = '';
    let currentStepText = '';
    let hasFlushedProgress = false;
    let textBeforeAsk = '';
    let sawAskQuestion = false;
    let askQuestion = null;
    const createdPaths = [];
    const editedPaths = [];
    const seenToolFiles = new Set();
    const deltaSeenItemIds = new Set();

    let resolveTurnDone = null;
    let rejectTurnDone = null;
    const turnDonePromise = new Promise((res, rej) => {
      resolveTurnDone = res;
      rejectTurnDone = rej;
    });
    turnDonePromise.catch(() => {});

    const hasUnclosedBlockTag = (str) => {
      const opens = (str.match(/<group_file\b/gi) || []).length;
      const closes = (str.match(/<\/group_file>/gi) || []).length;
      return opens > closes;
    };

    const flushStepProgress = () => {
      if (sawAskQuestion) return;
      const trimmed = currentStepText.trim();
      if (!trimmed) {
        currentStepText = '';
        return;
      }
      if (hasUnclosedBlockTag(trimmed)) return;
      currentStepText = '';
      hasFlushedProgress = true;
      try {
        onProgressMessage?.(trimmed);
      } catch {
        // ignore callback errors
      }
    };

    const clearTimers = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
    };

    const killChildSafe = (afterKill) => {
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // ignore
      }
      try {
        if (!child.killed) child.kill();
      } catch {
        // ignore
      }
      if (afterKill) {
        if (forceKillTimer) clearTimeout(forceKillTimer);
        forceKillTimer = setTimeout(() => {
          try {
            if (!child.killed) child.kill('SIGKILL');
          } catch {
            // ignore
          }
          afterKill();
        }, 1500);
      }
    };

    const rejectAllPending = (err) => {
      for (const [, entry] of pendingRpc.entries()) {
        entry.reject(err);
      }
      pendingRpc.clear();
      if (rejectTurnDone) {
        const rej = rejectTurnDone;
        rejectTurnDone = null;
        resolveTurnDone = null;
        rej(err);
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      rejectAllPending(new Error('Codex app-server session ended'));
      killChildSafe();
      resolve(result);
    };

    const sendJson = (obj) => {
      if (settled || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(JSON.stringify(obj) + '\n');
      } catch {
        // ignore broken pipe
      }
    };

    const rpc = (method, params) =>
      new Promise((res, rej) => {
        if (settled) {
          rej(new Error('Codex app-server session already settled'));
          return;
        }
        const id = nextRpcId++;
        pendingRpc.set(id, { resolve: res, reject: rej });
        sendJson({ jsonrpc: '2.0', id, method, params });
      });

    const resetIdleTimer = () => {
      if (settled || aborted || idleTimeoutMs <= 0) return;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (waitingPermissionCount > 0) return;
      idleTimer = setTimeout(() => {
        if (settled || aborted || waitingPermissionCount > 0) return;
        timedOut = true;
        killChildSafe(() => {
          finish({
            code: -1,
            timedOut: true,
            aborted: false,
            stdout: '',
            stderr: `调用超时：连续 ${formatIdleDuration(idleTimeoutMs)} 无任何输出，已终止卡死进程${stderr ? `\n${stderr}` : ''}`,
            conversation_id: activeThreadId,
            response: null,
            askQuestion: null,
            textBeforeAsk: '',
            createdPaths,
            editedPaths,
          });
        });
      }, idleTimeoutMs);
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      if (activeThreadId && activeTurnId) {
        sendJson({
          jsonrpc: '2.0',
          id: nextRpcId++,
          method: 'turn/interrupt',
          params: { threadId: activeThreadId, turnId: activeTurnId },
        });
      }
      clearTimers();
      killChildSafe(() => {
        finish({
          code: -1,
          timedOut: false,
          aborted: true,
          stdout: '',
          stderr: '已手动终止',
          conversation_id: activeThreadId,
          response: null,
          askQuestion: null,
          textBeforeAsk: '',
          createdPaths,
          editedPaths,
        });
      });
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (child.stdin) {
      child.stdin.on('error', () => {});
    }

    const recordTouchedPath = (filePath, toolNameLower, itemId = '') => {
      if (!filePath) return;
      try {
        onToolFileTouched?.(filePath, toolNameLower);
      } catch {
        // ignore
      }
      const dedupeKey = `${itemId}::${toolNameLower}::${filePath}`;
      if (!seenToolFiles.has(dedupeKey)) {
        seenToolFiles.add(dedupeKey);
        if (DM_CREATE_TOOLS.has(toolNameLower) || toolNameLower === 'generate_image') {
          createdPaths.push({ filePath, toolName: toolNameLower });
        } else if (DM_EDIT_TOOLS.has(toolNameLower)) {
          editedPaths.push({ filePath, toolName: toolNameLower });
        }
      }
    };

    const handleNotification = (method, params) => {
      const p = params && typeof params === 'object' ? params : {};

      if (method === 'turn/started') {
        if (p.turn?.id) {
          activeTurnId = String(p.turn.id);
        }
        return;
      }

      if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
        if (!sawAskQuestion) {
          onActivity?.({ status: '正在深度思考…', phase: 'thinking' });
        }
        return;
      }

      if (method === 'item/agentMessage/delta') {
        const itemId = p.itemId ? String(p.itemId) : '';
        if (itemId && currentStepId && itemId !== currentStepId && currentStepText.trim()) {
          flushStepProgress();
        }
        if (itemId) {
          currentStepId = itemId;
          deltaSeenItemIds.add(itemId);
        }
        const delta = String(p.delta || '');
        if (delta) {
          if (!sawAskQuestion) {
            currentStepText += delta;
            onActivity?.({ status: '正在撰写回复…', phase: 'writing' });
          }
          responseText += delta;
        }
        return;
      }

      if (method === 'item/started') {
        const item = p.item && typeof p.item === 'object' ? p.item : null;
        if (!item) return;
        const type = String(item.type || '');
        if (type === 'reasoning') {
          if (currentStepText.trim()) flushStepProgress();
          if (!sawAskQuestion) {
            onActivity?.({ status: '正在深度思考…', phase: 'thinking' });
          }
        } else if (type === 'agentMessage') {
          const itemId = item.id ? String(item.id) : '';
          if (itemId && currentStepId && itemId !== currentStepId && currentStepText.trim()) {
            flushStepProgress();
          }
          if (itemId) currentStepId = itemId;
        } else if (type === 'commandExecution') {
          flushStepProgress();
          const desc = describeToolActivity('run_command', { command: item.command || '' });
          onActivity?.({ status: desc.active, phase: 'tool' });
        } else if (type === 'fileChange') {
          flushStepProgress();
          const firstPath = Array.isArray(item.changes) && item.changes[0]?.path ? item.changes[0].path : '';
          const desc = describeToolActivity('edit_file', { path: firstPath });
          onActivity?.({ status: desc.active, phase: 'tool' });
        } else if (type === 'webSearch') {
          flushStepProgress();
          const desc = describeToolActivity('search_web', { query: item.query || '' });
          onActivity?.({ status: desc.active, phase: 'tool' });
        } else if (type === 'imageView') {
          flushStepProgress();
          const desc = describeToolActivity('read_file', { path: item.path || '' });
          onActivity?.({ status: desc.active, phase: 'tool' });
        } else if (type === 'imageGeneration') {
          flushStepProgress();
          onActivity?.({ status: '正在生成图片…', phase: 'tool' });
        } else if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
          flushStepProgress();
          const toolName = String(item.tool || '').trim();
          const desc = describeToolActivity(toolName, item.arguments || null);
          onActivity?.({ status: desc.active, phase: 'tool' });
        } else if (type === 'collabAgentToolCall' || type === 'subAgentActivity') {
          flushStepProgress();
          onActivity?.({ status: '正在委派子任务…', phase: 'tool' });
        }
        return;
      }

      if (method === 'item/completed') {
        const item = p.item && typeof p.item === 'object' ? p.item : null;
        if (!item) return;
        const type = String(item.type || '');
        const itemId = item.id ? String(item.id) : '';

        if (type === 'agentMessage') {
          if (itemId && !deltaSeenItemIds.has(itemId) && typeof item.text === 'string' && item.text) {
            if (currentStepId && itemId !== currentStepId && currentStepText.trim()) {
              flushStepProgress();
            }
            currentStepId = itemId;
            if (!sawAskQuestion) {
              currentStepText += item.text;
            }
            responseText += item.text;
          }
          if (!sawAskQuestion && Array.isArray(item.questions) && item.questions.length > 0) {
            const qs = normalizeCodexUserInputQuestions(item.questions);
            if (qs.length > 0) {
              if (currentStepText.trim()) {
                textBeforeAsk = currentStepText.trim();
              }
              askQuestion = { toolCallId: itemId, questions: qs };
              sawAskQuestion = true;
              currentStepText = '';
            }
          }
        } else if (type === 'commandExecution') {
          const failed = String(item.status || '').toLowerCase() === 'failed';
          onActivity?.({
            status: failed ? '命令执行异常，正在调整…' : '命令执行完成，正在继续…',
            phase: 'thinking',
          });
        } else if (type === 'fileChange') {
          if (Array.isArray(item.changes)) {
            for (const ch of item.changes) {
              const kindType = String(ch?.kind?.type || 'update').toLowerCase();
              const fp = String(ch?.kind?.move_path || ch?.path || '').trim();
              if (!fp || kindType === 'delete') continue;
              const toolNameLower = kindType === 'add' ? 'write_file' : 'edit_file';
              recordTouchedPath(fp, toolNameLower, itemId);
            }
          }
          onActivity?.({ status: '文件修改完成，正在继续…', phase: 'thinking' });
        } else if (type === 'imageGeneration') {
          if (item.savedPath) {
            recordTouchedPath(String(item.savedPath), 'generate_image', itemId);
          }
          onActivity?.({ status: '图片生成完成，正在继续…', phase: 'thinking' });
        } else if (type === 'webSearch') {
          onActivity?.({ status: '联网搜索完成，正在整理…', phase: 'thinking' });
        } else if (type === 'mcpToolCall' || type === 'dynamicToolCall') {
          const toolName = String(item.tool || '').trim();
          const toolNameLower = toolName.toLowerCase();
          const desc = describeToolActivity(toolName, item.arguments || null);
          const touchedPath = extractPathFromToolParams(item.arguments || null);
          if (touchedPath && (DM_CREATE_TOOLS.has(toolNameLower) || DM_EDIT_TOOLS.has(toolNameLower))) {
            recordTouchedPath(touchedPath, toolNameLower, itemId);
          }
          onActivity?.({ status: desc.done, phase: 'thinking' });
        }
        return;
      }

      if (method === 'turn/completed') {
        if (resolveTurnDone) {
          const res = resolveTurnDone;
          resolveTurnDone = null;
          rejectTurnDone = null;
          res(p.turn || { status: 'completed', items: [] });
        }
      }
    };

    const askUserPermission = async ({ toolCall, options }) => {
      if (typeof onPermissionRequest !== 'function') return null;
      waitingPermissionCount++;
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      onActivity?.({ status: '等待你的权限确认…', phase: 'queued' });
      try {
        const chosen = await onPermissionRequest({ toolCall, options });
        if (!settled && !aborted && chosen) {
          onActivity?.({ status: '已收到权限确认，正在继续…', phase: 'tool' });
        }
        return chosen;
      } catch {
        return null;
      } finally {
        waitingPermissionCount = Math.max(0, waitingPermissionCount - 1);
        resetIdleTimer();
      }
    };

    const handleServerRequest = async (msg) => {
      const params = msg.params || {};
      const unrestrictedNow = Boolean(typeof isUnrestricted === 'function' && isUnrestricted());

      if (msg.method === 'item/commandExecution/requestApproval') {
        if (unrestrictedNow) {
          sendJson({ jsonrpc: '2.0', id: msg.id, result: { decision: 'acceptForSession' } });
          return;
        }
        const chosen = await askUserPermission({
          toolCall: {
            name: 'run_command',
            title: params.reason || '执行终端命令',
            args: { command: params.command || '', cwd: params.cwd || '' },
          },
          options: [
            { optionId: 'accept', name: '允许一次', kind: 'allow_once' },
            { optionId: 'acceptForSession', name: '本会话允许', kind: 'allow_always' },
            { optionId: 'decline', name: '拒绝', kind: 'reject_once' },
          ],
        });
        if (settled || aborted) return;
        sendJson({
          jsonrpc: '2.0',
          id: msg.id,
          result: { decision: chosen || 'decline' },
        });
        return;
      }

      if (msg.method === 'item/fileChange/requestApproval') {
        if (unrestrictedNow) {
          sendJson({ jsonrpc: '2.0', id: msg.id, result: { decision: 'acceptForSession' } });
          return;
        }
        const chosen = await askUserPermission({
          toolCall: {
            name: 'edit_file',
            title: params.reason || '修改文件',
            args: { path: params.grantRoot || sessionCwd },
          },
          options: [
            { optionId: 'accept', name: '允许一次', kind: 'allow_once' },
            { optionId: 'acceptForSession', name: '本会话允许', kind: 'allow_always' },
            { optionId: 'decline', name: '拒绝', kind: 'reject_once' },
          ],
        });
        if (settled || aborted) return;
        sendJson({
          jsonrpc: '2.0',
          id: msg.id,
          result: { decision: chosen || 'decline' },
        });
        return;
      }

      if (msg.method === 'item/permissions/requestApproval') {
        if (unrestrictedNow) {
          sendJson({
            jsonrpc: '2.0',
            id: msg.id,
            result: { permissions: params.permissions || {}, scope: 'session' },
          });
          return;
        }
        const chosen = await askUserPermission({
          toolCall: {
            name: 'request_permissions',
            title: params.reason || '申请额外权限',
            args: { cwd: params.cwd || '', permissions: params.permissions || {} },
          },
          options: [
            { optionId: 'allow_once', name: '本次允许', kind: 'allow_once' },
            { optionId: 'allow_always', name: '本会话允许', kind: 'allow_always' },
            { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
          ],
        });
        if (settled || aborted) return;
        const allowed = chosen === 'allow_once' || chosen === 'allow_always';
        sendJson({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            permissions: allowed ? params.permissions || {} : {},
            scope: chosen === 'allow_always' ? 'session' : 'turn',
          },
        });
        return;
      }

      if (msg.method === 'execCommandApproval' || msg.method === 'applyPatchApproval') {
        if (unrestrictedNow) {
          sendJson({ jsonrpc: '2.0', id: msg.id, result: { decision: 'approved_for_session' } });
          return;
        }
        const isCmd = msg.method === 'execCommandApproval';
        const chosen = await askUserPermission({
          toolCall: {
            name: isCmd ? 'run_command' : 'edit_file',
            title: params.reason || (isCmd ? '执行终端命令' : '修改文件'),
            args: isCmd
              ? { command: Array.isArray(params.command) ? params.command.join(' ') : String(params.command || '') }
              : { path: params.grantRoot || sessionCwd },
          },
          options: [
            { optionId: 'approved', name: '允许一次', kind: 'allow_once' },
            { optionId: 'approved_for_session', name: '本会话允许', kind: 'allow_always' },
            { optionId: 'denied', name: '拒绝', kind: 'reject_once' },
          ],
        });
        if (settled || aborted) return;
        sendJson({
          jsonrpc: '2.0',
          id: msg.id,
          result: { decision: chosen || 'denied' },
        });
        return;
      }

      if (msg.method === 'item/tool/requestUserInput') {
        const qs = normalizeCodexUserInputQuestions(params.questions);
        if (qs.length > 0) {
          if (!sawAskQuestion && currentStepText.trim()) {
            textBeforeAsk = currentStepText.trim();
          }
          askQuestion = {
            toolCallId: String(params.itemId || ''),
            questions: qs,
          };
          sawAskQuestion = true;
          currentStepText = '';
          onActivity?.({ status: '正在发起问卷…', phase: 'writing' });
        }
        sendJson({ jsonrpc: '2.0', id: msg.id, result: { answers: {} } });
        const targetThread = params.threadId || activeThreadId;
        const targetTurn = params.turnId || activeTurnId;
        if (targetThread && targetTurn) {
          sendJson({
            jsonrpc: '2.0',
            id: nextRpcId++,
            method: 'turn/interrupt',
            params: { threadId: targetThread, turnId: targetTurn },
          });
        }
        return;
      }

      sendJson({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      });
    };

    child.stdout.on('data', (chunk) => {
      resetIdleTimer();
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.method && msg.id !== undefined) {
          handleServerRequest(msg);
        } else if (msg.method) {
          handleNotification(msg.method, msg.params);
        } else if (msg.id !== undefined && pendingRpc.has(msg.id)) {
          const entry = pendingRpc.get(msg.id);
          pendingRpc.delete(msg.id);
          entry.resolve(msg);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      resetIdleTimer();
    });

    child.on('error', (err) => {
      finish({
        code: -1,
        timedOut: false,
        aborted,
        stdout: '',
        stderr: err.message,
        conversation_id: activeThreadId,
        response: null,
        askQuestion: null,
        textBeforeAsk: '',
        createdPaths,
        editedPaths,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      if (aborted) {
        finish({
          code: -1,
          timedOut: false,
          aborted: true,
          stdout: '',
          stderr: '已手动终止',
          conversation_id: activeThreadId,
          response: null,
          askQuestion: null,
          textBeforeAsk: '',
          createdPaths,
          editedPaths,
        });
        return;
      }
      finish({
        code: code ?? -1,
        timedOut,
        aborted: false,
        stdout: '',
        stderr: stderr || `Codex app-server 进程意外退出 (exit=${code})`,
        conversation_id: activeThreadId,
        response: null,
        askQuestion: null,
        textBeforeAsk: '',
        createdPaths,
        editedPaths,
      });
    });

    resetIdleTimer();

    (async () => {
      try {
        const initRes = await rpc('initialize', {
          clientInfo: {
            name: 'agent-group-chat',
            title: 'Agent Group Chat',
            version: '1.0.0',
          },
          capabilities: { experimentalApi: true },
        });
        if (initRes?.error) {
          throw new Error(initRes.error.message || 'Codex app-server initialize failed');
        }
        sendJson({ jsonrpc: '2.0', method: 'initialized', params: {} });

        const cleanModel = isValidModelId(model) ? String(model).trim() : '';
        const cleanEffort = String(effort || '').trim().toLowerCase();
        const unrestrictedAtStart = Boolean(
          typeof isUnrestricted === 'function' && isUnrestricted(),
        );
        const approvalPolicy = readOnly || unrestrictedAtStart ? 'never' : 'on-request';
        const sandbox = readOnly
          ? 'read-only'
          : unrestrictedAtStart
            ? 'danger-full-access'
            : 'workspace-write';
        const sandboxPolicy = readOnly
          ? { type: 'readOnly', networkAccess: false }
          : unrestrictedAtStart
            ? { type: 'dangerFullAccess' }
            : { type: 'workspaceWrite', writableRoots, networkAccess: true };
        const devInstr = developerInstructions && String(developerInstructions).trim()
          ? String(developerInstructions).trim()
          : null;

        let threadRes = null;
        if (conversationId && !ephemeral) {
          const resumeRes = await rpc('thread/resume', {
            threadId: conversationId,
            cwd: sessionCwd,
            model: cleanModel || null,
            approvalPolicy,
            sandbox,
            developerInstructions: devInstr,
          });
          if (!resumeRes?.error && resumeRes?.result?.thread?.id) {
            threadRes = resumeRes;
          }
        }
        if (!threadRes) {
          threadRes = await rpc('thread/start', {
            cwd: sessionCwd,
            model: cleanModel || null,
            approvalPolicy,
            sandbox,
            developerInstructions: devInstr,
            ephemeral: Boolean(ephemeral),
          });
        }
        if (threadRes?.error) {
          throw new Error(threadRes.error.message || 'Codex thread/start failed');
        }
        activeThreadId = threadRes.result?.thread?.id || activeThreadId;
        if (!activeThreadId) {
          throw new Error('Codex app-server did not return a thread id');
        }

        onActivity?.({ status: '正在理解消息并思考…', phase: 'thinking' });
        const turnStartParams = {
          threadId: activeThreadId,
          input: [{ type: 'text', text: prompt }],
          cwd: sessionCwd,
          model: cleanModel || null,
          effort: cleanEffort && EFFORT_LEVELS.includes(cleanEffort) ? cleanEffort : null,
          approvalPolicy,
          sandboxPolicy,
        };
        const turnRes = await rpc('turn/start', turnStartParams);
        if (turnRes?.error) {
          throw new Error(turnRes.error.message || 'Codex turn/start failed');
        }
        if (turnRes.result?.turn?.id) {
          activeTurnId = String(turnRes.result.turn.id);
        }

        const completedTurn = await turnDonePromise;
        const turnStatus = String(completedTurn?.status || 'completed').toLowerCase();

        if (!sawAskQuestion && turnStatus === 'failed') {
          const errMsg =
            completedTurn?.error?.message ||
            completedTurn?.error?.additionalDetails ||
            'Codex turn failed';
          throw new Error(errMsg);
        }

        if (!currentStepText.trim() && Array.isArray(completedTurn?.items)) {
          const lastAgentItem = [...completedTurn.items]
            .reverse()
            .find((it) => it && it.type === 'agentMessage' && typeof it.text === 'string' && it.text.trim());
          if (lastAgentItem && !sawAskQuestion) {
            currentStepText = lastAgentItem.text;
            if (!responseText) responseText = lastAgentItem.text;
          }
        }

        finish({
          code: 0,
          timedOut: false,
          aborted: false,
          stdout: '',
          stderr,
          conversation_id: ephemeral ? null : activeThreadId,
          response: sawAskQuestion ? '' : currentStepText.trim(),
          fullResponse: responseText,
          hadProgressMessages: hasFlushedProgress,
          askQuestion,
          textBeforeAsk: textBeforeAsk.trim(),
          createdPaths,
          editedPaths,
        });
      } catch (err) {
        if (!settled) {
          finish({
            code: -1,
            timedOut,
            aborted,
            stdout: '',
            stderr: (err && err.message) || stderr || 'Codex 调用失败',
            conversation_id: ephemeral ? null : activeThreadId,
            response: null,
            askQuestion: null,
            textBeforeAsk: '',
            createdPaths,
            editedPaths,
          });
        }
      }
    })();
  });
}

function queryCodexModelsList(idleTimeoutMs = CODEX_MODELS_IDLE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const child = spawnCodexAppServer(resolveCodexBinary(), '');
    let settled = false;
    let stdoutBuf = '';
    let stderr = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      resolve({ ok: false, models: [], error: '获取 Codex 模型列表超时' });
    }, idleTimeoutMs);

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch {}
      try { if (!child.killed) child.kill(); } catch {}
      resolve(result);
    };

    const sendJson = (obj) => {
      if (settled || !child.stdin || child.stdin.destroyed) return;
      try {
        child.stdin.write(JSON.stringify(obj) + '\n');
      } catch {}
    };

    if (child.stdin) child.stdin.on('error', () => {});

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            done({ ok: false, models: [], error: msg.error.message || 'initialize failed' });
            return;
          }
          sendJson({ jsonrpc: '2.0', method: 'initialized', params: {} });
          sendJson({ jsonrpc: '2.0', id: 2, method: 'model/list', params: {} });
        } else if (msg.id === 2) {
          if (msg.error) {
            done({ ok: false, models: [], error: msg.error.message || 'model/list failed' });
            return;
          }
          const rawModels = Array.isArray(msg.result?.data) ? msg.result.data : [];
          const parsed = rawModels
            .filter((m) => m && !m.hidden && (m.id || m.model))
            .map((m) => {
              const id = String(m.id || m.model).trim();
              const label = String(m.displayName || id).trim();
              const efforts = Array.isArray(m.supportedReasoningEfforts)
                ? m.supportedReasoningEfforts
                    .map((e) => String(e?.reasoningEffort || '').trim().toLowerCase())
                    .filter((ef) => ef && EFFORT_LEVELS.includes(ef))
                : [];
              efforts.sort((a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b));
              return { id, label, efforts, variants: {} };
            });
          done({ ok: parsed.length > 0, models: parsed, error: parsed.length > 0 ? '' : '未返回可用模型' });
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      done({ ok: false, models: [], error: err.message });
    });
    child.on('close', (code) => {
      done({ ok: false, models: [], error: stderr.trim() || `codex 退出 (exit=${code})` });
    });

    sendJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'agent-group-chat', title: 'Agent Group Chat', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      },
    });
  });
}

async function fetchAvailableModels(forceRefresh = false) {
  if (!forceRefresh) {
    return Array.isArray(cachedModels) ? cachedModels : [];
  }
  const now = Date.now();
  const res = await queryCodexModelsList(CODEX_MODELS_IDLE_TIMEOUT_MS);
  if (res.ok && res.models.length > 0) {
    cachedModels = res.models;
    cachedModelsAt = now;
    state.modelCache = { models: res.models, updatedAt: now };
    saveState();
    return res.models;
  }
  return Array.isArray(cachedModels) ? cachedModels : [];
}

async function refreshAvailableModels() {
  const now = Date.now();
  const res = await queryCodexModelsList(CODEX_MODELS_IDLE_TIMEOUT_MS);
  if (res.ok && res.models.length > 0) {
    cachedModels = res.models;
    cachedModelsAt = now;
    state.modelCache = { models: res.models, updatedAt: now };
    saveState();
    return {
      models: res.models,
      updatedAt: now,
      refreshed: true,
      refreshFailed: false,
    };
  }
  const errText = (res.error || '未获取到模型列表').trim();
  return {
    models: Array.isArray(cachedModels) ? cachedModels : [],
    updatedAt: cachedModelsAt || 0,
    refreshed: false,
    refreshFailed: true,
    error: errText.slice(0, 200),
  };
}

function pickFreeModeBidModel() {
  if (Array.isArray(cachedModels) && cachedModels.length > 0) {
    const exact = cachedModels.find((m) => m.id === FREE_MODE_BID_MODEL);
    if (exact) return exact.id;
    const fast = cachedModels.find((m) => /luna|mini|spark/i.test(m.id));
    if (fast) return fast.id;
  }
  return FREE_MODE_BID_MODEL;
}

function resolveModelAndEffortArgs(modelId, effort) {
  const cleanModel = String(modelId || '').trim();
  const cleanEffort = String(effort || '').trim().toLowerCase();
  const args = [];
  let effectiveModel = cleanModel;

  if (cleanModel && Array.isArray(cachedModels)) {
    const fam = cachedModels.find((f) => f.id === cleanModel);
    if (fam && cleanEffort && fam.variants && fam.variants[cleanEffort]) {
      effectiveModel = fam.variants[cleanEffort];
    }
  }

  if (effectiveModel) {
    args.push('--model', effectiveModel);
  }
  if (cleanEffort && EFFORT_LEVELS.includes(cleanEffort)) {
    args.push('--effort', cleanEffort);
  }
  return args;
}

function parseAgyJsonOutput(stdout) {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (candidate.startsWith('{') && candidate.endsWith('}')) {
        try {
          return JSON.parse(candidate);
        } catch {
          // continue
        }
      }
    }
    return null;
  }
}

function formatGroupFilesIndex(group) {
  const filesDir = getGroupFilesDir(group.id);
  const validFiles = (group.files || []).filter((f) => f.path && fs.existsSync(f.path));
  if (validFiles.length === 0) {
    return `【当前群文件列表】暂无文件（群文件目录：${filesDir}）。`;
  }
  const rows = validFiles.map(
    (f, i) =>
      `${i + 1}. ${f.name} — 概要：${f.summary || '无'}（上传者：${f.uploader}，路径：${f.path}）`,
  );
  return `【当前群文件列表（可按需使用读文件工具读取对应路径）】\n${rows.join('\n')}`;
}

function resolveLocalImagePath(rawPath, groupFilesDir, workspaceDir = '') {
  if (!rawPath) return null;
  let cleaned = String(rawPath).trim().replace(/^["']|["']$/g, '');
  if (!cleaned || /^https?:\/\//i.test(cleaned) || /^data:/i.test(cleaned)) {
    return null;
  }
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/+/i, '');
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // keep raw
    }
    if (process.platform !== 'win32' && !cleaned.startsWith('/')) {
      cleaned = '/' + cleaned;
    }
  }
  cleaned = cleaned.replace(/#L\d+(?:-L?\d+)?$/i, '');

  const candidates = [];
  if (path.isAbsolute(cleaned)) {
    candidates.push(cleaned);
  } else {
    if (workspaceDir) candidates.push(path.resolve(workspaceDir, cleaned));
    if (groupFilesDir) candidates.push(path.resolve(groupFilesDir, cleaned));
    candidates.push(path.resolve(process.cwd(), cleaned));
  }

  for (const cand of candidates) {
    try {
      if (isImageFile(cand) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return path.resolve(cand);
      }
    } catch {
      // continue
    }
  }
  return null;
}

function parseOrderedReplySegments(text, groupFilesDir, workspaceDir = '') {
  const input = String(text || '');
  const segments = [];
  // Match <send_image .../>, <send_image ...></send_image>, <split/>, <split>, or Markdown image ![alt](src)
  const tokenRegex =
    /<send_image\s+([^>]+?)(?:\/>|><\/send_image>)|<split\s*\/?>|!\[([^\]]*)\]\(([^)\s]+)\)/gi;

  let cursor = 0;
  let match;
  let pendingText = '';

  const flushText = () => {
    const trimmed = pendingText.trim();
    if (trimmed) {
      segments.push({ type: 'text', text: trimmed });
    }
    pendingText = '';
  };

  while ((match = tokenRegex.exec(input)) !== null) {
    pendingText += input.slice(cursor, match.index);
    cursor = match.index + match[0].length;

    if (match[1] !== undefined) {
      // <send_image ...>
      const attrs = match[1];
      const pathMatch = attrs.match(/(?:path|src|file)\s*=\s*["']([^"']+)["']/i);
      const nameMatch = attrs.match(/name\s*=\s*["']([^"']+)["']/i);
      const summaryMatch = attrs.match(/(?:summary|alt|caption)\s*=\s*["']([^"']+)["']/i);
      const resolved = resolveLocalImagePath(pathMatch?.[1], groupFilesDir, workspaceDir);
      if (resolved) {
        flushText();
        segments.push({
          type: 'image',
          resolvedPath: resolved,
          name: (nameMatch?.[1] || '').trim(),
          summary: (summaryMatch?.[1] || '').trim(),
        });
      }
    } else if (match[3] !== undefined) {
      // Markdown image ![alt](src)
      const resolved = resolveLocalImagePath(match[3], groupFilesDir, workspaceDir);
      if (resolved) {
        flushText();
        segments.push({
          type: 'image',
          resolvedPath: resolved,
          name: '',
          summary: (match[2] || '').trim(),
        });
      } else {
        // Not a local existing image file -> keep original markdown text
        pendingText += match[0];
      }
    } else {
      // <split/>
      flushText();
    }
  }

  pendingText += input.slice(cursor);
  flushText();
  return segments;
}

function buildIncrementalPrompt(
  group,
  member,
  memberState,
  newMessages,
  includeFallbackSystemPrompt,
  agentDef,
  reviewContext = null,
) {
  const memberNames = group.members.map((m) => m.name).join(', ');
  const transcript = newMessages
    .map((m) => {
      const who = m.role === 'user' ? '用户' : m.sender;
      const imgNote =
        Array.isArray(m.images) && m.images.length > 0
          ? ` [发送了图片: ${m.images.map((img) => `${img.name}（${img.summary || '图片'}）`).join('、')}]`
          : '';
      const attachNote =
        Array.isArray(m.attachments) && m.attachments.length > 0
          ? ` [附群文件: ${m.attachments.map((a) => `${a.name}（${a.summary}）`).join('、')}]`
          : '';
      const qNote = m.questionnaire ? formatQuestionnaireTranscriptNote(m.questionnaire) : '';
      return `${who}: ${m.text || ''}${qNote}${imgNote}${attachNote}`.trim();
    })
    .join('\n\n');

  const filesIndex = formatGroupFilesIndex(group);
  const announcementText = (group.announcement || '').trim();
  const announcementVer = Number(group.announcementVersion) || 0;
  const memberSeenVer = Number(memberState.seenAnnouncementVersion) || 0;
  const isAdmin = Boolean(member.isAdmin);
  const seenAdminStatus = memberState.seenAdminStatus;
  const seenAdminPromptVersion = Number(memberState.seenAdminPromptVersion) || 0;
  const seenGroupFormatVersion = Number(memberState.seenGroupFormatVersion) || 0;
  const lines = [];

  const adminPromptBlock = `【群管理员权限与验收规范】
你是本群的群管理员，拥有通过 @角色名 向其他群成员分派任务并验收成果的权限：
1. 分派任务：当任务需要其他群成员协助时，在群聊回复中直接通过 @角色名（必须是当前群成员列表中的名称）唤起对方并说明明确任务目标；必要时把详细要求写入群文件再 @ 对方按需查看。
2. 自动验收：仅当你主动 @ 某成员分派任务后，对方回复时会再次自动唤起你进行成果检验（必要时请按需读取对方上传的群文件）。
3. 验收通过时：在群里简短回复一句确认（如“好的”“收到，没问题”等）；若后续还有新步骤需要其他成员接力，可直接在本次回复中继续 @ 下一个成员派活；若无需继续派活，则不要 @ 任何人。
4. 验收未通过时：简短指出问题所在，并先询问用户的看法，等待用户决定如何处理；此时不要 @ 任何 AI 成员，不要私自反复打回造成循环。
5. 克制使用：不需要他人继续处理时切勿随意 @ 其他成员。`;

  if (!memberState.conversationId) {
    if (includeFallbackSystemPrompt && agentDef?.body) {
      lines.push(`以下是你的角色设定，请严格遵守：\n${agentDef.body}\n---`);
    }
    if (announcementText) {
      lines.push(
        `【群公告 / 项目级 AGENTS.md（常驻项目背景与约束，请严格遵循）】\n${announcementText}\n---`,
      );
    }
    lines.push(
      `你正在一个名为「${group.name}」的多 Agent 群聊中。你的名字是 "${member.name}"，当前群里的 AI 成员有：${memberNames}。

【群聊默认沟通规范】
1. 你在群聊中的发言务必尽量简短、易懂，就像日常同事在群里沟通一样（通常 1～4 句话讲清核心结论或观点即可），不要在群消息里贴大段长文。
2. 如果需要额外补充细节（如完整方案、长代码、详细分析、逐条审查意见等），请在「群文件」中添加 .md 格式文件并写一句简短概要。添加方式是在你简短发言的末尾附上如下标签（系统会自动保存为群文件并向全群展示，不会把长文直接刷屏到气泡里）：
<group_file name="文件名.md" summary="简短概要（一句话说明里面有哪些细节）">
完整的 Markdown 详细内容……
</group_file>
3. 分多条气泡发送（区分层次）：如果你想把回复分成多个独立气泡发出来（例如先说结论、再另起一个气泡提建议或追问），可以在分段处插入 <split/> 标签，系统会按顺序拆成多条气泡发出；不需要分层时直接回复即可。
4. 发送图片：如果你生成了图片（如使用生图工具、绘图脚本或写入 SVG）或想把本地图片发到群里展示，在回复中插入如下标签：
<send_image path="本地图片路径" summary="图片简短说明"/>
系统会把图片直接渲染到聊天框中并自动归档到「群文件」。多张图或图文分层可直接按顺序写多个 <send_image .../> 与文字/<split/>。
5. 下方会列出当前群文件的名称、概要与本地路径。当你判断需要查看某个文件的详细内容时，请使用读文件工具按需读取对应路径；不需要时不必读取。
6. 中途主动汇报进度：当任务需要多步工具调用或耗时较长时，在完成一个关键阶段或准备进入下一步较耗时操作前，可以直接在调用工具的同时输出 1～2 句简短自然的进度同步（说明刚做完什么、接下来做什么），系统会立即实时发到群聊中；简单或一步即可完成的任务无需多余汇报。
7. 自由讨论模式说明：当群聊开启「自由讨论模式」时，任何成员都可以自由参与群内讨论。若你想明确点名某位或多位成员回应，直接在消息中写 @角色名（系统会直接同时唤起所有被 @ 的成员）；若不带 @，其他有意愿的成员会通过举手摇色子自然接话。讨论已说清或无需继续时自然收尾即可。
8. 直接以你的角色身份自然回复。`,
    );
    if (isAdmin) {
      lines.push(adminPromptBlock);
    }
  } else {
    if (memberSeenVer !== announcementVer) {
      if (announcementText) {
        lines.push(
          `【群公告 / 项目级 AGENTS.md 已更新，请按以下最新项目背景与约束执行】\n${announcementText}\n---`,
        );
      } else {
        lines.push('【群公告 / 项目级 AGENTS.md 已清空】');
      }
    }
    if (seenGroupFormatVersion < GROUP_FORMAT_VERSION) {
      lines.push(
        `【群聊消息能力更新】
- 如需把回复按层次分成多个独立气泡发送，可在分段处插入 <split/> 标签。
- 如需发送图片并在聊天框中直接展示（同时自动存入群文件），可插入 <send_image path="本地图片路径" summary="简短说明"/>。
- 支持中途主动进度汇报：遇到多步、较耗时的任务时，在完成关键阶段或准备进入下一步耗时操作前，可在调用工具的同时输出 1～2 句简短进度说明，系统会立刻实时发到群里（简单任务无需多余汇报）。
- 支持「自由讨论模式」：开启后任意成员均可在消息中使用 @角色名 直接唤起对应成员讨论；不带 @ 时则由其他有意愿成员举手抽签接力。`,
      );
    }
    const currentWs = (group.workspaceDir || '').trim();
    const seenWs = (memberState.seenWorkspaceDir || '').trim();
    if (currentWs !== seenWs) {
      lines.push(
        currentWs
          ? `【群工作区已更新】本群的项目工作区目录已设为：${currentWs}（请在此目录下读写项目文件与执行命令）。`
          : `【群工作区已恢复默认】当前使用默认工作区目录：${process.cwd()}。`,
      );
    }
    if (seenAdminStatus !== isAdmin || (isAdmin && seenAdminPromptVersion !== ADMIN_PROMPT_VERSION)) {
      if (isAdmin) {
        lines.push(`【群身份 / 管理员规范更新】\n${adminPromptBlock}`);
      } else {
        lines.push('【群身份变更】你已被取消群管理员身份，目前仅为普通群成员（无权通过 @ 唤起其他成员）。');
      }
    }
    if (reviewContext && Array.isArray(reviewContext.assignees) && reviewContext.assignees.length > 0) {
      lines.push(
        `【任务验收提醒】你此前分派任务的成员（${reviewContext.assignees.join('、')}）已提交回复。请检验其工作成果（如有需要请按需读取对方上传的群文件）：若通过，简短回复确认并根据需要决定是否继续 @ 其他成员派活；若未通过，请简短指出问题并先询问用户的看法（不要 @ 任何 AI 成员）。`,
      );
    } else {
      lines.push(
        '以下是群聊中的新消息（请保持群聊回复简短易懂，需要分层时可用 <split/> 拆气泡，发图可用 <send_image path="..." summary="..."/>，补充细节请用 <group_file name="xxx.md" summary="简短概要">...</group_file>）：',
      );
    }
  }

  lines.push(filesIndex);
  lines.push(`【群聊消息】\n${transcript}`);
  return lines.join('\n\n');
}

function parseBidJsonFromText(rawText) {
  const str = String(rawText || '').trim();
  if (!str) return null;
  try {
    return JSON.parse(str);
  } catch {
    const match = str.match(/\{[\s\S]*?\}/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function pickWeightedBid(bidsWithWeights) {
  if (!Array.isArray(bidsWithWeights) || bidsWithWeights.length === 0) return null;
  if (bidsWithWeights.length === 1) return bidsWithWeights[0];
  let total = 0;
  for (const b of bidsWithWeights) {
    total += Math.max(1, Number(b.weight) || 1);
  }
  let r = Math.random() * total;
  for (const b of bidsWithWeights) {
    r -= Math.max(1, Number(b.weight) || 1);
    if (r <= 0) return b;
  }
  return bidsWithWeights[bidsWithWeights.length - 1];
}

async function evaluateFreeModeBid({ member, agentDef, group, session, isUserInitiated, signal }) {
  const recent = (session.messages || [])
    .filter((m) => (m.role === 'user' || m.role === 'agent') && !m.error)
    .slice(-10)
    .map((m) => {
      const who = m.role === 'user' ? '用户' : m.sender;
      const body = truncateInline(m.text || (m.questionnaire ? `[群问卷] ${m.questionnaire.title}` : '[附件/图片]'), 160);
      return `${who}: ${body}`;
    })
    .join('\n');

  const personaSnippet = truncateInline(
    `${agentDef?.description || member.description || ''} ${(agentDef?.body || '').slice(0, 260)}`,
    320,
  );
  const annSnippet = truncateInline(group.announcement || '', 200);
  const bidPrompt = [
    `你是群聊「${group.name}」的成员 "${member.name}"。`,
    personaSnippet ? `角色简介：${personaSnippet}` : '',
    annSnippet ? `群公告摘要：${annSnippet}` : '',
    `【最近群聊消息】\n${recent || '（暂无）'}`,
    isUserInitiated
      ? `用户刚刚在群里发了消息（未指定 @ 任何人）。请结合你的角色性格与专长，判断你是否愿意报名本次发言权；若与你相关或你能回应，可积极举手。`
      : `群友刚刚发了消息（未指定 @ 任何人）。请结合你的角色性格与专长，判断你现在是否真的有话想接、想补充或想反驳；如果话题已经说清或只是礼貌性附和，请填 want: false，不要硬凑话。`,
    `请严格只输出一行合法 JSON（不要输出其他任何文字，不要调用任何工具）：`,
    `{"want": true或false, "priority": 1或2, "reason": "10字以内简短理由"}`,
    `说明：priority=1 表示顺便接一句，priority=2 表示有关键补充/反驳/强表达欲。`,
  ]
    .filter(Boolean)
    .join('\n');

  const codexBin = resolveCodexBinary();
  let res = await runCodexAppServerTurn({
    codexBin,
    prompt: bidPrompt,
    model: pickFreeModeBidModel(),
    effort: 'low',
    ephemeral: true,
    readOnly: true,
    signal,
    idleTimeoutMs: 30000,
    isUnrestricted: () => true,
  });
  if (res.code !== 0 && !res.aborted && !res.timedOut) {
    res = await runCodexAppServerTurn({
      codexBin,
      prompt: bidPrompt,
      model: '',
      effort: 'low',
      ephemeral: true,
      readOnly: true,
      signal,
      idleTimeoutMs: 30000,
      isUnrestricted: () => true,
    });
  }
  if (res.aborted || res.timedOut || res.code !== 0) {
    return { agentName: member.name, want: false, priority: 1, reason: '' };
  }
  const innerText = typeof res.response === 'string' && res.response.trim()
    ? res.response
    : (res.fullResponse || res.stdout || '');
  const parsed = parseBidJsonFromText(innerText);
  if (!parsed || typeof parsed !== 'object') {
    return { agentName: member.name, want: false, priority: 1, reason: '' };
  }
  return {
    agentName: member.name,
    want: Boolean(parsed.want),
    priority: Number(parsed.priority) >= 2 ? 2 : 1,
    reason: truncateInline(parsed.reason || '', 24),
  };
}

async function startFreeModeBidding(
  groupId,
  sessionId,
  { expectedGen, targetMessageIndex, excludeAgentName = '', isUserInitiated = false },
) {
  const group = state.groups.find((g) => g.id === groupId);
  if (!group || !group.freeMode) return;
  const session = (group.sessions || []).find((s) => s.id === sessionId);
  if (!session) return;
  const rt = getFreeModeRuntime(groupId, sessionId);
  if (rt.generation !== expectedGen || rt.paused) return;

  const eligible = group.members.filter((m) => m.name !== excludeAgentName);
  if (eligible.length === 0) {
    rt.phase = 'ended';
    rt.statusText = '暂无其他可发言成员，讨论结束';
    return;
  }

  abortFreeModeBidding(rt);
  const ctrl = new AbortController();
  rt.abortController = ctrl;
  rt.phase = 'bidding';
  rt.biddingAgents = eligible.map((m) => m.name);
  rt.bids = [];
  rt.winner = '';
  rt.triggerKind = 'dice';
  const roundPrefix = isUserInitiated ? '首轮响应' : `自由接力 ${rt.round}/${rt.maxRounds}`;
  rt.statusText = `${roundPrefix} · 正在征集发言意愿（${eligible.length} 人）…`;

  const availableMap = new Map(scanCustomAgents().map((a) => [a.name, a]));

  let results = [];
  try {
    results = await Promise.all(
      eligible.map((member) =>
        evaluateFreeModeBid({
          member,
          agentDef: availableMap.get(member.name),
          group,
          session,
          isUserInitiated,
          signal: ctrl.signal,
        }).catch(() => ({ agentName: member.name, want: false, priority: 1, reason: '' })),
      ),
    );
  } finally {
    if (rt.abortController === ctrl) {
      rt.abortController = null;
    }
  }

  // Re-verify state after async bidding finishes
  const curGroup = state.groups.find((g) => g.id === groupId);
  const curSession = curGroup?.sessions?.find((s) => s.id === sessionId);
  if (!curGroup || !curSession || !curGroup.freeMode || rt.generation !== expectedGen || rt.paused) {
    return;
  }

  const raised = results
    .filter((b) => b.want && curGroup.members.some((m) => m.name === b.agentName))
    .map((b) => {
      const missBonus = Number(rt.missCounts[b.agentName]) || 0;
      const base = b.priority >= 2 ? 2 : 1;
      return {
        ...b,
        missBonus,
        weight: base + missBonus,
      };
    });

  rt.biddingAgents = [];
  rt.bids = results.map((b) => ({
    agentName: b.agentName,
    want: b.want,
    priority: b.priority,
    weight: b.want ? (b.priority >= 2 ? 2 : 1) + (Number(rt.missCounts[b.agentName]) || 0) : 0,
    reason: b.reason,
  }));

  if (raised.length === 0) {
    if (!isUserInitiated && rt.round > 0) {
      rt.round = Math.max(0, rt.round - 1);
    }
    rt.phase = 'ended';
    rt.statusText = isUserInitiated
      ? '自由讨论：本轮暂无成员举手发言'
      : `自由讨论已自然收口（共接力 ${rt.round} 轮，无人继续举手）`;
    sendDesktopNotification({
      kind: 'done',
      title: `${curGroup.name} · 自由讨论结束`,
      body: rt.statusText,
    });
    return;
  }

  const winner = pickWeightedBid(raised);
  if (!winner) return;

  // Update missCounts: winner resets to 0, other raised-hand bidders get +1 pity bonus
  for (const b of raised) {
    if (b.agentName === winner.agentName) {
      rt.missCounts[b.agentName] = 0;
    } else {
      rt.missCounts[b.agentName] = (Number(rt.missCounts[b.agentName]) || 0) + 1;
    }
  }

  const raisedNames = raised.map((b) => b.agentName).join('、');
  rt.phase = 'selected';
  rt.winner = winner.agentName;
  rt.waveRemaining = 1;
  rt.waveLastSpeaker = '';
  rt.waveTriggeredMention = false;
  rt.statusText =
    raised.length === 1
      ? `${roundPrefix} · ${winner.agentName} 举手发言`
      : `${roundPrefix} · ${raisedNames} 举手 → 🎲 摇中 ${winner.agentName}`;

  const freshTargetIndex = curSession.messages.length;
  const pSet = getPendingSet(curGroup.id, curSession.id);
  pSet.add(winner.agentName);
  setGroupAgentActivity(
    curGroup.id,
    curSession.id,
    winner.agentName,
    activeGlobalRuns >= MAX_CONCURRENCY ? '排队等待中…' : '中签发言，正在思考…',
    activeGlobalRuns >= MAX_CONCURRENCY ? 'queued' : 'thinking',
  );
  enqueueForAgent(curGroup.id, curSession.id, winner.agentName, (sig) =>
    runAgentReply(curGroup.id, curSession.id, winner.agentName, freshTargetIndex, 0, null, sig, {
      generation: expectedGen,
    }),
  );
}

async function runAgentReply(
  groupId,
  sessionId,
  memberName,
  targetMessageIndex,
  dispatchDepth = 0,
  reviewContext = null,
  signal = null,
  freeModeContext = null,
) {
  const group = state.groups.find((g) => g.id === groupId);
  if (!group) return;
  const session = (group.sessions || []).find((s) => s.id === sessionId);
  if (!session) return;
  const member = group.members.find((m) => m.name === memberName);
  if (!member) return;
  const memberState = getMemberSessionState(session, memberName);

  const startIndex = Math.max(0, memberState.lastSeenMsgIndex || 0);
  const forkEnd = !memberState.conversationId ? Number(session.forkHistoryEndIndex) || 0 : 0;
  const relevantMessages = (session.messages || [])
    .slice(startIndex, targetMessageIndex)
    .filter((m, offset) => {
      const absIdx = startIndex + offset;
      if (m.role === 'user') return true;
      if (m.role === 'agent') {
        if (absIdx < forkEnd) return !m.error;
        return m.sender !== memberName;
      }
      return false;
    });

  if (relevantMessages.length === 0) return;

  const codexBin = resolveCodexBinary();
  const groupFilesDir = getGroupFilesDir(groupId);
  const effectiveWorkspaceDir =
    group.workspaceDir && fs.existsSync(group.workspaceDir) ? group.workspaceDir : '';
  const beforeMtimes = snapshotDirMtimes(groupId);
  const availableMap = new Map(scanCustomAgents().map((a) => [a.name, a]));
  const agentDef = availableMap.get(memberName);

  const addDirs = [groupFilesDir];
  if (effectiveWorkspaceDir) {
    addDirs.push(effectiveWorkspaceDir);
  }

  let progressPushedCount = 0;
  const pushProgressMessage = (rawProgressText) => {
    const g = state.groups.find((x) => x.id === groupId);
    const s = g?.sessions?.find((x) => x.id === sessionId);
    const m = g?.members?.find((x) => x.name === memberName);
    if (!g || !s || !m) return;
    const { cleanedText, extractedFiles } = extractGroupFileBlocks(rawProgressText);
    const savedFromBlocks = extractedFiles.map((ef) =>
      upsertGroupFile(g, {
        name: ef.name,
        buffer: Buffer.from(ef.content, 'utf8'),
        summary: ef.summary,
        uploader: m.name,
      }),
    );
    const segs = parseOrderedReplySegments(cleanedText, groupFilesDir, effectiveWorkspaceDir);
    const nowTs = Date.now();
    let added = 0;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg.type === 'text' && seg.text.trim()) {
        s.messages.push({
          id: `m_${nowTs + i}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'agent',
          sender: m.name,
          senderIsAdmin: Boolean(m.isAdmin),
          avatarText: m.avatarText,
          avatarColor: m.avatarColor,
          text: seg.text,
          isProgress: true,
          images: [],
          attachments: [],
          timestamp: nowTs + i,
          error: false,
        });
        added++;
      }
    }
    if (savedFromBlocks.length > 0 && added === 0) {
      s.messages.push({
        id: `m_${nowTs}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'agent',
        sender: m.name,
        senderIsAdmin: Boolean(m.isAdmin),
        avatarText: m.avatarText,
        avatarColor: m.avatarColor,
        text: `已保存中间文件（${savedFromBlocks.map((f) => f.name).join('、')}）。`,
        isProgress: true,
        images: [],
        attachments: savedFromBlocks.map((f) => ({
          id: f.id,
          name: f.name,
          summary: f.summary,
          size: f.size,
          uploader: f.uploader,
        })),
        timestamp: nowTs,
        error: false,
      });
      added++;
    }
    if (added > 0) {
      progressPushedCount += added;
      s.updatedAt = nowTs;
      g.updatedAt = nowTs;
      if (state.activeChatType !== 'group' || state.activeGroupId !== g.id) {
        g.unreadCount = (g.unreadCount || 0) + added;
      }
      saveState();
    }
  };

  const thisTurnTouchedGroupFiles = new Set();
  const groupFilesDirKey = normalizePathKey(groupFilesDir);
  const recordGroupToolFileTouch = (rawFilePath) => {
    if (!rawFilePath) return;
    try {
      const resolved = path.isAbsolute(rawFilePath)
        ? path.resolve(rawFilePath)
        : path.resolve(effectiveWorkspaceDir || groupFilesDir, rawFilePath);
      if (normalizePathKey(path.dirname(resolved)) === groupFilesDirKey) {
        const pk = normalizePathKey(resolved);
        thisTurnTouchedGroupFiles.add(pk);
        groupDirClaimedByAgent.set(pk, {
          agentName: memberName,
          mtimeMs: fs.existsSync(resolved) ? fs.statSync(resolved).mtimeMs : 0,
          updatedAt: Date.now(),
        });
      }
    } catch {
      // ignore
    }
  };

  const tryRun = async () => {
    const prompt = buildIncrementalPrompt(
      group,
      member,
      memberState,
      relevantMessages,
      false,
      agentDef,
      reviewContext,
    );
    return runCodexAppServerTurn({
      codexBin,
      prompt,
      cwd: effectiveWorkspaceDir || '',
      addDirs,
      developerInstructions: agentDef?.body || '',
      conversationId: memberState.conversationId || null,
      model: member.model || agentDef?.defaultModel || '',
      effort: member.effort || agentDef?.defaultEffort || '',
      signal,
      isUnrestricted: () => Boolean(state.groups.find((x) => x.id === groupId)?.unrestrictedMode),
      onActivity: (act) => {
        if (act?.status) {
          setGroupAgentActivity(groupId, sessionId, memberName, act.status, act.phase);
        }
      },
      onProgressMessage: pushProgressMessage,
      onToolFileTouched: recordGroupToolFileTouch,
      onPermissionRequest: ({ toolCall, options }) => {
        const { promise } = registerPermissionRequest({
          scope: 'group',
          groupId,
          sessionId,
          agentName: memberName,
          toolCall,
          options,
          signal,
        });
        return promise;
      },
    });
  };

  const circuit = checkCircuitBreaker(member.name, member.model);
  let res = null;
  let circuitBlocked = false;
  if (signal && signal.aborted) {
    res = { code: -1, timedOut: false, aborted: true, stdout: '', stderr: '已手动终止' };
  } else if (circuit.open) {
    circuitBlocked = true;
  } else {
    res = await tryRun();
  }

  const currentGroup = state.groups.find((g) => g.id === groupId);
  if (!currentGroup) return;
  const currentSession = (currentGroup.sessions || []).find((s) => s.id === sessionId);
  if (!currentSession) return;
  if (!Array.isArray(currentSession.pendingReviews)) currentSession.pendingReviews = [];
  const currentMember = currentGroup.members.find((m) => m.name === memberName);
  if (!currentMember) return;
  const currentMemberState = getMemberSessionState(currentSession, memberName);

  const parsed = res && res.code === 0 ? res : null;
  const now = Date.now();
  let dispatchedTargets = [];
  let dispatchTargetMsgIndex = 0;
  let pushedMsgCount = 0;
  const reviewWakeups = [];
  const abortedByUser = Boolean(res?.aborted);
  const hasAskQuestion = Boolean(parsed?.askQuestion?.questions?.length > 0);
  let combinedReplyText = '';
  let freeModeWillContinue = false;
  let freeModeNextAction = null; // { type: 'mention', targets, targetMsgIndex, generation } | { type: 'bid', excludeAgentName, targetMsgIndex, generation }
  const turnSucceeded = Boolean(
    !circuitBlocked &&
      !abortedByUser &&
      res &&
      res.code === 0 &&
      parsed &&
      (typeof parsed.response === 'string' || hasAskQuestion),
  );

  if (turnSucceeded) {
    recordAgentSuccess(currentMember.name, currentMember.model);
    if (parsed.conversation_id) {
      currentMemberState.conversationId = parsed.conversation_id;
    }
    currentMemberState.seenAnnouncementVersion = Number(currentGroup.announcementVersion) || 0;
    currentMemberState.seenAdminStatus = Boolean(currentMember.isAdmin);
    currentMemberState.seenAdminPromptVersion = currentMember.isAdmin ? ADMIN_PROMPT_VERSION : 0;
    currentMemberState.seenGroupFormatVersion = GROUP_FORMAT_VERSION;
    currentMemberState.seenWorkspaceDir = effectiveWorkspaceDir;

    // 1. Sync any files written directly into groupFilesDir by THIS agent
    const diskAdded = syncExternalFilesFromDisk(
      currentGroup,
      currentMember.name,
      beforeMtimes,
      thisTurnTouchedGroupFiles,
    );

    if (hasAskQuestion) {
      const questionnaire = buildQuestionnairePayload(
        parsed.askQuestion.questions,
        parsed.textBeforeAsk || '',
        currentMember.name,
        false,
      );
      const attachments = diskAdded
        .filter((f) => !isImageFile(f.name))
        .map((f) => ({
          id: f.id,
          name: f.name,
          summary: f.summary,
          size: f.size,
          uploader: f.uploader,
        }));
      const msgId = `m_${now}_${Math.random().toString(36).slice(2, 8)}`;
      currentSession.messages.push({
        id: msgId,
        role: 'agent',
        sender: currentMember.name,
        senderIsAdmin: Boolean(currentMember.isAdmin),
        avatarText: currentMember.avatarText,
        avatarColor: currentMember.avatarColor,
        text: (parsed.textBeforeAsk || '').trim(),
        questionnaire,
        images: [],
        attachments,
        timestamp: now,
        error: false,
      });
      pushedMsgCount = 1;
      currentMemberState.lastSeenMsgIndex = targetMessageIndex;
      if (currentGroup.freeMode && freeModeContext) {
        const rt = getFreeModeRuntime(currentGroup.id, currentSession.id);
        if (rt.generation === freeModeContext.generation) {
          rt.waveRemaining = Math.max(0, rt.waveRemaining - 1);
          rt.phase = 'idle';
          rt.statusText = `${currentMember.name} 发起了群问卷，等待你填写…`;
        }
      }
      sendDesktopNotification({
        kind: 'awaiting',
        title: `待你填写问卷 · ${currentGroup.name}`,
        body: `${currentMember.name} 发起了「${questionnaire.title}」，点击进入填写`,
      });
    } else {
    // 2. Extract <group_file ...>...</group_file> blocks from the agent's reply
    const { cleanedText, extractedFiles } = extractGroupFileBlocks(parsed.response);
    const savedFromBlocks = extractedFiles.map((ef) =>
      upsertGroupFile(currentGroup, {
        name: ef.name,
        buffer: Buffer.from(ef.content, 'utf8'),
        summary: ef.summary,
        uploader: currentMember.name,
      }),
    );

    const groupDirKey = normalizePathKey(groupFilesDir);
    const saveImageToGroupFiles = (resolvedPath, customName, summary) => {
      try {
        const resolved = path.resolve(resolvedPath);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
        if (
          !customName &&
          normalizePathKey(path.dirname(resolved)) === groupDirKey
        ) {
          const existing = (currentGroup.files || []).find(
            (f) => f.path && normalizePathKey(f.path) === normalizePathKey(resolved),
          );
          if (existing) {
            if (summary && summary.trim()) existing.summary = summary.trim();
            return existing;
          }
        }
        const buf = fs.readFileSync(resolved);
        return upsertGroupFile(currentGroup, {
          name: customName || path.basename(resolved),
          buffer: buf,
          summary: summary || `${path.basename(resolved)}（图片）`,
          uploader: currentMember.name,
        });
      } catch {
        return null;
      }
    };

    // 3. Parse ordered text/image segments (<send_image>, Markdown local images, <split/>)
    const rawSegments = parseOrderedReplySegments(
      cleanedText,
      groupFilesDir,
      effectiveWorkspaceDir,
    );
    const emittedSourcePaths = new Set();
    const emittedGroupFileIds = new Set();
    const finalSegments = [];

    for (const seg of rawSegments) {
      if (seg.type === 'text') {
        finalSegments.push(seg);
      } else if (seg.type === 'image') {
        const rec = saveImageToGroupFiles(seg.resolvedPath, seg.name, seg.summary);
        if (rec) {
          emittedSourcePaths.add(normalizePathKey(seg.resolvedPath));
          if (rec.path) emittedSourcePaths.add(normalizePathKey(rec.path));
          emittedGroupFileIds.add(rec.id);
          finalSegments.push({ type: 'image', file: rec });
        }
      }
    }

    // 4. Auto-capture newly created images from diskAdded, <group_file>, or stream-json tools
    const extraImageSegments = [];
    for (const f of [...diskAdded, ...savedFromBlocks]) {
      if (isImageFile(f.name) && !emittedGroupFileIds.has(f.id)) {
        emittedGroupFileIds.add(f.id);
        if (f.path) emittedSourcePaths.add(normalizePathKey(f.path));
        extraImageSegments.push({ type: 'image', file: f });
      }
    }
    for (const item of parsed.createdPaths || []) {
      if (!item?.filePath || !isImageFile(item.filePath)) continue;
      try {
        const resolved = path.resolve(item.filePath);
        const key = normalizePathKey(resolved);
        if (emittedSourcePaths.has(key)) continue;
        const rec = saveImageToGroupFiles(resolved, '', '');
        if (rec && !emittedGroupFileIds.has(rec.id)) {
          emittedSourcePaths.add(key);
          if (rec.path) emittedSourcePaths.add(normalizePathKey(rec.path));
          emittedGroupFileIds.add(rec.id);
          extraImageSegments.push({ type: 'image', file: rec });
        }
      } catch {
        // ignore
      }
    }

    const orderedSegments = [...extraImageSegments, ...finalSegments];

    // 5. Collect non-image group file attachments (deduped)
    const nonImageFilesMap = new Map();
    for (const f of [...diskAdded, ...savedFromBlocks]) {
      if (!isImageFile(f.name) && !emittedGroupFileIds.has(f.id)) {
        nonImageFilesMap.set(f.id, f);
      }
    }
    const attachments = Array.from(nonImageFilesMap.values()).map((f) => ({
      id: f.id,
      name: f.name,
      summary: f.summary,
      size: f.size,
      uploader: f.uploader,
    }));

    if (orderedSegments.length === 0) {
      if (attachments.length > 0) {
        orderedSegments.push({
          type: 'text',
          text: `已将详细说明整理到群文件（${attachments.map((a) => a.name).join('、')}）。`,
        });
      } else if (progressPushedCount === 0) {
        orderedSegments.push({
          type: 'text',
          text: '（无文本回复）',
        });
      }
    }

    let lastTextIdx = -1;
    for (let i = orderedSegments.length - 1; i >= 0; i--) {
      if (orderedSegments[i].type === 'text') {
        lastTextIdx = i;
        break;
      }
    }
    if (attachments.length > 0 && lastTextIdx === -1) {
      orderedSegments.push({
        type: 'text',
        text: `已整理到群文件（${attachments.map((a) => a.name).join('、')}）。`,
      });
      lastTextIdx = orderedSegments.length - 1;
    }

    let lastPushedMsgId = '';
    for (let idx = 0; idx < orderedSegments.length; idx++) {
      const seg = orderedSegments[idx];
      const msgId = `m_${now + idx}_${Math.random().toString(36).slice(2, 8)}`;
      lastPushedMsgId = msgId;
      if (seg.type === 'image') {
        const f = seg.file;
        currentSession.messages.push({
          id: msgId,
          role: 'agent',
          sender: currentMember.name,
          senderIsAdmin: Boolean(currentMember.isAdmin),
          avatarText: currentMember.avatarText,
          avatarColor: currentMember.avatarColor,
          text: '',
          images: [
            {
              id: f.id,
              name: f.name,
              summary: f.summary,
              size: f.size,
              uploader: f.uploader,
            },
          ],
          attachments: [],
          timestamp: now + idx,
          error: false,
        });
      } else {
        currentSession.messages.push({
          id: msgId,
          role: 'agent',
          sender: currentMember.name,
          senderIsAdmin: Boolean(currentMember.isAdmin),
          avatarText: currentMember.avatarText,
          avatarColor: currentMember.avatarColor,
          text: seg.text,
          images: [],
          attachments: idx === lastTextIdx ? attachments : [],
          timestamp: now + idx,
          error: false,
        });
      }
      pushedMsgCount++;
    }

    combinedReplyText = orderedSegments
      .filter((s) => s.type === 'text')
      .map((s) => s.text)
      .join('\n');

    // Advance only to targetMessageIndex so concurrent replies from OTHER agents
    // appended after targetMessageIndex remain visible to this agent on its next turn!
    currentMemberState.lastSeenMsgIndex = targetMessageIndex;

    if (currentGroup.freeMode && freeModeContext) {
      const rt = getFreeModeRuntime(currentGroup.id, currentSession.id);
      if (rt.generation === freeModeContext.generation && !rt.paused) {
        rt.waveRemaining = Math.max(0, rt.waveRemaining - 1);
        rt.waveLastSpeaker = currentMember.name;
        const others = currentGroup.members.filter((m) => m.name !== currentMember.name);
        const mentionedOthers = combinedReplyText
          ? findMentionedMembers(combinedReplyText, others)
          : [];

        if (mentionedOthers.length > 0) {
          if (rt.round >= rt.maxRounds) {
            rt.phase = 'exhausted';
            rt.exhausted = true;
            rt.statusText = `自由接力已达 ${rt.maxRounds} 轮上限`;
          } else {
            rt.round += 1;
            rt.triggerKind = 'mention';
            rt.phase = 'selected';
            rt.winner = mentionedOthers.map((m) => m.name).join('、');
            rt.waveTriggeredMention = true;
            rt.waveRemaining += mentionedOthers.length;
            rt.statusText = `自由接力 ${rt.round}/${rt.maxRounds} · ${currentMember.name} @了 ${rt.winner}`;
            freeModeWillContinue = true;
            freeModeNextAction = {
              type: 'mention',
              targets: mentionedOthers,
              targetMsgIndex: currentSession.messages.length,
              generation: freeModeContext.generation,
            };
          }
        } else if (rt.waveRemaining === 0) {
          if (rt.waveTriggeredMention) {
            rt.waveTriggeredMention = false;
          }
          if (rt.round >= rt.maxRounds) {
            rt.phase = 'exhausted';
            rt.exhausted = true;
            rt.statusText = `自由接力已达 ${rt.maxRounds} 轮上限`;
          } else if (others.length > 0) {
            rt.round += 1;
            freeModeWillContinue = true;
            freeModeNextAction = {
              type: 'bid',
              excludeAgentName: rt.waveLastSpeaker || currentMember.name,
              targetMsgIndex: currentSession.messages.length,
              generation: freeModeContext.generation,
            };
          } else {
            rt.phase = 'ended';
            rt.statusText = '自由讨论结束';
          }
        }
      }
    } else if (currentMember.isAdmin && combinedReplyText) {
      // Standard mode: Group Admin permission to @-mention other members to wake and assign tasks
      const others = currentGroup.members.filter((m) => m.name !== currentMember.name);
      const mentionedOthers = findMentionedMembers(combinedReplyText, others);
      if (mentionedOthers.length > 0) {
        if (dispatchDepth < MAX_DISPATCH_DEPTH) {
          dispatchedTargets = mentionedOthers;
          dispatchTargetMsgIndex = currentSession.messages.length;
          const assigneeNames = mentionedOthers.map((t) => t.name);
          currentSession.pendingReviews = currentSession.pendingReviews
            .map((batch) => {
              if (batch.adminName !== currentMember.name) return batch;
              const remaining = (batch.pendingAssignees || []).filter(
                (n) => !assigneeNames.includes(n),
              );
              return { ...batch, pendingAssignees: remaining };
            })
            .filter((batch) => (batch.pendingAssignees || []).length > 0);

          currentSession.pendingReviews.push({
            id: `rev_${now}_${Math.random().toString(36).slice(2, 7)}`,
            adminName: currentMember.name,
            dispatchMsgId: lastPushedMsgId,
            dispatchMsgIndex: dispatchTargetMsgIndex,
            allAssignees: [...assigneeNames],
            pendingAssignees: [...assigneeNames],
            dispatchDepth: dispatchDepth + 1,
            createdAt: now,
          });
        } else {
          currentSession.messages.push({
            id: `m_${now + pushedMsgCount + 1}_${Math.random().toString(36).slice(2, 8)}`,
            role: 'system',
            sender: 'system',
            text: `已达到管理员连续派发上限（${MAX_DISPATCH_DEPTH} 轮），已暂停自动唤起以避免循环`,
            timestamp: now + pushedMsgCount + 1,
          });
        }
      }
    }
    if (dispatchedTargets.length === 0 && !freeModeWillContinue) {
      const rt = currentGroup.freeMode
        ? freeModeRuntimeBySession.get(getFreeModeKey(currentGroup.id, currentSession.id))
        : null;
      const snippet =
        rt?.exhausted
          ? `自由讨论已达 ${rt.maxRounds} 轮上限，等待你查看或继续`
          : combinedReplyText.trim() ||
            (attachments.length > 0
              ? `已发送文件：${attachments.map((a) => a.name).join('、')}`
              : '已完成回复');
      sendDesktopNotification({
        kind: 'done',
        title: `${currentGroup.name} · ${currentMember.name}`,
        body: snippet,
      });
    }
    }
  } else if (abortedByUser) {
    currentSession.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'system',
      sender: 'system',
      text: `已终止 ${currentMember.name} 的当前工作`,
      timestamp: now,
    });
    pushedMsgCount = 1;
  } else if (circuitBlocked) {
    const waitSec = Math.max(1, Math.ceil(circuit.remainingMs / 1000));
    currentSession.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'agent',
      sender: currentMember.name,
      senderIsAdmin: Boolean(currentMember.isAdmin),
      avatarText: currentMember.avatarText,
      avatarColor: currentMember.avatarColor,
      text: `[已熔断] 该成员连续失败 ${circuit.consecutiveFailures} 次，暂停调用，请在 ${waitSec} 秒后重试（或切换模型后立即重试）`,
      timestamp: now,
      error: true,
    });
    pushedMsgCount = 1;
  } else {
    const cb = recordAgentFailure(currentMember.name, currentMember.model);
    const errMsg =
      (parsed && (parsed.error || parsed.message)) ||
      (res?.stderr || '').trim() ||
      (res?.stdout || '').trim() ||
      `codex 进程退出，错误码 ${res?.code}`;
    const cbNote = cb.opened
      ? `\n（已连续失败 ${cb.consecutiveFailures} 次，已触发熔断冷却 ${Math.round(cb.cooldownMs / 1000)} 秒）`
      : '';
    currentSession.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'agent',
      sender: currentMember.name,
      senderIsAdmin: Boolean(currentMember.isAdmin),
      avatarText: currentMember.avatarText,
      avatarColor: currentMember.avatarColor,
      text: `[调用失败] ${errMsg}${cbNote}`,
      timestamp: now,
      error: true,
    });
    pushedMsgCount = 1;
    sendDesktopNotification({
      kind: 'error',
      title: `${currentGroup.name} · ${currentMember.name} 执行异常`,
      body: errMsg,
    });
  }

  // Check if this member's reply fulfills an active assignment-review relationship.
  // ONLY when such a relationship exists AND all assignees succeeded does the assigning admin get woken up!
  const remainingBatches = [];
  for (const batch of currentSession.pendingReviews) {
    const batchMinIndex = Number(batch.dispatchMsgIndex) || 0;
    if (
      !Array.isArray(batch.pendingAssignees) ||
      !batch.pendingAssignees.includes(currentMember.name) ||
      targetMessageIndex < batchMinIndex
    ) {
      remainingBatches.push(batch);
      continue;
    }
    const nextPending = batch.pendingAssignees.filter((n) => n !== currentMember.name);
    const prevFailed = Array.isArray(batch.failedAssignees) ? batch.failedAssignees : [];
    const nextFailed =
      !turnSucceeded && !prevFailed.includes(currentMember.name)
        ? [...prevFailed, currentMember.name]
        : prevFailed;
    if (nextPending.length > 0) {
      remainingBatches.push({
        ...batch,
        pendingAssignees: nextPending,
        failedAssignees: nextFailed,
      });
    } else if (nextFailed.length > 0) {
      currentSession.messages.push({
        id: `m_${now + pushedMsgCount + 1}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: `派发成员（${nextFailed.join('、')}）调用失败，已跳过自动唤醒管理员（${batch.adminName}）验收，避免故障连锁触发`,
        timestamp: now + pushedMsgCount + 1,
      });
      pushedMsgCount += 1;
    } else {
      // All assignees for this admin's dispatch batch succeeded -> consume batch & wake admin
      const adminMember = currentGroup.members.find(
        (m) => m.name === batch.adminName && m.isAdmin && m.name !== currentMember.name,
      );
      if (adminMember) {
        reviewWakeups.push({
          adminName: adminMember.name,
          assignees: Array.isArray(batch.allAssignees) ? batch.allAssignees : [currentMember.name],
          targetMsgIndex: currentSession.messages.length,
          dispatchDepth: Number(batch.dispatchDepth) || dispatchDepth,
        });
      }
    }
  }
  currentSession.pendingReviews = remainingBatches;

  currentSession.updatedAt = now;
  currentGroup.updatedAt = now;
  if (state.activeChatType !== 'group' || state.activeGroupId !== currentGroup.id) {
    currentGroup.unreadCount = (currentGroup.unreadCount || 0) + Math.max(1, pushedMsgCount);
  }
  saveState();

  // Enqueue dispatched targets & admin review wakeups BEFORE this task exits
  // so pendingByGroupSession never drops to 0 prematurely!
  const pSet = getPendingSet(currentGroup.id, currentSession.id);
  for (const target of dispatchedTargets) {
    pSet.add(target.name);
    setGroupAgentActivity(
      currentGroup.id,
      currentSession.id,
      target.name,
      '收到分派任务，正在准备…',
      'thinking',
    );
    enqueueForAgent(currentGroup.id, currentSession.id, target.name, (sig) =>
      runAgentReply(
        currentGroup.id,
        currentSession.id,
        target.name,
        dispatchTargetMsgIndex,
        dispatchDepth + 1,
        null,
        sig,
      ),
    );
  }
  for (const rw of reviewWakeups) {
    pSet.add(rw.adminName);
    setGroupAgentActivity(
      currentGroup.id,
      currentSession.id,
      rw.adminName,
      `正在验收 ${rw.assignees.join('、')} 的成果…`,
      'thinking',
    );
    enqueueForAgent(currentGroup.id, currentSession.id, rw.adminName, (sig) =>
      runAgentReply(
        currentGroup.id,
        currentSession.id,
        rw.adminName,
        rw.targetMsgIndex,
        rw.dispatchDepth,
        {
          assignees: rw.assignees,
        },
        sig,
      ),
    );
  }

  if (freeModeNextAction) {
    if (freeModeNextAction.type === 'mention') {
      for (const target of freeModeNextAction.targets) {
        pSet.add(target.name);
        setGroupAgentActivity(
          currentGroup.id,
          currentSession.id,
          target.name,
          `被 ${currentMember.name} @，正在思考…`,
          'thinking',
        );
        enqueueForAgent(currentGroup.id, currentSession.id, target.name, (sig) =>
          runAgentReply(
            currentGroup.id,
            currentSession.id,
            target.name,
            freeModeNextAction.targetMsgIndex,
            0,
            null,
            sig,
            { generation: freeModeNextAction.generation },
          ),
        );
      }
    } else if (freeModeNextAction.type === 'bid') {
      // Kick off lightweight bidding round asynchronously (sets phase='bidding' immediately!)
      startFreeModeBidding(currentGroup.id, currentSession.id, {
        expectedGen: freeModeNextAction.generation,
        targetMessageIndex: freeModeNextAction.targetMsgIndex,
        excludeAgentName: freeModeNextAction.excludeAgentName,
        isUserInitiated: false,
      });
    }
  }
}

function findMentionedMembers(text, members) {
  const mentioned = [];
  for (const m of members) {
    const escaped = m.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`@${escaped}(?=$|[\\s,，。.:：!！?？;；、)）\\]*\`"'”’])`, 'i');
    if (regex.test(text)) {
      mentioned.push(m);
    }
  }
  return mentioned;
}

const DM_CREATE_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'create_file',
  'save_file',
  'generate_image',
  'notebook_edit',
]);

const DM_EDIT_TOOLS = new Set([
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const FILE_PATH_PARAM_KEYS = new Set([
  'path',
  'targetfile',
  'filepath',
  'absolutepath',
  'file_path',
  'output_path',
  'destination',
  'image_path',
]);

function extractPathFromToolParams(params) {
  if (!params || typeof params !== 'object') return null;
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === 'string' && v.trim() && FILE_PATH_PARAM_KEYS.has(k.toLowerCase())) {
      return v.trim();
    }
  }
  return null;
}

function truncateInline(str, maxLen = 28) {
  const clean = String(str || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? clean.slice(0, maxLen - 1) + '…' : clean;
}

function shortTargetName(rawPath) {
  const s = String(rawPath || '').trim().replace(/^["']|["']$/g, '');
  if (!s) return '';
  const cleaned = s.replace(/[\\/]+$/, '');
  if (!cleaned) return s;
  const base = path.basename(cleaned);
  return truncateInline(base || cleaned, 28);
}

function getToolParam(params, keys) {
  if (!params || typeof params !== 'object') return '';
  for (const k of keys) {
    if (typeof params[k] === 'string' && params[k].trim()) {
      return params[k].trim();
    }
  }
  return '';
}

function describeToolActivity(rawToolName, params) {
  const name = String(rawToolName || '').trim().toLowerCase();
  if (!name) {
    return { active: '正在调用工具…', done: '工具执行完成，正在思考…' };
  }

  if (name === 'update_focus') {
    const focus = truncateInline(getToolParam(params, ['focus', 'Focus']), 36);
    const label = focus ? `正在${focus}` : '正在思考…';
    return { active: label, done: label };
  }

  if (
    name === 'read_file' ||
    name === 'view_file' ||
    name === 'view_file_outline' ||
    name === 'view_code_item'
  ) {
    const target = shortTargetName(
      getToolParam(params, ['Path', 'AbsolutePath', 'path', 'file_path', 'filePath', 'target_file']),
    );
    return {
      active: target ? `正在读取 ${target}` : '正在读取文件',
      done: target ? `已读取 ${target}，正在分析…` : '已读取文件，正在分析…',
    };
  }

  if (name === 'write_file' || name === 'write_to_file') {
    const target = shortTargetName(
      getToolParam(params, ['Path', 'TargetFile', 'path', 'file_path', 'filePath']),
    );
    return {
      active: target ? `正在写入 ${target}` : '正在写入文件',
      done: target ? `已写入 ${target}，正在继续…` : '已写入文件，正在继续…',
    };
  }

  if (
    name === 'edit_file' ||
    name === 'replace_file_content' ||
    name === 'multi_replace_file_content' ||
    name === 'sed_file' ||
    name === 'notebook_edit'
  ) {
    const target = shortTargetName(
      getToolParam(params, ['Path', 'TargetFile', 'path', 'file_path', 'filePath']),
    );
    return {
      active: target ? `正在编辑 ${target}` : '正在编辑文件',
      done: target ? `已编辑 ${target}，正在继续…` : '已编辑文件，正在继续…',
    };
  }

  if (name === 'list_dir' || name === 'ls') {
    const target = shortTargetName(
      getToolParam(params, ['DirectoryPath', 'Path', 'directory_path', 'path']),
    );
    return {
      active: target ? `正在查看目录 ${target}` : '正在查看目录',
      done: target ? `已查看目录 ${target}，正在分析…` : '已查看目录，正在分析…',
    };
  }

  if (name === 'find_by_name' || name === 'glob') {
    const pattern = truncateInline(
      getToolParam(params, ['Pattern', 'pattern', 'SearchDirectory', 'Path']),
      24,
    );
    return {
      active: pattern ? `正在查找文件 ${pattern}` : '正在查找文件',
      done: '已查找文件，正在分析…',
    };
  }

  if (name === 'grep_search' || name === 'grep' || name === 'codebase_search') {
    const q = truncateInline(getToolParam(params, ['Query', 'query', 'Pattern', 'pattern']), 24);
    return {
      active: q ? `正在搜索「${q}」` : '正在搜索代码',
      done: q ? `已搜索「${q}」，正在分析…` : '已搜索代码，正在分析…',
    };
  }

  if (name === 'run_command' || name === 'bash' || name === 'shell') {
    const summary = truncateInline(
      getToolParam(params, ['toolSummary', 'ToolSummary', 'description']),
      26,
    );
    if (summary) {
      return {
        active: `正在执行：${summary}`,
        done: `已执行「${summary}」，正在分析…`,
      };
    }
    const cmd = truncateInline(getToolParam(params, ['CommandLine', 'command', 'cmd']), 24);
    return {
      active: cmd ? `正在运行 ${cmd}` : '正在执行命令',
      done: '命令执行完成，正在分析结果…',
    };
  }

  if (name === 'command_status') {
    return { active: '正在查看命令输出', done: '已查看命令输出，正在分析…' };
  }
  if (name === 'send_command_input') {
    return { active: '正在向终端发送输入', done: '已发送输入，正在等待结果…' };
  }
  if (name === 'manage_task') {
    return { active: '正在查看后台任务', done: '已查看后台任务，正在继续…' };
  }
  if (name === 'notebook_execution') {
    return { active: '正在运行 Notebook', done: 'Notebook 执行完成，正在分析…' };
  }

  if (name === 'search_web' || name === 'web_search') {
    const q = truncateInline(getToolParam(params, ['query', 'Query']), 24);
    return {
      active: q ? `正在联网搜索「${q}」` : '正在联网搜索',
      done: q ? `已搜索「${q}」，正在整理…` : '联网搜索完成，正在整理…',
    };
  }

  if (name === 'read_url_content' || name === 'web_fetch') {
    const url = getToolParam(params, ['Url', 'url']);
    let host = '';
    try {
      if (url) host = new URL(url).hostname;
    } catch {
      host = truncateInline(url, 24);
    }
    return {
      active: host ? `正在读取网页 ${host}` : '正在读取网页',
      done: host ? `已读取 ${host}，正在分析…` : '已读取网页，正在分析…',
    };
  }

  if (name === 'browser_subagent' || name.startsWith('browser_') || name.includes('_browser_')) {
    const url = getToolParam(params, ['Url', 'url']);
    let host = '';
    try {
      if (url) host = new URL(url).hostname;
    } catch {
      host = truncateInline(url, 24);
    }
    return {
      active: host ? `正在浏览网页 ${host}` : '正在操作浏览器',
      done: '浏览器操作完成，正在分析…',
    };
  }

  if (name === 'generate_image') {
    const prompt = truncateInline(getToolParam(params, ['Prompt', 'prompt', 'ImageName']), 22);
    return {
      active: prompt ? `正在生成图片：${prompt}` : '正在生成图片',
      done: '图片已生成，正在整理回复…',
    };
  }

  if (name === 'invoke_subagent') {
    const role = truncateInline(getToolParam(params, ['Role', 'role', 'TypeName', 'type_name']), 24);
    return {
      active: role ? `正在委派子任务（${role}）` : '正在委派子任务',
      done: role ? `子任务（${role}）已完成，正在汇总…` : '子任务已完成，正在汇总…',
    };
  }

  if (name === 'run_workflow') {
    const desc = truncateInline(getToolParam(params, ['Description', 'description']), 24);
    return {
      active: desc ? `正在执行工作流：${desc}` : '正在执行工作流',
      done: '工作流执行完成，正在汇总…',
    };
  }

  if (name === 'call_mcp_tool') {
    const tName = truncateInline(getToolParam(params, ['ToolName', 'tool_name', 'name']), 24);
    return {
      active: tName ? `正在调用 ${tName}` : '正在调用 MCP 工具',
      done: tName ? `已调用 ${tName}，正在分析…` : '已调用工具，正在分析…',
    };
  }

  if (name === 'read_resource' || name === 'list_resources') {
    return { active: '正在读取外部资源', done: '已读取资源，正在分析…' };
  }

  if (name === 'wait' || name === 'wait_5_seconds') {
    return { active: '正在等待任务完成…', done: '等待结束，正在继续…' };
  }

  const label = truncateInline(rawToolName, 24);
  return {
    active: `正在调用 ${label}`,
    done: `已调用 ${label}，正在分析…`,
  };
}

function extractActivityFromStreamEvent(obj) {
  if (!obj || typeof obj !== 'object') return null;

  if (obj.event === 'init') {
    return { status: '正在思考…', phase: 'thinking' };
  }

  if (obj.event === 'step_update' && obj.step_update) {
    const su = obj.step_update;
    const stepType = String(su.step_type || '').toLowerCase();
    const stepState = String(su.state || '').toUpperCase();

    if (stepType === 'user_input') {
      return { status: '正在理解消息并思考…', phase: 'thinking' };
    }

    if (stepType === 'thinking' || stepType === 'thought' || stepType === 'reasoning') {
      return { status: '正在深度思考…', phase: 'thinking' };
    }

    if (stepType === 'tool') {
      const toolName = su.tool_name || su.tool_info?.name || '';
      const params = su.tool_info?.parameters || su.parameters || null;
      const desc = describeToolActivity(toolName, params);
      if (stepState === 'DONE' || stepState === 'COMPLETED') {
        return { status: desc.done, phase: 'thinking' };
      }
      return { status: desc.active, phase: 'tool' };
    }

    if (stepType === 'agent_response') {
      if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
        return { status: '正在撰写回复…', phase: 'writing' };
      }
      if (stepState === 'ACTIVE' || stepState === 'RUNNING') {
        return { status: '正在思考…', phase: 'thinking' };
      }
      if (stepState === 'DONE') {
        return { status: '正在准备下一步…', phase: 'thinking' };
      }
    }

    if (stepType === 'subagent' || stepType === 'workflow') {
      return { status: '正在执行子任务…', phase: 'tool' };
    }
  }

  if (obj.event === 'result') {
    return { status: '正在整理回复…', phase: 'writing' };
  }

  return null;
}

function parseActivityFromStreamLine(rawLine) {
  const line = String(rawLine || '').trim();
  if (!line.startsWith('{') || !line.endsWith('}')) return null;
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  return extractActivityFromStreamEvent(obj);
}

function parseAgyStreamJsonOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed) return null;

  let conversationId = null;
  let responseText = null;
  let deltaText = '';
  let errorMsg = null;
  let status = null;
  const createdPaths = [];
  const editedPaths = [];
  let sawNdjson = false;

  const lines = trimmed.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.event) {
      sawNdjson = true;
    }
    if (obj.conversation_id) {
      conversationId = obj.conversation_id;
    }
    if (obj.event === 'step_update' && obj.step_update) {
      const su = obj.step_update;
      if (su.conversation_id) conversationId = su.conversation_id;
      if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
        deltaText += su.text_delta;
      }
      if (su.step_type === 'tool' && su.state === 'DONE') {
        const toolName = String(su.tool_name || su.tool_info?.name || '').toLowerCase();
        const filePath = extractPathFromToolParams(su.tool_info?.parameters);
        if (filePath) {
          if (DM_CREATE_TOOLS.has(toolName)) {
            createdPaths.push({ filePath, toolName });
          } else if (DM_EDIT_TOOLS.has(toolName)) {
            editedPaths.push({ filePath, toolName });
          }
        }
      }
    } else if (obj.event === 'result' && obj.result) {
      const r = obj.result;
      if (r.conversation_id) conversationId = r.conversation_id;
      if (typeof r.response === 'string') responseText = r.response;
      if (r.status) status = r.status;
      if (r.error || r.message) errorMsg = r.error || r.message;
    } else if (typeof obj.response === 'string' && !sawNdjson) {
      responseText = obj.response;
      if (obj.error || obj.message) errorMsg = obj.error || obj.message;
    }
  }

  if (responseText === null && deltaText) {
    responseText = deltaText;
  }

  return {
    conversation_id: conversationId,
    response: responseText,
    status,
    error: errorMsg,
    createdPaths,
    editedPaths,
  };
}

function extractFileLinksFromResponse(responseText) {
  const paths = [];
  if (!responseText) return paths;
  const regex = /file:\/\/\/([^\s)\]"'<>]+)/gi;
  let m;
  while ((m = regex.exec(responseText)) !== null) {
    let raw = m[1];
    try {
      raw = decodeURIComponent(raw);
    } catch {
      // keep raw
    }
    raw = raw.replace(/#L\d+(?:-L?\d+)?$/i, '');
    if (/^[A-Za-z]:\//.test(raw)) {
      paths.push(raw.replace(/\//g, path.sep));
    } else if (process.platform !== 'win32') {
      paths.push('/' + raw);
    }
  }
  return paths;
}

function snapshotGenericDirMtimes(dirPath) {
  const map = new Map();
  if (!dirPath || !fs.existsSync(dirPath)) return map;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(dirPath, entry.name);
      const stat = fs.statSync(fullPath);
      map.set(fullPath, stat.mtimeMs);
    }
  } catch {
    // ignore
  }
  return map;
}

function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function upsertDmSessionFile(session, { filePath, uploader, toolName = 'write_file' }) {
  if (!filePath) return null;
  let resolved;
  try {
    resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) return null;
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;

    const name = path.basename(resolved);
    let summary = '';
    if (isTextFile(name)) {
      try {
        const raw = fs.readFileSync(resolved, 'utf8');
        const { meta, body } = parseFrontmatter(raw);
        summary =
          (meta.summary || meta.description || '').trim() || extractAutoSummary(name, body);
      } catch {
        summary = '文本文件';
      }
    } else {
      summary = extractAutoSummary(name, '');
    }

    const now = Date.now();
    const key = normalizePathKey(resolved);
    if (!Array.isArray(session.files)) session.files = [];
    const existing = session.files.find((f) => f.path && normalizePathKey(f.path) === key);
    if (existing) {
      existing.name = name;
      existing.path = resolved;
      existing.summary = summary;
      existing.uploader = uploader;
      existing.size = stat.size;
      existing.updatedAt = now;
      existing.uploadedAt = now;
      existing.toolName = toolName;
      return existing;
    }

    const record = {
      id: `df_${now}_${Math.random().toString(36).slice(2, 7)}`,
      name,
      path: resolved,
      summary,
      uploader,
      size: stat.size,
      createdAt: now,
      updatedAt: now,
      uploadedAt: now,
      toolName,
    };
    session.files.unshift(record);
    return record;
  } catch {
    return null;
  }
}

function saveUploadedDmFile(dmId, session, { name, buffer, summary, uploader = '我' }) {
  const dir = getDmSessionFilesDir(dmId, session.id);
  const safeName = sanitizeFileName(name, '.bin');
  const fullPath = path.join(dir, safeName);
  fs.writeFileSync(fullPath, buffer);
  const rec = upsertDmSessionFile(session, {
    filePath: fullPath,
    uploader,
    toolName: 'user_upload',
  });
  if (rec && summary && String(summary).trim()) {
    rec.summary = String(summary).trim();
  }
  return rec;
}

function buildDmPrompt(dm, session, userText, includeFallbackSystemPrompt, agentDef) {
  // Standalone DM & all subsequent turns: NEVER inject any group chat rules!
  if (session.conversationId) {
    const currentWs = (session.workspaceDir || '').trim();
    const seenWs = (session.seenWorkspaceDir || '').trim();
    if (currentWs !== seenWs) {
      const wsNotice = currentWs
        ? `【当前会话工作区已变更为：${currentWs}】`
        : `【当前会话工作区已恢复默认：${process.cwd()}】`;
      return `${wsNotice}\n\n${userText}`;
    }
    return userText;
  }

  const lines = [];
  if (includeFallbackSystemPrompt && agentDef?.body) {
    lines.push(`以下是你的角色设定，请严格遵守：\n${agentDef.body}\n---`);
  }

  if (session.seededForkTranscript && session.seededForkTranscript.trim()) {
    const srcTitle = session.forkedFromTitle || '原会话';
    if (session.seededAnnouncement && session.seededAnnouncement.trim()) {
      const srcName = session.sourceGroupName || '群聊';
      lines.push(
        `【群公告 / 项目级 AGENTS.md（来自群聊「${srcName}」）】\n${session.seededAnnouncement.trim()}\n---`,
      );
    }
    if (session.seededGroupTranscript && session.seededGroupTranscript.trim()) {
      const srcName = session.sourceGroupName || '群聊';
      lines.push(
        `【原群聊历史聊天记录（来自群聊「${srcName}」，供参考）】\n${session.seededGroupTranscript.trim()}\n---`,
      );
    }
    lines.push(
      `【分叉前的历史对话记录（来自会话「${srcTitle}」，请在此基础上无缝继续）】\n${session.seededForkTranscript.trim()}\n---`,
    );
    if (session.seededGroupFilesNote && session.seededGroupFilesNote.trim()) {
      lines.push(`${session.seededGroupFilesNote.trim()}\n---`);
    }
    lines.push(`以下是用户在分叉点之后发送的新消息：\n\n${userText}`);
    return lines.join('\n\n');
  }

  if (session.mode === 'from_group') {
    const srcName = session.sourceGroupName || '群聊';
    if (session.seededAnnouncement && session.seededAnnouncement.trim()) {
      lines.push(
        `【群公告 / 项目级 AGENTS.md（来自群聊「${srcName}」）】\n${session.seededAnnouncement.trim()}\n---`,
      );
    }
    if (session.seededGroupTranscript && session.seededGroupTranscript.trim()) {
      lines.push(
        `【群聊历史聊天记录（来自群聊「${srcName}」，供本次私聊参考）】\n${session.seededGroupTranscript.trim()}\n---`,
      );
    }
    if (session.seededGroupFilesNote && session.seededGroupFilesNote.trim()) {
      lines.push(`${session.seededGroupFilesNote.trim()}\n---`);
    }
    lines.push(
      `现在用户从群聊「${srcName}」进入与你的一对一私聊，以下是用户发送的消息：\n\n${userText}`,
    );
    return lines.join('\n\n');
  }

  // Standalone DM: completely clean, no group rules, no group context
  if (lines.length === 0) {
    return userText;
  }
  lines.push(userText);
  return lines.join('\n\n');
}

async function runDmReply(dmId, sessionId, userText, signal = null) {
  const dm = (state.dms || []).find((d) => d.id === dmId);
  if (!dm) return;
  const session = (dm.sessions || []).find((s) => s.id === sessionId);
  if (!session) return;

  const codexBin = resolveCodexBinary();
  const sessionFilesDir = getDmSessionFilesDir(dmId, sessionId);
  const effectiveWorkspaceDir =
    session.workspaceDir && fs.existsSync(session.workspaceDir) ? session.workspaceDir : '';
  const beforeMtimes = snapshotGenericDirMtimes(sessionFilesDir);
  const turnStartMs = Date.now();
  const availableMap = new Map(scanCustomAgents().map((a) => [a.name, a]));
  const agentDef = availableMap.get(dm.agentName);

  const extraDirs = [sessionFilesDir];
  if (effectiveWorkspaceDir) {
    extraDirs.push(effectiveWorkspaceDir);
  }
  if (session.mode === 'from_group' && session.sourceGroupId) {
    const groupDir = getGroupFilesDir(session.sourceGroupId);
    if (fs.existsSync(groupDir)) {
      extraDirs.push(groupDir);
    }
  }

  let dmProgressPushedCount = 0;
  const pushDmProgressMessage = (rawProgressText) => {
    const d = (state.dms || []).find((x) => x.id === dmId);
    const s = d?.sessions?.find((x) => x.id === sessionId);
    if (!d || !s) return;
    const segs = parseOrderedReplySegments(rawProgressText, sessionFilesDir, effectiveWorkspaceDir);
    const nowTs = Date.now();
    let added = 0;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (seg.type === 'text' && seg.text.trim()) {
        s.messages.push({
          id: `m_${nowTs + i}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'agent',
          sender: d.agentName,
          avatarText: d.avatarText,
          avatarColor: d.avatarColor,
          text: seg.text,
          isProgress: true,
          images: [],
          attachments: [],
          timestamp: nowTs + i,
          error: false,
        });
        added++;
      }
    }
    if (added > 0) {
      dmProgressPushedCount += added;
      s.updatedAt = nowTs;
      d.updatedAt = nowTs;
      if (state.activeChatType !== 'dm' || state.activeDmId !== d.id) {
        d.unreadCount = (d.unreadCount || 0) + added;
      }
      saveState();
    }
  };

  const tryRun = async () => {
    const prompt = buildDmPrompt(dm, session, userText, false, agentDef);
    return runCodexAppServerTurn({
      codexBin,
      prompt,
      cwd: effectiveWorkspaceDir || '',
      addDirs: extraDirs,
      developerInstructions: agentDef?.body || '',
      conversationId: session.conversationId || null,
      model: session.model || agentDef?.defaultModel || '',
      effort: session.effort || agentDef?.defaultEffort || '',
      signal,
      isUnrestricted: () => Boolean((state.dms || []).find((x) => x.id === dmId)?.unrestrictedMode),
      onActivity: (act) => {
        if (act?.status) {
          setDmSessionActivity(dmId, sessionId, act.status, act.phase);
        }
      },
      onProgressMessage: pushDmProgressMessage,
      onPermissionRequest: ({ toolCall, options }) => {
        const { promise } = registerPermissionRequest({
          scope: 'dm',
          dmId,
          sessionId,
          agentName: dm.agentName,
          toolCall,
          options,
          signal,
        });
        return promise;
      },
    });
  };

  const circuit = checkCircuitBreaker(dm.agentName, session.model);
  let res = null;
  let circuitBlocked = false;
  if (signal && signal.aborted) {
    res = { code: -1, timedOut: false, aborted: true, stdout: '', stderr: '已手动终止' };
  } else if (circuit.open) {
    circuitBlocked = true;
  } else {
    res = await tryRun();
  }

  const currentDm = (state.dms || []).find((d) => d.id === dmId);
  if (!currentDm) return;
  const currentSession = (currentDm.sessions || []).find((s) => s.id === sessionId);
  if (!currentSession) return;

  const parsed = res && res.code === 0 ? res : null;
  const now = Date.now();
  const abortedByUser = Boolean(res?.aborted);
  const hasDmAskQuestion = Boolean(parsed?.askQuestion?.questions?.length > 0);
  const turnSucceeded = Boolean(
    !circuitBlocked &&
      !abortedByUser &&
      res &&
      res.code === 0 &&
      parsed &&
      (typeof parsed.response === 'string' || hasDmAskQuestion),
  );

  if (turnSucceeded) {
    recordAgentSuccess(currentDm.agentName, currentSession.model);
    if (parsed.conversation_id) {
      currentSession.conversationId = parsed.conversation_id;
    }
    currentSession.seenWorkspaceDir = effectiveWorkspaceDir;

    if (hasDmAskQuestion) {
      const questionnaire = buildQuestionnairePayload(
        parsed.askQuestion.questions,
        parsed.textBeforeAsk || '',
        currentDm.agentName,
        true,
      );
      currentSession.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'agent',
        sender: currentDm.agentName,
        avatarText: currentDm.avatarText,
        avatarColor: currentDm.avatarColor,
        text: (parsed.textBeforeAsk || '').trim(),
        questionnaire,
        images: [],
        attachments: [],
        timestamp: now,
        error: false,
      });
      sendDesktopNotification({
        kind: 'awaiting',
        title: `待你填写问卷 · ${currentDm.agentName}`,
        body: `${currentDm.agentName} 发起了「${questionnaire.title}」，点击进入填写`,
      });
    } else {
    const turnCreatedFiles = [];
    const seenKeys = new Set();
    const recordTurnFile = (fp, toolName) => {
      const rec = upsertDmSessionFile(currentSession, {
        filePath: fp,
        uploader: currentDm.agentName,
        toolName,
      });
      if (rec) {
        const key = normalizePathKey(rec.path);
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          turnCreatedFiles.push(rec);
        }
      }
    };

    // 1. Files explicitly created via file-writing tools in stream-json events
    for (const item of parsed.createdPaths || []) {
      recordTurnFile(item.filePath, item.toolName);
    }

    // 2. Refresh metadata if agent edited a file already tracked in this session
    const existingKeys = new Set(
      (currentSession.files || []).filter((f) => f.path).map((f) => normalizePathKey(f.path)),
    );
    for (const item of parsed.editedPaths || []) {
      try {
        const key = normalizePathKey(item.filePath);
        if (existingKeys.has(key)) {
          recordTurnFile(item.filePath, item.toolName);
        }
      } catch {
        // ignore
      }
    }

    // 3. Any files newly created inside sessionFilesDir (e.g. via run_command)
    const afterMtimes = snapshotGenericDirMtimes(sessionFilesDir);
    for (const [fp, mtime] of afterMtimes.entries()) {
      const prev = beforeMtimes.get(fp);
      if (prev === undefined || prev !== mtime) {
        recordTurnFile(fp, 'disk');
      }
    }

    // 4. Any local file:/// links mentioned in response created/modified AFTER turn started
    for (const fp of extractFileLinksFromResponse(parsed.fullResponse || parsed.response)) {
      try {
        const resolved = path.resolve(fp);
        if (fs.existsSync(resolved)) {
          const st = fs.statSync(resolved);
          const prevMtime = beforeMtimes.get(resolved);
          const modifiedDuringTurn =
            prevMtime !== undefined ? st.mtimeMs !== prevMtime : st.mtimeMs >= turnStartMs;
          if (st.isFile() && modifiedDuringTurn) {
            recordTurnFile(resolved, 'link');
          }
        }
      } catch {
        // ignore
      }
    }

    const rawSegments = parseOrderedReplySegments(
      parsed.response,
      sessionFilesDir,
      effectiveWorkspaceDir,
    );
    const dmOrderedSegments = [];
    const emittedDmImageKeys = new Set();

    for (const seg of rawSegments) {
      if (seg.type === 'text') {
        dmOrderedSegments.push(seg);
      } else if (seg.type === 'image') {
        const rec = upsertDmSessionFile(currentSession, {
          filePath: seg.resolvedPath,
          uploader: currentDm.agentName,
          toolName: 'send_image',
        });
        if (rec) {
          if (seg.summary) rec.summary = seg.summary;
          emittedDmImageKeys.add(normalizePathKey(rec.path));
          dmOrderedSegments.push({ type: 'image', file: rec });
        }
      }
    }

    const extraDmImages = [];
    const nonImageAttachments = [];
    for (const f of turnCreatedFiles) {
      if (isImageFile(f.name)) {
        const k = normalizePathKey(f.path);
        if (!emittedDmImageKeys.has(k)) {
          emittedDmImageKeys.add(k);
          extraDmImages.push({ type: 'image', file: f });
        }
      } else {
        nonImageAttachments.push({
          id: f.id,
          name: f.name,
          summary: f.summary,
          size: f.size,
          uploader: f.uploader,
        });
      }
    }

    const finalDmSegments = [...extraDmImages, ...dmOrderedSegments];
    if (finalDmSegments.length === 0) {
      if (parsed.response.trim()) {
        finalDmSegments.push({ type: 'text', text: parsed.response.trim() });
      } else if (dmProgressPushedCount === 0 && nonImageAttachments.length === 0) {
        finalDmSegments.push({ type: 'text', text: '（无文本回复）' });
      }
    }
    let lastDmTextIdx = -1;
    for (let i = finalDmSegments.length - 1; i >= 0; i--) {
      if (finalDmSegments[i].type === 'text') {
        lastDmTextIdx = i;
        break;
      }
    }
    if (nonImageAttachments.length > 0 && lastDmTextIdx === -1) {
      finalDmSegments.push({
        type: 'text',
        text: `已创建文件（${nonImageAttachments.map((a) => a.name).join('、')}）。`,
      });
      lastDmTextIdx = finalDmSegments.length - 1;
    }

    for (let idx = 0; idx < finalDmSegments.length; idx++) {
      const seg = finalDmSegments[idx];
      if (seg.type === 'image') {
        const f = seg.file;
        currentSession.messages.push({
          id: `m_${now + idx}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'agent',
          sender: currentDm.agentName,
          avatarText: currentDm.avatarText,
          avatarColor: currentDm.avatarColor,
          text: '',
          images: [
            {
              id: f.id,
              name: f.name,
              summary: f.summary,
              size: f.size,
              uploader: f.uploader,
            },
          ],
          attachments: [],
          timestamp: now + idx,
          error: false,
        });
      } else {
        currentSession.messages.push({
          id: `m_${now + idx}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'agent',
          sender: currentDm.agentName,
          avatarText: currentDm.avatarText,
          avatarColor: currentDm.avatarColor,
          text: seg.text,
          images: [],
          attachments: idx === lastDmTextIdx ? nonImageAttachments : [],
          timestamp: now + idx,
          error: false,
        });
      }
    }
    const dmSnippet =
      finalDmSegments
        .filter((s) => s.type === 'text')
        .map((s) => s.text)
        .join(' ')
        .trim() ||
      (nonImageAttachments.length > 0
        ? `已创建文件：${nonImageAttachments.map((a) => a.name).join('、')}`
        : '已完成回复');
    sendDesktopNotification({
      kind: 'done',
      title: `私聊 · ${currentDm.agentName}`,
      body: dmSnippet,
    });
    }
  } else if (abortedByUser) {
    currentSession.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'system',
      sender: 'system',
      text: `已终止 ${currentDm.agentName} 的当前工作`,
      timestamp: now,
    });
  } else if (circuitBlocked) {
    const waitSec = Math.max(1, Math.ceil(circuit.remainingMs / 1000));
    currentSession.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'agent',
      sender: currentDm.agentName,
      avatarText: currentDm.avatarText,
      avatarColor: currentDm.avatarColor,
      text: `[已熔断] 连续失败 ${circuit.consecutiveFailures} 次，暂停调用，请在 ${waitSec} 秒后重试（或切换模型后立即重试）`,
      timestamp: now,
      error: true,
    });
  } else {
    const cb = recordAgentFailure(currentDm.agentName, currentSession.model);
    const errMsg =
      (parsed && parsed.error) ||
      (res?.stderr || '').trim() ||
      (res?.stdout || '').trim() ||
      `codex 进程退出，错误码 ${res?.code}`;
    const cbNote = cb.opened
      ? `\n（已连续失败 ${cb.consecutiveFailures} 次，已触发熔断冷却 ${Math.round(cb.cooldownMs / 1000)} 秒）`
      : '';
    currentSession.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'agent',
      sender: currentDm.agentName,
      avatarText: currentDm.avatarText,
      avatarColor: currentDm.avatarColor,
      text: `[调用失败] ${errMsg}${cbNote}`,
      timestamp: now,
      error: true,
    });
    sendDesktopNotification({
      kind: 'error',
      title: `私聊 · ${currentDm.agentName} 执行异常`,
      body: errMsg,
    });
  }

  currentSession.updatedAt = now;
  currentDm.updatedAt = now;
  if (state.activeChatType !== 'dm' || state.activeDmId !== currentDm.id) {
    currentDm.unreadCount = (currentDm.unreadCount || 0) + 1;
  }
  saveState();
}

function readFileForPreview(record) {
  if (!record || !record.path || !fs.existsSync(record.path)) {
    throw new Error('文件不存在或已被删除。');
  }

  const ext = path.extname(record.name).toLowerCase();
  const stat = fs.statSync(record.path);
  const result = {
    id: record.id,
    name: record.name,
    summary: record.summary,
    uploader: record.uploader,
    size: stat.size,
    path: record.path,
    uploadedAt: record.uploadedAt || record.updatedAt || record.createdAt,
    kind: 'binary',
    text: null,
    imageDataUrl: null,
  };

  if (IMAGE_MIME_BY_EXT[ext]) {
    const buf = fs.readFileSync(record.path);
    if (buf.length <= MAX_UPLOAD_BYTES) {
      result.kind = 'image';
      result.imageDataUrl = `data:${IMAGE_MIME_BY_EXT[ext]};base64,${buf.toString('base64')}`;
    }
  } else if (isTextFile(record.name)) {
    result.kind = 'text';
    const raw = fs.readFileSync(record.path, 'utf8');
    result.text =
      raw.length > 200000 ? raw.slice(0, 200000) + '\n\n...(内容过长，已截断预览)' : raw;
  }
  return result;
}

function summarizeGroup(g) {
  const activeSession = getGroupSession(g);
  const sortedSessions = [...(g.sessions || [])].sort(
    (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
  );
  const latestSession = sortedSessions[0] || activeSession;
  const lastMsg = latestSession?.messages?.[latestSession.messages.length - 1];
  let preview = '';
  if (lastMsg) {
    const hasImages = Array.isArray(lastMsg.images) && lastMsg.images.length > 0;
    if (lastMsg.role === 'system') {
      preview = lastMsg.text;
    } else if (lastMsg.role === 'user') {
      const body =
        hasImages && !lastMsg.text
          ? '[图片]'
          : Array.isArray(lastMsg.attachments) && lastMsg.attachments.length > 0 && !lastMsg.text
            ? `[文件] ${lastMsg.attachments[0].name}`
            : lastMsg.text;
      preview = `我: ${body}`;
    } else {
      const body = lastMsg.questionnaire
        ? `[${lastMsg.questionnaire.sourceLabel || '群问卷'}] ${lastMsg.questionnaire.title}`
        : hasImages && !lastMsg.text
          ? '[图片]'
          : lastMsg.text;
      preview = `${lastMsg.sender}: ${body}`;
    }
  }
  const pending = getGroupPendingAgents(g.id);
  const pendingActivities = getGroupPendingActivities(g.id);
  return {
    type: 'group',
    id: g.id,
    name: g.name,
    memberCount: g.members.length,
    sessionCount: (g.sessions || []).length,
    updatedAt: g.updatedAt || g.createdAt,
    unreadCount: g.unreadCount || 0,
    lastPreview: preview.replace(/\s+/g, ' ').slice(0, 60),
    pendingAgents: pending,
    pendingActivities,
    avatars: [
      { name: '', avatarText: '我', avatarColor: '#07c160' },
      ...g.members.slice(0, 8).map((m) => ({
        name: m.name,
        ...applyAvatarOverride(m.name, m.avatarText, m.avatarColor),
      })),
    ],
  };
}

function summarizeDm(d) {
  const activeSession = getDmSession(d);
  // Pick the most recent message across active session (or latest session)
  const sortedSessions = [...(d.sessions || [])].sort(
    (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
  );
  const latestSession = sortedSessions[0] || activeSession;
  const lastMsg = latestSession?.messages?.[latestSession.messages.length - 1];
  let preview = '';
  if (lastMsg) {
    const hasImages = Array.isArray(lastMsg.images) && lastMsg.images.length > 0;
    const hasAttachments = Array.isArray(lastMsg.attachments) && lastMsg.attachments.length > 0;
    if (lastMsg.role === 'system') {
      preview = lastMsg.text;
    } else if (lastMsg.role === 'user') {
      const body =
        lastMsg.text ||
        (hasImages
          ? '[图片]'
          : hasAttachments
            ? `[文件] ${lastMsg.attachments[0].name}`
            : '');
      preview = `我: ${body}`;
    } else {
      preview = lastMsg.questionnaire
        ? `[${lastMsg.questionnaire.sourceLabel || '确认问卷'}] ${lastMsg.questionnaire.title}`
        : hasImages && !lastMsg.text
          ? '[图片]'
          : lastMsg.text;
    }
  }
  return {
    type: 'dm',
    id: d.id,
    agentName: d.agentName,
    name: d.agentName,
    ...applyAvatarOverride(d.agentName, d.avatarText, d.avatarColor),
    updatedAt: d.updatedAt || d.createdAt,
    unreadCount: d.unreadCount || 0,
    lastPreview: preview.replace(/\s+/g, ' ').slice(0, 60),
    isPending: isDmPending(d.id),
    pendingActivity: getDmPendingActivity(d.id),
    sessionCount: (d.sessions || []).length,
  };
}

function getPublicState() {
  if (!Array.isArray(state.dms)) state.dms = [];
  if (!state.agentAvatars || typeof state.agentAvatars !== 'object') state.agentAvatars = {};
  const activeGroup = getGroup();
  const activeDmObj = state.activeChatType === 'dm' ? getDm() : null;
  if (state.activeChatType === 'dm' && !activeDmObj) {
    state.activeChatType = 'group';
  }
  const activeChatType = state.activeChatType === 'dm' && activeDmObj ? 'dm' : 'group';

  const scannedAgents = scanCustomAgents();
  const scannedMap = new Map(scannedAgents.map((a) => [a.name, a]));
  const availableAgents = scannedAgents.map((a) => ({
    name: a.name,
    description: a.description,
    ...applyAvatarOverride(a.name, a.avatarText, a.avatarColor),
    source: a.source,
    filePath: a.filePath || '',
    inGroup: activeGroup.members.some((m) => m.name === a.name),
    isFriend: state.dms.some((d) => d.agentName === a.name),
  }));

  const sortedGroups = [...state.groups]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map(summarizeGroup);

  const sortedDms = [...state.dms]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map(summarizeDm);

  const chatList = [...sortedGroups, ...sortedDms].sort(
    (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0),
  );

  // Filter out files deleted externally from disk
  const validFiles = (activeGroup.files || []).filter((f) => f.path && fs.existsSync(f.path));

  let activeDmPublic = null;
  if (activeDmObj) {
    const activeSession = getDmSession(activeDmObj);
    const validSessionFiles = (activeSession.files || []).filter(
      (f) => f.path && fs.existsSync(f.path),
    );
    const sortedSessions = [...(activeDmObj.sessions || [])]
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((s) => ({
        id: s.id,
        title: s.title || '新对话',
        mode: s.mode || 'standalone',
        workspaceDir: s.workspaceDir || '',
        model: s.model || '',
        effort: s.effort || '',
        sourceGroupName: s.sourceGroupName || '',
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        messageCount: (s.messages || []).filter((m) => m.role !== 'system').length,
        fileCount: (s.files || []).filter((f) => f.path && fs.existsSync(f.path)).length,
        isPending: isDmSessionPending(activeDmObj.id, s.id),
        pendingActivity: getDmSessionPendingActivity(activeDmObj.id, s.id),
      }));

    activeDmPublic = {
      id: activeDmObj.id,
      agentName: activeDmObj.agentName,
      description: activeDmObj.description || '',
      ...applyAvatarOverride(activeDmObj.agentName, activeDmObj.avatarText, activeDmObj.avatarColor),
      source: activeDmObj.source || 'global',
      unrestrictedMode: Boolean(activeDmObj.unrestrictedMode),
      filePath: scannedMap.get(activeDmObj.agentName)?.filePath || '',
      activeSessionId: activeSession.id,
      sessions: sortedSessions,
      activeSession: {
        id: activeSession.id,
        title: activeSession.title || '新对话',
        mode: activeSession.mode || 'standalone',
        workspaceDir: activeSession.workspaceDir || '',
        model: activeSession.model || '',
        effort: activeSession.effort || '',
        sourceGroupId: activeSession.sourceGroupId || null,
        sourceGroupName: activeSession.sourceGroupName || '',
        hasSeededAnnouncement: Boolean(
          activeSession.seededAnnouncement && activeSession.seededAnnouncement.trim(),
        ),
        hasSeededHistory: Boolean(
          activeSession.seededGroupTranscript && activeSession.seededGroupTranscript.trim(),
        ),
        messages: (activeSession.messages || []).slice(-200),
        files: validSessionFiles.map((f) => ({
          id: f.id,
          name: f.name,
          path: f.path,
          summary: f.summary,
          uploader: f.uploader,
          size: f.size,
          createdAt: f.createdAt,
          updatedAt: f.updatedAt || f.uploadedAt || f.createdAt,
        })),
        isPending: isDmSessionPending(activeDmObj.id, activeSession.id),
        pendingActivity: getDmSessionPendingActivity(activeDmObj.id, activeSession.id),
        pendingPermissions: getPendingPermissionsForDmSession(activeDmObj.id, activeSession.id),
      },
    };
  }

  const activeGroupSession = getGroupSession(activeGroup);
  const sortedGroupSessions = [...(activeGroup.sessions || [])]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .map((s) => ({
      id: s.id,
      title: s.title || '默认会话',
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: (s.messages || []).filter((m) => m.role !== 'system').length,
      pendingAgents: Array.from(getPendingSet(activeGroup.id, s.id)),
      pendingActivities: getGroupSessionPendingActivities(activeGroup.id, s.id),
    }));

  return {
    activeChatType,
    activeChatId: activeChatType === 'dm' ? activeDmObj.id : activeGroup.id,
    activeGroupId: activeGroup.id,
    activeDmId: activeDmObj ? activeDmObj.id : state.activeDmId || null,
    defaultUnrestrictedMode: Boolean(state.defaultUnrestrictedMode),
    notificationsEnabled: state.notificationsEnabled !== false,
    chatList,
    groups: sortedGroups,
    activeGroup: {
      id: activeGroup.id,
      name: activeGroup.name,
      workspaceDir: activeGroup.workspaceDir || '',
      unrestrictedMode: Boolean(activeGroup.unrestrictedMode),
      freeMode: Boolean(activeGroup.freeMode),
      freeModeMaxRounds: getGroupFreeModeMaxRounds(activeGroup),
      freeModeStatus: serializeFreeModeStatus(activeGroup.id, activeGroupSession.id),
      announcement: activeGroup.announcement || '',
      activeSessionId: activeGroupSession.id,
      sessions: sortedGroupSessions,
      members: activeGroup.members.map((m) => ({
        name: m.name,
        description: m.description,
        ...applyAvatarOverride(m.name, m.avatarText, m.avatarColor),
        source: m.source,
        filePath: scannedMap.get(m.name)?.filePath || '',
        isAdmin: Boolean(m.isAdmin),
        model: m.model || '',
        effort: m.effort || '',
      })),
      messages: (activeGroupSession.messages || []).slice(-200),
      files: validFiles.map((f) => ({
        id: f.id,
        name: f.name,
        path: f.path,
        summary: f.summary,
        uploader: f.uploader,
        size: f.size,
        uploadedAt: f.uploadedAt,
      })),
      pendingAgents: Array.from(getPendingSet(activeGroup.id, activeGroupSession.id)),
      pendingActivities: getGroupSessionPendingActivities(activeGroup.id, activeGroupSession.id),
      pendingPermissions: getPendingPermissionsForGroupSession(activeGroup.id, activeGroupSession.id),
    },
    activeDm: activeDmPublic,
    hasAnyPending: hasAnyPending(),
    availableAgents,
    agentAvatars: getPublicAgentAvatars(),
    agentModels: state.agentModels || {},
    availableModels: Array.isArray(cachedModels) ? cachedModels : [],
    modelsUpdatedAt: cachedModelsAt || 0,
    avatarColors: AVATAR_COLORS,
    agentsDir: path.join(getCodexHome(), 'agents'),
    defaultWorkspaceDir: process.cwd(),
  };
}

function readAppHtml() {
  if (process.env.GROUP_CHAT_APP_HTML) {
    return fs.readFileSync(process.env.GROUP_CHAT_APP_HTML, 'utf8');
  }
  const direct = path.join(__dirname, 'ui', 'dist', 'app.html');
  if (fs.existsSync(direct)) {
    return fs.readFileSync(direct, 'utf8');
  }
  return fs.readFileSync(path.join(__dirname, '..', 'ui', 'dist', 'app.html'), 'utf8');
}

const server = new Server(
  {
    name: 'agent-group-chat',
    version: '0.4.0',
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  },
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Agent Group Chat UI',
      description: 'WeChat-style multi-group chat interface with shared group files for custom agents.',
      mimeType: APP_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource: ${request.params.uri}`);
  }
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: readAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'open_group_chat',
      title: 'Agent Group Chat',
      description: 'Open the WeChat-style group chat panel for inviting and chatting with custom agents.',
      inputSchema: { type: 'object', properties: {} },
      _meta: {
        ui: { resourceUri: APP_URI },
        'openai/ui': {
          entrypoints: [
            { type: 'global', title: 'Agent Group' },
            { type: 'thread', title: 'Agent Group' },
          ],
        },
      },
    },
    {
      name: 'gc_get_state',
      title: 'Get group chat state',
      description: 'Internal app tool to fetch all groups, active group messages, group files, pending replies, and available custom agents.',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_create_group',
      title: 'Create group chat',
      description: 'Internal app tool to create a new group chat.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          workspaceDir: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_rename_group',
      title: 'Rename group chat',
      description: 'Internal app tool to rename an existing group chat.',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          name: { type: 'string' },
        },
        required: ['name'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_select_group',
      title: 'Select active group chat',
      description: 'Internal app tool to switch the active group chat.',
      inputSchema: {
        type: 'object',
        properties: { groupId: { type: 'string' } },
        required: ['groupId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_delete_group',
      title: 'Delete group chat',
      description: 'Internal app tool to delete a group chat.',
      inputSchema: {
        type: 'object',
        properties: { groupId: { type: 'string' } },
        required: ['groupId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_invite_agent',
      title: 'Invite custom agent into group',
      description: 'Internal app tool to invite a custom agent into the active group chat.',
      inputSchema: {
        type: 'object',
        properties: {
          agentName: { type: 'string' },
          groupId: { type: 'string' },
        },
        required: ['agentName'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_remove_agent',
      title: 'Remove custom agent from group',
      description: 'Internal app tool to remove an agent from the active group chat.',
      inputSchema: {
        type: 'object',
        properties: {
          agentName: { type: 'string' },
          groupId: { type: 'string' },
        },
        required: ['agentName'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_send_message',
      title: 'Send message to group chat',
      description: 'Internal app tool to post a user message (with optional uploaded images/files) and trigger replies from group agents.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          groupId: { type: 'string' },
          sessionId: { type: 'string' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                fileName: { type: 'string' },
                contentBase64: { type: 'string' },
                summary: { type: 'string' },
              },
              required: ['fileName', 'contentBase64'],
            },
          },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_upload_file',
      title: 'Upload file to group files',
      description: 'Internal app tool for the user to upload a file with an optional brief summary into the active group.',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          fileName: { type: 'string' },
          summary: { type: 'string' },
          contentBase64: { type: 'string' },
        },
        required: ['fileName', 'contentBase64'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_read_file',
      title: 'Read a group file for preview',
      description: 'Internal app tool to read a group file content for preview in the UI.',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          fileId: { type: 'string' },
        },
        required: ['fileId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_delete_file',
      title: 'Delete a group file',
      description: 'Internal app tool to delete a file from the active group.',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          fileId: { type: 'string' },
        },
        required: ['fileId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_update_announcement',
      title: 'Update group announcement (project-level AGENTS.md)',
      description: 'Internal app tool to update the group announcement loaded by all group agents like project-level AGENTS.md.',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          announcement: { type: 'string' },
        },
        required: ['announcement'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_set_member_admin',
      title: 'Set or unset group admin permission for an AI member',
      description: 'Internal app tool to grant or revoke group admin permission (allowing an AI to @-mention and wake other AI members).',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          agentName: { type: 'string' },
          isAdmin: { type: 'boolean' },
        },
        required: ['agentName', 'isAdmin'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_add_friend',
      title: 'Add custom agent as a direct-message friend',
      description: 'Internal app tool to add a custom agent as a standalone friend for direct private chat without group chat rules.',
      inputSchema: {
        type: 'object',
        properties: {
          agentName: { type: 'string' },
        },
        required: ['agentName'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_open_dm_from_group',
      title: 'Open direct message with an agent from a group chat',
      description: 'Internal app tool to open a private chat with a group member, injecting group chat history and group announcement without group chat rules.',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          agentName: { type: 'string' },
        },
        required: ['groupId', 'agentName'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_select_dm',
      title: 'Select active direct-message chat',
      description: 'Internal app tool to switch to a direct-message friend chat.',
      inputSchema: {
        type: 'object',
        properties: { dmId: { type: 'string' } },
        required: ['dmId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_delete_dm',
      title: 'Delete a direct-message friend chat',
      description: 'Internal app tool to remove a friend direct-message entry and its sessions.',
      inputSchema: {
        type: 'object',
        properties: { dmId: { type: 'string' } },
        required: ['dmId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_dm_create_session',
      title: 'Create a new standalone session in a direct-message chat',
      description: 'Internal app tool to create and select a fresh session inside a direct-message chat.',
      inputSchema: {
        type: 'object',
        properties: {
          dmId: { type: 'string' },
          title: { type: 'string' },
        },
        required: ['dmId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_dm_select_session',
      title: 'Select a session in a direct-message chat',
      description: 'Internal app tool to switch the active session within a direct-message chat.',
      inputSchema: {
        type: 'object',
        properties: {
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
        },
        required: ['dmId', 'sessionId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_dm_delete_session',
      title: 'Delete a session in a direct-message chat',
      description: 'Internal app tool to delete a session within a direct-message chat.',
      inputSchema: {
        type: 'object',
        properties: {
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
        },
        required: ['dmId', 'sessionId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_dm_send_message',
      title: 'Send message in a direct-message session',
      description: 'Internal app tool to send a user message (with optional uploaded images/files) in a direct-message session and trigger the agent reply.',
      inputSchema: {
        type: 'object',
        properties: {
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
          text: { type: 'string' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                fileName: { type: 'string' },
                contentBase64: { type: 'string' },
                summary: { type: 'string' },
              },
              required: ['fileName', 'contentBase64'],
            },
          },
        },
        required: ['dmId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_dm_read_file',
      title: 'Read a file created by agent in a DM session',
      description: 'Internal app tool to preview a file created by the agent in a direct-message session.',
      inputSchema: {
        type: 'object',
        properties: {
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
          fileId: { type: 'string' },
        },
        required: ['dmId', 'fileId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_update_workspace',
      title: 'Update workspace directory for a group chat or DM session',
      description: 'Internal app tool to set or clear the local workspace directory for a group chat or direct-message session.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['group', 'dm'] },
          groupId: { type: 'string' },
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
          workspaceDir: { type: 'string' },
        },
        required: ['scope'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_pick_folder',
      title: 'Open OS folder picker dialog',
      description: 'Internal app tool to let the user pick a local folder via the native OS folder dialog.',
      inputSchema: {
        type: 'object',
        properties: {
          initialDir: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_reveal_file',
      title: 'Reveal a group or session file in File Explorer',
      description: 'Internal app tool to open Windows File Explorer (or OS file manager) showing a file or the group files folder.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['group', 'dm'] },
          groupId: { type: 'string' },
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
          fileId: { type: 'string' },
          openFolderOnly: { type: 'boolean' },
        },
        required: ['scope'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_open_agent_file',
      title: 'Open a custom agent markdown configuration file',
      description: 'Internal app tool to open a custom agent .md file in the local editor.',
      inputSchema: {
        type: 'object',
        properties: {
          agentName: { type: 'string' },
        },
        required: ['agentName'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_update_file_summary',
      title: 'Update file summary for a group or DM session file',
      description: 'Internal app tool to edit the summary text of a group file or DM session file.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['group', 'dm'] },
          groupId: { type: 'string' },
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
          fileId: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['scope', 'fileId', 'summary'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_list_models',
      title: 'List available models and reasoning effort levels',
      description: 'Internal app tool to fetch available models from local Codex CLI.',
      inputSchema: {
        type: 'object',
        properties: {
          forceRefresh: { type: 'boolean' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_set_agent_model',
      title: 'Set model and reasoning effort for an agent in a group or DM session',
      description: 'Internal app tool to configure per-agent model and reasoning effort.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['group', 'dm'] },
          groupId: { type: 'string' },
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
          agentName: { type: 'string' },
          model: { type: 'string' },
          effort: { type: 'string' },
        },
        required: ['scope'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_stop_agent',
      title: 'Stop a running agent task in group or DM',
      description: 'Internal app tool to terminate an actively running or queued agent turn.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['group', 'dm'] },
          groupId: { type: 'string' },
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
          agentName: { type: 'string' },
        },
        required: ['scope'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_group_create_session',
      title: 'Create a new session in a group chat',
      description: 'Internal app tool to create and switch to a new isolated conversation session inside a group chat.',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          title: { type: 'string' },
        },
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_fork_session',
      title: 'Fork a group or DM conversation session from a specific message',
      description: 'Internal app tool to create a new isolated branch session seeded with history up to the selected message.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['group', 'dm'] },
          groupId: { type: 'string' },
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
          messageId: { type: 'string' },
        },
        required: ['scope', 'messageId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_group_select_session',
      title: 'Select a session in a group chat',
      description: 'Internal app tool to switch the active session inside a group chat.',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          sessionId: { type: 'string' },
        },
        required: ['sessionId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_group_delete_session',
      title: 'Delete a session in a group chat',
      description: 'Internal app tool to delete a historical session inside a group chat.',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          sessionId: { type: 'string' },
        },
        required: ['sessionId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_dm_delete_file',
      title: 'Delete a file from a DM session history',
      description: 'Internal app tool to remove a file from a DM session history (and unlink if stored inside plugin dm_files).',
      inputSchema: {
        type: 'object',
        properties: {
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
          fileId: { type: 'string' },
        },
        required: ['dmId', 'fileId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_set_agent_avatar',
      title: 'Customize a contact avatar (image, text, or color)',
      description: 'Internal app tool to set or reset a custom avatar for an agent contact.',
      inputSchema: {
        type: 'object',
        properties: {
          agentName: { type: 'string' },
          avatarText: { type: 'string' },
          avatarColor: { type: 'string' },
          imageBase64: { type: 'string' },
          imageExt: { type: 'string' },
          clearImage: { type: 'boolean' },
          reset: { type: 'boolean' },
        },
        required: ['agentName'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_submit_questionnaire',
      title: 'Submit group or DM questionnaire',
      description: 'Internal app tool to submit answers (or skip) an interactive questionnaire sent by an agent and resume the agent turn.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['group', 'dm'] },
          groupId: { type: 'string' },
          dmId: { type: 'string' },
          sessionId: { type: 'string' },
          messageId: { type: 'string' },
          questionnaireId: { type: 'string' },
          skipped: { type: 'boolean' },
          answers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                questionIndex: { type: 'number' },
                selected: { type: 'array', items: { type: 'string' } },
                customText: { type: 'string' },
              },
            },
          },
        },
        required: ['messageId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_respond_permission',
      title: 'Respond to an agent tool permission request',
      description: 'Internal app tool to allow or deny a pending Codex tool permission request.',
      inputSchema: {
        type: 'object',
        properties: {
          permId: { type: 'string' },
          optionId: { type: 'string' },
        },
        required: ['permId', 'optionId'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_set_unrestricted_mode',
      title: 'Toggle unrestricted mode (auto-approve all permission requests)',
      description: 'Internal app tool to enable or disable unrestricted mode for a group or DM.',
      inputSchema: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['group', 'dm'] },
          groupId: { type: 'string' },
          dmId: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        required: ['enabled'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_set_notifications_enabled',
      title: 'Toggle desktop notification and sound alerts',
      description: 'Internal app tool to enable or disable Windows desktop notifications and ringtone alerts.',
      inputSchema: {
        type: 'object',
        properties: {
          enabled: { type: 'boolean' },
        },
        required: ['enabled'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_set_free_mode',
      title: 'Toggle free discussion mode for a group',
      description: 'Internal app tool to enable or disable democratic free discussion mode (bidding + weighted dice when no @mention; direct wakeup when @mentioned; max 6 autonomous relay rounds).',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        required: ['enabled'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_free_mode_control',
      title: 'Pause or continue free discussion relay',
      description: 'Internal app tool to pause an active free discussion relay or continue for another configured round budget.',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          sessionId: { type: 'string' },
          action: { type: 'string', enum: ['pause', 'continue'] },
        },
        required: ['action'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    {
      name: 'gc_update_free_mode_config',
      title: 'Update free discussion mode settings',
      description: 'Internal app tool to update free discussion mode parameters (e.g. max autonomous relay rounds without human input).',
      inputSchema: {
        type: 'object',
        properties: {
          groupId: { type: 'string' },
          maxRounds: { type: 'number' },
        },
        required: ['maxRounds'],
      },
      _meta: { ui: { visibility: ['app'] } },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  if (name === 'open_group_chat') {
    const publicState = getPublicState();
    return {
      content: [
        {
          type: 'text',
          text: `Agent Group Chat opened (${publicState.groups.length} groups, ${publicState.availableAgents.length} custom agents available).`,
        },
      ],
      structuredContent: publicState,
    };
  }

  if (name === 'gc_get_state') {
    return {
      content: [{ type: 'text', text: 'OK' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_create_group') {
    const rawName = String(args.name || '').trim();
    const workspaceDir = validateWorkspaceDir(args.workspaceDir || '');
    const defaultName = `群聊 ${state.groups.length + 1}`;
    const group = makeNewGroup(
      rawName || defaultName,
      workspaceDir,
      Boolean(state.defaultUnrestrictedMode),
    );
    state.groups.unshift(group);
    state.activeChatType = 'group';
    state.activeGroupId = group.id;
    saveState();
    return {
      content: [{ type: 'text', text: `Created group ${group.name}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_rename_group') {
    const targetGroupId = String(args.groupId || '').trim();
    const group = targetGroupId
      ? state.groups.find((g) => g.id === targetGroupId)
      : getGroup();
    if (!group) {
      throw new Error('未找到目标群聊');
    }
    const nextName = String(args.name || '').trim().slice(0, 80);
    if (!nextName) {
      throw new Error('群名称不能为空');
    }
    const prevName = (group.name || '').trim();
    if (nextName !== prevName) {
      const now = Date.now();
      const activeSession = getGroupSession(group);
      group.name = nextName;
      for (const dm of state.dms || []) {
        for (const s of dm.sessions || []) {
          if (s.mode === 'from_group' && s.sourceGroupId === group.id) {
            const expectedOldTitle = `来自「${s.sourceGroupName || prevName}」`;
            s.sourceGroupName = nextName;
            if (s.title === expectedOldTitle) {
              s.title = `来自「${nextName}」`;
            }
          }
        }
      }
      activeSession.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: `你修改群名为“${nextName}”`,
        timestamp: now,
      });
      activeSession.updatedAt = now;
      group.updatedAt = now;
      saveState();
    }
    return {
      content: [{ type: 'text', text: `Renamed group to ${group.name}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_select_group') {
    const groupId = String(args.groupId || '').trim();
    const found = state.groups.find((g) => g.id === groupId);
    if (found) {
      state.activeChatType = 'group';
      state.activeGroupId = found.id;
      found.unreadCount = 0;
      saveState();
    }
    return {
      content: [{ type: 'text', text: 'OK' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_delete_group') {
    const groupId = String(args.groupId || '').trim();
    state.groups = state.groups.filter((g) => g.id !== groupId);
    clearGroupPending(groupId);
    try {
      fs.rmSync(getGroupFilesDir(groupId), { recursive: true, force: true });
      fs.rmSync(getGroupAnnouncementDir(groupId), { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (state.groups.length === 0) {
      const fresh = makeNewGroup('Agent 群聊', '', Boolean(state.defaultUnrestrictedMode));
      state.groups.push(fresh);
      state.activeGroupId = fresh.id;
    } else if (state.activeGroupId === groupId) {
      const sorted = [...state.groups].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      state.activeGroupId = sorted[0].id;
    }
    saveState();
    return {
      content: [{ type: 'text', text: 'Deleted group' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_invite_agent') {
    const group = getGroup(args.groupId);
    const activeSession = getGroupSession(group);
    const agentName = String(args.agentName || '').trim();
    const available = scanCustomAgents();
    const found = available.find((a) => a.name === agentName);
    if (!found) {
      throw new Error(`Custom agent "${agentName}" not found.`);
    }
    if (!group.members.some((m) => m.name === found.name)) {
      const now = Date.now();
      const savedModel = getSavedAgentModel(found.name);
      group.members.push({
        name: found.name,
        description: found.description,
        avatarText: found.avatarText,
        avatarColor: found.avatarColor,
        source: found.source,
        isAdmin: false,
        model: savedModel.model,
        effort: savedModel.effort,
      });
      activeSession.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: `已邀请 ${found.name} 加入群聊`,
        timestamp: now,
      });
      activeSession.updatedAt = now;
      group.updatedAt = now;
      saveState();
    }
    return {
      content: [{ type: 'text', text: `Invited ${found.name}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_remove_agent') {
    const group = getGroup(args.groupId);
    const activeSession = getGroupSession(group);
    const agentName = String(args.agentName || '').trim();
    const before = group.members.length;
    group.members = group.members.filter((m) => m.name !== agentName);
    if (group.members.length !== before) {
      // Clean up pending assignment-review batches & memberStates across all sessions
      for (const s of group.sessions || []) {
        s.pendingReviews = (s.pendingReviews || [])
          .filter((b) => b.adminName !== agentName)
          .map((b) => ({
            ...b,
            pendingAssignees: (b.pendingAssignees || []).filter((n) => n !== agentName),
          }))
          .filter((b) => b.pendingAssignees.length > 0);
        if (s.memberStates && agentName in s.memberStates) {
          delete s.memberStates[agentName];
        }
      }
      const now = Date.now();
      activeSession.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: `${agentName} 已移出群聊`,
        timestamp: now,
      });
      activeSession.updatedAt = now;
      group.updatedAt = now;
      saveState();
    }
    return {
      content: [{ type: 'text', text: `Removed ${agentName}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_upload_file') {
    const group = getGroup(args.groupId);
    const activeSession = getGroupSession(group);
    const fileName = String(args.fileName || '').trim();
    const summary = String(args.summary || '').trim();
    const base64 = String(args.contentBase64 || '');
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length > MAX_UPLOAD_BYTES) {
      throw new Error('文件大小超过 5 MB 限制。');
    }

    const record = upsertGroupFile(group, {
      name: fileName,
      buffer,
      summary,
      uploader: '我',
    });

    const now = Date.now();
    const isImg = isImageFile(record.name);
    const metaItem = {
      id: record.id,
      name: record.name,
      summary: record.summary,
      size: record.size,
      uploader: record.uploader,
    };
    activeSession.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      sender: '我',
      text: isImg ? '' : `上传了群文件：${record.name}`,
      images: isImg ? [metaItem] : [],
      attachments: isImg ? [] : [metaItem],
      timestamp: now,
    });
    activeSession.updatedAt = now;
    group.updatedAt = now;
    saveState();
    return {
      content: [{ type: 'text', text: `Uploaded ${record.name}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_read_file') {
    const group = getGroup(args.groupId);
    const fileId = String(args.fileId || '').trim();
    const record = (group.files || []).find((f) => f.id === fileId);
    const result = readFileForPreview(record);
    return {
      content: [{ type: 'text', text: `Read ${record.name}` }],
      structuredContent: { file: result },
    };
  }

  if (name === 'gc_delete_file') {
    const group = getGroup(args.groupId);
    const fileId = String(args.fileId || '').trim();
    const record = (group.files || []).find((f) => f.id === fileId);
    if (record) {
      try {
        if (record.path && fs.existsSync(record.path)) {
          fs.unlinkSync(record.path);
        }
      } catch {
        // ignore
      }
      group.files = group.files.filter((f) => f.id !== fileId);
      saveState();
    }
    return {
      content: [{ type: 'text', text: 'Deleted file' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_update_announcement') {
    const group = getGroup(args.groupId);
    const activeSession = getGroupSession(group);
    const nextText = String(args.announcement || '').trim().slice(0, 24000);
    const prevText = (group.announcement || '').trim();
    if (nextText !== prevText) {
      const now = Date.now();
      group.announcement = nextText;
      group.announcementVersion = (Number(group.announcementVersion) || 0) + 1;
      syncAnnouncementFileToDisk(group);
      activeSession.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: nextText ? '群公告已更新（所有群成员将按最新项目介绍执行）' : '群公告已清空',
        timestamp: now,
      });
      activeSession.updatedAt = now;
      group.updatedAt = now;
      saveState();
    }
    return {
      content: [{ type: 'text', text: 'Updated announcement' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_set_member_admin') {
    const group = getGroup(args.groupId);
    const activeSession = getGroupSession(group);
    const agentName = String(args.agentName || '').trim();
    const nextAdmin = Boolean(args.isAdmin);
    const member = group.members.find((m) => m.name === agentName);
    if (!member) {
      throw new Error(`Member "${agentName}" is not in this group.`);
    }
    if (Boolean(member.isAdmin) !== nextAdmin) {
      const now = Date.now();
      member.isAdmin = nextAdmin;
      if (!nextAdmin) {
        for (const s of group.sessions || []) {
          s.pendingReviews = (s.pendingReviews || []).filter(
            (b) => b.adminName !== member.name,
          );
        }
      }
      activeSession.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: nextAdmin
          ? `已将 ${member.name} 设为群管理员（可 @ 成员派发任务并在对方回复后自动验收）`
          : `已取消 ${member.name} 的群管理员身份`,
        timestamp: now,
      });
      activeSession.updatedAt = now;
      group.updatedAt = now;
      saveState();
    }
    return {
      content: [{ type: 'text', text: `Set ${member.name} admin=${nextAdmin}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_send_message') {
    const group = getGroup(args.groupId);
    const session = getGroupSession(group, args.sessionId);
    const text = String(args.text || '').trim();
    const rawFiles = Array.isArray(args.files) ? args.files : [];
    if (!text && rawFiles.length === 0) {
      return {
        content: [{ type: 'text', text: 'Empty message' }],
        structuredContent: getPublicState(),
      };
    }

    const uploadedImages = [];
    const uploadedAttachments = [];
    for (const item of rawFiles) {
      const fileName = String(item?.fileName || '').trim();
      const base64 = String(item?.contentBase64 || '');
      if (!fileName || !base64) continue;
      const buffer = Buffer.from(base64, 'base64');
      if (buffer.length > MAX_UPLOAD_BYTES) {
        throw new Error(`文件 "${fileName}" 大小超过 5 MB 限制。`);
      }
      const record = upsertGroupFile(group, {
        name: fileName,
        buffer,
        summary: String(item?.summary || '').trim(),
        uploader: '我',
      });
      const metaItem = {
        id: record.id,
        name: record.name,
        summary: record.summary,
        size: record.size,
        uploader: record.uploader,
      };
      if (isImageFile(record.name)) {
        uploadedImages.push(metaItem);
      } else {
        uploadedAttachments.push(metaItem);
      }
    }

    const now = Date.now();
    session.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      sender: '我',
      text,
      images: uploadedImages,
      attachments: uploadedAttachments,
      timestamp: now,
    });
    if (session.title === '默认会话' || session.title === '新会话') {
      const titleSrc =
        text ||
        (uploadedImages.length > 0
          ? `[图片] ${uploadedImages[0].name}`
          : uploadedAttachments.length > 0
            ? `[文件] ${uploadedAttachments[0].name}`
            : session.title);
      const cleanTitle = titleSrc.replace(/\s+/g, ' ').trim();
      session.title = cleanTitle.length > 20 ? cleanTitle.slice(0, 19) + '…' : cleanTitle;
    }
    session.updatedAt = now;
    group.updatedAt = now;
    group.unreadCount = 0;

    if (group.members.length === 0) {
      session.messages.push({
        id: `m_${now + 1}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: '群里还没有 AI 成员，请点击右侧「+ 添加」拉 Custom Agent 入群',
        timestamp: now + 1,
      });
      saveState();
      return {
        content: [{ type: 'text', text: 'No members in group' }],
        structuredContent: getPublicState(),
      };
    }

    const targetMessageIndex = session.messages.length;
    saveState();

    const mentioned = findMentionedMembers(text, group.members);

    if (group.freeMode) {
      const rt = resetFreeModeSession(group.id, session.id);
      if (mentioned.length > 0) {
        // Rule: @mentions bypass bidding/dice and wake all and ONLY mentioned members simultaneously
        rt.triggerKind = 'mention';
        rt.phase = 'selected';
        rt.winner = mentioned.map((m) => m.name).join('、');
        rt.waveRemaining = mentioned.length;
        rt.waveLastSpeaker = '';
        rt.waveTriggeredMention = false;
        rt.statusText = `已定向 @${rt.winner}（不抽签，直接唤起）`;

        const pSet = getPendingSet(group.id, session.id);
        for (const member of mentioned) {
          pSet.add(member.name);
          setGroupAgentActivity(
            group.id,
            session.id,
            member.name,
            activeGlobalRuns >= MAX_CONCURRENCY ? '排队等待中…' : '正在思考…',
            activeGlobalRuns >= MAX_CONCURRENCY ? 'queued' : 'thinking',
          );
          enqueueForAgent(group.id, session.id, member.name, (sig) =>
            runAgentReply(group.id, session.id, member.name, targetMessageIndex, 0, null, sig, {
              generation: rt.generation,
            }),
          );
        }
        return {
          content: [{ type: 'text', text: `Sent message to ${mentioned.map((t) => t.name).join(', ')}` }],
          structuredContent: getPublicState(),
        };
      }

      if (group.members.length === 1) {
        const onlyMember = group.members[0];
        rt.waveRemaining = 1;
        const pSet = getPendingSet(group.id, session.id);
        pSet.add(onlyMember.name);
        setGroupAgentActivity(group.id, session.id, onlyMember.name, '正在思考…', 'thinking');
        enqueueForAgent(group.id, session.id, onlyMember.name, (sig) =>
          runAgentReply(group.id, session.id, onlyMember.name, targetMessageIndex, 0, null, sig, {
            generation: rt.generation,
          }),
        );
        return {
          content: [{ type: 'text', text: `Sent message to ${onlyMember.name}` }],
          structuredContent: getPublicState(),
        };
      }

      // No @mention & 2+ members -> democratic bidding + weighted dice!
      startFreeModeBidding(group.id, session.id, {
        expectedGen: rt.generation,
        targetMessageIndex,
        excludeAgentName: '',
        isUserInitiated: true,
      });

      return {
        content: [{ type: 'text', text: 'Started free-mode bidding round' }],
        structuredContent: getPublicState(),
      };
    }

    const targets = mentioned.length > 0 ? mentioned : [...group.members];

    const pSet = getPendingSet(group.id, session.id);
    for (const member of targets) {
      pSet.add(member.name);
      setGroupAgentActivity(
        group.id,
        session.id,
        member.name,
        activeGlobalRuns >= MAX_CONCURRENCY ? '排队等待中…' : '正在思考…',
        activeGlobalRuns >= MAX_CONCURRENCY ? 'queued' : 'thinking',
      );
      enqueueForAgent(group.id, session.id, member.name, (sig) =>
        runAgentReply(group.id, session.id, member.name, targetMessageIndex, 0, null, sig),
      );
    }

    return {
      content: [
        {
          type: 'text',
          text: `Sent message to ${targets.map((t) => t.name).join(', ')}`,
        },
      ],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_add_friend') {
    if (!Array.isArray(state.dms)) state.dms = [];
    const agentName = String(args.agentName || '').trim();
    const available = scanCustomAgents();
    const found = available.find((a) => a.name === agentName);
    if (!found) {
      throw new Error(`Custom agent "${agentName}" not found.`);
    }
    let dm = state.dms.find((d) => d.agentName === found.name);
    if (!dm) {
      const savedModel = getSavedAgentModel(found.name);
      dm = makeNewDm(
        found,
        {
          mode: 'standalone',
          title: '新对话',
          model: savedModel.model,
          effort: savedModel.effort,
        },
        Boolean(state.defaultUnrestrictedMode),
      );
      state.dms.unshift(dm);
    } else {
      dm.description = found.description;
      dm.avatarText = found.avatarText;
      dm.avatarColor = found.avatarColor;
      dm.source = found.source;
      dm.unreadCount = 0;
    }
    state.activeChatType = 'dm';
    state.activeDmId = dm.id;
    saveState();
    return {
      content: [{ type: 'text', text: `Opened direct chat with ${found.name}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_open_dm_from_group') {
    if (!Array.isArray(state.dms)) state.dms = [];
    const group = getGroup(args.groupId);
    const agentName = String(args.agentName || '').trim();
    const available = scanCustomAgents();
    const memberFallback = group.members.find((m) => m.name === agentName);
    const agentDef = available.find((a) => a.name === agentName) || memberFallback;
    if (!agentDef) {
      throw new Error(`Agent "${agentName}" not found.`);
    }

    const now = Date.now();
    let dm = state.dms.find((d) => d.agentName === agentDef.name);
    let targetSession = null;

    if (!dm) {
      dm = makeNewDm(
        agentDef,
        {
          mode: 'from_group',
          sourceGroup: group,
          sourceMember: memberFallback || null,
        },
        Boolean(group.unrestrictedMode || state.defaultUnrestrictedMode),
      );
      state.dms.unshift(dm);
      targetSession = dm.sessions[0];
    } else {
      dm.description = agentDef.description || dm.description;
      dm.avatarText = agentDef.avatarText || dm.avatarText;
      dm.avatarColor = agentDef.avatarColor || dm.avatarColor;
      dm.source = agentDef.source || dm.source;

      // Check if an existing from_group session for this group + group session can be refreshed or reused
      const groupSession = getGroupSession(group);
      const existingFromGroup = [...(dm.sessions || [])]
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .find(
          (s) =>
            s.mode === 'from_group' &&
            s.sourceGroupId === group.id &&
            (!s.sourceGroupSessionId || s.sourceGroupSessionId === groupSession.id),
        );

      const currentAnnVer = Number(group.announcementVersion) || 0;
      const currentMsgCount = (groupSession.messages || []).length;

      if (
        existingFromGroup &&
        (existingFromGroup.messages || []).every((m) => m.role === 'system') &&
        !existingFromGroup.conversationId
      ) {
        // Refresh empty from_group session with latest group snapshot
        existingFromGroup.sourceGroupName = group.name || '群聊';
        existingFromGroup.sourceGroupSessionId = groupSession.id;
        existingFromGroup.workspaceDir = (group.workspaceDir || '').trim();
        if (memberFallback && (isValidModelId(memberFallback.model) || memberFallback.effort)) {
          existingFromGroup.model = isValidModelId(memberFallback.model)
            ? memberFallback.model.trim()
            : '';
          existingFromGroup.effort = (memberFallback.effort || '').trim();
        } else {
          const savedModel = getSavedAgentModel(agentName);
          existingFromGroup.model = savedModel.model;
          existingFromGroup.effort = savedModel.effort;
        }
        existingFromGroup.sourceGroupMsgCount = currentMsgCount;
        existingFromGroup.sourceGroupAnnVer = currentAnnVer;
        existingFromGroup.seededAnnouncement = (group.announcement || '').trim();
        existingFromGroup.seededGroupTranscript = formatGroupHistoryForDm(group, groupSession);
        existingFromGroup.seededGroupFilesNote = formatGroupFilesNoteForDm(group);
        existingFromGroup.title = `来自「${existingFromGroup.sourceGroupName}」`;
        existingFromGroup.updatedAt = now;
        targetSession = existingFromGroup;
      } else if (
        existingFromGroup &&
        existingFromGroup.sourceGroupSessionId === groupSession.id &&
        existingFromGroup.sourceGroupMsgCount === currentMsgCount &&
        existingFromGroup.sourceGroupAnnVer === currentAnnVer &&
        (existingFromGroup.workspaceDir || '') === (group.workspaceDir || '')
      ) {
        // Group hasn't changed since this session was opened -> reuse it
        targetSession = existingFromGroup;
      } else {
        const savedModel = getSavedAgentModel(agentName);
        targetSession = makeNewDmSession({
          mode: 'from_group',
          sourceGroup: group,
          sourceMember: memberFallback || null,
          model: savedModel.model,
          effort: savedModel.effort,
        });
        if (!targetSession.model && !targetSession.effort && (savedModel.model || savedModel.effort)) {
          targetSession.model = savedModel.model;
          targetSession.effort = savedModel.effort;
        }
        dm.sessions.unshift(targetSession);
      }
      dm.activeSessionId = targetSession.id;
      dm.updatedAt = now;
      dm.unreadCount = 0;
    }

    state.activeChatType = 'dm';
    state.activeDmId = dm.id;
    saveState();
    return {
      content: [
        {
          type: 'text',
          text: `Opened DM with ${dm.agentName} from group ${group.name}`,
        },
      ],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_select_dm') {
    const dmId = String(args.dmId || '').trim();
    const found = (state.dms || []).find((d) => d.id === dmId);
    if (found) {
      state.activeChatType = 'dm';
      state.activeDmId = found.id;
      found.unreadCount = 0;
      saveState();
    }
    return {
      content: [{ type: 'text', text: 'OK' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_delete_dm') {
    const dmId = String(args.dmId || '').trim();
    state.dms = (state.dms || []).filter((d) => d.id !== dmId);
    for (const key of Array.from(pendingDmSessions)) {
      if (key.startsWith(`${dmId}::`)) {
        pendingDmSessions.delete(key);
        dmActivityBySession.delete(key);
      }
    }
    cancelPendingPermissionsMatching((e) => e.scope === 'dm' && e.dmId === dmId);
    try {
      fs.rmSync(getDmRootDir(dmId), { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (state.activeDmId === dmId) {
      state.activeDmId = state.dms[0]?.id || null;
      if (state.activeChatType === 'dm') {
        state.activeChatType = 'group';
      }
    }
    saveState();
    return {
      content: [{ type: 'text', text: 'Deleted DM' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_dm_create_session') {
    const dm = getDm(args.dmId);
    if (!dm) throw new Error('Direct chat not found.');
    const rawTitle = String(args.title || '').trim();
    const savedModel = getSavedAgentModel(dm.agentName);
    const session = makeNewDmSession({
      mode: 'standalone',
      title: rawTitle || '新对话',
      model: savedModel.model,
      effort: savedModel.effort,
    });
    dm.sessions.unshift(session);
    dm.activeSessionId = session.id;
    dm.updatedAt = session.createdAt;
    saveState();
    return {
      content: [{ type: 'text', text: `Created session ${session.title}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_dm_select_session') {
    const dm = getDm(args.dmId);
    if (!dm) throw new Error('Direct chat not found.');
    const sessionId = String(args.sessionId || '').trim();
    const found = (dm.sessions || []).find((s) => s.id === sessionId);
    if (found) {
      dm.activeSessionId = found.id;
      saveState();
    }
    return {
      content: [{ type: 'text', text: 'OK' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_dm_delete_session') {
    const dm = getDm(args.dmId);
    if (!dm) throw new Error('Direct chat not found.');
    const sessionId = String(args.sessionId || '').trim();
    dm.sessions = (dm.sessions || []).filter((s) => s.id !== sessionId);
    pendingDmSessions.delete(`${dm.id}::${sessionId}`);
    clearDmSessionActivity(dm.id, sessionId);
    cancelPendingPermissionsMatching(
      (e) => e.scope === 'dm' && e.dmId === dm.id && e.sessionId === sessionId,
    );
    try {
      fs.rmSync(getDmSessionFilesDir(dm.id, sessionId), { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (dm.sessions.length === 0) {
      const savedModel = getSavedAgentModel(dm.agentName);
      const fresh = makeNewDmSession({
        mode: 'standalone',
        title: '新对话',
        model: savedModel.model,
        effort: savedModel.effort,
      });
      dm.sessions.push(fresh);
      dm.activeSessionId = fresh.id;
    } else if (dm.activeSessionId === sessionId) {
      const sorted = [...dm.sessions].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      dm.activeSessionId = sorted[0].id;
    }
    saveState();
    return {
      content: [{ type: 'text', text: 'Deleted session' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_dm_send_message') {
    const dm = getDm(args.dmId);
    if (!dm) throw new Error('Direct chat not found.');
    const session = getDmSession(dm, args.sessionId);
    const text = String(args.text || '').trim();
    const rawFiles = Array.isArray(args.files) ? args.files : [];
    if (!text && rawFiles.length === 0) {
      return {
        content: [{ type: 'text', text: 'Empty message' }],
        structuredContent: getPublicState(),
      };
    }

    const uploadedImages = [];
    const uploadedAttachments = [];
    const savedFileRecords = [];
    for (const item of rawFiles) {
      const fileName = String(item?.fileName || '').trim();
      const base64 = String(item?.contentBase64 || '');
      if (!fileName || !base64) continue;
      const buffer = Buffer.from(base64, 'base64');
      if (buffer.length > MAX_UPLOAD_BYTES) {
        throw new Error(`文件 "${fileName}" 大小超过 5 MB 限制。`);
      }
      const rec = saveUploadedDmFile(dm.id, session, {
        name: fileName,
        buffer,
        summary: String(item?.summary || '').trim(),
        uploader: '我',
      });
      if (!rec) continue;
      savedFileRecords.push(rec);
      const metaItem = {
        id: rec.id,
        name: rec.name,
        summary: rec.summary,
        size: rec.size,
        uploader: rec.uploader,
      };
      if (isImageFile(rec.name)) {
        uploadedImages.push(metaItem);
      } else {
        uploadedAttachments.push(metaItem);
      }
    }

    const now = Date.now();
    session.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      sender: '我',
      text,
      images: uploadedImages,
      attachments: uploadedAttachments,
      timestamp: now,
    });
    if (session.mode === 'standalone' && session.title === '新对话') {
      const titleSource =
        text ||
        (uploadedImages.length > 0
          ? `[图片] ${uploadedImages[0].name}`
          : uploadedAttachments.length > 0
            ? `[文件] ${uploadedAttachments[0].name}`
            : '新对话');
      const cleanTitle = titleSource.replace(/\s+/g, ' ').trim();
      session.title = cleanTitle.length > 20 ? cleanTitle.slice(0, 19) + '…' : cleanTitle;
    }
    session.updatedAt = now;
    dm.updatedAt = now;
    dm.unreadCount = 0;
    saveState();

    // Compose factual prompt text including paths of any files/images sent by user
    const fileNotes = savedFileRecords.map((rec) =>
      isImageFile(rec.name)
        ? `[用户发送了图片: ${rec.name}（本地路径：${rec.path}），可使用读文件工具查看]`
        : `[用户发送了文件: ${rec.name}（本地路径：${rec.path}），可使用读文件工具读取]`,
    );
    const promptForAgent =
      fileNotes.length > 0
        ? text
          ? `${text}\n\n${fileNotes.join('\n')}`
          : fileNotes.join('\n')
        : text;

    const key = `${dm.id}::${session.id}`;
    pendingDmSessions.add(key);
    setDmSessionActivity(
      dm.id,
      session.id,
      activeGlobalRuns >= MAX_CONCURRENCY ? '排队等待中…' : '正在思考…',
      activeGlobalRuns >= MAX_CONCURRENCY ? 'queued' : 'thinking',
    );
    enqueueForDmSession(dm.id, session.id, (sig) =>
      runDmReply(dm.id, session.id, promptForAgent, sig),
    );

    return {
      content: [{ type: 'text', text: `Sent DM to ${dm.agentName}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_dm_read_file') {
    const dm = getDm(args.dmId);
    if (!dm) throw new Error('Direct chat not found.');
    const session = getDmSession(dm, args.sessionId);
    const fileId = String(args.fileId || '').trim();
    const record = (session.files || []).find((f) => f.id === fileId);
    const result = readFileForPreview(record);
    return {
      content: [{ type: 'text', text: `Read ${record.name}` }],
      structuredContent: { file: result },
    };
  }

  if (name === 'gc_update_workspace') {
    const scope = String(args.scope || 'group');
    const validated = validateWorkspaceDir(args.workspaceDir || '');
    const now = Date.now();

    if (scope === 'dm') {
      const dm = getDm(args.dmId);
      if (!dm) throw new Error('Direct chat not found.');
      const session = getDmSession(dm, args.sessionId);
      const prev = (session.workspaceDir || '').trim();
      if (validated !== prev) {
        session.workspaceDir = validated;
        session.messages.push({
          id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'system',
          sender: 'system',
          text: validated
            ? `已设置当前会话工作区：${validated}`
            : '已清空当前会话工作区（恢复默认工作区）',
          timestamp: now,
        });
        session.updatedAt = now;
        dm.updatedAt = now;
        saveState();
      }
      return {
        content: [{ type: 'text', text: `Updated DM session workspace` }],
        structuredContent: getPublicState(),
      };
    }

    const group = getGroup(args.groupId);
    const activeSession = getGroupSession(group);
    const prev = (group.workspaceDir || '').trim();
    if (validated !== prev) {
      group.workspaceDir = validated;
      activeSession.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: validated
          ? `已设置群工作区：${validated}`
          : '已清空群工作区（恢复默认工作区）',
        timestamp: now,
      });
      activeSession.updatedAt = now;
      group.updatedAt = now;
      saveState();
    }
    return {
      content: [{ type: 'text', text: `Updated group workspace` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_pick_folder') {
    const picked = await pickFolderDialog(String(args.initialDir || '').trim());
    return {
      content: [{ type: 'text', text: picked.canceled ? 'Canceled' : picked.path }],
      structuredContent: picked,
    };
  }

  if (name === 'gc_reveal_file') {
    const scope = String(args.scope || 'group');
    const openFolderOnly = Boolean(args.openFolderOnly);
    const fileId = String(args.fileId || '').trim();

    if (scope === 'dm') {
      const dm = getDm(args.dmId);
      if (!dm) throw new Error('Direct chat not found.');
      const session = getDmSession(dm, args.sessionId);
      if (openFolderOnly || !fileId) {
        const dir = getDmSessionFilesDir(dm.id, session.id);
        const opened = revealInFileExplorer(dir, false);
        return {
          content: [{ type: 'text', text: `Opened ${opened}` }],
          structuredContent: { ok: true, path: opened },
        };
      }
      const record = (session.files || []).find((f) => f.id === fileId);
      if (!record || !record.path) throw new Error('文件不存在。');
      const opened = revealInFileExplorer(record.path, true);
      return {
        content: [{ type: 'text', text: `Revealed ${opened}` }],
        structuredContent: { ok: true, path: opened },
      };
    }

    const group = getGroup(args.groupId);
    if (openFolderOnly || !fileId) {
      const dir = getGroupFilesDir(group.id);
      const opened = revealInFileExplorer(dir, false);
      return {
        content: [{ type: 'text', text: `Opened ${opened}` }],
        structuredContent: { ok: true, path: opened },
      };
    }
    const record = (group.files || []).find((f) => f.id === fileId);
    if (!record || !record.path) throw new Error('群文件不存在。');
    const opened = revealInFileExplorer(record.path, true);
    return {
      content: [{ type: 'text', text: `Revealed ${opened}` }],
      structuredContent: { ok: true, path: opened },
    };
  }

  if (name === 'gc_open_agent_file') {
    const agentName = String(args.agentName || '').trim();
    const found = scanCustomAgents().find((a) => a.name === agentName);
    if (!found || !found.filePath) {
      throw new Error(`未找到角色 "${agentName}" 对应的 .md 文件。`);
    }
    const opened = openFileInEditor(found.filePath);
    return {
      content: [{ type: 'text', text: `Opened ${opened}` }],
      structuredContent: { ok: true, path: opened },
    };
  }

  if (name === 'gc_update_file_summary') {
    const scope = String(args.scope || 'group');
    const fileId = String(args.fileId || '').trim();
    const nextSummary = String(args.summary || '').trim().slice(0, 500);

    const syncMessagesSummary = (messages) => {
      for (const m of messages || []) {
        if (Array.isArray(m.attachments)) {
          for (const a of m.attachments) {
            if (a.id === fileId) a.summary = nextSummary;
          }
        }
        if (Array.isArray(m.images)) {
          for (const img of m.images) {
            if (img.id === fileId) img.summary = nextSummary;
          }
        }
      }
    };

    if (scope === 'dm') {
      const dm = getDm(args.dmId);
      if (!dm) throw new Error('Direct chat not found.');
      const session = getDmSession(dm, args.sessionId);
      const record = (session.files || []).find((f) => f.id === fileId);
      if (!record) throw new Error('文件不存在。');
      record.summary = nextSummary;
      syncMessagesSummary(session.messages);
      saveState();
      return {
        content: [{ type: 'text', text: `Updated summary for ${record.name}` }],
        structuredContent: { ...getPublicState(), updatedSummary: nextSummary },
      };
    }

    const group = getGroup(args.groupId);
    const record = (group.files || []).find((f) => f.id === fileId);
    if (!record) throw new Error('群文件不存在。');
    record.summary = nextSummary;
    for (const s of group.sessions || []) {
      syncMessagesSummary(s.messages);
    }
    saveState();
    return {
      content: [{ type: 'text', text: `Updated summary for ${record.name}` }],
      structuredContent: { ...getPublicState(), updatedSummary: nextSummary },
    };
  }

  if (name === 'gc_list_models') {
    if (Boolean(args.forceRefresh)) {
      const result = await refreshAvailableModels();
      return {
        content: [
          {
            type: 'text',
            text: result.refreshFailed
              ? `Failed to refresh models: ${result.error}`
              : `Refreshed ${result.models.length} models`,
          },
        ],
        structuredContent: {
          models: result.models,
          defaultEfforts: EFFORT_LEVELS,
          updatedAt: result.updatedAt,
          refreshed: result.refreshed,
          refreshFailed: result.refreshFailed,
          error: result.error || '',
        },
      };
    }
    const models = await fetchAvailableModels(false);
    return {
      content: [{ type: 'text', text: `Loaded ${models.length} cached models` }],
      structuredContent: {
        models,
        defaultEfforts: EFFORT_LEVELS,
        updatedAt: cachedModelsAt || 0,
        refreshed: false,
        refreshFailed: false,
      },
    };
  }

  if (name === 'gc_stop_agent') {
    const scope = String(args.scope || 'group');
    if (scope === 'dm') {
      const dm = getDm(args.dmId);
      if (!dm) throw new Error('Direct chat not found.');
      const session = getDmSession(dm, args.sessionId);
      const runKey = getDmRunKey(dm.id, session.id);
      const stopped = requestStopRun(runKey);
      if (stopped) {
        setDmSessionActivity(dm.id, session.id, '正在终止…', 'queued');
      }
      return {
        content: [{ type: 'text', text: stopped ? `Stopping ${dm.agentName}` : 'No active run' }],
        structuredContent: { ...getPublicState(), stopped },
      };
    }
    const group = getGroup(args.groupId);
    const session = getGroupSession(group, args.sessionId);
    const agentName = String(args.agentName || '').trim();
    if (!agentName) throw new Error('Missing agentName.');
    const runKey = getGroupRunKey(group.id, session.id, agentName);
    const stopped = requestStopRun(runKey);
    if (stopped) {
      setGroupAgentActivity(group.id, session.id, agentName, '正在终止…', 'queued');
    }
    return {
      content: [{ type: 'text', text: stopped ? `Stopping ${agentName}` : 'No active run' }],
      structuredContent: { ...getPublicState(), stopped },
    };
  }

  if (name === 'gc_set_agent_model') {
    const scope = String(args.scope || 'group');
    const rawModel = String(args.model || '').trim();
    if (rawModel === MODEL_LOADING_PLACEHOLDER) {
      throw new Error('模型列表尚未加载，请先点击刷新或选择有效模型。');
    }
    const nextModel = isValidModelId(rawModel) ? rawModel : '';
    const rawEffort = String(args.effort || '').trim().toLowerCase();
    const nextEffort = EFFORT_LEVELS.includes(rawEffort) ? rawEffort : '';

    if (scope === 'dm') {
      const dm = getDm(args.dmId);
      if (!dm) throw new Error('Direct chat not found.');
      const session = getDmSession(dm, args.sessionId);
      session.model = nextModel;
      session.effort = nextEffort;
      setSavedAgentModel(dm.agentName, nextModel, nextEffort);
      clearAgentCircuitBreaker(dm.agentName);
      saveState();
      return {
        content: [
          {
            type: 'text',
            text: `Updated DM session model=${nextModel || 'default'}, effort=${nextEffort || 'default'}`,
          },
        ],
        structuredContent: getPublicState(),
      };
    }

    const group = getGroup(args.groupId);
    const agentName = String(args.agentName || '').trim();
    const member = group.members.find((m) => m.name === agentName);
    if (!member) {
      throw new Error(`Member "${agentName}" is not in this group.`);
    }
    member.model = nextModel;
    member.effort = nextEffort;
    setSavedAgentModel(member.name, nextModel, nextEffort);
    clearAgentCircuitBreaker(member.name);
    saveState();
    return {
      content: [
        {
          type: 'text',
          text: `Updated ${member.name} model=${nextModel || 'default'}, effort=${nextEffort || 'default'}`,
        },
      ],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_fork_session') {
    const scope = String(args.scope || 'group');
    const messageId = String(args.messageId || '').trim();
    if (!messageId) throw new Error('Missing messageId.');
    const now = Date.now();

    if (scope === 'dm') {
      const dm = getDm(args.dmId);
      if (!dm) throw new Error('Direct chat not found.');
      const srcSession = getDmSession(dm, args.sessionId);
      const msgs = Array.isArray(srcSession.messages) ? srcSession.messages : [];
      const idx = msgs.findIndex((m) => m.id === messageId);
      if (idx < 0) throw new Error('未找到要分叉的消息。');

      const forkedMessages = cloneJsonSafe(msgs.slice(0, idx + 1));
      const newSession = makeNewDmSession({
        mode: srcSession.mode || 'standalone',
        title: makeForkTitle(srcSession.title),
        workspaceDir: srcSession.workspaceDir || '',
        model: srcSession.model || '',
        effort: srcSession.effort || '',
      });
      newSession.sourceGroupId = srcSession.sourceGroupId || null;
      newSession.sourceGroupSessionId = srcSession.sourceGroupSessionId || null;
      newSession.sourceGroupName = srcSession.sourceGroupName || '';
      newSession.sourceGroupMsgCount = Number(srcSession.sourceGroupMsgCount) || 0;
      newSession.sourceGroupAnnVer = Number(srcSession.sourceGroupAnnVer) || 0;
      newSession.seededAnnouncement = srcSession.seededAnnouncement || '';
      newSession.seededGroupTranscript = srcSession.seededGroupTranscript || '';
      newSession.seededGroupFilesNote = srcSession.seededGroupFilesNote || '';
      newSession.seededForkTranscript = formatMessagesAsTranscript(forkedMessages);
      newSession.forkedFromSessionId = srcSession.id;
      newSession.forkedFromTitle = srcSession.title || '原会话';

      const srcDir = getDmSessionFilesDir(dm.id, srcSession.id);
      const dstDir = getDmSessionFilesDir(dm.id, newSession.id);
      const srcDirPrefix = normalizePathKey(srcDir) + path.sep;
      const clonedFiles = [];
      for (const f of srcSession.files || []) {
        if (!f || !f.path) continue;
        const nextF = cloneJsonSafe(f);
        try {
          if (fs.existsSync(f.path) && normalizePathKey(f.path).startsWith(srcDirPrefix)) {
            const dstPath = path.join(dstDir, path.basename(f.path));
            fs.copyFileSync(f.path, dstPath);
            nextF.path = dstPath;
          }
        } catch {
          // Keep original path reference if copy fails
        }
        clonedFiles.push(nextF);
      }
      newSession.files = clonedFiles;
      newSession.messages = [
        ...forkedMessages,
        {
          id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'system',
          sender: 'system',
          text: `已从「${newSession.forkedFromTitle}」的此处分叉为新会话（后续对话将在此分支独立进行，原会话不受影响）`,
          timestamp: now,
        },
      ];
      newSession.createdAt = now;
      newSession.updatedAt = now;
      dm.sessions.unshift(newSession);
      dm.activeSessionId = newSession.id;
      dm.updatedAt = now;
      saveState();
      return {
        content: [{ type: 'text', text: `Forked DM session ${newSession.title}` }],
        structuredContent: getPublicState(),
      };
    }

    const group = getGroup(args.groupId);
    const srcSession = getGroupSession(group, args.sessionId);
    const msgs = Array.isArray(srcSession.messages) ? srcSession.messages : [];
    const idx = msgs.findIndex((m) => m.id === messageId);
    if (idx < 0) throw new Error('未找到要分叉的消息。');

    const forkedMessages = cloneJsonSafe(msgs.slice(0, idx + 1));
    const newSession = makeNewGroupSession(makeForkTitle(srcSession.title));
    newSession.forkHistoryEndIndex = forkedMessages.length;
    newSession.forkedFromSessionId = srcSession.id;
    newSession.forkedFromTitle = srcSession.title || '原会话';
    newSession.messages = [
      ...forkedMessages,
      {
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: `已从「${newSession.forkedFromTitle}」的此处分叉为新会话（后续对话将在此分支独立进行，原会话不受影响）`,
        timestamp: now,
      },
    ];
    newSession.createdAt = now;
    newSession.updatedAt = now;
    group.sessions.unshift(newSession);
    group.activeSessionId = newSession.id;
    group.updatedAt = now;
    saveState();
    return {
      content: [{ type: 'text', text: `Forked group session ${newSession.title}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_group_create_session') {
    const group = getGroup(args.groupId);
    const rawTitle = String(args.title || '').trim();
    const session = makeNewGroupSession(rawTitle || '新会话');
    group.sessions.unshift(session);
    group.activeSessionId = session.id;
    group.updatedAt = session.createdAt;
    saveState();
    return {
      content: [{ type: 'text', text: `Created group session ${session.title}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_group_select_session') {
    const group = getGroup(args.groupId);
    const sessionId = String(args.sessionId || '').trim();
    const found = (group.sessions || []).find((s) => s.id === sessionId);
    if (found) {
      group.activeSessionId = found.id;
      saveState();
    }
    return {
      content: [{ type: 'text', text: 'OK' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_group_delete_session') {
    const group = getGroup(args.groupId);
    const sessionId = String(args.sessionId || '').trim();
    group.sessions = (group.sessions || []).filter((s) => s.id !== sessionId);
    clearGroupSessionPending(group.id, sessionId);
    if (group.sessions.length === 0) {
      const fresh = makeNewGroupSession('默认会话');
      group.sessions.push(fresh);
      group.activeSessionId = fresh.id;
    } else if (group.activeSessionId === sessionId) {
      const sorted = [...group.sessions].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      group.activeSessionId = sorted[0].id;
    }
    saveState();
    return {
      content: [{ type: 'text', text: 'Deleted group session' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_dm_delete_file') {
    const dm = getDm(args.dmId);
    if (!dm) throw new Error('Direct chat not found.');
    const session = getDmSession(dm, args.sessionId);
    const fileId = String(args.fileId || '').trim();
    const record = (session.files || []).find((f) => f.id === fileId);
    if (record) {
      // Only delete from disk if the file is managed inside plugin dm_files directory
      try {
        if (record.path && fs.existsSync(record.path)) {
          const dmRootKey = normalizePathKey(dmFilesRootDir) + path.sep;
          const fileKey = normalizePathKey(record.path);
          if (fileKey.startsWith(dmRootKey)) {
            fs.unlinkSync(record.path);
          }
        }
      } catch {
        // ignore
      }
      session.files = (session.files || []).filter((f) => f.id !== fileId);
      saveState();
    }
    return {
      content: [{ type: 'text', text: 'Deleted DM file' }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_set_agent_avatar') {
    const agentName = String(args.agentName || '').trim();
    if (!agentName) {
      throw new Error('agentName is required.');
    }
    if (!state.agentAvatars || typeof state.agentAvatars !== 'object') {
      state.agentAvatars = {};
    }
    const existing = state.agentAvatars[agentName] || {};

    if (args.reset) {
      if (existing.avatarImagePath) {
        removeAvatarFileSafe(existing.avatarImagePath);
      }
      delete state.agentAvatars[agentName];
      saveState();
      return {
        content: [{ type: 'text', text: `Reset avatar for ${agentName}` }],
        structuredContent: getPublicState(),
      };
    }

    const next = { ...existing };

    if (args.clearImage) {
      if (next.avatarImagePath) {
        removeAvatarFileSafe(next.avatarImagePath);
      }
      delete next.avatarImagePath;
    }

    if (typeof args.imageBase64 === 'string' && args.imageBase64.trim()) {
      const cleaned = args.imageBase64.replace(/^data:[^;]+;base64,/i, '').trim();
      const rawExt = String(args.imageExt || '.png').trim().toLowerCase();
      const ext = rawExt.startsWith('.') ? rawExt : `.${rawExt}`;
      if (!AVATAR_MIME_BY_EXT[ext]) {
        throw new Error(`Unsupported avatar image format: ${ext}`);
      }
      const buf = Buffer.from(cleaned, 'base64');
      if (buf.length === 0) {
        throw new Error('Avatar image data is empty.');
      }
      if (buf.length > MAX_AVATAR_BYTES) {
        throw new Error(`Avatar image exceeds ${MAX_AVATAR_BYTES / (1024 * 1024)} MB limit.`);
      }
      const safeName = agentName.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'agent';
      const fileName = `${safeName}_${Date.now()}${ext}`;
      fs.mkdirSync(avatarsRootDir, { recursive: true });
      const filePath = path.join(avatarsRootDir, fileName);
      fs.writeFileSync(filePath, buf);
      if (existing.avatarImagePath && path.resolve(existing.avatarImagePath) !== path.resolve(filePath)) {
        removeAvatarFileSafe(existing.avatarImagePath);
      }
      next.avatarImagePath = filePath;
    }

    if (typeof args.avatarText === 'string') {
      const trimmed = args.avatarText.trim().slice(0, 2);
      if (trimmed) {
        next.avatarText = trimmed;
      } else {
        delete next.avatarText;
      }
    }

    if (typeof args.avatarColor === 'string') {
      const color = args.avatarColor.trim();
      if (!color) {
        delete next.avatarColor;
      } else if (/^#[0-9a-fA-F]{3,8}$/.test(color)) {
        next.avatarColor = color;
      } else {
        throw new Error(`Invalid avatar color: ${color}`);
      }
    }

    if (next.avatarText || next.avatarColor || next.avatarImagePath) {
      state.agentAvatars[agentName] = next;
    } else {
      delete state.agentAvatars[agentName];
    }

    saveState();
    return {
      content: [{ type: 'text', text: `Updated avatar for ${agentName}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_set_free_mode') {
    const group = getGroup(args.groupId);
    const activeSession = getGroupSession(group);
    const enabled = Boolean(args.enabled);
    const prev = Boolean(group.freeMode);
    if (prev !== enabled) {
      const now = Date.now();
      group.freeMode = enabled;
      if (!enabled) {
        for (const s of group.sessions || []) {
          resetFreeModeSession(group.id, s.id);
        }
      }
      activeSession.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: enabled
          ? `已开启自由讨论模式（带 @ 直接唤起对应成员；不带 @ 则举手摇色子轮流接力，最多 ${getGroupFreeModeMaxRounds(group)} 轮）`
          : '已关闭自由讨论模式（恢复常规群聊模式）',
        timestamp: now,
      });
      activeSession.updatedAt = now;
      group.updatedAt = now;
      saveState();
    }
    return {
      content: [{ type: 'text', text: `Set freeMode=${enabled}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_free_mode_control') {
    const group = getGroup(args.groupId);
    const session = getGroupSession(group, args.sessionId);
    const action = String(args.action || '').trim();
    const rt = getFreeModeRuntime(group.id, session.id);

    if (action === 'pause') {
      abortFreeModeBidding(rt);
      rt.generation += 1;
      rt.paused = true;
      rt.phase = 'paused';
      rt.biddingAgents = [];
      rt.statusText = '已暂停自由接力（可点击继续或直接发言）';
      return {
        content: [{ type: 'text', text: 'Paused free discussion relay' }],
        structuredContent: getPublicState(),
      };
    }

    if (action === 'continue') {
      if (!group.freeMode || group.members.length === 0) {
        return {
          content: [{ type: 'text', text: 'Free mode not enabled or no members' }],
          structuredContent: getPublicState(),
        };
      }
      const freshRt = resetFreeModeSession(group.id, session.id, { keepMissCounts: true });
      freshRt.round = 1;
      const lastAgentMsg = [...(session.messages || [])]
        .reverse()
        .find((m) => m.role === 'agent' && !m.error);
      const excludeName =
        group.members.length > 1 && lastAgentMsg?.sender ? lastAgentMsg.sender : '';
      startFreeModeBidding(group.id, session.id, {
        expectedGen: freshRt.generation,
        targetMessageIndex: session.messages.length,
        excludeAgentName: excludeName,
        isUserInitiated: false,
      });
      return {
        content: [{ type: 'text', text: 'Continued free discussion for +6 rounds' }],
        structuredContent: getPublicState(),
      };
    }

    throw new Error(`Unsupported free mode action: ${action}`);
  }

  if (name === 'gc_update_free_mode_config') {
    const group = getGroup(args.groupId);
    const rawNum = Number(args.maxRounds);
    if (
      !Number.isFinite(rawNum) ||
      !Number.isInteger(rawNum) ||
      rawNum < FREE_MODE_MIN_ROUNDS ||
      rawNum > FREE_MODE_MAX_ROUNDS_LIMIT
    ) {
      throw new Error(
        `最大接力轮数需为 ${FREE_MODE_MIN_ROUNDS}～${FREE_MODE_MAX_ROUNDS_LIMIT} 之间的整数`,
      );
    }
    const prev = getGroupFreeModeMaxRounds(group);
    group.freeModeMaxRounds = rawNum;
    for (const s of group.sessions || []) {
      const rt = freeModeRuntimeBySession.get(getFreeModeKey(group.id, s.id));
      if (rt) {
        rt.maxRounds = rawNum;
        if (rt.exhausted && rt.round < rawNum) {
          rt.exhausted = false;
          rt.phase = 'paused';
          rt.statusText = `最大接力轮数已调整为 ${rawNum} 轮（点击可继续）`;
        }
      }
    }
    if (prev !== rawNum) {
      const now = Date.now();
      const activeSession = getGroupSession(group);
      activeSession.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: `已调整自由讨论参数：无人类插话最大接力轮数设为 ${rawNum} 轮`,
        timestamp: now,
      });
      activeSession.updatedAt = now;
      group.updatedAt = now;
    }
    saveState();
    return {
      content: [{ type: 'text', text: `Updated freeModeMaxRounds=${rawNum}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_set_notifications_enabled') {
    const enabled = Boolean(args.enabled);
    state.notificationsEnabled = enabled;
    saveState();
    return {
      content: [{ type: 'text', text: `Set notificationsEnabled=${enabled}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_set_unrestricted_mode') {
    const scope = String(args.scope || 'group');
    const enabled = Boolean(args.enabled);
    const now = Date.now();

    if (scope === 'dm') {
      const dm = getDm(args.dmId);
      if (!dm) throw new Error('Direct chat not found.');
      const session = getDmSession(dm);
      if (Boolean(dm.unrestrictedMode) !== enabled) {
        dm.unrestrictedMode = enabled;
        session.messages.push({
          id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
          role: 'system',
          sender: 'system',
          text: enabled
            ? '已开启无限制模式（默认自动通过所有权限申请）'
            : '已关闭无限制模式（恢复工具权限确认）',
          timestamp: now,
        });
        session.updatedAt = now;
        dm.updatedAt = now;
        saveState();
      }
      if (enabled) {
        autoApprovePendingPermissionsMatching((e) => e.scope === 'dm' && e.dmId === dm.id);
      }
      return {
        content: [{ type: 'text', text: `Set DM unrestrictedMode=${enabled}` }],
        structuredContent: getPublicState(),
      };
    }

    const group = getGroup(args.groupId);
    const activeSession = getGroupSession(group);
    const prev = Boolean(group.unrestrictedMode);
    group.unrestrictedMode = enabled;
    state.defaultUnrestrictedMode = enabled;
    if (prev !== enabled) {
      activeSession.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'system',
        sender: 'system',
        text: enabled
          ? '已开启无限制模式（默认自动通过所有权限申请，新建群聊也将默认开启）'
          : '已关闭无限制模式（恢复工具权限确认）',
        timestamp: now,
      });
      activeSession.updatedAt = now;
      group.updatedAt = now;
    }
    saveState();
    if (enabled) {
      autoApprovePendingPermissionsMatching((e) => e.scope === 'group' && e.groupId === group.id);
    }
    return {
      content: [{ type: 'text', text: `Set group unrestrictedMode=${enabled}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_respond_permission') {
    const permId = String(args.permId || '').trim();
    const optionId = String(args.optionId || '').trim();
    const entry = pendingPermissionRequests.get(permId);
    if (!entry) {
      return {
        content: [{ type: 'text', text: 'Permission request already handled or expired' }],
        structuredContent: getPublicState(),
      };
    }
    entry.resolve(optionId || null);
    return {
      content: [{ type: 'text', text: `Responded to permission ${permId} with ${optionId}` }],
      structuredContent: getPublicState(),
    };
  }

  if (name === 'gc_submit_questionnaire') {
    const scope = String(args.scope || 'group');
    const messageId = String(args.messageId || '').trim();
    const questionnaireId = String(args.questionnaireId || '').trim();
    const skipped = Boolean(args.skipped);
    const rawAnswers = Array.isArray(args.answers) ? args.answers : [];
    const now = Date.now();

    const buildNormalizedAnswers = (q) =>
      (q.questions || []).map((item, idx) => {
        const found = rawAnswers.find((a) => Number(a?.questionIndex) === idx) || rawAnswers[idx] || {};
        const selected = Array.isArray(found.selected)
          ? found.selected.map((s) => String(s || '').trim()).filter(Boolean)
          : [];
        const customText = String(found.customText || '').trim();
        return {
          questionIndex: idx,
          question: item.question,
          selected,
          customText,
        };
      });

    const formatAnswerText = (q, normalized, isSkipped) => {
      if (isSkipped) {
        return `已跳过「${q.title}」，请按你的默认建议继续。`;
      }
      const lines = [`已完成「${q.title}」：`];
      for (let i = 0; i < normalized.length; i++) {
        const a = normalized[i];
        const parts = [...a.selected];
        if (a.customText) parts.push(a.customText);
        const ans = parts.length > 0 ? parts.join('、') : '（未选择）';
        lines.push(`${i + 1}. ${a.question} → ${ans}`);
      }
      return lines.join('\n');
    };

    if (scope === 'dm') {
      const dm = getDm(args.dmId);
      if (!dm) throw new Error('Direct chat not found.');
      const session = getDmSession(dm, args.sessionId);
      const msg = (session.messages || []).find(
        (m) =>
          m.id === messageId &&
          m.questionnaire &&
          (!questionnaireId || m.questionnaire.id === questionnaireId),
      );
      if (!msg || !msg.questionnaire) {
        throw new Error('未找到对应的问卷');
      }
      if (msg.questionnaire.status !== 'pending') {
        return {
          content: [{ type: 'text', text: 'Questionnaire already submitted' }],
          structuredContent: getPublicState(),
        };
      }
      const normalized = buildNormalizedAnswers(msg.questionnaire);
      msg.questionnaire.status = skipped ? 'skipped' : 'submitted';
      msg.questionnaire.answers = normalized;
      msg.questionnaire.submittedAt = now;

      const summaryText = formatAnswerText(msg.questionnaire, normalized, skipped);
      session.messages.push({
        id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
        role: 'user',
        sender: '我',
        text: summaryText,
        questionnaireRef: {
          questionnaireId: msg.questionnaire.id,
          title: msg.questionnaire.title,
          agentName: dm.agentName,
        },
        images: [],
        attachments: [],
        timestamp: now,
      });
      session.updatedAt = now;
      dm.updatedAt = now;
      dm.unreadCount = 0;
      saveState();

      const key = `${dm.id}::${session.id}`;
      pendingDmSessions.add(key);
      setDmSessionActivity(dm.id, session.id, '已收到问卷结果，正在思考…', 'thinking');
      enqueueForDmSession(dm.id, session.id, (sig) =>
        runDmReply(dm.id, session.id, summaryText, sig),
      );

      return {
        content: [{ type: 'text', text: `Submitted questionnaire to ${dm.agentName}` }],
        structuredContent: getPublicState(),
      };
    }

    const group = getGroup(args.groupId);
    const session = getGroupSession(group, args.sessionId);
    const msg = (session.messages || []).find(
      (m) =>
        m.id === messageId &&
        m.questionnaire &&
        (!questionnaireId || m.questionnaire.id === questionnaireId),
    );
    if (!msg || !msg.questionnaire) {
      throw new Error('未找到对应的群问卷');
    }
    if (msg.questionnaire.status !== 'pending') {
      return {
        content: [{ type: 'text', text: 'Questionnaire already submitted' }],
        structuredContent: getPublicState(),
      };
    }

    const normalized = buildNormalizedAnswers(msg.questionnaire);
    msg.questionnaire.status = skipped ? 'skipped' : 'submitted';
    msg.questionnaire.answers = normalized;
    msg.questionnaire.submittedAt = now;

    const targetAgentName = msg.questionnaire.agentName || msg.sender;
    const summaryText = formatAnswerText(msg.questionnaire, normalized, skipped);
    session.messages.push({
      id: `m_${now}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      sender: '我',
      text: summaryText,
      questionnaireRef: {
        questionnaireId: msg.questionnaire.id,
        title: msg.questionnaire.title,
        agentName: targetAgentName,
      },
      images: [],
      attachments: [],
      timestamp: now,
    });
    session.updatedAt = now;
    group.updatedAt = now;
    group.unreadCount = 0;
    const targetMessageIndex = session.messages.length;
    saveState();

    const targetMember = group.members.find((m) => m.name === targetAgentName);
    if (targetMember) {
      let fmCtx = null;
      if (group.freeMode) {
        const rt = resetFreeModeSession(group.id, session.id);
        rt.waveRemaining = 1;
        fmCtx = { generation: rt.generation };
      }
      const pSet = getPendingSet(group.id, session.id);
      pSet.add(targetMember.name);
      setGroupAgentActivity(
        group.id,
        session.id,
        targetMember.name,
        '已收到问卷结果，正在思考…',
        'thinking',
      );
      enqueueForAgent(group.id, session.id, targetMember.name, (sig) =>
        runAgentReply(group.id, session.id, targetMember.name, targetMessageIndex, 0, null, sig, fmCtx),
      );
    }

    return {
      content: [{ type: 'text', text: `Submitted group questionnaire to ${targetAgentName}` }],
      structuredContent: getPublicState(),
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);
