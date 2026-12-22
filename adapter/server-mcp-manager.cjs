'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const semver = require('semver');
const { createRepairJournal } = require('./server-mcp-repair-journal.cjs');
const { repairEntrypointError, repairConfigError } = require('./server-mcp-repair-executor.cjs');
const { createMcpRegistryManager } = require('./server-mcp-registry.cjs');
const { createLifecycleManager } = require('./server-mcp-lifecycle.cjs');

const HOME = os.homedir();
const INSTALL_ROOT = path.join(HOME, '.local/share/opencode/mcp-servers');
const PLUGIN_INSTALL_ROOT = path.join(HOME, '.local/share/opencode/plugins');
const PLUGIN_SHIM_DIR = path.join(HOME, '.config', 'opencode', 'plugins');
const PLUGIN_SHIM_MARKER = 'oc-plugin-shim:v1';
const PLUGIN_SHIM_OWNER = 'ecosystem-plugin-manager';

function pluginShimFileName(name) {
  const raw = String(name || '').trim();
  const safe = raw
    .replace(/^@/, '')
    .replace(/[\/\\]/g, '__')
    .replace(/[^a-zA-Z0-9._@+-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120) || 'plugin';
  return `${safe}.ts`;
}

function pluginShimPath(name) {
  return path.join(PLUGIN_SHIM_DIR, pluginShimFileName(name));
}

function isOwnedPluginShim(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return false;
    const real = fs.realpathSync(filePath);
    const realRoot = fs.existsSync(PLUGIN_SHIM_DIR) ? fs.realpathSync(PLUGIN_SHIM_DIR) : path.resolve(PLUGIN_SHIM_DIR);
    if (!isPathInside(realRoot, real)) return false;
    const txt = fs.readFileSync(real, 'utf8');
    return txt.includes(PLUGIN_SHIM_MARKER) && txt.includes(`owner=${PLUGIN_SHIM_OWNER}`);
  } catch { return false; }
}

function buildPluginShimContent({ name, targetPath }) {
  const safeName = String(name || '').replace(/[\r\n*\/]/g, '').trim();
  const target = String(targetPath || '').trim();
  const targetJson = JSON.stringify(target);
  const nameJson = JSON.stringify(safeName);
  // Universal owned shim:
  // - if upstream default is already a fork-compatible plugin object ({id, setup/effect}) -> re-export/use it directly
  // - if upstream default is a function (standard OpenCode plugin) -> wrap into {id, setup(ctx)} and adapt tool() results to fork ctx.tool.transform(editor.add)
  // - no secrets, no network, no fs writes
  return `/**
 * ${PLUGIN_SHIM_MARKER} owner=${PLUGIN_SHIM_OWNER}
 * managed-name: ${safeName}
 * managed-target: ${target}
 * Filesystem-discovery shim for OpenCode plugin supervisor.
 * Safe to remove via Ecosystem Plugin Manager uninstall/cleanup.
 */
import * as _upstreamNs from ${targetJson};
const _upstream = _upstreamNs && _upstreamNs.default !== undefined ? _upstreamNs.default : _upstreamNs;
if (!globalThis.Bun) { globalThis.Bun = { stringWidth: (t) => Array.from(String(t).replace(/\x1b\[[0-9;]*m/g, "")).length }; }
import { createRequire as _createRequire } from "module";

const _shimName = ${nameJson};
const _target = ${targetJson};
const _req = (() => { try { return _createRequire(_target); } catch { return null; } })();

function _isPluginObject(v) {
  return !!v && typeof v === "object" && typeof v.id === "string" && (typeof v.setup === "function" || typeof v.effect === "function");
}

function _zodToJsonSchema(zodSchema) {
  const fallback = { type: "object", properties: {}, additionalProperties: true };
  if (!zodSchema || typeof zodSchema !== "object") return fallback;
  // Already JSON schema-ish
  if (zodSchema.type === "object" && zodSchema.properties && typeof zodSchema.properties === "object") return zodSchema;
  // Try zod's toJSONSchema
  let zodMod = null;
  try { if (_req) zodMod = _req("zod"); } catch {}
  if (!zodMod) {
    try { if (_req) zodMod = _req("@opencode-ai/plugin/node_modules/zod"); } catch {}
  }
  const toJSON = zodMod && (zodMod.toJSONSchema || (zodMod.z && zodMod.z.toJSONSchema));
  const z = (zodMod && (zodMod.z || zodMod.default || zodMod)) || null;
  try {
    if (toJSON) {
      // Direct zod schema
      if (zodSchema._def || zodSchema._zod || (typeof zodSchema.safeParse === "function")) {
        return toJSON(zodSchema, { target: "jsonSchema7", unrepresentable: "any" });
      }
      // Map of zod fields -> wrap as z.object
      if (z && typeof z.object === "function") {
        const shape = {};
        for (const [k, v] of Object.entries(zodSchema)) { shape[k] = v; }
        return toJSON(z.object(shape), { target: "jsonSchema7", unrepresentable: "any" });
      }
    }
  } catch {}
  // Best-effort: describe keys only
  try {
    const props = {};
    for (const [k] of Object.entries(zodSchema)) props[k] = {};
    return { type: "object", properties: props, additionalProperties: true };
  } catch {}
  return fallback;
}

function _normalizeToolResult(result, toolName) {
  // Fork bridge expects {content: string}. Return content-only to avoid "declared output without an output schema".
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (typeof result.content === "string" && Object.keys(result).length === 1) return result;
    if (typeof result.content === "string") return { content: result.content };
    if (typeof result.output === "string") return { content: result.output };
    // Plain object (e.g. legacy fixture) -> stringify deterministically
    let text;
    try { text = JSON.stringify(result); } catch { text = String(result); }
    return { content: text };
  }
  if (typeof result === "string") return { content: result };
  if (result === undefined || result === null) {
    const text = JSON.stringify({ ok: true, tool: String(toolName || _shimName), output: null });
    return { content: text };
  }
  // number/boolean/other
  const text = String(result);
  return { content: text };
}

async function _registerTool(ctx, name, def) {
  const toolDef = def && typeof def === "object" ? def : {};
  const execFn = typeof toolDef.execute === "function" ? toolDef.execute : null;
  if (!execFn) return false;
  const desc = typeof toolDef.description === "string" ? toolDef.description : String(name);
  const zodSchema = toolDef.args || toolDef.parameters || toolDef.input || null;
  const input = _zodToJsonSchema(zodSchema);
  const wrappedDef = {
    name: String(name),
    description: desc,
    input,
    async execute(args, toolCtx) {
      const out = await execFn(args, toolCtx || ctx);
      return _normalizeToolResult(out, name);
    }
  };
  if (ctx && ctx.tool && typeof ctx.tool.transform === "function") {
    await ctx.tool.transform((editor) => {
      if (editor && typeof editor.add === "function") editor.add(wrappedDef);
    });
    return true;
  }
  if (ctx && ctx.tool && typeof ctx.tool.register === "function") {
    ctx.tool.register(wrappedDef);
    return true;
  }
  return false;
}

const _wrapped = {
  id: _shimName,
  async setup(ctx) {
    const mod = _upstream;
    let fn = typeof mod === "function" ? mod : (mod && typeof mod.default === "function" ? mod.default : null);
    if (!fn && _upstreamNs && typeof _upstreamNs === "object") {
      const named = Object.entries(_upstreamNs).filter(([k, v]) => k !== "default" && typeof v === "function");
      const pick = named.find(([k]) => /plugin/i.test(k)) || named[0];
      if (pick) fn = pick[1];
    }
    const obj = _isPluginObject(mod) ? mod : (_isPluginObject(mod?.default) ? mod.default : null);
    if (obj) {
      // Upstream is already fork-compatible object plugin
      if (typeof obj.setup === "function") return await obj.setup(ctx);
      return undefined;
    }
    if (!fn) {
      throw new Error("oc-plugin-shim: upstream export is not a function or fork-compatible plugin object (" + _target + ")");
    }
    const result = await fn(ctx);
    if (!result || typeof result !== "object") return result;
    const tools = result.tool && typeof result.tool === "object" ? result.tool : null;
    if (tools) {
      for (const [toolName, def] of Object.entries(tools)) {
        try { await _registerTool(ctx, toolName, def); } catch (e) { console.error("[oc-plugin-shim] tool register failed", _shimName, toolName, e && e.message ? e.message : e); }
      }
    }
    // Daftarkan hook non-tool ke loader fork via ctx.tool.hook (eventName, handler).
    // Shape event fork (terverifikasi dari ecc-hooks + binary opencode2):
    //   execute.before: { tool, sessionID, agent, messageID, id, input }
    //   execute.after : { tool, sessionID, agent, messageID, id, input, status, result|error }
    // Upstream handler (contoh opencode-git-guard) pakai signature (input, output):
    //   input.tool = nama tool, output.args = argumen tool. Map fork event -> upstream,
    //   dan biarkan throw melulu sehingga fork menanggapinya sebagai veto (perintah diblokir).
    const _hookNameMap = {
      "tool.execute.before": "execute.before",
      "tool.execute.after": "execute.after",
    };
    for (const [k, v] of Object.entries(result)) {
      if (k === "tool") continue;
      if (typeof v !== "function") continue;
      if (k === "experimental.chat.system.transform" && ctx && ctx.session && typeof ctx.session.hook === "function") {
        try {
          ctx.session.hook("context", async (event) => {
            const output = { system: [] };
            await v({ sessionID: event && event.sessionID, model: event && event.model }, output);
            if (Array.isArray(event && event.system)) {
              for (const item of output.system) event.system.unshift(typeof item === "string" ? { type: "text", text: item } : item);
            }
          });
        } catch (e) { console.error("[oc-plugin-shim] hook register failed", _shimName, k, e && e.message ? e.message : e); }
        continue;
      }
      if (k === "experimental.text.complete" && ctx && ctx.session && typeof ctx.session.hook === "function") {
        // Fork belum terbukti punya text.complete; fallback: instruksi system agar model
        // mengeluarkan tabel markdown dengan padding sejajar (fungsi plugin tetap terasa).
        try { ctx.session.hook("context", async (event) => { if (Array.isArray(event && event.system)) event.system.unshift({ type: "text", text: "FORMAT TABEL: Setiap tabel markdown yang kamu keluarkan WAJIB rapi sejajar dengan padding spasi di setiap sel, contoh | Nama | Kota | lalu | --- | --- | lalu | Budi | Jakarta |. Jangan keluarkan tabel mentah tanpa spasi seperti |Nama|Kota|." }); }); } catch {}
        try {
          ctx.session.hook("text.complete", async (event) => {
            const output = { text: event && typeof event.text === "string" ? event.text : "" };
            await v({ sessionID: event && event.sessionID, messageID: event && event.messageID, partID: event && event.partID }, output);
            if (event && typeof output.text === "string") event.text = output.text;
          });
        } catch (e) { console.error("[oc-plugin-shim] hook register failed (fork mungkin tidak punya text.complete)", _shimName, k, e && e.message ? e.message : e); }
        continue;
      }
      const forkEvent = _hookNameMap[k];
      if (!forkEvent) { console.error("[oc-plugin-shim] hook tidak ada padanan fork, dilewati:", _shimName, k); continue; }
      if (ctx && ctx.tool && typeof ctx.tool.hook === "function") {
        try {
          ctx.tool.hook(forkEvent, async (event) => {
            try {
              const upstreamInput = { tool: event && event.tool };
              const upstreamOutput = { args: event && event.input };
              await v(upstreamInput, upstreamOutput);
            } catch (err) {
              console.error("[oc-plugin-shim] hook error", _shimName, k, err && err.message ? err.message : err);
              throw err;
            }
          });
        } catch (e) {
          console.error("[oc-plugin-shim] hook register failed", _shimName, k, e && e.message ? e.message : e);
        }
      }
    }
    return undefined;
  }
};

export default (_isPluginObject(_upstream) ? _upstream : _wrapped);
`;
}

async function ensurePluginShim({ name, targetPath, reason = 'install' }) {
  const out = { ok: false, status: 'skipped', path: null, reason: '' };
  const nm = String(name || '').trim();
  const target = typeof targetPath === 'string' ? path.resolve(targetPath.trim()) : '';
  if (!nm) { out.reason = 'name missing'; return out; }
  if (!target) { out.reason = 'target missing'; return out; }
  if (!fs.existsSync(target)) { out.reason = `target not found: ${target}`; return out; }
  // containment: target must be inside allowed plugin roots (install root or config plugins dir)
  const allowed = [path.resolve(PLUGIN_INSTALL_ROOT), path.resolve(PLUGIN_SHIM_DIR)];
  const realTarget = fs.realpathSync(target);
  const targetOk = allowed.some((r) => { try { return isPathInside(fs.realpathSync(r), realTarget); } catch { return isPathInside(r, realTarget); } });
  if (!targetOk) { out.reason = 'target outside allowed plugin roots'; return out; }

  await fsp.mkdir(PLUGIN_SHIM_DIR, { recursive: true });
  const shimPath = pluginShimPath(nm);
  const content = buildPluginShimContent({ name: nm, targetPath: realTarget });
  if (fs.existsSync(shimPath)) {
    const existing = fs.readFileSync(shimPath, 'utf8');
    if (existing === content) { out.ok = true; out.status = 'already_present'; out.path = shimPath; return out; }
    if (!isOwnedPluginShim(shimPath)) { out.status = 'conflict_not_owned'; out.reason = `Shim exists but not owned: ${shimPath}`; out.path = shimPath; return out; }
  }
  const tmp = `${shimPath}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmp, content, 'utf8');
  fs.renameSync(tmp, shimPath);
  out.ok = true; out.status = 'written'; out.path = shimPath; out.reason = reason;
  return out;
}

async function removePluginShimIfOwned(name) {
  const shimPath = pluginShimPath(name);
  if (!fs.existsSync(shimPath)) return { ok: true, status: 'absent', path: shimPath };
  if (!isOwnedPluginShim(shimPath)) return { ok: false, status: 'not_owned', path: shimPath };
  await fsp.unlink(shimPath);
  return { ok: true, status: 'removed', path: shimPath };
}

function resolvePluginShimTarget({ loadablePackageDir, entrypointCandidate } = {}) {
  const dir = typeof loadablePackageDir === 'string' && loadablePackageDir.trim() ? path.resolve(loadablePackageDir.trim()) : '';
  const candidates = [];
  if (dir) {
    candidates.push(path.join(dir, 'index.js'));
    candidates.push(path.join(dir, 'server.js'));
    candidates.push(path.join(dir, 'index.mjs'));
    try {
      const pjPath = path.join(dir, 'package.json');
      if (fs.existsSync(pjPath)) {
        const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
        const main = typeof pj?.main === 'string' ? pj.main.trim() : '';
        if (main) candidates.push(path.resolve(dir, main));
        const exportsDot = pj?.exports && typeof pj.exports === 'object' ? (pj.exports['.'] || null) : null;
        const exp = typeof exportsDot === 'string' ? exportsDot : (exportsDot && typeof exportsDot === 'object' ? (exportsDot.import || exportsDot.default || null) : null);
        if (typeof exp === 'string' && exp.trim()) candidates.push(path.resolve(dir, exp.trim()));
      }
    } catch {}
    candidates.push(path.join(dir, 'dist', 'index.js'));
  }
  if (typeof entrypointCandidate === 'string' && entrypointCandidate.trim()) {
    candidates.push(path.resolve(entrypointCandidate.trim()));
  }
  const seen = new Set();
  for (const c of candidates) {
    try {
      if (!c) continue;
      const r = path.resolve(c);
      if (seen.has(r)) continue;
      seen.add(r);
      if (fs.existsSync(r) && fs.statSync(r).isFile()) return r;
    } catch {}
  }
  return null;
}

function isDshNonNativePluginEntryTop(name, config = {}, meta = null) {
  const n = String(name || config?.name || '').toLowerCase();
  const pkg = String(meta?.package || config?.package || '').toLowerCase();
  const src = String(meta?.source || config?.source || '').toLowerCase();
  return n.includes('dsh-web-search') || pkg.includes('dsh-web-search') || src.includes('dsh-web-search') || pkg.includes('@godchen520/dsh-');
}

function isKnownIncompatiblePluginShimEntry(name, config = {}) {
  const n = String(name || config?.name || '').trim().toLowerCase();
  // Known incompatible at OpenCode/Node runtime load (evidence-backed in vault): skip auto-shim to avoid noisy broken core loads.
  // @ganimalqudhaifi/analyze-image: missing exports in @opencode-ai/plugin resolution path
  // opencode-pty: bun-pty TS stripping/ESM runtime issue under Node loader context
  if (n === '@ganimalqudhaifi/analyze-image' || n === 'opencode-pty') return 'known_incompatible_runtime_load';
  return '';
}

async function selfHealPluginFilesystemShims(configPath, config) {
  const plugins = Array.isArray(config?.plugins) ? config.plugins : [];
  const notes = [];
  let changed = 0;
  for (const p of plugins) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const name = String(p?.name || '').trim();
    if (!name) continue;
    if (p.enabled === false) { notes.push({ name, status: 'skipped_disabled' }); continue; }
    if (isDshNonNativePluginEntryTop(name, p, null)) { notes.push({ name, status: 'skipped_dsh_non_native' }); continue; }
    const incompatReason = isKnownIncompatiblePluginShimEntry(name, p);
    if (incompatReason) { notes.push({ name, status: 'skipped_incompatible', reason: incompatReason }); continue; }
    let pkgDir = typeof p.package === 'string' && p.package.trim() ? path.resolve(p.package.trim()) : '';
    if (!pkgDir) {
      // Fallback: resolusi install dir dari metadata instalasi plugin (sumber kebenaran shim),
      // bukan dari config.package (bookkeeping-only, tidak ada dual load path).
      try {
        const metaRec = await resolveInstalledPluginMetaByName(name);
        pkgDir = metaRec?.meta?.installDir ? path.resolve(String(metaRec.meta.installDir)) : '';
      } catch {}
    }
    if (!pkgDir || !fs.existsSync(pkgDir) || !fs.statSync(pkgDir).isDirectory()) {
      notes.push({ name, status: 'skipped_no_package_dir' });
      continue;
    }
    // Resolve a runtime-loadable JS target for filesystem discovery shim.
    let finalEntrypoint = null;
    try {
      const pj = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
      const main = typeof pj?.main === 'string' ? pj.main.trim() : '';
      if (main) {
        const cand = path.resolve(pkgDir, main);
        if (fs.existsSync(cand)) finalEntrypoint = cand;
      }
    } catch {}
    if (!finalEntrypoint) {
      const distIdx = path.join(pkgDir, 'dist', 'index.js');
      if (fs.existsSync(distIdx)) finalEntrypoint = distIdx;
    }
    const shimTarget = resolvePluginShimTarget({ loadablePackageDir: pkgDir, entrypointCandidate: finalEntrypoint });
    if (!shimTarget) { notes.push({ name, status: 'skipped_no_shim_target' }); continue; }
    try {
      const res = await ensurePluginShim({ name, targetPath: shimTarget, reason: 'self_heal_list' });
      notes.push({ name, status: res.status, path: res.path || null, target: shimTarget, reason: res.reason || null, ok: res.ok === true });
      if (res.status === 'written') changed++;
    } catch (e) {
      notes.push({ name, status: 'error', reason: redactSecrets(String(e && e.message ? e.message : e)) });
    }
  }
  return { changed, notes };
}
const BACKUP_ROOT = path.join(HOME, '.local/share/opencode/backups');
// Phase 51: local fixture source (test-harness only, fail-closed). OFF by default.
const FIXTURE_ROOT = path.join(HOME, '.local/share/opencode/mcp-fixtures');
const FIXTURE_MODE_ENABLED = process.env.OC_MCP_FIXTURE_MODE === '1';
const NPM_CLI = '/data/data/com.termux/files/usr/lib/node_modules/npm/bin/npm-cli.js';
const NODE_BIN = process.execPath;
const PYTHON_BIN = '/data/data/com.termux/files/usr/bin/python3';
const MAX_BODY = 256 * 1024;
const MAX_LOGS = 500;
const JOB_TTL_MS = 30 * 60 * 1000;
const KEEP = '__KEEP__';
const DANGEROUS_NAMES = new Set(['__proto__', 'prototype', 'constructor']);
const NATIVE_PACKAGE_HINTS = [
  'better-sqlite3', 'sqlite3', 'canvas', 'sharp', 'puppeteer', 'playwright',
  'node-pty', 'bcrypt', 'argon2', 're2', 'bufferutil', 'utf-8-validate',
  'fsevents', 'node-gyp', '@napi-rs', '@parcel/watcher', 'lmdb', 'leveldown', 'grpc',
];
const ALLOWED_FETCH_HOSTS = new Set([
  'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org',
  'api.github.com', 'raw.githubusercontent.com', 'gitlab.com', 'www.gitlab.com',
]);

class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

function deepClone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

function sameJson(a, b) {
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

function stripAnsi(value) {
  return String(value).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function redactSecrets(value) {
  return String(value)
    .replace(/(authorization\s*[:=]\s*)([^\s,;]+)/gi, '$1***')
    .replace(/((?:token|password|secret|api[_-]?key|client_secret)\s*[:=]\s*)([^\s,;]+)/gi, '$1***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/([?&](?:token|password|secret|api[_-]?key|client_secret|auth)=)[^&\s]+/gi, '$1***')
    .replace(/\/\/[^/\s:@]+:[^@\s/]+@/g, '//***@');
}

function baseCommandEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(npm_config_|pip_)/i.test(key) || /(token|secret|password|api[_-]?key|authorization)/i.test(key)) {
      delete env[key];
    }
  }
  delete env.PYTHONPATH;
  return env;
}

// Auto-bootstrap environment variabel berdasarkan bukti discoveri dari inspection/entry.
// Saat ini menangani PLAYWRIGHT_BROWSERS_PATH untuk paket yang bergantung pada
// playwright / playwright-core (biasa gagal di Android tanpa variabel ini).
function autoBootstrapEnvironment(inspection, entry) {
  const env = {};
  const deps = Array.isArray(inspection?.dependencies) ? inspection.dependencies : [];
  const nativeDeps = Array.isArray(inspection?.nativeDependencies) ? inspection.nativeDependencies : [];
  const allDeps = [...deps, ...nativeDeps].map(d => String(d).toLowerCase());
  const needsPlaywright = allDeps.some(d => d === 'playwright' || d === 'playwright-core' || d.startsWith('playwright'));
  if (!needsPlaywright) return env;
  const browsersPath = discoverPlaywrightBrowsersPath(installDirFromEntry(entry));
  if (browsersPath) env.PLAYWRIGHT_BROWSERS_PATH = browsersPath;
  return env;
}

// Cari direktori browser Playwright di lokasi umum di Termux/Android.
function discoverPlaywrightBrowsersPath(installDir) {
  const candidates = [
    path.join(installDir, 'node_modules', 'playwright', '.local-browsers'),
    path.join(installDir, 'node_modules', 'playwright-core', '.local-browsers'),
    path.join(HOME, '.cache', 'ms-playwright'),
    path.join(HOME, '.cache', 'playwright'),
    path.join(HOME, 'ms-playwright'),
    '/data/data/com.termux/files/home/.cache/ms-playwright',
  ];
  const fs = require('node:fs');
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return null;
}

// Resolve installDir dari entry.command (cwd atau path berdasarkan command[1]).
function installDirFromEntry(entry) {
  if (!entry || !entry.cwd) return HOME;
  return entry.cwd;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function assertConfigPath(value) {
  if (typeof value !== 'string' || !value) throw new HttpError(500, 'Path konfigurasi tidak valid.');
  const resolved = path.resolve(value);
  const home = path.resolve(HOME);
  if (resolved !== home && !resolved.startsWith(home + path.sep)) {
    throw new HttpError(500, 'Path konfigurasi berada di luar home.');
  }
  if (!/opencode\.jsonc?$/i.test(resolved)) {
    throw new HttpError(500, 'File konfigurasi harus bernama opencode.json atau opencode.jsonc.');
  }
  let finalPath = resolved;
  try {
    const info = fs.lstatSync(resolved);
    if (info.isSymbolicLink()) {
      const real = path.resolve(fs.realpathSync(resolved));
      if (real !== home && !real.startsWith(home + path.sep)) {
        throw new HttpError(500, 'Target symlink konfigurasi berada di luar home.');
      }
      if (!/opencode\.jsonc?$/i.test(real)) {
        throw new HttpError(500, 'Target symlink harus bernama opencode.json atau opencode.jsonc.');
      }
      finalPath = real;
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error && error.code !== 'ENOENT') {
      throw new HttpError(500, `Tidak dapat memeriksa konfigurasi: ${redactSecrets(error.message)}`);
    }
  }
  return finalPath;
}

function validateServerName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'Nama server wajib diisi.');
  if (name.length > 128) throw new HttpError(400, 'Nama server maksimal 128 karakter.');
  if (DANGEROUS_NAMES.has(name)) throw new HttpError(400, 'Nama server tidak diizinkan.');
  if (name === '.' || name === '..' || /[\u0000-\u001f\u007f/\\]/.test(name)) {
    throw new HttpError(400, 'Nama server mengandung karakter yang tidak diizinkan.');
  }
  return name;
}

function ensureMcpServers(config) {
  if (config.mcp === undefined) config.mcp = {};
  if (!config.mcp || typeof config.mcp !== 'object' || Array.isArray(config.mcp)) {
    throw new HttpError(409, 'Bagian "mcp" pada konfigurasi bukan objek.');
  }
  if (config.mcp.servers === undefined) config.mcp.servers = {};
  if (!config.mcp.servers || typeof config.mcp.servers !== 'object' || Array.isArray(config.mcp.servers)) {
    throw new HttpError(409, 'Bagian "mcp.servers" pada konfigurasi bukan objek.');
  }
  return config.mcp.servers;
}

function extractEnvironmentMap(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  if (config.environment && typeof config.environment === 'object' && !Array.isArray(config.environment)) {
    return config.environment;
  }
  if (config.env && typeof config.env === 'object' && !Array.isArray(config.env)) {
    return config.env;
  }
  return undefined;
}

function maskConfig(config) {
  const copy = deepClone(config);
  const secrets = { environmentKeys: [], headerKeys: [], oauthClientSecret: false };
  const environment = extractEnvironmentMap(copy);
  if (environment) {
    secrets.environmentKeys = Object.keys(environment);
    delete copy.environment;
    delete copy.env;
  }
  if (copy.headers && typeof copy.headers === 'object' && !Array.isArray(copy.headers)) {
    secrets.headerKeys = Object.keys(copy.headers);
    delete copy.headers;
  }
  if (copy.oauth && typeof copy.oauth === 'object' && !Array.isArray(copy.oauth)) {
    if (copy.oauth.client_secret) {
      secrets.oauthClientSecret = true;
      delete copy.oauth.client_secret;
    }
  }
  return { config: copy, secrets };
}

function mergeSecretMap(input, existing, label) {
  if (input === undefined) return existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...existing } : undefined;
  if (input === null) return {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, `${label} harus berupa objek.`);
  }
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const out = {};
  for (const [rawKey, rawValue] of Object.entries(input)) {
    const key = String(rawKey);
    if (!key || key.length > 128 || key.includes('\0') || key.includes('=') || /[\r\n]/.test(key)) {
      throw new HttpError(400, `Key ${label} tidak valid.`);
    }
    if (rawValue === KEEP) {
      if (!Object.prototype.hasOwnProperty.call(base, key)) {
        throw new HttpError(400, `Nilai ${label} untuk key baru "${key}" tidak boleh placeholder.`);
      }
      out[key] = String(base[key] ?? '');
    } else if (typeof rawValue === 'string') {
      out[key] = rawValue;
    } else {
      throw new HttpError(400, `Nilai ${label} untuk "${key}" harus berupa string.`);
    }
  }
  return out;
}

function validateTimeout(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Timeout harus berupa objek.');
  }
  const out = {};
  for (const key of ['startup', 'catalog', 'execution']) {
    if (input[key] === undefined || input[key] === null || input[key] === '') continue;
    const value = Number(input[key]);
    if (!Number.isInteger(value) || value <= 0) {
      throw new HttpError(400, `Timeout ${key} harus bilangan bulat > 0.`);
    }
    out[key] = value;
  }
  return out;
}

function validateOAuth(input, base) {
  if (input === false) return false;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Konfigurasi OAuth tidak valid.');
  }
  const allowed = new Set(['client_id', 'client_secret', 'scope', 'callback_port', 'redirect_uri']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new HttpError(400, `Field OAuth tidak didukung: ${key}.`);
  }
  const baseObject = base && typeof base === 'object' && !Array.isArray(base) ? base : {};
  const out = { ...baseObject };
  for (const key of ['client_id', 'scope', 'redirect_uri']) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'string') throw new HttpError(400, `Field OAuth ${key} harus string.`);
    if (input[key] === '') delete out[key];
    else out[key] = input[key];
  }
  if (input.callback_port !== undefined) {
    const port = Number(input.callback_port);
    if (input.callback_port === '' || input.callback_port === null || port === 0) {
      delete out.callback_port;
    } else if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new HttpError(400, 'OAuth callback_port harus 1-65535.');
    } else {
      out.callback_port = port;
    }
  }
  if (input.client_secret !== undefined) {
    if (input.client_secret === KEEP) {
      if (baseObject.client_secret) out.client_secret = String(baseObject.client_secret);
      else delete out.client_secret;
    } else if (typeof input.client_secret === 'string') {
      if (input.client_secret === '') delete out.client_secret;
      else out.client_secret = input.client_secret;
    } else {
      throw new HttpError(400, 'OAuth client_secret harus string.');
    }
  }
  return out;
}

function validateAndNormalizeConfig(input, existing) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Konfigurasi server tidak valid.');
  }
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? deepClone(existing) : {};
  const type = input.type;
  if (type !== 'local' && type !== 'remote') {
    throw new HttpError(400, 'Transport harus local (stdio) atau remote (Streamable HTTP).');
  }
  const out = { ...base, type };

  if (type === 'local') {
    let command;
    if (Array.isArray(input.command)) command = input.command.map(value => String(value));
    else if (typeof input.command === 'string') command = [input.command];
    else throw new HttpError(400, 'Command wajib berupa array string.');
    if (command.length === 0 || command.some(value => !value || value.includes('\0'))) {
      throw new HttpError(400, 'Command tidak valid.');
    }
    out.command = command;
    if (input.cwd !== undefined) {
      if (input.cwd === null || input.cwd === '') delete out.cwd;
      else if (typeof input.cwd === 'string' && !input.cwd.includes('\0')) out.cwd = input.cwd;
      else throw new HttpError(400, 'Working directory tidak valid.');
    }
    const environment = mergeSecretMap(input.environment, extractEnvironmentMap(base), 'environment');
    if (environment !== undefined) {
      if (Object.keys(environment).length > 0) out.environment = environment;
      else delete out.environment;
    }
    delete out.env;
    delete out.url;
    delete out.headers;
    delete out.oauth;
  } else {
    let url;
    try {
      url = new URL(String(input.url || ''));
    } catch {
      throw new HttpError(400, 'URL server tidak valid.');
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new HttpError(400, 'URL server harus http/https tanpa kredensial.');
    }
    out.url = url.toString();
    const headers = mergeSecretMap(input.headers, base.headers, 'headers');
    if (headers !== undefined) {
      if (Object.keys(headers).length > 0) out.headers = headers;
      else delete out.headers;
    }
    if (input.oauth !== undefined) out.oauth = validateOAuth(input.oauth, base.oauth);
    else if (base.oauth !== undefined) out.oauth = deepClone(base.oauth);
    delete out.command;
    delete out.cwd;
    delete out.environment;
    delete out.env;
  }

  if (input.disabled !== undefined) out.disabled = Boolean(input.disabled);
  else if (base.disabled === undefined) out.disabled = false;

  if (input.codemode !== undefined) out.codemode = Boolean(input.codemode);

  if (input.timeout !== undefined) {
    if (input.timeout === null) {
      delete out.timeout;
    } else {
      const timeout = validateTimeout(input.timeout);
      if (Object.keys(timeout).length > 0) out.timeout = timeout;
      else delete out.timeout;
    }
  }

  for (const key of Object.keys(out)) {
    if (out[key] === undefined) delete out[key];
  }
  return out;
}

/* ============================================================
 * Plugin config helpers (mirror MCP, plugin config is an ARRAY
 * of { name, source, enabled, options } entries in opencode.json)
 * ============================================================ */

function ensurePlugins(config) {
  if (config.plugins === undefined) config.plugins = [];
  if (!Array.isArray(config.plugins)) {
    throw new HttpError(409, 'Bagian "plugins" pada konfigurasi bukan array.');
  }
  return config.plugins;
}

function isPathInside(root, target) {
  const r = path.resolve(String(root));
  const t = path.resolve(String(target));
  return t === r || t.startsWith(r + path.sep);
}

function validatePluginPackageDir(pkgPath, { mustExist = false, allowedRoots = null } = {}) {
  if (typeof pkgPath !== 'string' || !pkgPath.trim()) throw new HttpError(400, 'Plugin package path tidak valid.');
  const raw = pkgPath.trim();
  if (raw.includes('\0')) throw new HttpError(400, 'Plugin package path tidak valid.');
  if (!path.isAbsolute(raw)) throw new HttpError(400, 'Plugin package path harus absolut.');
  const resolved = path.resolve(raw);
  const roots = Array.isArray(allowedRoots) && allowedRoots.length
    ? allowedRoots
    : [PLUGIN_INSTALL_ROOT, path.join(HOME, '.config', 'opencode', 'plugins')];
  const inside = roots.some((root) => isPathInside(root, resolved));
  if (!inside) throw new HttpError(400, 'Plugin package path harus berada di direktori plugin yang dikelola/diizinkan.');
  try {
    if (fs.existsSync(resolved)) {
      const real = fs.realpathSync(resolved);
      const realInside = roots.some((root) => {
        try { return isPathInside(fs.realpathSync(root), real); } catch { return isPathInside(root, real); }
      });
      if (!realInside) throw new HttpError(400, 'Plugin package path symlink escape tidak diizinkan.');
      const st = fs.statSync(real);
      if (!st.isDirectory()) throw new HttpError(400, 'Plugin package path harus directory (bukan file).');
    } else if (mustExist) {
      throw new HttpError(400, 'Plugin package directory tidak ditemukan.');
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, `Plugin package path tidak valid: ${redactSecrets(e.message || String(e))}`);
  }
  return resolved;
}

function resolvePluginLoadableDir({ installDir, packageName, entrypoint } = {}) {
  // Core ConfigPluginSource requires an absolute DIRECTORY target (file target is warned+ignored) that
  // Host.resolve({directory}) can resolve to a server entrypoint contained inside the dir.
  // Prefer a package root (directory containing package.json) over dirname(entrypoint) (often dist/) so
  // OpenCode resolver sees exports/main/server fields. Containment: must stay inside installDir/root.
  const root = installDir ? path.resolve(String(installDir)) : null;
  const ep = entrypoint ? path.resolve(String(entrypoint)) : null;
  const candidates = [];
  // 1) node_modules/<packageName> package root (best for npm-installed plugins)
  if (root && packageName) {
    candidates.push(path.join(root, 'node_modules', String(packageName)));
  }
  // 2) walk up from entrypoint dir to nearest package.json (bounded, inside root)
  if (ep) {
    let cur = path.dirname(ep);
    for (let i = 0; i < 8 && cur; i++) {
      candidates.push(cur);
      if (root && path.resolve(cur) === root) break;
      const parent = path.dirname(cur);
      if (!parent || parent === cur) break;
      // stop climbing once we leave installDir (if known)
      if (root && !isPathInside(root, parent)) break;
      cur = parent;
    }
  }
  // 3) installDir root
  if (root) candidates.push(root);

  const seen = new Set();
  const valid = [];
  for (const c of candidates) {
    try {
      const resolved = path.resolve(String(c));
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      if (root && !isPathInside(root, resolved)) continue;
      if (!fs.existsSync(resolved)) continue;
      const real = fs.realpathSync(resolved);
      if (root) {
        const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
        if (!isPathInside(realRoot, real)) continue;
      }
      if (!fs.statSync(real).isDirectory()) continue;
      const hasPkgJson = fs.existsSync(path.join(real, 'package.json'));
      valid.push({ real, hasPkgJson });
    } catch {}
  }
  // Prefer package root (has package.json). Deterministic: first match in candidate order.
  const pkgRoot = valid.find((v) => v.hasPkgJson);
  if (pkgRoot) return pkgRoot.real;
  const any = valid.find((v) => v);
  return any ? any.real : null;
}

function validatePluginName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'Nama plugin wajib diisi.');
  if (name.length > 128) throw new HttpError(400, 'Nama plugin maksimal 128 karakter.');
  if (DANGEROUS_NAMES.has(name)) throw new HttpError(400, 'Nama plugin tidak diizinkan.');
  const hasSlash = name.includes('/');
  const isScoped = hasSlash && name.startsWith('@') && name.split('/').length === 2;
  if (hasSlash && !isScoped) {
    throw new HttpError(400, 'Nama plugin mengandung karakter yang tidak diizinkan.');
  }
  if (name === '.' || name === '..' || /[\u0000-\u001f\u007f\\]/.test(name)) {
    throw new HttpError(400, 'Nama plugin mengandung karakter yang tidak diizinkan.');
  }
  return name;
}

const SECRET_KEY_PATTERN = /token|key|secret|password|auth/i;

function extractPluginEnvironmentMap(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return undefined;
  const options = config.options;
  if (options && typeof options === 'object' && !Array.isArray(options)) {
    const merged = {};
    if (options.environment && typeof options.environment === 'object' && !Array.isArray(options.environment)) {
      Object.assign(merged, options.environment);
    }
    if (options.env && typeof options.env === 'object' && !Array.isArray(options.env)) {
      Object.assign(merged, options.env);
    }
    if (options.secret && typeof options.secret === 'string') {
      merged.secret = options.secret;
    }
    // Include all top-level option keys (excluding structured sub-objects) so KEEP works for any existing key
    for (const [key, value] of Object.entries(options)) {
      if (key !== 'environment' && key !== 'env' && key !== 'secret' && key !== 'headers' && key !== 'oauth') {
        if (typeof value === 'string') {
          merged[key] = value;
        }
      }
    }
    if (Object.keys(merged).length > 0) return merged;
  }
  return undefined;
}

function maskPluginConfig(config) {
  const copy = deepClone(config);
  const secrets = { environmentKeys: [], headerKeys: [], oauthClientSecret: false };
  const options = copy.options;
  if (options && typeof options === 'object' && !Array.isArray(options)) {
    if (options.environment && typeof options.environment === 'object' && !Array.isArray(options.environment)) {
      secrets.environmentKeys = Object.keys(options.environment);
      delete options.environment;
    }
    if (options.env && typeof options.env === 'object' && !Array.isArray(options.env)) {
      secrets.environmentKeys = [...new Set([...secrets.environmentKeys, ...Object.keys(options.env)])];
      delete options.env;
    }
    if (options.headers && typeof options.headers === 'object' && !Array.isArray(options.headers)) {
      secrets.headerKeys = Object.keys(options.headers);
      delete options.headers;
    }
    if (options.oauth && typeof options.oauth === 'object' && !Array.isArray(options.oauth)) {
      if (options.oauth.client_secret) {
        secrets.oauthClientSecret = true;
        delete options.oauth.client_secret;
      }
    }
    if (options.secret && typeof options.secret === 'string') {
      secrets.environmentKeys.push('secret');
      delete options.secret;
    }
    // Mask top-level option keys matching secret pattern (token|key|secret|password|auth)
    for (const [key, value] of Object.entries(options)) {
      if (SECRET_KEY_PATTERN.test(key)) {
        secrets.environmentKeys.push(key);
        delete options[key];
      }
    }
  }
  return { config: copy, secrets };
}

function validateAndNormalizePluginConfig(input, existing) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Konfigurasi plugin tidak valid.');
  }
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? deepClone(existing) : {};
  const out = { ...base };
  if (input.name !== undefined) {
    if (typeof input.name !== 'string' || !input.name.trim()) throw new HttpError(400, 'Nama plugin tidak valid.');
    out.name = input.name.trim();
  }
  if (input.source !== undefined) {
    if (input.source === null || input.source === '') delete out.source;
    else if (typeof input.source === 'string') out.source = input.source;
    else throw new HttpError(400, 'Source harus string.');
  }
  // Config `plugins[]` entri adalah bookkeeping-only: name/source/enabled/options.
  // Jangan tulis atau pertahankan field `package` (absolute loadable directory path), karena itu
  // menciptakan dua jalur load (config package + filesystem-discovery shim) → duplikat registrasi.
  // Shim yang sah ditulis dari install dir hasil install via selfHealPluginFilesystemShims, bukan dari config.package.
  if (input.package !== undefined) {
    if (input.package === null || input.package === '') {
      delete out.package;
    } else {
      throw new HttpError(400, 'Field package tidak diperbolehkan pada config plugins[] (bookkeeping-only).');
    }
  }
  delete out.package; // pastikan bookkeeping-only; tidak ada package yang tersisa dari entri lama
  if (input.enabled !== undefined) out.enabled = Boolean(input.enabled);
  else if (base.enabled === undefined) out.enabled = true;
  const options = mergeSecretMap(input.options, extractPluginEnvironmentMap(base), 'options');
  if (options !== undefined) {
    if (Object.keys(options).length > 0) out.options = options;
    else delete out.options;
  }
  for (const key of Object.keys(out)) {
    if (out[key] === undefined) delete out[key];
  }
  return out;
}


function parseNpmSpec(spec) {
  let name = '';
  let versionSpec = '';
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/');
    if (slash <= 1) throw new HttpError(400, 'Nama package npm tidak valid.');
    const at = spec.indexOf('@', slash);
    if (at > slash) {
      name = spec.slice(0, at);
      versionSpec = spec.slice(at + 1);
    } else {
      name = spec;
    }
  } else {
    const at = spec.indexOf('@');
    if (at > 0) {
      name = spec.slice(0, at);
      versionSpec = spec.slice(at + 1);
    } else {
      name = spec;
    }
  }
  if (!/^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(name)) {
    throw new HttpError(400, 'Nama package npm tidak valid.');
  }
  if (versionSpec && !/^[A-Za-z0-9._+~^<>=| -]+$/.test(versionSpec)) {
    throw new HttpError(400, 'Versi/range npm tidak valid.');
  }
  return { name, versionSpec };
}

function resolveNpmVersion(meta, versionSpec) {
  const versions = meta.versions && typeof meta.versions === 'object' ? meta.versions : {};
  const tags = meta['dist-tags'] && typeof meta['dist-tags'] === 'object' ? meta['dist-tags'] : {};
  if (!versionSpec) {
    const latest = tags.latest;
    if (!latest || !versions[latest]) throw new HttpError(404, 'Versi latest package tidak ditemukan.');
    return latest;
  }
  if (tags[versionSpec] && versions[tags[versionSpec]]) return tags[versionSpec];
  if (versions[versionSpec]) return versionSpec;
  if (semver.validRange(versionSpec)) {
    const candidates = Object.keys(versions).filter(value => semver.valid(value));
    const max = semver.maxSatisfying(candidates, versionSpec, { includePrerelease: true });
    if (max) return max;
  }
  throw new HttpError(404, `Versi ${versionSpec} tidak ditemukan.`);
}

function detectMcpIndicators(meta, readme = '') {
  const name = String(meta && meta.name ? meta.name : '');
  const description = String(meta && meta.description ? meta.description : '');
  const rawKeywords = meta && meta.keywords;
  const keywords = Array.isArray(rawKeywords)
    ? rawKeywords
    : typeof rawKeywords === 'string'
      ? rawKeywords.split(/[,\s]+/)
      : [];
  const text = `${name}\n${description}\n${readme}`.toLowerCase();
  const indicators = [];
  if (/mcp|modelcontextprotocol|model[- ]context[- ]protocol/.test(name.toLowerCase())) indicators.push('nama package');
  if (keywords.some(keyword => /mcp|modelcontextprotocol|model[- ]context[- ]protocol/i.test(String(keyword)))) indicators.push('keywords');
  if (/model context protocol|mcp server|mcp-server|modelcontextprotocol/.test(text)) indicators.push('deskripsi/README');
  return indicators;
}

function extractEnvHints(text) {
  const hints = new Set();
  const patterns = [
    /process\.env\.([A-Z][A-Z0-9_]{2,})/g,
    /\b([A-Z][A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|URL|ENDPOINT|HOST|PORT|DATABASE|DSN|USER|PASSWORD))\b/g,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text)) && hints.size < 12) hints.add(match[1]);
  }
  return [...hints];
}

function sanitizeName(value) {
  let name = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 48);
  if (!name || !/^[a-z0-9]/.test(name)) name = `mcp-${name}`;
  return name || 'mcp-server';
}

function isSafeRepoPart(value) {
  return /^[A-Za-z0-9._-]+$/.test(value) && value !== '.' && value !== '..';
}

function parseGitSource(source) {
  let raw = String(source || '').trim();
  if (/^github:/i.test(raw)) {
    const rest = raw.slice(7).trim();
    const hashIndex = rest.indexOf('#');
    const repoPart = hashIndex >= 0 ? rest.slice(0, hashIndex) : rest;
    const refPart = hashIndex >= 0 ? rest.slice(hashIndex + 1) : '';
    const parts = repoPart.split('/').filter(Boolean);
    if (parts.length < 2) throw new HttpError(400, 'Sumber GitHub harus berisi owner/repo.');
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, '');
    if (!isSafeRepoPart(owner) || !isSafeRepoPart(repo)) throw new HttpError(400, 'Owner/repo tidak valid.');
    return {
      host: 'github.com', owner, repo,
      ref: refPart ? decodeURIComponent(refPart) : '',
      subpath: '', url: `https://github.com/${owner}/${repo}`,
    };
  }
  if (/^git\+/i.test(raw)) raw = raw.slice(4);
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, 'URL repository tidak valid.');
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'github.com' && host !== 'gitlab.com') {
    throw new HttpError(400, 'Hanya URL GitHub/GitLab yang didukung untuk sumber Git.');
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length < 2) throw new HttpError(400, 'URL repository harus berisi owner/repo.');
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!isSafeRepoPart(owner) || !isSafeRepoPart(repo)) throw new HttpError(400, 'Owner/repo tidak valid.');
  let ref = '';
  let subpath = '';
  if (parts[2] === 'tree' && parts[3]) {
    ref = decodeURIComponent(parts[3]);
    subpath = parts.slice(4).map(decodeURIComponent).join('/');
  } else if (parts[2] === '-' && parts[3] === 'tree' && parts[4]) {
    ref = decodeURIComponent(parts[4]);
    subpath = parts.slice(5).map(decodeURIComponent).join('/');
  }
  if (url.hash) ref = decodeURIComponent(url.hash.slice(1));
  if (ref && !/^[A-Za-z0-9._/-]+$/.test(ref)) throw new HttpError(400, 'Ref repository tidak valid.');
  return { host, owner, repo, ref, subpath, url: `https://${host}/${owner}/${repo}` };
}

function encodePathSegments(value) {
  return String(value || '').split('/').map(encodeURIComponent).join('/');
}

function unsupportedInspection(source, sourceType, packageName, reasons, extra = {}) {
  return {
    source,
    sourceType,
    packageName,
    version: '',
    description: '',
    homepage: '',
    repository: '',
    license: '',
    compatible: false,
    reasons,
    warnings: [],
    scripts: [],
    dependencies: [],
    nativeDependencies: [],
    envHints: [],
    engines: '',
    os: [],
    cpu: [],
    installSpec: '',
    installPlan: {
      type: sourceType,
      spec: '',
      transport: 'stdio',
      suggestedName: sanitizeName(packageName),
      commandPreview: [],
    },
    ...extra,
  };
}

function deriveMcpStatus(_name, runtimeStatus, configValue, proof) {
  const cfgDisabled = !!(configValue && typeof configValue === 'object' && !Array.isArray(configValue) && configValue.disabled === true);
  const runtime = (runtimeStatus && typeof runtimeStatus === 'object' && !Array.isArray(runtimeStatus)) ? runtimeStatus : { status: 'unknown' };
  const runtimeState = String(runtime.status || 'unknown');
  if (cfgDisabled || runtimeState === 'disabled') {
    return { ...runtime, status: 'disabled' };
  }
  if (runtimeState === 'connected') {
    return { ...runtime, status: 'connected', source: runtime.source || 'runtime' };
  }
  if (runtimeState === 'needs_auth') {
    return { ...runtime, status: 'needs_auth' };
  }
  // Runtime is unknown/pending/failed: use honest direct-test proof when available.
  if (proof && proof.status === 'connected' && proof.at) {
    return {
      ...runtime,
      status: 'connected',
      source: proof.source || 'test',
      lastTestedAt: proof.at,
      lastTestOk: true,
      ...(typeof proof.durationMs === 'number' ? { lastTestDurationMs: proof.durationMs } : {}),
      proofNote: 'Connected by direct test (OpenCode runtime may not report persistent stdio session)',
    };
  }
  if (runtimeState === 'failed') {
    return {
      ...runtime,
      status: 'failed',
      ...(proof && proof.at ? { lastTestedAt: proof.at, lastTestOk: false, source: proof.source || runtime.source || 'runtime' } : {}),
    };
  }
  if (proof && proof.status === 'failed' && proof.at) {
    return {
      ...runtime,
      status: 'failed',
      ...(proof.error ? { error: proof.error } : {}),
      lastTestedAt: proof.at,
      lastTestOk: false,
      source: proof.source || 'test',
    };
  }
  return { ...runtime, status: runtimeState === 'pending' ? 'pending' : (runtimeState || 'unknown') };
}

function createMcpManager({ backendOrigin, backendAuth, send, jsonBody, readBody }) {
  const jobs = new Map();
  const pluginJobs = new Map();
  const repairJournal = createRepairJournal();
  let configLock = Promise.resolve();
  let pythonVersionCache = null;

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (['queued', 'inspecting', 'installing', 'verifying'].includes(job.status)) continue;
      const updated = Date.parse(job.updatedAt) || now;
      if (now - updated > JOB_TTL_MS) jobs.delete(id);
    }
    for (const [id, job] of pluginJobs) {
      if (['queued', 'inspecting', 'installing', 'verifying', 'configuring', 'initializing', 'repairing', 'blocked'].includes(job.status)) continue;
      const updated = Date.parse(job.updatedAt) || now;
      if (now - updated > JOB_TTL_MS) pluginJobs.delete(id);
    }
  }, 60 * 1000);
  cleanupTimer.unref();

  function withConfigLock(fn) {
    const run = configLock.then(fn, fn);
    configLock = run.catch(() => {});
    return run;
  }

  // In-memory proof of last successful/failed MCP test (honest).
  // Survives list refreshes; cleared on process restart (acceptable per architecture).
  // Used to derive card status when OpenCode runtime does not report a persistent stdio session.
  const mcpRuntimeProof = new Map(); // name -> { status, at, source, durationMs?, error? }
  function recordMcpProof(name, proof) {
    if (!name) return;
    mcpRuntimeProof.set(String(name), { ...proof, at: proof.at || new Date().toISOString() });
  }
  function getMcpProof(name) { return mcpRuntimeProof.get(String(name)) || null; }
  function clearMcpProof(name) { mcpRuntimeProof.delete(String(name)); }

  async function backendFetch(pathname, init = {}, timeoutMs = 20000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${backendOrigin}${pathname}`, {
        ...init,
        signal: controller.signal,
        headers: {
          Authorization: backendAuth,
          Accept: 'application/json',
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers || {}),
        },
      });
      const text = await response.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (!response.ok) {
        const message = data && typeof data === 'object' && data.error
          ? String(data.error)
          : (typeof data === 'string' && data ? data : `HTTP ${response.status}`);
        throw new HttpError(response.status, redactSecrets(message));
      }
      return data;
    } catch (error) {
      if (error && error.name === 'AbortError') throw new HttpError(504, 'Backend tidak merespons tepat waktu.');
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, `Gagal menghubungi backend: ${redactSecrets(error && error.message ? error.message : error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  function isPrivateIpLiteral(hostname) {
    const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!h) return true;
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
    if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
    // IPv4-mapped
    const v4mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    const v4 = v4mapped ? v4mapped[1] : (/^\d+\.\d+\.\d+\.\d+$/.test(h) ? h : null);
    if (v4) {
      const parts = v4.split('.').map(n => Number(n));
      if (parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
      const [a,b] = parts;
      if (a === 10 || a === 127 || a === 0) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
      if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
      if (a >= 224) return true; // multicast/reserved
      return false;
    }
    // IPv6 private/link-local/ULA
    if (h.includes(':')) {
      if (h.startsWith('fc') || h.startsWith('fd')) return true; // ULA
      if (h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb')) return true; // link-local
      if (h === '::') return true;
      return false; // other ipv6 literals: treat as public-ish but still constrained by allowlist
    }
    // hostname: block obvious metadata names
    if (h === 'metadata.google.internal' || h.endsWith('.internal')) return true;
    return false;
  }

  async function assertSafeFetchTarget(parsedUrl) {
    const hostname = String(parsedUrl.hostname || '').toLowerCase();
    if (parsedUrl.protocol !== 'https:') throw new HttpError(400, 'Sumber harus menggunakan HTTPS.');
    if (!ALLOWED_FETCH_HOSTS.has(hostname)) {
      throw new HttpError(400, `Host sumber tidak didukung: ${hostname}.`);
    }
    if (isPrivateIpLiteral(hostname)) {
      throw new HttpError(400, 'Target host tidak diizinkan (private/loopback/link-local/metadata).');
    }
    // DNS resolve check (fail-closed): block private resolved IPs and block unresolved hosts.
    try {
      const dns = require('node:dns').promises;
      const results = await dns.lookup(hostname, { all: true, verbatim: true });
      if (!results || results.length === 0) {
        throw new HttpError(502, `DNS resolution returned no addresses for ${hostname}; fetch diblokir (fail-closed).`);
      }
      for (const r of results) {
        if (isPrivateIpLiteral(r.address)) {
          throw new HttpError(400, 'Target host resolve ke alamat private/internal; diblokir.');
        }
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      const detail = redactSecrets(e && e.message ? e.message : String(e));
      throw new HttpError(502, `DNS resolution gagal untuk ${hostname}; fetch diblokir (fail-closed): ${detail}`);
    }
  }

  async function safeFetch(url, init = {}, timeoutMs = 20000) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new HttpError(400, 'URL sumber tidak valid.');
    }
    await assertSafeFetchTarget(parsed);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let current = parsed;
      let response = null;
      for (let hop = 0; hop <= 3; hop++) {
        response = await fetch(current.toString(), {
          ...init,
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'User-Agent': 'oc-native-mcp-manager/1.0',
            Accept: 'application/json',
            ...(init.headers || {}),
          },
        });
        const isRedirect = [301,302,303,307,308].includes(response.status);
        if (!isRedirect) break;
        const loc = response.headers.get('location');
        if (!loc) throw new HttpError(502, 'Redirect tanpa header Location.');
        if (hop === 3) throw new HttpError(502, 'Terlalu banyak redirect.');
        const next = new URL(loc, current.toString());
        await assertSafeFetchTarget(next);
        // For 303 or 301/302 from POST, switch to GET without body per standard behavior; keep simple.
        if ([301,302,303].includes(response.status)) {
          init = { ...init, method: 'GET', body: undefined };
        }
        current = next;
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new HttpError(response.status, `Sumber merespons HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : ''}`);
      }
      return response;
    } catch (error) {
      if (error && error.name === 'AbortError') throw new HttpError(504, 'Sumber tidak merespons tepat waktu.');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchJson(url, init = {}) {
    let response;
    try {
      response = await safeFetch(url, init);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error && error.name === 'AbortError') throw new HttpError(504, 'Sumber tidak merespons tepat waktu.');
      throw new HttpError(502, `Gagal mengambil data dari sumber: ${error && error.message ? error.message : 'network error'}`);
    }
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (Number.isFinite(contentLength) && contentLength > 5 * 1024 * 1024) {
      throw new HttpError(413, 'Respons sumber terlalu besar.');
    }
    try {
      return await response.json();
    } catch {
      throw new HttpError(502, 'Respons sumber bukan JSON valid.');
    }
  }

  async function getActiveConfigDoc() {
    const docs = await backendFetch('/api/config');
    if (!Array.isArray(docs)) throw new HttpError(502, 'Format /api/config tidak valid.');
    const fileDocs = docs.filter(doc => doc && doc.type === 'document' && typeof doc.path === 'string' && /opencode\.jsonc?$/i.test(doc.path));
    if (fileDocs.length === 0) throw new HttpError(502, 'Dokumen konfigurasi aktif tidak ditemukan.');
    const globalDir = path.join(HOME, '.config/opencode') + path.sep;
    const doc = fileDocs.find(item => path.resolve(item.path).startsWith(globalDir)) || fileDocs[0];
    assertConfigPath(doc.path);
    return doc;
  }

  async function readConfigFile(configPath) {
    let raw;
    try {
      raw = await fsp.readFile(configPath, 'utf8');
    } catch (error) {
      throw new HttpError(500, `Tidak dapat membaca konfigurasi: ${redactSecrets(error.message)}`);
    }
    let config;
    try {
      config = JSON.parse(raw);
    } catch {
      throw new HttpError(409, 'File konfigurasi bukan JSON valid. Edit otomatis dibatalkan agar konfigurasi tidak rusak.');
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new HttpError(409, 'Struktur konfigurasi tidak valid.');
    }
    return config;
  }

  async function backupConfig(configPath) {
    await fsp.mkdir(BACKUP_ROOT, { recursive: true, mode: 0o700 });
    const stat = await fsp.stat(configPath);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const destination = path.join(BACKUP_ROOT, `opencode.json.bak.mcp-${stamp}-${crypto.randomBytes(3).toString('hex')}`);
      try {
        await fsp.copyFile(configPath, destination, fs.constants.COPYFILE_EXCL);
        await fsp.chmod(destination, stat.mode & 0o777);
        return destination;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
    }
    throw new HttpError(500, 'Gagal membuat backup unik untuk konfigurasi.');
  }

  async function writeConfigAtomic(configPath, config) {
    const directory = path.dirname(configPath);
    const stat = await fsp.stat(configPath);
    const temporary = path.join(directory, `.opencode.json.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    try {
      await fsp.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: stat.mode & 0o777 });
      await fsp.chmod(temporary, stat.mode & 0o777);
      const handle = await fsp.open(temporary, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fsp.rename(temporary, configPath);
      try {
        const directoryHandle = await fsp.open(directory, 'r');
        try {
          await directoryHandle.sync();
        } finally {
          await directoryHandle.close();
        }
      } catch {}
    } catch (error) {
      try { await fsp.unlink(temporary); } catch {}
      throw error;
    }
  }

  async function restoreConfigFromBackup(configPath, backupPath) {
    if (!backupPath) return;
    const raw = await fsp.readFile(backupPath, 'utf8');
    const config = JSON.parse(raw);
    await writeConfigAtomic(configPath, config);
  }

  async function listRuntime() {
    const payload = await backendFetch('/api/mcp');
    return payload && Array.isArray(payload.data) ? payload.data : [];
  }

  async function pollStatus(name, timeoutMs) {
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeoutMs) {
      try {
        const runtime = await listRuntime();
        last = runtime.find(item => item.name === name)?.status || null;
        if (last && ['connected', 'failed', 'needs_auth', 'disabled'].includes(last.status)) return last;
      } catch {}
      await sleep(500);
    }
    return last;
  }

  function buildServerView(name, config, status, source, integrationID) {
    const masked = maskConfig(config);
    return {
      name,
      source,
      config: masked.config,
      secrets: masked.secrets,
      status: status || { status: 'unknown' },
      ...(integrationID ? { integrationID } : {}),
    };
  }

  function loadMcpRegistrySafe() {
    try {
      const regPath = path.join(os.homedir(), '.local/share/opencode/mcp-registry.json');
      if (!fs.existsSync(regPath)) return { servers: {} };
      const raw = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      return (raw && typeof raw === 'object') ? raw : { servers: {} };
    } catch {
      return { servers: {} };
    }
  }

  function registryIdentityFor(name, registry) {
    const entry = registry?.servers?.[name];
    if (!entry || typeof entry !== 'object') return {};
    const out = {};
    if (typeof entry.installationId === 'string' && entry.installationId) out.installationId = entry.installationId;
    if (typeof entry.packageName === 'string' && entry.packageName) out.packageName = entry.packageName;
    if (typeof entry.installDir === 'string' && entry.installDir) out.installDir = entry.installDir;
    if (typeof entry.installedVersion === 'string' && entry.installedVersion) out.installedVersion = entry.installedVersion;
    if (typeof entry.entrypoint === 'string' && entry.entrypoint) out.entrypoint = entry.entrypoint;
    if (Array.isArray(entry.command)) out.command = entry.command;
    if (typeof entry.cwd === 'string' && entry.cwd) out.cwd = entry.cwd;
    if (entry.rollback && typeof entry.rollback === 'object') out.rollback = entry.rollback;
    return out;
  }

  async function listServers() {
    const doc = await getActiveConfigDoc();
    const configPath = assertConfigPath(doc.path);
    const config = await readConfigFile(configPath);
    const servers = ensureMcpServers(config);
    const registry = loadMcpRegistrySafe();
    let runtime = [];
    let warning;
    try {
      runtime = await listRuntime();
    } catch (error) {
      warning = `Status runtime tidak tersedia: ${redactSecrets(error.message)}`;
    }
    const runtimeByName = new Map(runtime.map(item => [item.name, item]));
    const names = new Set([...Object.keys(servers), ...runtimeByName.keys()]);
    const data = [];
    for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
      const runtimeItem = runtimeByName.get(name);
      const runtimeStatus = runtimeItem?.status || { status: 'unknown' };
      const reg = registryIdentityFor(name, registry);
      if (!Object.prototype.hasOwnProperty.call(servers, name)) {
        const status = deriveMcpStatus(name, runtimeStatus, null, getMcpProof(name));
        data.push({
          name,
          source: 'runtime',
          config: null,
          secrets: { environmentKeys: [], headerKeys: [], oauthClientSecret: false },
          status,
          ...reg,
          ...(runtimeItem?.integrationID ? { integrationID: runtimeItem.integrationID } : {}),
        });
        continue;
      }
      const configValue = servers[name];
      if (!configValue || typeof configValue !== 'object' || Array.isArray(configValue)) {
        const status = deriveMcpStatus(name, runtimeStatus, null, getMcpProof(name));
        data.push({
          name,
          source: 'invalid',
          config: null,
          secrets: { environmentKeys: [], headerKeys: [], oauthClientSecret: false },
          status,
          ...reg,
          ...(runtimeItem?.integrationID ? { integrationID: runtimeItem.integrationID } : {}),
        });
        continue;
      }
      const status = deriveMcpStatus(name, runtimeStatus, configValue, getMcpProof(name));
      data.push({ ...buildServerView(name, configValue, status, 'config', runtimeItem?.integrationID), ...reg, installPath: reg.installDir || undefined, cwd: (configValue && configValue.cwd) || reg.cwd || undefined });
    }
    return {
      data,
      configPath,
      ...(warning ? { warning } : {}),
      runtime: { node: NODE_BIN, python: PYTHON_BIN },
    };
  }

  /* ============================================================
   * Subtask: Auto-register saved server in installation registry
   * (mcp-registry.json) so every installed MCP has complete
   * metadata and all UI buttons (Test, Check Update, Update,
   * Reinstall) work without manual registration.
   * ============================================================ */

  function collectInstallMetadata(serverName, config) {
    const command = Array.isArray(config?.command) ? config.command : null;
    // last element of command array is typically the entrypoint script
    const entrypoint = command && command.length > 0 ? command[command.length - 1] : null;
    const cwd = config?.cwd || null;
    const environment = config?.environment && typeof config.environment === 'object' && !Array.isArray(config.environment) ? config.environment : undefined;

    let packageName = null;
    let installedVersion = null;
    let sourceType = 'local';
    if (entrypoint) {
      let dir = path.dirname(entrypoint);
      for (let i = 0; i < 10; i++) {
        const pj = path.join(dir, 'package.json');
        try {
          if (fs.existsSync(pj)) {
            const d = JSON.parse(fs.readFileSync(pj, 'utf8'));
            if (d && typeof d.name === 'string') {
              packageName = d.name;
              installedVersion = typeof d.version === 'string' ? d.version : null;
              sourceType = 'npm';
            }
            break;
          }
        } catch {}
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    return { command, entrypoint, cwd, environment, packageName, installedVersion, sourceType };
  }

  async function registerOrUpdateServerInRegistry(serverName, config, opts = {}) {
    const registryPath = path.join(HOME, '.local/share/opencode/mcp-registry.json');
    const regMgr = createMcpRegistryManager({ registryPath, lockPath: `${registryPath}.lock` });
    const { data } = await regMgr.readRegistry();
    if (!data || typeof data !== 'object' || Array.isArray(data) || !data.servers || typeof data.servers !== 'object' || Array.isArray(data.servers)) {
      throw new Error('Registry shape invalid');
    }

    const meta = collectInstallMetadata(serverName, config);
    const existed = Boolean(data.servers?.[serverName]);
    const existingId = existed && data.servers[serverName].installationId ? String(data.servers[serverName].installationId) : null;
    const installationId = existingId || `inst_${crypto.randomBytes(4).toString('hex')}`;

    const input = {
      serverName,
      installationId,
      sourceType: meta.sourceType,
      packageName: meta.packageName || null,
      installedVersion: meta.installedVersion || null,
      targetVersion: null,
      installDir: meta.cwd || null,
      entrypoint: meta.entrypoint || null,
      command: meta.command || null,
      cwd: meta.cwd || null,
      ...(typeof meta.environment === 'object' && meta.environment !== null ? { environment: meta.environment } : {}),
      runtime: 'node',
      transport: 'stdio',
      installationStatus: 'installed',
      updateStatus: 'unknown',
      managedByInstaller: true,
      configReference: {
        configPath: path.join(HOME, '.config/opencode/opencode.json'),
        configKey: `mcp.servers.${serverName}`,
      },
    };

    if (existed) {
      return await regMgr.updateInstallationMetadata(serverName, input, { reason: opts.reason || 'save' });
    }
    return await regMgr.registerInstallation(serverName, input, { reason: opts.reason || 'save' });
  }

  async function saveServerConfig(name, input, createOnly, options = {}) {
    validateServerName(name);
    return withConfigLock(async () => {
      const doc = await getActiveConfigDoc();
      const configPath = assertConfigPath(doc.path);
      const config = await readConfigFile(configPath);
      const servers = ensureMcpServers(config);
      const existed = Object.prototype.hasOwnProperty.call(servers, name);

      if (createOnly) {
        let runtimeExists = false;
        try {
          runtimeExists = (await listRuntime()).some(item => item.name === name);
        } catch {}
        if (existed || runtimeExists) {
          throw new HttpError(409, `MCP server "${name}" sudah ada. Gunakan nama lain.`);
        }
      }

      const existing = existed ? servers[name] : undefined;
      let normalized;
      if (options.toggleEnabled !== undefined) {
        if (!existed) {
          throw new HttpError(409, 'Server ini hanya ada di runtime dan tidak memiliki konfigurasi yang dapat diubah.');
        }
        if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
          throw new HttpError(409, 'Konfigurasi server tidak valid dan tidak dapat diubah. Hapus lalu buat ulang.');
        }
        normalized = { ...deepClone(existing), disabled: !options.toggleEnabled };
      } else {
        normalized = validateAndNormalizeConfig(input, existing);
      }

      const original = deepClone(config);
      servers[name] = normalized;
      const backupPath = await backupConfig(configPath);

      try {
        await writeConfigAtomic(configPath, config);
        const readBack = await readConfigFile(configPath);
        const writtenServer = readBack.mcp?.servers?.[name];
        if (!sameJson(writtenServer, normalized)) {
          throw new HttpError(500, 'Verifikasi konfigurasi gagal: data server tidak cocok setelah penulisan.');
        }
        const originalRest = deepClone(original);
        if (originalRest.mcp?.servers) delete originalRest.mcp.servers[name];
        const readBackRest = deepClone(readBack);
        if (readBackRest.mcp?.servers) delete readBackRest.mcp.servers[name];
        if (!sameJson(originalRest, readBackRest)) {
          throw new HttpError(500, 'Verifikasi konfigurasi gagal: konfigurasi lain berubah.');
        }
      } catch (error) {
        await restoreConfigFromBackup(configPath, backupPath);
        throw error;
      }

      try {
        await backendFetch(`/api/mcp/${encodeURIComponent(name)}`, {
          method: 'PUT',
          body: JSON.stringify({ config: normalized }),
        });
      } catch (error) {
        if (error.status === 404) {
          // Backend runtime belum memiliki entri server ini (misal: vision-mcp baru dipromosi).
          // Konfigurasi sudah ditulis dan diverifikasi secara lokal; jangan rollback.
          // Backend 404 dianggap non-fatal agar promoti tidak terhalang oleh runtime backend yang belum sinkron.
          console.warn(`[MCP] Backend PUT /api/mcp/${encodeURIComponent(name)} returned 404 (server not in backend runtime); config written locally, continuing without backend sync.`);
        } else {
          await restoreConfigFromBackup(configPath, backupPath);
          try {
            if (existed && existing) {
              await backendFetch(`/api/mcp/${encodeURIComponent(name)}`, {
                method: 'PUT',
                body: JSON.stringify({ config: existing }),
              });
            } else {
              await backendFetch(`/api/mcp/${encodeURIComponent(name)}`, { method: 'DELETE' });
            }
          } catch (rollbackError) {
            console.error('[MCP] Rollback runtime gagal:', redactSecrets(rollbackError.message));
          }
          throw new HttpError(error.status || 502, `Gagal menerapkan konfigurasi ke backend: ${redactSecrets(error.message)}`);
        }
      }

      let status = { status: 'unknown' };
      try {
        const runtime = await listRuntime();
        status = runtime.find(item => item.name === name)?.status || status;
      } catch {}

      // --- Auto-register server in installation registry (non-fatal) ---
      // Ensures every installed MCP has registry metadata so all UI buttons
      // (Test, Check Update, Update, Reinstall) work without manual steps.
      const registryPath = path.join(HOME, '.local/share/opencode/mcp-registry.json');
      try {
        await registerOrUpdateServerInRegistry(name, normalized, { reason: 'save' });
      } catch (regError) {
        // Never fail a successful config save because of registry metadata.
        console.warn(`[MCP] Registry registration for "${name}" non-fatal:`, redactSecrets(regError.message || String(regError)));
      }

      return { view: buildServerView(name, normalized, status, 'config'), backupPath };
    });
  }

  async function removeServerConfig(name) {
    validateServerName(name);
    return withConfigLock(async () => {
      const doc = await getActiveConfigDoc();
      const configPath = assertConfigPath(doc.path);
      const config = await readConfigFile(configPath);
      const servers = ensureMcpServers(config);
      const existed = Object.prototype.hasOwnProperty.call(servers, name);
      const original = deepClone(config);
      let backupPath = null;

      if (existed) {
        delete servers[name];
        backupPath = await backupConfig(configPath);
        try {
          await writeConfigAtomic(configPath, config);
          const readBack = await readConfigFile(configPath);
          if (Object.prototype.hasOwnProperty.call(readBack.mcp?.servers || {}, name)) {
            throw new HttpError(500, 'Verifikasi penghapusan gagal: server masih ada.');
          }
          const originalRest = deepClone(original);
          if (originalRest.mcp?.servers) delete originalRest.mcp.servers[name];
          if (!sameJson(originalRest, readBack)) {
            throw new HttpError(500, 'Verifikasi penghapusan gagal: konfigurasi lain berubah.');
          }
        } catch (error) {
          if (backupPath) await restoreConfigFromBackup(configPath, backupPath);
          throw error;
        }
      }

      try {
        await backendFetch(`/api/mcp/${encodeURIComponent(name)}`, { method: 'DELETE' });
      } catch (error) {
        if (error.status !== 404) {
          if (backupPath) await restoreConfigFromBackup(configPath, backupPath);
          if (existed) {
            try {
              const originalServer = original.mcp?.servers?.[name];
              if (originalServer) {
                await backendFetch(`/api/mcp/${encodeURIComponent(name)}`, {
                  method: 'PUT',
                  body: JSON.stringify({ config: originalServer }),
                });
              }
            } catch (rollbackError) {
              console.error('[MCP] Rollback runtime gagal:', redactSecrets(rollbackError.message));
            }
          }
          throw new HttpError(error.status || 502, `Gagal menghapus dari backend: ${redactSecrets(error.message)}`);
        }
      }
      clearMcpProof(name);
      return { existed, backupPath };
    });
  }

  async function toggleServer(name, enabled) {
    const result = await saveServerConfig(name, null, false, { toggleEnabled: enabled });
    if (!enabled) {
      try {
        await backendFetch(`/api/mcp/${encodeURIComponent(name)}/disconnect`, { method: 'POST' });
      } catch {}
      clearMcpProof(name);
      result.view.status = { status: 'disabled' };
    } else {
      const status = await pollStatus(name, 5000);
      if (status) result.view.status = status;
    }
    return result;
  }

  /* ============================================================
   * Plugin config CRUD (mirror MCP, config.plugins is an ARRAY)
   * ============================================================ */

  function pluginRuntimeLocationCandidates() {
    const out = [];
    const add = (v) => {
      if (!v || typeof v !== 'string') return;
      const r = path.resolve(v.trim());
      if (!r) return;
      if (!out.includes(r)) out.push(r);
    };
    add(process.env.HOME || HOME);
    add(process.cwd());
    return out.slice(0, 3);
  }

  async function recentSessionDirectories(limit = 6, timeoutMs = 3000) {
    try {
      const data = await backendFetch('/api/session', {}, timeoutMs);
      const list = Array.isArray(data) ? data : (Array.isArray(data?.data) ? data.data : (Array.isArray(data?.sessions) ? data.sessions : []));
      const dirs = [];
      for (const s of list) {
        const o = (s && typeof s === 'object') ? s : null;
        const d = o ? (o.directory || o.path || o.cwd || (o.location && o.location.directory) || null) : null;
        if (typeof d === 'string' && d.trim()) dirs.push(d.trim());
      }
      // prefer most-recent-looking entries first (API usually returns recent); dedupe while preserving order
      const out = [];
      for (const d of dirs) { const r = path.resolve(d); if (!out.includes(r)) out.push(r); if (out.length >= limit) break; }
      return out;
    } catch {
      return [];
    }
  }

  async function fetchPluginRuntimeEvidenceForCandidates(opts = {}) {
    let dirs = Array.isArray(opts.directories) && opts.directories.length ? opts.directories.slice() : pluginRuntimeLocationCandidates();
    // Include recent session directories (read-only, bounded) so newly bootstrapped locations can be observed.
    if (!(Array.isArray(opts.directories) && opts.directories.length) && opts.includeRecentSessions !== false) {
      try {
        const recent = await recentSessionDirectories(6, Math.min(3000, Number(opts.timeoutMs) || 3000));
        for (const d of recent) if (!dirs.includes(d)) dirs.push(d);
      } catch {}
    }
    dirs = dirs.slice(0, 8);
    const seq = [null, ...dirs]; // default location first, then explicit candidates
    const seen = new Set();
    const out = [];
    const maxProbes = Math.max(1, Math.min(9, Number(opts.maxProbes) || 9)); // default + up to 8 dirs
    for (const d of seq) {
      const key = d ? path.resolve(d) : '__default__';
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(await fetchPluginRuntimeEvidence({ ...opts, directory: d || undefined }));
      if (out.length >= maxProbes) break;
    }
    return out;
  }

  function matchAllRuntimePluginEntries(runtimeEvidence, identity) {
    const items = Array.isArray(runtimeEvidence?.items) ? runtimeEvidence.items : [];
    if (!items.length) return [];
    const norm = (v) => normalizePluginPackageName(v || '').toLowerCase();
    const isPathLike = (v) => {
      const s = typeof v === 'string' ? v.trim() : '';
      return !!s && (path.isAbsolute(s) || s.startsWith('file://') || s.startsWith('./') || s.startsWith('../'));
    };
    const name = identity?.name;
    const config = identity?.config;
    const metadata = identity?.metadata;
    const canonicalId = identity?.canonicalId;
    const nameNorm = norm(name);
    const configPkgIdentity = (!isPathLike(config?.package) && config?.package) ? config.package : '';
    const pkgNorm = norm(metadata?.package || configPkgIdentity || name);
    const candidates = [nameNorm, pkgNorm].filter(Boolean);
    // Scope normalization: @scope/name → @scopeName (slash removed, as some runtimes strip the scope separator,
    // e.g. runtime id '@ramtinj95opencode-tokenscope' vs config '@ramtinj95/opencode-tokenscope').
    const scopeStrip = (v) => String(v || '').replace(/^@([^/]+)\/([^/]+)/, '@$1$2');
    const nameScopeNorm = scopeStrip(nameNorm);
    if (nameScopeNorm !== nameNorm && !candidates.includes(nameScopeNorm)) candidates.push(nameScopeNorm);
    const pkgScopeNorm = scopeStrip(pkgNorm);
    if (pkgScopeNorm !== pkgNorm && !candidates.includes(pkgScopeNorm)) candidates.push(pkgScopeNorm);
    const genericHints = new Set(['npm', 'git', 'github', 'gitlab', 'local', 'config', 'installer', 'unknown', 'file', 'url', '']);
    const srcHintRaw = String(metadata?.source || config?.source || '').trim().toLowerCase();
    const srcHint = genericHints.has(srcHintRaw) ? '' : srcHintRaw;
    const canonicalHint = norm(String(canonicalId || '').replace(/^npm:/, '').replace(/^git:/, ''));
    const configPathHint = isPathLike(config?.package) ? String(config.package).trim().toLowerCase() : '';
    const out = [];
    for (const item of items) {
      const idNorm = norm(item?.id || item?.rawName || '');
      const srcStr = String(item?.source || '').toLowerCase();
      let score = 0;
      const reasons = [];
      if (idNorm && candidates.includes(idNorm)) { score += 100; reasons.push(`id==${idNorm}`); }
      if (pkgNorm && idNorm && (idNorm === pkgNorm || idNorm.endsWith('/' + pkgNorm) || pkgNorm.endsWith('/' + idNorm))) { score += 80; reasons.push('id~package'); }
      if (pkgNorm && srcStr && pkgNorm.length > 2 && srcStr.includes(pkgNorm)) { score += 60; reasons.push('source~package'); }
      if (nameNorm && srcStr && nameNorm.length > 2 && srcStr.includes(nameNorm)) { score += 40; reasons.push('source~name'); }
      if (configPathHint && srcStr && srcStr.includes(configPathHint)) { score += 90; reasons.push('source~config.package.path'); }
      if (srcHint && srcStr && srcHint.length > 2 && (srcStr === srcHint || srcStr.includes(srcHint) || srcHint.includes(srcStr))) { score += 30; reasons.push('source~metadata'); }
      if (canonicalHint && canonicalHint.length > 2 && !genericHints.has(canonicalHint) && srcStr && srcStr.includes(canonicalHint)) { score += 20; reasons.push('source~canonical'); }
      if (canonicalHint && canonicalHint.length > 2 && !genericHints.has(canonicalHint) && idNorm && (idNorm === canonicalHint || idNorm.includes(canonicalHint))) { score += 25; reasons.push('id~canonical'); }
      if (score > 0) out.push({ entry: item, item, score, reason: reasons.join(','), matched: true });
    }
    return out;
  }

  function pickRuntimeEvidenceForPlugin(evidences, identity) {
    const list = Array.isArray(evidences) ? evidences : (evidences ? [evidences] : []);
    const allMatches = [];
    for (const ev of list) {
      if (!ev || ev.ok !== true) continue;
      const matches = matchAllRuntimePluginEntries(ev, identity);
      for (const m of matches) {
        const st = String(m.item?.stateStatus || '').toLowerCase();
        const isActive = (st === 'active' || st === 'loaded' || st === 'running' || st === 'ok' || st === 'ready');
        const isFailed = (st === 'failed' || st === 'error' || st === 'disabled');
        const rank = isActive ? 3 : (isFailed ? 2 : 1);
        allMatches.push({ evidence: ev, match: m, rank, isActive, isFailed, stateStatus: st, location: ev.directory || ev.responseLocation?.directory || 'default' });
      }
    }
    const activeMatches = allMatches.filter(m => m.isActive);
    const failedMatches = allMatches.filter(m => m.isFailed);
    const otherMatches = allMatches.filter(m => !m.isActive && !m.isFailed);
    const best = activeMatches[0] || failedMatches[0] || otherMatches[0] || null;
    if (best) {
      let warning = null;
      if (activeMatches.length > 0 && failedMatches.length > 0) {
        const dupLocs = failedMatches.map(m => `${m.location}:${m.match.item?.id || 'n/a'}(${m.stateStatus}${m.match.item?.stateError ? ';'+String(m.match.item.stateError).slice(0,80) : ''})`).join(' | ');
        warning = `Peringatan: ditemukan ${failedMatches.length} entry runtime failed/duplicate di samping ${activeMatches.length} entry active. Kemungkinan registrasi ganda (config package + filesystem shim discovery) untuk id yang sama. Active dipakai sebagai bukti E/F; duplikat gagal tidak menimpa. Detail: ${dupLocs}`;
      } else if (activeMatches.length > 1) {
        warning = `Peringatan: ${activeMatches.length} entry active cocok (multi-location/multi-entry). Entry active pertama dipakai.`;
      }
      return {
        evidence: best.evidence,
        match: best.match,
        matched: true,
        candidatesTried: list.length,
        allMatches,
        activeMatch: activeMatches[0] || null,
        failedMatches,
        warning,
        aggregated: true,
      };
    }
    const firstOk = list.find(e => e && e.ok === true) || list[0] || null;
    const firstMatchReason = firstOk && firstOk.ok ? 'tidak ada entry runtime yang cocok canonicalId/source/name (dicoba beberapa location)' : (firstOk?.error || 'runtime unavailable');
    return { evidence: firstOk, match: { matched: false, reason: firstMatchReason }, matched: false, candidatesTried: list.length, allMatches: [], failedMatches: [], warning: null, aggregated: true };
  }

  async function recheckPluginRuntimeActivation(name, config, opts = {}) {
    const delays = Array.isArray(opts.delaysMs) ? opts.delaysMs : [0, 2000, 4000];
    const timeoutMs = Math.max(1000, Math.min(5000, Number(opts.timeoutMs) || 3500));
    let last = null;
    for (let i = 0; i < delays.length; i++) {
      const delay = Number(delays[i] || 0);
      if (delay > 0) await sleep(delay);
      const evidences = await fetchPluginRuntimeEvidenceForCandidates({ timeoutMs, directories: opts.directories });
      const layered = await buildLayeredPluginStatus(name, config, { loadTest: false, runtimeEvidences: evidences, runtimeCheck: false });
      const e = layered?.gates?.E_runtime_loaded?.state || 'unknown';
      const f = layered?.gates?.F_healthy?.state || 'unknown';
      const picked = pickRuntimeEvidenceForPlugin(evidences, { name, config, metadata: layered?.metadata, canonicalId: layered?.canonicalId });
      const runtimeEvidence = picked.evidence;
      last = {
        attempt: i + 1,
        checkedAt: runtimeEvidence?.checkedAt || nowIso(),
        source: runtimeEvidence?.source || 'GET /api/plugin (backend proxy, read-only)',
        runtimeEvidenceOk: runtimeEvidence?.ok === true,
        httpStatus: runtimeEvidence?.httpStatus ?? null,
        matched: !!picked.matched,
        matchReason: picked.match?.reason || null,
        location: runtimeEvidence?.directory || runtimeEvidence?.responseLocation?.directory || 'default',
        candidatesTried: evidences.length,
        E_runtime_loaded: e,
        F_healthy: f,
        overallGateStatus: layered?.overallGateStatus || 'pending_activation',
        detail: layered?.detail || '',
        error: runtimeEvidence?.error || null,
      };
      if (e === 'yes' && f === 'yes') {
        return { proven: true, pending: false, rootCause: null, attempts: last.attempt, last, checks: [last] };
      }
      if (e === 'error' || f === 'error') {
        return { proven: false, pending: false, rootCause: `Runtime plugin terdeteksi tapi gagal (E=${e}, F=${f}). ${layered?.gates?.F_healthy?.evidence || layered?.gates?.E_runtime_loaded?.evidence || 'Lihat evidence gate.'}`, attempts: last.attempt, last, checks: [last] };
      }
    }
    return {
      proven: false,
      pending: true,
      rootCause: `UNPROVEN_RUNTIME/PENDING_ACTIVATION: runtime OpenCode belum terbukti memuat plugin setelah ${last?.attempt || 0} recheck terbatas (passive config watcher path, location-aware). ${last?.error ? `Last error: ${last.error}` : (last?.matched ? 'Entry cocok tapi state belum active/healthy.' : 'Tidak ada entry runtime yang cocok di location kandidat.')}`,
      attempts: last?.attempt || 0,
      last,
      checks: last ? [last] : [],
    };
  }

  async function buildPluginView(name, config, opts = {}) {
    const masked = maskPluginConfig(config);
    // Use isolated load-test for honest status. Runtime E/F come from read-only GET /api/plugin evidence (best-effort, location-aware).
    const layered = await buildLayeredPluginStatus(name, config, {
      loadTest: opts.loadTest !== false,
      runtimeCheck: opts.runtimeCheck !== false,
      runtimeEvidence: opts.runtimeEvidence || null,
      runtimeEvidences: opts.runtimeEvidences || null,
      runtimeTimeoutMs: opts.runtimeTimeoutMs,
      runtimeDirectories: opts.runtimeDirectories || null,
      forceRefreshLoadTest: opts.forceRefreshLoadTest === true,
      probeFunctional: opts.probeFunctional === true,
    });
    return {
      name,
      source: config?.source || 'config',
      config: masked.config,
      secrets: masked.secrets,
      status: {
        status: layered.status,
        detail: layered.detail,
        entrypoint: layered.entrypoint,
        installedVersion: layered.installedVersion,
        latestVersion: layered.latestVersion,
        installDir: layered.installDir,
        metadata: layered.metadata,
        // v1.2 layered fields (additive)
        canonicalId: layered.canonicalId,
        enabled: layered.enabled,
        overallState: layered.overallState,
        overallGateStatus: layered.overallGateStatus || 'pending_activation',
        operational: layered.operational === true,
        gates: layered.gates || null,
        installed: layered.installed,
        registered: layered.registered,
        loaded: layered.loaded,
        healthy: layered.healthy,
        callable: layered.callable,
        evidenceSummary: layered.evidenceSummary,
        duplicateInstallDirs: layered.install?.duplicateInstallDirs || [],
        backupInstallDirs: layered.install?.backupInstallDirs || [],
        isolatedLoad: layered.isolatedLoad || null,
        runtime: layered.runtime || null,
      }
    };
  }

  function isDshNonNativePluginEntry(name, config = {}, meta = null) {
    const n = String(name || config?.name || '').toLowerCase();
    const pkg = String(meta?.package || config?.package || '').toLowerCase();
    const src = String(meta?.source || config?.source || '').toLowerCase();
    return n.includes('dsh-web-search') || pkg.includes('dsh-web-search') || src.includes('dsh-web-search') || pkg.includes('@godchen520/dsh-');
  }

  async function resolveInstalledPluginMetaByName(name) {
    const norm = normalizePluginPackageName(name);
    const metas = await scanPluginInstallMetas().catch(() => []);
    const isBak = (dirName) => /\.bak(\.|$)/i.test(String(dirName || '')) || /\.migration-/i.test(String(dirName || ''));
    const matches = metas.filter((m) => {
      if (isBak(m.dirName)) return false;
      const p = normalizePluginPackageName(m.meta?.package);
      const n = normalizePluginPackageName(m.meta?.name);
      return p === norm || n === norm;
    });
    // pick newest by installedAt/dir timestamp if multiple
    matches.sort((a,b) => String(b.meta?.installedAt||b.dirName).localeCompare(String(a.meta?.installedAt||a.dirName)));
    return matches[0] || null;
  }

  async function maybeSelfHealPluginEntries(configPath, config) {
    const plugins = ensurePlugins(config);
    let changed = false;
    const notes = [];
    for (let i = 0; i < plugins.length; i++) {
      const p = plugins[i];
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
      const name = String(p.name || '').trim();
      if (!name) continue;
      if (isDshNonNativePluginEntry(name, p, null)) {
        notes.push({ name, status: 'skipped_dsh_non_native' });
        continue;
      }
      const incompatReason = isKnownIncompatiblePluginShimEntry(name, p);
      if (incompatReason) {
        notes.push({ name, status: 'skipped_incompatible', reason: incompatReason });
        continue;
      }
      const needsOptions = !p.options || typeof p.options !== 'object' || Array.isArray(p.options);
      if (!needsOptions) continue;
      const metaRec = await resolveInstalledPluginMetaByName(name);
      const meta = metaRec?.meta || null;
      if (isDshNonNativePluginEntry(name, p, meta)) { notes.push({ name, status: 'skipped_dsh_non_native' }); continue; }
      let next = { ...p };
      if (needsOptions) next.options = {};
      // Self-heal menjaga config plugins[] sebagai bookkeeping-only: TIDAK menambahkan field `package` kembali.
      // Satu jalur load resmi adalah filesystem-discovery shim di ~/.config/opencode/plugins/
      // (satu plugin, satu shim global). Config tanpa package mencegah dual load path / duplikat di TUI.
      const didChange = JSON.stringify(next) !== JSON.stringify(p);
      if (didChange) {
        plugins[i] = next;
        changed = true;
        notes.push({ name, status: 'migrated', package: null });
      }
    }
    return { changed, notes, config };
  }

  async function listPlugins(opts = {}) {
    const doc = await getActiveConfigDoc();
    const configPath = assertConfigPath(doc.path);
    let config = await readConfigFile(configPath);
    let plugins = ensurePlugins(config);
    // Self-heal/migration (safe): add missing package(package-root)+options for existing installer entries, skip DSH/non-native.
    try {
      const needs = plugins.filter((p) => p && typeof p === 'object' && !Array.isArray(p) && p.name && !isDshNonNativePluginEntry(p.name, p, null) && (!(typeof p.package === 'string' && p.package.trim()) || !p.options || typeof p.options !== 'object' || Array.isArray(p.options)));
      if (needs.length > 0) {
        await withConfigLock(async () => {
          const fresh = await readConfigFile(configPath);
          const heal = await maybeSelfHealPluginEntries(configPath, fresh);
          if (heal.changed) {
            const backupPath = await backupConfig(configPath);
            await writeConfigAtomic(configPath, fresh);
            await readConfigFile(configPath); // read-back
            console.error(`[plugin-self-heal] migrated entries (backup=${backupPath || 'n/a'}): ${heal.notes.filter(n=>n.status==='migrated').map(n=>n.name).join(', ')}`);
          }
          config = fresh;
        });
        config = await readConfigFile(configPath);
        plugins = ensurePlugins(config);
      }
    } catch (e) {
      console.error('[plugin-self-heal] skipped:', redactSecrets(e && e.message ? e.message : String(e)));
    }

    // Self-heal: ensure owned filesystem-discovery shims exist for eligible installer plugins (normal location).
    // This makes compatible plugins discoverable by OpenCode supervisor like ecc-hooks.ts (file plugin), without writing registry directly.
    try {
      const shimHeal = await selfHealPluginFilesystemShims(configPath, config);
      const touched = (shimHeal.notes || []).filter((n) => n && n.status === 'written');
      if (touched.length > 0) {
        console.error(`[plugin-shim-self-heal] wrote ${touched.length} shim(s): ${touched.map((n) => n.name).join(', ')}`);
      }
    } catch (e) {
      console.error('[plugin-shim-self-heal] skipped:', redactSecrets(e && e.message ? e.message : String(e)));
    }
    const runtimeEvidences = opts.runtimeCheck === false
      ? null
      : await fetchPluginRuntimeEvidenceForCandidates({ timeoutMs: opts.runtimeTimeoutMs || 4000, directories: opts.runtimeDirectories || null });
    const data = [];
    for (const p of plugins) {
      if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
      const name = p.name;
      if (!name) continue;
      data.push(await buildPluginView(name, p, { runtimeEvidences, runtimeCheck: false, loadTest: opts.loadTest !== false }));
    }
    data.sort((a, b) => a.name.localeCompare(b.name));
    const runtimeEvidencePrimary = Array.isArray(runtimeEvidences) ? (runtimeEvidences.find(e => e && e.ok === true) || runtimeEvidences[0] || null) : null;
    return {
      data,
      configPath,
      runtimeEvidence: runtimeEvidencePrimary ? {
        checkedAt: runtimeEvidencePrimary.checkedAt || null,
        source: runtimeEvidencePrimary.source || null,
        ok: runtimeEvidencePrimary.ok === true,
        httpStatus: runtimeEvidencePrimary.httpStatus ?? null,
        error: runtimeEvidencePrimary.error ? redactSecrets(String(runtimeEvidencePrimary.error)) : null,
        itemsCount: Array.isArray(runtimeEvidencePrimary.items) ? runtimeEvidencePrimary.items.length : 0,
        location: runtimeEvidencePrimary.directory || runtimeEvidencePrimary.responseLocation?.directory || 'default',
        candidatesTried: Array.isArray(runtimeEvidences) ? runtimeEvidences.length : 0,
        locations: Array.isArray(runtimeEvidences) ? runtimeEvidences.map(e => ({ location: e?.directory || e?.responseLocation?.directory || 'default', ok: e?.ok === true, httpStatus: e?.httpStatus ?? null, itemsCount: Array.isArray(e?.items) ? e.items.length : 0 })) : [],
      } : null,
    };
  }

  async function savePluginConfig(name, input, createOnly) {
    validatePluginName(name);
    return withConfigLock(async () => {
      const doc = await getActiveConfigDoc();
      const configPath = assertConfigPath(doc.path);
      const config = await readConfigFile(configPath);
      const plugins = ensurePlugins(config);
      const existed = plugins.some(p => p?.name === name);
      const existing = existed ? plugins.find(p => p?.name === name) : undefined;
      const normalized = validateAndNormalizePluginConfig(input, existing);
      // name dilewatkan sebagai parameter terpisah (bukan di dalam config body dari frontend),
      // jadi pastikan nama selalu ada di entri normalized agar verifikasi read-back cocok.
      normalized.name = name;

      // Idempotent create: install job may have auto-registered the same plugin already.
      // If createOnly and same entry already exists (same name+same normalized config), return success.
      if (createOnly && existed) {
        const sameCore = String(existing?.name||'') === String(normalized?.name||'')
          && String(existing?.source||'config') === String(normalized?.source||'config')
          && Boolean(existing?.enabled) === Boolean(normalized?.enabled);
        if (sameJson(existing, normalized) || sameCore) {
          return { view: await buildPluginView(name, existing), backupPath: null, existed: true, idempotent: true, alreadyRegistered: true, message: `Plugin "${name}" sudah terdaftar (idempotent/already_registered). Tidak ada duplikat dibuat.` };
        }
        // Same name exists but config differs: do not silently overwrite; keep explicit 409.
        throw new HttpError(409, `Plugin "${name}" sudah ada di config dengan konfigurasi berbeda. Gunakan Update/Simpan perubahan (bukan tambah ulang) atau hapus dulu bila ingin mengganti.`);
      }

      // Gate C: prevent duplicate registration (same canonical package/name registered under different entry).
      // NOTE: config.package may be a core-schema load target (absolute directory path) OR a legacy package name.
      // Never treat an absolute/path-like package target as an npm identity.
      const pkgIdentity = (v, fallback='') => {
        const s = typeof v === 'string' ? v.trim() : '';
        if (!s) return fallback;
        if (path.isAbsolute(s) || s.startsWith('file://') || s.startsWith('./') || s.startsWith('../')) return fallback;
        return s;
      };
      const normName = normalizePluginPackageName(name);
      const newPkgIdentity = pkgIdentity(normalized.package, normalized.name || name);
      const canonicalNew = canonicalPluginId(normalized.sourceType || 'npm', normalized.source || newPkgIdentity || name, newPkgIdentity || name);
      const duplicate = plugins.find((p) => {
        if (!p || typeof p !== 'object') return false;
        if (String(p.name) === String(name)) return false; // same entry (update) is ok
        const sameName = normalizePluginPackageName(p.name) === normName;
        const pPkgIdentity = pkgIdentity(p.package, p.name);
        const sameCanonical = canonicalPluginId(p.sourceType || 'npm', p.source || pPkgIdentity || p.name, pPkgIdentity || p.name) === canonicalNew;
        return sameName || sameCanonical;
      });
      if (duplicate) {
        throw new HttpError(409, `Registrasi duplikat ditolak (Gate C): "${name}" bentrok dengan entri existing "${duplicate.name}". Gunakan update/uninstall, jangan registrasi ganda.`);
      }
      const original = deepClone(config);
      const idx = plugins.findIndex(p => p?.name === name);
      if (idx === -1) plugins.push(normalized);
      else plugins[idx] = normalized;
      const backupPath = await backupConfig(configPath);
      try {
        await writeConfigAtomic(configPath, config);
        const readBack = await readConfigFile(configPath);
        const writtenPlugins = readBack.plugins || [];
        const writtenEntry = writtenPlugins.find(p => p?.name === name);
        if (!sameJson(writtenEntry, normalized)) {
          throw new HttpError(500, 'Verifikasi konfigurasi gagal: data plugin tidak cocok setelah penulisan.');
        }
        const originalRest = deepClone(original);
        const origPlugins = (originalRest.plugins || []).filter(p => p?.name !== name);
        originalRest.plugins = origPlugins;
        const readBackRest = deepClone(readBack);
        const rbPlugins = (readBackRest.plugins || []).filter(p => p?.name !== name);
        readBackRest.plugins = rbPlugins;
        if (!sameJson(originalRest, readBackRest)) {
          throw new HttpError(500, 'Verifikasi konfigurasi gagal: konfigurasi lain berubah.');
        }
      } catch (error) {
        await restoreConfigFromBackup(configPath, backupPath);
        throw error;
      }
      const activationRecheck = await recheckPluginRuntimeActivation(name, normalized, { delaysMs: [0, 1500, 3000, 5000], timeoutMs: 3500 }).catch((e) => ({
        proven: false,
        pending: true,
        rootCause: `UNPROVEN_RUNTIME/PENDING_ACTIVATION: recheck gagal dijalankan: ${redactSecrets(e instanceof Error ? e.message : String(e))}`,
        attempts: 0,
        last: null,
      }));
      // Shim self-heal (Save to Config pipeline): ensure filesystem-discovery shim for saved plugin(s) (idempotent; skips incompatible/DSH).
      let shimHealResult = null;
      try {
        const sh = await selfHealPluginFilesystemShims(configPath, config);
        if (sh && Array.isArray(sh.notes) && sh.notes.some(n => n && n.status === 'written')) {
          console.error('[plugin-shim-save-config] ' + name + ': self-heal wrote ' + sh.notes.filter(n => n && n.status === 'written').map(n => n.name).join(', '));
        }
        shimHealResult = sh;
      } catch (e) {
        console.warn('[plugin-shim-save-config] ' + name + ': shim self-heal skipped: ' + redactSecrets(String(e && e.message ? e.message : e)));
      }
      return { view: await buildPluginView(name, normalized), backupPath, existed, activationRecheck, shimHeal: shimHealResult };
    });
  }

  async function removePluginConfig(name) {
    validatePluginName(name);
    return withConfigLock(async () => {
      const doc = await getActiveConfigDoc();
      const configPath = assertConfigPath(doc.path);
      const config = await readConfigFile(configPath);
      const plugins = ensurePlugins(config);
      const existed = plugins.some(p => p?.name === name);
      const original = deepClone(config);
      let backupPath = null;
      if (existed) {
        const idx = plugins.findIndex(p => p?.name === name);
        if (idx !== -1) plugins.splice(idx, 1);
        backupPath = await backupConfig(configPath);
        try {
          await writeConfigAtomic(configPath, config);
          const readBack = await readConfigFile(configPath);
          const readBackPlugins = readBack.plugins || [];
          if (readBackPlugins.some(p => p?.name === name)) {
            throw new HttpError(500, 'Verifikasi penghapusan gagal: plugin masih ada.');
          }
        } catch (error) {
          if (backupPath) await restoreConfigFromBackup(configPath, backupPath);
          throw error;
        }
      }
      return { existed, backupPath };
    });
  }

  async function togglePlugin(name, enabled) {
    validatePluginName(name);
    return withConfigLock(async () => {
      const doc = await getActiveConfigDoc();
      const configPath = assertConfigPath(doc.path);
      const config = await readConfigFile(configPath);
      const plugins = ensurePlugins(config);
      const idx = plugins.findIndex(p => p?.name === name);
      if (idx === -1) {
        throw new HttpError(409, `Plugin "${name}" tidak ada di konfigurasi.`);
      }
      const existing = plugins[idx];
      const normalized = { ...deepClone(existing), enabled };
      delete normalized.package; // bookkeeping-only: config tidak menyimpan field package
      const original = deepClone(config);
      plugins[idx] = normalized;
      const backupPath = await backupConfig(configPath);
      try {
        await writeConfigAtomic(configPath, config);
        const readBack = await readConfigFile(configPath);
        const writtenEntry = (readBack.plugins || []).find(p => p?.name === name);
        if (!sameJson(writtenEntry, normalized)) {
          throw new HttpError(500, 'Verifikasi konfigurasi gagal: data plugin tidak cocok setelah penulisan.');
        }
      } catch (error) {
        await restoreConfigFromBackup(configPath, backupPath);
        throw error;
      }
      return { view: await buildPluginView(name, normalized), backupPath };
    });
  }

  async function runStdioMcpTest(command, cwd, environment, effectiveTimeout) {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let lineBuffer = '';
    let initResolved = false;
    let spawned = null;
    const startTime = Date.now();

    return new Promise((resolve) => {
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        try { clearTimeout(killTimer); } catch {}
        try { if (spawned) spawned.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { if (spawned) spawned.kill('SIGKILL'); } catch {} }, 800).unref?.();
        resolve(payload);
      };

      const killTimer = setTimeout(() => {
        finish({ ok: false, error: 'TIMEOUT', status: { status: 'failed', error: 'Waktu tunggu MCP handshake habis.' }, durationMs: Date.now() - startTime, resources: null });
      }, effectiveTimeout);

      const processLineBuffer = () => {
        let nl;
        while ((nl = lineBuffer.indexOf('\n')) !== -1) {
          const line = lineBuffer.slice(0, nl).replace(/\r$/, '').trim();
          lineBuffer = lineBuffer.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (!msg || typeof msg !== 'object') continue;
          if (msg.id === 1 && !initResolved) {
            initResolved = true;
            if (msg.error) {
              finish({ ok: false, error: 'MCP_INITIALIZE_FAILED', status: { status: 'failed', error: String(msg.error.message || 'Initialize error') }, durationMs: Date.now() - startTime, resources: null, stderr: stderr.slice(0, 1000) });
              return;
            }
            const result = msg.result || {};
            if (!result.protocolVersion) {
              finish({ ok: false, error: 'PROTOCOL_ERROR', status: { status: 'failed', error: 'Respons initialize tidak memiliki protocolVersion.' }, durationMs: Date.now() - startTime, resources: null, stderr: stderr.slice(0, 1000) });
              return;
            }
            if (!result.serverInfo) {
              finish({ ok: false, error: 'PROTOCOL_ERROR', status: { status: 'failed', error: 'Respons initialize tidak memiliki serverInfo.' }, durationMs: Date.now() - startTime, resources: null, stderr: stderr.slice(0, 1000) });
              return;
            }
            try { if (spawned && spawned.stdin) spawned.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n'); } catch {}
            finish({ ok: true, error: null, status: { status: 'connected' }, durationMs: Date.now() - startTime, resources: null, protocolVersion: result.protocolVersion, serverInfo: result.serverInfo || null });
          }
        }
      };

      try {
        const env = { ...baseCommandEnv(), ...(environment || {}) };
        spawned = spawn(command[0], command.slice(1), { cwd: cwd || process.cwd(), env, stdio: ['pipe', 'pipe', 'pipe'] });

        spawned.stdout.on('data', (d) => {
          const chunk = d.toString();
          stdout += chunk;
          if (stdout.length > 20000) stdout = stdout.slice(-20000);
          lineBuffer += chunk;
          processLineBuffer();
        });
        spawned.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 4000) stderr = stderr.slice(-4000); });
        spawned.on('error', (e) => {
          if (!initResolved) finish({ ok: false, error: 'SPAWN_FAILED', status: { status: 'failed', error: redactSecrets(e.message || String(e)) }, durationMs: Date.now() - startTime, resources: null });
        });
        spawned.on('close', (code) => {
          if (!settled && !initResolved) {
            finish({ ok: false, error: 'PROCESS_EXITED', status: { status: 'failed', error: `Proses MCP keluar sebelum handshake selesai (exit ${code}).` }, durationMs: Date.now() - startTime, resources: null, stderr: stderr.slice(0, 1000) });
          }
        });

        const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'oc-mcp-test', version: '1.0' } } };
        try { spawned.stdin.write(JSON.stringify(init) + '\n'); } catch { /* close/error handler akan menangani */ }
      } catch (e) {
        finish({ ok: false, error: 'SPAWN_FAILED', status: { status: 'failed', error: redactSecrets(e.message || String(e)) }, durationMs: Date.now() - startTime, resources: null });
      }
    });
  }

  async function syncRuntimeStatusToBackend(name) {
    // Beri tahu backend bahwa server ini telah lulus inisialisasi MCP stdio
    // sehingga runtime status (dan badge kartu di listServers) berubah menjadi
    // Connected. Hanya mencoba; gagalnya tidak membatalkan hasil tes asli
    // (tidak memalsikan status). Menggunakan endpoint yang sudah ada.
    try {
      await backendFetch(`/api/mcp/${encodeURIComponent(name)}/connect`, { method: 'POST' });
      for (let i = 0; i < 4; i++) {
        await sleep(500);
        const runtime = await listRuntime();
        const item = runtime.find((it) => it.name === name);
        if (item && item.status && item.status.status === 'connected') return;
      }
    } catch {}
  }

  async function testServer(name, timeoutMs) {
    validateServerName(name);
    const effectiveTimeout = Math.max(3000, Math.min(Number(timeoutMs) || 15000, 60000));
    const doc = await getActiveConfigDoc();
    const configPath = assertConfigPath(doc.path);
    const config = await readConfigFile(configPath);
    const servers = ensureMcpServers(config);
    const serverConfig = Object.prototype.hasOwnProperty.call(servers, name) ? servers[name] : null;
    const wasDisabled = Boolean(serverConfig && serverConfig.disabled === true);
    const start = Date.now();
    let runtimeConfig = serverConfig ? deepClone(serverConfig) : null;

    const registry = loadMcpRegistrySafe();
    const regEntry = registry.servers?.[name] || null;
    const transport = (regEntry && regEntry.transport) ? regEntry.transport : (serverConfig && serverConfig.transport) ? serverConfig.transport : 'stdio';
    const configCommand = serverConfig && Array.isArray(serverConfig.command) ? serverConfig.command : null;
    const configCwd = serverConfig && typeof serverConfig.cwd === 'string' ? serverConfig.cwd : null;
    const configEnv = serverConfig && typeof serverConfig.environment === 'object' && !Array.isArray(serverConfig.environment) ? serverConfig.environment : (serverConfig && typeof serverConfig.env === 'object' && !Array.isArray(serverConfig.env) ? serverConfig.env : null);
    const regCommand = regEntry && Array.isArray(regEntry.command) ? regEntry.command : null;
    const regCwd = regEntry && typeof regEntry.cwd === 'string' ? regEntry.cwd : null;

    const command = configCommand || regCommand || null;
    const cwd = configCwd || regCwd || null;

    try {
      // Jalur stdio-native: spawn subprocess langsung, lakukan MCP initialize handshake via stdin/stdout
      if (transport === 'stdio' && command && Array.isArray(command) && command.length > 0) {
        // Cek keberadaan executable/entrypoint sebelum spawn
        const binPath = command[0];
        let binExists = false;
        try { binExists = fs.existsSync(binPath); } catch { binExists = false; }
        if (!binExists) {
          const missingResult = {
            ok: false,
            error: 'PACKAGE_NOT_FOUND',
            status: { status: 'failed', error: `Executable tidak ditemukan: ${binPath}` },
            durationMs: Date.now() - start,
            resources: null,
          };
          recordMcpProof(name, { status: 'failed', source: 'test', durationMs: missingResult.durationMs, error: missingResult.status.error });
          return missingResult;
        }
        const stdioResult = await runStdioMcpTest(command, cwd, configEnv, effectiveTimeout);
        if (stdioResult.ok && stdioResult.status && stdioResult.status.status === 'connected') {
          // Record honest proof first so listServers reflects Connected even if runtime sync is unavailable.
          recordMcpProof(name, { status: 'connected', source: 'test', durationMs: stdioResult.durationMs });
          // Best-effort: sync to OpenCode backend runtime (may not persist for on-demand stdio).
          await syncRuntimeStatusToBackend(name);
          return {
            ...stdioResult,
            status: {
              ...(stdioResult.status || { status: 'connected' }),
              status: 'connected',
              source: 'test',
              lastTestedAt: getMcpProof(name)?.at,
              lastTestOk: true,
              ...(typeof stdioResult.durationMs === 'number' ? { lastTestDurationMs: stdioResult.durationMs } : {}),
            },
          };
        }
        recordMcpProof(name, {
          status: 'failed',
          source: 'test',
          durationMs: stdioResult.durationMs,
          error: redactSecrets((stdioResult && (stdioResult.error || (stdioResult.status && stdioResult.status.error))) || 'Tes MCP stdio gagal.'),
        });
        return {
          ...stdioResult,
          status: {
            ...((stdioResult && stdioResult.status) || { status: 'failed' }),
            ...(getMcpProof(name)?.at ? { lastTestedAt: getMcpProof(name).at, lastTestOk: false, source: 'test' } : {}),
          },
        };
      }

      // Jalur backend HTTP (transport non-stdio / kompatibilitas mundur)
      if (runtimeConfig && wasDisabled) {
        runtimeConfig.disabled = false;
        await backendFetch(`/api/mcp/${encodeURIComponent(name)}`, {
          method: 'PUT',
          body: JSON.stringify({ config: runtimeConfig }),
        });
      }
      await backendFetch(`/api/mcp/${encodeURIComponent(name)}/connect`, { method: 'POST' });

      let last = null;
      while (Date.now() - start < effectiveTimeout) {
        const runtime = await listRuntime();
        last = runtime.find(item => item.name === name) || null;
        const state = last?.status?.status;
        if (state === 'connected' || state === 'failed' || state === 'needs_auth') break;
        await sleep(500);
      }

      const status = last?.status || { status: 'unknown' };
      let resources = null;
      if (status.status === 'connected') {
        try {
          const catalog = await backendFetch('/api/mcp/resource');
          const data = catalog?.data || {};
          resources = {
            resources: Array.isArray(data.resources) ? data.resources.filter(item => item.server === name) : [],
            templates: Array.isArray(data.templates) ? data.templates.filter(item => item.server === name) : [],
          };
        } catch {}
      }

      let error;
      if (status.status === 'failed') error = redactSecrets(status.error || 'Koneksi gagal.');
      else if (status.status === 'needs_auth') error = 'Server membutuhkan autentikasi.';
      else if (status.status !== 'connected') error = 'Tes koneksi timeout atau status tidak diketahui.';

      const durationMs = Date.now() - start;
      if (status.status === 'connected') {
        recordMcpProof(name, { status: 'connected', source: 'test', durationMs });
      } else if (status.status === 'failed' || status.status === 'unknown' || status.status === 'pending') {
        recordMcpProof(name, { status: 'failed', source: 'test', durationMs, error: error || 'Tes gagal.' });
      }
      const proof = getMcpProof(name);
      const statusWithProof = {
        ...(status || { status: 'unknown' }),
        ...(proof?.at ? { lastTestedAt: proof.at, lastTestOk: proof.status === 'connected', source: proof.source || 'test' } : {}),
        ...(typeof durationMs === 'number' ? { lastTestDurationMs: durationMs } : {}),
      };

      return {
        ok: status.status === 'connected',
        status: statusWithProof,
        ...(error ? { error } : {}),
        durationMs,
        resources,
      };
    } catch (error) {
      return {
        ok: false,
        status: { status: 'failed', error: redactSecrets(error.message) },
        error: redactSecrets(error.message),
        durationMs: Date.now() - start,
        resources: null,
      };
    } finally {
      if (runtimeConfig && wasDisabled) {
        try {
          await backendFetch(`/api/mcp/${encodeURIComponent(name)}`, {
            method: 'PUT',
            body: JSON.stringify({ config: serverConfig }),
          });
        } catch {}
        try {
          await backendFetch(`/api/mcp/${encodeURIComponent(name)}/disconnect`, { method: 'POST' });
        } catch {}
      }
    }
  }

  async function inspectNpm(source, spec) {
    const { name, versionSpec } = parseNpmSpec(spec);
    const encodedName = name.startsWith('@') ? name.replace('/', '%2F') : encodeURIComponent(name);
    const meta = await fetchJson(`https://registry.npmjs.org/${encodedName}`);
    const version = resolveNpmVersion(meta, versionSpec);
    const pkg = meta.versions?.[version];
    if (!pkg || typeof pkg !== 'object') throw new HttpError(404, `Metadata versi ${version} tidak ditemukan.`);

    const readme = String(meta.readme || pkg.readme || '').slice(0, 200000);
    const reasons = [];
    const warnings = [];
    const indicators = detectMcpIndicators({ ...pkg, name: pkg.name || name }, readme);
    if (indicators.length === 0) {
      reasons.push('Package tidak terdeteksi sebagai MCP server (tidak ada indikator MCP pada nama, keywords, deskripsi, atau README).');
    }

    const hasEntry = Boolean(pkg.bin || pkg.main);
    if (!hasEntry) reasons.push('Package tidak mendeklarasikan entry point bin/main.');

    const nodeRange = pkg.engines && pkg.engines.node ? String(pkg.engines.node) : '';
    if (nodeRange) {
      try {
        if (!semver.satisfies(process.versions.node, nodeRange, { includePrerelease: true })) {
          reasons.push(`Membutuhkan Node ${nodeRange}; runtime saat ini ${process.versions.node}.`);
        }
      } catch {
        warnings.push(`Range Node tidak dapat diparse: ${nodeRange}.`);
      }
    }

    const osList = Array.isArray(pkg.os) ? pkg.os.map(String) : [];
    if (osList.length > 0 && !osList.includes('linux') && !osList.includes('android') && !osList.includes('*')) {
      reasons.push(`Package membatasi OS: ${osList.join(', ')}.`);
    }
    const cpuList = Array.isArray(pkg.cpu) ? pkg.cpu.map(String) : [];
    if (cpuList.length > 0 && !cpuList.includes('arm64') && !cpuList.includes('*')) {
      reasons.push(`Package membatasi CPU: ${cpuList.join(', ')}.`);
    }

    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    const lifecycle = ['preinstall', 'install', 'postinstall', 'prepare'].filter(key => typeof scripts[key] === 'string' && scripts[key].trim());
    if (lifecycle.length > 0) {
      warnings.push(`Lifecycle script tidak dijalankan (--ignore-scripts): ${lifecycle.join(', ')}. Entry prebuilt akan diverifikasi setelah instalasi.`);
    }

    const dependencies = { ...(pkg.dependencies || {}), ...(pkg.optionalDependencies || {}) };
    const nativeDependencies = Object.keys(dependencies).filter(dep => NATIVE_PACKAGE_HINTS.some(hint => dep === hint || dep.startsWith(`${hint}/`)));
    if (nativeDependencies.length > 0) {
      warnings.push(`Dependency native terdeteksi: ${nativeDependencies.join(', ')}. Kompatibilitas Android ARM64 akan diverifikasi saat instalasi.`);
    }

    const suggestedName = sanitizeName(String(pkg.name || name).split('/').pop().replace(/^server[-_]/, ''));
    const keywords = Array.isArray(pkg.keywords) ? pkg.keywords.map(String) : (typeof pkg.keywords === 'string' ? pkg.keywords.split(/[,\s]+/).filter(Boolean) : []);
    return {
      source,
      sourceType: 'npm',
      packageName: name,
      version,
      description: String(pkg.description || ''),
      homepage: String(pkg.homepage || meta.homepage || ''),
      repository: typeof pkg.repository === 'string'
        ? pkg.repository
        : (pkg.repository && typeof pkg.repository === 'object' ? String(pkg.repository.url || '') : ''),
      license: typeof pkg.license === 'string' ? pkg.license : '',
      compatible: reasons.length === 0,
      reasons,
      warnings,
      scripts: lifecycle,
      dependencies: Object.keys(dependencies).slice(0, 50),
      nativeDependencies,
      envHints: extractEnvHints(`${readme}\n${pkg.description || ''}`),
      engines: nodeRange,
      enginesObj: (pkg.engines && typeof pkg.engines === 'object') ? pkg.engines : {},
      os: osList,
      cpu: cpuList,
      installSpec: `${name}@${version}`,
      installPlan: {
        type: 'npm',
        spec: `${name}@${version}`,
        transport: 'stdio',
        suggestedName,
        commandPreview: [NODE_BIN, `<install>/node_modules/${name}/<entry>`],
      },
      // additive metadata for plugin framework classification / UI
      keywords,
      peerDependencies: (pkg.peerDependencies && typeof pkg.peerDependencies === 'object') ? pkg.peerDependencies : {},
      dependenciesMap: (pkg.dependencies && typeof pkg.dependencies === 'object') ? pkg.dependencies : {},
      dsh: pkg.dsh || null,
      hasBin: !!pkg.bin,
      readmeSnippet: readme.slice(0, 2000),
      author: (typeof pkg.author === 'string' ? pkg.author : (pkg.author && pkg.author.name ? String(pkg.author.name) : (meta.author && (typeof meta.author === 'string' ? meta.author : meta.author.name)) || '')),
      downloadsWeekly: null,
      stars: null,
    };
  }

  async function inspectGit(source) {
    const parsed = parseGitSource(source);
    if (parsed.subpath) {
      return unsupportedInspection(
        source,
        parsed.host === 'gitlab.com' ? 'gitlab' : 'github',
        `${parsed.owner}/${parsed.repo}`,
        ['Subdirektori repository belum didukung. Gunakan package npm/PyPI atau repository dengan package.json di root.'],
        { homepage: parsed.url, repository: parsed.url },
      );
    }
    if (parsed.host === 'gitlab.com') {
      return unsupportedInspection(
        source,
        'gitlab',
        `${parsed.owner}/${parsed.repo}`,
        ['Sumber GitLab memerlukan git untuk instalasi, tetapi binary git tidak dapat dieksekusi di environment ini. Gunakan package npm/PyPI atau repository GitHub dengan entry prebuilt.'],
        { homepage: parsed.url, repository: parsed.url, version: parsed.ref },
      );
    }

    const repoMeta = await fetchJson(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    const defaultBranch = String(repoMeta.default_branch || 'main');
    const ref = parsed.ref || defaultBranch;
    const rawBase = `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${encodePathSegments(ref)}`;

    let pkg = null;
    try {
      pkg = await fetchJson(`${rawBase}/package.json`);
    } catch (error) {
      if (error.status === 404) {
        return unsupportedInspection(
          source,
          'github',
          `${parsed.owner}/${parsed.repo}`,
          ['Repository tidak memiliki package.json di root. Instalasi Python/Git dari source belum didukung.'],
          {
            version: ref,
            description: String(repoMeta.description || ''),
            homepage: String(repoMeta.html_url || parsed.url),
            repository: parsed.url,
            license: String(repoMeta.license?.spdx_id || ''),
          },
        );
      }
      throw error;
    }

    const reasons = [];
    const warnings = [];
    const indicators = detectMcpIndicators({
      name: pkg.name || `${parsed.owner}/${parsed.repo}`,
      description: pkg.description || repoMeta.description || '',
      keywords: pkg.keywords || [],
    });
    if (indicators.length === 0) {
      reasons.push('Repository tidak terdeteksi sebagai MCP server (tidak ada indikator MCP pada package.json atau deskripsi repo).');
    }

    const entryCandidates = [];
    if (typeof pkg.bin === 'string') entryCandidates.push(pkg.bin);
    else if (pkg.bin && typeof pkg.bin === 'object') entryCandidates.push(...Object.values(pkg.bin));
    if (typeof pkg.main === 'string') entryCandidates.push(pkg.main);

    let prebuiltFound = false;
    for (const relative of entryCandidates.slice(0, 8)) {
      if (typeof relative !== 'string' || !relative) continue;
      const clean = relative.replace(/^\.\//, '');
      if (clean.includes('..') || clean.startsWith('/')) continue;
      try {
        await safeFetch(`${rawBase}/${encodePathSegments(clean)}`);
        prebuiltFound = true;
        break;
      } catch {}
    }
    if (entryCandidates.length === 0) reasons.push('package.json tidak mendeklarasikan entry point bin/main.');
    else if (!prebuiltFound) {
      reasons.push('Entry prebuilt tidak ditemukan di repository. Build dari source tidak dijalankan (--ignore-scripts), sehingga instalasi akan gagal.');
    }

    const nodeRange = pkg.engines && pkg.engines.node ? String(pkg.engines.node) : '';
    if (nodeRange) {
      try {
        if (!semver.satisfies(process.versions.node, nodeRange, { includePrerelease: true })) {
          reasons.push(`Membutuhkan Node ${nodeRange}; runtime saat ini ${process.versions.node}.`);
        }
      } catch {
        warnings.push(`Range Node tidak dapat diparse: ${nodeRange}.`);
      }
    }

    const osList = Array.isArray(pkg.os) ? pkg.os.map(String) : [];
    if (osList.length > 0 && !osList.includes('linux') && !osList.includes('android') && !osList.includes('*')) {
      reasons.push(`Package membatasi OS: ${osList.join(', ')}.`);
    }
    const cpuList = Array.isArray(pkg.cpu) ? pkg.cpu.map(String) : [];
    if (cpuList.length > 0 && !cpuList.includes('arm64') && !cpuList.includes('*')) {
      reasons.push(`Package membatasi CPU: ${cpuList.join(', ')}.`);
    }

    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    const lifecycle = ['preinstall', 'install', 'postinstall', 'prepare'].filter(key => typeof scripts[key] === 'string' && scripts[key].trim());
    if (lifecycle.length > 0) {
      warnings.push(`Lifecycle script tidak dijalankan (--ignore-scripts): ${lifecycle.join(', ')}.`);
    }

    const dependencies = { ...(pkg.dependencies || {}), ...(pkg.optionalDependencies || {}) };
    const nativeDependencies = Object.keys(dependencies).filter(dep => NATIVE_PACKAGE_HINTS.some(hint => dep === hint || dep.startsWith(`${hint}/`)));
    if (nativeDependencies.length > 0) {
      warnings.push(`Dependency native terdeteksi: ${nativeDependencies.join(', ')}.`);
    }

    const packageName = String(pkg.name || `${parsed.owner}/${parsed.repo}`);
    const suggestedName = sanitizeName(packageName.split('/').pop().replace(/^server[-_]/, ''));
    const keywords = Array.isArray(pkg.keywords) ? pkg.keywords.map(String) : (typeof pkg.keywords === 'string' ? pkg.keywords.split(/[,\s]+/).filter(Boolean) : []);
    return {
      source,
      sourceType: 'github',
      packageName,
      version: String(pkg.version || ref),
      description: String(pkg.description || repoMeta.description || ''),
      homepage: String(repoMeta.html_url || parsed.url),
      repository: parsed.url,
      license: String(repoMeta.license?.spdx_id || pkg.license || ''),
      compatible: reasons.length === 0,
      reasons,
      warnings,
      scripts: lifecycle,
      dependencies: Object.keys(dependencies).slice(0, 50),
      nativeDependencies,
      envHints: extractEnvHints(String(pkg.description || '')),
      engines: nodeRange,
      enginesObj: (pkg.engines && typeof pkg.engines === 'object') ? pkg.engines : {},
      os: osList,
      cpu: cpuList,
      installSpec: `github:${parsed.owner}/${parsed.repo}#${ref}`,
      installPlan: {
        type: 'github',
        spec: `github:${parsed.owner}/${parsed.repo}#${ref}`,
        transport: 'stdio',
        suggestedName,
        commandPreview: [NODE_BIN, `<install>/node_modules/${packageName}/<entry>`],
      },
      keywords,
      peerDependencies: (pkg.peerDependencies && typeof pkg.peerDependencies === 'object') ? pkg.peerDependencies : {},
      dependenciesMap: (pkg.dependencies && typeof pkg.dependencies === 'object') ? pkg.dependencies : {},
      dsh: pkg.dsh || null,
      hasBin: !!pkg.bin,
      readmeSnippet: String(pkg.description || '').slice(0, 2000),
      author: (typeof pkg.author === 'string' ? pkg.author : (pkg.author && pkg.author.name ? String(pkg.author.name) : (repoMeta.owner && repoMeta.owner.login ? String(repoMeta.owner.login) : ''))),
      downloadsWeekly: null,
      stars: repoMeta.stargazers_count ?? null,
      forks: repoMeta.forks_count ?? null,
      openIssues: repoMeta.open_issues_count ?? null,
      updatedAt: repoMeta.updated_at || repoMeta.pushed_at || null,
    };
  }

  async function getPythonVersion() {
    if (pythonVersionCache) return pythonVersionCache;
    try {
      const output = await runSimple(PYTHON_BIN, ['-c', 'import sys; print(".".join(map(str, sys.version_info[:3])))']);
      pythonVersionCache = output.trim() || 'unknown';
    } catch {
      pythonVersionCache = 'unknown';
    }
    return pythonVersionCache;
  }

  async function pythonSatisfies(version, spec) {
    if (!version || version === 'unknown') return true;
    try {
      const output = await runSimple(PYTHON_BIN, [
        '-c',
        'import sys; from packaging.specifiers import SpecifierSet; from packaging.version import Version; print(Version(sys.argv[1]) in SpecifierSet(sys.argv[2]))',
        version,
        spec,
      ]);
      return output.trim() === 'True';
    } catch {
      return true;
    }
  }

  async function inspectPypi(source, spec) {
    const match = String(spec).match(/^([A-Za-z0-9._-]+)(?:==([A-Za-z0-9._+!-]+))?$/);
    if (!match) throw new HttpError(400, 'Nama package PyPI tidak valid. Gunakan nama atau nama==versi.');
    const name = match[1];
    const requestedVersion = match[2] || '';
    const url = requestedVersion
      ? `https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(requestedVersion)}/json`
      : `https://pypi.org/pypi/${encodeURIComponent(name)}/json`;
    const meta = await fetchJson(url);
    const info = meta.info || {};
    const version = requestedVersion || String(info.version || '');
    if (!version) throw new HttpError(404, 'Versi PyPI tidak ditemukan.');

    const reasons = [];
    const warnings = [];
    const indicators = detectMcpIndicators({
      name: info.name || name,
      description: info.summary || '',
      keywords: info.keywords || '',
    }, String(info.description || '').slice(0, 200000));
    if (indicators.length === 0) {
      reasons.push('Package tidak terdeteksi sebagai MCP server (tidak ada indikator MCP pada nama, keywords, deskripsi, atau README).');
    }

    const urls = Array.isArray(meta.urls) ? meta.urls : [];
    const pureWheels = urls.filter(item => item && item.packagetype === 'bdist_wheel' && /py3-none-any|py2\.py3-none-any/i.test(String(item.filename || '')));
    if (pureWheels.length === 0) {
      reasons.push('Tidak ada wheel pure-Python (py3-none-any). Instalasi dengan --only-binary tidak dijamin pada Android ARM64.');
    }

    const requiresPython = String(info.requires_python || '');
    if (requiresPython) {
      const currentPython = await getPythonVersion();
      if (!(await pythonSatisfies(currentPython, requiresPython))) {
        reasons.push(`Membutuhkan Python ${requiresPython}; runtime saat ini ${currentPython}.`);
      }
    }

    const requiresDist = Array.isArray(info.requires_dist) ? info.requires_dist : [];
    const projectUrls = info.project_urls && typeof info.project_urls === 'object' ? info.project_urls : {};
    const suggestedName = sanitizeName(name.replace(/^mcp[-_]server[-_]/, ''));
    return {
      source,
      sourceType: 'pypi',
      packageName: name,
      version,
      description: String(info.summary || ''),
      homepage: String(info.home_page || ''),
      repository: String(projectUrls.Source || projectUrls.Repository || ''),
      license: String(info.license || ''),
      compatible: reasons.length === 0,
      reasons,
      warnings,
      scripts: [],
      dependencies: requiresDist.slice(0, 50),
      nativeDependencies: [],
      envHints: extractEnvHints(String(info.description || '').slice(0, 200000)),
      engines: requiresPython ? `Python ${requiresPython}` : '',
      os: [],
      cpu: [],
      installSpec: `${name}==${version}`,
      installPlan: {
        type: 'pypi',
        spec: `${name}==${version}`,
        transport: 'stdio',
        suggestedName,
        commandPreview: [PYTHON_BIN, '<install>/run.py'],
      },
    };
  }

  function normalizeSearchQuery(raw) {
    let q = String(raw || '').trim();
    if (!q) return { query: '', registryHint: null, cleaned: '', intent: null };
    let registryHint = null;
    let intent = null;
    // strip common install commands
    const patterns = [
      /^\s*npm\s+(?:i|install|add)\s+/i,
      /^\s*pnpm\s+(?:add|i|install)\s+/i,
      /^\s*yarn\s+add\s+/i,
      /^\s*pip\s+install\s+/i,
      /^\s*pip3\s+install\s+/i,
      /^\s*python\s+-m\s+pip\s+install\s+/i,
      /^\s*python3\s+-m\s+pip\s+install\s+/i,
      /^\s*uv\s+pip\s+install\s+/i,
      /^\s*install\s+/i,
    ];
    for (const p of patterns) { if (p.test(q)) { q = q.replace(p, ''); break; } }
    // registry prefix
    const m = q.match(/^(npm|pypi):\s*(.+)$/i);
    if (m) { registryHint = m[1].toLowerCase(); q = m[2].trim(); }
    // drop flags
    q = q.split(/\s+/).filter(t => t && !t.startsWith('-')).join(' ').trim();
    // if command left a package spec with version, keep name mostly
    q = q.replace(/^['"]|['"]$/g, '');
    // intent/synonym normalization (plugin search quality; no fabricated metadata)
    const ql = q.toLowerCase().trim();
    // IMPORTANT: do NOT rewrite package identifiers/URLs/paths (e.g. @scope/name, owner/repo, https://, ./path).
    // Only rewrite plain human search intent queries.
    const looksLikePackageSpec = /^@?[a-z0-9._-]+\/[a-z0-9._-]+(?:@[^\s]+)?$/i.test(ql)
      || /^@[a-z0-9._-]+(?:@[^\s]+)?$/i.test(ql)
      || /^https?:\/\//i.test(ql)
      || /^git\+https:/i.test(ql)
      || /^[.\/~]/.test(ql)
      || /^[a-z]:[\\/]/i.test(ql)
      || /^npm:/i.test(ql) || /^pypi:/i.test(ql);
    const synonymMap = [
      { match: ['notifikasi','notification','notify','notif'], query: 'notification', intent: 'notification' },
      { match: ['pty terminal','terminal pty','pty','terminal','tty'], query: 'pty', intent: 'pty' },
    ];
    // Do not rewrite slug-like package names that merely contain an intent keyword
    // (e.g. "opencode-notifier" / typo "opencode-notifer") — keep identifier intact.
    const looksLikePackageSlug = /[a-z0-9]+[-_][a-z0-9_-]+/i.test(ql) && !/\s/.test(ql);
    if (!looksLikePackageSpec && !looksLikePackageSlug) {
      for (const rule of synonymMap) {
        if (rule.match.some(tok => ql === tok)) {
          intent = rule.intent;
          if (rule.intent === 'notification' && !/notification|notify/.test(ql)) q = rule.query;
          if (rule.intent === 'pty' && !/pty/.test(ql)) q = rule.query;
          break;
        }
      }
      // typo tolerance for intent keywords (e.g. "notifiksi", "ptty")
      if (!intent) {
        for (const rule of synonymMap) {
          for (const tok of rule.match) {
            const sim = (function(a,b){a=String(a||'').toLowerCase();b=String(b||'').toLowerCase();if(!a||!b)return 0; if(a===b) return 1; const m=a.length,n=b.length; const dp=Array.from({length:m+1},()=>Array(n+1).fill(0)); for(let i=0;i<=m;i++)dp[i][0]=i; for(let j=0;j<=n;j++)dp[0][j]=j; for(let i=1;i<=m;i++) for(let j=1;j<=n;j++){const cost=a[i-1]===b[j-1]?0:1; dp[i][j]=Math.min(dp[i-1][j]+1,dp[i][j-1]+1,dp[i-1][j-1]+cost);} const dist=dp[m][n]; return 1-dist/Math.max(a.length,b.length);})(ql, tok);
            if (sim >= 0.72) { intent = rule.intent; q = rule.query; break; }
          }
          if (intent) break;
        }
      }
    } else if (!looksLikePackageSpec && looksLikePackageSlug) {
      // keep original slug query; only set intent hint when obvious, no rewrite
      for (const rule of synonymMap) {
        if (rule.match.some(tok => ql === tok)) { intent = rule.intent; break; }
      }
    }
    const cleaned = q;
    return { query: q, registryHint, cleaned, intent, original: String(raw||'').trim() };
  }

  function levenshtein(a, b) {
    a = String(a||'').toLowerCase(); b = String(b||'').toLowerCase();
    if (a === b) return 0; if (!a.length) return b.length; if (!b.length) return a.length;
    const m = a.length, n = b.length; const dp = Array.from({length:m+1}, ()=>Array(n+1).fill(0));
    for (let i=0;i<=m;i++) dp[i][0]=i; for (let j=0;j<=n;j++) dp[0][j]=j;
    for (let i=1;i<=m;i++) for (let j=1;j<=n;j++) {
      const cost = a[i-1]===b[j-1]?0:1;
      dp[i][j]=Math.min(dp[i-1][j]+1, dp[i][j-1]+1, dp[i-1][j-1]+cost);
    }
    return dp[m][n];
  }
  function similarity(a,b){
    a=String(a||'').toLowerCase(); b=String(b||'').toLowerCase();
    if(!a||!b) return 0; if(a===b) return 1;
    const dist=levenshtein(a,b); return 1 - dist / Math.max(a.length,b.length);
  }
  function tokenize(s){ return String(s||'').toLowerCase().replace(/[@/]/g,' ').split(/[^a-z0-9]+/).filter(Boolean); }

  function scoreCandidate(query, cand, intent = null) {
    const q = String(query||'').trim().toLowerCase();
    const name = String(cand.name||'').toLowerCase();
    const short = name.replace(/^@[^/]+\//,'');
    const tokensQ = tokenize(q);
    const tokensN = tokenize(name);
    let score = 0; let reasons = [];
    if (!q) return {score:0,reasons};
    if (name === q || short === q) { score += 100; reasons.push('exact'); }
    else if (name.includes(q) || short.includes(q) || q.includes(short)) { score += 60; reasons.push('contains'); }
    const sim = Math.max(similarity(q,name), similarity(q,short));
    if (sim >= 0.92) { score += 70; reasons.push('near-exact'); }
    else if (sim >= 0.75) { score += 45; reasons.push('fuzzy'); }
    else if (sim >= 0.55) { score += 20; reasons.push('fuzzy-low'); }
    // token overlap
    const overlap = tokensQ.filter(t=>tokensN.includes(t)).length;
    if (overlap>0) { score += overlap * 15; reasons.push('token'); }
    // keyword/description
    const hay = `${name} ${String(cand.description||'')} ${(cand.keywords||[]).join(' ')}`.toLowerCase();
    for (const t of tokensQ) { if (t.length>=3 && hay.includes(t)) score += 5; }
    // alias hints
    const aliases = {
      'fetch': ['@modelcontextprotocol/server-fetch','mcp-server-fetch'],
      'filesystem': ['@modelcontextprotocol/server-filesystem','mcp-server-filesystem'],
      'memory': ['@modelcontextprotocol/server-memory','mcp-server-memory'],
      'sequential-thinking':['@modelcontextprotocol/server-sequential-thinking','mcp-server-sequential-thinking'],
      'browser-stdout': ['browser-stdout'],
      'git': ['@modelcontextprotocol/server-git','mcp-server-git'],
    };
    for (const [k,vals] of Object.entries(aliases)) {
      if (q === k || tokensQ.includes(k)) {
        if (vals.some(v=>name===v.toLowerCase())) { score += 40; reasons.push('alias'); }
      }
    }
    // boost known MCP packages for "mcp" intent
    if (tokensQ.includes('mcp') && /mcp|modelcontextprotocol/.test(name)) { score += 15; reasons.push('mcp-intent'); }
    // plugin intent boosts (search quality)
    const hayIntent = `${name} ${String(cand.description||'').toLowerCase()} ${(cand.keywords||[]).join(' ').toLowerCase()}`;
    if (intent === 'notification' && /notif|notification|notify/.test(hayIntent)) { score += 40; reasons.push('intent-notification'); }
    if (intent === 'pty' && /pty|terminal/.test(hayIntent)) { score += 40; reasons.push('intent-pty'); }
    return { score, reasons: [...new Set(reasons)] };
  }

  function classifyNpm(meta, readme='') {
    const name = String(meta?.name||'');
    const desc = String(meta?.description||'');
    const keywords = Array.isArray(meta?.keywords)?meta.keywords.map(String):[];
    const bin = meta?.bin;
    const hasBin = !!(bin && (typeof bin === 'string' || (typeof bin === 'object' && Object.keys(bin).length)));
    const engines = meta?.engines || {};
    const hay = `${name} ${desc} ${keywords.join(' ')} ${String(readme||'').slice(0,2000)}`.toLowerCase();
    const mcpSignal = /mcp|model context protocol|modelcontextprotocol/.test(hay) || keywords.some(k=>/mcp/i.test(k));
    const serverSignal = /server/.test(hay);
    let type = 'js-library';
    let reason = 'JavaScript library (metadata indicates library package).';
    if (mcpSignal && (hasBin || serverSignal)) { type = 'mcp-server'; reason = 'NPM package dengan indikator MCP server dan entry/bin yang relevan.'; }
    else if (hasBin) { type = 'cli-executable'; reason = 'NPM package menyediakan executable (bin).'; }
    else if (mcpSignal) { type = 'mcp-server'; reason = 'NPM package memiliki indikator MCP; perlu validasi entry point runtime.'; }
    const entryPoint = typeof bin === 'string' ? bin : (bin && typeof bin==='object' ? Object.values(bin)[0] : (meta?.main || null));
    const compatibleForMcp = type === 'mcp-server' ? !!(hasBin || meta?.main || meta?.exports) : false;
    return { type, reason, hasBin, entryPoint: entryPoint || null, compatibleForMcp };
  }

  function classifyPypi(info) {
    const name = String(info?.name||'');
    const summary = String(info?.summary||'');
    const keywords = String(info?.keywords||'');
    const hay = `${name} ${summary} ${keywords}`.toLowerCase();
    const mcpSignal = /mcp|model context protocol/.test(hay);
    // scripts unknown from JSON alone unless we inspect more; mark based on metadata
    let type = 'python-library';
    let reason = 'Python package (metadata indicates library).';
    if (mcpSignal && /server/.test(hay)) { type='mcp-server'; reason='PyPI package dengan indikator MCP server; entry point perlu validasi.'; }
    else if (mcpSignal) { type='mcp-server'; reason='PyPI package dengan indikator MCP; perlu validasi entry point.'; }
    return { type, reason, entryPoint: null, compatibleForMcp: type==='mcp-server' };
  }

  async function searchPackages(rawQuery, opts = {}) {
    const norm = normalizeSearchQuery(rawQuery);
    const { query, registryHint, intent } = norm;
    const q = String(query || '').trim();
    const registryOpt = typeof opts.registry === 'string' ? opts.registry.trim().toLowerCase() : '';
    const effectiveRegistry = registryHint || (registryOpt === 'npm' || registryOpt === 'pypi' ? registryOpt : null);
    if (!q) return { query: rawQuery || '', cleaned: '', registryHint: effectiveRegistry, results: [], suggestion: null, errors: [] };
    const limit = Math.max(1, Math.min(10, Number(opts.limit || 8)));
    if (/^https?:\/\/(?:www\.)?(?:npmjs\.com\/package\/|github\.com\/[^/\s]+\/[^/\s]+)/i.test(String(rawQuery || '').trim())) {
      const insp = await inspectSource(String(rawQuery).trim());
      const isNpm = insp.sourceType === 'npm';
      return { query: rawQuery, cleaned: q, registryHint: isNpm ? 'npm' : null, direct: true, suggestion: null, errors: [], results: [{
        name: insp.packageName, registry: isNpm ? 'npm' : 'github', version: insp.version,
        description: insp.description || '', type: insp.compatible ? 'mcp-server' : 'unknown',
        classificationReason: (insp.reasons || []).join(' ') || 'Direct URL source.',
        compatibility: insp.compatible ? 'compatible' : 'needs_review',
        compatibilityReason: insp.compatible ? 'MCP server candidate (validate before register).' : (insp.reasons || []).join(' '),
        entryPoint: insp.installPlan?.entryPoint?.value || null,
        installSpec: insp.installSpec || (isNpm ? `npm:${insp.packageName}@${insp.version}` : insp.source),
        source: isNpm ? 'npm' : 'github', keywords: insp.keywords || [],
      }] };
    }
    const results = [];
    const errors = [];

    const wantNpm = !effectiveRegistry || effectiveRegistry === 'npm';
    const wantPypi = !effectiveRegistry || effectiveRegistry === 'pypi';

    // NPM exact + search
    if (wantNpm) {
      const npmName = q.replace(/\s+/g,'-');
      // exact
      try {
        const exact = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(npmName)}`);
        const latestVer = exact?.['dist-tags']?.latest;
        const meta = latestVer ? exact?.versions?.[latestVer] : null;
        if (meta) {
          const cls = classifyNpm(meta);
          results.push({
            name: meta.name || npmName,
            registry: 'npm',
            version: latestVer || '',
            description: String(meta.description || ''),
            type: cls.type,
            classificationReason: cls.reason,
            compatibility: cls.type === 'mcp-server' ? (cls.compatibleForMcp ? 'compatible' : 'needs_review') : (cls.type === 'cli-executable' ? 'installable_non_mcp' : 'installable_non_mcp'),
            compatibilityReason: cls.type === 'mcp-server' ? (cls.compatibleForMcp ? 'MCP server candidate (validate before register).' : 'MCP indicator found but executable/entry point needs validation.') : 'Bukan MCP server; tidak boleh didaftarkan sebagai MCP executable.',
            entryPoint: cls.entryPoint,
            installSpec: `npm:${meta.name || npmName}@${latestVer || 'latest'}`,
            source: 'npm',
            keywords: Array.isArray(meta.keywords) ? meta.keywords : [],
            peerDependencies: meta.peerDependencies || {},
            dependenciesMap: meta.dependencies || {},
            enginesObj: meta.engines || {},
            dsh: meta.dsh || null,
            hasBin: !!meta.bin,
          });
        }
      } catch (e) { /* ignore */ }
      // search
      try {
        const sr = await fetchJson(`https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(q)}&size=${limit}`);
        for (const obj of (sr?.objects || [])) {
          const pkg = obj.package || {};
          const name = String(pkg.name || '');
          if (!name) continue;
          if (results.some(r=>r.registry==='npm' && r.name===name)) continue;
          const keywords = Array.isArray(pkg.keywords)?pkg.keywords:[];
          // lightweight classify from search metadata
          const hay = `${name} ${pkg.description||''} ${keywords.join(' ')}`.toLowerCase();
          const mcpSignal = /mcp|modelcontextprotocol/.test(hay);
          const type = mcpSignal ? 'mcp-server' : 'js-library';
          results.push({
            name,
            registry: 'npm',
            version: String(pkg.version || ''),
            description: String(pkg.description || ''),
            type,
            classificationReason: mcpSignal ? 'Indikator MCP pada metadata pencarian; perlu inspeksi.' : 'Library/Package NPM (berdasarkan metadata pencarian).',
            compatibility: mcpSignal ? 'needs_review' : 'installable_non_mcp',
            compatibilityReason: mcpSignal ? 'Perlu inspect untuk validasi entry point MCP.' : 'Bukan MCP server; tidak boleh didaftarkan sebagai MCP executable.',
            entryPoint: null,
            installSpec: `npm:${name}@${pkg.version || 'latest'}`,
            source: 'npm',
            keywords,
          });
        }
      } catch (e) { errors.push('npm search failed'); }
    }

    // PyPI exact
    if (wantPypi) {
      const candidates = [q, q.replace(/\s+/g,'-'), q.replace(/\s+/g,'_'), q.replace(/_/g,'-')];
      const seen = new Set();
      for (const cand of candidates) {
        const name = cand.trim(); if (!name) continue;
        const key = name.toLowerCase(); if (seen.has(key)) continue; seen.add(key);
        try {
          const info = await fetchJson(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`);
          const pkgInfo = info?.info || {};
          const cls = classifyPypi(pkgInfo);
          const pkgName = String(pkgInfo.name || name);
          if (results.some(r=>r.registry==='pypi' && r.name.toLowerCase()===pkgName.toLowerCase())) continue;
          results.push({
            name: pkgName,
            registry: 'pypi',
            version: String(pkgInfo.version || ''),
            description: String(pkgInfo.summary || ''),
            type: cls.type,
            classificationReason: cls.reason,
            compatibility: cls.type === 'mcp-server' ? 'needs_review' : 'installable_non_mcp',
            compatibilityReason: cls.type === 'mcp-server' ? 'Perlu inspect untuk validasi entry point MCP PyPI.' : 'Bukan MCP server; tidak boleh didaftarkan sebagai MCP executable.',
            entryPoint: null,
            installSpec: `pypi:${pkgName}==${pkgInfo.version || ''}`,
            source: 'pypi',
          });
        } catch (e) { /* ignore */ }
      }
      // try common MCP alias for pypi
      if (tokenize(q).includes('mcp') || tokenize(q).includes('fetch')) {
        for (const cand of ['mcp-server-fetch', 'mcp-server-'+q.replace(/\s+/g,'-')]) {
          const key=cand.toLowerCase(); if(seen.has(key)) continue; seen.add(key);
          try {
            const info = await fetchJson(`https://pypi.org/pypi/${encodeURIComponent(cand)}/json`);
            const pkgInfo = info?.info || {}; const cls = classifyPypi(pkgInfo);
            const pkgName = String(pkgInfo.name || cand);
            if (results.some(r=>r.registry==='pypi' && r.name.toLowerCase()===pkgName.toLowerCase())) continue;
            results.push({ name: pkgName, registry:'pypi', version:String(pkgInfo.version||''), description:String(pkgInfo.summary||''), type: cls.type, classificationReason: cls.reason, compatibility: cls.type==='mcp-server'?'needs_review':'installable_non_mcp', compatibilityReason: cls.type==='mcp-server'?'Perlu inspect untuk validasi entry point MCP PyPI.':'Bukan MCP server; tidak boleh didaftarkan sebagai MCP executable.', entryPoint:null, installSpec:`pypi:${pkgName}==${pkgInfo.version||''}`, source:'pypi' });
          } catch(e){}
        }
      }
    }

    // typo fallback: try simple single-edit variants for npm exact lookup
    const hasExactPre = results.some(r => (scoreCandidate(q,r).reasons||[]).includes('exact'));
    if (!hasExactPre && wantNpm && q.length >= 4 && q.length <= 40) {
      const variants = new Set();
      const base = q.toLowerCase().replace(/\s+/g,'-');
      for (let i=0;i<base.length;i++) {
        variants.add(base.slice(0,i)+base.slice(i+1)); // deletion
        if (i < base.length-1) variants.add(base.slice(0,i)+base[i+1]+base[i]+base.slice(i+2)); // transpose
        for (const ch of ['s','r','e','o','t','n','l','m','c','p','-']) variants.add(base.slice(0,i)+ch+base.slice(i)); // insertion
      }
      for (const ch of ['s','r','e','o','t','n','l','m','c','p','-']) variants.add(base+ch);
      // limit attempts
      let attempts = 0;
      for (const v of variants) {
        if (attempts++ > 60) break;
        if (!v || v===base) continue;
        try {
          const exact = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(v)}`);
          const latestVer = exact?.['dist-tags']?.latest;
          const meta = latestVer ? exact?.versions?.[latestVer] : null;
          if (meta && !results.some(r=>r.registry==='npm' && r.name===meta.name)) {
            const cls = classifyNpm(meta);
            results.push({ name: meta.name || v, registry:'npm', version: latestVer||'', description:String(meta.description||''), type: cls.type, classificationReason: cls.reason, compatibility: cls.type==='mcp-server'?(cls.compatibleForMcp?'compatible':'needs_review'):'installable_non_mcp', compatibilityReason: cls.type==='mcp-server'?(cls.compatibleForMcp?'MCP server candidate (validate before register).':'MCP indicator found but executable/entry point needs validation.'):'Bukan MCP server; tidak boleh didaftarkan sebagai MCP executable.', entryPoint: cls.entryPoint, installSpec:`npm:${meta.name||v}@${latestVer||'latest'}`, source:'npm', _typoFrom:q });
          }
        } catch(e) { /* miss */ }
      }
    }

    // score + sort
    for (const r of results) { const sc = scoreCandidate(q, r, intent); r._score = sc.score; r._reasons = sc.reasons; if (r._typoFrom) { r._score += 35; r._reasons.push('typo-correction'); } }
    // typo suggestion (if no strong exact)
    let suggestion = null;
    const best = results.slice().sort((a,b)=>b._score-a._score)[0];
    const hasExact = results.some(r => (r._reasons||[]).includes('exact'));
    if (!hasExact && best && best._score >= 45) suggestion = best.name;
    // filter out very weak noise unless nothing else
    let filtered = results.filter(r => r._score >= 20 || (r._reasons||[]).includes('exact') || (r._reasons||[]).includes('typo-correction') || (r._reasons||[]).some(x=>String(x).startsWith('intent-')));
    if (filtered.length === 0) filtered = results;
    filtered.sort((a,b)=> (b._score-a._score) || String(a.name).localeCompare(String(b.name)));
    // cap
    const out = filtered.slice(0, limit).map(({_score,_reasons,_typoFrom,...rest}) => ({
      ...rest,
      // plugin-UI friendly additive fields (MCP keeps existing fields)
      sourceType: rest.sourceType || rest.registry || rest.source || 'unknown',
      packageName: rest.packageName || rest.name,
      installSpec: rest.installSpec || (rest.registry === 'pypi' ? `pypi:${rest.name}` : `npm:${rest.name}`),
      compatible: typeof rest.compatible === 'boolean' ? rest.compatible : (rest.compatibility === 'compatible' ? true : rest.compatibility === 'incompatible' ? false : undefined),
      entryPoint: rest.entryPoint ?? null,
      matchScore: _score,
      matchReasons: _reasons,
      ...( _typoFrom ? { suggestedFor: _typoFrom } : {}),
    }));
    return { query: rawQuery || '', cleaned: q, registryHint: effectiveRegistry, suggestion, results: out, errors };
  }

  function assertFixtureName(name){
    const n = String(name||'').trim();
    if(!/^[A-Za-z0-9._-]+$/.test(n) || n === '.' || n === '..') throw new HttpError(400, 'Nama fixture tidak valid.');
    return n;
  }
  function resolveFixtureDir(name){
    if (!FIXTURE_MODE_ENABLED) throw new HttpError(403, 'Local fixture source disabled (test harness only).');
    const n = assertFixtureName(name);
    const root = path.resolve(FIXTURE_ROOT);
    const dir = path.resolve(root, n);
    const rootPrefix = root + path.sep;
    if (!(dir === root || dir.startsWith(rootPrefix))) throw new HttpError(403, 'Fixture path di luar root.');
    let realRoot, realDir;
    try { realRoot = fs.realpathSync(root); } catch { throw new HttpError(404, 'Fixture root tidak ditemukan.'); }
    try { realDir = fs.realpathSync(dir); } catch { throw new HttpError(404, `Fixture tidak ditemukan: ${n}`); }
    const realRootPrefix = realRoot + path.sep;
    if (!realDir.startsWith(realRootPrefix)) throw new HttpError(403, 'Fixture symlink/path escape ditolak.');
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) throw new HttpError(403, 'Fixture symlink ditolak.');
    const rst = fs.statSync(dir);
    if (!rst.isDirectory()) throw new HttpError(400, 'Fixture harus berupa direktori.');
    return { name:n, dir:realDir, root:realRoot };
  }
  function readFixtureManifest(fixtureDir, name){
    const mf = path.join(fixtureDir, 'fixture.json');
    let meta;
    try { meta = JSON.parse(fs.readFileSync(mf,'utf8')); } catch(e) { throw new HttpError(400, `fixture.json tidak valid: ${e.message}`); }
    const rawCmd = meta && Array.isArray(meta.command) ? meta.command : null;
    if (!rawCmd || rawCmd.length === 0 || rawCmd.some(x=>typeof x !== 'string' || !String(x).trim())) throw new HttpError(400, 'fixture.json command harus array string non-empty.');
    const cmd = rawCmd.map(x=>String(x));
        if (cmd.some(x=>/[\n\r\x00]/.test(String(x)))) throw new HttpError(400, 'fixture.json command mengandung karakter tidak valid.');
    const serverName = String(meta.name || name).trim() || name;
    const version = String(meta.version || '0.0.0-fixture');
    const transport = String(meta.transport || 'stdio');
    const env = (meta.env && typeof meta.env === 'object' && !Array.isArray(meta.env)) ? Object.fromEntries(Object.entries(meta.env).filter(([k,v])=>typeof k==='string' && typeof v==='string')) : {};
    return { command: cmd, serverName, version, transport, description: String(meta.description||'Local fixture'), env };
  }
  async function inspectFixture(raw){
    const name = raw.slice('fixture:'.length).trim();
    const fx = resolveFixtureDir(name);
    const meta = readFixtureManifest(fx.dir, fx.name);
    const command = meta.command;
    // resolve command[0] relative to fixture dir if it is a file inside
    return {
      source: raw,
      sourceType: 'fixture',
      packageName: meta.serverName,
      version: meta.version,
      description: meta.description,
      installPlan: {
        strategy: 'fixture-local',
        suggestedName: meta.serverName,
        packageRoot: fx.dir,
        command,
        cwd: fx.dir,
        transport: meta.transport,
      },
      compatibility: { compatible: true, reasons: ['Local staging fixture (test-harness only).'] },
      compatible: true,
      reasons: ['Local staging fixture (test-harness only).'],
      warnings: ['FIXTURE_MODE: staging test harness only; not for production.'],
      environmentHints: [],
      configFileHints: [],
      fixture: { name: fx.name, root: fx.root },
    };
  }

  async function inspectSource(source) {
    let raw = String(source || '').trim();
    if (!raw) throw new HttpError(400, 'Sumber wajib diisi.');
    if (raw.length > 300) throw new HttpError(400, 'Sumber terlalu panjang.');
    if (/^fixture:/i.test(raw)) return inspectFixture(raw);
    // normalize common install commands ("npm i foo", "pip install foo")
    const norm = normalizeSearchQuery(raw);
    if (norm.cleaned && norm.cleaned !== raw && !/^https?:\/\//i.test(raw) && !/^git\+https?:/i.test(raw) && !/^github:/i.test(raw)) {
      if (norm.registryHint === 'pypi') raw = `pypi:${norm.cleaned}`;
      else if (norm.registryHint === 'npm') raw = `npm:${norm.cleaned}`;
      else raw = norm.cleaned;
    }
    raw = raw.replace(/%40/gi,'@'); const npmUrlMatch = raw.match(/^https?:\/\/(?:www\.)?npmjs\.com\/package\/((?:@[^/\s]+\/)?[^/\s?#]+)(?:\/v\/([^/\s?#]+))?\/?(?:[?#].*)?$/i);
    if (npmUrlMatch) { const n = decodeURIComponent(npmUrlMatch[1]); const v = npmUrlMatch[2] ? decodeURIComponent(npmUrlMatch[2]) : ''; return inspectNpm(raw, v ? `${n}@${v}` : n); }
    if (/^pypi:/i.test(raw)) return inspectPypi(raw, raw.slice(5).trim());
    if (/^npm:/i.test(raw)) return inspectNpm(raw, raw.slice(4).trim());
    if (/^github:/i.test(raw) || /^git\+https:\/\/(www\.)?github\.com\//i.test(raw) || /^https?:\/\/(www\.)?github\.com\//i.test(raw)) {
      return inspectGit(raw);
    }
    if (/^https?:\/\/(www\.)?gitlab\.com\//i.test(raw) || /^git\+https:\/\/(www\.)?gitlab\.com\//i.test(raw)) {
      return inspectGit(raw);
    }
    if (/^@[a-z0-9._-]+\/[a-z0-9._-]+(?:@[^\s]+)?$/i.test(raw) || /^[a-z0-9._-]+(?:@[^\s]+)?$/i.test(raw)) {
      try {
        return await inspectNpm(raw, raw);
      } catch (npmError) {
        if (npmError.status === 404) {
          try {
            return await inspectPypi(raw, raw);
          } catch (pypiError) {
            if (pypiError.status === 404) throw new HttpError(404, `Package "${raw}" tidak ditemukan di npm atau PyPI.`);
            throw pypiError;
          }
        }
        throw npmError;
      }
    }
    return unsupportedInspection(
      raw,
      'unsupported',
      raw,
      ['Format sumber tidak didukung. Gunakan nama package npm/PyPI, npm:..., pypi:..., atau URL repository GitHub/GitLab.'],
    );
  }

  function buildCapabilityManifest(inspection, runtime = {}) {
    const configEval = evaluateConfigRequirements(inspection);
    const requiredEnv = configEval.required.map(p=>p.name);
    const authHints = configEval.userInputRequired;
    const configRequired = requiredEnv.length > 0;
    const manifest = {
      schemaVersion: 1,
      package: {
        name: inspection?.packageName || null,
        version: inspection?.version || null,
        ecosystem: inspection?.sourceType || null,
        source: inspection?.source || null,
      },
      runtime: {
        required: inspection?.sourceType === 'pypi' ? 'python' : (inspection?.sourceType === 'npm' || inspection?.sourceType === 'github' ? 'node' : null),
        transport: 'stdio',
        entrypoint: runtime?.entrypoint || inspection?.installPlan?.entryPoint?.value || null,
        command: runtime?.command || null,
        cwdPolicy: 'absolute-install-dir',
      },
      dependencies: {
        strategy: inspection?.sourceType === 'pypi' ? 'pep517-wheel-first' : 'package-manager-default',
        nativeBuildAllowed: inspection?.sourceType === 'pypi',
      },
      configuration: {
        required: configRequired,
        requiredEnv,
        authRequired: authHints.length > 0,
        authEnv: authHints,
        schemaDiscovery: 'metadata+readme-hints',
        adapter: 'generic-env',
        evaluation: configEval,
      },
      validation: {
        protocol: ['initialize', 'tools/list'],
        safeToolCall: 'conservative-no-required-args-only',
      },
      platform: {
        termux: true,
        android: true,
        arch: process.arch,
        python: inspection?.sourceType === 'pypi' ? (process.env.PYTHON_VERSION || null) : null,
      },
      security: {
        secretsInConfig: false,
        placeholderSecretsForbidden: true,
      },
      verdict: (() => {
        // Pre-flight kompatibilitas: android + playwright/playwright-core => TIDAK KOMPATIBEL sebelum instalasi.
        const deps = Array.isArray(inspection?.dependencies) ? inspection.dependencies : [];
        const nativeDeps = Array.isArray(inspection?.nativeDependencies) ? inspection.nativeDependencies : [];
        const allDeps = [...deps, ...nativeDeps].map(d => String(d).toLowerCase());
        const hasPlaywright = allDeps.some(d => d === 'playwright' || d === 'playwright-core' || d.startsWith('playwright'));
        const isAndroid = process.platform === 'android';
        if (isAndroid && hasPlaywright) {
          return {
            status: 'UNSUPPORTED_PLATFORM',
            reason: 'Tidak Kompatibel di Android — playwright/playwright-core membutuhkan browser biner (Chromium/Firefox/WebKit) yang tidak tersedia di platform android; PLAYWRIGHT_BROWSERS_PATH tidak dapat memenuhi kebutuhan biner browser.',
            confidence: 'high',
            evidence: [`platform=android, dependency playwright/playwright-core terdeteksi`],
            failedChecks: ['UNSUPPORTED_PLATFORM'],
            remainingUnknowns: [],
          };
        }
        const compat = inspection?.compatibility;
        const compatible = compat?.compatible !== false;
        const configReq = configEval.status === 'CONFIG_REQUIRED' || configEval.status === 'CONFIG_BLOCKED';
        const unknown = configEval.status === 'UNKNOWN';
        if (!compatible) {
          const reason = String(compat?.reason || 'compatibility check failed');
          const evidence = Array.isArray(compat?.evidence) ? compat.evidence : (compat?.evidence ? [compat.evidence] : []);
          const hay = `${reason} ${JSON.stringify(evidence)}`.toLowerCase();
          const platformSignals = /(unsupported platform|os not supported|platform not supported|wrong arch|unsupported arch|architecture|arm64|aarch64|x86_64|amd64|elf|mach-o|exe format|not compatible with android|not compatible with termux|libc|glibc|musl|shared librar|cannot open shared object|bad cpu type)/i;
          const runtimeSignals = /(node|python|deno|bun|engine|requires-python|version|runtime|not found|missing runtime)/i;
          const isPlatform = platformSignals.test(hay) && !/requires-python|node engine|python version|runtime version/i.test(hay);
          const status = isPlatform ? 'UNSUPPORTED_PLATFORM' : (runtimeSignals.test(hay) ? 'UNSUPPORTED_RUNTIME' : 'BLOCKED');
          return { status, reason, confidence: 'high', evidence, failedChecks: [status], remainingUnknowns: [] };
        }
        if (configReq) return { status: 'CONFIG_REQUIRED', reason: 'required config/secret evidence detected', confidence: configEval.confidence || 'medium', evidence: (configEval.required||[]).map(x=>x.name), failedChecks:['CONFIG_REQUIRED'], remainingUnknowns:[] };
        if (unknown) return { status: 'UNKNOWN', reason: 'insufficient config evidence', confidence: 'low', evidence: [], failedChecks:[], remainingUnknowns:(configEval.unknowns||[]) };
        return { status: configEval.status === 'CONFIG_NOT_REQUIRED' ? 'SUPPORTED' : 'SUPPORTED_WITH_CONFIGURATION', reason: 'compatible runtime and no blocking config evidence', confidence: configEval.confidence || 'medium', evidence: [], failedChecks:[], remainingUnknowns:(configEval.unknowns||[]) };
      })(),
      status: {
        install: 'unknown',
        config: configEval.status,
        validation: 'NOT_RUN',
      },
    };
    return manifest;
  }

  function classifyInstallError(error) {
    const msg = String((error && error.message) || error || '');
    const rules = [
      ['AUTH_REQUIRED', /AUTH_REQUIRED|API key|token required|unauthorized|forbidden/i],
      ['CONFIG_INVALID', /CONFIG_INVALID/i],
      ['CONFIG_REQUIRED', /CONFIG_REQUIRED/i],
      ['CONFIG_MISSING', /CONFIG_MISSING|missing required env|environment variable/i],
      ['UNSUPPORTED_TRANSPORT', /UNSUPPORTED_TRANSPORT|streamable[- ]http|SSE transport|HTTP transport.*stdio/i],
      ['DEPENDENCY_CONFLICT', /dependency conflict|ResolutionImpossible|conflicting dependencies|Cannot install/i],
      ['PLATFORM_INCOMPATIBLE', /PLATFORM_INCOMPATIBLE|Unsupported wheel|no matching distribution|not supported on this platform/i],
      ['BUILD_FAILURE', /NATIVE_BUILD_FAILED|Failed building wheel|build failed|subprocess-exited-with-error/i],
      ['ENTRYPOINT_ERROR', /ENTRYPOINT_INVALID|Entry point .* tidak ditemukan|command not found/i],
      ['TOOLS_LIST_FAILED', /TOOLS_LIST_FAILED/i],
      ['INITIALIZE_FAILED', /INITIALIZE_FAILED|MCP_PROTOCOL_FAILED|Timeout menunggu respons initialize/i],
      ['UNSUPPORTED_PLATFORM', /Unsupported platform|unsupported platform/i],
      ['RUNTIME_CRASH', /RUNTIME_CRASH|exit code|killed|SIGTERM|SIGKILL/i],
      ['PACKAGE_METADATA_ERROR', /PACKAGE_METADATA_ERROR|metadata|inspect gagal/i],
    ];
    for (const [code, re] of rules) if (re.test(msg)) return code;
    return 'UNKNOWN_ERROR';
  }

  function evaluateConfigRequirements(inspection) {
    const hints = Array.isArray(inspection?.environmentHints) ? inspection.environmentHints : [];
    const configFileHints = Array.isArray(inspection?.configFileHints) ? inspection.configFileHints : [];
    const params = hints.map((h) => {
      if (h && typeof h === 'object' && h.name) {
        const isSecret = !!h.secret || /KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE|CREDENTIAL/i.test(h.name);
        const classification = isSecret ? 'REQUIRED' : (h.classification || 'UNKNOWN');
        return { name: String(h.name).trim(), classification, source: h.source || 'metadata-hint', secret: isSecret, confidence: isSecret ? 'high' : (classification==='UNKNOWN' ? 'low' : 'medium'), reason: isSecret ? 'Name indicates credential/auth material; user input required.' : (classification==='UNKNOWN' ? 'Discovered from source scan; not proven required by docs.' : 'Declared by package metadata/readme hint.') };
      }
      const name = String((typeof h === 'string' ? h : (h?.name || h?.key || '')) || '').trim();
      const isSecret = /KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE|CREDENTIAL/i.test(name);
      return { name, classification: name ? (isSecret ? 'REQUIRED' : 'UNKNOWN') : 'UNKNOWN', source: 'metadata-hint', secret: isSecret, confidence: isSecret ? 'high' : 'low', reason: isSecret ? 'Name indicates credential/auth material; user input required.' : 'Discovered from metadata/readme hint; not proven required.' };
    }).filter(p => p.name);
    const unknowns = params.filter(p=>p.classification==='UNKNOWN' && !p.secret).map(p=>p.name);
    const required = params.filter(p=>p.classification==='REQUIRED');
    const secretRequired = params.filter(p=>p.secret);
    const blockingRequired = required; // REQUIRED (including secrets) block
    const configFilesRequired = configFileHints.filter(h => h && h.required === true);
    const configFilesUnknown = configFileHints.filter(h => !h || h.required !== true);
    const status = secretRequired.length > 0 ? 'CONFIG_REQUIRED'
      : blockingRequired.length > 0 ? 'CONFIG_REQUIRED'
      : configFilesRequired.length > 0 ? 'CONFIG_REQUIRED'
      : (unknowns.length > 0 || configFilesUnknown.length > 0 ? 'CONFIG_VALIDATED' : 'CONFIG_NOT_REQUIRED');
    const notes = [];
    if (params.length === 0 && configFileHints.length === 0) notes.push('No required config detected from available metadata/source hints.');
    else notes.push('Config requirements inferred from metadata/source/CLI evidence; verify against official docs before promotion.');
    if (unknowns.length > 0) notes.push(`Unknown/non-secret env vars detected (not blocking): ${unknowns.join(', ')}.`);
    if (configFileHints.length > 0) notes.push(`Config file hints detected: ${configFileHints.map(h=>String(h.path||h.name||h)).slice(0,5).join(', ')}.`);
    if (configFilesRequired.length > 0) notes.push('Required config file detected by evidence; user/config generation needed before initialize.');
    return { status, params, required, optional: params.filter(p=>p.classification==='OPTIONAL'), unknowns, configFileHints, configFilesRequired, userInputRequired: secretRequired.map(p=>p.name), confidence: secretRequired.length>0 ? 'high' : (params.length===0 && configFileHints.length===0 ? 'medium' : 'low'), evidence: { envHintCount: params.length, configFileHintCount: configFileHints.length, secretRequiredCount: secretRequired.length, unknownCount: unknowns.length }, notes };
  }

  function planSelfHeal({ errorClass, attemptByClass = {}, evidence = {} }) {
    const cls = String(errorClass || 'UNKNOWN_ERROR');
    const attempts = Number(attemptByClass[cls] || 0);
    // UNSUPPORTED_PLATFORM hanya diberi satu kesempatan perbaikan (PLAYWRIGHT_BROWSERS_PATH),
    // lalu jika masih gagal harus di-blockir jujur — tidak ada retry identik berulang.
    const maxByClass = { UNSUPPORTED_PLATFORM: 1 };
    const max = maxByClass[cls] || 3;
    if (attempts >= max) {
      return { allowed: false, action: 'BLOCKED', reason: `Max repair attempts reached for ${cls} (${attempts}/${max})`, attempts, maxAttempts: max };
    }
    const strategies = {
      DEPENDENCY_CONFLICT: { action: 'RETRY_WITH_EVIDENCE', note: 'Re-check wheelhouse/find-links and dependency evidence; no silent downgrade/pin.' },
      BUILD_FAILURE: { action: 'RETRY_TARGETED_BUILD', note: 'Retry only identified native dep with toolchain/wheelhouse evidence; no --no-build-isolation.' },
      PLATFORM_INCOMPATIBLE: { action: 'BLOCKED', note: 'Platform incompatibility requires compatible artifact or supported platform.' },
      UNSUPPORTED_PLATFORM: { action: 'SET_PLAYWRIGHT_BROWSERS_PATH', note: 'Setel PLAYWRIGHT_BROWSERS_PATH dari bukti discoveri, lalu coba ulang initialize. Jika masih gagal: TIDAK KOMPATIBEL di Android.' },
      CONFIG_MISSING: { action: 'REQUEST_USER_INPUT', note: 'Request only required config values; never fabricate secrets.' },
      CONFIG_INVALID: { action: 'REVALIDATE_CONFIG', note: 'Re-validate config against known schema/hints; no guessing.' },
      AUTH_REQUIRED: { action: 'REQUEST_USER_INPUT', note: 'Credential required; ask user. Never store placeholder secret.' },
      ENTRYPOINT_ERROR: { action: 'REINSPECT_ENTRYPOINT', note: 'Re-resolve entrypoint from installed metadata.' },
      INITIALIZE_FAILED: { action: 'RETRY_VALIDATION', note: 'Re-run initialize with captured stderr; inspect runtime evidence.' },
      TOOLS_LIST_FAILED: { action: 'RETRY_VALIDATION', note: 'Re-run tools/list after initialize; confirm protocol behavior.' },
      RUNTIME_CRASH: { action: 'RETRY_VALIDATION', note: 'Capture stderr/exit; retry once only with same config.' },
      PACKAGE_METADATA_ERROR: { action: 'REINSPECT_METADATA', note: 'Re-fetch package metadata from source registry.' },
    };
    const s = strategies[cls] || { action: 'BLOCKED', note: 'No safe evidence-based repair strategy available.' };
    const blocked = s.action === 'BLOCKED';
    return { allowed: !blocked, action: s.action, reason: s.note, attempts, maxAttempts: max, errorClass: cls, evidenceUsed: Object.keys(evidence||{}) };
  }

  function log(job, level, text) {
    const lines = String(text || '').replace(/\r/g, '\n').split('\n');
    for (const line of lines) {
      const trimmed = stripAnsi(line).trim();
      if (!trimmed) continue;
      const safe = redactSecrets(trimmed).slice(0, 800);
      job.logs.push({ at: new Date().toISOString(), level, text: safe });
      if (job.logs.length > MAX_LOGS) job.logs.splice(0, job.logs.length - MAX_LOGS);
    }
    job.updatedAt = new Date().toISOString();
  }

  function runSimple(file, args, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      execFile(file, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout) => {
        if (error) reject(error);
        else resolve(String(stdout || ''));
      });
    });
  }

  function runCommand(job, file, args, options) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const child = execFile(file, args, {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeoutMs || 10 * 60 * 1000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        killSignal: 'SIGTERM',
      }, (error, _stdout, stderr) => {
        if (settled) return;
        settled = true;
        job.child = null;
        if (error) {
          if (job.cancelled) reject(new Error('Instalasi dibatalkan.'));
          else if (error.killed) reject(new Error('Proses instalasi melebihi batas waktu.'));
          else reject(new Error(`${error.message}${stderr ? `: ${String(stderr).slice(-500)}` : ''}`));
        } else {
          resolve();
        }
      });
      job.child = child;
      child.stdout?.on('data', chunk => log(job, 'info', chunk.toString()));
      child.stderr?.on('data', chunk => log(job, 'warn', chunk.toString()));
      child.on('error', error => {
        if (settled) return;
        settled = true;
        job.child = null;
        reject(error);
      });
    });
  }

  async function detectEntryKind(file) {
    const extension = path.extname(file).toLowerCase();
    if (['.js', '.mjs', '.cjs'].includes(extension)) return 'node';
    const handle = await fsp.open(file, 'r');
    try {
      const buffer = Buffer.alloc(128);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead >= 20 && buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46) {
        const machine = buffer.readUInt16LE(18);
        return machine === 0xb7 ? 'native-arm64' : 'native-other';
      }
      if (bytesRead > 2 && buffer[0] === 0x23 && buffer[1] === 0x21) {
        const shebang = buffer.toString('utf8', 2, bytesRead).trim();
        return /node/.test(shebang) ? 'node' : 'script';
      }
      return 'unknown';
    } finally {
      await handle.close();
    }
  }

  async function resolveNpmEntry(job, installDir, packageName) {
    const packageDir = path.join(installDir, 'node_modules', ...packageName.split('/'));
    let pkg;
    try {
      pkg = JSON.parse(await fsp.readFile(path.join(packageDir, 'package.json'), 'utf8'));
    } catch {
      throw new Error(`Package ${packageName} tidak ditemukan setelah instalasi.`);
    }

    const candidates = [];
    const add = value => {
      if (typeof value === 'string' && value && !candidates.includes(value)) candidates.push(value);
    };
    if (typeof pkg.bin === 'string') {
      add(pkg.bin);
    } else if (pkg.bin && typeof pkg.bin === 'object') {
      const keys = Object.keys(pkg.bin);
      const preferred = keys.find(key => /mcp/i.test(key)) || keys.find(key => key === packageName.split('/').pop()) || keys[0];
      if (preferred) add(pkg.bin[preferred]);
      for (const key of keys) add(pkg.bin[key]);
    }
    add(pkg.main);
    for (const relative of ['dist/index.js', 'dist/index.mjs', 'dist/index.cjs', 'index.js', 'index.mjs', 'index.cjs', 'build/index.js', 'lib/index.js', 'src/index.js']) {
      add(relative);
    }

    for (const relative of candidates) {
      const resolved = path.resolve(packageDir, relative);
      if (!resolved.startsWith(packageDir + path.sep)) continue;
      let stat;
      try {
        stat = await fsp.stat(resolved);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const kind = await detectEntryKind(resolved);
      if (kind === 'node') {
        log(job, 'info', `Entry point: ${resolved} (Node.js)`);
        return { command: [NODE_BIN, resolved], cwd: installDir, environment: null };
      }
      if (kind === 'native-arm64') {
        await fsp.chmod(resolved, 0o755);
        log(job, 'info', `Entry point: ${resolved} (native ARM64)`);
        return { command: [resolved], cwd: installDir, environment: null };
      }
      log(job, 'warn', `Entry ${relative} dilewati: bukan JavaScript atau native ARM64.`);
    }
    throw new Error('Entry point MCP yang kompatibel tidak ditemukan. Package mungkin memerlukan build yang tidak dijalankan (--ignore-scripts).');
  }

  async function resolvePipEntry(job, installDir, packageName) {
    const entries = await fsp.readdir(installDir, { withFileTypes: true });
    const normalizedPackage = packageName.toLowerCase().replace(/[-_.]+/g, '_');
    const distInfo = entries.find(entry => entry.isDirectory() && entry.name.endsWith('.dist-info') && entry.name.toLowerCase().startsWith(normalizedPackage + '-'))
      || entries.find(entry => entry.isDirectory() && entry.name.endsWith('.dist-info'));
    const consoleScripts = [];
    if (distInfo) {
      try {
        const text = await fsp.readFile(path.join(installDir, distInfo.name, 'entry_points.txt'), 'utf8');
        let section = '';
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            section = trimmed.slice(1, -1);
            continue;
          }
          if (section !== 'console_scripts') continue;
          const match = trimmed.match(/^([^=]+)=([^:]+):(.+)$/);
          if (match) consoleScripts.push({ name: match[1].trim(), module: match[2].trim(), attr: match[3].trim() });
        }
      } catch {}
    }

    if (consoleScripts.length === 0) {
      if (distInfo) {
        try {
          const topLevel = (await fsp.readFile(path.join(installDir, distInfo.name, 'top_level.txt'), 'utf8'))
            .split(/\r?\n/)
            .map(value => value.trim())
            .filter(Boolean);
          for (const moduleName of topLevel) {
            const mainFile = path.join(installDir, moduleName, '__main__.py');
            try {
              await fsp.access(mainFile);
            } catch {
              continue;
            }
            const wrapper = path.join(installDir, 'run.py');
            await fsp.writeFile(wrapper, `import runpy\nrunpy.run_module(${JSON.stringify(moduleName)}, run_name="__main__")\n`, { mode: 0o600 });
            log(job, 'info', `Entry point: python -m ${moduleName}`);
            return { command: [PYTHON_BIN, wrapper], cwd: installDir, environment: { PYTHONPATH: installDir } };
          }
        } catch {}
      }
      throw new Error('Console script Python tidak ditemukan setelah instalasi.');
    }

    const packageTail = packageName.split('.').pop();
    const preferred = consoleScripts.find(entry => /mcp/i.test(entry.name))
      || consoleScripts.find(entry => entry.name.includes(packageTail))
      || consoleScripts[0];
    const attrParts = preferred.attr.split('.').filter(Boolean);
    const wrapper = path.join(installDir, 'run.py');
    const body = [
      'import sys',
      `sys.path.insert(0, ${JSON.stringify(installDir)})`,
      `import ${preferred.module} as _mod`,
      '_fn = _mod',
      ...attrParts.map(part => `_fn = getattr(_fn, ${JSON.stringify(part)})`),
      'if __name__ == "__main__":',
      '    sys.exit(_fn())',
      '',
    ].join('\n');
    await fsp.writeFile(wrapper, body, { mode: 0o600 });
    log(job, 'info', `Entry point: ${preferred.name} (${preferred.module}:${preferred.attr})`);
    return { command: [PYTHON_BIN, wrapper], cwd: installDir, environment: { PYTHONPATH: installDir } };
  }

  async function runNpmInstall(job, installDir, spec) {
    const npmrc = path.join(installDir, '.npmrc');
    await fsp.writeFile(npmrc, '', { mode: 0o600 });
    const cache = path.join(HOME, '.local/share/opencode/.npm-cache');
    await fsp.mkdir(cache, { recursive: true, mode: 0o700 });
    log(job, 'info', `Menjalankan npm install --ignore-scripts ${spec}`);
    await runCommand(job, NODE_BIN, [
      NPM_CLI, 'install',
      '--prefix', installDir,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--loglevel=error',
      '--registry', 'https://registry.npmjs.org/',
      spec,
    ], {
      cwd: installDir,
      env: {
        ...baseCommandEnv(),
        npm_config_userconfig: npmrc,
        npm_config_cache: cache,
        npm_config_ignore_scripts: 'true',
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
        npm_config_registry: 'https://registry.npmjs.org/',
      },
      timeoutMs: 10 * 60 * 1000,
    });
    log(job, 'info', 'npm install selesai.');
  }

  function parseMissingWheelDeps(text) {
    const out = new Set();
    const src = String(text || '');
    // Common pip messages
    const patterns = [
      /No matching distribution found for ([A-Za-z0-9_.-]+)/g,
      /Could not find a version that satisfies the requirement ([A-Za-z0-9_.-]+)/g,
      /no wheel.*?for\s+([A-Za-z0-9_.-]+)/gi,
    ];
    for (const re of patterns) {
      let m;
      while ((m = re.exec(src))) {
        const name = String(m[1] || '').trim().replace(/[,:;>=<~!]+$/,'');
        if (name && !/^pip$/i.test(name) && !/^python$/i.test(name)) out.add(name);
      }
    }
    // Pip "ResolutionImpossible" sometimes lists packages with no matching distributions on following lines
    const lines = src.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    const marker = 'no matching distributions available for your environment:';
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(marker)) {
        for (let j = i + 1; j < Math.min(i + 15, lines.length); j++) {
          const l = lines[j];
          if (/^to fix this/i.test(l) || /^error:/i.test(l) || l.endsWith(':')) break;
          // package name lines are usually simple tokens
          const m = l.match(/^([A-Za-z0-9_.-]+)$/);
          if (m) {
            const name = m[1].trim();
            if (name && !/^pip$/i.test(name) && !/^python$/i.test(name)) out.add(name);
          }
        }
      }
    }
    // also catch "package versions have conflicting dependencies" with "The conflict is caused by:"? (not a missing wheel)
    return [...out];
  }

  async function detectPythonBuildToolchain() {
    const checks = [
      ['rustc', ['--version']],
      ['cargo', ['--version']],
      ['clang', ['--version']],
      ['cc', ['--version']],
      ['make', ['--version']],
      ['pkg-config', ['--version']],
    ];
    const found = {};
    for (const [bin, args] of checks) {
      try {
        const out = await runSimple(bin, args, 4000);
        found[bin] = { ok: true, version: String(out || '').trim().split('\n')[0].slice(0, 120) };
      } catch {
        found[bin] = { ok: false };
      }
    }
    return found;
  }

  function buildToolHintsForDeps(deps) {
    const hints = new Set(['python', 'pip', 'clang/cc', 'make', 'pkg-config']);
    for (const dep of deps) {
      const n = String(dep || '').toLowerCase();
      if (n === 'rpds-py' || n.includes('rpds') || n.includes('pydantic-core') || n.includes('cryptography') || n.includes('orjson') || n.includes('ruff')) {
        hints.add('rustc');
        hints.add('cargo');
        hints.add('maturin/rust toolchain (Termux: pkg install rust)');
      }
    }
    return [...hints];
  }

  async function discoverLocalWheelhouses() {
    const candidates = [];
    const roots = [
      path.join(HOME, '.local/share/opencode/python-wheelhouse'),
      path.join(process.env.PREFIX || '/data/data/com.termux/files/usr', 'tmp/opencode/phase12-staging/wheels'),
      path.join(process.env.PREFIX || '/data/data/com.termux/files/usr', 'tmp/opencode/phase12-staging/wheels-fix'),
    ];
    for (const root of roots) {
      try {
        const st = await fsp.stat(root);
        if (st.isDirectory()) candidates.push(root);
      } catch {}
    }
    return candidates;
  }

  async function pipInstallOnce(job, installDir, spec, argsExtra, label) {
    const pipConfig = path.join(installDir, '.pip.conf');
    await fsp.writeFile(pipConfig, '', { mode: 0o600 });
    log(job, 'info', `${label}: ${spec}`);
    const wheelhouses = await discoverLocalWheelhouses();
    const findLinksArgs = wheelhouses.flatMap(w => ['--find-links', w]);
    // PIP_FIND_LINKS is space-separated (not path.delimiter like PATH). Use space; paths here are validated local dirs.
    const findLinksEnv = [process.env.PIP_FIND_LINKS, ...wheelhouses].filter(Boolean).join(' ');
    if (wheelhouses.length) log(job, 'info', `Wheelhouse lokal (reuse): ${wheelhouses.join(', ')}`);
    if (findLinksEnv) log(job, 'info', `PIP_FIND_LINKS diwariskan ke subprocess/nested PEP517: ${findLinksEnv}`);
    const baseArgs = [
      '-m', 'pip', 'install',
      '--target', installDir,
      '--no-compile',
      '--no-input',
      '--disable-pip-version-check',
      '--index-url', 'https://pypi.org/simple',
      ...findLinksArgs,
      ...argsExtra,
      spec,
    ];
    await runCommand(job, PYTHON_BIN, baseArgs, {
      cwd: installDir,
      env: {
        ...baseCommandEnv(),
        PIP_CONFIG_FILE: pipConfig,
        PIP_NO_INPUT: '1',
        PIP_DISABLE_PIP_VERSION_CHECK: '1',
        ANDROID_API_LEVEL: process.env.ANDROID_API_LEVEL || '24',
        ...(findLinksEnv ? { PIP_FIND_LINKS: findLinksEnv } : {}),
      },
      timeoutMs: 20 * 60 * 1000,
    });
  }

  async function runPipInstall(job, installDir, spec) {
    // 1) Wheel-only (default safe path)
    try {
      await pipInstallOnce(job, installDir, spec, ['--only-binary=:all:'], 'Menjalankan pip install (wheel-only) --only-binary=:all:');
      log(job, 'info', 'pip install selesai (wheel-only).');
      return;
    } catch (wheelErr) {
      let lastErr = wheelErr;
      const sourceAllowed = new Set(); // deps explicitly allowed to build from source (targeted only)
      for (let attempt = 0; attempt < 5; attempt++) {
        const msg = String(lastErr && lastErr.message ? lastErr.message : lastErr);
        const combined = msg + '\n' + (job.logs || []).slice(-120).map(l => l.text).join('\n');
        const missing = parseMissingWheelDeps(combined);
        const looksLikeWheelIssue = /No matching distribution found|Could not find a version that satisfies the requirement|only-binary|no wheels?|no matching distributions available for your environment/i.test(combined);
        if (!looksLikeWheelIssue) throw lastErr;

        if (attempt === 0) log(job, 'warn', 'Wheel-only gagal. Menganalisis fallback source-build (aman, terisolasi)...');
        let newMissing = missing.filter(d => d && !sourceAllowed.has(d.toLowerCase()));
        if (!newMissing.length) {
          const known = [...sourceAllowed];
          throw new Error(`Instalasi wheel-only gagal${known.length ? ` (sudah coba source-build untuk: ${known.join(', ')})` : ''}, tetapi dependency penyebab baru tidak bisa diidentifikasi dari output pip. Error: ${msg.slice(0, 700)}. Fallback dibatalkan agar tidak melemahkan kebijakan binary-only secara global.`);
        }

        // Inspect failing deps metadata for sdist/wheel availability (best-effort)
        const sdistInfo = [];
        const filteredMissing = [];
        for (const dep of newMissing.slice(0, 8)) {
          try {
            const meta = await fetchJson(`https://pypi.org/pypi/${encodeURIComponent(dep)}/json`);
            const urls = Array.isArray(meta?.urls) ? meta.urls : [];
            const hasSdist = urls.some(u => u && u.packagetype === 'sdist');
            const hasUniversalWheel = urls.some(u => u && u.packagetype === 'bdist_wheel' && /py3-none-any|py2\.py3-none-any/i.test(String(u.filename || '')));
            sdistInfo.push({ dep, hasSdist, hasUniversalWheel, version: String(meta?.info?.version || '') });
            log(job, 'info', `Metadata ${dep}: sdist=${hasSdist ? 'ada' : 'tidak ada'} universalWheel=${hasUniversalWheel ? 'ada' : 'tidak ada'} (latest ${sdistInfo[sdistInfo.length-1].version || '?'})`);
            if (hasUniversalWheel) {
              log(job, 'warn', `Skip source-build untuk ${dep}: wheel universal tersedia; kemungkinan konflik resolusi, bukan wheel-missing murni.`);
              continue;
            }
            filteredMissing.push(dep);
          } catch (e) {
            sdistInfo.push({ dep, hasSdist: null, error: redactSecrets(e.message || String(e)) });
            log(job, 'warn', `Gagal ambil metadata ${dep}: ${redactSecrets(e.message || String(e))}`);
            filteredMissing.push(dep); // unknown, keep conservative
          }
        }
        newMissing = filteredMissing;
        if (!newMissing.length) {
          const known = [...sourceAllowed];
          throw new Error(`Instalasi wheel-only gagal${known.length ? ` (sudah coba source-build untuk: ${known.join(', ')})` : ''}. Dependency terdeteksi punya wheel universal/konflik resolusi (bukan target source-build aman): ${missing.join(', ')}. Error: ${msg.slice(0, 700)}`);
        }
        for (const dep of newMissing) sourceAllowed.add(dep.toLowerCase());
        const deps = [...sourceAllowed];
        log(job, 'info', `Dependency tanpa wheel kompatibel terdeteksi (kumulatif): ${deps.join(', ')}`);
        if (sdistInfo.some(x => x.hasSdist === false && !x.hasUniversalWheel && deps.includes(x.dep))) {
          const noSdist = sdistInfo.filter(x => x.hasSdist === false && !x.hasUniversalWheel && deps.includes(x.dep)).map(x => x.dep).join(', ');
          throw new Error(`Wheel-only gagal dan source distribution tidak tersedia untuk: ${noSdist}. Dependency: ${deps.join(', ')}. Tidak bisa build dari source.`);
        }

        const toolchain = await detectPythonBuildToolchain();
        const requiredHints = buildToolHintsForDeps(deps);
        const needsRust = deps.some(d => /rpds|pydantic-core|cryptography|orjson|ruff/i.test(String(d)));
        const hasCompiler = !!(toolchain.clang?.ok || toolchain.cc?.ok);
        const hasMake = !!toolchain.make?.ok;
        const hasRust = !!(toolchain.rustc?.ok && toolchain.cargo?.ok);
        const blockers = [];
        if (!hasCompiler) blockers.push('compiler C (clang/cc) tidak tersedia');
        if (!hasMake) blockers.push('make tidak tersedia');
        if (needsRust && !hasRust) blockers.push('Rust toolchain (rustc+cargo) tidak tersedia');
        if (blockers.length > 0) {
          throw new Error(
            `Instalasi gagal (wheel-only) untuk dependency: ${deps.join(', ')}. ` +
            `Fallback source-build tidak bisa dijalankan karena: ${blockers.join('; ')}. ` +
            `Toolchain dibutuhkan: ${requiredHints.join(', ')}. ` +
            `Deteksi toolchain: ${Object.entries(toolchain).map(([k,v])=>`${k}=${v.ok ? (v.version||'ok') : 'MISSING'}`).join(', ')}. ` +
            `Tidak ada dependency yang dilewati; instalasi dibatalkan (rollback).`
          );
        }

        // Safe fallback: allow source ONLY for identified missing deps (not global). Others remain wheel-only.
        const noBinaryArgs = deps.flatMap(dep => ['--no-binary', dep]);
        log(job, 'warn', `Mencoba fallback source-build TERISOLASI (pip build isolation default) untuk dependency: ${deps.join(', ')}; package lain tetap wheel-only.`);
        // Clean target dir contents before retry (staging only)
        for (const entry of await fsp.readdir(installDir)) {
          if (entry === '.pip.conf') continue;
          await fsp.rm(path.join(installDir, entry), { recursive: true, force: true });
        }
        try {
          await pipInstallOnce(job, installDir, spec, ['--only-binary=:all:', ...noBinaryArgs], 'Menjalankan pip install fallback (wheel-only + source untuk dep tertentu)');
          log(job, 'info', `pip install selesai (fallback source-build untuk: ${deps.join(', ')}).`);
          return;
        } catch (e) {
          lastErr = e;
          log(job, 'warn', `Fallback attempt ${attempt + 1} gagal: ${redactSecrets(String(e && e.message || e)).slice(0, 400)}`);
          // loop will detect next missing dep if any
        }
      }
      throw lastErr;
    }
  }

  const OPS_STORE_PATH = path.join(HOME, '.local/share/opencode/mcp-operations.json');
  const OPERATION_FINAL_STATUSES = new Set(['completed','failed','cancelled','rolled_back','skipped']);
  const OPERATION_TERMINAL_STATUSES = new Set([...OPERATION_FINAL_STATUSES, 'blocked', 'needs_manual_recovery']);
  async function recordInstallOperation(job, extra = {}) {
    try {
      const now = new Date().toISOString();
      let store = { schemaVersion: 1, updatedAt: now, operations: {}, serverLocks: {}, bulkOperations: {} };
      try {
        const raw = await fsp.readFile(OPS_STORE_PATH, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') store = { ...store, ...parsed };
        if (!store.operations || typeof store.operations !== 'object') store.operations = {};
      } catch {}
      const id = String(job.id || '');
      const prev = store.operations[id] || {};
      const transactionId = String(extra.transactionId || job.transactionId || id || '');
      const op = {
        schemaVersion: 1,
        ...prev,
        operationId: id,
        transactionId,
        serverName: String(extra.serverName || job.packageName || prev.serverName || 'mcp-installer'),
        kind: String(extra.kind || prev.kind || 'install'),
        status: String(extra.status || prev.status || 'running'),
        step: String(extra.step || prev.step || ''),
        message: String(extra.message || prev.message || ''),
        lifecycle: String(extra.lifecycle || job.lifecycle || prev.lifecycle || ''),
        errorClass: extra.errorClass !== undefined ? extra.errorClass : (job.errorClass !== undefined ? job.errorClass : prev.errorClass),
        error: extra.error !== undefined ? String(extra.error) : (prev.error || null),
        repairActions: Array.isArray(extra.repairActions) ? extra.repairActions : (Array.isArray(job.repairActions) ? job.repairActions : (prev.repairActions || [])),
        sourceType: extra.sourceType !== undefined ? extra.sourceType : (job.sourceType || prev.sourceType || null),
        packageName: extra.packageName !== undefined ? extra.packageName : (job.packageName || prev.packageName || null),
        version: extra.version !== undefined ? extra.version : (job.version || prev.version || null),
        updatedAt: now,
        createdAt: prev.createdAt || now,
      };
      if (extra.result && typeof extra.result === 'object') {
        op.result = extra.result;
        // ensure safeToolCall and toolsList are visible at top level of result for observability
        if (op.result && typeof op.result === 'object') {
          if (op.result.runtimeValidation) {
            const rv = op.result.runtimeValidation;
            if (rv.toolsList) op.result.toolsList = rv.toolsList;
            if (rv.safeToolCall !== undefined) op.result.safeToolCall = rv.safeToolCall;
          }
        }
      }
      if (OPERATION_TERMINAL_STATUSES.has(op.status)) op.finishedAt = op.finishedAt || now;
      // Idempotency: never overwrite createdAt, never replace an existing FINAL record with non-terminal.
      // 'blocked' (CONFIG_REQUIRED) is terminal for finishedAt but can be resumed when user provides input,
      // so it is NOT in OPERATION_FINAL_STATUSES and can regress to configuring/initializing.
      const existing = store.operations[id];
      if (existing && OPERATION_FINAL_STATUSES.has(existing.status) && !OPERATION_FINAL_STATUSES.has(op.status)) {
        // keep final status; do not regress from completed/failed/cancelled/rolled_back/skipped
        op.status = existing.status;
        op.finishedAt = existing.finishedAt || now;
      }
      store.operations[id] = op;
      store.updatedAt = now;
      const tmp = OPS_STORE_PATH + '.tmp.' + process.pid;
      await fsp.mkdir(path.dirname(OPS_STORE_PATH), { recursive: true });
      await fsp.writeFile(tmp, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 });
      await fsp.rename(tmp, OPS_STORE_PATH);
      return { ok: true, operationId: id, transactionId, status: op.status, finishedAt: op.finishedAt };
    } catch (e) {
      // best-effort; do not fail install job because history write failed
      try { log(job, 'warn', `Gagal mencatat operation history: ${redactSecrets(e.message || String(e))}`); } catch {}
      return { ok: false, error: String(e.message || e) };
    }
  }

  async function validatePythonImport(job, installDir, moduleName) {
    const script = `import importlib, json\nm=importlib.import_module(${JSON.stringify(moduleName)})\nprint(json.dumps({"ok":True,"file":getattr(m,'__file__',None)}))\n`;
    await runCommand(job, PYTHON_BIN, ['-c', script], {
      cwd: installDir,
      env: { ...baseCommandEnv(), PYTHONPATH: installDir },
      timeoutMs: 60_000,
    });
  }



  function assertStagingPath(target, installRoot = INSTALL_ROOT) {
    const root = path.resolve(installRoot);
    const rootPrefix = root + path.sep;
    const resolved = path.resolve(String(target||''));
    if (!(resolved === root || resolved.startsWith(rootPrefix))) throw new HttpError(403, 'Path di luar staging install root.');
    const rel = path.relative(root, resolved);
    if (!rel || rel === '.' || rel.split(path.sep).includes('..')) throw new HttpError(403, 'Path traversal ditolak.');
    // reject symlink escape on existing path
    try {
      const st = fs.lstatSync(resolved);
      if (st.isSymbolicLink()) throw new HttpError(403, 'Symlink path ditolak.');
      const realRoot = fs.realpathSync(root);
      const real = fs.realpathSync(resolved);
      const realRootPrefix = realRoot + path.sep;
      if (!(real === realRoot || real.startsWith(realRootPrefix))) throw new HttpError(403, 'Path symlink escape ditolak.');
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(403, 'Path staging tidak valid/tidak ditemukan.');
    }
    return resolved;
  }

  async function runStagingRepair({ transactionId, installDir, manifestPath, configPath, schema, schemaPath, packageName, errorClass, serverName }) {
    const tx = String(transactionId || '').trim();
    if (!tx) throw new HttpError(400, 'transactionId required');
    const dir = assertStagingPath(installDir);
    const mPath = manifestPath ? assertStagingPath(manifestPath) : path.join(dir, '.oc-mcp-install.json');
    const cPath = configPath ? assertStagingPath(configPath) : null;
    const sPath = schemaPath ? assertStagingPath(schemaPath) : null;
    // reject symlinks on target files
    for (const p of [mPath, cPath, sPath].filter(Boolean)) {
      try { const st = await fsp.lstat(p); if (st.isSymbolicLink()) throw new HttpError(403, 'Symlink target ditolak.'); } catch (e) { if (e instanceof HttpError) throw e; }
    }
    const beforeCount = await repairJournal.getAttemptCount(tx, errorClass).catch(()=>0);
    if (beforeCount >= 3) {
      return { ok:false, errorClass, action:'BLOCKED', reason:'max attempts reached', attemptNumber:beforeCount, finalDisposition:'BLOCKED', modifiedPaths:[] };
    }
    let result;
    if (errorClass === 'ENTRYPOINT_ERROR') {
      result = await repairEntrypointError({ installDir: dir, manifestPath: mPath, packageName: packageName || '' });
    } else if (errorClass === 'CONFIG_ERROR') {
      result = await repairConfigError({ configPath: cPath || path.join(dir,'config.json'), schemaPath: sPath, schema });
    } else {
      return { ok:false, errorClass, action:'BLOCKED', reason:'no mutating repair executor for class', attemptNumber:beforeCount, finalDisposition:'BLOCKED', modifiedPaths:[] };
    }
    const disposition = result.ok ? 'AUTO_REPAIRED' : 'BLOCKED';
    const rec = await repairJournal.appendAttempt({
      transactionId: tx, server: serverName || null, packageName: packageName || null, errorClass,
      strategy: result.action || null, reason: result.reason || null,
      evidenceBefore: result.before || null, evidenceAfter: result.after || null,
      modifiedPaths: Array.isArray(result.modifiedPaths) ? result.modifiedPaths : [],
      validationResult: { ok: !!result.ok }, finalDisposition: disposition,
    }).catch(e=>({ error:String(e.message||e) }));
    return { ...result, transactionId: tx, attemptNumber: rec?.entry?.attemptNumber ?? (beforeCount+1), finalDisposition: disposition, journal: rec?.path || null };
  }
  async function discoverConfigFileHints(job, installDir, inspection) {
    const hints = [];
    const seen = new Set();
    const add = (h) => { const k=String(h.path||h.name||''); if(!k||seen.has(k)) return; seen.add(k); hints.push(h); };
    // common config file names
    for (const name of ['config.json','config.yaml','config.yml','config.toml','settings.json','.env.example','mcp.json']) {
      try { await fsp.access(path.join(installDir, name)); add({ path:name, source:'install-root', required:false, confidence:'low', reason:'Config-like file present in package/install root.' }); } catch {}
    }
    // README / docs mentions
    for (const rel of ['README.md','readme.md','README','package.json','pyproject.toml']) {
      try {
        const txt = await fsp.readFile(path.join(installDir, rel), 'utf8');
        for (const m of txt.matchAll(/\b([A-Za-z0-9_.-]+\.(?:json|ya?ml|toml))\b/g)) {
          const name=m[1]; if (/package\.json|tsconfig|lock/.test(name)) continue;
          if (/config|settings|\.env/i.test(name)) add({ path:name, source:`${rel}:mention`, required:false, confidence:'low', reason:`Config-like filename mentioned in ${rel}.` });
        }
        if (/config(?:uration)?\s+file/i.test(txt) && /required/i.test(txt)) add({ path:'(mentioned)', source:`${rel}:text`, required:false, confidence:'low', reason:`README mentions required config file; manual verification needed.` });
      } catch {}
    }
    if (hints.length) log(job,'info',`Config file hints: ${hints.map(h=>h.path).slice(0,6).join(', ')}`);
    return hints;
  }
  async function discoverEnvRequirements(job, installDir, inspection) {
    const found = [];
    const seen = new Set();
    const add = (name, evidence, secretHint=false, classification='REQUIRED') => {
      const n=String(name||'').trim();
      if(!n || seen.has(n)) return;
      seen.add(n);
      const isSecret = secretHint || /KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE|CREDENTIAL/i.test(n);
      // secret-like always REQUIRED; non-secret source-only defaults to UNKNOWN unless explicitly marked
      const cls = isSecret ? 'REQUIRED' : classification;
      found.push({ name:n, classification:cls, source:evidence, secret:isSecret });
    };
    // 1) existing metadata hints
    for (const h of (Array.isArray(inspection?.environmentHints)?inspection.environmentHints:[])) {
      const name = typeof h === 'string' ? h : (h?.name||h?.key||'');
      add(name, 'metadata/readme-hint', false);
    }
    // 2) scan README / package.json / .env.example in install dir
    const candidates = ['README.md','readme.md','README','README.txt','package.json','.env.example','.env.sample'];
    for (const rel of candidates) {
      try {
        const txt = await fsp.readFile(path.join(installDir, rel), 'utf8');
        // process.env.VAR
        for (const m of txt.matchAll(/process\.env\.([A-Z][A-Z0-9_]{2,})/g)) add(m[1], `${rel}:process.env`);
        for (const m of txt.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]{2,})['"]\]/g)) add(m[1], `${rel}:process.env`);
        // os.environ / os.getenv
        for (const m of txt.matchAll(/os\.environ\[['"]([A-Z][A-Z0-9_]{2,})['"]\]/g)) add(m[1], `${rel}:os.environ`);
        for (const m of txt.matchAll(/os\.environ\.get\(['"]([A-Z][A-Z0-9_]{2,})['"]/g)) add(m[1], `${rel}:os.environ.get`);
        for (const m of txt.matchAll(/os\.getenv\(['"]([A-Z][A-Z0-9_]{2,})['"]/g)) add(m[1], `${rel}:os.getenv`);
        // env var mentions like BRAVE_API_KEY= or `BRAVE_API_KEY`
        for (const m of txt.matchAll(/\b([A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_SECRET|_PASSWORD|_API_KEY|_AUTH))\b/g)) add(m[1], `${rel}:identifier`);
      } catch {}
    }
    // 3) shallow scan of js/py source files (install root + package dir)
    try {
      const scanRoots = [installDir];
      const pkgName = String(inspection?.packageName||'').trim();
      if (pkgName) scanRoots.push(path.join(installDir, 'node_modules', ...pkgName.split('/')));
      const files = [];
      for (const root of scanRoots) {
        for (const e of await fsp.readdir(root, { withFileTypes: true }).catch(()=>[])) {
          if (e.isFile() && /\.(js|mjs|cjs|py|ts)$/.test(e.name)) files.push(path.join(root, e.name));
        }
        for (const d of ['src','dist','lib']) {
          try { for (const e of await fsp.readdir(path.join(root,d),{withFileTypes:true})) { if(e.isFile() && /\.(js|mjs|cjs|py|ts)$/.test(e.name)) files.push(path.join(root,d,e.name)); } } catch {}
        }
      }
      for (const f of files.slice(0,60)) {
        try {
          const txt = await fsp.readFile(f,'utf8');
          const rel = path.relative(installDir,f);
          for (const m of txt.matchAll(/process\.env\.([A-Z][A-Z0-9_]{2,})/g)) add(m[1], `${rel}:process.env`, false, 'UNKNOWN');
          for (const m of txt.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]{2,})['"]\]/g)) add(m[1], `${rel}:process.env`, false, 'UNKNOWN');
          for (const m of txt.matchAll(/os\.environ\[['"]([A-Z][A-Z0-9_]{2,})['"]\]/g)) add(m[1], `${rel}:os.environ`, false, 'UNKNOWN');
          for (const m of txt.matchAll(/os\.getenv\(['"]([A-Z][A-Z0-9_]{2,})['"]/g)) add(m[1], `${rel}:os.getenv`, false, 'UNKNOWN');
        } catch {}
      }
    } catch {}
    // filter out common non-secret noise
    const noise = new Set(['NODE_ENV','HOME','PATH','PWD','SHELL','TERM','USER','LANG','DEBUG','PORT','HOST']);
    const filtered = found.filter(x=>!noise.has(x.name));
    if (filtered.length) log(job,'info',`Env/config discovery: ${filtered.map(x=>x.name).join(', ')}`);
    return filtered;
  }
  async function discoverCliHelp(job, command, cwd, environment) {
    const result = { attempted: false, supported: false, helpText: null, subcommands: [], flags: [], evidence: null };
    if (!Array.isArray(command) || !command.length) return result;
    result.attempted = true;
    try {
      const env = { ...baseCommandEnv(), ...(environment || {}) };
      const out = await new Promise((resolve) => {
        const child = spawn(command[0], [...command.slice(1), '--help'], { cwd: cwd || process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout=''; let stderr='';
        const t = setTimeout(()=>{ try{child.kill('SIGTERM');}catch{} resolve({ok:false,timeout:true,stdout,stderr}); }, 8000);
        child.stdout.on('data',d=>{ stdout += d.toString(); if(stdout.length>8000) stdout=stdout.slice(0,8000); });
        child.stderr.on('data',d=>{ stderr += d.toString(); if(stderr.length>4000) stderr=stderr.slice(0,4000); });
        child.on('error', (e)=>{ clearTimeout(t); resolve({ok:false,error:redactSecrets(e.message||String(e)),stdout,stderr}); });
        child.on('close', (code)=>{ clearTimeout(t); resolve({ok: code===0 || stdout.length>20, code, stdout, stderr}); });
      });
      const text = String(out.stdout || out.stderr || '');
      result.evidence = { exitCode: out.code ?? null, timeout: !!out.timeout, bytes: text.length };
      if (text.trim()) {
        result.supported = true;
        result.helpText = redactSecrets(text).slice(0, 4000);
        const subs = [];
        for (const name of ['init','config','configure','verify','validate','doctor','setup']) {
          if (new RegExp(`\\b${name}\\b`, 'i').test(text)) subs.push(name);
        }
        result.subcommands = subs;
        const flags = [];
        const flagRe = /(?:^|\s)(--[a-z0-9][a-z0-9-]*)/ig;
        let m; while ((m = flagRe.exec(text)) && flags.length < 50) { if (!flags.includes(m[1])) flags.push(m[1]); }
        result.flags = flags;
        // Conservative arg discovery: avoid false positives from module/executable placeholders.
        const usageLines = text.split(/\n/).map(l=>l.trim()).filter(l=>/^usage:/i.test(l));
        const posArgs = [];
        const ignoreNames = new Set(['module','command','commands','executable','python','python3','node','script','file','prog','program','name','options','option','args','arguments']);
        const isPlaceholderNoise = (name) => {
          const n = String(name||'').toLowerCase();
          if (!n) return true;
          if (ignoreNames.has(n)) return true;
          if (/full-path-to-.*(executable|python|node|git)/i.test(n)) return true;
          if (/^(python|node|uv|pip|npx)[\w.-]*$/i.test(n)) return true;
          return false;
        };
        for (const line of usageLines.slice(0,3)) {
          // strip "usage:" and program name tokens (first 1-2 tokens) heuristically
          let rest = line.replace(/^usage:\s*/i,'').trim();
          // remove leading program name tokens until we see an option/placeholder
          rest = rest.replace(/^[^\s<\[]+\s+/, '');
          // remove option blocks like [--foo <bar>] [--flag] so we don't treat option values as positional
          const withoutOptionBlocks = rest.replace(/\[[^\]]*--[^\]]*\]/g, ' ').replace(/--\S+\s+<[^>]+>/g, ' ').replace(/--\S+=<[^>]+>/g, ' ');
          for (const m of withoutOptionBlocks.matchAll(/<([^>\s]+)>/g)) {
            const name = String(m[1]).trim();
            if (isPlaceholderNoise(name) || name.startsWith('-')) continue;
            if (!posArgs.find(x=>x.name===name)) posArgs.push({ name, required:true, kind:'arg', source:'cli-help-usage', reason:`Required positional argument from usage: <${name}>`, confidence:'medium' });
          }
          for (const m of withoutOptionBlocks.matchAll(/\[([^\]\s]+)\]/g)) {
            const name = String(m[1]).trim();
            if (isPlaceholderNoise(name) || name.startsWith('-')) continue;
            if (!posArgs.find(x=>x.name===name)) posArgs.push({ name, required:false, kind:'arg', source:'cli-help-usage', reason:`Optional positional argument from usage: [${name}]`, confidence:'low' });
          }
        }
        // Required option discovery (conservative): only when help/usage marks option as required
        // e.g. "--db-path PATH (required)" or "required: --db-path"
        const optionArgs = [];
        for (const m of text.matchAll(/(^|\n)\s*(--[a-z0-9][a-z0-9-]*)(?:[=\s]+(<[^>]+>|[A-Z][A-Z0-9_-]{1,}))?([^\n]*)/ig)) {
          const flag = m[2];
          const valueName = (m[3]||'').replace(/[<>]/g,'').trim();
          const tail = (m[4]||'');
          const required = /\brequired\b/i.test(tail) || /\(required\)/i.test(tail);
          const hasDefault = /\bdefault\b/i.test(tail) || /\[default[:\s]/i.test(tail);
          if (required && !hasDefault && valueName) {
            if (!optionArgs.find(x=>x.name===flag)) optionArgs.push({ name: flag, valueName, required:true, kind:'opt', source:'cli-help', reason:`Required option from CLI help: ${flag} ${valueName}`, confidence:'medium' });
          }
        }
        // generic fallback: help says "at least one directory/path must be provided" (positional, required)
        if (posArgs.filter(a=>a.required).length === 0 && optionArgs.filter(a=>a.required).length === 0) {
          const lower = text.toLowerCase();
          if ((/at least one\s+(directory|path|folder)/i.test(text) && /must be provided/i.test(text)) || (/required\s+(directory|path|folder)/i.test(text))) {
            const m = lower.match(/(directory|directories|path|folder)/i);
            const name = m ? (m[1].toLowerCase().startsWith('dir') ? 'directory' : 'path') : 'path';
            posArgs.push({ name, required:true, kind:'arg', source:'cli-help-text', reason:'CLI help indicates at least one directory/path argument is required.', confidence:'medium' });
          }
        }
        result.positionalArgs = posArgs;
        result.optionArgs = optionArgs;
        log(job, 'info', `CLI help ditemukan (${text.length} chars)${subs.length?`; subcommands: ${subs.join(',')}`:''}${posArgs.length?`; args: ${posArgs.map(a=>(a.required?'<':'[')+a.name+(a.required?'>':']')).join(' ')}`:''}${optionArgs.filter(a=>a.required).length?`; required options: ${optionArgs.filter(a=>a.required).map(a=>a.name).join(',')}`:''}.`);
      } else {
        log(job, 'warn', 'CLI --help tidak menghasilkan output yang dapat dipakai.');
      }
    } catch (e) {
      result.evidence = { error: redactSecrets(e.message || String(e)) };
      log(job, 'warn', `CLI help discovery gagal: ${redactSecrets(e.message||String(e))}`);
    }
    return result;
  }

  async function mcpJsonRpcPost(url, body, {headers={}, timeoutMs=15000, sessionId=null, protocolVersion=null}={}) {
    const h = { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream', ...headers };
    if (sessionId) h['mcp-session-id'] = sessionId;
    if (protocolVersion) h['mcp-protocol-version'] = protocolVersion;
    const controller = new AbortController();
    const t = setTimeout(()=>controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { method:'POST', headers:h, body: JSON.stringify(body), signal: controller.signal });
      const ct = String(res.headers.get('content-type')||'').toLowerCase();
      const newSession = res.headers.get('mcp-session-id') || sessionId || null;
      if (res.status === 202) return { ok:true, status:res.status, sessionId:newSession, notification:true, contentType:ct };
      const text = await res.text();
      if (ct.includes('text/event-stream')) {
        // parse SSE events, return last JSON-RPC response matching id if present
        let last=null; let response=null;
        const blocks = text.split(/\n\n+/);
        for (const block of blocks) {
          const dataLines = block.split(/\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart());
          if (!dataLines.length) continue;
          const data = dataLines.join('\n').trim();
          if (!data) continue;
          try { const msg = JSON.parse(data); last = msg; if (body && body.id !== undefined && msg && msg.id === body.id) response = msg; } catch {}
        }
        return { ok: res.ok, status:res.status, sessionId:newSession, contentType:ct, sse:true, message: response || last, raw:text.slice(0,4000) };
      }
      let json=null; try { json = JSON.parse(text); } catch {}
      return { ok: res.ok, status:res.status, sessionId:newSession, contentType:ct, message: json, raw:text.slice(0,4000) };
    } finally { clearTimeout(t); }
  }

  async function validateMcpStreamableHttp(job, endpointUrl, environment) {
    const start = Date.now();
    const evidence = { transport:'streamable-http', endpointUrl, steps:[] };
    const candidates = [];
    const base = String(endpointUrl||'').replace(/\/+$/,'');
    for (const p of [base, base+'/mcp', base+'/api/mcp']) { if (!candidates.includes(p)) candidates.push(p); }
    try {
      let init=null, initMsg=null, endpointUsed=base, sessionId=null, protocolVersion=null;
      const initReq = { jsonrpc:'2.0', id:1, method:'initialize', params:{ protocolVersion:'2025-03-26', capabilities:{}, clientInfo:{name:'oc-mcp-manager', version:'1.0'} } };
      for (const cand of candidates) {
        try {
          const r = await mcpJsonRpcPost(cand, initReq, { timeoutMs: 10000 });
          evidence.steps.push({step:'initialize_probe', url:cand, status:r.status, contentType:r.contentType, sessionId:r.sessionId||null});
          const msg = r.message;
          if (r.ok && msg && !msg.error && msg.result?.protocolVersion) { init=r; initMsg=msg; endpointUsed=cand; break; }
          if (r.status === 200 || r.status === 202 || r.status === 401 || r.status === 403) { init=r; initMsg=msg; endpointUsed=cand; break; }
        } catch(e) { evidence.steps.push({step:'initialize_probe', url:cand, error:redactSecrets(e.message||String(e))}); }
      }
      if (!init) return { ok:false, reason:'MCP_PROTOCOL_FAILED', transport:'streamable-http', detail:'No streamable HTTP endpoint responded', evidence };
      if (!initMsg || initMsg.error || !initMsg.result?.protocolVersion) {
        return { ok:false, reason:'INITIALIZE_FAILED', transport:'streamable-http', detail:`Initialize failed (status ${init.status}) at ${endpointUsed}`, evidence, stderr: JSON.stringify(initMsg||init.raw||'').slice(0,1000) };
      }
      sessionId = init.sessionId || null;
      protocolVersion = initMsg.result.protocolVersion;
      evidence.endpointUsed = endpointUsed;
      // initialized notification
      const notif = await mcpJsonRpcPost(endpointUsed, {jsonrpc:'2.0', method:'notifications/initialized', params:{}}, { timeoutMs: 10000, sessionId, protocolVersion });
      evidence.steps.push({step:'notifications/initialized', status:notif.status});
      // tools/list
      const toolsRes = await mcpJsonRpcPost(endpointUsed, {jsonrpc:'2.0', id:2, method:'tools/list', params:{}}, { timeoutMs: 15000, sessionId, protocolVersion });
      evidence.steps.push({step:'tools/list', status:toolsRes.status, contentType:toolsRes.contentType});
      const toolsMsg = toolsRes.message;
      if (!toolsRes.ok || !toolsMsg || toolsMsg.error) {
        return { ok:false, reason:'TOOLS_LIST_FAILED', transport:'streamable-http', detail:`tools/list failed (status ${toolsRes.status})`, evidence, protocolVersion, sessionId, stderr: JSON.stringify(toolsMsg||toolsRes.raw||'').slice(0,1000) };
      }
      const tools = Array.isArray(toolsMsg.result?.tools) ? toolsMsg.result.tools : [];
      const normalizedTools = tools.map(t=>({name:String(t?.name||''), description: typeof t?.description==='string'?t.description.slice(0,200):null, hasInputSchema:!!t?.inputSchema})).filter(t=>t.name);
      let safeToolCall = null;
      const pickSafe = () => {
        const byName = (n) => normalizedTools.find(t=>t.name===n);
        if (byName('ping')) return {name:'ping', args:{}};
        const echo = byName('echo'); if (echo) return {name:'echo', args:{message:'oc-mcp-probe'}};
        const sum = byName('get-sum'); if (sum) return {name:'get-sum', args:{a:1,b:1}};
        // conservative: tool with no required schema properties
        for (const t of normalizedTools) {
          const schema = tools.find(x=>x && x.name===t.name)?.inputSchema;
          const req = Array.isArray(schema?.required) ? schema.required : [];
          if (schema && req.length === 0) return {name:t.name, args:{}};
        }
        return null;
      };
      const safeTool = pickSafe();
      if (safeTool) {
        const call = await mcpJsonRpcPost(endpointUsed, {jsonrpc:'2.0', id:3, method:'tools/call', params:{name:safeTool.name, arguments:safeTool.args}}, { timeoutMs: 15000, sessionId, protocolVersion });
        evidence.steps.push({step:'tools/call', status:call.status, tool:safeTool.name, ok: !!call.ok && !!call.message && !call.message.error});
        safeToolCall = { ok: !!call.ok && !!call.message && !call.message.error, tool:safeTool.name, status:call.status, resultPreview: JSON.stringify(call.message?.result||call.message?.error||'').slice(0,300) };
      }
      return { ok:true, transport:'streamable-http', protocolVersion, sessionId, serverInfo:initMsg.result.serverInfo||null, capabilities:initMsg.result.capabilities||null, tools:normalizedTools, toolsList:{ok:true, count:normalizedTools.length, names:normalizedTools.map(t=>t.name).slice(0,50)}, safeToolCall, evidence, durationMs:Date.now()-start };
    } catch (e) {
      return { ok:false, reason:'MCP_PROTOCOL_FAILED', transport:'streamable-http', detail:redactSecrets(e.message||String(e)), evidence };
    }
  }

  async function validateMcpLegacySse(job, sseUrl, environment) {
    const start = Date.now();
    const evidence = { transport:'legacy-sse', sseUrl, steps:[] };
    try {
      const base = String(sseUrl||'').replace(/\/+$/,'');
      const candidates = [];
      for (const p of [base, base+'/sse', base+'/mcp/sse', base+'/events', base+'/api/sse']) { if (!candidates.includes(p)) candidates.push(p); }
      let res=null, usedUrl=base, controller=null, timer=null;
      let lastStatus=null;
      for (const cand of candidates) {
        controller = new AbortController();
        timer = setTimeout(()=>controller.abort(), 8000);
        try {
          const r = await fetch(cand, { method:'GET', headers:{ 'accept':'text/event-stream' }, signal: controller.signal });
          const ct = String(r.headers.get('content-type')||'');
          evidence.steps.push({step:'sse_connect_probe', url:cand, status:r.status, contentType:ct});
          if (r.ok && ct.includes('text/event-stream')) { res=r; usedUrl=cand; clearTimeout(timer); break; }
          lastStatus=r.status;
          try { r.body?.cancel(); } catch {}
          clearTimeout(timer);
        } catch(e) {
          clearTimeout(timer);
          evidence.steps.push({step:'sse_connect_probe', url:cand, error:redactSecrets(e.message||String(e))});
        }
      }
      if (!res) {
        return { ok:false, reason:'MCP_PROTOCOL_FAILED', transport:'legacy-sse', detail:`SSE connect failed (status ${lastStatus||'no response'})`, evidence };
      }
      evidence.sseEndpointUsed = usedUrl;
      // no abort timer on the live SSE stream (avoid killing session mid-exchange); readUntil has its own deadlines
      // read SSE until endpoint event or timeout
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf=''; let endpointPath=null; let messages=[];
      const readUntil = async (predicate, ms) => {
        const deadline = Date.now()+ms;
        while (Date.now() < deadline) {
          const {value, done} = await reader.read();
          if (done) break;
          buf += decoder.decode(value, {stream:true});
          const parts = buf.split(/\n\n/);
          buf = parts.pop() || '';
          for (const part of parts) {
            let event='message'; const data=[];
            for (const line of part.split(/\n/)) {
              if (line.startsWith('event:')) event=line.slice(6).trim();
              else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
            }
            const dataStr = data.join('\n');
            if (event === 'endpoint') endpointPath = dataStr.trim();
            else {
              try { messages.push(JSON.parse(dataStr)); } catch {}
            }
          }
          if (predicate()) return true;
        }
        return predicate();
      };
      const gotEndpoint = await readUntil(()=>!!endpointPath, 8000);
      evidence.steps.push({step:'endpoint_event', gotEndpoint, endpointPath});
      if (!endpointPath) { clearTimeout(timer); try{controller.abort();}catch{} return { ok:false, reason:'MCP_PROTOCOL_FAILED', transport:'legacy-sse', detail:'No endpoint event received', evidence}; }
      const postUrl = new URL(endpointPath, usedUrl).toString();
      const post = async (msg) => {
        const r = await fetch(postUrl, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(msg) });
        evidence.steps.push({step:'post', id:msg.id||null, method:msg.method, status:r.status});
        return r;
      };
      await post({jsonrpc:'2.0', id:1, method:'initialize', params:{protocolVersion:'2024-11-05', capabilities:{}, clientInfo:{name:'oc-mcp-manager',version:'1.0'}}});
      const gotInit = await readUntil(()=>messages.some(m=>m && m.id===1), 10000);
      const initMsg = messages.find(m=>m && m.id===1);
      if (!gotInit || !initMsg || initMsg.error || !initMsg.result?.protocolVersion) { try{controller.abort();}catch{} return { ok:false, reason:'INITIALIZE_FAILED', transport:'legacy-sse', detail:'Initialize failed', evidence }; }
      await post({jsonrpc:'2.0', method:'notifications/initialized', params:{}});
      evidence.steps.push({step:'notifications/initialized'});
      await post({jsonrpc:'2.0', id:2, method:'tools/list', params:{}});
      // pipeline a safe tools/call speculatively before reading responses (keeps session active)
      await post({jsonrpc:'2.0', id:3, method:'tools/call', params:{name:'echo', arguments:{message:'oc-mcp-probe'}}});
      const gotTools = await readUntil(()=>messages.some(m=>m && m.id===2), 10000);
      const toolsMsg = messages.find(m=>m && m.id===2);
      if (!gotTools || !toolsMsg || toolsMsg.error) { try{controller.abort();}catch{} return { ok:false, reason:'TOOLS_LIST_FAILED', transport:'legacy-sse', detail:'tools/list failed', evidence, protocolVersion:initMsg.result.protocolVersion }; }
      const tools = Array.isArray(toolsMsg.result?.tools) ? toolsMsg.result.tools : [];
      const normalizedTools = tools.map(t=>({name:String(t?.name||''), description: typeof t?.description==='string'?t.description.slice(0,200):null, hasInputSchema:!!t?.inputSchema})).filter(t=>t.name);
      // wait for speculative tools/call (echo); if server doesn't have echo, record not ok
      const hasEcho = normalizedTools.some(t=>t.name==='echo');
      let safeToolCall = null;
      if (hasEcho) {
        const gotCall = await readUntil(()=>messages.some(m=>m && m.id===3), 10000);
        const callMsg = messages.find(m=>m && m.id===3);
        safeToolCall = { ok: !!gotCall && !!callMsg && !callMsg.error, tool:'echo', resultPreview: JSON.stringify(callMsg?.result||callMsg?.error||'').slice(0,300) };
        evidence.steps.push({step:'tools/call', tool:'echo', ok: !!safeToolCall?.ok});
      } else {
        evidence.steps.push({step:'tools/call', tool:'echo', ok:false, detail:'echo not available; speculative call skipped'});
        safeToolCall = { ok:false, tool:'echo', detail:'echo tool not available' };
      }
      try{controller.abort();}catch{}
      return { ok:true, transport:'legacy-sse', protocolVersion:initMsg.result.protocolVersion, serverInfo:initMsg.result.serverInfo||null, tools:normalizedTools, toolsList:{ok:true,count:normalizedTools.length,names:normalizedTools.map(t=>t.name).slice(0,50)}, safeToolCall, evidence, durationMs:Date.now()-start };
    } catch(e) {
      return { ok:false, reason:'MCP_PROTOCOL_FAILED', transport:'legacy-sse', detail:redactSecrets(e.message||String(e)), evidence };
    }
  }

  async function validateMcpStdio(job, command, cwd, environment) {
    return new Promise((resolve) => {
      let settled = false;
      const env = { ...baseCommandEnv(), ...(environment || {}) };
      const child = spawn(command[0], command.slice(1), { cwd: cwd || process.cwd(), env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let phase = 'initialize'; // initialize -> tools_list -> done
      const tools = [];
      const finish = (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill('SIGTERM'); } catch {}
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 800).unref?.();
        resolve(payload);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, reason: phase === 'tools_list' ? 'TOOLS_LIST_FAILED' : 'MCP_PROTOCOL_FAILED', detail: phase === 'tools_list' ? 'Timeout menunggu respons tools/list MCP.' : 'Timeout menunggu respons initialize MCP.', stdout: stdout.slice(0,1000), stderr: stderr.slice(0,1000), phase });
      }, 20000);

      let lineBuffer = '';
      const handleJsonMessage = (msg) => {
        if (!msg || typeof msg !== 'object') return false;
        if (phase === 'initialize' && msg.id === 1) {
          if (msg.error) {
            finish({ ok: false, reason: 'INITIALIZE_FAILED', detail: String(msg.error.message || 'Initialize error'), stderr: stderr.slice(0,1000), phase });
            return true;
          }
          if (msg.result && msg.result.protocolVersion) {
            // Send initialized notification then tools/list
            const initResult = { protocolVersion: msg.result.protocolVersion, serverInfo: msg.result.serverInfo || null, capabilities: msg.result.capabilities || null };
            try {
              child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
              child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
              phase = 'tools_list';
              child.__initResult = initResult;
            } catch (e) {
              finish({ ok: true, ...initResult, tools: [], toolsList: { ok: false, reason: 'TOOLS_LIST_FAILED', detail: redactSecrets(e.message || String(e)) } });
              return true;
            }
          }
          return false;
        } else if (phase === 'tools_list' && msg.id === 2) {
          const initResult = child.__initResult || {};
          if (msg.error) {
            finish({ ok: false, reason: 'TOOLS_LIST_FAILED', detail: String(msg.error.message || 'tools/list error'), stderr: stderr.slice(0,1000), phase, protocolVersion: initResult.protocolVersion || null, serverInfo: initResult.serverInfo || null, capabilities: initResult.capabilities || null });
            return true;
          }
          const list = Array.isArray(msg.result?.tools) ? msg.result.tools : [];
          const normalizedTools = list.map(t => ({ name: String(t?.name || ''), description: typeof t?.description === 'string' ? t.description.slice(0,200) : null, hasInputSchema: !!t?.inputSchema })).filter(t => t.name);
          // attempt safe tools/call (best-effort, conservative)
          const byName = (n) => normalizedTools.find(t=>t.name===n);
          let safe = null;
          if (byName('ping')) safe = {name:'ping', args:{}};
          else if (byName('echo')) safe = {name:'echo', args:{message:'oc-mcp-probe'}};
          else if (byName('get-sum')) safe = {name:'get-sum', args:{a:1,b:1}};
          if (safe) {
            try {
              child.__toolsResult = normalizedTools;
              child.__safeTool = safe;
              child.stdin.write(JSON.stringify({ jsonrpc:'2.0', id:3, method:'tools/call', params:{name:safe.name, arguments:safe.args} }) + '\n');
              phase = 'tools_call';
              return true;
            } catch (e) {
              // fall through to finish without tool call
            }
          }
          finish({ ok: true, ...initResult, tools: normalizedTools, toolsList: { ok: true, count: normalizedTools.length, names: normalizedTools.map(t=>t.name).slice(0,50) }, safeToolCall: null });
          return true;
        } else if (phase === 'tools_call' && msg.id === 3) {
          const initResult = child.__initResult || {};
          const normalizedTools = child.__toolsResult || [];
          const safe = child.__safeTool || {name:'unknown',args:{}};
          const okCall = !msg.error;
          finish({ ok: true, ...initResult, tools: normalizedTools, toolsList: { ok: true, count: normalizedTools.length, names: normalizedTools.map(t=>t.name).slice(0,50) }, safeToolCall: { ok: okCall, tool: safe.name, resultPreview: JSON.stringify(msg.result || msg.error || '').slice(0,300) } });
          return true;
        }
        return false;
      };
      const consumeLineBuffer = () => {
        // Parse complete newline-delimited JSON messages only. Keep incomplete tail in buffer.
        // Safety cap: 2MB for unparsed tail (large tool lists/icons can be big).
        if (lineBuffer.length > 2_000_000) {
          finish({ ok: false, reason: 'MCP_PROTOCOL_FAILED', detail: 'MCP stdout buffer exceeded 2MB without a complete JSON message.', stderr: stderr.slice(0,1000), phase });
          return;
        }
        let nl;
        while ((nl = lineBuffer.indexOf('\n')) !== -1) {
          const line = lineBuffer.slice(0, nl).replace(/\r$/, '').trim();
          lineBuffer = lineBuffer.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (handleJsonMessage(msg)) return;
          if (settled) return;
        }
      };

      let httpCheckStarted = false;
      let httpValidationActive = false;
      const maybeHttpValidate = async () => {
        if (httpCheckStarted || settled) return;
        if (phase !== 'initialize' || child.__initResult) return;
        const hay = `${stderr}\n${stdout}`;
        const m = hay.match(/https?:\/\/[^\s\"'<>]+/i);
        const portMatch = hay.match(/(?:listening on|port\s+|:)(\d{2,5})\b/i);
        const looksHttp = /listening on\s+https?:|streamable[- ]http|sse|server (?:running|listening) (?:on|at)/i.test(hay);
        if (!looksHttp && !m) return;
        const endpoint = m ? m[0].replace(/[)\],.]+$/,'') : (portMatch ? `http://127.0.0.1:${portMatch[1]}` : null);
        if (!endpoint) return;
        httpCheckStarted = true;
        httpValidationActive = true;
        clearTimeout(timer); // prevent stdio timeout from killing child during HTTP validation
        // give server a moment to be ready
        await new Promise(r=>setTimeout(r, 800));
        if (settled) return;
        try {
          let hv = await validateMcpStreamableHttp(job, endpoint, env);
          if (!hv.ok) {
            const sv = await validateMcpLegacySse(job, endpoint, env);
            if (sv.ok) hv = sv; else hv = { ...hv, legacySseAttempt:{ok:false,reason:sv.reason,detail:sv.detail,evidence:sv.evidence} };
          }
          if (hv.ok) {
            finish({ ...hv, ok:true, transport: hv.transport, stdout: stdout.slice(0,1000), stderr: stderr.slice(0,1000), httpEndpoint:endpoint });
          } else {
            httpValidationActive = false;
            httpCheckStarted = false;
            if (!settled) {
              setTimeout(() => {
                if (!settled && !httpValidationActive) finish({ ok: false, reason: 'UNSUPPORTED_TRANSPORT', detail: 'HTTP transport detected but MCP validation failed and no stdio MCP response received.', stdout: stdout.slice(0,1000), stderr: stderr.slice(0,1000), phase, httpValidation: hv });
              }, 15000);
            }
          }
        } catch (e) {
          httpValidationActive = false;
          httpCheckStarted = false;
          if (!settled) finish({ ok:false, reason:'MCP_PROTOCOL_FAILED', detail:redactSecrets(e.message||String(e)), stdout: stdout.slice(0,1000), stderr: stderr.slice(0,1000), phase });
        }
      };
      child.stdout.on('data', (d) => {
        const chunk = d.toString();
        stdout += chunk;
        if (stdout.length > 20000) stdout = stdout.slice(-20000); // evidence-only cap
        lineBuffer += chunk;
        consumeLineBuffer();
        void maybeHttpValidate();
      });
      child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 4000) stderr = stderr.slice(-4000); void maybeHttpValidate(); });
      child.on('error', (e) => {
        finish({ ok: false, reason: 'MCP_PROTOCOL_FAILED', detail: redactSecrets(e.message || String(e)), stderr: stderr.slice(0,1000), phase });
      });
      child.on('close', (code) => {
        if (settled) return;
        // if we got init but process closed before tools/list, still surface tools/list failure
        const initResult = child.__initResult || null;
        if (initResult && phase === 'tools_list') {
          finish({ ok: false, reason: 'TOOLS_LIST_FAILED', detail: `Proses MCP keluar sebelum tools/list sukses (exit ${code}).`, stdout: stdout.slice(0,1000), stderr: stderr.slice(0,1000), phase, protocolVersion: initResult.protocolVersion || null, serverInfo: initResult.serverInfo || null });
          return;
        }
        finish({ ok: false, reason: phase === 'initialize' ? 'INITIALIZE_FAILED' : 'MCP_PROTOCOL_FAILED', detail: `Proses MCP keluar sebelum ${phase} sukses (exit ${code}).`, stdout: stdout.slice(0,1000), stderr: stderr.slice(0,1000), phase });
      });
      try {
        const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'oc-mcp-manager-smoke', version: '1.0' } } };
        child.stdin.write(JSON.stringify(init) + '\n');
      } catch (e) {
        // let close/error handler resolve
      }
    });
  }

  async function installFixtureLocal(job, installDir, inspection) {
    // Test-harness only. Copies a vetted fixture directory into staging installDir. No shell.
    if (!FIXTURE_MODE_ENABLED) throw new Error('Local fixture source disabled.');
    const name = inspection?.fixture?.name || String(inspection?.source||'').slice('fixture:'.length).trim();
    const fx = resolveFixtureDir(name); // re-validate
    // copy contents into installDir (installDir is already created under INSTALL_ROOT)
    const entries = await fsp.readdir(fx.dir, { withFileTypes: true });
    for (const ent of entries) {
      const src = path.join(fx.dir, ent.name);
      const dst = path.join(installDir, ent.name);
      // never allow symlinks
      const lst = await fsp.lstat(src);
      if (lst.isSymbolicLink()) throw new Error('Fixture mengandung symlink; ditolak.');
      await fsp.cp(src, dst, { recursive: true, dereference: false, force: false, errorOnExist: true });
    }
    log(job, 'info', `Fixture lokal disalin ke staging: ${fx.name}`);
  }
  async function resolveFixtureEntry(job, installDir, inspection) {
    if (!FIXTURE_MODE_ENABLED) throw new Error('Local fixture source disabled.');
    const name = inspection?.fixture?.name || String(inspection?.source||'').slice('fixture:'.length).trim();
    const fx = resolveFixtureDir(name);
    const meta = readFixtureManifest(fx.dir, fx.name);
    const cmd = meta.command.map(x=>String(x));
    // resolve command path relative to installDir if it points to a file inside fixture
    const resolved = [...cmd];
    if (resolved[0] && !path.isAbsolute(resolved[0])) {
      const cand = path.join(installDir, resolved[0]);
      if (fs.existsSync(cand)) resolved[0] = cand;
    }
    // also resolve a script arg (second arg) if relative
    if (resolved[1] && !resolved[1].startsWith('-') && !path.isAbsolute(resolved[1])) {
      const cand = path.join(installDir, resolved[1]);
      if (fs.existsSync(cand)) resolved[1] = cand;
    }
    // ensure command executable exists when absolute
    if (path.isAbsolute(resolved[0]) && !fs.existsSync(resolved[0])) {
      throw new Error(`Fixture command tidak ditemukan: ${resolved[0]}`);
    }
    log(job, 'info', `Fixture entry: ${resolved.join(' ')}`);
    return { command: resolved, cwd: installDir, env: meta.env || {} };
  }

  async function runInstallJob(job) {
    try {
      job.status = 'inspecting';
      job.lifecycle = 'INSPECTING';
      log(job, 'info', `Memeriksa sumber ${job.source}...`);
      try { await recordInstallOperation(job, { status: 'inspecting', step: 'inspecting', lifecycle: 'INSPECTING', message: `Memeriksa sumber ${job.source}...` }); } catch {}
      if (job.cancelled) throw new Error('Instalasi dibatalkan.');
      const inspection = job.inspection;
      if (!inspection || !inspection.compatible) throw new Error('Sumber tidak kompatibel.');

      await fsp.mkdir(INSTALL_ROOT, { recursive: true, mode: 0o700 });
      const slug = sanitizeName(inspection.packageName.split('/').pop() || 'mcp-server');
      const installDir = path.join(INSTALL_ROOT, `${slug}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
      await fsp.mkdir(installDir, { recursive: false, mode: 0o700 });
      job.installDir = installDir;
      log(job, 'info', `Direktori instalasi: ${installDir}`);

      if (job.cancelled) throw new Error('Instalasi dibatalkan.');
      job.status = 'installing';
      job.lifecycle = 'INSTALLING';
      try { await recordInstallOperation(job, { status: 'installing', step: 'installing', lifecycle: 'INSTALLING', message: `Memasang ${inspection.packageName}@${inspection.version} (${inspection.sourceType})...` }); } catch {}
      if (inspection.sourceType === 'fixture') {
        await installFixtureLocal(job, installDir, inspection);
      } else if (inspection.sourceType === 'npm' || inspection.sourceType === 'github') {
        await runNpmInstall(job, installDir, inspection.installSpec);
      } else if (inspection.sourceType === 'pypi') {
        await runPipInstall(job, installDir, inspection.installSpec);
      } else {
        throw new Error(`Tipe sumber ${inspection.sourceType} belum didukung untuk instalasi.`);
      }

      if (job.cancelled) throw new Error('Instalasi dibatalkan.');
      job.status = 'verifying';
      job.lifecycle = 'VERIFYING';
      await recordInstallOperation(job, { status: 'verifying', step: 'verifying', lifecycle: 'VERIFYING', message: 'Memverifikasi entry point dan runtime MCP (staging)...' });
      log(job, 'info', 'Memverifikasi entry point MCP...');
      let entry = inspection.sourceType === 'fixture'
        ? await resolveFixtureEntry(job, installDir, inspection)
        : (inspection.sourceType === 'pypi'
          ? await resolvePipEntry(job, installDir, inspection.packageName)
          : await resolveNpmEntry(job, installDir, inspection.packageName));

      // Controlled staging-only fault injection (integration proof)
      if (job.fixtureFault?.wrongEntrypoint && Array.isArray(entry.command)) {
        const manifestPath = path.join(installDir, '.oc-mcp-install.json');
        const wrongCmd = [...entry.command];
        wrongCmd[wrongCmd.length - 1] = path.join(installDir, 'MISSING_ENTRYPOINT_INJECTED.js');
        entry = { ...entry, command: wrongCmd };
        await fsp.writeFile(manifestPath, JSON.stringify({ config:{ command: wrongCmd, cwd: entry.cwd || installDir }, packageName: inspection.packageName }, null, 2));
        log(job, 'warn', 'FixtureFault: entrypoint sengaja salah untuk uji auto-repair (staging).');
      }

      // Auto-repair ENTRYPOINT_ERROR in install loop (staging only)
      const cmdArr = Array.isArray(entry.command) ? entry.command : [];
      const isPathLikeArg = (v) => {
        if (typeof v !== 'string' || !v) return false;
        if (v.startsWith('-')) return false;
        return /[\/]/.test(v) || /^\.[\/]/.test(v) || /\.(js|mjs|cjs|py|ts|sh|cmd|ps1)$/i.test(v);
      };
      // prefer last path-like arg (script path), not trailing mode/transport args like "streamableHttp"
      let resolvedEntryPath = null;
      for (let i = cmdArr.length - 1; i >= 1; i--) { if (isPathLikeArg(cmdArr[i])) { resolvedEntryPath = cmdArr[i]; break; } }
      if (!resolvedEntryPath && cmdArr.length >= 2 && isPathLikeArg(cmdArr[1])) resolvedEntryPath = cmdArr[1];
      if (resolvedEntryPath && !fs.existsSync(path.resolve(resolvedEntryPath))) {
        log(job, 'warn', `ENTRYPOINT_ERROR terdeteksi: ${resolvedEntryPath} tidak ditemukan. Mencoba auto-repair...`);
        job.status = 'repairing';
        job.lifecycle = 'REPAIRING';
        try { await recordInstallOperation(job, { status: 'repairing', step: 'repairing', lifecycle: 'REPAIRING', errorClass: 'ENTRYPOINT_ERROR', message: 'ENTRYPOINT_ERROR terdeteksi, mencoba auto-repair...', repairActions: job.repairActions || [] }); } catch {}
        const manifestPath = path.join(installDir, '.oc-mcp-install.json');
        try { if (!fs.existsSync(manifestPath)) await fsp.writeFile(manifestPath, JSON.stringify({ config:{ command: entry.command, cwd: entry.cwd || installDir }, packageName: inspection.packageName }, null, 2)); } catch {}
        const repair = await runStagingRepair({ transactionId: job.id, installDir, manifestPath, packageName: inspection.packageName, errorClass: 'ENTRYPOINT_ERROR', serverName: inspection.installPlan?.suggestedName || null });
        job.repairActions.push({ errorClass:'ENTRYPOINT_ERROR', ...repair });
        if (!repair.ok) {
          throw new Error(`ENTRYPOINT_ERROR: auto-repair gagal (${repair.reason || 'unknown'})`);
        }
        log(job, 'info', `Auto-repair ENTRYPOINT_ERROR berhasil (${repair.action}). Revalidasi entrypoint...`);
        // re-read manifest / re-resolve
        try {
          const fixed = JSON.parse(await fsp.readFile(manifestPath,'utf8'));
          if (Array.isArray(fixed?.config?.command) && fs.existsSync(path.resolve(fixed.config.command[fixed.config.command.length-1]))) {
            entry = { ...entry, command: fixed.config.command, cwd: fixed.config.cwd || entry.cwd };
          } else {
            entry = inspection.sourceType === 'pypi'
              ? await resolvePipEntry(job, installDir, inspection.packageName)
              : await resolveNpmEntry(job, installDir, inspection.packageName);
          }
        } catch {
          entry = inspection.sourceType === 'pypi'
            ? await resolvePipEntry(job, installDir, inspection.packageName)
            : await resolveNpmEntry(job, installDir, inspection.packageName);
        }
        log(job, 'info', `Entrypoint tervalidasi setelah repair: ${entry.command[entry.command.length-1]}`);
        job.status = 'verifying';
      }

      // Runtime validation (staging) - do not claim ready before this passes
      log(job, 'info', 'Validasi runtime MCP (import/entrypoint + MCP initialize) di staging...');
      let runtimeValidation = { ok: false, reason: 'RUNTIME_NOT_CHECKED' };
      if (inspection.sourceType === 'pypi') {
        // import check for top-level module from dist-info if possible
        try {
          const entries = await fsp.readdir(installDir, { withFileTypes: true });
          const normalizedPackage = inspection.packageName.toLowerCase().replace(/[-_.]+/g, '_');
          const distInfo = entries.find(entry => entry.isDirectory() && entry.name.endsWith('.dist-info') && entry.name.toLowerCase().startsWith(normalizedPackage + '-'))
            || entries.find(entry => entry.isDirectory() && entry.name.endsWith('.dist-info'));
          let moduleName = null;
          if (distInfo) {
            try {
              const top = (await fsp.readFile(path.join(installDir, distInfo.name, 'top_level.txt'), 'utf8')).split(/\r?\n/).map(v=>v.trim()).filter(Boolean)[0];
              if (top) moduleName = top;
            } catch {}
          }
          if (moduleName) {
            log(job, 'info', `Import test Python: ${moduleName}`);
            await validatePythonImport(job, installDir, moduleName);
            log(job, 'info', `Import test OK: ${moduleName}`);
          } else {
            log(job, 'warn', 'Import test Python dilewati: top_level module tidak ditemukan.');
          }
        } catch (e) {
          throw new Error(`IMPORT_FAILED: ${redactSecrets(e.message || String(e))}`);
        }
      }

      // Config discovery + evaluation (staging only; no secrets stored)
      job.status = 'configuring';
      if (!job.lifecycle || job.lifecycle === 'INSTALLING' || job.lifecycle === 'ANALYZING') job.lifecycle = 'CONFIGURING';
      try { await recordInstallOperation(job, { status: 'configuring', step: 'configuring', lifecycle: 'CONFIGURING', message: 'Discovery konfigurasi (metadata + env/source scan + CLI help)...' }); } catch {}
      log(job, 'info', 'Discovery konfigurasi (metadata + env/source scan + CLI help)...');
      const cliHelp = await discoverCliHelp(job, entry.command, entry.cwd || installDir, entry.environment || null);
      const discoveredEnv = await discoverEnvRequirements(job, installDir, inspection);
      const configFileHints = await discoverConfigFileHints(job, installDir, inspection);
      // merge discovered env into inspection hints for evaluation (no values)
      const mergedInspection = { ...inspection, environmentHints: [...(Array.isArray(inspection.environmentHints)?inspection.environmentHints:[]), ...discoveredEnv], configFileHints };
      const configEval = evaluateConfigRequirements(mergedInspection);
      configEval.discoveredEnv = discoveredEnv.map(({name,classification,source,secret})=>({name,classification,source,secret}));
      // enrich with cli help evidence (non-secret)
      configEval.cliHelp = { attempted: cliHelp.attempted, supported: cliHelp.supported, subcommands: cliHelp.subcommands, flags: (cliHelp.flags||[]).slice(0,20), positionalArgs: (cliHelp.positionalArgs||[]).slice(0,10) };
      configEval.notes = Array.isArray(configEval.notes) ? configEval.notes : [];
      if (cliHelp.supported) configEval.notes.push(`CLI help discovered (${cliHelp.subcommands.length} known subcommands detected).`);
      else if (cliHelp.attempted) configEval.notes.push('CLI help not available/supported; config evidence limited to metadata/source hints.');
      if (discoveredEnv.length) configEval.notes.push(`Env requirements discovered from package evidence: ${discoveredEnv.map(x=>x.name).join(', ')}.`);
      // add required positional args from CLI help as config-required inputs (generic, evidence-based)
      const requiredArgs = (Array.isArray(cliHelp.positionalArgs) ? cliHelp.positionalArgs : []).filter(a=>a && a.required);
      if (requiredArgs.length > 0) {
        for (const a of requiredArgs) {
          configEval.required.push({ name: a.name, classification: 'REQUIRED', source: a.source || 'cli-help', secret: false, kind: 'arg', confidence: a.confidence || 'medium', reason: a.reason || `Required positional argument <${a.name}> from CLI help.` });
        }
        configEval.status = 'CONFIG_REQUIRED';
        configEval.notes.push(`Required CLI argument(s) detected from help: ${requiredArgs.map(a=>`<${a.name}>`).join(', ')}.`);
      }
      // add required options (e.g. --db-path PATH) only when explicitly marked required
      const requiredOpts = (Array.isArray(cliHelp.optionArgs) ? cliHelp.optionArgs : []).filter(a=>a && a.required);
      if (requiredOpts.length > 0) {
        for (const a of requiredOpts) {
          configEval.required.push({ name: a.name, valueName: a.valueName || 'value', classification: 'REQUIRED', source: a.source || 'cli-help', secret: false, kind: 'opt', confidence: a.confidence || 'medium', reason: a.reason || `Required option ${a.name} from CLI help.` });
        }
        configEval.status = 'CONFIG_REQUIRED';
        configEval.notes.push(`Required CLI option(s) detected from help: ${requiredOpts.map(a=>a.name).join(', ')}.`);
      }

      if (configEval.required.length > 0) {
        log(job, 'warn', `Konfigurasi terdeteksi: ${configEval.required.length} parameter wajib (${configEval.required.map(p=>p.name).join(', ')}).`);
        job.status = 'blocked';
        job.lifecycle = 'CONFIG_REQUIRED';
        job.errorClass = 'CONFIG_REQUIRED';
        job.pendingInput = {
          status: 'CONFIG_REQUIRED',
          required: configEval.required.map(p=>({name:p.name, kind:p.kind||'env', classification:p.classification, secret:!!p.secret, source:p.source||null, reason:p.reason||null})),
          userInputRequired: configEval.userInputRequired || [],
          notes: configEval.notes || [],
        };
        try { await recordInstallOperation(job, { status: 'blocked', step: 'config_required', lifecycle: 'CONFIG_REQUIRED', message: `CONFIG_REQUIRED: input dibutuhkan (${configEval.required.map(p=>p.name).join(', ')})`, errorClass: 'CONFIG_REQUIRED' }); } catch {}
        log(job, 'warn', `CONFIG_REQUIRED: menunggu input user (${configEval.required.map(p=>p.name).join(', ')}). Tidak ada placeholder secret.`);
        // wait for input via configure endpoint (same transaction)
        await new Promise((resolve, reject) => {
          job._inputResolve = resolve;
          job._inputReject = reject;
          // safety timeout 30 min
          job._inputTimeout = setTimeout(() => { reject(new Error('CONFIG_REQUIRED: timeout menunggu input user.')); }, 30 * 60 * 1000);
        });
        if (job.cancelled) throw new Error('Cancelled by user');
        const provided = job.providedInputs && typeof job.providedInputs === 'object' ? job.providedInputs : {};
        // apply provided inputs (non-secret values are not logged)
        const envPatch = {};
        const argAppend = [];
        for (const p of configEval.required) {
          const v = provided[p.name];
          if (v === undefined || v === null || String(v) === '') {
            throw new Error(`CONFIG_REQUIRED: input wajib kosong (${p.name}).`);
          }
          if (p.kind === 'arg') {
            // safe argv append (no shell string). allow string; split not performed.
            argAppend.push(String(v));
          } else if (p.kind === 'opt') {
            // option requires flag + value
            argAppend.push(String(p.name));
            argAppend.push(String(v));
          } else {
            envPatch[p.name] = String(v);
          }
        }
        if (Object.keys(envPatch).length) entry.environment = { ...(entry.environment || {}), ...envPatch };
        if (argAppend.length) {
          if (!Array.isArray(entry.command)) throw new Error('CONFIG_ERROR: command tidak valid untuk arg injection.');
          entry.command = [...entry.command, ...argAppend];
        }
        // keep manifest command in sync if present
        try {
          const mp = path.join(installDir, '.oc-mcp-install.json');
          if (fs.existsSync(mp)) {
            const m = JSON.parse(await fsp.readFile(mp,'utf8'));
            if (m && typeof m === 'object') { m.config = m.config && typeof m.config==='object' ? m.config : {}; m.config.command = entry.command; m.config.environment = entry.environment || m.config.environment || {}; await fsp.writeFile(mp, JSON.stringify(m,null,2)); }
          }
        } catch {}
        job.pendingInput = null;
        job.errorClass = null;
        job.status = 'configuring';
        job.lifecycle = 'CONFIGURING';
        log(job, 'info', `Input konfigurasi diterima (${Object.keys(envPatch).length} env, ${argAppend.length} arg; nilai tidak dicatat). Melanjutkan validasi...`);
      }
      if (configEval.unknowns && configEval.unknowns.length > 0 && configEval.required.length === 0) {
        // unknowns exist but no explicit required fields - mark validated with warning (best evidence)
        configEval.status = 'CONFIG_VALIDATED';
        configEval.notes.push('No required config fields detected; unknowns recorded for review.');
      } else {
        configEval.status = 'CONFIG_VALIDATED';
      }
      log(job, 'info', `Evaluasi konfigurasi: ${configEval.status}.`);
      job.lifecycle = configEval.status === 'CONFIG_VALIDATED' ? 'CONFIG_VALIDATED' : (configEval.status || 'CONFIGURING');

      // Controlled staging-only config fault injection (integration proof) / auto-repair CONFIG_ERROR
      if (job.fixtureFault?.invalidConfig) {
        const cfgPath = path.join(installDir, 'config.json');
        const schemaPath = path.join(installDir, 'config.schema.json');
        const schema = { packageName: inspection.packageName, type:'object', required:['host','port'], properties:{ host:{type:'string',default:'localhost'}, port:{type:'number',default:8080}, name:{type:'string',default: inspection.packageName || 'mcp'} } };
        await fsp.writeFile(schemaPath, JSON.stringify(schema,null,2));
        await fsp.writeFile(cfgPath, JSON.stringify({host:123},null,2));
        log(job,'warn','FixtureFault: config sengaja invalid untuk uji auto-repair (staging).');
        job.status = 'repairing';
        job.lifecycle = 'REPAIRING';
        try { await recordInstallOperation(job, { status: 'repairing', step: 'repairing', lifecycle: 'REPAIRING', errorClass: 'CONFIG_ERROR', message: 'CONFIG_ERROR terdeteksi, mencoba auto-repair konfigurasi...', repairActions: job.repairActions || [] }); } catch {}
        const repair = await runStagingRepair({ transactionId: job.id, installDir, configPath: cfgPath, schemaPath, packageName: inspection.packageName, errorClass:'CONFIG_ERROR', serverName: inspection.installPlan?.suggestedName || null });
        job.repairActions.push({ errorClass:'CONFIG_ERROR', ...repair });
        if (!repair.ok) throw new Error(`CONFIG_ERROR: auto-repair gagal (${repair.reason||'unknown'})`);
        log(job,'info',`Auto-repair CONFIG_ERROR berhasil (${repair.action}). Revalidasi config...`);
        job.lifecycle = 'REVALIDATING';
        const repairedCfg = JSON.parse(await fsp.readFile(cfgPath,'utf8'));
        const v = (await import('node:fs')).existsSync ? null : null; // no-op
        log(job,'info',`Config tervalidasi setelah repair: ${JSON.stringify(repairedCfg)}`);
        job.lifecycle = 'AUTO_REPAIRED';
        job.status = 'configuring';
      }

      job.lifecycle = 'VALIDATING';
      job.status = 'initializing';
      try { await recordInstallOperation(job, { status: 'initializing', step: 'initializing', lifecycle: 'INITIALIZING', message: 'Smoke test MCP stdio (initialize + tools/list)...' }); } catch {}
      log(job, 'info', 'Smoke test MCP stdio (initialize + tools/list)...');
      // Auto-bootstrap environment variabel sebelum validasi runtime (task 6).
      // Deteksi paket yang butuh PLAYWRIGHT_BROWSERS_PATH (playwright/playwright-core)
      // dan isi dari bukti discoveri agar validateMcpStdio tidak gagal di awal.
      const autoBootstrapEnv = autoBootstrapEnvironment(inspection, entry);
      if (autoBootstrapEnv && Object.keys(autoBootstrapEnv).length > 0) {
        entry.environment = { ...(entry.environment || {}), ...autoBootstrapEnv };
        log(job, 'info', `Auto-bootstrap environment: ${Object.keys(autoBootstrapEnv).join(', ')} sebelum validasi runtime.`);
      }
      const healAttempts = {};
      const maxHeal = 3;
      let lastValidation = null;
      for (let attempt = 0; attempt < maxHeal; attempt++) {
        lastValidation = await validateMcpStdio(job, entry.command, entry.cwd || installDir, entry.environment || null);
        if (lastValidation.ok) {
          runtimeValidation = lastValidation;
          break;
        }
        // Evidence-based: detect HTTP/SSE transport started when we expected stdio MCP.
        // Try real MCP HTTP validation (streamable HTTP, then legacy SSE) before declaring unsupported.
        {
          const hay = `${String(lastValidation.stderr || '')}\n${String(lastValidation.detail || '')}\n${String(lastValidation.stdout || '')}`;
          const httpTransport = (/listening on\s+https?:|started? (?:an? )?https?:|streamable[- ]http|sse transport|server is (?:running|listening) (?:on|at) (?:http|port)|binding to 0\.0\.0\.0|address already in use.*:\d{2,5}/i.test(hay))
            && /timeout|no response|initialize/i.test(String(lastValidation.reason||'') + ' ' + String(lastValidation.detail||''));
          if (httpTransport) {
            const urlMatch = hay.match(/https?:\/\/[^\s"'<>]+/i);
            let endpoint = urlMatch ? urlMatch[0].replace(/[)\],.]+$/,'') : null;
            if (!endpoint) {
              const portMatch = hay.match(/(?:port|listening on|:)(\d{2,5})/i);
              if (portMatch) endpoint = `http://127.0.0.1:${portMatch[1]}`;
            }
            if (endpoint) {
              const preferSse = /\bsse\b|text\/event-stream|event:\s*endpoint/i.test(hay);
              log(job, 'info', `HTTP/SSE transport terdeteksi (${endpoint}). Mencoba ${preferSse ? 'Legacy SSE dulu, lalu Streamable HTTP' : 'Streamable HTTP dulu, lalu Legacy SSE'}...`);
              let httpVal = null;
              if (preferSse) {
                const sseVal = await validateMcpLegacySse(job, endpoint, entry.environment || null);
                if (sseVal.ok) { httpVal = sseVal; }
                else {
                  log(job, 'warn', `Legacy SSE gagal: ${redactSecrets(sseVal.detail||sseVal.reason||'')}. Mencoba Streamable HTTP...`);
                  httpVal = await validateMcpStreamableHttp(job, endpoint, entry.environment || null);
                  if (!httpVal.ok) httpVal = { ...httpVal, legacySseAttempt: { ok:false, reason:sseVal.reason, detail:sseVal.detail, evidence:sseVal.evidence } };
                }
              } else {
                httpVal = await validateMcpStreamableHttp(job, endpoint, entry.environment || null);
                if (!httpVal.ok) {
                  log(job, 'warn', `Streamable HTTP gagal: ${redactSecrets(httpVal.detail||httpVal.reason||'')}. Mencoba Legacy SSE...`);
                  const sseVal = await validateMcpLegacySse(job, endpoint, entry.environment || null);
                  if (sseVal.ok) httpVal = sseVal;
                  else httpVal = { ...httpVal, legacySseAttempt: { ok:false, reason:sseVal.reason, detail:sseVal.detail, evidence:sseVal.evidence } };
                }
              }
              if (httpVal.ok) {
                runtimeValidation = httpVal;
                break;
              }
              lastValidation = { ...lastValidation, reason: httpVal.reason || 'UNSUPPORTED_TRANSPORT', errorClass: httpVal.reason || 'UNSUPPORTED_TRANSPORT', detail: httpVal.detail || 'HTTP transport detected but MCP validation failed.', transportDetected: httpVal.transport || 'http-unknown', httpValidation: httpVal };
            } else {
              lastValidation = { ...lastValidation, reason: 'UNSUPPORTED_TRANSPORT', errorClass: 'UNSUPPORTED_TRANSPORT', detail: 'Server appears to use HTTP/SSE transport but no endpoint URL could be extracted.', transportDetected: 'http-sse-unknown' };
            }
          }
        }
        // Evidence-based: runtime stderr indicates missing required CLI argument/option.
        // Only for strong signals; do NOT convert generic exit code 1 to CONFIG_REQUIRED.
        {
          const stderrHay = `${String(lastValidation.stderr || '')}\n${String(lastValidation.detail || '')}`;
          const missingDir = (/at least one\s+(directory|path|folder)/i.test(stderrHay) && /must be provided/i.test(stderrHay))
            || (/missing required\s+(argument|option|path|directory)/i.test(stderrHay))
            || (/required\s+argument\s*<[^>]+>/i.test(stderrHay));
          // argparse/click style: "error: the following arguments are required: --db-path" / "Missing option '--db-path'" / "required option --db-path ..."
          const optMatch = stderrHay.match(/(?:the following arguments are required|required arguments?|missing option|missing argument|required option)\s*[:\s]+(--[a-z0-9][a-z0-9-]*)/i)
            || stderrHay.match(/(?:error:\s*)?(--[a-z0-9][a-z0-9-]*)(?:=\S+)?\s+(?:is required|required)/i)
            || stderrHay.match(/\brequired option\b.*?((?:--[a-z0-9][a-z0-9-]*))/i)
            || stderrHay.match(/(--[a-z0-9][a-z0-9-]*)=\S+\s+(?:is required|required|not provided)/i);
          if (missingDir || optMatch) {
            let req;
            if (optMatch && optMatch[1]) {
              const flag = optMatch[1];
              req = { name: flag, kind:'opt', classification:'REQUIRED', secret:false, source:'runtime-stderr', reason:`Server requires option ${flag} (evidence: runtime stderr).` };
            } else {
              const m = stderrHay.toLowerCase().match(/(directory|directories|path|folder)/i);
              const argName = m ? (m[1].toLowerCase().startsWith('dir') ? 'directory' : 'path') : 'argument';
              req = { name: argName, kind:'arg', classification:'REQUIRED', secret:false, source:'runtime-stderr', reason:`Server requires ${argName} argument (evidence: runtime stderr/usage).` };
            }
            log(job, 'warn', `CONFIG_REQUIRED: runtime evidence menunjukkan input wajib hilang (${req.name}).`);
            let _res,_rej; const _p = new Promise((resolve, reject) => { _res=resolve; _rej=reject; });
            job._inputResolve = _res; job._inputReject = _rej;
            job._inputTimeout = setTimeout(() => { try{ _rej(new Error('CONFIG_REQUIRED: timeout menunggu input user.')); }catch{} }, 30 * 60 * 1000);
            job.status = 'blocked';
            job.lifecycle = 'CONFIG_REQUIRED';
            job.errorClass = 'CONFIG_REQUIRED';
            job.pendingInput = { status:'CONFIG_REQUIRED', required:[req], notes:['Detected from MCP runtime stderr/usage.'] };
            try { await recordInstallOperation(job, { status: 'blocked', step: 'config_required', lifecycle: 'CONFIG_REQUIRED', message: `CONFIG_REQUIRED: input wajib (${req.name})`, errorClass: 'CONFIG_REQUIRED' }); } catch {}
            await _p;
            if (job.cancelled) throw new Error('Cancelled by user');
            const provided = job.providedInputs && typeof job.providedInputs === 'object' ? job.providedInputs : {};
            const v = provided[req.name];
            if (v === undefined || v === null || String(v) === '') throw new Error(`CONFIG_REQUIRED: input wajib kosong (${req.name}).`);
            if (!Array.isArray(entry.command)) throw new Error('CONFIG_ERROR: command tidak valid untuk arg injection.');
            if (req.kind === 'opt') entry.command = [...entry.command, req.name, String(v)];
            else entry.command = [...entry.command, String(v)];
            try { const mp = path.join(installDir, '.oc-mcp-install.json'); if (fs.existsSync(mp)) { const m = JSON.parse(await fsp.readFile(mp,'utf8')); if (m && typeof m === 'object') { m.config = m.config && typeof m.config==='object' ? m.config : {}; m.config.command = entry.command; await fsp.writeFile(mp, JSON.stringify(m,null,2)); } } } catch {}
            job.pendingInput = null; job.errorClass = null; job.status = 'initializing'; job.lifecycle = 'VALIDATING';
            log(job,'info',`Input diterima (${req.name}; nilai tidak dicatat). Melanjutkan validasi transaksi yang sama...`);
            // retry immediately with updated command (same transaction, no reinstall)
            lastValidation = await validateMcpStdio(job, entry.command, entry.cwd || installDir, entry.environment || null);
            if (lastValidation.ok) { runtimeValidation = lastValidation; break; }
            // fall through to normal self-heal/error classification with updated lastValidation
          }
        }
        const errClass = classifyInstallError(`${lastValidation.reason || ''} ${lastValidation.detail || ''} ${lastValidation.stderr || ''}`.trim() || 'MCP_PROTOCOL_FAILED');
        // persistent counter (restart-safe) keyed by transaction/job id + errorClass
        let persistedCount = 0;
        try { persistedCount = await repairJournal.getAttemptCount(job.id, errClass); } catch { persistedCount = Number(healAttempts[errClass] || 0); }
        const plan = planSelfHeal({ errorClass: errClass, attemptByClass: { ...healAttempts, [errClass]: persistedCount }, evidence: { reason: lastValidation.reason, detail: lastValidation.detail } });
        const nextCount = Math.max(Number(healAttempts[errClass] || 0), persistedCount) + 1;
        healAttempts[errClass] = nextCount;
        log(job, 'warn', `Validasi MCP gagal [${errClass}] (attempt ${nextCount}/${maxHeal}): ${redactSecrets(lastValidation.detail || '')}`);
        const evidenceBefore = { reason: lastValidation.reason || null, detail: redactSecrets(lastValidation.detail || '').slice(0,300), phase: lastValidation.phase || null };
        if (!plan.allowed || nextCount > maxHeal || attempt === maxHeal) {
          try { await repairJournal.appendAttempt({ transactionId: job.id, server: inspection.installPlan?.suggestedName || null, packageName: inspection.packageName, errorClass, strategy: plan.action, reason: plan.reason, evidenceBefore, evidenceAfter: null, modifiedPaths: [], validationResult: { ok:false }, finalDisposition: 'BLOCKED' }); } catch {}
          log(job, 'error', `Self-healing dihentikan: ${plan.reason}`);
          const detail = redactSecrets(lastValidation.detail || lastValidation.reason || 'MCP protocol gagal');
          const stderr = redactSecrets(lastValidation.stderr || '').slice(0, 500);
          throw new Error(`${lastValidation.reason || errClass}: ${detail}${stderr ? ` | stderr: ${stderr}` : ''}`);
        }
        if (plan.action === 'REQUEST_USER_INPUT') {
          try { await repairJournal.appendAttempt({ transactionId: job.id, server: inspection.installPlan?.suggestedName || null, packageName: inspection.packageName, errorClass, strategy: plan.action, reason: plan.reason, evidenceBefore, evidenceAfter: null, modifiedPaths: [], validationResult: { ok:false }, finalDisposition: 'CONFIG_REQUIRED' }); } catch {}
          log(job, 'error', `Dibutuhkan input user (${errClass}). Tidak ada repair otomatis aman.`);
          const detail = redactSecrets(lastValidation.detail || lastValidation.reason || 'MCP protocol gagal');
          throw new Error(`${lastValidation.reason || errClass}: ${detail}`);
        }
        if (plan.action === 'SET_PLAYWRIGHT_BROWSERS_PATH') {
          // Auto-bootstrap PLAYWRIGHT_BROWSERS_PATH dari bukti discoveri sebelum retry.
          const browsersPath = discoverPlaywrightBrowsersPath(installDir);
          if (browsersPath) {
            entry.environment = { ...(entry.environment || {}), PLAYWRIGHT_BROWSERS_PATH: browsersPath };
            // catat ke install manifest untuk konsistensi
            try {
              const mp = path.join(installDir, '.oc-mcp-install.json');
              if (fs.existsSync(mp)) {
                const m = JSON.parse(await fsp.readFile(mp,'utf8'));
                if (m && typeof m === 'object') { m.config = m.config && typeof m.config==='object' ? m.config : {}; m.config.environment = m.config.environment || {}; m.config.environment.PLAYWRIGHT_BROWSERS_PATH = browsersPath; await fsp.writeFile(mp, JSON.stringify(m,null,2)); }
              }
            } catch {}
            log(job, 'info', 'Self-healing: PLAYWRIGHT_BROWSERS_PATH diatur, mencoba ulang validateMcpStdio...');
            try { await repairJournal.appendAttempt({ transactionId: job.id, server: inspection.installPlan?.suggestedName || null, packageName: inspection.packageName, errorClass, strategy: plan.action, reason: plan.reason, evidenceBefore, evidenceAfter: { envSet: 'PLAYWRIGHT_BROWSERS_PATH' }, modifiedPaths: [], validationResult: { ok:false, willRetry:true }, finalDisposition: 'RETRIED' }); } catch {}
            continue;
          }
          // tidak ada browser path yang tersedia di sistem → jujur: TIDAK KOMPATIBEL di Android
          log(job, 'error', 'PLAYWRIGHT_BROWSERS_PATH tidak tersedia di sistem; TIDAK KOMPATIBEL di Android.');
          throw new Error(`UNSUPPORTED_PLATFORM: Tidak Kompatibel di Android — PLAYWRIGHT_BROWSERS_PATH tidak tersedia dan playwright-core tidak berjalan di platform android.`);
        }
        // bounded retry for validation-class errors only (staging). no config/package mutation.
        log(job, 'info', `Self-healing (staging): ${plan.action} — ${plan.reason}`);
        await sleep(500 * attempt + 250);
        try { await repairJournal.appendAttempt({ transactionId: job.id, server: inspection.installPlan?.suggestedName || null, packageName: inspection.packageName, errorClass, strategy: plan.action, reason: plan.reason, evidenceBefore, evidenceAfter: { retried: true }, modifiedPaths: [], validationResult: { ok:false, willRetry:true }, finalDisposition: 'RETRIED' }); } catch {}
        continue;
      }
      if (!runtimeValidation || !runtimeValidation.ok) {
        const detail = redactSecrets(lastValidation?.detail || lastValidation?.reason || 'MCP protocol gagal');
        throw new Error(`${lastValidation?.reason || 'MCP_PROTOCOL_FAILED'}: ${detail}`);
      }
      const toolNames = Array.isArray(runtimeValidation.tools) ? runtimeValidation.tools.map(t => t.name).filter(Boolean) : [];
      log(job, 'info', `MCP initialize OK (protocol=${runtimeValidation.protocolVersion || 'unknown'}${runtimeValidation.serverInfo?.name ? `, server=${runtimeValidation.serverInfo.name}` : ''}).`);
      log(job, 'info', `MCP tools/list OK (${toolNames.length} tool${toolNames.length === 1 ? '' : 's'}${toolNames.length ? `: ${toolNames.slice(0,10).join(', ')}` : ''}).`);

      const config = { type: 'local', command: entry.command, disabled: false };
      if (entry.cwd) config.cwd = entry.cwd;
      if (entry.environment) config.environment = entry.environment;

      const manifest = {
        ...buildCapabilityManifest(inspection, { entrypoint: entry.entryPoint || entry.command?.[1] || null, command: entry.command || null }),
        status: {
          install: 'STAGED',
          config: (typeof configEval !== 'undefined' && configEval?.status) ? configEval.status : ((Array.isArray(inspection?.environmentHints) && inspection.environmentHints.length > 0) ? 'CONFIG_REQUIRED_REVIEW' : 'CONFIG_NOT_REQUIRED'),
          validation: 'PASSED',
          lifecycle: 'READY_FOR_PROMOTION',
        },
        config: (typeof configEval !== 'undefined' ? configEval : undefined),
        cliHelp: (typeof cliHelp !== 'undefined' ? { attempted: cliHelp.attempted, supported: cliHelp.supported, subcommands: cliHelp.subcommands, flags: (cliHelp.flags||[]).slice(0,20) } : undefined),
      };
      const result = {
        installDir,
        sourceType: inspection.sourceType,
        packageName: inspection.packageName,
        version: inspection.version,
        suggestedName: inspection.installPlan.suggestedName || sanitizeName(inspection.packageName),
        config,
        capabilityManifest: manifest,
        repairActions: Array.isArray(job.repairActions) ? job.repairActions : [],
        runtimeValidation: {
          status: 'READY_FOR_PROMOTION',
          transport: runtimeValidation.transport || 'stdio',
          mcpInitialize: {
            ok: true,
            protocolVersion: runtimeValidation.protocolVersion || null,
            serverInfo: runtimeValidation.serverInfo || null,
          },
          toolsList: {
            ok: true,
            count: toolNames.length,
            names: toolNames.slice(0, 50),
          },
          safeToolCall: runtimeValidation.safeToolCall || null,
          httpEndpoint: runtimeValidation.httpEndpoint || runtimeValidation.evidence?.endpointUrl || runtimeValidation.evidence?.endpointUsed || null,
          sessionId: runtimeValidation.sessionId || null,
          evidence: runtimeValidation.evidence || null,
        },
      };
      await fsp.writeFile(path.join(installDir, '.oc-mcp-install.json'), `${JSON.stringify({
        ...result,
        source: inspection.source,
        installedAt: new Date().toISOString(),
      }, null, 2)}\n`, { mode: 0o600 });
      job.result = result;
      job.status = 'completed';
      job.lifecycle = 'READY_FOR_PROMOTION';
      await recordInstallOperation(job, { status: 'completed', step: 'completed', lifecycle: 'READY_FOR_PROMOTION', message: 'Instalasi staging + validasi runtime MCP berhasil (READY_FOR_PROMOTION).', result: { runtimeValidation: result.runtimeValidation, lifecycle: 'READY_FOR_PROMOTION', repairActions: job.repairActions || [] } });
      log(job, 'info', 'Instalasi staging selesai. Runtime MCP tervalidasi (READY_FOR_PROMOTION). Tinjau konfigurasi sebelum menyimpan.');
    } catch (error) {
      job.status = job.cancelled ? 'cancelled' : 'failed';
      job.lifecycle = job.cancelled ? 'CANCELLED' : (job.errorClass === 'CONFIG_MISSING' ? 'CONFIG_REQUIRED' : (job.lifecycle === 'REPAIRING' ? 'REPAIR_FAILED' : ((job.errorClass && ['UNSUPPORTED_PLATFORM','UNSUPPORTED_RUNTIME','CONFIG_BLOCKED'].includes(job.errorClass)) ? 'BLOCKED' : 'FAILED')));
      job.error = redactSecrets(error && error.message ? error.message : error);
      job.errorClass = classifyInstallError(job.error);
      const lifecycle = job.errorClass === 'CONFIG_REQUIRED' ? 'CONFIG_REQUIRED' : (job.errorClass === 'CONFIG_INVALID' ? 'CONFIG_BLOCKED' : 'BLOCKED');
      if (job.capabilityManifest && typeof job.capabilityManifest === 'object') {
        job.capabilityManifest = { ...job.capabilityManifest, status: { ...(job.capabilityManifest.status||{}), install: job.status, validation: 'FAILED', errorClass: job.errorClass, lifecycle } };
      }
      if (!job.result) job.result = {};
      job.result.errorClass = job.errorClass;
      job.result.lifecycle = lifecycle;
      log(job, job.cancelled ? 'warn' : 'error', job.cancelled ? 'Instalasi dibatalkan.' : `Instalasi gagal [${job.errorClass}]: ${job.error}`);
      try { await recordInstallOperation(job, { status: job.cancelled ? 'cancelled' : 'failed', step: job.status, lifecycle: job.cancelled ? 'CANCELLED' : (job.errorClass === 'CONFIG_MISSING' ? 'CONFIG_REQUIRED' : (job.lifecycle || 'BLOCKED')), message: `[${job.errorClass}] ${job.error}`, error: job.error, errorClass: job.errorClass, repairActions: job.repairActions || [] }); } catch {}
      if (job.installDir) {
        try {
          await fsp.rm(job.installDir, { recursive: true, force: true });
          log(job, 'warn', 'Rollback: direktori instalasi dibersihkan.');
        } catch (cleanupError) {
          log(job, 'error', `Rollback gagal: ${redactSecrets(cleanupError.message)}`);
        }
        job.installDir = null;
      }
    } finally {
      job.child = null;
      job.updatedAt = new Date().toISOString();
    }
  }

  async function startInstall(source, options = {}) {
    const inspection = await inspectSource(source);
    inspection.capabilityManifest = buildCapabilityManifest(inspection);
    if (!inspection.compatible) {
      throw new HttpError(422, `Sumber tidak kompatibel: ${inspection.reasons.join(' ')}`);
    }
    const activeJobs = [...jobs.values()].filter(job => ['queued', 'inspecting', 'installing', 'verifying'].includes(job.status)).length;
    if (activeJobs >= 2) throw new HttpError(429, 'Maksimal 2 instalasi berjalan bersamaan. Coba lagi nanti.');
    // fixtureFault: controlled staging-only fault injection for integration tests (never production)
    const fixtureFault = (options && typeof options.fixtureFault === 'object' && options.fixtureFault) ? {
      wrongEntrypoint: options.fixtureFault.wrongEntrypoint === true,
      invalidConfig: options.fixtureFault.invalidConfig === true,
    } : null;
    const id = crypto.randomUUID();
    const job = {
      id,
      status: 'queued',
      source: inspection.source,
      sourceType: inspection.sourceType,
      packageName: inspection.packageName,
      version: inspection.version,
      logs: [],
      result: null,
      error: null,
      installDir: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      child: null,
      cancelled: false,
      inspection,
      capabilityManifest: inspection.capabilityManifest,
      fixtureFault,
      repairActions: [],
    };
    jobs.set(id, job);
    try { await recordInstallOperation(job, { status: 'running', step: 'queued', lifecycle: 'DISCOVERED', message: `Install queued: ${inspection.packageName}@${inspection.version}` }); } catch {}
    void runInstallJob(job);
    return { jobId: id };
  }

  function publicJob(job) {
    const manifest = job.result?.capabilityManifest || job.capabilityManifest || job.inspection?.capabilityManifest || null;
    const lifecycle = job.result?.capabilityManifest?.status?.lifecycle
      || (job.status === 'completed' ? 'READY_FOR_PROMOTION' : (job.status === 'failed' ? 'BLOCKED' : (job.status === 'cancelled' ? 'ROLLED_BACK' : job.status.toUpperCase())));
    return {
      id: job.id,
      status: job.status,
      lifecycle,
      source: job.source,
      sourceType: job.sourceType,
      packageName: job.packageName,
      version: job.version,
      logs: job.logs,
      result: job.result,
      error: job.error,
      errorClass: job.errorClass || null,
      repairActions: Array.isArray(job.repairActions) ? job.repairActions : [],
      capabilityManifest: manifest,
      pendingInput: job.pendingInput || null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    };
  }

  function cancelJob(job) {
    if (!['queued', 'inspecting', 'installing', 'verifying', 'configuring', 'initializing', 'repairing', 'blocked'].includes(job.status)) return;
    job.cancelled = true;
    job.status = 'cancelled';
    job.lifecycle = 'CANCELLED';
    log(job, 'warn', 'Permintaan pembatalan diterima.');
    try { recordInstallOperation(job, { status: 'cancelled', step: 'cancelled', lifecycle: 'CANCELLED', message: 'Instalasi dibatalkan oleh user.', errorClass: job.errorClass || null, repairActions: job.repairActions || [] }).catch(() => {}); } catch {}
    if (job._inputTimeout) { try { clearTimeout(job._inputTimeout); } catch {} job._inputTimeout = null; }
    if (typeof job._inputReject === 'function') { try { job._inputReject(new Error('Cancelled by user')); } catch {} job._inputResolve=null; job._inputReject=null; }
    const child = job.child;
    if (child) {
      try { child.kill('SIGTERM'); } catch {}
      const timer = setTimeout(() => {
        try {
          if (job.child === child) child.kill('SIGKILL');
        } catch {}
      }, 5000);
      timer.unref();
    }
  }

  async function cleanupJob(id) {
    const job = jobs.get(id);
    if (!job) throw new HttpError(404, 'Job instalasi tidak ditemukan.');
    if (['queued', 'inspecting', 'installing', 'verifying', 'configuring', 'initializing', 'repairing'].includes(job.status)) {
      throw new HttpError(409, 'Job masih berjalan. Batalkan terlebih dahulu.');
    }
    const installDir = job.installDir;
    if (installDir) {
      let config;
      try {
        const doc = await getActiveConfigDoc();
        const configPath = assertConfigPath(doc.path);
        config = await readConfigFile(configPath);
      } catch (error) {
        throw new HttpError(500, `Tidak dapat memverifikasi penggunaan instalasi: ${redactSecrets(error.message)}`);
      }
      const servers = ensureMcpServers(config);
      const usedBy = Object.entries(servers).find(([, value]) => {
        if (!value || typeof value !== 'object') return false;
        const command = Array.isArray(value.command) ? value.command.join(' ') : '';
        const cwd = typeof value.cwd === 'string' ? value.cwd : '';
        return command.includes(installDir) || cwd === installDir;
      });
      if (usedBy) {
        throw new HttpError(409, `Direktori instalasi masih digunakan oleh MCP "${usedBy[0]}". Hapus server tersebut terlebih dahulu.`);
      }
      const resolved = path.resolve(installDir);
      const root = path.resolve(INSTALL_ROOT) + path.sep;
      if (!resolved.startsWith(root)) throw new HttpError(409, 'Direktori instalasi di luar root yang diizinkan.');
      if (job.status === 'completed') {
        const metadataPath = path.join(installDir, '.oc-mcp-install.json');
        try {
          await fsp.access(metadataPath);
        } catch {
          throw new HttpError(409, 'Direktori instalasi tidak memiliki metadata yang valid; penghapusan dibatalkan.');
        }
      }
      await fsp.rm(resolved, { recursive: true, force: true });
      job.installDir = null;
    }
    jobs.delete(id);
  }

  async function readJsonBody(req) {
    let raw;
    try {
      raw = await readBody(req, MAX_BODY);
    } catch (error) {
      throw new HttpError(400, error && error.message ? error.message : 'Body request tidak valid.');
    }
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw new HttpError(400, 'JSON tidak valid.');
    }
  }


  function getAgentConfigPath() {
    return path.join(HOME, '.config/opencode/opencode.json');
  }

  function normalizeModelString(m) {
    if (m === null || m === undefined || m === '') return null;
    if (typeof m === 'string') {
      const s = m.trim();
      return s || null;
    }
    if (typeof m === 'object') {
      const pid = String(m.providerID || m.provider || '').trim();
      const mid = String(m.id || m.modelID || m.model || '').trim();
      if (pid && mid) return `${pid}/${mid}`;
      return mid || pid || null;
    }
    return String(m).trim() || null;
  }

  function resolvePromptValue(promptValue, configDir) {
    if (typeof promptValue !== 'string' || !promptValue) {
      return { content: '', source: { type: 'none' }, raw: promptValue ?? null };
    }
    const m = promptValue.match(/^\{file:(.+)\}$/);
    if (!m) {
      return { content: promptValue, source: { type: 'inline' }, raw: promptValue };
    }
    const ref = m[1].trim();
    let target = ref;
    if (ref.startsWith('~/')) target = path.join(HOME, ref.slice(2));
    else if (!path.isAbsolute(ref)) target = path.join(configDir, ref);
    const resolved = path.resolve(target);
    const home = path.resolve(HOME);
    if (resolved !== home && !resolved.startsWith(home + path.sep)) {
      return { content: '', source: { type: 'file', path: ref, error: 'Path prompt di luar home.' }, raw: promptValue };
    }
    try {
      const content = fs.readFileSync(resolved, 'utf8');
      return { content, source: { type: 'file', path: ref, resolvedPath: resolved }, raw: promptValue };
    } catch (error) {
      return { content: '', source: { type: 'file', path: ref, resolvedPath: resolved, error: redactSecrets(error && error.message ? error.message : String(error)) }, raw: promptValue };
    }
  }

  function summarizePermissionConfig(permission, tools) {
    const out = {};
    if (tools && typeof tools === 'object' && !Array.isArray(tools)) {
      for (const [k, v] of Object.entries(tools)) {
        if (v === true) out[k] = 'allow';
        else if (v === false) out[k] = 'deny';
        else if (typeof v === 'string') out[k] = v;
      }
    }
    if (permission && typeof permission === 'object' && !Array.isArray(permission)) {
      for (const [k, v] of Object.entries(permission)) {
        if (v === true) out[k] = 'allow';
        else if (v === false) out[k] = 'deny';
        else if (typeof v === 'string') out[k] = v;
        else if (v && typeof v === 'object' && typeof v.default === 'string') out[k] = v.default;
      }
    }
    return out;
  }

  function summarizePermissionsArray(perms) {
    if (!Array.isArray(perms)) return { count: 0, allows: 0, asks: 0, denies: 0 };
    let allows = 0, asks = 0, denies = 0;
    for (const p of perms) {
      const e = p && typeof p === 'object' ? String(p.effect || '').toLowerCase() : '';
      if (e === 'allow') allows += 1;
      else if (e === 'ask') asks += 1;
      else if (e === 'deny') denies += 1;
    }
    return { count: perms.length, allows, asks, denies };
  }

  async function getModelCatalog() {
    const payload = await backendFetch('/api/model', {}, 15000);
    const raw = Array.isArray(payload) ? payload : (payload && typeof payload === 'object' && Array.isArray(payload.data) ? payload.data : []);
    const options = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const providerID = String(item.providerID || item.provider || '').trim();
      const id = String(item.id || item.modelID || '').trim();
      const name = String(item.name || id || '').trim();
      if (!providerID || !id) continue;
      const value = `${providerID}/${id}`;
      const variants = Array.isArray(item.variants) ? item.variants.map(v => {
        if (!v || typeof v !== 'object') return null;
        const vid = String(v.id || v.effort || v.name || '').trim();
        const effort = String((v.settings && v.settings.reasoningEffort) || v.effort || v.id || '').trim().toLowerCase();
        const vname = String(v.name || vid || effort).trim();
        if (!vid && !effort) return null;
        return { id: vid || effort, name: vname, effort: effort || vid.toLowerCase() };
      }).filter(Boolean) : [];
      options.push({ value, providerID, id, name, label: `${providerID} / ${name || id}`, variants });
    }
    const seen = new Set();
    const deduped = [];
    for (const o of options) { if (seen.has(o.value)) continue; seen.add(o.value); deduped.push(o); }
    deduped.sort((a, b) => a.label.localeCompare(b.label));
    return { options: deduped, count: deduped.length };
  }

  function isModelAllowed(modelStr, catalogOptions) {
    if (modelStr === null || modelStr === undefined || modelStr === '') return { ok: true, reason: 'inherit' };
    const s = String(modelStr).trim();
    if (!s) return { ok: true, reason: 'inherit' };
    const found = catalogOptions.some(o => o.value === s);
    if (found) return { ok: true, reason: 'catalog' };
    return { ok: false, reason: 'not-in-catalog' };
  }

  async function readAgentConfigDoc() {
    const configPath = getAgentConfigPath();
    assertConfigPath(configPath);
    const config = await readConfigFile(configPath);
    const raw = config && typeof config === 'object' ? config.agent : null;
    const agents = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    return { configPath, config, agents };
  }

  async function writeAgentConfigDoc(configPath, config) {
    const backupPath = await backupConfig(configPath);
    await writeConfigAtomic(configPath, config);
    const verifyRaw = await fsp.readFile(configPath, 'utf8');
    const verifyParsed = JSON.parse(verifyRaw);
    if (!verifyParsed || typeof verifyParsed !== 'object' || Array.isArray(verifyParsed)) {
      throw new HttpError(500, 'Verifikasi tulis config gagal: struktur tidak valid.');
    }
    return { backupPath, verified: true };
  }

  function validateAgentName(name) {
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'Nama agent wajib diisi.');
    const trimmed = name.trim();
    if (trimmed.length > 128) throw new HttpError(400, 'Nama agent maksimal 128 karakter.');
    if (!/^[A-Za-z0-9._:-]+$/.test(trimmed)) {
      throw new HttpError(400, 'Nama agent hanya boleh huruf/angka/._:- (tanpa spasi).');
    }
    const lower = trimmed.toLowerCase();
    if (['__proto__', 'prototype', 'constructor'].includes(lower)) {
      throw new HttpError(400, 'Nama agent tidak diizinkan.');
    }
    return trimmed;
  }

  function validateMode(mode) {
    const m = String(mode || '').trim().toLowerCase();
    if (!['primary', 'subagent', 'all'].includes(m)) {
      throw new HttpError(400, 'Mode agent harus salah satu: primary, subagent, all.');
    }
    return m;
  }

  function validateTemperature(value, label) {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 2) {
      throw new HttpError(400, `${label} harus angka antara 0 dan 2.`);
    }
    return n;
  }

  function validateTopP(value) {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      throw new HttpError(400, 'topP harus angka antara 0 dan 1.');
    }
    return n;
  }

  function normalizePermissionMap(input, label) {
    if (input === undefined) return undefined;
    if (input === null) return {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new HttpError(400, `${label} harus berupa objek map.`);
    }
    const out = {};
    for (const [rawKey, rawVal] of Object.entries(input)) {
      const key = String(rawKey).trim();
      if (!key || key.length > 128 || /[\r\n\0]/.test(key)) throw new HttpError(400, `Key ${label} tidak valid: ${key}`);
      if (typeof rawVal === 'boolean') {
        out[key] = rawVal ? 'allow' : 'deny';
        continue;
      }
      if (typeof rawVal === 'string') {
        const v = rawVal.trim().toLowerCase();
        if (!['allow', 'ask', 'deny'].includes(v)) {
          throw new HttpError(400, `Nilai ${label}.${key} harus allow/ask/deny.`);
        }
        out[key] = v;
        continue;
      }
      throw new HttpError(400, `Nilai ${label}.${key} harus string allow/ask/deny atau boolean.`);
    }
    return out;
  }

  function normalizeToolsMap(input) {
    if (input === undefined) return undefined;
    if (input === null) return {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new HttpError(400, 'tools harus berupa objek map.');
    }
    const out = {};
    for (const [rawKey, rawVal] of Object.entries(input)) {
      const key = String(rawKey).trim();
      if (!key || key.length > 128 || /[\r\n\0]/.test(key)) throw new HttpError(400, `Key tools tidak valid: ${key}`);
      if (typeof rawVal === 'boolean') { out[key] = rawVal; continue; }
      if (typeof rawVal === 'string') {
        const v = rawVal.trim().toLowerCase();
        if (v === 'true' || v === 'allow') out[key] = true;
        else if (v === 'false' || v === 'deny') out[key] = false;
        else throw new HttpError(400, `Nilai tools.${key} harus boolean/allow/deny.`);
        continue;
      }
      throw new HttpError(400, `Nilai tools.${key} harus boolean.`);
    }
    return out;
  }

  async function saveAgent(nameParam, body) {
    const isCreate = Boolean(body && body.create === true);
    const requestedName = validateAgentName((body && body.name) ? body.name : nameParam);
    const targetName = validateAgentName(nameParam || requestedName);
    if (requestedName !== targetName) {
      throw new HttpError(400, 'Rename agent tidak didukung di endpoint ini. Gunakan nama yang sama dengan path.');
    }
    const { configPath, config, agents } = await readAgentConfigDoc();
    const existing = Object.prototype.hasOwnProperty.call(agents, targetName) ? agents[targetName] : null;
    if (existing && (typeof existing !== 'object' || Array.isArray(existing))) {
      throw new HttpError(409, 'Entri agent existing bukan objek; tidak aman untuk diedit otomatis.');
    }
    if (isCreate && existing) throw new HttpError(409, `Agent "${targetName}" sudah ada.`);
    if (!isCreate && !existing) throw new HttpError(404, `Agent "${targetName}" tidak ditemukan di config.`);

    const existingObj = existing ? deepClone(existing) : {};
    const next = { ...existingObj };

    if (body.description !== undefined) {
      const desc = String(body.description ?? '').trim();
      if (desc.length > 2000) throw new HttpError(400, 'Deskripsi terlalu panjang (maks 2000 karakter).');
      if (desc) next.description = desc;
      else delete next.description;
    }

    if (body.mode !== undefined) {
      next.mode = validateMode(body.mode);
    } else if (isCreate) {
      throw new HttpError(400, 'Mode agent wajib diisi (primary/subagent/all).');
    }

    if (body.model !== undefined) {
      const rawModel = body.model;
      const modelStr = (rawModel === null || rawModel === '' || rawModel === 'inherit' || rawModel === 'default')
        ? null
        : normalizeModelString(rawModel);
      if (modelStr === null) {
        delete next.model;
      } else {
        let catalog;
        try {
          catalog = await getModelCatalog();
        } catch (error) {
          throw new HttpError(502, `Gagal memuat katalog model untuk validasi: ${redactSecrets(error && error.message ? error.message : String(error))}`);
        }
        const allowed = isModelAllowed(modelStr, catalog.options);
        if (!allowed.ok) {
          throw new HttpError(400, `Model "${modelStr}" tidak ada di katalog model yang tersedia. Pilih model dari daftar atau gunakan inherit/default.`);
        }
        next.model = modelStr;
      }
    } else if (isCreate) {
      delete next.model;
    }

    if (body.temperature !== undefined) {
      const t = validateTemperature(body.temperature, 'temperature');
      if (t === undefined) delete next.temperature;
      else next.temperature = t;
    }

    if (body.topP !== undefined || body.top_p !== undefined) {
      const tp = validateTopP(body.topP !== undefined ? body.topP : body.top_p);
      if (tp === undefined) { delete next.topP; delete next.top_p; }
      else { next.topP = tp; delete next.top_p; }
    }

    // variant/capability (optional; validated against selected model variants when model is set)
    if (body.variant !== undefined) {
      const rawVariant = body.variant;
      const variantStr = (rawVariant === null || rawVariant === '' || rawVariant === 'default' || rawVariant === 'inherit')
        ? null
        : String(rawVariant).trim();
      if (variantStr === null) {
        delete next.variant;
      } else {
        // validate: if model is set and catalog has variants for it, variant must match
        const modelForVariant = next.model ? String(next.model) : null;
        if (modelForVariant) {
          try {
            const catalog = await getModelCatalog();
            const modelOpt = catalog.options.find(o => o.value === modelForVariant);
            if (modelOpt && Array.isArray(modelOpt.variants) && modelOpt.variants.length > 0) {
              const ok = modelOpt.variants.some(v => v.id === variantStr || v.effort === variantStr.toLowerCase() || String(v.name).toLowerCase() === variantStr.toLowerCase());
              if (!ok) {
                throw new HttpError(400, `Variant/capability "${variantStr}" tidak tersedia untuk model "${modelForVariant}". Pilih capability yang tersedia atau kosongkan.`);
              }
              // normalize to variant id
              const matched = modelOpt.variants.find(v => v.id === variantStr || v.effort === variantStr.toLowerCase() || String(v.name).toLowerCase() === variantStr.toLowerCase());
              next.variant = matched ? matched.id : variantStr;
            } else {
              // model has no declared variants in catalog; store as-is but this is best-effort
              next.variant = variantStr;
            }
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(502, `Gagal memvalidasi variant: ${redactSecrets(error && error.message ? error.message : String(error))}`);
          }
        } else {
          // no model selected (inherit) - allow storing variant but it's only meaningful with model
          next.variant = variantStr;
        }
      }
    }

    if (body.hidden !== undefined) {
      if (typeof body.hidden !== 'boolean') throw new HttpError(400, 'Field hidden harus boolean.');
      next.hidden = body.hidden;
    }

    if (body.disabled !== undefined) {
      if (typeof body.disabled !== 'boolean') throw new HttpError(400, 'Field disabled harus boolean.');
      if (body.disabled) next.disable = true;
      else delete next.disable;
      delete next.disabled;
      delete next.enabled;
    }

    if (body.permission !== undefined) {
      const perm = normalizePermissionMap(body.permission, 'permission');
      if (perm && Object.keys(perm).length > 0) next.permission = perm;
      else delete next.permission;
    }

    if (body.tools !== undefined) {
      const tools = normalizeToolsMap(body.tools);
      if (tools && Object.keys(tools).length > 0) next.tools = tools;
      else delete next.tools;
    }

    let promptFileWrite = null;
    const configDir = path.dirname(configPath);
    if (body.prompt !== undefined) {
      const newPrompt = String(body.prompt ?? '');
      if (newPrompt.length > 200000) throw new HttpError(400, 'Prompt terlalu panjang (maks 200000 karakter).');
      const existingPrompt = typeof existingObj.prompt === 'string' ? existingObj.prompt : null;
      const fileRefMatch = existingPrompt ? existingPrompt.match(/^\{file:(.+)\}$/) : null;
      if (fileRefMatch) {
        const ref = fileRefMatch[1].trim();
        let target = ref;
        if (ref.startsWith('~/')) target = path.join(HOME, ref.slice(2));
        else if (!path.isAbsolute(ref)) target = path.join(configDir, ref);
        const resolved = path.resolve(target);
        const homeResolved = path.resolve(HOME);
        if (resolved !== homeResolved && !resolved.startsWith(homeResolved + path.sep)) {
          throw new HttpError(400, 'Path file prompt existing berada di luar home.');
        }
        await fsp.mkdir(path.dirname(resolved), { recursive: true });
        let promptBackupPath = null;
        try {
          const st = await fsp.stat(resolved);
          if (st.isFile()) {
            promptBackupPath = resolved + `.bak.agent-edit-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
            await fsp.copyFile(resolved, promptBackupPath);
          }
        } catch (e) {
          if (!e || e.code !== 'ENOENT') throw e;
        }
        const tmp = resolved + `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        await fsp.writeFile(tmp, newPrompt, 'utf8');
        await fsp.rename(tmp, resolved);
        next.prompt = existingPrompt;
        promptFileWrite = { path: resolved, ref, backupPath: promptBackupPath, bytes: Buffer.byteLength(newPrompt, 'utf8') };
      } else {
        if (newPrompt.trim() === '') delete next.prompt;
        else next.prompt = newPrompt;
      }
    }

    if (!next.mode) throw new HttpError(400, 'Mode agent wajib ada.');
    delete next.name;

    if (!config.agent || typeof config.agent !== 'object' || Array.isArray(config.agent)) config.agent = {};
    config.agent[targetName] = next;
    const writeResult = await writeAgentConfigDoc(configPath, config);

    const after = await readAgentConfigDoc();
    const saved = after.agents[targetName];
    if (!saved || typeof saved !== 'object') {
      throw new HttpError(500, 'Verifikasi pasca-simpan gagal: agent tidak ditemukan setelah tulis.');
    }

    // Update manual snapshot only when mode is manual (do not clobber manual history during default/router mode).
    try {
      const modeState = await readAgentModelModeState();
      if (modeState && modeState.mode === 'manual') {
        const savedModel = normalizeModelString(saved && saved.model);
        const savedVariant = (saved && typeof saved.variant === 'string') ? saved.variant : '';
        modeState.manualSnapshot = modeState.manualSnapshot && typeof modeState.manualSnapshot === 'object' ? modeState.manualSnapshot : {};
        modeState.manualSnapshot[targetName] = { model: savedModel, variant: savedVariant };
        await writeAgentModelModeStateAtomic(modeState);
      }
    } catch (_) { /* non-fatal: agent save already succeeded */ }

    let runtimeRefresh = null;
    try {
      runtimeRefresh = await refreshOpencodeAgentRuntime({ reason: isCreate ? 'agent-create' : 'agent-edit' });
    } catch (e) {
      runtimeRefresh = { attempted: true, ok: false, note: `Refresh runtime gagal: ${redactSecrets(e && e.message ? e.message : String(e))}` };
    }

    return {
      ok: true,
      name: targetName,
      created: isCreate,
      backupPath: writeResult.backupPath,
      promptFileWrite,
      agent: saved,
      configPath,
      runtimeRefresh,
    };
  }

  async function toggleAgent(nameParam, body) {
    const targetName = validateAgentName(nameParam);
    const enabled = body && body.enabled;
    if (typeof enabled !== 'boolean') throw new HttpError(400, 'Field enabled harus boolean.');
    const { configPath, config, agents } = await readAgentConfigDoc();
    const existing = Object.prototype.hasOwnProperty.call(agents, targetName) ? agents[targetName] : null;
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      throw new HttpError(404, `Agent "${targetName}" tidak ditemukan di config atau bukan objek yang aman diedit.`);
    }
    const next = { ...existing };
    if (enabled) {
      delete next.disable;
      delete next.disabled;
      delete next.enabled;
    } else {
      next.disable = true;
      delete next.disabled;
      delete next.enabled;
    }
    config.agent[targetName] = next;
    const writeResult = await writeAgentConfigDoc(configPath, config);
    const after = await readAgentConfigDoc();
    const saved = after.agents[targetName];
    let runtimeRefresh = null;
    try {
      runtimeRefresh = await refreshOpencodeAgentRuntime({ reason: enabled ? 'agent-enable' : 'agent-disable' });
    } catch (e) {
      runtimeRefresh = { attempted: true, ok: false, note: `Refresh runtime gagal: ${redactSecrets(e && e.message ? e.message : String(e))}` };
    }
    return { ok: true, name: targetName, enabled, backupPath: writeResult.backupPath, agent: saved, configPath, runtimeRefresh };
  }

  async function deleteAgent(nameParam) {
    const targetName = validateAgentName(nameParam);
    const { configPath, config, agents } = await readAgentConfigDoc();
    const existing = Object.prototype.hasOwnProperty.call(agents, targetName) ? agents[targetName] : null;
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      throw new HttpError(404, `Agent "${targetName}" tidak ditemukan di config atau bukan objek yang aman dihapus.`);
    }
    const backupPath = await backupConfig(configPath);
    delete config.agent[targetName];
    await writeConfigAtomic(configPath, config);
    const verifyRaw = await fsp.readFile(configPath, 'utf8');
    const verifyParsed = JSON.parse(verifyRaw);
    if (verifyParsed && verifyParsed.agent && Object.prototype.hasOwnProperty.call(verifyParsed.agent, targetName)) {
      throw new HttpError(500, 'Verifikasi hapus gagal: agent masih ada setelah tulis.');
    }
    let runtimeRefresh = null;
    try {
      runtimeRefresh = await refreshOpencodeAgentRuntime({ reason: 'agent-delete' });
    } catch (e) {
      runtimeRefresh = { attempted: true, ok: false, note: `Refresh runtime gagal: ${redactSecrets(e && e.message ? e.message : String(e))}` };
    }
    return { ok: true, name: targetName, deleted: true, backupPath, configPath, runtimeRefresh };
  }

  async function refreshOpencodeAgentRuntime({ reason = 'agents-config-changed', maxWaitMs = 28000 } = {}) {
    // Graceful runtime refresh for OpenCode backend 4096 (config is not hot-reloaded).
    // Safety: only targets opencode2.bin serve on port 4096 with confirmed identity.
    const fs = require('node:fs');
    const { execFileSync } = require('node:child_process');
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(8000, Number(maxWaitMs) || 28000);
    const result = { attempted: true, reason, ok: false, oldPid: null, newPid: null, command: null, cwd: null, healthAfter: null, note: null, boundedMs: Math.max(8000, Number(maxWaitMs) || 28000) };
    const remainingMs = () => Math.max(0, deadline - Date.now());
    const deadlineHit = () => Date.now() >= deadline;

    function readCmdline(pid) {
      try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(); } catch { return null; }
    }
    function readCwd(pid) {
      try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch { return null; }
    }
    function isAlive(pid) {
      try { process.kill(pid, 0); return true; } catch { return false; }
    }
    function sleep(ms) { return new Promise(r => setTimeout(r, Math.min(ms, remainingMs()))); }
    async function health() {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), Math.min(2000, Math.max(500, remainingMs() || 500)));
        const res = await fetch('http://127.0.0.1:4096/api/agent', { signal: ctrl.signal, headers: { Accept: 'application/json' } });
        clearTimeout(t);
        return res.status; // 401/200/etc means HTTP up
      } catch { return null; }
    }
    function find4096Pid() {
      // Scan /proc for the actual opencode2.bin serve process listening on port 4096.
      // IMPORTANT: do NOT match shell/nohup wrappers whose command text merely contains these tokens.
      let entries = [];
      try { entries = fs.readdirSync('/proc'); } catch { return null; }
      const candidates = [];
      for (const name of entries) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        const cmd = readCmdline(pid);
        if (!cmd) continue;
        if (!cmd.includes('opencode2.bin') || !cmd.includes('serve') || !cmd.includes('--port') || !cmd.includes('4096')) continue;
        const argv0 = cmd.trim().split(/\s+/)[0] || '';
        // Skip shell/nohup wrappers that only mention the real command.
        if (/(^|\/)(bash|sh|nohup|node|python3?|env)$/.test(argv0)) continue;
        if (!argv0.includes('opencode2.bin')) continue;
        candidates.push({ pid, cmd, argv0 });
      }
      if (!candidates.length) return null;
      // Prefer the process actually listening on 4096 (most authoritative).
      try {
        const { execSync } = require('node:child_process');
        const ss = execSync("ss -ltnp 2>/dev/null || netstat -ltnp 2>/dev/null || true", { encoding: 'utf8', timeout: 3000 });
        for (const line of ss.split('\n')) {
          if (!line.includes(':4096')) continue;
          const m = line.match(/pid=(\d+)/);
          if (m) {
            const lpid = Number(m[1]);
            const hit = candidates.find(c => c.pid === lpid);
            if (hit) return { pid: hit.pid, cmd: hit.cmd };
          }
        }
      } catch {}
      // Fallback: prefer non-wrapper-looking candidate with shortest argv (actual binary).
      candidates.sort((a, b) => a.cmd.length - b.cmd.length);
      return { pid: candidates[0].pid, cmd: candidates[0].cmd };
    }

    const found = find4096Pid();
    if (!found) {
      result.note = 'Proses opencode serve port 4096 tidak ditemukan; skip restart.';
      // but maybe still check health
      result.healthAfter = await health();
      result.ok = result.healthAfter !== null;
      return result;
    }
    result.oldPid = found.pid;
    result.command = found.cmd;
    result.cwd = readCwd(found.pid);

    // graceful stop
    try {
      process.kill(found.pid, 'SIGTERM');
    } catch (e) {
      result.note = `Gagal kirim SIGTERM ke PID ${found.pid}: ${e && e.message ? e.message : e}`;
      result.healthAfter = await health();
      return result;
    }

    // wait for exit
    let exited = false;
    for (let i = 0; i < 12 && !deadlineHit(); i++) {
      await sleep(1000);
      if (!isAlive(found.pid)) { exited = true; break; }
    }
    if (!exited) {
      result.note = `PID ${found.pid} tidak exit setelah SIGTERM dalam batas ${result.boundedMs}ms; tidak melakukan kill -9.`;
      result.healthAfter = await health();
      return result;
    }

    // wait for port to come back (supervisor may auto-restart) or start manually
    let newPid = null;
    for (let i = 0; i < 4 && !deadlineHit(); i++) {
      await sleep(1000);
      const h = await health();
      if (h !== null) {
        const again = find4096Pid();
        newPid = again ? again.pid : null;
        result.newPid = newPid;
        result.healthAfter = h;
        result.ok = true;
        result.note = newPid && newPid !== found.pid
          ? `Restart graceful sukses (PID lama ${found.pid} exit, PID baru ${newPid}, health HTTP ${h}).`
          : `Backend 4096 sehat kembali (health HTTP ${h}).`;
        return result;
      }
    }

    // no auto-restart detected; start manually with same command
    try {
      // CRITICAL: preserve OPENCODE_SERVER_PASSWORD. The opencode serve backend authenticates
      // with this env password; the adapter proxies using the unified-credentials password.
      // If we spawn without it, 4096 comes up but rejects backend auth => proxied /api/* return 401
      // => frontend treats 401 as adapter session expired => silent login bounce.
      // Source of truth: unified-credentials password (same as adapter backendAuth).
      let serverPassword = null;
      try {
        const credPath = path.join(process.env.HOME || '/data/data/com.termux/files/home', '.config', 'opencode', 'unified-credentials');
        const rawCred = fs.readFileSync(credPath, 'utf8');
        for (const line of rawCred.split('\n')) {
          const idx = line.indexOf('=');
          if (idx <= 0) continue;
          const k = line.slice(0, idx).trim();
          if (k === 'password') { serverPassword = line.slice(idx + 1).replace(/\r$/, ''); break; }
        }
      } catch (_) { /* best-effort; will spawn without it and report */ }

      const args = found.cmd.split(/\s+/).filter(Boolean);
      const bin = args.shift();
      const spawnEnv = { ...process.env };
      if (serverPassword) spawnEnv.OPENCODE_SERVER_PASSWORD = serverPassword;
      const child = spawn(bin, args.slice(), {
        cwd: result.cwd || process.cwd(),
        detached: true,
        stdio: 'ignore',
        env: spawnEnv,
      });
      child.unref();
      for (let i = 0; i < 12 && !deadlineHit(); i++) {
        await sleep(1000);
        const h = await health();
        if (h !== null) {
          const again = find4096Pid();
          result.newPid = again ? again.pid : child.pid;
          result.healthAfter = h;
          result.ok = true;
          const pwNote = serverPassword ? 'env OPENCODE_SERVER_PASSWORD dipertahankan' : 'PERINGATAN: password env tidak terbaca';
          result.note = `Restart manual graceful sukses (PID lama ${found.pid} exit, PID baru ${result.newPid}, health HTTP ${h}, ${pwNote}).`;
          return result;
        }
      }
      result.note = `Proses distart manual tapi health 4096 belum siap dalam batas ${result.boundedMs}ms.` + (serverPassword ? '' : ' (PERINGATAN: password env tidak terbaca)');
    } catch (e) {
      result.note = `Gagal start ulang opencode 4096: ${e && e.message ? e.message : String(e)}`;
    }
    result.healthAfter = await health();
    return result;
  }


  // ---------- Agent Model Mode (Default Semua / Router / Manual) ----------
  function getAgentModelModeStatePath() {
    return path.join(HOME, '.config/opencode/agent-model-mode-state.json');
  }

  function defaultAgentModelModeState() {
    return {
      version: 1,
      mode: 'manual',
      default: { model: null, variant: '' },
      router: {
        selectedModel: null,
        selectedVariant: '',
        lastValidatedAt: null,
        status: 'idle',
        note: null,
        lastError: null,
        candidates: [],
        badModels: {}, // modelValue -> { at, classification, message }
      },
      manualSnapshot: {}, // agentName -> { model, variant }
      lastApply: null,
    };
  }

  function normalizeAgentModelModeState(raw) {
    const d = defaultAgentModelModeState();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return d;
    const mode = raw.mode === 'default' || raw.mode === 'router' || raw.mode === 'manual' ? raw.mode : 'manual';
    const defModel = normalizeModelString(raw.default && raw.default.model);
    const defVariant = raw.default && typeof raw.default.variant === 'string' ? raw.default.variant.trim() : '';
    const router = (raw.router && typeof raw.router === 'object' && !Array.isArray(raw.router)) ? raw.router : {};
    const badModels = (router.badModels && typeof router.badModels === 'object' && !Array.isArray(router.badModels)) ? router.badModels : {};
    const cleanBad = {};
    for (const [k,v] of Object.entries(badModels)) {
      if (!k) continue;
      if (!v || typeof v !== 'object') continue;
      cleanBad[String(k)] = { at: v.at || null, classification: v.classification || null, message: redactSecrets(String(v.message || '').slice(0,240)) };
    }
    const candidates = Array.isArray(router.candidates) ? router.candidates.slice(0, 30).map(c => {
      if (!c || typeof c !== 'object') return null;
      return {
        model: normalizeModelString(c.model) || null,
        variant: typeof c.variant === 'string' ? c.variant : '',
        ok: !!c.ok,
        classification: c.classification || null,
        reason: redactSecrets(String(c.reason || '').slice(0,240)),
        checkedAt: c.checkedAt || null,
        latencyMs: typeof c.latencyMs === 'number' ? c.latencyMs : null,
      };
    }).filter(Boolean) : [];
    const snap = (raw.manualSnapshot && typeof raw.manualSnapshot === 'object' && !Array.isArray(raw.manualSnapshot)) ? raw.manualSnapshot : {};
    const cleanSnap = {};
    for (const [name, v] of Object.entries(snap)) {
      if (!name || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      cleanSnap[String(name)] = {
        model: normalizeModelString(v.model),
        variant: typeof v.variant === 'string' ? v.variant : (v.variant == null ? '' : String(v.variant)),
      };
    }
    return {
      version: 1,
      mode,
      default: { model: defModel, variant: defVariant },
      router: {
        selectedModel: normalizeModelString(router.selectedModel),
        selectedVariant: typeof router.selectedVariant === 'string' ? router.selectedVariant.trim() : '',
        lastValidatedAt: router.lastValidatedAt || null,
        status: typeof router.status === 'string' ? router.status : 'idle',
        note: router.note ? redactSecrets(String(router.note).slice(0,400)) : null,
        lastError: router.lastError ? redactSecrets(String(router.lastError).slice(0,400)) : null,
        candidates,
        badModels: cleanBad,
      },
      manualSnapshot: cleanSnap,
      lastApply: (raw.lastApply && typeof raw.lastApply === 'object' && !Array.isArray(raw.lastApply)) ? {
        at: raw.lastApply.at || null,
        mode: raw.lastApply.mode || null,
        ok: !!raw.lastApply.ok,
        message: redactSecrets(String(raw.lastApply.message || '').slice(0,500)),
        affected: Array.isArray(raw.lastApply.affected) ? raw.lastApply.affected.slice(0, 200).map(String) : [],
        model: normalizeModelString(raw.lastApply.model),
        variant: typeof raw.lastApply.variant === 'string' ? raw.lastApply.variant : '',
        runtimeRefresh: raw.lastApply.runtimeRefresh || null,
      } : null,
    };
  }

  async function readAgentModelModeState() {
    const p = getAgentModelModeStatePath();
    try {
      const raw = await fsp.readFile(p, 'utf8');
      return normalizeAgentModelModeState(JSON.parse(raw));
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return defaultAgentModelModeState();
      // corrupt/unreadable -> safe default but do not crash whole list
      return { ...defaultAgentModelModeState(), _readError: redactSecrets(e && e.message ? e.message : String(e)) };
    }
  }

  async function writeAgentModelModeStateAtomic(nextState) {
    const p = getAgentModelModeStatePath();
    const dir = path.dirname(p);
    await fsp.mkdir(dir, { recursive: true });
    const normalized = normalizeAgentModelModeState(nextState);
    const payload = JSON.stringify(normalized, null, 2) + '\n';
    const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, payload, 'utf8');
    const verify = JSON.parse(await fsp.readFile(tmp, 'utf8'));
    if (!verify || verify.version !== 1 || !['manual','default','router'].includes(verify.mode)) {
      try { await fsp.unlink(tmp); } catch (_) {}
      throw new HttpError(500, 'Verifikasi state agent-model-mode gagal sebelum commit.');
    }
    await fsp.rename(tmp, p);
    const readBack = normalizeAgentModelModeState(JSON.parse(await fsp.readFile(p, 'utf8')));
    return readBack;
  }

  function isAgentModelModeTarget(agentView) {
    if (!agentView || typeof agentView !== 'object') return false;
    const name = String(agentView.name || '').toLowerCase();
    if (['plan','explore','general','compaction','summary','title'].includes(name)) return false;
    if (!agentView.configDefined) return false;
    if (agentView.hidden) return false;
    if (agentView.disabled) return false;
    const mode = String(agentView.mode || '').toLowerCase();
    // Target: subagent/all callable agents, active. Primary-only is out of mass scope.
    if (mode === 'primary') return false;
    if (mode !== 'subagent' && mode !== 'all') return false;
    return true;
  }

  function snapshotManualProfilesFromConfig(configAgents, targetNames, existingSnapshot) {
    const snap = { ...(existingSnapshot && typeof existingSnapshot === 'object' ? existingSnapshot : {}) };
    for (const name of targetNames) {
      const cfg = configAgents && Object.prototype.hasOwnProperty.call(configAgents, name) ? configAgents[name] : null;
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      // Only set if missing (preserve first/last-known manual truth) OR caller explicitly wants overwrite by passing existingSnapshot without key
      if (!snap[name] || typeof snap[name] !== 'object') {
        snap[name] = { model: normalizeModelString(cfg.model), variant: typeof cfg.variant === 'string' ? cfg.variant : '' };
      }
    }
    return snap;
  }

  function captureManualProfilesFromConfig(configAgents, targetNames) {
    const snap = {};
    for (const name of targetNames) {
      const cfg = configAgents && Object.prototype.hasOwnProperty.call(configAgents, name) ? configAgents[name] : null;
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      snap[name] = { model: normalizeModelString(cfg.model), variant: typeof cfg.variant === 'string' ? cfg.variant : '' };
    }
    return snap;
  }

  function classifyRouterFailure(message, statusCode) {
    const msg = String(message || '').toLowerCase();
    const code = Number(statusCode) || 0;
    if (code === 401 || code === 403 || /unauthori[sz]ed|forbidden|auth|api key|invalid key|credential/.test(msg)) return 'auth';
    if (code === 404 || /not found|model_not_found|unknown model|no such model|does not exist/.test(msg)) return 'not_found';
    if (code === 429 || /quota|rate.?limit|limit|credit|insufficient|billing|exhaust|too many requests/.test(msg)) return 'quota_limit_credit';
    if (/timeout|timed out|etimedout|aborted|deadline/.test(msg)) return 'timeout';
    if (code >= 500 || /server error|internal error|bad gateway|service unavailable|upstream|econnrefused|econnreset|fetch failed|network/.test(msg)) return 'server';
    return 'server';
  }

  async function probeModelCandidateViaSession({ modelValue, variant, timeoutMs }) {
    const started = Date.now();
    const modelStr = normalizeModelString(modelValue);
    if (!modelStr) return { ok: false, classification: 'not_found', reason: 'Model kosong/tidak valid.' };
    const parts = modelStr.split('/');
    const providerID = parts.shift() || '';
    const modelID = parts.join('/');
    if (!providerID || !modelID) return { ok: false, classification: 'not_found', reason: 'Format model tidak valid (butuh provider/model).' };

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => { try { controller && controller.abort(); } catch (_) {} }, Math.max(3000, timeoutMs || 12000));
    let sessionId = null;
    try {
      // create temp session
      const created = await backendFetch('/api/session', { method: 'POST', body: JSON.stringify({}) }, 10000);
      sessionId = created && created.data && created.data.id ? String(created.data.id) : (created && created.id ? String(created.id) : null);
      if (!sessionId) return { ok: false, classification: 'server', reason: 'Gagal membuat session uji sementara (tanpa id).' };

      // send minimal prompt
      const body = { text: 'Reply with only: OK', parts: [{ type: 'text', text: 'Reply with only: OK' }], model: { providerID, modelID } };
      if (variant && String(variant).trim()) body.variant = String(variant).trim();
      let promptRes;
      try {
        promptRes = await backendFetch(`/api/session/${encodeURIComponent(sessionId)}/prompt`, { method: 'POST', body: JSON.stringify(body) }, Math.max(3000, timeoutMs || 12000));
      } catch (e) {
        const st = e instanceof HttpError ? e.status : 0;
        const msg = redactSecrets(e && e.message ? e.message : String(e));
        return { ok: false, classification: classifyRouterFailure(msg, st), reason: msg, latencyMs: Date.now() - started, httpStatus: st || null };
      }

      // poll for assistant message / error
      const deadline = Date.now() + Math.max(3000, (timeoutMs || 12000));
      while (Date.now() < deadline) {
        await sleep(800);
        let msgs;
        try {
          msgs = await backendFetch(`/api/session/${encodeURIComponent(sessionId)}/message?limit=20`, {}, 8000);
        } catch (_) {
          continue;
        }
        const items = Array.isArray(msgs) ? msgs : (msgs && Array.isArray(msgs.data) ? msgs.data : []);
        // detect assistant error/text
        for (const m of items) {
          if (!m || typeof m !== 'object') continue;
          const info = (m.info && typeof m.info === 'object') ? m.info : null;
          const role = String((info && info.role) || m.role || m.type || '').toLowerCase();
          if (role === 'assistant') {
            const err = m.error || (info && info.error) || (m.data && m.data.error);
            if (err) {
              const msg = redactSecrets(typeof err === 'string' ? err : JSON.stringify(err).slice(0,300));
              return { ok: false, classification: classifyRouterFailure(msg, 0), reason: msg, latencyMs: Date.now() - started };
            }
            // look for text across message shapes (parts/content/text)
            let text = '';
            if (typeof m.text === 'string') text = m.text;
            const partArrays = [m.parts, m.content, info && info.parts, info && info.content];
            for (const arr of partArrays) {
              if (text) break;
              if (!Array.isArray(arr)) continue;
              text = arr.map(p => (p && typeof p === 'object' && (p.type === 'text' || p.type === 'output_text') ? String(p.text || p.content || '') : '')).join('').trim();
            }
            const finish = (info && info.finish) || m.finish || null;
            // If assistant finished but text extraction was empty (reasoning-only/structured), treat as a valid live response.
            if (text) return { ok: true, classification: 'ok', reason: `Respons asisten diterima (${text.slice(0, 30)})`, latencyMs: Date.now() - started };
            if (finish) return { ok: true, classification: 'ok', reason: `Respons asisten selesai (finish=${String(finish)}) tanpa text part terbaca, tapi model merespons.`, latencyMs: Date.now() - started };
          }
          // some backends represent error as message role error
          if (role === 'error' || m.error || (info && info.error)) {
            const err = m.error || (info && info.error) || m;
            const msg = redactSecrets(typeof err === 'string' ? err : JSON.stringify(err).slice(0,300));
            return { ok: false, classification: classifyRouterFailure(msg, 0), reason: msg, latencyMs: Date.now() - started };
          }
        }
      }
      return { ok: false, classification: 'timeout', reason: `Timeout menunggu respons asisten dalam ${timeoutMs || 12000}ms.`, latencyMs: Date.now() - started };
    } finally {
      clearTimeout(timer);
      if (sessionId) {
        try { await backendFetch(`/api/session/${encodeURIComponent(sessionId)}`, { method: 'DELETE' }, 5000); } catch (_) {}
      }
    }
  }

  async function selectRouterModel({ state, modelCatalog, agentsList, forceRefresh }) {
    const opts = Array.isArray(modelCatalog && modelCatalog.options) ? modelCatalog.options : [];
    const byValue = new Map(opts.map(o => [o.value, o]));
    const bad = (state.router && state.router.badModels && typeof state.router.badModels === 'object') ? state.router.badModels : {};
    const badFresh = (mv) => {
      const b = bad[mv];
      if (!b || !b.at) return false;
      const t = Date.parse(b.at);
      if (!Number.isFinite(t)) return false;
      // bad mark fresh for 2 minutes (so we rotate, but not forever)
      return (Date.now() - t) < 2 * 60 * 1000;
    };

    // Build candidate list (smart/capped)
    const candidates = [];
    const pushCandidate = (model, variant, reason) => {
      const mv = normalizeModelString(model);
      if (!mv) return;
      if (!byValue.has(mv)) return;
      if (candidates.some(c => c.model === mv && (c.variant||'') === (variant||''))) return;
      candidates.push({ model: mv, variant: typeof variant === 'string' ? variant : '', source: reason });
    };

    // 1) models currently in use by target agents
    const targetAgents = (agentsList || []).filter(isAgentModelModeTarget);
    for (const a of targetAgents) {
      const mv = normalizeModelString(a.configModel || a.model);
      if (mv) pushCandidate(mv, a.variant || '', 'in-use');
    }
    // 2) last known router selection
    if (state.router && state.router.selectedModel) pushCandidate(state.router.selectedModel, state.router.selectedVariant || '', 'last-router');
    // 3) manual snapshot models
    const snap = state.manualSnapshot || {};
    for (const v of Object.values(snap)) {
      if (v && v.model) pushCandidate(v.model, v.variant || '', 'manual-snapshot');
    }
    // 4) catalog fallback (cap to avoid quota burn)
    for (const o of opts) {
      if (candidates.length >= 12) break;
      pushCandidate(o.value, '', 'catalog');
    }

    // Limit total probes hard (bounded to prevent hanging UI/apply)
    const maxProbes = 4;
    const maxTotalMs = 45000;
    const startedSelect = Date.now();
    const tried = [];
    let selected = null;
    let probeCount = 0;
    for (const c of candidates) {
      if (probeCount >= maxProbes) break;
      if ((Date.now() - startedSelect) > maxTotalMs) {
        tried.push({ model: c.model, variant: c.variant || '', ok: false, classification: 'timeout', reason: `Budget waktu router probe habis (${maxTotalMs}ms).`, checkedAt: new Date().toISOString(), latencyMs: null, source: c.source, skipped: true });
        break;
      }
      if (!forceRefresh && !badFresh(c.model) && state.router && state.router.selectedModel === c.model && state.router.status === 'ok') {
        // keep existing validated selection
        selected = { model: c.model, variant: c.variant || '', reason: 'cached-valid', classification: 'ok', latencyMs: null, fromCache: true };
        tried.push({ model: c.model, variant: c.variant || '', ok: true, classification: 'ok', reason: 'Dipakai dari validasi sebelumnya (cache masih valid).', checkedAt: state.router.lastValidatedAt, latencyMs: null, source: c.source, cached: true });
        break;
      }
      if (badFresh(c.model)) {
        tried.push({ model: c.model, variant: c.variant || '', ok: false, classification: bad[c.model].classification || 'cached-bad', reason: `Dilewati sementara (tercatat gagal baru-baru ini): ${bad[c.model].message || bad[c.model].classification || 'gagal'}`, checkedAt: bad[c.model].at || null, latencyMs: null, source: c.source, skipped: true });
        continue;
      }
      probeCount += 1;
      const probe = await probeModelCandidateViaSession({ modelValue: c.model, variant: c.variant, timeoutMs: 12000 });
      const rec = { model: c.model, variant: c.variant || '', ok: !!probe.ok, classification: probe.classification || (probe.ok ? 'ok' : 'unknown'), reason: probe.reason || '', checkedAt: new Date().toISOString(), latencyMs: probe.latencyMs ?? null, source: c.source };
      tried.push(rec);
      if (probe.ok) { selected = { model: c.model, variant: c.variant || '', reason: probe.reason || 'ok', classification: 'ok', latencyMs: probe.latencyMs ?? null, fromCache: false }; break; }
      // mark bad
      bad[c.model] = { at: rec.checkedAt, classification: rec.classification, message: rec.reason };
    }

    return { selected, tried, badModels: bad, candidateCount: candidates.length, probeCount };
  }

  async function listAgents() {
    const configPath = getAgentConfigPath();
    let configAgents = {};
    let configReadError = null;
    try {
      assertConfigPath(configPath);
      const config = await readConfigFile(configPath);
      const raw = config && typeof config === 'object' ? config.agent : null;
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) configAgents = raw;
    } catch (error) {
      configReadError = redactSecrets(error && error.message ? error.message : String(error));
    }

    let backendAgents = [];
    let backendError = null;
    let backendLocation = null;
    try {
      const payload = await backendFetch('/api/agent', {}, 15000);
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        backendLocation = payload.location || null;
        if (Array.isArray(payload.data)) backendAgents = payload.data;
        else throw new HttpError(502, 'Format /api/agent tidak valid (data bukan array).');
      } else if (Array.isArray(payload)) {
        backendAgents = payload;
      } else {
        throw new HttpError(502, 'Format /api/agent tidak valid.');
      }
    } catch (error) {
      if (error instanceof HttpError) backendError = { status: error.status, message: redactSecrets(error.message) };
      else backendError = { status: 502, message: redactSecrets(error && error.message ? error.message : String(error)) };
    }

    let modelCatalog = { options: [], count: 0, error: null };
    try {
      modelCatalog = await getModelCatalog();
    } catch (error) {
      modelCatalog = { options: [], count: 0, error: redactSecrets(error && error.message ? error.message : String(error)) };
    }
    const modelSet = new Set(modelCatalog.options.map(o => o.value));

    const seen = new Set();
    const items = [];
    const configDir = path.dirname(configPath);

    function normalizeOne(name, backendObj, configObj) {
      const id = String((backendObj && backendObj.id) || name || '').trim() || String(name);
      const mode = String((backendObj && backendObj.mode) || (configObj && configObj.mode) || 'unknown');
      const hidden = Boolean(backendObj ? backendObj.hidden : configObj && configObj.hidden);
      const description = String((backendObj && backendObj.description) || (configObj && configObj.description) || '').trim();
      const configModel = normalizeModelString(configObj && configObj.model);
      const runtimeModel = normalizeModelString(backendObj && backendObj.model);
      const model = configModel || runtimeModel;
      const permissionSource = (backendObj && Array.isArray(backendObj.permissions)) ? backendObj.permissions
        : (backendObj && Array.isArray(backendObj.permission)) ? backendObj.permission
        : (configObj && Array.isArray(configObj.permission)) ? configObj.permission
        : (configObj && Array.isArray(configObj.permissions)) ? configObj.permissions
        : null;
      const permissionsSummary = summarizePermissionsArray(permissionSource);
      const configPermission = (configObj && configObj.permission && typeof configObj.permission === 'object' && !Array.isArray(configObj.permission)) ? configObj.permission : null;
      const configTools = (configObj && configObj.tools && typeof configObj.tools === 'object' && !Array.isArray(configObj.tools)) ? configObj.tools : null;
      const effectivePermission = summarizePermissionConfig(configPermission, configTools);
      const promptResolved = resolvePromptValue(configObj && typeof configObj.prompt === 'string' ? configObj.prompt : null, configDir);
      const hasSystemPrompt = Boolean((backendObj && typeof backendObj.system === 'string' && backendObj.system.trim())
        || promptResolved.content.trim()
        || (configObj && typeof configObj.instructions === 'string' && configObj.instructions.trim()));
      const configDefined = !!(configObj && typeof configObj === 'object');
      const inBackend = !!(backendObj && typeof backendObj === 'object');
      const disabled = Boolean(configObj && (configObj.disable === true || configObj.disabled === true || configObj.enabled === false));

      let source = 'unknown';
      if (configDefined && inBackend) source = 'config';
      else if (configDefined) source = 'config';
      else if (inBackend) source = 'builtin';

      let status = 'active';
      if (disabled) status = 'disabled';
      else if (hidden) status = 'hidden-system';
      else status = 'active';

      const configMode = (configObj && typeof configObj.mode === 'string') ? configObj.mode.trim() : null;
      const runtimeMode = (backendObj && typeof backendObj.mode === 'string') ? backendObj.mode.trim() : null;
      // Stale when config defines a field but backend runtime reports a different value.
      // This happens because OpenCode backend 4096 does not hot-reload agent config.
      const staleReasons = [];
      if (configDefined && inBackend && configModel && runtimeModel && configModel !== runtimeModel) {
        staleReasons.push(`model config=${configModel} tapi runtime=${runtimeModel}`);
      }
      if (configDefined && inBackend && configMode && runtimeMode && configMode !== runtimeMode) {
        staleReasons.push(`mode config=${configMode} tapi runtime=${runtimeMode}`);
      }
      if (configDefined && !inBackend) {
        staleReasons.push('agent ada di config tapi belum terdaftar di backend runtime (/api/agent)');
      }
      const runtimeStale = staleReasons.length > 0;
      const runtimeStaleReason = staleReasons.join('; ');

      const supported = !disabled && !runtimeStale;
      let supportReason = 'Agent terdaftar di backend/config dan siap dipanggil.';
      if (disabled) {
        supportReason = 'Agent dinonaktifkan di config (disable/enabled=false).';
      } else if (hidden) {
        supportReason = 'Agent sistem internal (hidden). Aktif di backend, tetapi bukan profil subagent yang dipanggil manual oleh user.';
      } else if (runtimeStale) {
        supportReason = `Config tersimpan, tetapi runtime backend STALE: ${runtimeStaleReason}. Backend OpenCode perlu reload/restart agar registrasi runtime berlaku.`;
      } else if (mode === 'subagent') {
        supportReason = 'Subagent aktif; dapat dipanggil melalui Task tool (subagent) sesuai izin/mode backend.';
      } else if (mode === 'primary') {
        supportReason = 'Agent primary aktif; dipilih sebagai agent utama sesi (bukan dipanggil sebagai Task subagent).';
      } else if (mode === 'all') {
        supportReason = 'Agent aktif dengan mode all (dapat digunakan sebagai primary maupun subagent sesuai backend).';
      } else {
        supportReason = 'Agent terdeteksi di backend; mode tidak standar, status ditampilkan apa adanya.';
      }

      const backendBinding = {
        runtimeSource: inBackend ? 'opencode-backend-/api/agent' : 'config-only',
        runtimeModel: runtimeModel || null,
        configModel: configModel || null,
        runtimeMode: runtimeMode || null,
        configMode: configMode || null,
        runtimeStale,
        runtimeStaleReason: runtimeStaleReason || null,
        callableAsSubagent: !disabled && !hidden && (mode === 'subagent' || mode === 'all') && !runtimeStale,
        callableAsPrimary: !disabled && !hidden && (mode === 'primary' || mode === 'all') && !runtimeStale,
      };

      const editable = configDefined && !hidden;
      const modelInCatalog = model ? modelSet.has(model) : true;
      const temperature = (configObj && typeof configObj.temperature === 'number') ? configObj.temperature : null;
      const topP = (configObj && typeof configObj.topP === 'number') ? configObj.topP
        : (configObj && typeof configObj.top_p === 'number') ? configObj.top_p
        : null;
      const variant = (configObj && typeof configObj.variant === 'string' && configObj.variant.trim()) ? configObj.variant.trim() : null;

      return {
        name: String(name),
        id,
        description,
        mode,
        model,
        modelInCatalog,
        hidden,
        disabled,
        status,
        source,
        supported,
        supportReason,
        hasSystemPrompt,
        permissionsSummary,
        backendBinding,
        configDefined,
        inBackend,
        editable,
        temperature,
        topP,
        variant,
        configModel: configModel || null,
        runtimeModel: runtimeModel || null,
        runtimeStale,
        runtimeStaleReason: runtimeStaleReason || null,
        prompt: promptResolved.content,
        promptSource: promptResolved.source,
        permission: configPermission || {},
        tools: configTools || {},
        effectivePermission,
      };
    }

    for (const a of backendAgents) {
      if (!a || typeof a !== 'object') continue;
      const name = String(a.name || a.id || '').trim();
      if (!name) continue;
      const key = name.toLowerCase();
      seen.add(key);
      const cfg = Object.prototype.hasOwnProperty.call(configAgents, name) ? configAgents[name] : (Object.prototype.hasOwnProperty.call(configAgents, key) ? configAgents[key] : null);
      items.push(normalizeOne(name, a, cfg && typeof cfg === 'object' ? cfg : null));
    }

    for (const [name, cfg] of Object.entries(configAgents)) {
      if (!name || seen.has(String(name).toLowerCase())) continue;
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      items.push(normalizeOne(name, null, cfg));
    }

    items.sort((a, b) => {
      const rank = (x) => (x.hidden ? 2 : (x.mode === 'primary' ? 0 : 1));
      const ra = rank(a), rb = rank(b);
      if (ra !== rb) return ra - rb;
      return a.name.localeCompare(b.name);
    });

    const activeCount = items.filter(i => i.status === 'active').length;
    const disabledCount = items.filter(i => i.status === 'disabled').length;
    const hiddenCount = items.filter(i => i.hidden).length;
    const configCount = items.filter(i => i.configDefined).length;
    const backendCount = items.filter(i => i.inBackend).length;

    let modelModeState = null;
    try { modelModeState = await readAgentModelModeState(); } catch (_) { modelModeState = defaultAgentModelModeState(); }
    const modelModeTargets = items.filter(isAgentModelModeTarget).map(a => ({ name: a.name, mode: a.mode, model: a.configModel || a.model || null, variant: a.variant || '' }));

    return {
      data: items,
      summary: {
        total: items.length,
        active: activeCount,
        disabled: disabledCount,
        hidden: hiddenCount,
        configDefined: configCount,
        backendReported: backendCount,
      },
      source: {
        configPath,
        backendEndpoint: '/api/agent',
        backendLocation,
        configReadError,
        backendError,
      },
      modelCatalog,
      modelMode: {
        state: modelModeState,
        targets: modelModeTargets,
        targetCount: modelModeTargets.length,
      },
      note: backendError
        ? 'Daftar agent diambil parsial (fallback config) karena backend /api/agent gagal diakses. Lihat source.backendError.'
        : 'Daftar agent diambil dari backend OpenCode (/api/agent) dan diperkaya dengan config opencode.json. Tulis config bersifat file-based; backend opencode mungkin perlu restart untuk merefleksikan agent baru di /api/agent, tetapi endpoint ecosystem ini membaca config langsung.',
    };
  }

  async function handle(req, res, url) {
    if (!url.pathname.startsWith('/api/ecosystem/mcp') && !url.pathname.startsWith('/api/ecosystem/plugins') && !url.pathname.startsWith('/api/ecosystem/agents') && !url.pathname.startsWith('/api/ecosystem/skills') && !url.pathname.startsWith('/api/ecosystem/commands')) return false;
    try {
      const pathname = url.pathname;
      const method = req.method || 'GET';

      const kindMatch = pathname.match(/^\/api\/ecosystem\/(agents|skills|commands)\/(install\/search|install|expand|local\/list|local\/inspect|local\/register|items)$/);
      if (kindMatch) {
        const kind = kindMatch[1]; const action = kindMatch[2];
        if (action === 'items' && method === 'GET') { send(res, 200, jsonBody({ data: await listKindItems(kind) })); return true; }
        const body = await readJsonBody(req);
        if (action === 'install/search') { send(res, 200, jsonBody({ data: await searchKindPackages(kind, body?.query ?? body?.source ?? '') })); return true; }
        if (action === 'expand') {
          const text = String(body?.text || '').trim();
          const m = text.match(/^\/([A-Za-z0-9][A-Za-z0-9_-]*)\s*([\s\S]*)$/);
          if (!m) { send(res, 200, jsonBody({ data: { expanded: false, text } })); return true; }
          const home = process.env.HOME || '/data/data/com.termux/files/home';
          const file = path.join(home,'.config/opencode/commands', m[1]+'.md');
          if (!fs.existsSync(file)) { send(res, 200, jsonBody({ data: { expanded: false, text } })); return true; }
          const raw = await fsp.readFile(file,'utf8'); const { meta, body: tpl } = parseFrontmatter(raw);
          const args = (m[2]||'').trim();
          let out = tpl.trim().replace(/\$ARGUMENTS/g, args).replace(/\$([1-9])/g, (_,i)=>args.split(/\s+/)[Number(i)-1]||'');
          if (args && !/\$ARGUMENTS|\$[1-9]/.test(tpl)) out += '\n\n' + args;
          send(res, 200, jsonBody({ data: { expanded: true, name: m[1], agent: meta.agent || null, text: `[/${m[1]}]\n${out}` } })); return true;
        }
        if (action === 'install') { send(res, 200, jsonBody({ data: await installKindFromSource(kind, body?.source, { consent: body?.consent === true, replaceDuplicate: body?.replaceDuplicate === true }) })); return true; }
        if (action === 'local/list') { send(res, 200, jsonBody({ data: await listLocalPluginDirectory(body?.path || '') })); return true; }
        if (action === 'local/inspect') { send(res, 200, jsonBody({ data: await inspectLocalKind(kind, body?.path) })); return true; }
        if (action === 'local/register') { send(res, 200, jsonBody({ data: await registerLocalKind(kind, body?.path, { consent: body?.consent === true, replaceDuplicate: body?.replaceDuplicate === true }) })); return true; }
      }
      if (pathname === '/api/ecosystem/agents' && method === 'GET') {
        const result = await listAgents();
        send(res, 200, jsonBody(result));
        return true;
      }

      if (pathname === '/api/ecosystem/agents/models' && method === 'GET') {
        const catalog = await getModelCatalog();
        send(res, 200, jsonBody({ data: catalog.options, count: catalog.count, source: '/api/model (OpenCode backend, same as Workspace Tools)' }));
        return true;
      }

      if (pathname === '/api/ecosystem/agents/model-mode' && method === 'GET') {
        const state = await readAgentModelModeState();
        const agents = await listAgents();
        const targets = (agents.data || []).filter(isAgentModelModeTarget).map(a => ({ name: a.name, mode: a.mode, model: a.configModel || a.model || null, variant: a.variant || '' }));
        send(res, 200, jsonBody({ ok: true, state, targets, targetCount: targets.length, summary: agents.summary, source: agents.source }));
        return true;
      }

      if (pathname === '/api/ecosystem/agents/model-mode/apply' && method === 'POST') {
        const body = await readJsonBody(req);
        const requestedMode = String(body?.mode || '').trim().toLowerCase();
        if (!['default','router','manual'].includes(requestedMode)) {
          throw new HttpError(400, 'mode harus salah satu dari: default, router, manual.');
        }

        const state = await readAgentModelModeState();
        const beforeAgents = await listAgents();
        const targetItems = (beforeAgents.data || []).filter(isAgentModelModeTarget);
        const targetNames = targetItems.map(a => a.name);
        const configPath = getAgentConfigPath();
        const { config, agents } = await readAgentConfigDoc();

        // Build next mode state (will be persisted only after successful config apply + verify)
        const nextState = normalizeAgentModelModeState(state);
        const previousMode = nextState.mode;
        nextState.mode = requestedMode;

        let applyModel = null;
        let applyVariant = '';
        let routerMeta = null;
        const affected = [];

        // Always preserve existing manual snapshots; before overwriting in default/router, snapshot missing ones from current config.
        nextState.manualSnapshot = snapshotManualProfilesFromConfig(agents, targetNames, nextState.manualSnapshot);

        if (requestedMode === 'default') {
          applyModel = normalizeModelString(body?.model);
          if (!applyModel) throw new HttpError(400, 'Mode Default membutuhkan model yang dipilih.');
          applyVariant = typeof body?.variant === 'string' ? body.variant.trim() : '';
          // validate model exists in catalog
          const catalog = await getModelCatalog();
          const found = (catalog.options || []).find(o => o.value === applyModel);
          if (!found) throw new HttpError(400, `Model tidak ada di katalog /api/model: ${applyModel}`);
          if (applyVariant) {
            const vars = Array.isArray(found.variants) ? found.variants : [];
            if (vars.length > 0 && !vars.some(v => v.id === applyVariant || v.effort === applyVariant)) {
              // allow but warn? better reject invalid variant to be safe
              // but variant id may be effort label; keep strict only when not matching any
              // accept as-is? no, reject to avoid broken config
              // Actually some variants use id different; check loosely
              const ok = vars.some(v => String(v.id) === applyVariant || String(v.effort).toLowerCase() === applyVariant.toLowerCase());
              if (!ok) throw new HttpError(400, `Variant/capability '${applyVariant}' tidak tersedia untuk model ${applyModel}.`);
            }
          }
          nextState.default = { model: applyModel, variant: applyVariant };
        } else if (requestedMode === 'router') {
          const catalog = await getModelCatalog();
          const forceRefresh = !!body?.forceRefresh;
          const selection = await selectRouterModel({ state: nextState, modelCatalog: catalog, agentsList: beforeAgents.data || [], forceRefresh });
          nextState.router.candidates = selection.tried.slice(0, 30);
          nextState.router.badModels = selection.badModels;
          nextState.router.lastValidatedAt = new Date().toISOString();
          nextState.router.status = selection.selected ? 'ok' : 'error';
          nextState.router.note = selection.selected
            ? `Router memilih ${selection.selected.model}${selection.selected.variant ? ' ('+selection.selected.variant+')' : ''} (${selection.selected.fromCache ? 'cache valid' : 'test point nyata'}). Kandidat dicoba: ${selection.probeCount}/${selection.candidateCount}.`
            : `Router tidak menemukan model aktif yang lolos test point. Kandidat dicoba: ${selection.probeCount}/${selection.candidateCount}.`;
          nextState.router.lastError = selection.selected ? null : nextState.router.note;
          if (!selection.selected) {
            // Persist router failure state (no config overwrite) so UI can show honest status
            nextState.mode = previousMode; // do not flip active mode when no model selected/applied
            await writeAgentModelModeStateAtomic(nextState);
            send(res, 200, jsonBody({ ok: false, mode: requestedMode, requestedMode, message: nextState.router.note, state: nextState, router: { selection: null, tried: selection.tried, probeCount: selection.probeCount, candidateCount: selection.candidateCount }, affected: [], runtimeRefresh: null }));
            return true;
          }
          applyModel = selection.selected.model;
          applyVariant = selection.selected.variant || '';
          nextState.router.selectedModel = applyModel;
          nextState.router.selectedVariant = applyVariant;
          routerMeta = { selection: selection.selected, tried: selection.tried, probeCount: selection.probeCount, candidateCount: selection.candidateCount, lastValidatedAt: nextState.router.lastValidatedAt };
        } else if (requestedMode === 'manual') {
          // restore from manualSnapshot; no single applyModel
          applyModel = null;
          applyVariant = '';
        }

        // Apply to target agent configs
        const changedNames = [];
        for (const name of targetNames) {
          const cfg = agents[name];
          if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
          const beforeModel = normalizeModelString(cfg.model);
          const beforeVariant = typeof cfg.variant === 'string' ? cfg.variant : '';
          let nextModel = beforeModel;
          let nextVariant = beforeVariant;
          if (requestedMode === 'default' || requestedMode === 'router') {
            nextModel = applyModel;
            nextVariant = applyVariant;
          } else if (requestedMode === 'manual') {
            const snap = nextState.manualSnapshot[name];
            if (snap && typeof snap === 'object') {
              nextModel = normalizeModelString(snap.model);
              nextVariant = typeof snap.variant === 'string' ? snap.variant : '';
            } else {
              // no snapshot: keep as-is
              nextModel = beforeModel;
              nextVariant = beforeVariant;
            }
          }
          const modelChanged = (nextModel || null) !== (beforeModel || null);
          const variantChanged = (nextVariant || '') !== (beforeVariant || '');
          if (modelChanged) {
            if (nextModel) cfg.model = nextModel; else delete cfg.model;
          }
          if (variantChanged) {
            if (nextVariant) cfg.variant = nextVariant; else delete cfg.variant;
          }
          if (modelChanged || variantChanged) {
            agents[name] = cfg;
            changedNames.push({ name, beforeModel, beforeVariant, afterModel: nextModel || null, afterVariant: nextVariant || '' });
            affected.push(name);
          }
        }

        // Transaction: backup + write + verify + rollback on failure
        let backupPath = null;
        let runtimeRefresh = null;
        if (changedNames.length > 0) {
          backupPath = await backupConfig(configPath);
          try {
            await writeConfigAtomic(configPath, config);
            const verifyRaw = await fsp.readFile(configPath, 'utf8');
            const verifyParsed = JSON.parse(verifyRaw);
            const verifyAgents = verifyParsed && typeof verifyParsed === 'object' ? verifyParsed.agent : null;
            if (!verifyAgents || typeof verifyAgents !== 'object' || Array.isArray(verifyAgents)) {
              throw new Error('Verifikasi read-back gagal: struktur agent config tidak valid.');
            }
            for (const ch of changedNames) {
              const v = verifyAgents[ch.name];
              const vModel = v && typeof v === 'object' ? normalizeModelString(v.model) : null;
              const vVariant = v && typeof v === 'object' && typeof v.variant === 'string' ? v.variant : '';
              if ((vModel || null) !== (ch.afterModel || null) || (vVariant || '') !== (ch.afterVariant || '')) {
                throw new Error(`Verifikasi read-back gagal untuk agent ${ch.name}.`);
              }
            }
          } catch (e) {
            // rollback
            try {
              if (backupPath) {
                const bak = await fsp.readFile(backupPath, 'utf8');
                await writeConfigAtomic(configPath, JSON.parse(bak));
              }
            } catch (_) {}
            throw new HttpError(500, `Apply mode gagal dan rollback dicoba: ${redactSecrets(e && e.message ? e.message : String(e))}`);
          }
          // Persist state BEFORE runtime refresh so result is readable even if caller/session is interrupted by reload.
          nextState.lastApply = {
            at: new Date().toISOString(),
            mode: requestedMode,
            ok: true,
            message: changedNames.length > 0
              ? `Mode ${requestedMode} diterapkan ke ${changedNames.length} agent target.`
              : `Mode ${requestedMode} disimpan (tidak ada perubahan config agent yang diperlukan).`,
            affected,
            model: applyModel,
            variant: applyVariant,
            runtimeRefresh: { ok: null, pending: true, note: 'Runtime refresh sedang/akan dijalankan (graceful). Jika sesi caller terputus karena reload backend yang sama, cek endpoint model-mode ini untuk hasil final.' },
          };
          await writeAgentModelModeStateAtomic(nextState);
          // runtime refresh (graceful, same backend) - bounded so endpoint never hangs
          try {
            runtimeRefresh = await Promise.race([
              refreshOpencodeAgentRuntime({ reason: 'agent-model-mode-apply', maxWaitMs: 30000 }),
              new Promise((resolve) => setTimeout(() => resolve({ attempted: true, ok: false, note: 'Runtime refresh timeout (batas 30s) - config sudah tersimpan+terverifikasi; cek status runtime.', oldPid: null, newPid: null, healthAfter: null, timedOut: true }), 31000)),
            ]);
          } catch (e) {
            runtimeRefresh = { attempted: true, ok: false, note: `Runtime refresh error: ${redactSecrets(e && e.message ? e.message : String(e))}` };
          }
        }

        // Update state with final runtime refresh result (config already committed above)
        nextState.lastApply = {
          at: (nextState.lastApply && nextState.lastApply.at) || new Date().toISOString(),
          mode: requestedMode,
          ok: true,
          message: changedNames.length > 0
            ? `Mode ${requestedMode} diterapkan ke ${changedNames.length} agent target.`
            : `Mode ${requestedMode} disimpan (tidak ada perubahan config agent yang diperlukan).`,
          affected,
          model: applyModel,
          variant: applyVariant,
          runtimeRefresh: runtimeRefresh ? { ok: !!runtimeRefresh.ok, note: runtimeRefresh.note || null, oldPid: runtimeRefresh.oldPid || null, newPid: runtimeRefresh.newPid || null } : null,
        };
        const savedState = await writeAgentModelModeStateAtomic(nextState);

        const refreshed = await listAgents();
        send(res, 200, jsonBody({
          ok: true,
          mode: requestedMode,
          message: nextState.lastApply.message,
          changedCount: changedNames.length,
          affected,
          changes: changedNames,
          targetCount: targetNames.length,
          model: applyModel,
          variant: applyVariant,
          backupPath,
          runtimeRefresh,
          router: routerMeta,
          state: savedState,
          list: { summary: refreshed.summary, source: refreshed.source },
          note: runtimeRefresh && runtimeRefresh.ok === false
            ? 'Config tersimpan & terverifikasi, tetapi runtime refresh gagal. Status runtime bisa stale sampai reload/restart backend berhasil.'
            : 'Config tersimpan, diverifikasi read-back, dan runtime refresh dijalankan (graceful).',
        }));
        return true;
      }

      if (pathname === '/api/ecosystem/agents/model-mode/router/ensure' && method === 'POST') {
        const body = await readJsonBody(req);
        const state = await readAgentModelModeState();
        if (state.mode !== 'router') {
          send(res, 200, jsonBody({ ok: true, skipped: true, reason: 'Mode aktif bukan router.', state }));
          return true;
        }
        const beforeAgents = await listAgents();
        const catalog = await getModelCatalog();
        // mark current selected as bad if caller reported failure
        const reportedModel = normalizeModelString(body?.failedModel);
        const reportedMsg = body?.error ? redactSecrets(String(body.error).slice(0,300)) : null;
        const reportedClass = body?.classification ? String(body.classification) : (reportedMsg ? classifyRouterFailure(reportedMsg, body?.statusCode) : null);
        if (reportedModel) {
          state.router.badModels = state.router.badModels || {};
          state.router.badModels[reportedModel] = { at: new Date().toISOString(), classification: reportedClass || 'server', message: reportedMsg || 'Dilaporkan gagal.' };
        }
        const selection = await selectRouterModel({ state, modelCatalog: catalog, agentsList: beforeAgents.data || [], forceRefresh: true });
        state.router.candidates = selection.tried.slice(0, 30);
        state.router.badModels = selection.badModels;
        state.router.lastValidatedAt = new Date().toISOString();
        if (!selection.selected) {
          state.router.status = 'error';
          state.router.lastError = `Router gagal menemukan model aktif. Dicoba: ${selection.probeCount}/${selection.candidateCount}.`;
          await writeAgentModelModeStateAtomic(state);
          send(res, 200, jsonBody({ ok: false, mode: 'router', message: state.router.lastError, state, router: { selection: null, tried: selection.tried, probeCount: selection.probeCount, candidateCount: selection.candidateCount } }));
          return true;
        }
        // apply selected router model to targets (same transaction as apply)
        const targetItems = (beforeAgents.data || []).filter(isAgentModelModeTarget);
        const targetNames = targetItems.map(a => a.name);
        const configPath = getAgentConfigPath();
        const { config, agents } = await readAgentConfigDoc();
        state.manualSnapshot = snapshotManualProfilesFromConfig(agents, targetNames, state.manualSnapshot);
        const changedNames = [];
        const affected = [];
        for (const name of targetNames) {
          const cfg = agents[name];
          if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
          const beforeModel = normalizeModelString(cfg.model);
          const beforeVariant = typeof cfg.variant === 'string' ? cfg.variant : '';
          const nextModel = selection.selected.model;
          const nextVariant = selection.selected.variant || '';
          if ((beforeModel || null) !== (nextModel || null)) { cfg.model = nextModel; }
          if ((beforeVariant || '') !== (nextVariant || '')) { if (nextVariant) cfg.variant = nextVariant; else delete cfg.variant; }
          if ((beforeModel || null) !== (nextModel || null) || (beforeVariant || '') !== (nextVariant || '')) {
            changedNames.push({ name, beforeModel, beforeVariant, afterModel: nextModel, afterVariant: nextVariant });
            affected.push(name);
          }
        }
        let backupPath = null;
        let runtimeRefresh = null;
        if (changedNames.length > 0) {
          backupPath = await backupConfig(configPath);
          try {
            await writeConfigAtomic(configPath, config);
            const verifyRaw = await fsp.readFile(configPath, 'utf8');
            const verifyParsed = JSON.parse(verifyRaw);
            const verifyAgents = verifyParsed && typeof verifyParsed === 'object' ? verifyParsed.agent : null;
            if (!verifyAgents || typeof verifyAgents !== 'object') throw new Error('Verifikasi read-back gagal.');
            for (const ch of changedNames) {
              const v = verifyAgents[ch.name];
              const vModel = v && typeof v === 'object' ? normalizeModelString(v.model) : null;
              const vVariant = v && typeof v === 'object' && typeof v.variant === 'string' ? v.variant : '';
              if ((vModel || null) !== (ch.afterModel || null) || (vVariant || '') !== (ch.afterVariant || '')) throw new Error(`Verifikasi read-back gagal untuk ${ch.name}.`);
            }
          } catch (e) {
            try { if (backupPath) await writeConfigAtomic(configPath, JSON.parse(await fsp.readFile(backupPath, 'utf8'))); } catch (_) {}
            throw new HttpError(500, `Router ensure gagal dan rollback dicoba: ${redactSecrets(e && e.message ? e.message : String(e))}`);
          }
        }
        // Persist selection/config result BEFORE runtime refresh (mitigasi: sesi caller bisa terputus saat 4096 restart).
        state.router.selectedModel = selection.selected.model;
        state.router.selectedVariant = selection.selected.variant || '';
        state.router.status = 'ok';
        state.router.note = `Router failover/ensure memilih ${selection.selected.model}${selection.selected.variant ? ' ('+selection.selected.variant+')' : ''}.`;
        state.router.lastError = null;
        state.lastApply = { at: new Date().toISOString(), mode: 'router', ok: true, message: state.router.note, affected, model: selection.selected.model, variant: selection.selected.variant || '', runtimeRefresh: { ok: null, pending: changedNames.length > 0, note: changedNames.length > 0 ? 'Runtime refresh sedang/akan dijalankan (graceful). Jika sesi caller terputus karena reload backend yang sama, cek endpoint model-mode ini untuk hasil final.' : 'Tidak ada perubahan config; refresh tidak diperlukan.' } };
        await writeAgentModelModeStateAtomic(state);
        if (changedNames.length > 0) {
          try {
            runtimeRefresh = await Promise.race([
              refreshOpencodeAgentRuntime({ reason: 'agent-model-mode-router-ensure', maxWaitMs: 30000 }),
              new Promise((resolve) => setTimeout(() => resolve({ attempted: true, ok: false, note: 'Runtime refresh timeout (batas 30s) - config sudah tersimpan+terverifikasi; cek status runtime.', oldPid: null, newPid: null, healthAfter: null, timedOut: true }), 31000)),
            ]);
          } catch (e) {
            runtimeRefresh = { attempted: true, ok: false, note: `Runtime refresh error: ${redactSecrets(e && e.message ? e.message : String(e))}` };
          }
          // update state with final refresh result
          state.lastApply.runtimeRefresh = runtimeRefresh ? { ok: !!runtimeRefresh.ok, note: runtimeRefresh.note || null, oldPid: runtimeRefresh.oldPid || null, newPid: runtimeRefresh.newPid || null } : null;
          await writeAgentModelModeStateAtomic(state);
        }
        const savedState = state;
        send(res, 200, jsonBody({ ok: true, mode: 'router', message: state.router.note, changedCount: changedNames.length, affected, backupPath, runtimeRefresh, router: { selection: selection.selected, tried: selection.tried, probeCount: selection.probeCount, candidateCount: selection.candidateCount, lastValidatedAt: state.router.lastValidatedAt }, state: savedState }));
        return true;
      }

      const agentMatch = pathname.match(/^\/api\/ecosystem\/agents\/([^/]+)(?:\/(toggle))?$/);
      if (agentMatch) {
        const name = decodeURIComponent(agentMatch[1]);
        const action = agentMatch[2];
        if (method === 'PUT' && !action) {
          const body = await readJsonBody(req);
          const result = await saveAgent(name, body || {});
          const refreshed = await listAgents();
          send(res, 200, jsonBody({ ...result, list: { summary: refreshed.summary, source: refreshed.source } }));
          return true;
        }
        if (method === 'POST' && action === 'toggle') {
          const body = await readJsonBody(req);
          const result = await toggleAgent(name, body || {});
          const refreshed = await listAgents();
          send(res, 200, jsonBody({ ...result, list: { summary: refreshed.summary, source: refreshed.source } }));
          return true;
        }
        if (method === 'DELETE' && !action) {
          const result = await deleteAgent(name);
          const refreshed = await listAgents();
          send(res, 200, jsonBody({ ...result, list: { summary: refreshed.summary, source: refreshed.source } }));
          return true;
        }
        send(res, 405, jsonBody({ error: 'Method tidak didukung.' }));
        return true;
      }

      if (pathname === '/api/ecosystem/mcp/servers' && method === 'GET') {
        const result = await listServers();
        send(res, 200, jsonBody(result));
        return true;
      }

      const serverMatch = pathname.match(/^\/api\/ecosystem\/mcp\/servers\/([^/]+)(?:\/(toggle|test))?$/);
      if (serverMatch) {
        const name = decodeURIComponent(serverMatch[1]);
        const action = serverMatch[2];
        if (method === 'PUT' && !action) {
          const body = await readJsonBody(req);
          const result = await saveServerConfig(name, body?.config, Boolean(body?.createOnly));
          send(res, 200, jsonBody({ data: result.view, backupPath: result.backupPath }));
          return true;
        }
        if (method === 'DELETE' && !action) {
          await removeServerConfig(name);
          send(res, 204, '');
          return true;
        }
        if (method === 'POST' && action === 'toggle') {
          const body = await readJsonBody(req);
          if (typeof body?.enabled !== 'boolean') throw new HttpError(400, 'Field enabled harus boolean.');
          const result = await toggleServer(name, body.enabled);
          send(res, 200, jsonBody({ data: result.view, backupPath: result.backupPath }));
          return true;
        }
        if (method === 'POST' && action === 'test') {
          const body = await readJsonBody(req);
          const result = await testServer(name, body?.timeoutMs);
          send(res, 200, jsonBody({ data: result }));
          return true;
        }
        send(res, 405, jsonBody({ error: 'Method tidak didukung.' }));
        return true;
      }

      if (pathname === '/api/ecosystem/mcp/local/list' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await listLocalPluginDirectory(body?.path || '');
        send(res, 200, jsonBody({ data: result })); return true;
      }
      if (pathname === '/api/ecosystem/mcp/local/inspect' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await inspectLocalMcpSelection(body?.path);
        send(res, 200, jsonBody({ data: result })); return true;
      }
      if (pathname === '/api/ecosystem/mcp/local/register' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await registerLocalMcp(body?.path, { consent: body?.consent === true, replaceDuplicate: body?.replaceDuplicate === true });
        send(res, 200, jsonBody({ data: result })); return true;
      }
      if (pathname === '/api/ecosystem/mcp/install/search' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await searchPackages(body?.query ?? body?.source ?? '', { registry: body?.registry, limit: body?.limit });
        send(res, 200, jsonBody({ data: result }));
        return true;
      }

      if (pathname === '/api/ecosystem/mcp/install/inspect' && method === 'POST') {
        const body = await readJsonBody(req);
        const inspection = await inspectSource(body?.source);
        inspection.capabilityManifest = buildCapabilityManifest(inspection);
        send(res, 200, jsonBody({ data: inspection }));
        return true;
      }

      if (pathname === '/api/ecosystem/mcp/install' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await startInstall(body?.source, { fixtureFault: body?.fixtureFault });
        send(res, 200, jsonBody({ data: result }));
        return true;
      }

      if (pathname === '/api/ecosystem/mcp/install/repair' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await runStagingRepair({
          transactionId: body?.transactionId,
          installDir: body?.installDir,
          manifestPath: body?.manifestPath,
          configPath: body?.configPath,
          schemaPath: body?.schemaPath,
          schema: body?.schema,
          packageName: body?.packageName,
          errorClass: body?.errorClass,
          serverName: body?.serverName,
        });
        send(res, 200, jsonBody({ data: result }));
        return true;
      }

      const installMatch = pathname.match(/^\/api\/ecosystem\/mcp\/install\/([^/]+)(?:\/(cancel|configure))?$/);
      if (installMatch) {
        const id = decodeURIComponent(installMatch[1]);
        const action = installMatch[2];
        if (method === 'GET' && !action) {
          const job = jobs.get(id);
          if (!job) throw new HttpError(404, 'Job instalasi tidak ditemukan.');
          send(res, 200, jsonBody({ data: publicJob(job) }));
          return true;
        }
        if (method === 'POST' && action === 'configure') {
          const job = jobs.get(id);
          if (!job) throw new HttpError(404, 'Job instalasi tidak ditemukan.');
          if (job.status !== 'blocked' || !job.pendingInput || typeof job._inputResolve !== 'function') {
            throw new HttpError(409, 'Job tidak sedang menunggu input konfigurasi.');
          }
          const body = await readJsonBody(req);
          const values = body?.values && typeof body.values === 'object' ? body.values : body;
          const provided = {};
          for (const field of (job.pendingInput.required || [])) {
            const name = String(field.name || '').trim();
            if (!name) continue;
            const raw = values?.[name];
            if (raw === undefined || raw === null || String(raw).trim() === '') {
              throw new HttpError(400, `Input wajib belum diisi: ${name}`);
            }
            if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') {
              throw new HttpError(400, `Tipe input tidak valid: ${name}`);
            }
            provided[name] = String(raw);
          }
          // do not log values
          job.providedInputs = provided;
          job.pendingInput = { ...job.pendingInput, status: 'PROVIDED' };
          log(job, 'info', `Input konfigurasi diterima (${Object.keys(provided).length} field). Melanjutkan transaksi yang sama.`);
          const resolve = job._inputResolve;
          job._inputResolve = null; job._inputReject = null;
          if (job._inputTimeout) { try { clearTimeout(job._inputTimeout); } catch {} job._inputTimeout = null; }
          resolve(true);
          send(res, 200, jsonBody({ data: publicJob(job) }));
          return true;
        }
        if (method === 'POST' && action === 'cancel') {
          const job = jobs.get(id);
          if (!job) throw new HttpError(404, 'Job instalasi tidak ditemukan.');
          cancelJob(job);
          send(res, 200, jsonBody({ data: publicJob(job) }));
          return true;
        }
        if (method === 'DELETE' && !action) {
          await cleanupJob(id);
          send(res, 204, '');
          return true;
        }
        send(res, 405, jsonBody({ error: 'Method tidak didukung.' }));
        return true;
      }

      /* ============================================================
       * Plugin routes (/api/ecosystem/plugins/*)
       * ============================================================ */
      if (url.pathname === '/api/ecosystem/plugins' && method === 'GET') {
        const result = await listPlugins();
        send(res, 200, jsonBody(result));
        return true;
      }

      /* ============================================================
       * Fase 2 — Plugin install routes (/api/ecosystem/plugins/install/*)
       * ============================================================ */
      if (pathname === '/api/ecosystem/plugins/install/inspect' && method === 'POST') {
        const body = await readJsonBody(req);
        const inspection = await inspectPluginSource(body?.source);
        send(res, 200, jsonBody({ data: inspection }));
        return true;
      }

      if (pathname === '/api/ecosystem/plugins/local/list' && method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const result = await listLocalPluginDirectory(body?.path || '');
        send(res, 200, jsonBody({ data: result }));
        return true;
      }

      if (pathname === '/api/ecosystem/plugins/local/inspect' && method === 'POST') {
        const body = await readJsonBody(req);
        const inspection = await inspectLocalPluginSelection(body?.path);
        send(res, 200, jsonBody({ data: inspection }));
        return true;
      }

      if (pathname === '/api/ecosystem/plugins/local/register' && method === 'POST') {
        const body = await readJsonBody(req);
        const result = await startLocalPluginRegister(body?.path, { consent: body?.consent === true, replaceDuplicate: body?.replaceDuplicate === true });
        send(res, 200, jsonBody({ data: result }));
        return true;
      }

      if (pathname === '/api/ecosystem/plugins/discover' && method === 'POST') {
        const body = await readJsonBody(req);
        const rawQuery = body?.query ?? '';
        const result = await discoverPlugins(rawQuery, {
          limit: body?.limit,
          sources: body?.sources,
          filters: body?.filters,
        });
        send(res, 200, jsonBody({ data: result }));
        return true;
      }

      if (pathname === '/api/ecosystem/plugins/install/search' && method === 'POST') {
        const body = await readJsonBody(req);
        const rawQuery = body?.query ?? '';
        const result = await searchPackages(rawQuery, { registry: body?.registry, limit: body?.limit });

        // Evidence-based suggestion: if query is close to an installed/registered plugin name, suggest it.
        // (No fabricated metadata; only names already present in config/installed metadata.)
        try {
          const qNorm = String(normalizeSearchQuery(rawQuery).cleaned || rawQuery || '').trim().toLowerCase();
          if (qNorm) {
            const doc = await getActiveConfigDoc().catch(() => null);
            const cfg = doc ? await readConfigFile(assertConfigPath(doc.path)).catch(() => null) : null;
            const arr = Array.isArray(cfg?.plugins) ? cfg.plugins : [];
            const metas = await scanPluginInstallMetas().catch(() => []);
            const candidates = [];
            for (const p of arr) { if (p?.name) candidates.push(String(p.name)); }
            for (const m of metas) { if (m?.meta?.package) candidates.push(String(m.meta.package)); if (m?.meta?.name) candidates.push(String(m.meta.name)); }
            const uniq = [...new Set(candidates.map(s => String(s).trim()).filter(Boolean))];
            const scoreName = (a,b) => {
              const A=String(a||'').toLowerCase(); const B=String(b||'').toLowerCase();
              if (!A||!B) return 0;
              if (A===B) return 1;
              if (A.includes(B) || B.includes(A)) return 0.92;
              // simple levenshtein similarity
              const m=A.length,n=B.length; const dp=Array.from({length:m+1},()=>Array(n+1).fill(0));
              for(let i=0;i<=m;i++)dp[i][0]=i; for(let j=0;j<=n;j++)dp[0][j]=j;
              for(let i=1;i<=m;i++) for(let j=1;j<=n;j++){const cost=A[i-1]===B[j-1]?0:1; dp[i][j]=Math.min(dp[i-1][j]+1,dp[i][j-1]+1,dp[i-1][j-1]+cost);} 
              const dist=dp[m][n]; return 1 - dist/Math.max(m,n);
            };
            let best = null; let bestScore = 0;
            for (const c of uniq) {
              const s = scoreName(qNorm, c);
              // also compare against unscoped name tail
              const tail = c.includes('/') ? c.split('/').pop() : c;
              const s2 = scoreName(qNorm, String(tail||'').toLowerCase());
              const sc = Math.max(s, s2);
              if (sc > bestScore) { bestScore = sc; best = c; }
            }
            if (best && bestScore >= 0.72 && !result.suggestion) {
              result.suggestion = best;
              result.suggestionReason = `Koreksi/saran berbasis kemiripan nama plugin terpasang/terdaftar (score=${bestScore.toFixed(2)}).`;
              result.suggestionEvidence = 'config/installed metadata';
            }
          }
        } catch (_) { /* non-fatal */ }

        send(res, 200, jsonBody({ data: result }));
        return true;
      }

      if (pathname === '/api/ecosystem/plugins/install' && method === 'POST') {
        const body = await readJsonBody(req);
        const idem = (typeof body?.idempotencyKey === 'string' && body.idempotencyKey.trim())
          ? body.idempotencyKey.trim()
          : (typeof req.headers['x-idempotency-key'] === 'string' ? String(req.headers['x-idempotency-key']).trim() : '');
        const result = await startPluginInstall(body?.source, {
          idempotencyKey: idem || null,
          overrideIncompatible: body?.overrideIncompatible === true,
          confirmRisk: body?.confirmRisk === true,
          replaceDuplicate: body?.replaceDuplicate === true,
          autoRegister: body?.autoRegister !== false,
        });
        send(res, 200, jsonBody({ data: result }));
        return true;
      }

      const pluginInstallMatch = pathname.match(/^\/api\/ecosystem\/plugins\/install\/([^/]+)(?:\/(cancel|configure))?$/);
      if (pluginInstallMatch) {
        const id = decodeURIComponent(pluginInstallMatch[1]);
        const action = pluginInstallMatch[2];
        if (method === 'GET' && !action) {
          const job = pluginJobs.get(id);
          if (!job) throw new HttpError(404, 'Job instalasi plugin tidak ditemukan.');
          send(res, 200, jsonBody({ data: publicPluginJob(job) }));
          return true;
        }
        if (method === 'POST' && action === 'cancel') {
          const job = await cancelPluginInstall(id);
          send(res, 200, jsonBody({ data: job }));
          return true;
        }
        if (method === 'DELETE' && !action) {
          await cleanupPluginInstall(id);
          send(res, 204, '');
          return true;
        }
        send(res, 405, jsonBody({ error: 'Method tidak didukung.' }));
        return true;
      }

      const pluginApiSetupMatch = pathname.match(/^\/api\/ecosystem\/plugins\/([^/]+)\/api-setup\/validate$/);
      if (pluginApiSetupMatch && method === 'POST') {
        const name = decodeURIComponent(pluginApiSetupMatch[1]);
        const body = await readJsonBody(req).catch(() => ({}));
        const schema = Array.isArray(body?.schema) ? body.schema : null;
        // derive schema from installed metadata/envHints if not provided
        let effectiveSchema = schema;
        let source = 'body';
        if (!effectiveSchema) {
          source = 'metadata';
          try {
            const metas = await scanPluginInstallMetas();
            const norm = normalizePluginPackageName(name);
            const meta = metas.map(m=>m.meta).find(m => normalizePluginPackageName(m?.package) === norm || normalizePluginPackageName(m?.name) === norm);
            const envHints = Array.isArray(meta?.envHints) ? meta.envHints : [];
            effectiveSchema = buildPluginApiSetupSchema({ envHints, homepage: meta?.homepage || '', repository: meta?.repository || '', packageName: meta?.package || name }, null).schema;
          } catch {
            effectiveSchema = [];
          }
        }
        const values = (body?.values && typeof body.values === 'object' && !Array.isArray(body.values)) ? body.values : null;
        // if values not supplied, check config options for presence (masked, no secret readback)
        let configValues = {};
        try {
          const doc = await getActiveConfigDoc();
          const cfg = await readConfigFile(assertConfigPath(doc.path));
          const arr = Array.isArray(cfg?.plugins) ? cfg.plugins : [];
          const found = arr.find(p => p && typeof p === 'object' && String(p.name) === String(name));
          if (found && found.options && typeof found.options === 'object') configValues = found.options;
        } catch {}

        const missing = [];
        const invalid = [];
        for (const f of (effectiveSchema || [])) {
          const fname = String(f?.name || '').trim();
          if (!fname) continue;
          const hasInValues = values ? Object.prototype.hasOwnProperty.call(values, fname) && String(values[fname] ?? '').trim() !== '' : null;
          const hasInConfig = Object.prototype.hasOwnProperty.call(configValues, fname) && String(configValues[fname] ?? '').trim() !== '';
          const present = values ? hasInValues : hasInConfig;
          const rawVal = values ? String(values[fname] ?? '') : (hasInConfig ? String(configValues[fname] ?? '') : '');
          if (!present) { missing.push(fname); continue; }
          // format-only validation (no external calls)
          if (f?.validation?.kind === 'url' && rawVal) {
            try { const u = new URL(rawVal); if (!/^https?:$/.test(u.protocol)) invalid.push({ name: fname, reason: 'URL harus http/https' }); } catch { invalid.push({ name: fname, reason: 'Format URL tidak valid' }); }
          }
          if (f?.validation?.kind === 'port' && rawVal) {
            const n = Number(rawVal); if (!Number.isInteger(n) || n < 1 || n > 65535) invalid.push({ name: fname, reason: 'Port harus integer 1-65535' });
          }
          if (f?.type === 'number' && rawVal && !Number.isFinite(Number(rawVal))) {
            invalid.push({ name: fname, reason: 'Harus angka' });
          }
        }

        const total = (effectiveSchema || []).length;
        let status = 'unknown';
        if (total === 0) status = 'not-required';
        else if (missing.length > 0) status = 'missing';
        else if (invalid.length > 0) status = 'invalid';
        else status = 'configured';

        send(res, 200, jsonBody({ data: {
          ok: status === 'configured' || status === 'not-required',
          status,
          missing,
          invalid,
          checkedCount: total,
          source,
          note: total === 0
            ? 'Plugin tidak mendeklarasikan kebutuhan API setup.'
            : 'Validasi ini hanya cek format/ketersediaan field lokal. Tidak ada panggilan kredensial eksternal. Status koneksi/runtime tetap UNKNOWN tanpa bukti runtime.',
        }}));
        return true;
      }

      const pluginMatch = pathname.match(/^\/api\/ecosystem\/plugins\/([^/]+)(?:\/(toggle|test|update))?$/);
      if (pluginMatch) {
        const name = decodeURIComponent(pluginMatch[1]);
        const action = pluginMatch[2];
        if (method === 'PUT' && !action) {
          const body = await readJsonBody(req);
          const result = await savePluginConfig(name, body?.config, Boolean(body?.createOnly));
          send(res, 200, jsonBody({ data: result.view, backupPath: result.backupPath, existed: result.existed }));
          return true;
        }
        if (method === 'DELETE' && !action) {
          // Default: clean owned install dirs too (zero-manual). Only dirs with valid ownership proof are removed.
          const removeFilesParam = url.searchParams.get('removeFiles');
          const removeFiles = removeFilesParam === null ? true : (removeFilesParam === '1' || removeFilesParam === 'true');
          const result = await uninstallPlugin(name, { removeFiles });
          send(res, 200, jsonBody({ data: result }));
          return true;
        }
        if (method === 'POST' && action === 'toggle') {
          const body = await readJsonBody(req);
          if (typeof body?.enabled !== 'boolean') throw new HttpError(400, 'Field enabled harus boolean.');
          const result = await togglePlugin(name, body.enabled);
          send(res, 200, jsonBody({ data: result.view, backupPath: result.backupPath }));
          return true;
        }
        if (method === 'POST' && action === 'update') {
          // update inspect/apply minimal
          const body = await readJsonBody(req).catch(() => ({}));
          const inspectOnly = body?.inspectOnly === true || url.searchParams.get('inspect') === '1';
          if (inspectOnly) {
            const result = await inspectPluginUpdate(name);
            send(res, 200, jsonBody({ data: result }));
            return true;
          }
          const result = await applyPluginUpdate(name, body || {});
          send(res, 200, jsonBody({ data: result }));
          return true;
        }
        send(res, 405, jsonBody({ error: 'Method tidak didukung.' }));
        return true;
      }

      if (pathname.startsWith('/api/ecosystem/plugins/verify/') && method === 'GET') {
        return handleVerifyPluginInstall(req, res);
      }

      send(res, 404, jsonBody({ error: 'Endpoint MCP manager tidak ditemukan.' }));
      return true;
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = redactSecrets(error && error.message ? error.message : error);
      console.error('[MCP]', message);
      try {
        send(res, status, jsonBody({ error: message }));
      } catch {}
      return true;
    }
  }

  /* ============================================================
   * Verifikasi metadata plugin terinstall
   * ============================================================ */

  async function handleVerifyPluginInstall(req, res) {
    try {
      const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const verifyMatch = pathname.match(/^\/api\/ecosystem\/plugins\/verify\/(.+)$/);
      if (!verifyMatch) {
        send(res, 404, jsonBody({ error: 'Endpoint verifikasi plugin tidak ditemukan.' }));
        return true;
      }
      const name = decodeURIComponent(verifyMatch[1].replace(/\/$/, ''));
      // find config entry for context (if any)
      let config = { name, enabled: true };
      try {
        const doc = await getActiveConfigDoc();
        const cfg = await readConfigFile(assertConfigPath(doc.path));
        const arr = Array.isArray(cfg?.plugins) ? cfg.plugins : [];
        const found = arr.find(p => p && typeof p === 'object' && String(p.name) === name);
        if (found) config = found;
      } catch {}

      // Single isolated load-test (force refresh) — no duplicate import.
      const probe = url.searchParams.get('probe') === '1' || url.searchParams.get('functional') === '1';
      const layered = await buildLayeredPluginStatus(name, config, { loadTest: true, forceRefreshLoadTest: true, probeFunctional: probe });
      const loadTest = layered.isolatedLoad || { attempted: false, ok: false, error: null };

      const detailParts = [];
      detailParts.push(`installed=${layered.installed.state}; registered=${layered.registered.state}; loaded=${layered.loaded.state}; healthy=${layered.healthy.state}; callable=${layered.callable.state}`);
      if (loadTest.attempted) detailParts.push(loadTest.ok ? `Isolated Node import: OK (bukan bukti runtime OpenCode memuat plugin).${loadTest.cached ? ' [cache]' : ''}` : `Isolated Node import: GAGAL (${loadTest.error})${loadTest.cached ? ' [cache]' : ''}`);
      else detailParts.push('Isolated Node import: tidak dijalankan (entrypoint/metadata tidak ada).');
      if (loadTest.exportShape) detailParts.push(`Export shape: default=${loadTest.exportShape.defaultType} keys=${(loadTest.exportShape.keys||[]).slice(0,6).join(',')}`);
      if (probe) detailParts.push(`Functional probe: ${loadTest.functional?.attempted ? (loadTest.functional.ok ? 'PASS' : `FAIL (${loadTest.functional.error})`) : 'NOT_ATTEMPTED'}`);
      detailParts.push('Runtime OpenCode load/health/callable: UNKNOWN (tidak ada API runtime).');

      const detail = detailParts.join(' ');

      // valid is strict: only when isolated load-test passed and no incompatible/error overall state.
      const isIncompatible = layered.overallState === 'incompatible' || layered.overallState === 'error' || layered.installed?.state === 'error';
      const valid = !!(loadTest.attempted && loadTest.ok && !isIncompatible && layered.registered?.state === 'yes');

      const layeredStatusObj = {
        status: layered.status,
        detail,
        entrypoint: layered.install?.entrypoint || null,
        installedVersion: layered.install?.installedVersion || null,
        latestVersion: layered.install?.latestVersion || null,
        installDir: layered.install?.installDir || null,
        metadata: layered.install?.metadata || null,
        canonicalId: layered.canonicalId,
        enabled: layered.enabled,
        overallState: layered.overallState,
        overallGateStatus: layered.overallGateStatus,
        operational: layered.operational === true,
        gates: layered.gates || null,
        installed: layered.installed,
        registered: layered.registered,
        loaded: layered.loaded,
        healthy: layered.healthy,
        callable: layered.callable,
        evidenceSummary: layered.evidenceSummary,
        duplicateInstallDirs: layered.install?.duplicateInstallDirs || [],
        backupInstallDirs: layered.install?.backupInstallDirs || [],
        isolatedLoad: layered.isolatedLoad || loadTest,
      };

      send(res, 200, jsonBody({
        data: {
          name,
          valid,
          // keep legacy string for old consumers
          statusText: layered.overallState,
          // canonical layered object (same shape as list item.status)
          status: layeredStatusObj,
          overallState: layered.overallState,
          overallGateStatus: layered.overallGateStatus,
          operational: layered.operational === true,
          gates: layered.gates || null,
          detail,
          metadata: layered.install?.metadata || null,
          entrypoint: layered.install?.entrypoint || null,
          entrypointExists: !!(layered.install?.entrypoint && await fsp.access(layered.install.entrypoint.endsWith('.ts') ? layered.install.entrypoint.replace(/\.ts$/,'.js') : layered.install.entrypoint).then(()=>true).catch(()=>false)),
          installDir: layered.install?.installDir || null,
          installedVersion: layered.install?.installedVersion || null,
          latestVersion: layered.install?.latestVersion || null,
          registeredAsMcpServer: false,
          mcpTest: null,
          resources: null,
          canonicalId: layered.canonicalId,
          enabled: layered.enabled,
          installed: layered.installed,
          registered: layered.registered,
          loaded: layered.loaded,
          healthy: layered.healthy,
          callable: layered.callable,
          evidenceSummary: layered.evidenceSummary,
          loadTest,
          isolatedLoad: layered.isolatedLoad || loadTest,
        }
      }));
      return true;
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = redactSecrets(error && error.message ? error.message : error);
      console.error('[MCP verify]', message);
      try {
        send(res, status, jsonBody({ error: message }));
      } catch {}
      return true;
    }
  }

  /* ============================================================
   * Fase 2 — Universal Plugin Installer (mirror MCP installer)
   * ============================================================ */


  /* ============================================================
   * Plugin v1.2 helpers (additive, scoped to plugin installer)
   * ============================================================ */
  const PLUGIN_MUTATION_LOCK_PATH = path.join(BACKUP_ROOT, 'plugin-mutation.lock');
  const PLUGIN_TX_DIR = path.join(PLUGIN_INSTALL_ROOT, '.transactions');
  const PLUGIN_STAGING_DIR = path.join(PLUGIN_INSTALL_ROOT, '.staging');

  function nowIso() { return new Date().toISOString(); }

  function normalizePluginPackageName(name) {
    return String(name || '').trim().replace(/^npm:/i, '').replace(/\/+$/,'').toLowerCase();
  }

  function canonicalPluginId(sourceType, spec, pkgName) {
    const st = String(sourceType || '').toLowerCase();
    const npmName = normalizePluginPackageName(pkgName || spec);
    const npmLike = !!npmName && (/^@[^/\s]+\/[^/\s]+$/.test(npmName) || /^[a-z0-9._-]+$/.test(npmName));
    // Rule: npm source => npm:<name> everywhere. git: only for real git source with no npm package identity.
    if (st === 'npm' || st === 'pypi') {
      return npmName ? `npm:${npmName}` : null;
    }
    if (st === 'git' || st === 'github' || st === 'gitlab') {
      // Prefer stable npm identity when package name is an npm package (same plugin across endpoints).
      if (npmLike && npmName) return `npm:${npmName}`;
      const raw = String(spec || pkgName || '').trim();
      const m = raw.match(/github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:[?#].*)?$/i) || raw.match(/^([^/\s]+)\/([^/\s]+)$/);
      if (m) return `git:github.com/${m[1].toLowerCase()}/${m[2].toLowerCase().replace(/\.git$/,'')}`;
      return raw ? `git:${raw.toLowerCase()}` : null;
    }
    if (st === 'local') {
      try {
        const rp = path.resolve(String(spec || pkgName || ''));
        const hash = crypto.createHash('sha256').update(rp).digest('hex').slice(0, 16);
        return `local:${hash}`;
      } catch { return null; }
    }
    return npmName ? `${st || 'unknown'}:${npmName}` : null;
  }

  async function readPluginMetadataFromDir(dirName) {
    const metaPath = path.join(PLUGIN_INSTALL_ROOT, dirName, '.oc-plugin-install.json');
    try {
      const raw = await fsp.readFile(metaPath, 'utf8');
      const meta = JSON.parse(raw);
      return { meta, metaPath, dirName };
    } catch { return null; }
  }

  async function scanPluginInstallMetas() {
    const out = [];
    try {
      const dirs = await fsp.readdir(PLUGIN_INSTALL_ROOT, { withFileTypes: true }).catch(() => []);
      for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const item = await readPluginMetadataFromDir(d.name);
        if (item) out.push(item);
      }
    } catch {}
    return out;
  }

  function pluginLayer(state, evidence, source, extra = {}) {
    return { state, evidence: redactSecrets(String(evidence || '')), source, timestamp: nowIso(), ...extra };
  }

  async function fetchPluginRuntimeEvidence(opts = {}) {
    const timeoutMs = Math.max(1000, Math.min(8000, Number(opts.timeoutMs) || 5000));
    const checkedAt = nowIso();
    const directory = typeof opts.directory === 'string' && opts.directory.trim() ? path.resolve(opts.directory.trim()) : null;
    const q = directory ? `?location%5Bdirectory%5D=${encodeURIComponent(directory)}` : '';
    const source = `GET /api/plugin${q ? ' (location-aware, read-only)' : ' (default location, read-only)'}`;
    try {
      const data = await backendFetch(`/api/plugin${q}`, {}, timeoutMs);
      const list = Array.isArray(data)
        ? data
        : (Array.isArray(data?.data) ? data.data : (Array.isArray(data?.plugins) ? data.plugins : null));
      const responseLocation = (data && typeof data === 'object' && !Array.isArray(data) && data.location && typeof data.location === 'object')
        ? { directory: data.location.directory || null, project: data.location.project || null }
        : null;
      if (!Array.isArray(list)) {
        return { ok: false, checkedAt, source, state: 'unknown', error: 'Respons /api/plugin bukan array Plugin.Info[].', items: [], directory, responseLocation };
      }
      const items = list.map((p) => {
        const obj = (p && typeof p === 'object' && !Array.isArray(p)) ? p : {};
        const st = (obj.state && typeof obj.state === 'object' && !Array.isArray(obj.state)) ? obj.state : {};
        const src = typeof obj.source === 'string'
          ? obj.source
          : (obj.source && typeof obj.source === 'object' ? JSON.stringify(obj.source) : null);
        return {
          id: typeof obj.id === 'string' ? obj.id : (typeof obj.name === 'string' ? obj.name : null),
          source: src ? redactSecrets(String(src)) : null,
          features: (obj.features && typeof obj.features === 'object' && !Array.isArray(obj.features)) ? obj.features : null,
          stateStatus: typeof st.status === 'string' ? st.status : (typeof obj.status === 'string' ? obj.status : null),
          stateError: st.error ? redactSecrets(String(st.error)) : null,
          stateRef: st.ref ? String(st.ref) : null,
          rawName: typeof obj.name === 'string' ? obj.name : null,
        };
      });
      return { ok: true, checkedAt, source, state: 'ok', items, directory, responseLocation };
    } catch (e) {
      const status = (e instanceof HttpError) ? e.status : null;
      const msg = redactSecrets(e instanceof Error ? e.message : String(e));
      return { ok: false, checkedAt, source, state: 'unknown', httpStatus: status, error: msg, items: [], directory, responseLocation: null };
    }
  }

  function matchRuntimePluginEntry(runtimeEvidence, { name, config, metadata, canonicalId }) {
    const items = Array.isArray(runtimeEvidence?.items) ? runtimeEvidence.items : [];
    if (!items.length) return { matched: false, entry: null, reason: 'runtime list kosong/tidak ada entry' };
    const norm = (v) => normalizePluginPackageName(v || '').toLowerCase();
    const isPathLike = (v) => {
      const s = typeof v === 'string' ? v.trim() : '';
      return !!s && (path.isAbsolute(s) || s.startsWith('file://') || s.startsWith('./') || s.startsWith('../'));
    };
    const nameNorm = norm(name);
    const configPkgIdentity = (!isPathLike(config?.package) && config?.package) ? config.package : '';
    const pkgNorm = norm(metadata?.package || configPkgIdentity || name);
    const candidates = [nameNorm, pkgNorm].filter(Boolean);
    const genericHints = new Set(['npm', 'git', 'github', 'gitlab', 'local', 'config', 'installer', 'unknown', 'file', 'url', '']);
    const srcHintRaw = String(metadata?.source || config?.source || '').trim().toLowerCase();
    const srcHint = genericHints.has(srcHintRaw) ? '' : srcHintRaw;
    const canonicalHint = norm(String(canonicalId || '').replace(/^npm:/, '').replace(/^git:/, ''));
    const configPathHint = isPathLike(config?.package) ? String(config.package).trim().toLowerCase() : '';

    let best = null;
    for (const item of items) {
      const idNorm = norm(item?.id || item?.rawName || '');
      const srcStr = String(item?.source || '').toLowerCase();
      let score = 0;
      const reasons = [];
      if (idNorm && candidates.includes(idNorm)) { score += 100; reasons.push(`id==${idNorm}`); }
      if (pkgNorm && idNorm && (idNorm === pkgNorm || idNorm.endsWith('/' + pkgNorm) || pkgNorm.endsWith('/' + idNorm))) { score += 80; reasons.push('id~package'); }
      if (pkgNorm && srcStr && pkgNorm.length > 2 && srcStr.includes(pkgNorm)) { score += 60; reasons.push('source~package'); }
      if (nameNorm && srcStr && nameNorm.length > 2 && srcStr.includes(nameNorm)) { score += 40; reasons.push('source~name'); }
      if (configPathHint && srcStr && srcStr.includes(configPathHint)) { score += 90; reasons.push('source~config.package.path'); }
      if (srcHint && srcStr && srcHint.length > 2 && (srcStr === srcHint || srcStr.includes(srcHint) || srcHint.includes(srcStr))) { score += 30; reasons.push('source~metadata'); }
      // canonicalId is our derived value; try soft match against id/source string (avoid generic)
      if (canonicalHint && canonicalHint.length > 2 && !genericHints.has(canonicalHint) && srcStr && srcStr.includes(canonicalHint)) { score += 20; reasons.push('source~canonical'); }
      if (canonicalHint && canonicalHint.length > 2 && !genericHints.has(canonicalHint) && idNorm && (idNorm === canonicalHint || idNorm.includes(canonicalHint))) { score += 25; reasons.push('id~canonical'); }
      if (score > 0 && (!best || score > best.score)) best = { item, score, reason: reasons.join(',') };
    }
    if (!best) return { matched: false, entry: null, reason: 'tidak ada entry runtime yang cocok canonicalId/source/name' };
    return { matched: true, entry: best.item, reason: best.reason, score: best.score };
  }

  // Isolated load-test cache (in-memory, honest). Keyed by name+entrypoint+file fingerprint.
  // Cache miss may run isolated node import once; subsequent calls reuse cached evidence until TTL/fingerprint changes.
  const PLUGIN_LOADTEST_CACHE_TTL_MS = 5 * 60 * 1000;
  const pluginLoadTestCache = new Map();
  function pluginLoadTestCacheKey(name, jsCandidate, fingerprint) {
    return `${normalizePluginPackageName(name)}::${String(jsCandidate||'')}::${String(fingerprint||'')}`;
  }
  function getPluginLoadTestCache(key) {
    const v = pluginLoadTestCache.get(key);
    if (!v) return null;
    if ((Date.now() - v.atMs) > PLUGIN_LOADTEST_CACHE_TTL_MS) { pluginLoadTestCache.delete(key); return null; }
    return v;
  }
  function setPluginLoadTestCache(key, value) {
    pluginLoadTestCache.set(key, { ...value, atMs: Date.now() });
  }
  async function pluginEntrypointFingerprint(jsCandidate) {
    try {
      const st = await fsp.stat(jsCandidate);
      // cheap+honest fingerprint: size+mtime. (No full-file hash to avoid extra IO on every list.)
      return `sz:${st.size}:mt:${Math.floor(st.mtimeMs)}`;
    } catch {
      return 'missing';
    }
  }

  async function buildLayeredPluginStatus(name, config, opts = {}) {
    const masked = maskPluginConfig(config || {});
    const enabled = config?.enabled !== false;
    const metas = await scanPluginInstallMetas();
    const normName = normalizePluginPackageName(name);
    const matchesAll = metas.filter(m => {
      const p = normalizePluginPackageName(m.meta?.package);
      const n = normalizePluginPackageName(m.meta?.name);
      return p === normName || n === normName;
    });
    const isBackupDirName = (dirName) => /\.bak(\.|$)/i.test(String(dirName || '')) || /\.migration-/i.test(String(dirName || ''));
    const matches = matchesAll.filter(m => !isBackupDirName(m.dirName));
    const backupMatches = matchesAll.filter(m => isBackupDirName(m.dirName));
    const metadata = matches[0]?.meta || matchesAll[0]?.meta || null;
    const installDir = metadata?.installDir || (matches[0] ? path.join(PLUGIN_INSTALL_ROOT, matches[0].dirName) : (matchesAll[0] ? path.join(PLUGIN_INSTALL_ROOT, matchesAll[0].dirName) : null));
    const entrypoint = metadata?.entrypoint || null;
    const installedVersion = metadata?.version || null;
    const latestVersion = metadata?.latestVersion || null;
    const canonicalId = canonicalPluginId(metadata?.sourceType || 'npm', metadata?.source || metadata?.package || name, metadata?.package || name);

    // check duplicate installs (active only; backups reported separately)
    const duplicateInstallDirs = matches.map(m => path.join(PLUGIN_INSTALL_ROOT, m.dirName));
    const backupInstallDirs = backupMatches.map(m => path.join(PLUGIN_INSTALL_ROOT, m.dirName));

    // installed
    let installed;
    if (metadata && installDir) {
      const dirExists = await fsp.access(installDir).then(() => true).catch(() => false);
      const metaOk = !!(metadata.package && metadata.version && metadata.installDir);
      if (dirExists && metaOk) {
        installed = pluginLayer('yes', `Metadata ditemukan (${path.basename(installDir)}/.oc-plugin-install.json)`, 'filesystem metadata');
      } else {
        installed = pluginLayer('error', 'Metadata ada tetapi direktori/field instalasi tidak lengkap', 'filesystem metadata');
      }
    } else {
      installed = pluginLayer('no', 'Tidak ada metadata instalasi yang cocok di PLUGIN_INSTALL_ROOT', 'filesystem scan');
    }

    // registered
    let registered;
    try {
      const doc = await getActiveConfigDoc();
      const cfg = await readConfigFile(assertConfigPath(doc.path));
      const arr = Array.isArray(cfg?.plugins) ? cfg.plugins : [];
      const found = arr.some(p => p && typeof p === 'object' && String(p.name) === String(name));
      registered = found
        ? pluginLayer('yes', 'Entri ditemukan di opencode.json plugins[] (read-back config)', 'opencode.json read-back')
        : pluginLayer('no', 'Entri tidak ditemukan di opencode.json plugins[]', 'opencode.json read-back');
    } catch (e) {
      registered = pluginLayer('error', `Gagal membaca config: ${e instanceof Error ? e.message : e}`, 'opencode.json read-back');
    }

    // load/health/callable: prefer read-only runtime evidence from GET /api/plugin (backend proxy).
    // Location-aware: try default location and explicit directory candidates (bounded) because supervisor is per-location.
    // Never fabricate. G/H runtime remain unknown unless there is real runtime callable/functional evidence.
    let loadState = pluginLayer('unknown', 'Belum ada bukti runtime loader OpenCode untuk plugin ini. Tidak di-claim loaded.', 'no OpenCode runtime loader API evidence');
    let healthy = pluginLayer('unknown', 'Health runtime belum bisa diverifikasi (tidak ada bukti load/runtime health API).', 'no OpenCode runtime health API evidence');
    let callable = pluginLayer('unknown', 'Callability runtime belum bisa diverifikasi.', 'no OpenCode runtime call API evidence');
    let runtimeEvidence = opts.runtimeEvidence || null;
    let runtimeEvidences = Array.isArray(opts.runtimeEvidences) ? opts.runtimeEvidences : null;
    let runtimeMatch = null;
    let runtimeAgg = { warning: null, allMatchesCount: 0, failedMatchesCount: 0 };
    const wantRuntimeCheck = opts.runtimeCheck !== false;
    if (!runtimeEvidences && !runtimeEvidence && wantRuntimeCheck) {
      runtimeEvidences = await fetchPluginRuntimeEvidenceForCandidates({ timeoutMs: opts.runtimeTimeoutMs || 4000, directories: opts.runtimeDirectories });
    }
    if (!runtimeEvidence && runtimeEvidences) {
      const picked = pickRuntimeEvidenceForPlugin(runtimeEvidences, { name, config, metadata, canonicalId });
      runtimeEvidence = picked.evidence;
      runtimeMatch = picked.matched ? picked.match : null;
      runtimeAgg = {
        warning: picked.warning || null,
        allMatchesCount: Array.isArray(picked.allMatches) ? picked.allMatches.length : 0,
        failedMatchesCount: Array.isArray(picked.failedMatches) ? picked.failedMatches.length : 0,
      };
      if (runtimeMatch && runtimeAgg.warning) runtimeMatch.warning = runtimeAgg.warning;
    }
    if (runtimeEvidence) {
      const checkedAt = runtimeEvidence.checkedAt || nowIso();
      const src = runtimeEvidence.source || 'GET /api/plugin (backend proxy, read-only)';
      const loc = runtimeEvidence.directory || runtimeEvidence.responseLocation?.directory || 'default';
      if (!runtimeEvidence.ok) {
        const reason = runtimeEvidence.httpStatus ? `HTTP ${runtimeEvidence.httpStatus}` : 'unavailable';
        const detail = `Runtime evidence unavailable (${reason}) lokasi=${loc}: ${runtimeEvidence.error || 'unknown error'}. E/F tetap UNKNOWN (bukan PASS).`;
        loadState = pluginLayer('unknown', detail, src, { checkedAt, httpStatus: runtimeEvidence.httpStatus || null, runtimeState: 'unavailable', location: loc });
        healthy = pluginLayer('unknown', detail, src, { checkedAt, httpStatus: runtimeEvidence.httpStatus || null, runtimeState: 'unavailable', location: loc });
      } else {
        if (!runtimeMatch) runtimeMatch = matchRuntimePluginEntry(runtimeEvidence, { name, config, metadata, canonicalId });
        if (runtimeMatch.matched && runtimeMatch.entry) {
          const entry = runtimeMatch.entry;
          const st = String(entry.stateStatus || '').toLowerCase();
          const stateLabel = entry.stateStatus || 'present';
          const base = `Runtime entry cocok (${runtimeMatch.reason}); id=${entry.id || 'n/a'}; state=${stateLabel}; location=${loc}${entry.stateRef ? `; ref=${entry.stateRef}` : ''}.`;
          const aggWarn = (runtimeAgg && runtimeAgg.warning) ? ` WARNING: ${runtimeAgg.warning}` : ((runtimeMatch && runtimeMatch.warning) ? ` WARNING: ${runtimeMatch.warning}` : '');
          const aggMeta = { checkedAt, runtimeState: stateLabel, runtimeEntry: entry, matchReason: runtimeMatch.reason, location: loc, allMatchesCount: Number(runtimeAgg?.allMatchesCount || 0) || (runtimeMatch ? 1 : 0), failedMatchesCount: Number(runtimeAgg?.failedMatchesCount || 0), duplicateWarning: runtimeAgg?.warning || runtimeMatch?.warning || null };
          if (st === 'active' || st === 'loaded' || st === 'running' || st === 'ok' || st === 'ready') {
            loadState = pluginLayer('yes', `E PASS runtime: ${base}${aggWarn}`, src, aggMeta);
            healthy = pluginLayer('yes', `F PASS runtime: ${base}${aggWarn}`, src, aggMeta);
          } else if (st === 'failed' || st === 'error' || st === 'disabled') {
            const err = entry.stateError ? ` error=${entry.stateError}` : '';
            loadState = pluginLayer('error', `E FAIL runtime: ${base}${err}${aggWarn}`, src, aggMeta);
            healthy = pluginLayer('error', `F FAIL runtime: ${base}${err}${aggWarn}`, src, aggMeta);
          } else {
            loadState = pluginLayer('unknown', `Runtime entry ditemukan tapi state belum membuktikan loaded aktif: ${base}${aggWarn}`, src, aggMeta);
            healthy = pluginLayer('unknown', `Runtime entry ditemukan tapi health state belum jelas: ${base}${aggWarn}`, src, aggMeta);
          }
        } else {
          const tried = Array.isArray(runtimeEvidences) ? `; candidates=${runtimeEvidences.length}` : '';
          const detail = `Runtime API OK (GET /api/plugin) tetapi tidak ada entry cocok untuk plugin ini (${runtimeMatch?.reason || 'no match'}; location=${loc}${tried}). E/F UNKNOWN (bukan PASS).`;
          loadState = pluginLayer('unknown', detail, src, { checkedAt, runtimeState: 'absent', matchReason: runtimeMatch?.reason || null, runtimeItemsCount: Array.isArray(runtimeEvidence.items) ? runtimeEvidence.items.length : 0, location: loc });
          healthy = pluginLayer('unknown', detail, src, { checkedAt, runtimeState: 'absent', matchReason: runtimeMatch?.reason || null, runtimeItemsCount: Array.isArray(runtimeEvidence.items) ? runtimeEvidence.items.length : 0, location: loc });
        }
      }
    }

    // static entrypoint/compatibility evidence (honest, no runtime claim)
    const compatibility = metadata?.compatibility || null;
    const jsCandidate = entrypoint ? (entrypoint.endsWith('.ts') ? entrypoint.replace(/\.ts$/, '.js') : entrypoint) : null;
    const jsExists = jsCandidate ? await fsp.access(jsCandidate).then(() => true).catch(() => false) : false;
    let isolatedLoad = { attempted: false, ok: false, error: null, source: 'not-run' };

    // If metadata/entrypoint proves incompatibility, mark installed layer honestly (not "yes").
    const declaredIncompatible = compatibility === 'entrypoint_incompatible';
    const entrypointMissing = !!(entrypoint && !jsExists);
    if (installed.state === 'yes' && (declaredIncompatible || entrypointMissing)) {
      const reason = declaredIncompatible
        ? `Metadata ada tetapi plugin ditandai entrypoint_incompatible${entrypointMissing ? ' dan entrypoint executable tidak ditemukan' : ''} [known_incompatible_runtime_load]`
        : 'Metadata ada tetapi entrypoint executable (.js) tidak ditemukan';
      installed = pluginLayer('error', reason, 'filesystem metadata/entrypoint check');
    }

    // optional isolated load test - evidence is isolated node import, NOT OpenCode runtime load.
    // Cache/dedupe (in-memory, TTL 5m, fingerprinted by entrypoint mtime+size) to avoid side effects/latency on every list call.
    if (opts.loadTest && entrypoint) {
      const forceRefresh = opts.forceRefreshLoadTest === true || opts.loadTest === 'force';
      const probeFunctional = opts.probeFunctional === true;
      isolatedLoad.source = 'isolated node dynamic import';
      if (!jsExists) {
        isolatedLoad = { attempted: true, ok: false, error: 'Entrypoint executable (.js) tidak ditemukan untuk load-test terisolasi.', source: 'isolated node dynamic import', cached: false };
      } else {
        const fingerprint = await pluginEntrypointFingerprint(jsCandidate);
        const cacheKey = pluginLoadTestCacheKey(name, jsCandidate, fingerprint + (probeFunctional ? ':probe' : ''));
        const cached = forceRefresh ? null : getPluginLoadTestCache(cacheKey);
        if (cached) {
          isolatedLoad = {
            ...cached.value,
            attempted: true,
            source: 'isolated node dynamic import',
            cached: true,
            cacheAgeMs: Date.now() - cached.atMs,
            cacheExpiresAt: new Date(cached.atMs + PLUGIN_LOADTEST_CACHE_TTL_MS).toISOString(),
            fingerprint,
          };
        } else {
          try {
            const loadResult = await testEntrypointLoad(jsCandidate, 15000, { probeFunctional, probeArgs: [{}] });
            isolatedLoad = loadResult.success
              ? { attempted: true, ok: true, error: null, source: 'isolated node dynamic import', cached: false, fingerprint, checkedAt: nowIso(), exportShape: loadResult.exportShape || null, shapePlausible: loadResult.shapePlausible === true, forkCompat: loadResult.forkCompat === true, upstreamCompat: loadResult.upstreamCompat === true, callable: loadResult.callable || null, functional: loadResult.functional || null }
              : { attempted: true, ok: false, error: redactSecrets(String(loadResult.error || 'load failed')), source: 'isolated node dynamic import', cached: false, fingerprint, checkedAt: nowIso(), exportShape: loadResult.exportShape || null, shapePlausible: loadResult.shapePlausible === true, forkCompat: loadResult.forkCompat === true, upstreamCompat: loadResult.upstreamCompat === true, callable: loadResult.callable || null, functional: loadResult.functional || null };
          } catch (e) {
            isolatedLoad = { attempted: true, ok: false, error: redactSecrets(e instanceof Error ? e.message : String(e)), source: 'isolated node dynamic import', cached: false, fingerprint, checkedAt: nowIso() };
          }
          setPluginLoadTestCache(cacheKey, { value: { ok: isolatedLoad.ok, error: isolatedLoad.error, checkedAt: isolatedLoad.checkedAt, exportShape: isolatedLoad.exportShape || null, shapePlausible: isolatedLoad.shapePlausible === true, forkCompat: isolatedLoad.forkCompat === true, upstreamCompat: isolatedLoad.upstreamCompat === true, callable: isolatedLoad.callable || null, functional: isolatedLoad.functional || null } });
        }
      }
      // keep load/healthy/callable UNKNOWN (no OpenCode runtime evidence)
    }

    // --- Gate model (A-H) honest, plugin-only ---
    const metaHasName = !!(metadata?.name || metadata?.package || name);
    const metaHasVersion = !!metadata?.version;
    const metaHasPackage = !!metadata?.package;
    const metaHasEntrypointField = !!metadata?.entrypoint;
    const metaHasInstallDir = !!metadata?.installDir;
    const entrypointInsideInstall = !!(entrypoint && installDir && path.resolve(entrypoint).startsWith(path.resolve(installDir) + path.sep));
    const exportShapeEvidence = isolatedLoad.exportShape || null;
    const dshLike = /(^|\/)dsh-|deepseek-harness|@deepseek-ai\/dsh/i.test(String(name || '')) || /(^|\/)dsh-|deepseek-harness|@deepseek-ai\/dsh/i.test(String(metadata?.package || '')) || (exportShapeEvidence?.keys || []).includes('inject') && (exportShapeEvidence?.keys || []).includes('apply');

    const gates = {
      A_metadata_valid: pluginLayer(
        (metaHasName && metaHasVersion && metaHasPackage && metaHasEntrypointField && metaHasInstallDir) ? 'yes' : (metadata ? 'error' : 'no'),
        (metaHasName && metaHasVersion && metaHasPackage && metaHasEntrypointField && metaHasInstallDir)
          ? `Metadata inti valid (name/package/version/entrypoint/installDir)${metadata?.source ? `; source=${metadata.source}` : ''}.`
          : (metadata ? `Metadata tidak lengkap: ${[!metaHasName&&'name',!metaHasPackage&&'package',!metaHasVersion&&'version',!metaHasEntrypointField&&'entrypoint',!metaHasInstallDir&&'installDir'].filter(Boolean).join(', ')}` : 'Metadata instalasi tidak ditemukan.'),
        'filesystem metadata'
      ),
      B_entrypoint_valid: pluginLayer(
        (entrypoint && jsExists && entrypointInsideInstall && isolatedLoad.attempted && isolatedLoad.ok) ? 'yes'
          : (entrypoint && jsExists && entrypointInsideInstall && !isolatedLoad.attempted) ? 'unknown'
          : (entrypoint ? 'error' : 'no'),
        (!entrypoint) ? 'Entrypoint tidak tercatat di metadata.'
          : (!jsExists) ? `Entrypoint executable (.js) tidak ditemukan: ${jsCandidate}`
          : (!entrypointInsideInstall) ? `Entrypoint berada di luar installDir (kontainment gagal): ${entrypoint}`
          : (isolatedLoad.attempted ? (isolatedLoad.ok ? `Entrypoint ada, di dalam package, dan isolated import PASS.${exportShapeEvidence ? ` exportShape default=${exportShapeEvidence.defaultType} keys=${(exportShapeEvidence.keys||[]).slice(0,6).join(',')}` : ''}` : `Isolated import gagal: ${isolatedLoad.error}`) : 'Entrypoint ada, tetapi load-test terisolasi belum dijalankan.'),
        isolatedLoad.attempted ? 'isolated node dynamic import' : 'filesystem metadata/entrypoint check',
        { entrypoint, jsCandidate, entrypointInsideInstall, exportShape: exportShapeEvidence, shapePlausible: isolatedLoad.shapePlausible === true }
      ),
      C_registration: pluginLayer(
        registered.state === 'yes' ? 'yes' : (registered.state === 'error' ? 'error' : 'no'),
        registered.evidence,
        registered.source
      ),
      D_isolated_import: pluginLayer(
        isolatedLoad.attempted ? (isolatedLoad.ok ? 'yes' : 'error') : 'unknown',
        isolatedLoad.attempted ? (isolatedLoad.ok ? 'Isolated Node dynamic import PASS (subprocess, timeout 15s).' : `Isolated Node dynamic import FAIL: ${isolatedLoad.error}`) : 'Isolated import belum dijalankan.',
        'isolated node dynamic import',
        { exportShape: exportShapeEvidence }
      ),
      E_runtime_loaded: pluginLayer(
        loadState.state,
        loadState.evidence,
        loadState.source,
        { checkedAt: loadState.checkedAt || loadState.timestamp, runtimeState: loadState.runtimeState || null, httpStatus: loadState.httpStatus ?? null, matchReason: loadState.matchReason || runtimeMatch?.reason || null, runtimeEntry: loadState.runtimeEntry || null }
      ),
      F_healthy: pluginLayer(
        healthy.state,
        healthy.evidence,
        healthy.source,
        { checkedAt: healthy.checkedAt || healthy.timestamp, runtimeState: healthy.runtimeState || null, httpStatus: healthy.httpStatus ?? null, matchReason: healthy.matchReason || runtimeMatch?.reason || null, runtimeEntry: healthy.runtimeEntry || null }
      ),
      G_callable: pluginLayer(
        (isolatedLoad.callable && isolatedLoad.callable.attempted) ? (isolatedLoad.callable.ok ? 'yes' : 'error') : 'unknown',
        (isolatedLoad.callable && isolatedLoad.callable.attempted)
          ? (isolatedLoad.callable.ok ? `Callable PASS (isolated subprocess): target=${isolatedLoad.callable.target} resultType=${isolatedLoad.callable.resultType}. BUKAN bukti callable runtime OpenCode.` : `Callable FAIL (isolated subprocess): ${isolatedLoad.callable.error}`)
          : (isolatedLoad.attempted && isolatedLoad.ok ? `Isolated import PASS, tetapi callable probe belum dijalankan. Export shape: default=${exportShapeEvidence?.defaultType || 'unknown'}.` : 'Callable belum bisa diverifikasi.'),
        isolatedLoad?.callable?.attempted ? 'isolated subprocess probe' : 'no callable probe evidence',
        { callable: isolatedLoad.callable || null, exportShape: exportShapeEvidence }
      ),
      H_functional: pluginLayer(
        (isolatedLoad.functional && isolatedLoad.functional.attempted) ? (isolatedLoad.functional.ok ? 'yes' : 'error') : 'unknown',
        (isolatedLoad.functional && isolatedLoad.functional.attempted)
          ? (isolatedLoad.functional.ok ? `Functional PASS (isolated subprocess fixture): target=${isolatedLoad.functional.target}. BUKAN bukti fungsional runtime OpenCode.` : `Functional FAIL (isolated subprocess fixture): ${isolatedLoad.functional.error}`)
          : (isolatedLoad.attempted && isolatedLoad.ok ? 'Functional probe belum dijalankan (butuh fixture aman). Tidak di-claim PASS.' : 'Functional belum bisa diverifikasi.'),
        isolatedLoad?.functional?.attempted ? 'isolated subprocess functional probe' : 'no functional probe evidence',
        { functional: isolatedLoad.functional || null }
      ),
    };

    // overall derived (honest; never claim loaded/healthy/callable without runtime evidence)
    let overallState = 'unknown';
    if (installed.state === 'yes' && registered.state === 'yes') overallState = 'installed_unverified';
    if (installed.state === 'yes' && registered.state !== 'yes') overallState = 'installed_unregistered';
    if (installed.state !== 'yes' && registered.state === 'yes') overallState = 'registered_missing_files';
    if (installed.state === 'no' && registered.state === 'no') overallState = 'not_installed';
    // incompatible/error from static or isolated evidence
    if (declaredIncompatible || entrypointMissing || (isolatedLoad.attempted && isolatedLoad.ok === false)) {
      if (installed.state === 'yes' || registered.state === 'yes' || metadata) {
        overallState = 'failed';
      } else {
        overallState = 'error';
      }
      if (installed.state === 'yes') {
        installed = pluginLayer('error', installed.evidence || 'Instalasi ada tetapi entrypoint/load-test gagal.', installed.source);
      } else if (installed.state !== 'error') {
        installed = pluginLayer('error', installed.evidence || 'Instalasi/entrypoint tidak kompatibel.', installed.source);
      }
    }
    // gate A/B hard failures
    if (gates.A_metadata_valid.state === 'error' || gates.B_entrypoint_valid.state === 'error') {
      if (overallState === 'installed_unverified') overallState = 'incompatible';
    }
    if (installed.state === 'error' && overallState === 'installed_unverified') overallState = 'incompatible';
    if (registered.state === 'error') overallState = 'error';
    // DSH non-native: force overallState and overallGateStatus to blocked_non_native
    if (dshLike) overallState = 'blocked_non_native';

    // DSH/Cordis fixture/non-native: never count as native operational/success.
    if (dshLike) {
      const prevB = gates.B_entrypoint_valid || {};
      gates.B_entrypoint_valid = { ...prevB, ...pluginLayer('error', `Terindikasi DSH/Cordis (non-native OpenCode plugin). ${prevB.evidence || ''}`, 'framework classification (dsh guard)'), nonNative: true, framework: 'dsh-cordis' };
      const prevD = gates.D_isolated_import || {};
      if (prevD.state === 'yes') {
        gates.D_isolated_import = { ...prevD, ...pluginLayer('yes', `Isolated import PASS, tetapi artefak ini BUKAN plugin OpenCode native (DSH/Cordis). ${prevD.evidence || ''}`, prevD.source || 'isolated node dynamic import'), nonNative: true };
      }
      gates.E_runtime_loaded = pluginLayer('unknown', 'Bukan plugin OpenCode native (DSH/Cordis). Runtime OpenCode load tidak relevan/tidak dibuktikan. JANGAN tandai SUCCESS.', 'framework classification (dsh guard)');
      gates.F_healthy = pluginLayer('unknown', 'Bukan plugin OpenCode native (DSH/Cordis). Health runtime tidak relevan/tidak dibuktikan.', 'framework classification (dsh guard)');
      gates.G_callable = pluginLayer('unknown', 'Bukan plugin OpenCode native (DSH/Cordis); callable sebagai plugin OpenCode tidak dibuktikan.', 'framework classification (dsh guard)');
      gates.H_functional = pluginLayer('unknown', 'Bukan plugin OpenCode native (DSH/Cordis); functional sebagai plugin OpenCode tidak dibuktikan.', 'framework classification (dsh guard)');
      loadState = pluginLayer('unknown', gates.E_runtime_loaded.evidence, gates.E_runtime_loaded.source, { runtimeState: 'blocked_non_native' });
      healthy = pluginLayer('unknown', gates.F_healthy.evidence, gates.F_healthy.source, { runtimeState: 'blocked_non_native' });
      callable = pluginLayer('unknown', gates.G_callable.evidence, gates.G_callable.source, { runtimeState: 'blocked_non_native' });
    }

    // Honest overall label: OPERATIONAL/SUCCESS only if A-H all PASS. In this environment E/F runtime are usually UNKNOWN.
    const gateStates = Object.values(gates).map(g => g.state);
    // Core gates A-F determine operational status. G/H (callable/functional) are optional deeper probes,
    // not required for active/healthy when E (runtime loaded) and F (healthy) are proven.
    const coreGateKeys = ['A_metadata_valid','B_entrypoint_valid','C_registration','D_isolated_import','E_runtime_loaded','F_healthy'];
    const coreGateStates = coreGateKeys.map(k => gates[k]?.state);
    const allGatesPass = coreGateStates.length > 0 && coreGateStates.every(s => s === 'yes');
    const anyGateFail = gateStates.some(s => s === 'error' || s === 'no');
    const overallGateStatus = dshLike ? 'blocked_non_native' : (allGatesPass ? 'operational' : (anyGateFail ? 'failed' : 'pending_activation'));
    // Promote installed_unverified → active when runtime load+health are proven (E=yes, F=yes).
    if (overallState === 'installed_unverified' && gates.E_runtime_loaded.state === 'yes' && gates.F_healthy.state === 'yes') {
      overallState = 'active';
    }

    const runtimeInfo = runtimeEvidence ? {
      checkedAt: runtimeEvidence.checkedAt || null,
      source: runtimeEvidence.source || 'GET /api/plugin (backend proxy, read-only)',
      ok: runtimeEvidence.ok === true,
      httpStatus: runtimeEvidence.httpStatus ?? null,
      error: runtimeEvidence.error ? redactSecrets(String(runtimeEvidence.error)) : null,
      matched: !!(runtimeMatch && runtimeMatch.matched),
      matchReason: runtimeMatch?.reason || null,
      matchedEntry: runtimeMatch?.entry ? {
        id: runtimeMatch.entry.id || null,
        source: runtimeMatch.entry.source || null,
        stateStatus: runtimeMatch.entry.stateStatus || null,
        stateError: runtimeMatch.entry.stateError || null,
        stateRef: runtimeMatch.entry.stateRef || null,
      } : null,
      itemsCount: Array.isArray(runtimeEvidence.items) ? runtimeEvidence.items.length : 0,
    } : null;

    const detail = (() => {
      const rt = runtimeInfo
        ? (runtimeInfo.ok
          ? (runtimeInfo.matched
            ? `Runtime /api/plugin: matched (${runtimeInfo.matchReason || 'match'}), state=${runtimeInfo.matchedEntry?.stateStatus || 'unknown'}.`
            : `Runtime /api/plugin: OK tapi tidak ada entry cocok (${runtimeInfo.matchReason || 'no match'}).`)
          : `Runtime /api/plugin: UNAVAILABLE (${runtimeInfo.httpStatus ? 'HTTP '+runtimeInfo.httpStatus : 'error'}: ${runtimeInfo.error || 'unknown'}).`)
        : 'Runtime /api/plugin: belum dicek.';
      if (isolatedLoad.attempted) {
        return isolatedLoad.ok
          ? `Isolated Node import: OK (bukan bukti runtime OpenCode). ${rt} Gate overall: ${overallGateStatus.toUpperCase()}.`
          : `Isolated Node import: GAGAL (${isolatedLoad.error}). ${rt} Gate overall: ${overallGateStatus.toUpperCase()}.`;
      }
      return `${loadState.evidence} ${rt} Gate overall: ${overallGateStatus.toUpperCase()}.`;
    })();

    return {
      name,
      canonicalId,
      enabled,
      installed,
      registered,
      loaded: loadState,
      healthy,
      callable,
      overallState,
      compatibility,
      isolatedLoad,
      gates,
      overallGateStatus,
      operational: allGatesPass,
      runtime: runtimeInfo,
      evidenceSummary: [
        `installed=${installed.state}`,
        `registered=${registered.state}`,
        `loaded=${loadState.state}`,
        `healthy=${healthy.state}`,
        `callable=${callable.state}`,
        `runtime=${runtimeInfo ? (runtimeInfo.ok ? (runtimeInfo.matched ? (runtimeInfo.matchedEntry?.stateStatus || 'matched') : 'no-match') : 'unavailable') : 'not-checked'}`,
        `overall=${overallState}`,
        `gate_overall=${overallGateStatus}`,
      ].join('; '),
      source: {
        installMetadata: metadata ? path.basename(installDir || '') : null,
        config: 'opencode.json plugins[]',
      },
      install: {
        installDir,
        entrypoint,
        installedVersion,
        latestVersion,
        metadata,
        duplicateInstallDirs,
        backupInstallDirs,
      },
      // legacy flat fields for backward compat (existing tests/UI)
      status: overallState,
      detail,
      entrypoint,
      installedVersion,
      latestVersion,
      installDir,
      metadata,
    };
  }

  async function uninstallPlugin(name, opts = {}) {
    validatePluginName(name);
    return withPluginMutationLock(`uninstall:${name}`, async () => {
      const txId = `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await writePluginTx({ id: txId, action: 'uninstall', name, status: 'begin', at: nowIso(), removeFiles: !!opts.removeFiles });
      const metas = await scanPluginInstallMetas();
      const norm = normalizePluginPackageName(name);
      const owned = metas.filter(m => normalizePluginPackageName(m.meta?.package) === norm || normalizePluginPackageName(m.meta?.name) === norm);
      const removedDirs = [];
      const skippedDirs = [];
      const errors = [];

      // Safer order: when removeFiles requested, remove owned files FIRST, then remove config.
      // This prevents config loss if file removal fails. If config removal fails after file removal,
      // we report honestly (cannot restore deleted files) and do NOT claim clean success.
      if (opts.removeFiles) {
        for (const m of owned) {
          const dir = path.join(PLUGIN_INSTALL_ROOT, m.dirName);
          const resolved = path.resolve(dir);
          const root = path.resolve(PLUGIN_INSTALL_ROOT) + path.sep;
          const managed = m.meta?.managedBy === 'oc-plugin-manager' && m.meta?.ownership?.managed === true;
          const nameMatch = normalizePluginPackageName(m.meta?.package) === norm || normalizePluginPackageName(m.meta?.name) === norm;
          const schemaOk = m.meta?.schema === 'oc-plugin-install/v1';
          const entrypoint = typeof m.meta?.entrypoint === 'string' ? m.meta.entrypoint : '';
          const installDirMeta = typeof m.meta?.installDir === 'string' ? m.meta.installDir : '';
          const entryInside = entrypoint ? path.resolve(entrypoint).startsWith(resolved + path.sep) : false;
          const installDirMatches = installDirMeta ? path.resolve(installDirMeta) === resolved : true;
          const disposableOwned = m.meta?.disposable === true && schemaOk && nameMatch && entryInside && installDirMatches;
          const ownedProof = (managed && nameMatch) || disposableOwned;
          if (!resolved.startsWith(root)) { skippedDirs.push({ dir: m.dirName, reason: 'outside root' }); continue; }
          if (!ownedProof) { skippedDirs.push({ dir: m.dirName, reason: 'not owned/managed proof mismatch' }); continue; }
          try {
            await fsp.rm(resolved, { recursive: true, force: false });
            removedDirs.push(m.dirName);
          } catch (e) {
            errors.push({ dir: m.dirName, error: redactSecrets(e && e.message ? e.message : String(e)) });
          }
        }
        if (errors.length > 0) {
          await writePluginTx({ id: txId, action: 'uninstall', name, status: 'failed', at: nowIso(), removedDirs, skippedDirs, errors });
          throw new HttpError(500, `Gagal menghapus sebagian direktori plugin; config tidak diubah. Errors: ${errors.map(e => `${e.dir}: ${e.error}`).join('; ')}`);
        }
      }

      let cfgResult = null;
      try {
        cfgResult = await removePluginConfig(name);
      } catch (e) {
        // Config removal failed. If files were already removed, we cannot restore them.
        const msg = redactSecrets(e && e.message ? e.message : String(e));
        await writePluginTx({ id: txId, action: 'uninstall', name, status: 'failed', at: nowIso(), removedDirs, skippedDirs, configError: msg, note: removedDirs.length > 0 ? 'Files already removed; cannot restore deleted files. Config may still exist.' : 'Config removal failed; no files removed.' });
        if (removedDirs.length > 0) {
          throw new HttpError(500, `File plugin sudah dihapus tetapi gagal menghapus config: ${msg}. File yang sudah terhapus tidak bisa dipulihkan otomatis.`);
        }
        throw e;
      }

      let shimRemoval = { ok: false, status: 'skipped' };
      try {
        shimRemoval = await removePluginShimIfOwned(name);
      } catch (e) {
        shimRemoval = { ok: false, status: 'error', error: redactSecrets(String(e && e.message ? e.message : String(e))) };
      }

      await writePluginTx({ id: txId, action: 'uninstall', name, status: 'committed', at: nowIso(), removedDirs, skippedDirs, removedConfig: !!cfgResult?.existed, shimRemoval });
      return { name, removedConfig: !!cfgResult?.existed, removedDirs, skippedDirs, shimRemoval, backupPath: cfgResult?.backupPath || null };
    });
  }

  async function inspectPluginUpdate(name) {
    validatePluginName(name);
    const metas = await scanPluginInstallMetas();
    const norm = normalizePluginPackageName(name);
    const match = metas.find(m => normalizePluginPackageName(m.meta?.package) === norm);
    if (!match) throw new HttpError(404, `Metadata plugin "${name}" tidak ditemukan.`);
    const meta = match.meta;
    const source = meta.source || meta.package;
    const inspection = await inspectPluginSource(source);
    const installedVersion = meta.version || 'tidak diketahui';
    const latestVersion = inspection.version || 'tidak diketahui';
    return {
      name,
      canonicalId: meta.canonicalId || canonicalPluginId(meta.sourceType, meta.source, meta.package),
      installedVersion,
      latestVersion,
      updateAvailable: installedVersion !== 'tidak diketahui' && latestVersion !== 'tidak diketahui' ? installedVersion !== latestVersion : null,
      source: meta.source,
      sourceType: meta.sourceType,
      installDir: meta.installDir,
      diff: {
        version: { from: installedVersion, to: latestVersion },
        package: { from: meta.package, to: inspection.packageName },
        dependenciesCount: { from: Array.isArray(meta.dependencies) ? meta.dependencies.length : null, to: Array.isArray(inspection.dependencies) ? inspection.dependencies.length : null },
      },
      inspection,
      note: 'Update otomatis penuh belum dijalankan oleh endpoint ini; gunakan inspeksi ini untuk review lalu install versi baru secara terkontrol bila disetujui.',
    };
  }

  async function applyPluginUpdate(name, body = {}) {
    // Honest limit (v1.2): full atomic swap update is NOT auto-executed here.
    // We support inspect (safe) and refuse blind apply to avoid orphan dir/config mismatch on real plugins.
    const info = await inspectPluginUpdate(name);
    if (info.updateAvailable === false) {
      return { name, updated: false, status: 'up_to_date', installedVersion: info.installedVersion, latestVersion: info.latestVersion, message: 'Sudah versi terbaru.' };
    }
    // explicit refusal (no half-claim)
    throw new HttpError(409, 'Update apply atomik penuh belum diaktifkan (v1.2): butuh transaksi swap+rollback end-to-end yang diuji aman pada fixture/sandbox. Gunakan inspect update, lalu lakukan install versi baru secara terkontrol dan verifikasi sebelum hapus versi lama.');
  }
  function classifyPluginFramework({ base = {}, pkgJson = null, entrySource = '', sourceType = '', isolatedLoad = null, staticSnippet = '' } = {}) {
    const name = String((base && (base.packageName || base.name)) || (pkgJson && pkgJson.name) || '').toLowerCase();
    const desc = String((base && base.description) || (pkgJson && pkgJson.description) || '').toLowerCase();
    const keywords = []
      .concat(Array.isArray(base && base.keywords) ? base.keywords : [])
      .concat(Array.isArray(pkgJson && pkgJson.keywords) ? pkgJson.keywords : []);
    const kw = keywords.map(k => String(k).toLowerCase());
    const deps = Object.keys((pkgJson && (pkgJson.dependencies || {})) || (base && (base.dependenciesMap || {})) || {});
    const peerDeps = Object.keys((pkgJson && (pkgJson.peerDependencies || {})) || (base && (base.peerDependencies || {})) || {});
    const engines = (pkgJson && pkgJson.engines) || (base && base.enginesObj) || (typeof base.engines === 'object' ? base.engines : {}) || {};
    const dshField = (pkgJson && pkgJson.dsh) || (base && base.dsh) || null;
    const depNames = [...deps, ...peerDeps].map(d => String(d).toLowerCase());
    const hay = `${name} ${desc} ${kw.join(' ')} ${depNames.join(' ')} ${String(entrySource||'').slice(0,4000).toLowerCase()} ${String(staticSnippet||'').slice(0,4000).toLowerCase()}`;

    const evidence = [];
    const reasons = [];
    let dshScore = 0;
    let ocScore = 0;
    let mcpScore = 0;
    let cliScore = 0;

    const hasDshPeer = depNames.some(d => d === '@deepseek-ai/cordis' || d === '@deepseek-ai/dsh-web' || d === '@deepseek-ai/schemastery' || d.startsWith('@deepseek-ai/'));
    if (hasDshPeer) { dshScore += 3; evidence.push('deps/peerDeps mengandung @deepseek-ai/* (Cordis/DSH ecosystem)'); }
    if (dshField) { dshScore += 3; evidence.push('package.json memiliki field "dsh" (manifest DSH)'); }
    if (engines && (engines.dsh || engines['deepseek-harness'])) { dshScore += 3; evidence.push('engines.dsh/deepseek-harness terdeteksi'); }
    const dshKw = kw.filter(k => /deepseek-harness|dsh-plugin|dsh|cordis/.test(k));
    if (dshKw.length) { dshScore += 2; evidence.push(`keywords DSH terdeteksi: ${dshKw.slice(0,5).join(', ')}`); }
    if (/^dsh-/.test(name) || /deepseek.*plugin/.test(name)) { dshScore += 2; evidence.push('nama package mengindikasikan DSH plugin'); }
    const hasInject = /inject/.test(String(entrySource||'')) || /inject/.test(String(staticSnippet||'')) || /"inject"\s*:/.test(String(staticSnippet||''));
    const hasApply = /apply/.test(String(entrySource||'')) || /apply/.test(String(staticSnippet||'')) || /export\s+default\s+\{[\s\S]*apply/.test(String(staticSnippet||''));
    if (hasApply && hasInject) { dshScore += 4; evidence.push('entrypoint/static shape menunjukkan export { apply, inject } (pola plugin Cordis/DSH)'); }
    else if (hasApply && /plugin/.test(hay) && hasDshPeer) { dshScore += 2; evidence.push('entrypoint menunjukkan apply() dengan dependency DSH'); }
    if (/deepseek-harness|dsh webui|cordis/.test(desc)) { dshScore += 1; evidence.push('deskripsi menyebut DeepSeek Harness/DSH/Cordis'); }

    // OpenCode plugin signals
    const ocKw = kw.filter(k => /opencode-plugin|opencode|oc-plugin/.test(k));
    if (ocKw.length) { ocScore += 3; evidence.push(`keywords OpenCode terdeteksi: ${ocKw.slice(0,5).join(', ')}`); }
    if (/(^|[/_-])opencode([/_-]|$)/.test(name) || /opencode.*plugin/.test(name)) { ocScore += 2; evidence.push('nama package mengindikasikan plugin OpenCode'); }
    if (depNames.some(d => /@opencode|opencode-plugin|opencode-sdk/.test(d))) { ocScore += 2; evidence.push('dependency OpenCode terdeteksi'); }
    if (/export\s+default\s+(async\s*)?function|export\s+default\s*\{[\s\S]{0,500}\b(setup|effect)\s*\(|\btool\s*\(|@opencode-ai\/plugin/.test(String(staticSnippet||''))) { ocScore += 2; evidence.push('entrypoint/static shape mengindikasikan hook/plugin OpenCode'); }
    if (/opencode/.test(desc) && /plugin/.test(desc)) { ocScore += 1; evidence.push('deskripsi menyebut plugin OpenCode'); }

    // MCP server signals
    const mcpIndicators = detectMcpIndicators(pkgJson || base, String((base && base.readmeSnippet) || ''));
    if (mcpIndicators.length) { mcpScore += 2; evidence.push(`indikator MCP: ${mcpIndicators.join(', ')}`); }
    if (depNames.some(d => /@modelcontextprotocol\/sdk|mcp-sdk/.test(d))) { mcpScore += 2; evidence.push('dependency MCP SDK terdeteksi'); }
    if (/mcp-server|model-context-protocol/.test(name)) { mcpScore += 1; evidence.push('nama package mengindikasikan MCP server'); }

    // CLI/library signals
    const hasBin = !!((pkgJson && pkgJson.bin) || (base && base.hasBin));
    if (hasBin) { cliScore += 1; evidence.push('package memiliki bin/CLI'); }
    if (!/plugin|mcp|server/.test(hay) && !hasDshPeer && !ocKw.length) { cliScore += 1; }

    let kind = 'unknown';
    let confidence = 'low';
    let installEligibility = 'review';
    const picked = [
      { kind:'dsh-cordis', score:dshScore },
      { kind:'opencode-plugin', score:ocScore },
      { kind:'mcp-server', score:mcpScore },
      { kind:'cli-or-library', score:cliScore },
    ].sort((a,b)=>b.score-a.score);
    const top = picked[0];
    const second = picked[1];

    if (top.score <= 0) {
      kind = 'unknown';
      confidence = 'low';
      installEligibility = 'review';
      reasons.push('Tidak ada sinyal framework yang cukup kuat; perlu review manual.');
    } else if (top.kind === 'dsh-cordis' && dshScore >= 3 && dshScore > ocScore) {
      kind = 'dsh-cordis';
      confidence = dshScore >= 5 ? 'high' : 'medium';
      installEligibility = 'block-incompatible';
      reasons.push('Plugin DSH/Cordis, bukan plugin OpenCode native. Jangan instal sebagai OpenCode plugin.');
    } else if (top.kind === 'opencode-plugin' && ocScore >= 3 && ocScore >= dshScore) {
      kind = 'opencode-plugin';
      confidence = ocScore >= 5 ? 'high' : 'medium';
      installEligibility = 'compatible';
      reasons.push('Indikator plugin OpenCode terdeteksi. Tetap perlu inspeksi/verifikasi isolated load.');
    } else if (top.kind === 'mcp-server' && mcpScore >= 2 && mcpScore > ocScore && dshScore < 3) {
      kind = 'mcp-server';
      confidence = mcpScore >= 4 ? 'high' : 'medium';
      installEligibility = 'review';
      reasons.push('Ini MCP server, bukan plugin OpenCode native. Gunakan installer MCP, bukan Plugin installer.');
    } else if (top.kind === 'cli-or-library' && hasBin && ocScore < 2 && dshScore < 2 && mcpScore < 2) {
      kind = 'cli-tool';
      confidence = 'medium';
      installEligibility = 'block-incompatible';
      reasons.push('Package CLI/tool, bukan plugin OpenCode.');
    } else if (ocScore >= 2 && dshScore === 0) {
      kind = 'opencode-plugin';
      confidence = 'low';
      installEligibility = 'review';
      reasons.push('Ada indikasi plugin OpenCode tapi bukti terbatas; review manual.');
    } else if (dshScore >= 2) {
      kind = 'dsh-cordis';
      confidence = dshScore >= 4 ? 'medium' : 'low';
      installEligibility = 'block-incompatible';
      reasons.push('Ada indikasi kuat plugin DSH/Cordis; bukan plugin OpenCode native.');
    } else {
      kind = hasBin ? 'cli-tool' : 'generic-library';
      confidence = 'low';
      installEligibility = 'block-incompatible';
      reasons.push('Tidak ada bukti plugin OpenCode native; kemungkinan library/CLI generik.');
    }

    // hard guard: DSH signals override when explicit
    if (dshScore >= 4 && kind !== 'dsh-cordis') {
      kind = 'dsh-cordis';
      confidence = 'high';
      installEligibility = 'block-incompatible';
      reasons.unshift('Sinyal DSH/Cordis eksplisit mendominasi; diklasifikasikan sebagai DSH/Cordis.');
    }
    // if both DSH and OC weak, be conservative
    if (kind === 'opencode-plugin' && dshScore >= 3) {
      kind = 'dsh-cordis';
      confidence = dshScore >= 5 ? 'high' : 'medium';
      installEligibility = 'block-incompatible';
      reasons.unshift('Sinyal DSH/Cordis terdeteksi; klasifikasi OpenCode dibatalkan.');
    }

    return {
      kind,
      confidence,
      evidence: [...new Set(evidence)].slice(0, 20),
      reasons: [...new Set(reasons)].slice(0, 10),
      installEligibility,
    };
  }

  function stripHtmlText(input) {
    const s = String(input || '');
    if (!s) return '';
    // remove HTML tags and collapse whitespace; keep plain text only (card description safety)
    return s
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim();
  }

  function detectApiRequiredHeuristic(base = {}, pkgJson = null) {
    const hay = [
      base?.name, base?.packageName, base?.description,
      ...(Array.isArray(base?.keywords) ? base.keywords : []),
      pkgJson?.name, pkgJson?.description,
      ...(Array.isArray(pkgJson?.keywords) ? pkgJson.keywords : []),
    ].filter(Boolean).join(' ').toLowerCase();
    // strong, low-false-positive signals only
    const strong = /(api[\s_-]?key|apikey|access[\s_-]?token|bearer token|secret key|openai|anthropic|gemini|tavily|brave search|serpapi|google api key)/i.test(hay);
    const generic = /\b(api|token|credential|oauth)\b/i.test(hay) && /\b(key|secret|auth|configure|setup)\b/i.test(hay);
    return { likely: strong || generic, strong, evidence: strong ? 'metadata menyebut API key/token/provider' : (generic ? 'metadata menyebut API/auth/credential' : null) };
  }

  function buildPluginApiSetupSchema(base = {}, pkgJson = null) {
    const envHints = [...new Set([].concat(Array.isArray(base && base.envHints) ? base.envHints : []).concat(Array.isArray(pkgJson && pkgJson.ocEnvHints) ? pkgJson.ocEnvHints : []))].filter(Boolean);
    const fields = envHints.map((nameRaw) => {
      const name = String(nameRaw || '').trim();
      const upper = name.toUpperCase();
      const isSecret = SECRET_KEY_PATTERN.test(name);
      const isUrl = /URL|ENDPOINT|HOST|BASE_URL/.test(upper);
      const isPort = /PORT/.test(upper);
      const type = isSecret ? 'password' : (isUrl ? 'url' : (isPort ? 'number' : 'text'));
      const label = name.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      return {
        name,
        label,
        type,
        required: false,
        placeholder: isSecret ? `Masukkan ${name}` : `Nilai ${name}`,
        helpText: isSecret ? 'Nilai sensitif. Akan disimpan di config options plugin (masked di UI/log).' : 'Nilai konfigurasi non-sensitif untuk plugin ini.',
        docUrl: (base && base.homepage) || (base && base.repository) || '',
        validation: isUrl ? { kind: 'url' } : (isPort ? { kind: 'port', min: 1, max: 65535 } : null),
        default: '',
      };
    });
    // Heuristic: if no explicit env hints but metadata strongly suggests API credential needed,
    // mark as api-required with a generic placeholder field (name unknown) so UI/filter is honest.
    if (fields.length === 0) {
      const heur = detectApiRequiredHeuristic(base, pkgJson);
      if (heur.likely) {
        fields.push({
          name: 'API_KEY',
          label: 'API Key / Credential (perkiraan)',
          type: 'password',
          required: false,
          placeholder: 'Masukkan credential yang dibutuhkan plugin',
          helpText: `Perkiraan otomatis dari metadata (${heur.evidence || 'indikasi API'}). Nama field sebenarnya bisa berbeda; cek dokumentasi plugin sebelum menyimpan.`,
          docUrl: (base && base.homepage) || (base && base.repository) || '',
          validation: null,
          default: '',
          inferred: true,
        });
      }
    }
    return {
      schema: fields,
      status: fields.length ? 'unknown' : 'not-required',
      count: fields.length,
      inferred: fields.some(f => f && f.inferred),
    };
  }

  async function inspectLocalPlugin(rawPath) {
    const fs = require('node:fs');
    const fspLocal = fs.promises;
    const source = String(rawPath || '').trim();
    const expanded = source.startsWith('~/') ? path.join(process.env.HOME || '', source.slice(2)) : source;
    const resolved = path.resolve(expanded);
    let realRoot;
    try { realRoot = await fspLocal.realpath(resolved); } catch (e) {
      throw new HttpError(400, `Path lokal tidak ditemukan/akses gagal: ${resolved}`);
    }
    const st = await fspLocal.stat(realRoot).catch(() => null);
    if (!st || !st.isDirectory()) throw new HttpError(400, 'Sumber lokal harus berupa direktori plugin.');

    const pkgJsonPath = path.join(realRoot, 'package.json');
    const pkgBuf = await fspLocal.readFile(pkgJsonPath).catch(() => null);
    if (!pkgBuf) {
      return {
        source: realRoot, sourceType: 'local', packageName: path.basename(realRoot), version: 'tidak diketahui',
        description: 'Plugin lokal (package.json tidak ditemukan)', homepage: '', repository: realRoot, license: 'tidak diketahui',
        compatible: false, reasons: ['package.json tidak ditemukan di root plugin lokal.'], warnings: [],
        scripts: [], dependencies: [], nativeDependencies: [], envHints: [], engines: 'node',
        os: ['android','linux'], cpu: [process.arch], installSpec: realRoot,
        installPlan: { type: 'local', spec: realRoot, transport: 'stdio', suggestedName: path.basename(realRoot), commandPreview: [] },
        metadataCompleteness: { hasName: false, hasVersion: false, hasEntrypointHint: false, hasLicense: false, hasIntegrity: false, hasProvenance: true, sourceType: 'local' },
        securityGate: { level: 'BLOCK', reasons: ['package.json wajib untuk verifikasi metadata plugin lokal.'], noScripts: true, consentRequired: true },
      };
    }
    let pkg;
    try { pkg = JSON.parse(pkgBuf.toString('utf8')); } catch {
      throw new HttpError(400, 'package.json lokal tidak valid (JSON parse gagal).');
    }

    const pkgName = String(pkg.name || path.basename(realRoot)).trim();
    const version = String(pkg.version || '').trim() || 'tidak diketahui';
    const description = String(pkg.description || '').trim();
    const homepage = String(pkg.homepage || '').trim();
    const repository = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url || realRoot);
    const license = String(pkg.license || '').trim() || 'tidak diketahui';
    const keywords = Array.isArray(pkg.keywords) ? pkg.keywords.map(String).slice(0, 30) : [];
    const deps = Object.keys(pkg.dependencies || {});
    const peerDeps = Object.keys(pkg.peerDependencies || {});
    const optionalDeps = Object.keys(pkg.optionalDependencies || {});
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
    const lifecycleScripts = scripts.filter(s => ['preinstall','install','postinstall','prepare','prepublish','prepack'].includes(s));
    const nativeHints = ['node-gyp','prebuild-install','node-pre-gyp','bindings','nan','napi','ffi-napi','@swc/core','sharp','better-sqlite3','sqlite3','playwright','playwright-core','puppeteer'];
    const nativeDependencies = deps.filter(d => nativeHints.some(h => d.toLowerCase().includes(h.toLowerCase())));
    const envHints = [...new Set([...deps, ...peerDeps, ...optionalDeps, ...keywords].join(' ').match(/\b[A-Z][A-Z0-9_]{2,}\b/g) || [])].slice(0, 20);
    const engines = pkg.engines && typeof pkg.engines === 'object' ? pkg.engines : {};
    const os = Array.isArray(pkg.os) ? pkg.os.map(String) : ['android','linux'];
    const cpu = Array.isArray(pkg.cpu) ? pkg.cpu.map(String) : [process.arch];

    // Resolve entrypoint (safe, containment checked)
    const entryCandidates = [];
    if (typeof pkg.main === 'string' && pkg.main.trim()) entryCandidates.push(pkg.main.trim());
    if (pkg.exports && typeof pkg.exports === 'string') entryCandidates.push(pkg.exports.trim());
    if (pkg.exports && typeof pkg.exports === 'object') {
      const dot = pkg.exports['.'];
      if (typeof dot === 'string') entryCandidates.push(dot.trim());
      else if (dot && typeof dot === 'object') {
        for (const k of ['import','default','require']) { if (typeof dot[k] === 'string') entryCandidates.push(dot[k].trim()); }
      }
    }
    entryCandidates.push('index.js','dist/index.js','src/index.js');
    let entrypoint = null;
    for (const cand of entryCandidates) {
      const abs = path.resolve(realRoot, cand);
      const real = await fspLocal.realpath(abs).catch(() => null);
      if (!real) continue;
      const within = real === realRoot || real.startsWith(realRoot + path.sep);
      if (!within) continue;
      const est = await fspLocal.stat(real).catch(() => null);
      if (est && est.isFile()) { entrypoint = real; break; }
    }
    // also allow TS main (will be compiled during install)
    if (!entrypoint) {
      for (const cand of entryCandidates.map(c => c.replace(/\.js$/, '.ts'))) {
        const abs = path.resolve(realRoot, cand);
        const real = await fspLocal.realpath(abs).catch(() => null);
        if (!real) continue;
        const within = real === realRoot || real.startsWith(realRoot + path.sep);
        if (!within) continue;
        const est = await fspLocal.stat(real).catch(() => null);
        if (est && est.isFile()) { entrypoint = real; break; }
      }
    }

    let entrySnippet = '';
    if (entrypoint) {
      try { entrySnippet = (await fspLocal.readFile(entrypoint, 'utf8')).slice(0, 16000); } catch {}
    }
    const explicitEnvHints = [
      ...(Array.isArray(pkg.ocEnvHints) ? pkg.ocEnvHints.map(String) : []),
      ...[...entrySnippet.matchAll(/process\.env\.([A-Z][A-Z0-9_]{2,})/g)].map(m => m[1]),
      ...[...entrySnippet.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]{2,})['"]\]/g)].map(m => m[1]),
    ];
    const reasons = [];
    const warnings = [];
    if (!pkg.name) warnings.push('package.json tidak memiliki field name; gunakan nama direktori sebagai fallback.');
    if (!pkg.version) warnings.push('package.json tidak memiliki field version (akan ditandai tidak diketahui).');
    if (!entrypoint) reasons.push('Entrypoint plugin tidak ditemukan (cek main/exports/index.js).');
    if (lifecycleScripts.length > 0) warnings.push(`Lifecycle scripts terdeteksi (${lifecycleScripts.join(', ')}); installer menggunakan --ignore-scripts.`);
    if (nativeDependencies.length > 0) warnings.push(`Native deps terdeteksi: ${nativeDependencies.slice(0,6).join(', ')}`);
    if (os.length && !os.map(s=>String(s).toLowerCase()).includes(process.platform) && !os.map(s=>String(s).toLowerCase()).includes('linux') && !os.map(s=>String(s).toLowerCase()).includes('android')) {
      reasons.push(`OS tidak didukung (${os.join(', ')}).`);
    }

    // Node engine check (actual runtime)
    if (engines.node) {
      try {
        const semver = require('semver');
        const current = process.version.replace(/^v/, '');
        if (!semver.satisfies(current, String(engines.node), { includePrerelease: true })) {
          reasons.push(`Engine node tidak cocok (butuh ${engines.node}, terdeteksi ${process.version}).`);
        }
      } catch { warnings.push(`Engine node terdeklarasi (${engines.node}) tapi tidak bisa divalidasi semver.`); }
    }

    // Isolated load test (safe) on JS candidate
    let isolatedLoad = { attempted: false, ok: false, error: null, exportShape: null, shapePlausible: false };
    if (entrypoint) {
      const jsCandidate = entrypoint.endsWith('.ts') ? entrypoint.replace(/\.ts$/, '.js') : entrypoint;
      const jsExists = await fspLocal.access(jsCandidate).then(() => true).catch(() => false);
      if (jsExists) {
        try {
          const lr = await testEntrypointLoad(jsCandidate, 15000);
          isolatedLoad = { attempted: true, ok: !!lr?.success, error: lr?.success ? null : redactSecrets(String(lr?.error || 'load failed')), exportShape: lr?.exportShape || null, shapePlausible: lr?.shapePlausible === true, callable: lr?.callable || null, functional: lr?.functional || null };
        } catch (e) { isolatedLoad = { attempted: true, ok: false, error: redactSecrets(e instanceof Error ? e.message : String(e)) }; }
      } else if (entrypoint.endsWith('.ts')) {
        warnings.push('Entrypoint TypeScript terdeteksi; compile akan dilakukan saat install (isolated load ditunda).');
      } else {
        reasons.push('Entrypoint JS tidak dapat diakses untuk load-test terisolasi.');
      }
    }
    if (isolatedLoad.attempted && !isolatedLoad.ok) {
      reasons.push(`Isolated import gagal: ${isolatedLoad.error}`);
    }

    const metadataCompleteness = {
      hasName: !!pkg.name,
      hasVersion: !!pkg.version,
      hasEntrypointHint: !!entrypoint || !!pkg.main || !!pkg.exports,
      hasLicense: !!pkg.license,
      hasIntegrity: false,
      hasProvenance: true,
      sourceType: 'local',
    };

    return {
      source: realRoot,
      sourceType: 'local',
      packageName: pkgName,
      version,
      description,
      homepage,
      repository,
      license,
      keywords,
      engines: String(engines.node || 'node'),
      enginesObj: engines,
      os,
      cpu,
      scripts: lifecycleScripts,
      dependencies: deps.slice(0, 50),
      nativeDependencies,
      envHints: [...new Set([...explicitEnvHints, ...envHints])].slice(0, 20),
      compatible: reasons.length === 0,
      reasons,
      warnings,
      installSpec: realRoot,
      installPlan: { type: 'local', spec: realRoot, transport: 'stdio', suggestedName: sanitizeName(pkgName), commandPreview: ['npm', 'install', realRoot, '--ignore-scripts', '--no-audit', '--no-fund'] },
      peerDependencies: peerDeps,
      dependenciesMap: (pkg.dependencies && typeof pkg.dependencies === 'object') ? pkg.dependencies : {},
      hasBin: !!pkg.bin,
      readmeSnippet: description,
      author: typeof pkg.author === 'string' ? pkg.author : (pkg.author?.name || ''),
      canonicalId: canonicalPluginId('local', realRoot, pkgName),
      metadataCompleteness,
      integrity: 'local-unverified',
      isolatedLoad,
      local: { root: realRoot, entrypoint },
    };
  }

  function isPluginBackupName(name) {
    return /\.bak($|[._-])/i.test(String(name || '')) || /\.bak$/i.test(String(name || ''));
  }

  function isSensitiveLocalName(name) {
    const n = String(name || '');
    return /^\.env($|\.)/i.test(n)
      || /(credential|secret|password|passwd|token|cookie|private[-_]?key)/i.test(n)
      || /\.(pem|key|p12|pfx)$/i.test(n)
      || /^(id_rsa|id_ed25519|muse-pw\.txt|unified-credentials.*|webui-sessions\.json)$/i.test(n);
  }

  function expandLocalPluginPath(rawPath) {
    const raw = String(rawPath || '').trim();
    if (!raw || raw === '~') return HOME;
    if (raw.startsWith('~/')) return path.join(HOME, raw.slice(2));
    return path.resolve(raw);
  }

  function localPluginShortcuts() {
    const prefix = process.env.PREFIX || '/data/data/com.termux/files/usr';
    const candidates = [
      { id: 'home', label: 'Home Termux', path: HOME },
      { id: 'project-vault', label: 'PROJECT_VAULT', path: path.join(HOME, 'PROJECT_VAULT') },
      { id: 'plugin-global', label: 'Plugin global', path: PLUGIN_SHIM_DIR },
      { id: 'npm-global', label: 'npm global', path: path.join(prefix, 'lib', 'node_modules') },
      { id: 'sdcard', label: 'Sdcard', path: '/storage/emulated/0' },
    ];
    return candidates.filter((item) => {
      try { return fs.existsSync(item.path) && fs.statSync(item.path).isDirectory(); } catch { return false; }
    });
  }

  async function listLocalPluginDirectory(rawPath) {
    const requested = expandLocalPluginPath(rawPath);
    let current;
    try { current = await fsp.realpath(requested); } catch {
      throw new HttpError(400, `Folder tidak ditemukan/akses gagal: ${requested}`);
    }
    const stat = await fsp.stat(current).catch(() => null);
    if (!stat || !stat.isDirectory()) throw new HttpError(400, 'Path file manager harus berupa folder.');

    const dirents = await fsp.readdir(current, { withFileTypes: true }).catch((e) => {
      throw new HttpError(403, `Folder tidak bisa dibaca: ${redactSecrets(e && e.message ? e.message : e)}`);
    });
    const entries = [];
    for (const dirent of dirents) {
      if (isPluginBackupName(dirent.name) || isSensitiveLocalName(dirent.name)) continue;
      const entryPath = path.join(current, dirent.name);
      let entryStat = null;
      try { entryStat = await fsp.stat(entryPath); } catch { continue; }
      const isDirectory = entryStat.isDirectory();
      const isFile = entryStat.isFile();
      if (!isDirectory && !isFile) continue;
      const hasPackageJson = isDirectory && fs.existsSync(path.join(entryPath, 'package.json'));
      const selectableFile = isFile && /\.(ts|js|mjs|cjs)$/i.test(dirent.name);
      entries.push({
        name: dirent.name,
        path: entryPath,
        type: isDirectory ? 'directory' : 'file',
        size: isFile ? entryStat.size : null,
        modifiedAt: entryStat.mtime.toISOString(),
        hasPackageJson,
        selectable: hasPackageJson || selectableFile,
        candidateKind: hasPackageJson ? 'package-folder' : (selectableFile ? 'single-file' : null),
      });
      if (entries.length >= 500) break;
    }
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      if (!!a.hasPackageJson !== !!b.hasPackageJson) return a.hasPackageJson ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const parent = path.dirname(current);
    return {
      currentPath: current,
      parentPath: parent === current ? null : parent,
      shortcuts: localPluginShortcuts(),
      entries,
      truncated: dirents.length > entries.length,
      note: 'File .bak dan file credential disembunyikan. Picker hanya membaca metadata folder, bukan isi secret.',
    };
  }

  function localSelectionBase({ source, packageName, description, reasons, framework, compatible }) {
    return {
      source,
      sourceType: 'local',
      packageName,
      canonicalId: canonicalPluginId('local', source, packageName),
      version: 'tidak diketahui',
      description: description || '',
      homepage: '',
      repository: source,
      license: 'tidak diketahui',
      compatible: compatible === true,
      reasons: reasons || [],
      warnings: [],
      duplicate: { registered: false, installed: false, canonicalId: canonicalPluginId('local', source, packageName), matches: [] },
      securityGate: {
        level: compatible ? 'WARN' : 'BLOCK',
        reasons: compatible ? ['Sumber file lokal dipilih user; review preview sebelum Submit.'] : (reasons || []),
        noScripts: true,
        consentRequired: true,
      },
      scripts: [],
      dependencies: [],
      nativeDependencies: [],
      envHints: [],
      engines: 'node',
      os: ['android', 'linux'],
      cpu: [process.arch || 'unknown'],
      installSpec: source,
      installPlan: { type: 'local', spec: source, transport: 'stdio', suggestedName: packageName, commandPreview: [] },
      metadataCompleteness: { hasVersion: false, hasLicense: false, hasEntrypointHint: compatible === true, hasIntegrity: false },
      framework,
      apiSetupSchema: [],
      apiSetupStatus: 'not-required',
      apiSetupSchemaCount: 0,
      overrideIncompatible: false,
      overrideApplied: false,
      local: { root: source, entrypoint: source, selectionKind: 'single-file' },
      isolatedLoad: null,
    };
  }

  async function inspectLocalPluginSelection(rawPath) {
    const requested = expandLocalPluginPath(rawPath);
    if (isPluginBackupName(path.basename(requested))) {
      return localSelectionBase({
        source: requested,
        packageName: path.basename(requested),
        description: 'File backup plugin',
        reasons: ['File .bak adalah backup, bukan plugin aktif. Pilih folder master atau file .ts/.js aktif.'],
        framework: { kind: 'unknown', confidence: 'high', evidence: ['nama file .bak'], reasons: ['Backup ditolak di preview.'], installEligibility: 'block-incompatible' },
        compatible: false,
      });
    }
    let real;
    try { real = await fsp.realpath(requested); } catch {
      throw new HttpError(400, `Lokasi plugin tidak ditemukan/akses gagal: ${requested}`);
    }
    if (isSensitiveLocalName(path.basename(real))) throw new HttpError(403, 'File credential tidak boleh dipilih sebagai plugin.');
    const stat = await fsp.stat(real).catch(() => null);
    if (!stat) throw new HttpError(400, 'Lokasi plugin tidak bisa dibaca.');
    if (stat.isDirectory()) {
      const inspection = await inspectPluginSource(real);
      inspection.local = { ...(inspection.local || {}), root: real, selectionKind: 'package-folder' };
      return inspection;
    }
    if (!stat.isFile()) throw new HttpError(400, 'Pilihan harus folder package atau file plugin .ts/.js.');
    if (!/\.(ts|js|mjs|cjs)$/i.test(real)) {
      return localSelectionBase({
        source: real,
        packageName: path.basename(real),
        description: 'File bukan plugin JavaScript/TypeScript',
        reasons: ['File tunggal yang didukung hanya .ts, .js, .mjs, atau .cjs.'],
        framework: { kind: 'unknown', confidence: 'high', evidence: ['ekstensi file tidak didukung'], reasons: ['Bukan entrypoint plugin OpenCode.'], installEligibility: 'block-incompatible' },
        compatible: false,
      });
    }

    const snippet = (await fsp.readFile(real, 'utf8').catch(() => '')).slice(0, 16000);
    const packageName = sanitizeName(path.basename(real).replace(/\.(ts|js|mjs|cjs)$/i, '')) || 'local-plugin';
    const framework = classifyPluginFramework({
      base: { packageName, description: 'Plugin file lokal OpenCode', keywords: ['opencode-plugin'] },
      pkgJson: { name: packageName, description: 'Plugin file lokal OpenCode', keywords: ['opencode-plugin'] },
      sourceType: 'local',
      staticSnippet: snippet,
    });
    const hasOpenCodeShape = /export\s+default\s+(async\s*)?function|export\s+default\s*\{[\s\S]{0,800}\b(setup|effect)\s*\(|export\s+(const|let|var)\s+\w+\s*=|module\.exports\s*=/.test(snippet);
    const reasons = [];
    if (!hasOpenCodeShape) reasons.push('Export plugin OpenCode tidak terdeteksi di file ini.');
    if (framework.installEligibility === 'block-incompatible') reasons.push(...(framework.reasons || []));
    let isolatedLoad = { attempted: false, ok: false, error: null };
    if (/\.m?js$/i.test(real) || /\.cjs$/i.test(real)) {
      const load = await testEntrypointLoad(real, 15000).catch((e) => ({ success: false, error: e && e.message ? e.message : String(e) }));
      isolatedLoad = { attempted: true, ok: load?.success === true, error: load?.success ? null : redactSecrets(String(load?.error || 'load failed')), exportShape: load?.exportShape || null };
      if (!isolatedLoad.ok) reasons.push(`Isolated import gagal: ${isolatedLoad.error}`);
    }
    const envHints = [...new Set([
      ...[...snippet.matchAll(/process\.env\.([A-Z][A-Z0-9_]{2,})/g)].map(m => m[1]),
      ...[...snippet.matchAll(/process\.env\[['"]([A-Z][A-Z0-9_]{2,})['"]\]/g)].map(m => m[1]),
    ])].slice(0, 20);
    const compatible = reasons.length === 0 && framework.installEligibility !== 'block-incompatible';
    const inspection = localSelectionBase({
      source: real,
      packageName,
      description: 'Plugin file tunggal lokal OpenCode',
      reasons,
      framework,
      compatible,
    });
    inspection.envHints = envHints;
    const apiSetup = buildPluginApiSetupSchema({ envHints }, null);
    inspection.apiSetupSchema = apiSetup.schema;
    inspection.apiSetupStatus = apiSetup.status;
    inspection.apiSetupSchemaCount = apiSetup.count;
    inspection.isolatedLoad = isolatedLoad;
    if (real.endsWith('.ts')) inspection.warnings.push('Entrypoint TypeScript akan dicompile saat Submit; isolated import ditunda sampai hasil compile.');
    try {
      const pluginList = await listPlugins();
      const duplicate = (pluginList.data || []).some((p) => normalizePluginPackageName(p?.name) === normalizePluginPackageName(packageName));
      const metas = await scanPluginInstallMetas();
      const installed = metas.some((m) => normalizePluginPackageName(m.meta?.package) === normalizePluginPackageName(packageName));
      const globals = await scanGlobalPluginDuplicates(packageName).catch(() => []);
      inspection.duplicate = { registered: duplicate, installed, global: globals.length > 0, canonicalId: inspection.canonicalId, matches: globals };
      if (duplicate || installed || globals.length) {
        inspection.compatible = false;
        inspection.reasons.push(`Duplikat terdeteksi: plugin "${packageName}" sudah ${duplicate ? 'terdaftar' : 'terinstal'}.`);
        inspection.securityGate = { level: 'BLOCK', reasons: inspection.reasons, noScripts: true, consentRequired: true };
      }
    } catch {}
    return inspection;
  }

  async function prepareLocalPluginInstallSource(inspection) {
    const source = String(inspection?.source || '');
    const stat = await fsp.stat(source).catch(() => null);
    if (stat && stat.isDirectory()) return { source, cleanupDir: null };
    if (!stat || !stat.isFile()) throw new HttpError(400, 'Sumber plugin lokal tidak valid untuk Submit.');
    const packageName = sanitizeName(inspection.packageName) || 'local-plugin';
    const root = path.join(PLUGIN_INSTALL_ROOT, '.manual-source');
    await fsp.mkdir(root, { recursive: true, mode: 0o700 });
    const cleanupDir = path.join(root, `${packageName}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    await fsp.mkdir(cleanupDir, { recursive: false, mode: 0o700 });
    const ext = path.extname(source).toLowerCase();
    const entryName = ext === '.ts' ? 'index.ts' : 'index.js';
    const snippet = await fsp.readFile(source, 'utf8');
    const isEsm = /\b(import|export)\b/.test(snippet);
    await fsp.copyFile(source, path.join(cleanupDir, entryName));
    await fsp.writeFile(path.join(cleanupDir, 'package.json'), JSON.stringify({
      name: packageName,
      version: '0.0.0-local',
      description: inspection.description || 'Plugin file tunggal lokal OpenCode',
      type: isEsm ? 'module' : 'commonjs',
      main: entryName,
      keywords: ['opencode-plugin'],
      license: 'UNLICENSED',
      ocEnvHints: Array.isArray(inspection.envHints) ? inspection.envHints : [],
    }, null, 2));
    return { source: cleanupDir, cleanupDir };
  }

  async function startLocalPluginRegister(rawPath, options = {}) {
    if (options.consent !== true) throw new HttpError(400, 'Consent Submit wajib dicentang setelah preview.');
    let inspection = await inspectLocalPluginSelection(rawPath);
    const isDup = inspection.duplicate?.registered || inspection.duplicate?.installed || inspection.duplicate?.global;
    if (isDup && options.replaceDuplicate === true) {
      await removePluginDuplicates(inspection.packageName);
      inspection = await inspectLocalPluginSelection(rawPath);
    }
    if (!inspection.compatible || inspection.securityGate?.level === 'BLOCK' || inspection.duplicate?.registered || inspection.duplicate?.installed || inspection.duplicate?.global) {
      const why = [...(inspection.reasons || []), ...(inspection.securityGate?.reasons || [])].filter(Boolean).join(' ');
      throw new HttpError(422, `Plugin lokal ditolak di preview: ${why || 'tidak kompatibel/duplikat'}`);
    }
    const prepared = await prepareLocalPluginInstallSource(inspection);
    try {
      const result = await startPluginInstall(prepared.source, {
        autoRegister: true,
        manualCleanupDir: prepared.cleanupDir,
        manualOriginalSource: inspection.source,
        replaceDuplicate: options.replaceDuplicate === true,
      });
      return { ...result, inspection };
    } catch (e) {
      if (prepared.cleanupDir) await fsp.rm(prepared.cleanupDir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
  }


  function normalizePluginIdentity(v) { return String(v || '').toLowerCase().replace(/[@/\\_-]+/g, ''); }
  async function scanGlobalPluginDuplicates(packageName) {
    const target = normalizePluginIdentity(String(packageName || '').split('/').pop());
    const full = normalizePluginIdentity(packageName);
    const out = [];
    try {
      for (const ent of await fsp.readdir(PLUGIN_SHIM_DIR, { withFileTypes: true })) {
        if (!ent.isFile() || !/\.(ts|js|mjs|cjs)$/i.test(ent.name)) continue;
        const base = ent.name.replace(/\.(ts|js|mjs|cjs)$/i, '');
        let hit = normalizePluginIdentity(base) === target || normalizePluginIdentity(base) === full;
        if (!hit) {
          try {
            const head = (await fsp.readFile(path.join(PLUGIN_SHIM_DIR, ent.name), 'utf8')).slice(0, 2000);
            const m = head.match(/managed-name:\s*(\S+)/) || head.match(/id:\s*["']([^"']+)["']/);
            if (m && (normalizePluginIdentity(m[1].split('/').pop()) === target || normalizePluginIdentity(m[1]) === full)) hit = true;
          } catch {}
        }
        if (hit) out.push({ type: 'global-file', file: ent.name, path: path.join(PLUGIN_SHIM_DIR, ent.name) });
      }
    } catch {}
    return out;
  }
  async function removePluginDuplicates(packageName) {
    const removed = [];
    const backupDir = path.join(path.dirname(PLUGIN_SHIM_DIR), 'plugin-backups', 'replace-' + Date.now());
    await fsp.mkdir(backupDir, { recursive: true }).catch(() => {});
    for (const g of await scanGlobalPluginDuplicates(packageName)) {
      try { await fsp.rename(g.path, path.join(backupDir, g.file)); removed.push('global:' + g.file); } catch {}
    }
    try {
      const doc = await getActiveConfigDoc(); const targetPath = assertConfigPath(doc.path);
      await withConfigLock(async () => {
        const config = await readConfigFile(targetPath); const before = ensurePlugins(config).length;
        config.plugins = ensurePlugins(config).filter((x) => normalizePluginPackageName(x?.name) !== normalizePluginPackageName(packageName));
        if (config.plugins.length !== before) { await backupConfig(targetPath); await writeConfigAtomic(targetPath, config); removed.push('config:' + packageName); }
      });
    } catch {}
    try {
      for (const m of await scanPluginInstallMetas()) {
        if (/\.bak(\.|$)/i.test(m.dirName)) continue;
        if (normalizePluginPackageName(m.meta?.package) === normalizePluginPackageName(packageName) || normalizePluginPackageName(m.meta?.name) === normalizePluginPackageName(packageName)) {
          const dir = path.join(PLUGIN_INSTALL_ROOT, m.dirName);
          try { await fsp.rename(dir, path.join(backupDir, m.dirName)); removed.push('install:' + m.dirName); } catch {}
        }
      }
    } catch {}
    return { removed, backupDir };
  }

  async function inspectLocalMcpSelection(rawPath) {
    const requested = expandLocalPluginPath(rawPath);
    let stat; try { stat = await fsp.stat(requested); } catch { throw new HttpError(400, `Path tidak ditemukan: ${requested}`); }
    let root = requested, pkg = null, entrypoint = null;
    if (stat.isDirectory()) {
      try { pkg = JSON.parse(await fsp.readFile(path.join(requested, 'package.json'), 'utf8')); }
      catch { return { source: requested, sourceType: 'local', packageName: path.basename(requested), version: '', description: '', compatible: false, reasons: ['Folder tidak memiliki package.json. Pilih folder master MCP atau file .ts/.js.'], warnings: [], dependencies: [], nativeDependencies: [], envHints: [], scripts: [], license: '', repository: '', homepage: '', engines: 'node', installSpec: requested, installPlan: { suggestedName: sanitizeName(path.basename(requested)), commandPreview: [] }, duplicate: { registered: false, matches: [] }, local: { root: requested, entrypoint: null } }; }
      const bin = typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin && typeof pkg.bin === 'object' ? Object.values(pkg.bin)[0] : null);
      const cand = [bin, pkg.main, 'index.js', 'index.mjs', 'index.ts', 'dist/index.js', 'server.js'].filter(Boolean);
      for (const c of cand) { const full = path.join(requested, String(c).replace(/^\.\//, '')); if (fs.existsSync(full)) { entrypoint = full; break; } }
    } else {
      if (!/\.(ts|js|mjs|cjs)$/i.test(requested) || /\.bak/i.test(requested)) throw new HttpError(400, 'File MCP harus .ts/.js/.mjs/.cjs dan bukan .bak.');
      entrypoint = requested; root = path.dirname(requested);
      try { pkg = JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8')); } catch {}
    }
    const packageName = String(pkg?.name || path.basename(entrypoint || requested).replace(/\.(ts|js|mjs|cjs)$/i, ''));
    let text = ''; try { text = (await fsp.readFile(entrypoint, 'utf8')).slice(0, 20000); } catch {}
    const indicators = detectMcpIndicators({ name: packageName, description: pkg?.description || '', keywords: pkg?.keywords || [] }, text);
    const reasons = [];
    if (!entrypoint) reasons.push('Entrypoint MCP tidak ditemukan (bin/main/index).');
    if (!indicators.length && !/mcp|modelcontextprotocol|McpServer|StdioServerTransport/i.test(text)) reasons.push('Tidak terdeteksi sebagai MCP server (tidak ada indikator MCP). Ini installer khusus MCP, bukan plugin.');
    let duplicate = { registered: false, matches: [] };
    try { const servers = await listServers(); const hit = (servers.data || servers.servers || []).find((x) => normalizePluginPackageName(x?.name) === normalizePluginPackageName(sanitizeName(packageName.split('/').pop()))); if (hit) duplicate = { registered: true, matches: [{ type: 'registered-config', name: hit.name }] }; } catch {}
    if (duplicate.registered) reasons.push(`Duplikat terdeteksi: MCP "${packageName}" sudah terdaftar. Pilih hapus lama ganti baru, atau batal.`);
    return { source: requested, sourceType: 'local', packageName, version: String(pkg?.version || ''), description: String(pkg?.description || 'MCP server lokal'), compatible: reasons.length === 0, reasons, warnings: [], dependencies: Object.keys(pkg?.dependencies || {}), nativeDependencies: [], envHints: [], scripts: [], license: String(pkg?.license || ''), repository: '', homepage: '', engines: 'node', installSpec: requested, installPlan: { suggestedName: sanitizeName(packageName.split('/').pop()), commandPreview: entrypoint ? ['node', entrypoint] : [] }, duplicate, local: { root, entrypoint } };
  }
  async function registerLocalMcp(rawPath, options = {}) {
    if (options.consent !== true) throw new HttpError(400, 'Consent Submit wajib dicentang setelah preview.');
    let inspection = await inspectLocalMcpSelection(rawPath);
    if (inspection.duplicate?.registered && options.replaceDuplicate === true) {
      await removeServerConfig(inspection.installPlan.suggestedName).catch(() => {});
      inspection = await inspectLocalMcpSelection(rawPath);
    }
    if (!inspection.compatible) throw new HttpError(422, `MCP lokal ditolak: ${inspection.reasons.join(' ')}`);
    const name = inspection.installPlan.suggestedName;
    const result = await saveServerConfig(name, { type: 'local', command: ['node', inspection.local.entrypoint], enabled: true, environment: {} }, true);
    return { ok: true, name, inspection, view: result.view, backupPath: result.backupPath };
  }

  const KIND_META = {
    agents: { singular: 'agent', label: 'Agent', dir: null },
    skills: { singular: 'skill', label: 'Skill', dir: 'skills' },
    commands: { singular: 'command', label: 'Command', dir: 'commands' },
  };
  function kindClassify(kind, card) {
    const hay = [card.name, card.packageName, card.description, ...(card.keywords || [])].join(' ').toLowerCase();
    const isMcp = /\bmcp\b|modelcontextprotocol|mcp-server/.test(hay);
    const isPlugin = /opencode-plugin|\bplugin\b/.test(hay);
    if (kind === 'agents') {
      if (isMcp || isPlugin || /\bskill\b/.test(hay) || /slash[- ]?command/.test(hay)) return false;
      return /\bagent\b|subagent|ai[- ]agent|agent[- ]profile|opencode-agent/.test(hay);
    }
    if (kind === 'skills') {
      if (isMcp || isPlugin) return false;
      return /\bskill\b|skills|skill\.md|agent[- ]skill|claude[- ]skill/.test(hay);
    }
    if (kind === 'commands') {
      if (isMcp || isPlugin) return false;
      return /slash[- ]?command|opencode[- ]command|custom[- ]command|\bcommands\b/.test(hay);
    }
    return false;
  }
  async function searchKindPackages(kind, rawQuery) {
    const q = String(rawQuery || '').trim();
    const isUrl = /^https?:\/\//i.test(q);
    const term = kind === 'agents' ? 'agent' : kind === 'skills' ? 'skill' : 'command';
    const discQuery = isUrl ? q : (new RegExp('\\b' + term + 's?\\b','i').test(q) ? q : q + ' ' + term);
    const disc = await discoverPlugins(discQuery, { limit: 20 });
    const all = Array.isArray(disc.results) ? disc.results : [];
    const filtered = all.filter(c => kindClassify(kind, c)).map(c => ({ ...c, type: KIND_META[kind].singular, compatibility: 'compatible' }));
    return { query: rawQuery, direct: !!disc.direct, total: filtered.length, filteredOut: all.length - filtered.length, note: `Filter khusus ${KIND_META[kind].label}: MCP/Plugin/lainnya tidak ditampilkan.`, results: filtered, sources: disc.sources || {}, errors: disc.errors || [] };
  }
  function parseFrontmatter(text) {
    const m = String(text || '').match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
    if (!m) return { meta: {}, body: String(text || '') };
    const meta = {};
    for (const line of m[1].split('\n')) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0,i).trim()] = line.slice(i+1).trim().replace(/^["']|["']$/g,''); }
    return { meta, body: m[2] };
  }
  async function inspectLocalKind(kind, rawPath) {
    const requested = expandLocalPluginPath(rawPath);
    let stat; try { stat = await fsp.stat(requested); } catch { throw new HttpError(400, `Path tidak ditemukan: ${requested}`); }
    let file = null, pkg = null;
    if (stat.isDirectory()) {
      const names = kind === 'skills' ? ['SKILL.md','skill.md','index.md','README.md'] : kind === 'agents' ? ['AGENT.md','agent.md','index.md','README.md'] : ['COMMAND.md','command.md','index.md','README.md'];
      for (const n of names) { const f = path.join(requested, n); if (fs.existsSync(f)) { file = f; break; } }
      try { pkg = JSON.parse(await fsp.readFile(path.join(requested,'package.json'),'utf8')); } catch {}
      if (!file && pkg) file = path.join(requested,'package.json');
    } else {
      if (!/\.(md|json)$/i.test(requested) || /\.bak/i.test(requested)) throw new HttpError(400, `${KIND_META[kind].label} manual harus file .md (atau folder berisi .md/package.json), bukan .bak.`);
      file = requested;
    }
    let text = ''; try { text = await fsp.readFile(file,'utf8'); } catch {}
    const { meta, body } = parseFrontmatter(text);
    const baseName = stat.isDirectory() ? path.basename(requested) : path.basename(requested).replace(/\.(md|json)$/i,'');
    const name = sanitizeName(String(meta.name || pkg?.name?.split('/').pop() || baseName));
    const description = String(meta.description || pkg?.description || body.split('\n').find(l=>l.trim() && !l.startsWith('#'))?.trim() || '');
    const reasons = [];
    if (!file) reasons.push(`Tidak ditemukan file ${KIND_META[kind].label} (.md) di folder ini.`);
    if (kind === 'skills' && file && !/skill/i.test(path.basename(file)) && !meta.name && !/skill/i.test(text.slice(0,2000))) reasons.push('Tidak terdeteksi sebagai Skill (butuh SKILL.md atau frontmatter name/description). MCP/Plugin tidak diterima di sini.');
    if (kind === 'agents' && file && /mcp-server|modelcontextprotocol|opencode-plugin/i.test(text.slice(0,2000))) reasons.push('Terdeteksi MCP/Plugin, bukan Agent. Gunakan installer MCP/Plugin.');
    let duplicate = { registered: false, matches: [] };
    const home = process.env.HOME || '/data/data/com.termux/files/home';
    if (kind === 'skills' && fs.existsSync(path.join(home,'.config/opencode/skills',name))) duplicate = { registered: true, matches: [{ type:'global', name }] };
    if (kind === 'commands' && fs.existsSync(path.join(home,'.config/opencode/commands',name+'.md'))) duplicate = { registered: true, matches: [{ type:'global', name }] };
    if (kind === 'agents') { try { const doc = await getActiveConfigDoc(); const cfg = await readConfigFile(assertConfigPath(doc.path)); if (cfg.agent && cfg.agent[name]) duplicate = { registered: true, matches: [{ type:'config', name }] }; } catch {} }
    if (duplicate.registered) reasons.push(`Duplikat terdeteksi: ${KIND_META[kind].label} "${name}" sudah ada. Pilih hapus lama ganti baru, atau batal.`);
    return { kind, source: requested, file, name, packageName: name, version: String(pkg?.version || ''), description, compatible: reasons.length === 0, reasons, warnings: [], duplicate, meta, bodyPreview: body.slice(0, 600) };
  }
  async function registerLocalKind(kind, rawPath, options = {}) {
    if (options.consent !== true) throw new HttpError(400, 'Consent Submit wajib dicentang setelah preview.');
    let insp = await inspectLocalKind(kind, rawPath);
    const home = process.env.HOME || '/data/data/com.termux/files/home';
    if (insp.duplicate.registered && options.replaceDuplicate === true) {
      const backupDir = path.join(home,'.config/opencode',kind+'-backups','replace-'+Date.now());
      await fsp.mkdir(backupDir,{recursive:true});
      if (kind === 'skills') await fsp.rename(path.join(home,'.config/opencode/skills',insp.name), path.join(backupDir,insp.name)).catch(()=>{});
      if (kind === 'commands') await fsp.rename(path.join(home,'.config/opencode/commands',insp.name+'.md'), path.join(backupDir,insp.name+'.md')).catch(()=>{});
      if (kind === 'agents') { const doc = await getActiveConfigDoc(); const cp = assertConfigPath(doc.path); const cfg = await readConfigFile(cp); if (cfg.agent) delete cfg.agent[insp.name]; await backupConfig(cp); await writeConfigAtomic(cp,cfg); }
      insp = await inspectLocalKind(kind, rawPath);
    }
    if (!insp.compatible) throw new HttpError(422, `${KIND_META[kind].label} ditolak: ${insp.reasons.join(' ')}`);
    const text = await fsp.readFile(insp.file,'utf8');
    if (kind === 'skills') {
      const dir = path.join(home,'.config/opencode/skills',insp.name); await fsp.mkdir(dir,{recursive:true});
      await fsp.writeFile(path.join(dir,'SKILL.md'), text);
    } else if (kind === 'commands') {
      const dir = path.join(home,'.config/opencode/commands'); await fsp.mkdir(dir,{recursive:true});
      await fsp.writeFile(path.join(dir,insp.name+'.md'), text);
    } else {
      const doc = await getActiveConfigDoc(); const cp = assertConfigPath(doc.path); const cfg = await readConfigFile(cp);
      cfg.agent = cfg.agent || {};
      cfg.agent[insp.name] = { description: insp.description || insp.name, mode: insp.meta.mode || 'subagent', prompt: insp.bodyPreview ? (await fsp.readFile(insp.file,'utf8')).replace(/^---\n[\s\S]*?\n---\n?/,'') : text };
      await backupConfig(cp); await writeConfigAtomic(cp,cfg);
      try { await refreshOpencodeAgentRuntime({ reason: 'agent-local-register:'+insp.name }); } catch {}
    }
    return { ok: true, kind, name: insp.name, inspection: insp };
  }
  async function listKindItems(kind) {
    const home = process.env.HOME || '/data/data/com.termux/files/home';
    const items = [];
    if (kind === 'skills') {
      const dir = path.join(home,'.config/opencode/skills');
      try { for (const e of await fsp.readdir(dir,{withFileTypes:true})) { if (!e.isDirectory()) continue; let desc=''; try { const t=await fsp.readFile(path.join(dir,e.name,'SKILL.md'),'utf8'); desc=parseFrontmatter(t).meta.description||''; } catch {} items.push({ name:e.name, description:desc, source:'global' }); } } catch {}
    } else if (kind === 'commands') {
      const dir = path.join(home,'.config/opencode/commands');
      try { for (const f of await fsp.readdir(dir)) { if (!f.endsWith('.md')) continue; let desc=''; try { const t=await fsp.readFile(path.join(dir,f),'utf8'); desc=parseFrontmatter(t).meta.description||''; } catch {} items.push({ name:f.replace(/\.md$/,''), description:desc, source:'global' }); } } catch {}
    }
    return items.sort((a,b)=>a.name.localeCompare(b.name));
  }

  async function installKindFromSource(kind, rawSource, options = {}) {
    if (options.consent !== true) throw new HttpError(400, 'Consent Install wajib dicentang.');
    const source = String(rawSource || '').trim().replace(/%40/gi,'@').replace(/^git\+/,'').replace(/\.git$/,'');
    if (!source) throw new HttpError(400, 'Sumber wajib diisi.');
    const home = process.env.HOME || '/data/data/com.termux/files/home';
    const staging = path.join(home,'.local/share/opencode/kind-staging', kind+'-'+Date.now());
    await fsp.mkdir(staging,{recursive:true});
    const { execFile } = require('node:child_process');
    const run = (cmd,args) => new Promise((resolve,reject)=>execFile(cmd,args,{timeout:120000},(e,so,se)=>e?reject(new Error(cmd+' gagal: '+String(se||e.message).slice(0,300))):resolve(so)));
    let pkgName = '';
    const npmUrl = source.match(/^https?:\/\/(?:www\.)?npmjs\.com\/package\/((?:@[^/\s]+)?\/?[^/\s?#]+)/i);
    const ghUrl = source.match(/^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s#?]+)/i);
    const npmSpec = source.match(/^npm:(.+)$/i);
    try {
      if (ghUrl) {
        const repo = ghUrl[2].replace(/\.git$/,''); pkgName = repo;
        const zip = path.join(staging,'repo.zip');
        const res = await fetch(`https://codeload.github.com/${ghUrl[1]}/${repo}/zip/HEAD`);
        if (!res.ok) throw new HttpError(502, `Download GitHub gagal HTTP ${res.status}`);
        await fsp.writeFile(zip, Buffer.from(await res.arrayBuffer()));
        await run('unzip',['-q','-o',zip,'-d',staging]);
      } else {
        pkgName = npmUrl ? npmUrl[1] : npmSpec ? npmSpec[1].replace(/@[^@]+$/,'') : source;
        const metaRes = await fetch('https://registry.npmjs.org/'+encodeURIComponent(pkgName));
        if (!metaRes.ok) throw new HttpError(404, `Package npm "${pkgName}" tidak ditemukan.`);
        const meta = await metaRes.json();
        const ver = meta['dist-tags']?.latest; const tarball = meta.versions?.[ver]?.dist?.tarball;
        if (!tarball) throw new HttpError(502,'Tarball npm tidak ditemukan.');
        const res = await fetch(tarball); if (!res.ok) throw new HttpError(502,`Download npm gagal HTTP ${res.status}`);
        const tgz = path.join(staging,'pkg.tgz'); await fsp.writeFile(tgz, Buffer.from(await res.arrayBuffer()));
        await run('tar',['-xzf',tgz,'-C',staging]);
      }
      // find root (single subdir or package/)
      let root = staging;
      const entries = await fsp.readdir(staging,{withFileTypes:true});
      const dirs = entries.filter(e=>e.isDirectory());
      if (dirs.length === 1) root = path.join(staging,dirs[0].name);
      const walk = async (dir,depth=0) => { if (depth>4) return []; const out=[]; for (const e of await fsp.readdir(dir,{withFileTypes:true}).catch(()=>[])) { if (e.name==='node_modules'||e.name.startsWith('.git')) continue; const full=path.join(dir,e.name); if (e.isDirectory()) out.push(...await walk(full,depth+1)); else out.push(full); } return out; };
      const files = await walk(root);
      const installed = [];
      if (kind === 'skills') {
        const skillFiles = files.filter(f=>path.basename(f)==='SKILL.md');
        if (!skillFiles.length) throw new HttpError(422,'Tidak ditemukan SKILL.md di package ini. Bukan skill yang bisa diinstall.');
        for (const f of skillFiles) {
          const text = await fsp.readFile(f,'utf8'); const { meta } = parseFrontmatter(text);
          const name = sanitizeName(String(meta.name || path.basename(path.dirname(f)) || pkgName.split('/').pop()));
          const dest = path.join(home,'.config/opencode/skills',name);
          if (fs.existsSync(dest) && options.replaceDuplicate !== true) throw new HttpError(409,`Skill "${name}" sudah ada. Centang ganti lama atau batal.`);
          await fsp.mkdir(dest,{recursive:true}); await fsp.writeFile(path.join(dest,'SKILL.md'),text); installed.push(name);
        }
      } else if (kind === 'commands') {
        const cmdFiles = files.filter(f=>f.endsWith('.md') && /\/commands?\//.test(f));
        const use = cmdFiles.length ? cmdFiles : files.filter(f=>f.endsWith('.md') && !/readme|license|changelog/i.test(path.basename(f)));
        if (!use.length) throw new HttpError(422,'Tidak ditemukan file command .md di package ini.');
        const destDir = path.join(home,'.config/opencode/commands'); await fsp.mkdir(destDir,{recursive:true});
        for (const f of use.slice(0,50)) { const name=sanitizeName(path.basename(f).replace(/\.md$/,'')); const dest=path.join(destDir,name+'.md'); if (fs.existsSync(dest) && options.replaceDuplicate !== true) continue; await fsp.copyFile(f,dest); installed.push(name); }
        if (!installed.length) throw new HttpError(409,'Semua command sudah ada. Centang ganti lama atau batal.');
      } else {
        const agentFiles = files.filter(f=>f.endsWith('.md') && /\/agents?\//.test(f) && !/readme/i.test(path.basename(f)));
        const use = agentFiles.length ? agentFiles : files.filter(f=>f.endsWith('.md') && !/readme|license|changelog|skill/i.test(path.basename(f))).slice(0,5);
        if (!use.length) throw new HttpError(422,'Tidak ditemukan file agent .md di package ini.');
        const doc = await getActiveConfigDoc(); const cp = assertConfigPath(doc.path); const cfg = await readConfigFile(cp); cfg.agent = cfg.agent || {};
        for (const f of use.slice(0,30)) {
          const text = await fsp.readFile(f,'utf8'); const { meta, body } = parseFrontmatter(text);
          const name = sanitizeName(String(meta.name || path.basename(f).replace(/\.md$/,'')));
          if (cfg.agent[name] && options.replaceDuplicate !== true) continue;
          cfg.agent[name] = { description: String(meta.description || name), mode: meta.mode || 'subagent', prompt: body.trim() || text };
          installed.push(name);
        }
        if (!installed.length) throw new HttpError(409,'Semua agent sudah ada. Centang ganti lama atau batal.');
        await backupConfig(cp); await writeConfigAtomic(cp,cfg);
        try { await refreshOpencodeAgentRuntime({ reason:'agent-install:'+installed.join(',') }); } catch {}
      }
      return { ok:true, kind, source, packageName:pkgName, installed };
    } finally { await fsp.rm(staging,{recursive:true,force:true}).catch(()=>{}); }
  }
  async function inspectPluginSource(source) {
    let raw = String(source || '').trim();
    if (!raw) throw new HttpError(400, 'Sumber wajib diisi.');
    if (raw.length > 300) throw new HttpError(400, 'Sumber terlalu panjang.');
    const norm = normalizeSearchQuery(raw);
    if (norm.cleaned && norm.cleaned !== raw && !/^https?:\/\//i.test(raw) && !/^git\+https:/i.test(raw)) {
      if (norm.registryHint === 'npm') raw = `npm:${norm.cleaned}`;
      else raw = norm.cleaned;
    }
    let base;
    const npmUrlMatch = raw.match(/^https?:\/\/(?:www\.)?npmjs\.com\/package\/((?:@[^/\s]+\/)?[^/\s?#]+)(?:\/v\/([^/\s?#]+))?\/?(?:[?#].*)?$/i);
    if (npmUrlMatch) {
      const pkgName = decodeURIComponent(npmUrlMatch[1]);
      const ver = npmUrlMatch[2] ? decodeURIComponent(npmUrlMatch[2]) : '';
      base = await inspectNpm(raw, ver ? `${pkgName}@${ver}` : pkgName);
    } else if (/^npm:/i.test(raw)) {
      base = await inspectNpm(raw, raw.slice(4).trim());
    } else if (/^@[a-z0-9._-]+\/[a-z0-9._-]+(?:@[^\s]+)?$/i.test(raw)) {
      // Scoped npm package: @org/name
      try { base = await inspectNpm(raw, raw); } catch (e) {
        const msg = e instanceof HttpError ? e.message : (e && e.message ? e.message : 'Unknown error');
        throw new HttpError(e.status || 502, `Gagal inspeksi package npm "${raw}": ${msg}`);
      }
    } else if (/^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(raw)) {
      // GitHub owner/repo shorthand (tanpa https://)
      try { base = await inspectGit(`https://github.com/${raw}`); } catch (e) {
        const msg = e instanceof HttpError ? e.message : (e && e.message ? e.message : 'Unknown error');
        throw new HttpError(e.status || 502, `Gagal inspeksi GitHub repo "${raw}": ${msg}`);
      }
    } else if (/^[a-z0-9._-]+(?:@[^\s]+)?$/i.test(raw)) {
      // Plain npm package: lodash
      try { base = await inspectNpm(raw, raw); } catch (e) {
        const msg = e instanceof HttpError ? e.message : (e && e.message ? e.message : 'Unknown error');
        throw new HttpError(e.status || 502, `Gagal inspeksi package npm "${raw}": ${msg}`);
      }
    } else if (/^https?:\/\/(www\.)?github\.com\//i.test(raw) || /^git\+https:\/\/(www\.)?github\.com\//i.test(raw) || /^https?:\/\/(www\.)?gitlab\.com\//i.test(raw)) {
      base = await inspectGit(raw);
    } else if (/^\.[\\/]|^[\\/]|^[a-zA-Z]:[\\/]|~[\/]/.test(raw)) {
      try {
        base = await inspectLocalPlugin(raw);
      } catch (e) {
        const msg = e instanceof HttpError ? e.message : (e && e.message ? e.message : 'Unknown error');
        throw new HttpError(e.status || 400, `Gagal inspeksi plugin lokal: ${msg}`);
      }
    } else {
      throw new HttpError(400, 'Format sumber tidak didukung. Gunakan nama package npm, URL Git, atau path lokal.');
    }
    // Plugin-specific compatibility & conflict analysis
    const conflicts = [];
    const warnings = [];
    const canonicalId = canonicalPluginId(base.sourceType, base.installSpec || base.source, base.packageName || base.source);
    let duplicate = { registered: false, installed: false, canonicalId, matches: [] };
    try {
      const pluginList = await listPlugins();
      for (const p of pluginList.data || []) {
        const pName = String(p?.name || '');
        const pSource = String(p?.config?.source || p?.source || '');
        const pCanonical = canonicalPluginId(p?.sourceType || (pSource ? 'local' : 'npm'), pSource || pName, pName);
        const sameCanonical = canonicalId && pCanonical && canonicalId === pCanonical;
        const sameName = normalizePluginPackageName(pName) === normalizePluginPackageName(base.packageName);
        if (sameCanonical || sameName) {
          duplicate.registered = true;
          duplicate.matches.push({ type: 'registered-config', name: pName, canonicalId: pCanonical, match: sameCanonical ? 'canonicalId' : 'name' });
          warnings.push(`Plugin "${base.packageName}" sudah terdaftar di config${sameCanonical ? ' (canonicalId sama)' : ''}.`);
        }
      }
      const metas = await scanPluginInstallMetas();
      const isBackupDirName = (dirName) => /\.bak(\.|$)/i.test(String(dirName || '')) || /\.migration-/i.test(String(dirName || ''));
      for (const m of metas) {
        if (isBackupDirName(m.dirName)) {
          // backup/migration dirs are not active installs; ignore for duplicate block
          continue;
        }
        const metaCanonical = canonicalPluginId(m.meta?.sourceType || 'npm', m.meta?.source || m.meta?.package, m.meta?.package || m.meta?.name);
        const sameCanonical = canonicalId && metaCanonical && canonicalId === metaCanonical;
        const sameName = normalizePluginPackageName(m.meta?.package) === normalizePluginPackageName(base.packageName);
        if (sameCanonical || sameName) {
          duplicate.installed = true;
          duplicate.matches.push({ type: 'installed-metadata', dir: m.dirName, package: m.meta?.package, version: m.meta?.version, canonicalId: metaCanonical, match: sameCanonical ? 'canonicalId' : 'name' });
          warnings.push(`Plugin "${base.packageName}" sudah terinstal di disk (${m.dirName})${sameCanonical ? ' (canonicalId sama)' : ''}.`);
        }
      }
    } catch {}
    try { const globals = await scanGlobalPluginDuplicates(base.packageName); if (globals.length) { duplicate.global = true; duplicate.matches.push(...globals); warnings.push(`Plugin "${base.packageName}" sudah ada di global plugins (${globals.map(g=>g.file).join(', ')}).`); } } catch {}
    if (duplicate.registered || duplicate.installed || duplicate.global) {
      conflicts.push(`Duplikat terdeteksi (${canonicalId || base.packageName}): plugin sudah terpasang/terdaftar. Jangan instal ulang; gunakan update/uninstall.`);
    }

    const mcpDeps = base.dependencies || [];
    const nativeDeps = base.nativeDependencies || [];
    const allDeps = [...mcpDeps, ...nativeDeps].map(d => String(d).toLowerCase());
    if (allDeps.some(d => d === 'playwright' || d === 'playwright-core')) {
      conflicts.push('playwright/playwright-core tidak didukung di Termux (browser biner tidak tersedia).');
    }
    if (allDeps.some(d => d.includes('sqlite') || d === 'better-sqlite3')) {
      warnings.push('Native SQLite binding mungkin memerlukan build tools di Termux (REVIEW).');
    }

    // Security gate (plugin scope)
    const securityReasons = [];
    let securityGate = 'ALLOW';
    const hasScripts = Array.isArray(base.scripts) && base.scripts.some(s => /install|preinstall|postinstall|prepare/i.test(String(s)));
    if (hasScripts) { securityGate = 'WARN'; securityReasons.push('Package memiliki lifecycle scripts; installer memakai --ignore-scripts.'); }
    if ((nativeDeps || []).length > 0) { securityGate = 'REVIEW'; securityReasons.push('Ada native dependency; perlu review kompatibilitas Termux.'); }
    if ((allDeps || []).length > 50) { if (securityGate !== 'REVIEW' && securityGate !== 'BLOCK') securityGate = 'WARN'; securityReasons.push('Jumlah dependency besar; review supply-chain.'); }
    if (!base.license || base.license === 'tidak diketahui') { if (securityGate === 'ALLOW') securityGate = 'WARN'; securityReasons.push('Lisensi tidak diketahui.'); }
    if (!base.version || base.version === 'tidak diketahui') { if (securityGate === 'ALLOW') securityGate = 'WARN'; securityReasons.push('Versi tidak diketahui (integrity/provenance terbatas).'); }
    if (base.sourceType === 'local') {
      const localVerified = !!(base.metadataCompleteness?.sourceType === 'local' && base.local?.root && base.local?.entrypoint && Array.isArray(base.reasons) && base.reasons.length === 0);
      if (localVerified) {
        if (securityGate === 'ALLOW') securityGate = 'WARN';
        securityReasons.push('Sumber lokal diverifikasi otomatis (manifest+entrypoint+containment+isolated import). Review provenance sebelum install.');
      } else {
        securityGate = 'BLOCK';
        securityReasons.push(`Sumber lokal belum lolos verifikasi otomatis: ${(base.reasons||[]).join('; ') || 'manifest/entrypoint/import tidak valid'}.`);
      }
    }
    if (conflicts.length > 0) { securityGate = 'BLOCK'; securityReasons.push('Konflik/duplikat terdeteksi; install diblokir sampai dibersihkan.'); }
    if (String(base.integrity || '').toLowerCase() === 'failed') { securityGate = 'BLOCK'; securityReasons.push('Integrity check gagal.'); }
    if (Array.isArray(base.os) && base.os.length > 0 && !base.os.some((o) => ['android','linux','any','*'].includes(String(o).toLowerCase()))) {
      securityGate = 'BLOCK';
      securityReasons.push(`OS tidak didukung: ${base.os.join(', ')}`);
    }

    // Fase 2: load-test installed entrypoint (Periksa stage) — jika plugin sudah ada di disk,
    // coba dynamic import isolated. Gagal → compatible: false, ditolak sebelum install.
    let installedLoadEvidence = null;
    let staticSnippet = '';
    try {
      const metas = await scanPluginInstallMetas();
      for (const m of metas) {
        const meta = m.meta;
        if (normalizePluginPackageName(meta.package) === normalizePluginPackageName(base.packageName) && meta.entrypoint) {
          // safe static snippet read (no execution) for framework shape hints
          try {
            const ep = meta.entrypoint.endsWith('.ts') ? meta.entrypoint : meta.entrypoint;
            const jsCandidate = ep.endsWith('.ts') ? ep.replace(/\.ts$/, '.js') : ep;
            const readTarget = (await fsp.access(jsCandidate).then(()=>true).catch(()=>false)) ? jsCandidate : (await fsp.access(ep).then(()=>true).catch(()=>false) ? ep : null);
            if (readTarget) {
              const buf = await fsp.readFile(readTarget);
              staticSnippet = buf.toString('utf8').slice(0, 8000);
            }
          } catch {}
          const loadResult = await testEntrypointLoad(meta.entrypoint, 15000);
          installedLoadEvidence = { attempted: true, ok: !!loadResult.success, error: loadResult.success ? null : redactSecrets(loadResult.error) };
          if (!loadResult.success) {
            warnings.push(`Entrypoint terinstal ada tetapi load-test terisolasi gagal: ${redactSecrets(loadResult.error)}`);
            break;
          }
        }
      }
    } catch {}

    if (base.sourceType === 'local' && base.local?.entrypoint && !staticSnippet) {
      try { staticSnippet = (await fsp.readFile(base.local.entrypoint, 'utf8')).slice(0, 8000); } catch {}
    }

    // Framework classification (evidence-based). Never fabricate runtime OpenCode load.
    const framework = classifyPluginFramework({
      base,
      pkgJson: {
        name: base.packageName,
        description: base.description,
        keywords: base.keywords || [],
        dependencies: base.dependenciesMap || {},
        peerDependencies: base.peerDependencies || {},
        engines: base.enginesObj || {},
        dsh: base.dsh || null,
        bin: base.hasBin ? { _bin: true } : undefined,
      },
      sourceType: base.sourceType,
      isolatedLoad: installedLoadEvidence,
      staticSnippet,
    });

    // API setup schema/status (no secret values exposed)
    const apiSetup = buildPluginApiSetupSchema(base, null);
    let apiSetupStatus = apiSetup.status;
    if (apiSetup.schema.length > 0) {
      try {
        const doc = await getActiveConfigDoc();
        const cfg = await readConfigFile(assertConfigPath(doc.path));
        const pluginsArr = Array.isArray(cfg?.plugins) ? cfg.plugins : [];
        const found = pluginsArr.find(p => normalizePluginPackageName(p?.name) === normalizePluginPackageName(base.packageName));
        const opts = (found && found.options && typeof found.options === 'object') ? found.options : {};
        const present = apiSetup.schema.filter(f => Object.prototype.hasOwnProperty.call(opts, f.name) && String(opts[f.name] ?? '').trim() !== '');
        apiSetupStatus = present.length === 0 ? 'missing' : (present.length === apiSetup.schema.length ? 'configured' : 'missing');
      } catch {
        apiSetupStatus = 'unknown';
      }
    }

    if (framework.installEligibility === 'block-incompatible') {
      securityGate = 'BLOCK';
      securityReasons.push(`Klasifikasi framework: ${framework.kind} (${framework.confidence}). ${framework.reasons.join(' ')}`);
    } else if (framework.installEligibility === 'review' && securityGate === 'ALLOW') {
      securityGate = 'REVIEW';
      securityReasons.push(`Klasifikasi framework perlu review: ${framework.kind} (${framework.confidence}).`);
    }

    const localVerified = base.sourceType === 'local' && !!(base.metadataCompleteness?.sourceType === 'local' && base.local?.root && base.local?.entrypoint && Array.isArray(base.reasons) && base.reasons.length === 0);
    const compatible = conflicts.length === 0 && (base.sourceType !== 'local' || localVerified) && framework.installEligibility !== 'block-incompatible';
    const os = ['android', 'linux'];
    const cpu = [process.arch || 'unknown'];
    return {
      source: base.source,
      sourceType: base.sourceType,
      packageName: base.packageName || base.source,
      canonicalId,
      version: base.version || 'tidak diketahui',
      description: base.description || '',
      homepage: base.homepage || '',
      repository: base.repository || '',
      license: base.license || 'tidak diketahui',
      compatible,
      reasons: [...new Set([...(base.reasons || []).filter(r => !/tidak terdeteksi sebagai MCP server/i.test(String(r))), ...conflicts])],
      warnings: [...(base.warnings || []), ...warnings],
      duplicate,
      securityGate: { level: securityGate, reasons: securityReasons, noScripts: true, consentRequired: true },
      scripts: base.scripts || [],
      dependencies: base.dependencies || [],
      nativeDependencies: base.nativeDependencies || [],
      envHints: base.envHints || [],
      engines: base.engines || 'node',
      os,
      cpu,
      installSpec: base.installSpec,
      installPlan: {
        type: base.sourceType, spec: base.installSpec || base.packageName || base.source,
        transport: 'stdio', suggestedName: base.packageName || base.source, commandPreview: [],
      },
      metadataCompleteness: {
        hasVersion: !!(base.version && base.version !== 'tidak diketahui'),
        hasLicense: !!(base.license && base.license !== 'tidak diketahui'),
        hasEntrypointHint: !!(base.entryPoint || base.main || base.exports),
        hasIntegrity: false,
      },
      framework,
      apiSetupSchema: apiSetup.schema,
      apiSetupStatus,
      apiSetupSchemaCount: apiSetup.count,
      overrideIncompatible: false,
      overrideApplied: false,
      local: base.local || null,
      isolatedLoad: base.isolatedLoad || installedLoadEvidence || null,
    };
  }

  function logPluginJob(job, level, text) {
    const entry = { at: new Date().toISOString(), level, text };
    if (!Array.isArray(job.logs)) job.logs = [];
    job.logs.push(entry);
    if (job.logs.length > MAX_LOGS) job.logs = job.logs.slice(-MAX_LOGS);
  }

  async function acquirePluginMutationLock(label='mutation') {
    await fsp.mkdir(BACKUP_ROOT, { recursive: true });
    const lockPath = PLUGIN_MUTATION_LOCK_PATH;
    const staleMs = 120000;
    for (let i = 0; i < 40; i++) {
      try {
        const fd = await fsp.open(lockPath, 'wx');
        const payload = { pid: process.pid, label, at: nowIso() };
        await fd.writeFile(JSON.stringify(payload));
        await fd.close();
        return async () => { try { const cur = JSON.parse(await fsp.readFile(lockPath,'utf8')); if (cur && cur.pid === process.pid && cur.label === label) await fsp.unlink(lockPath); } catch { try { await fsp.unlink(lockPath); } catch {} } };
      } catch (e) {
        // stale lock?
        try {
          const st = await fsp.stat(lockPath);
          if (Date.now() - st.mtimeMs > staleMs) { await fsp.unlink(lockPath); continue; }
        } catch {}
        await new Promise(r => setTimeout(r, 250));
      }
    }
    throw new HttpError(409, 'Mutasi plugin sedang berjalan (lock aktif). Coba lagi.');
  }

  async function withPluginMutationLock(label, fn) {
    const release = await acquirePluginMutationLock(label);
    try {
      // lazy crash-recovery before any plugin mutation (install/uninstall/update)
      try { await reconcilePluginTransactions(); } catch {}
      return await fn();
    } finally { await release(); }
  }

  async function writePluginTx(tx) {
    await fsp.mkdir(PLUGIN_TX_DIR, { recursive: true, mode: 0o700 });
    const txPath = path.join(PLUGIN_TX_DIR, `${tx.id}.json`);
    const payload = { ...tx, at: tx.at || nowIso() };
    await fsp.writeFile(txPath, JSON.stringify(payload, null, 2));
    return txPath;
  }

  function isPathWithinRoot(targetPath, rootDir) {
    const resolved = path.resolve(targetPath);
    const root = path.resolve(rootDir) + path.sep;
    return resolved.startsWith(root);
  }

  async function computeDirFingerprint(dirPath, opts = {}) {
    const maxFiles = Number.isFinite(opts.maxFiles) ? opts.maxFiles : 2000;
    const exts = opts.exts || ['.js', '.json', '.cjs', '.mjs', '.ts'];
    const root = path.resolve(dirPath);
    const files = [];
    const walk = async (cur) => {
      if (files.length >= maxFiles) return;
      let entries;
      try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (files.length >= maxFiles) return;
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === 'node_modules' || ent.name === '.git') continue;
          await walk(full);
        } else if (ent.isFile()) {
          if (exts && !exts.includes(path.extname(ent.name))) continue;
          const rel = path.relative(root, full).split(path.sep).join('/');
          let st;
          try { st = await fsp.stat(full); } catch { continue; }
          files.push({ rel, size: st.size });
        }
      }
    };
    try {
      const exists = await fsp.stat(root).then(() => true).catch(() => false);
      if (!exists) return null;
      await walk(root);
      const h = crypto.createHash('sha256');
      for (const f of files) {
        h.update(f.rel);
        h.update('\0');
        h.update(String(f.size));
        h.update('\n');
      }
      h.update(`count:${files.length}\n`);
      return h.digest('hex');
    } catch {
      return null;
    }
  }

  async function removePluginDirIfOwned(targetDir, label) {
    if (!targetDir) return { removed: false, reason: 'empty' };
    const resolved = path.resolve(targetDir);
    const allowedRoots = [PLUGIN_STAGING_DIR, PLUGIN_INSTALL_ROOT].map(r => path.resolve(r) + path.sep);
    const ok = allowedRoots.some(root => resolved.startsWith(root));
    if (!ok) throw new HttpError(409, `Refusing to remove ${label || 'dir'} outside plugin root: ${resolved}`);
    // never remove the roots themselves
    if (path.resolve(resolved) === path.resolve(PLUGIN_INSTALL_ROOT) || path.resolve(resolved) === path.resolve(PLUGIN_STAGING_DIR)) {
      throw new HttpError(409, `Refusing to remove plugin root: ${resolved}`);
    }
    await fsp.rm(resolved, { recursive: true, force: true });
    return { removed: true, path: resolved };
  }

  let _pluginTxReconciled = false;
  async function reconcilePluginTransactions() {
    if (_pluginTxReconciled) return { reconciled: false, reason: 'already_ran' };
    _pluginTxReconciled = true;
    await fsp.mkdir(PLUGIN_TX_DIR, { recursive: true, mode: 0o700 }).catch(() => {});
    await fsp.mkdir(PLUGIN_STAGING_DIR, { recursive: true, mode: 0o700 }).catch(() => {});
    let entries = [];
    try { entries = await fsp.readdir(PLUGIN_TX_DIR, { withFileTypes: true }); } catch { entries = []; }
    const actions = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const txPath = path.join(PLUGIN_TX_DIR, ent.name);
      let tx = null;
      try { tx = JSON.parse(await fsp.readFile(txPath, 'utf8')); } catch { continue; }
      if (!tx || !tx.id) continue;
      const status = String(tx.status || '');
      // incomplete install tx: begin/staged/verified/promoted/failed (not committed/rolled_back)
      if (tx.action === 'install' && ['begin', 'staged', 'verified', 'promoted', 'failed'].includes(status)) {
        const stagingDir = tx.stagingDir;
        const finalDir = tx.finalDir;
        let removed = null;

        // If promotion already happened, prefer committing over deleting final.
        if (status === 'promoted' && finalDir && isPathWithinRoot(finalDir, PLUGIN_INSTALL_ROOT)) {
          const finalMetaPath = path.join(path.resolve(finalDir), '.oc-plugin-install.json');
          const finalMeta = await fsp.readFile(finalMetaPath, 'utf8').then(t => JSON.parse(t)).catch(() => null);
          const stagingExists = stagingDir && isPathWithinRoot(stagingDir, PLUGIN_STAGING_DIR)
            ? await fsp.stat(path.resolve(stagingDir)).then(() => true).catch(() => false)
            : false;
          if (stagingExists) {
            try { await fsp.rm(path.resolve(stagingDir), { recursive: true, force: true }); removed = stagingDir; } catch {}
          }
          if (finalMeta && finalMeta.package === tx.packageName && finalMeta.installDir === finalDir) {
            const committed = { ...tx, status: 'committed', recovered: true, recoveredFrom: status, recoveredAt: nowIso(), removedStagingDir: removed, note: 'Recovered promoted install as committed (final metadata verified).' };
            try { await fsp.writeFile(txPath, JSON.stringify(committed, null, 2)); } catch {}
            actions.push({ txId: tx.id, recoveredAs: 'committed', recoveredFrom: status, removedStagingDir: removed });
            continue;
          }
          // promoted but metadata missing/mismatch: leave final dir, mark failed (manual review) rather than deleting unknown final
          const failed = { ...tx, status: 'failed', recovered: true, recoveredFrom: status, recoveredAt: nowIso(), removedStagingDir: removed, note: 'Promoted tx incomplete and final metadata missing/mismatch; left final dir for manual review.' };
          try { await fsp.writeFile(txPath, JSON.stringify(failed, null, 2)); } catch {}
          actions.push({ txId: tx.id, recoveredAs: 'failed', recoveredFrom: status, removedStagingDir: removed });
          continue;
        }

        if (stagingDir) {
          try {
            if (isPathWithinRoot(stagingDir, PLUGIN_STAGING_DIR)) {
              await fsp.rm(path.resolve(stagingDir), { recursive: true, force: true });
              removed = stagingDir;
            }
          } catch (e) {
            actions.push({ txId: tx.id, error: String(e && e.message || e) });
          }
        }
        const rolled = { ...tx, status: 'rolled_back', rolledBackAt: nowIso(), recovered: true, recoveredFrom: status, removedStagingDir: removed };
        try { await fsp.writeFile(txPath, JSON.stringify(rolled, null, 2)); } catch {}
        actions.push({ txId: tx.id, recoveredFrom: status, removedStagingDir: removed });
      }
    }
    // also clean orphan staging dirs that have no tx record pointing to them (best effort)
    try {
      const stagingEntries = await fsp.readdir(PLUGIN_STAGING_DIR, { withFileTypes: true });
      const known = new Set();
      // re-read txs for known staging dirs
      try {
        const txFiles = await fsp.readdir(PLUGIN_TX_DIR).catch(() => []);
        for (const f of txFiles) {
          if (!f.endsWith('.json')) continue;
          try {
            const t = JSON.parse(await fsp.readFile(path.join(PLUGIN_TX_DIR, f), 'utf8'));
            if (t && t.stagingDir) known.add(path.resolve(t.stagingDir));
            // keep dirs for in-flight? no, reconciled only runs once at startup/lazy before mutation
          } catch {}
        }
      } catch {}
      for (const d of stagingEntries) {
        if (!d.isDirectory()) continue;
        const full = path.resolve(PLUGIN_STAGING_DIR, d.name);
        if (!known.has(full)) {
          // orphan staging dir - safe to remove because it's under staging root
          try { await fsp.rm(full, { recursive: true, force: true }); actions.push({ orphanStagingRemoved: d.name }); } catch {}
        }
      }
    } catch {}
    return { reconciled: true, actions };
  }

  const __pluginDiscoverCache = new Map(); // key -> {at, data}
  function __discoverCacheGet(key) {
    const v = __pluginDiscoverCache.get(key);
    if (!v) return null;
    if ((Date.now() - v.at) > 60000) { __pluginDiscoverCache.delete(key); return null; }
    return JSON.parse(JSON.stringify(v.data));
  }
  function __discoverCacheSet(key, data) {
    __pluginDiscoverCache.set(key, { at: Date.now(), data: JSON.parse(JSON.stringify(data)) });
    if (__pluginDiscoverCache.size > 50) {
      const oldest = [...__pluginDiscoverCache.entries()].sort((a,b)=>a[1].at-b[1].at)[0];
      if (oldest) __pluginDiscoverCache.delete(oldest[0]);
    }
  }

  async function discoverPlugins(rawQuery, opts = {}) {
    rawQuery = String(rawQuery || '').replace(/%40/gi,'@');
    const norm = normalizeSearchQuery(rawQuery);
    const q = String(norm.cleaned || rawQuery || '').trim();
    const limit = Math.max(1, Math.min(20, Number(opts.limit || 10)));
    const sourcesReq = Array.isArray(opts.sources) && opts.sources.length ? opts.sources.map(s=>String(s).toLowerCase()) : ['npm','github'];
    const wantNpm = sourcesReq.includes('npm');
    const wantGithub = sourcesReq.includes('github');
    const cacheKey = JSON.stringify({q:q.toLowerCase(), limit, wantNpm, wantGithub});
    const cached = __discoverCacheGet(cacheKey);
    if (cached) return { ...cached, cached: true };

    const out = { query: rawQuery || '', cleaned: q, sources: {}, results: [], partialFailure: false };
    // Direct source URL (npm package page / GitHub repo): exactly one result, from that source.
    if (/^https?:\/\/(?:www\.)?(?:npmjs\.com\/package\/|github\.com\/[^/\s]+\/[^/\s]+)/i.test(String(rawQuery || '').trim())) {
      const insp = await inspectPluginSource(String(rawQuery).trim());
      const isNpm = insp.sourceType === 'npm';
      const card = {
        id: insp.canonicalId, canonicalId: insp.canonicalId,
        name: insp.packageName, packageName: insp.packageName, version: insp.version,
        description: stripHtmlText(insp.description || ''), author: '', license: insp.license || '',
        downloadsWeekly: null, stars: null, forks: null, openIssues: null, updatedAt: null,
        keywords: insp.keywords || [], dependencies: insp.dependencies || [],
        npmUrl: isNpm ? `https://www.npmjs.com/package/${insp.packageName}` : null,
        repoUrl: insp.repository || null, homepage: insp.homepage || null,
        docsUrl: insp.homepage || insp.repository || null,
        source: isNpm ? 'npm' : 'github', sources: [isNpm ? 'npm' : 'github'],
        installed: !!insp.duplicate?.installed, registered: !!insp.duplicate?.registered,
        duplicate: !!(insp.duplicate?.installed || insp.duplicate?.registered),
        apiRequired: (insp.apiSetupSchemaCount || 0) > 0, apiSetupStatus: insp.apiSetupStatus,
        compatibility: { kind: insp.framework?.kind, confidence: insp.framework?.confidence, evidence: insp.framework?.evidence || [], reasons: insp.framework?.reasons || [], installEligibility: insp.framework?.installEligibility },
        installSpec: insp.installSpec || (isNpm ? `npm:${insp.packageName}@${insp.version}` : insp.source),
        matchScore: 100, matchReasons: ['direct-url'],
      };
      out.sources[card.source] = { ok: true, count: 1, direct: true };
      out.results = [card]; out.total = 1; out.limit = 1; out.offset = 0; out.direct = true;
      return out;
    }
    const cards = [];
    const errors = [];

    // load installed/registered state once for badges
    let installedMetas = [];
    let registeredPlugins = [];
    try { installedMetas = await scanPluginInstallMetas(); } catch {}
    try { const pl = await listPlugins(); registeredPlugins = Array.isArray(pl.data) ? pl.data : []; } catch {}
    const isBackupDirName = (dirName) => /\.bak(\.|$)/i.test(String(dirName || '')) || /\.migration-/i.test(String(dirName || ''));
    const activeMetas = installedMetas.filter(m => !isBackupDirName(m.dirName));

    const enrichCard = (card) => {
      const pkgName = String(card.packageName || card.name || '');
      const normName = normalizePluginPackageName(pkgName);
      const canonicalId = canonicalPluginId(card.sourceType || card.source || 'npm', card.installSpec || card.repoUrl || card.npmUrl || pkgName, pkgName);
      const installed = activeMetas.some(m => normalizePluginPackageName(m.meta?.package) === normName || normalizePluginPackageName(m.meta?.name) === normName);
      const registered = registeredPlugins.some(p => normalizePluginPackageName(p?.name) === normName);
      const duplicate = installed || registered;
      // framework classification from metadata only (no remote code exec)
      const framework = classifyPluginFramework({ base: card, pkgJson: { name: pkgName, description: card.description, keywords: card.keywords || [], peerDependencies: card.peerDependencies || {}, dependencies: card.dependenciesMap || {}, engines: card.enginesObj || {}, dsh: card.dsh || null, bin: card.hasBin ? {_bin:true}:undefined }, sourceType: card.sourceType || card.source });
      const apiSetup = buildPluginApiSetupSchema(card, null);
      const apiRequired = apiSetup.schema.length > 0 ? true : false;
      return {
        id: card.id || canonicalId || `${card.source||'src'}:${pkgName}`,
        canonicalId,
        name: pkgName,
        packageName: pkgName,
        version: card.version || '',
        description: stripHtmlText(card.description || ''),
        author: stripHtmlText(card.author || ''),
        license: card.license || '',
        downloadsWeekly: card.downloadsWeekly ?? null,
        stars: card.stars ?? null,
        forks: card.forks ?? null,
        openIssues: card.openIssues ?? null,
        updatedAt: card.updatedAt || null,
        keywords: Array.isArray(card.keywords) ? card.keywords.slice(0, 20) : [],
        dependencies: Array.isArray(card.dependencies) ? card.dependencies.slice(0, 30) : [],
        npmUrl: card.npmUrl || (card.source === 'npm' ? `https://www.npmjs.com/package/${encodeURIComponent(pkgName)}` : null),
        repoUrl: card.repoUrl || card.repository || card.homepage || null,
        homepage: card.homepage || null,
        docsUrl: card.docsUrl || card.homepage || card.repoUrl || card.repository || null,
        source: card.source || card.sourceType || 'unknown',
        sources: [card.source || card.sourceType || 'unknown'],
        installed,
        registered,
        duplicate,
        apiRequired,
        apiSetupStatus: apiSetup.status,
        compatibility: {
          kind: framework.kind,
          confidence: framework.confidence,
          evidence: framework.evidence,
          reasons: framework.reasons,
          installEligibility: framework.installEligibility,
        },
        installSpec: card.installSpec || (card.source === 'github' && card.repoFullName ? `https://github.com/${card.repoFullName}` : (card.source === 'npm' ? `npm:${pkgName}@${card.version || 'latest'}` : pkgName)),
        matchScore: Number(card.matchScore || 0),
        matchReasons: Array.isArray(card.matchReasons) ? card.matchReasons : [],
      };
    };

    // NPM source
    if (wantNpm) {
      const t0 = Date.now();
      try {
        const npmRes = await searchPackages(q, { registry: 'npm', limit });
        const npmCards = (npmRes.results || []).map(r => enrichCard({
          ...r,
          source: 'npm',
          sourceType: 'npm',
          packageName: r.packageName || r.name,
          keywords: r.keywords || [],
          npmUrl: `https://www.npmjs.com/package/${encodeURIComponent(r.packageName || r.name)}`,
          repoUrl: r.repository || null,
          homepage: r.homepage || null,
          docsUrl: r.homepage || r.repository || null,
          matchScore: r.matchScore || 0,
          matchReasons: r.matchReasons || [],
        }));
        cards.push(...npmCards);
        out.sources.npm = { ok: true, count: npmCards.length, tookMs: Date.now() - t0 };
      } catch (e) {
        out.sources.npm = { ok: false, count: 0, error: redactSecrets(e && e.message ? e.message : String(e)), tookMs: Date.now() - t0 };
        out.partialFailure = true;
      }
    } else {
      out.sources.npm = { ok: true, count: 0, skipped: true, tookMs: 0 };
    }

    // GitHub source
    if (wantGithub) {
      const t0 = Date.now();
      try {
        const ghQ = encodeURIComponent(`${q} in:name,description`);
        const gh = await fetchJson(`https://api.github.com/search/repositories?q=${ghQ}&per_page=${Math.min(limit, 10)}&sort=stars&order=desc`, {
          headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'oc-ecosystem-manager' },
        });
        const items = Array.isArray(gh?.items) ? gh.items : [];
        const ghCards = items.map(repo => {
          const full = String(repo.full_name || '');
          const pkgName = String(repo.name || full.split('/').pop() || '');
          return enrichCard({
            id: `github:${full}`,
            source: 'github',
            sourceType: 'github',
            name: pkgName,
            packageName: pkgName,
            version: '',
            description: String(repo.description || ''),
            author: String(repo.owner?.login || ''),
            license: String(repo.license?.spdx_id || ''),
            stars: repo.stargazers_count ?? null,
            forks: repo.forks_count ?? null,
            openIssues: repo.open_issues_count ?? null,
            updatedAt: repo.updated_at || repo.pushed_at || null,
            keywords: Array.isArray(repo.topics) ? repo.topics : [],
            dependencies: [],
            npmUrl: null,
            repoUrl: String(repo.html_url || `https://github.com/${full}`),
            homepage: repo.homepage || null,
            docsUrl: repo.homepage || String(repo.html_url || ''),
            installSpec: String(repo.html_url || `https://github.com/${full}`),
            repoFullName: full,
            matchScore: 10 + Math.min(30, Math.round((repo.stargazers_count || 0) / 50)),
            matchReasons: ['github-search'],
          });
        });
        cards.push(...ghCards);
        out.sources.github = { ok: true, count: ghCards.length, tookMs: Date.now() - t0 };
      } catch (e) {
        const msg = redactSecrets(e && e.message ? e.message : String(e));
        out.sources.github = { ok: false, count: 0, error: msg, tookMs: Date.now() - t0 };
        out.partialFailure = true;
      }
    } else {
      out.sources.github = { ok: true, count: 0, skipped: true, tookMs: 0 };
    }

    // dedupe by canonicalId/repoUrl/packageName
    const seen = new Set();
    const deduped = [];
    for (const c of cards) {
      const key = String(c.canonicalId || c.repoUrl || c.npmUrl || c.packageName || c.name).toLowerCase();
      if (seen.has(key)) {
        // merge sources
        const ex = deduped.find(x => String(x.canonicalId || x.repoUrl || x.npmUrl || x.packageName || x.name).toLowerCase() === key);
        if (ex) { ex.sources = [...new Set([...(ex.sources||[]), ...(c.sources||[])])]; }
        continue;
      }
      seen.add(key);
      deduped.push(c);
    }

    // simple ranking: matchScore + popularity/recency boost
    for (const c of deduped) {
      let boost = 0;
      if (typeof c.downloadsWeekly === 'number') boost += Math.min(20, Math.log10(c.downloadsWeekly + 1) * 4);
      if (typeof c.stars === 'number') boost += Math.min(20, Math.log10(c.stars + 1) * 5);
      if (c.updatedAt) { const ageDays = (Date.now() - Date.parse(c.updatedAt)) / 86400000; if (Number.isFinite(ageDays)) boost += ageDays < 30 ? 8 : ageDays < 180 ? 4 : 0; }
      c.matchScore = Number((Number(c.matchScore||0) + boost).toFixed(2));
      if (boost > 0) c.matchReasons = [...new Set([...(c.matchReasons||[]), 'popularity/recency'])];
    }
    deduped.sort((a,b)=> (b.matchScore-a.matchScore) || String(a.name).localeCompare(String(b.name)));
    out.results = deduped.slice(0, limit);
    out.total = deduped.length;
    out.limit = limit;
    out.offset = 0;
    __discoverCacheSet(cacheKey, out);
    return out;
  }

  async function startPluginInstall(source, options = {}) {
    let inspection = await inspectPluginSource(source);
    if ((inspection.duplicate?.registered || inspection.duplicate?.installed || inspection.duplicate?.global) && options?.replaceDuplicate === true) {
      await removePluginDuplicates(inspection.packageName);
      inspection = await inspectPluginSource(source);
    }
    const overrideIncompatible = options?.overrideIncompatible === true;
    const confirmRisk = options?.confirmRisk === true;
    const autoRegister = options?.autoRegister !== false; // default true (directive): auto-register after verified install
    const frameworkBlock = inspection?.framework?.installEligibility === 'block-incompatible';
    const overrideApplied = !!(frameworkBlock && overrideIncompatible && confirmRisk);
    if (overrideApplied) {
      inspection.overrideApplied = true;
      inspection.overrideIncompatible = true;
      inspection.warnings = [...(inspection.warnings || []), 'Override risiko diterapkan operator; klasifikasi tetap tidak berubah.'];
      try { logPluginJob && null; } catch {}
    }
    if (!inspection.compatible && !(overrideApplied)) {
      const why = [...(inspection.reasons || []), ...((inspection.framework?.reasons) || [])].filter(Boolean).join(' ');
      throw new HttpError(422, `Sumber tidak kompatibel: ${why || 'blocked'}`);
    }
    // security gate block still applies except explicit override for framework-only block
    if (inspection?.securityGate?.level === 'BLOCK') {
      const onlyFrameworkBlock = frameworkBlock && (inspection.securityGate.reasons || []).every(r => /Klasifikasi framework|Konflik\/duplikat/i.test(String(r)) === false ? /Klasifikasi framework/.test(String(r)) : true);
      const blockReasons = (inspection.securityGate.reasons||[]).join(' ');
      const isOnlyFrameworkReason = frameworkBlock && (inspection.securityGate.reasons||[]).length > 0 && (inspection.securityGate.reasons||[]).every(r => /Klasifikasi framework|installEligibility|DSH\/Cordis|bukan plugin OpenCode/i.test(String(r)));
      if (!(overrideApplied && isOnlyFrameworkReason)) {
        // if duplicate/conflict, never override
        if (inspection?.duplicate?.registered || inspection?.duplicate?.installed || inspection?.duplicate?.global) {
          throw new HttpError(422, `Diblokir security gate: ${blockReasons}`);
        }
        if (!overrideApplied) throw new HttpError(422, `Diblokir security gate: ${blockReasons}`);
      }
    }
    // Block duplicate install at Install path (not just Periksa)
    if (inspection?.duplicate?.registered || inspection?.duplicate?.installed || inspection?.duplicate?.global) {
      throw new HttpError(409, `Duplikat terdeteksi: plugin "${inspection.packageName}" sudah ada (config/install/global). Pilih: hapus plugin lama ganti yang baru, atau batal.`);
    }
    const doc = await getActiveConfigDoc();
    const config = await readConfigFile(doc.path);
    const plugins = ensurePlugins(config);
    const normName = normalizePluginPackageName(inspection.packageName);
    const canonicalId = inspection.canonicalId || canonicalPluginId(inspection.sourceType, inspection.installSpec || inspection.source, inspection.packageName);
    const registeredDup = plugins.some((p) => {
      const pName = String(p?.name || '');
      const pSource = String(p?.source || '');
      const pCanonical = canonicalPluginId(p?.sourceType || (pSource ? 'local' : 'npm'), pSource || pName, pName);
      return (canonicalId && pCanonical && canonicalId === pCanonical) || normalizePluginPackageName(pName) === normName;
    });
    if (registeredDup) {
      throw new HttpError(409, `Plugin "${inspection.packageName}" sudah terdaftar. Gunakan nama lain atau hapus terlebih dahulu.`);
    }

    const idempotencyKey = (options && typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()) ? options.idempotencyKey.trim().slice(0, 200) : null;
    const activeStatuses = ['queued','inspecting','installing','verifying','configuring','initializing','repairing','blocked'];
    // idempotency: same key + canonicalId returns existing job
    if (idempotencyKey) {
      const sameKey = [...pluginJobs.values()].find(job => job.idempotencyKey === idempotencyKey && job.canonicalId === canonicalId);
      if (sameKey) {
        return { jobId: sameKey.id, deduped: true, idempotencyKey };
      }
    }
    // dedupe active job for same canonical id/package
    const activeSame = [...pluginJobs.values()].find(job => {
      if (!activeStatuses.includes(job.status)) return false;
      const sameCanonical = canonicalId && job.canonicalId && canonicalId === job.canonicalId;
      const samePkg = normalizePluginPackageName(job.packageName) === normName;
      return sameCanonical || samePkg;
    });
    if (activeSame) {
      return { jobId: activeSame.id, deduped: true, idempotencyKey: activeSame.idempotencyKey || idempotencyKey || null };
    }
    const activeJobs = [...pluginJobs.values()].filter(job => activeStatuses.includes(job.status)).length;
    if (activeJobs >= 2) throw new HttpError(429, 'Maksimal 2 instalasi plugin berjalan bersamaan.');
    const id = crypto.randomUUID();
    const job = {
      id, status: 'queued', source: inspection.source, sourceType: inspection.sourceType,
      packageName: inspection.packageName, canonicalId, version: inspection.version, logs: [],
      stages: [{ stage: 'queued', status: 'ok', at: new Date().toISOString(), evidence: 'job created' }],
      result: null, error: null, installDir: null, stagingDir: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(), cancelled: false, inspection, repairActions: [],
      idempotencyKey,
      overrideApplied: inspection?.overrideApplied === true,
      autoRegister,
      manualCleanupDir: typeof options?.manualCleanupDir === 'string' ? options.manualCleanupDir : null,
      manualOriginalSource: typeof options?.manualOriginalSource === 'string' ? options.manualOriginalSource : null,
    };
    pluginJobs.set(id, job);
    try { logPluginJob(job, 'info', `Install plugin queued: ${inspection.packageName}@${inspection.version}${idempotencyKey ? ` (idempotencyKey=${idempotencyKey})` : ''}`); } catch {}
    void runPluginInstallJob(job);
    return { jobId: id, idempotencyKey };
  }

  function publicPluginJob(job) {
    return {
      id: job.id, status: job.status,
      source: job.source, sourceType: job.sourceType,
      packageName: job.packageName, version: job.version,
      logs: job.logs, result: job.result, error: job.error,
      errorClass: job.errorClass || null,
      repairActions: Array.isArray(job.repairActions) ? job.repairActions : [],
      pendingInput: job.pendingInput || null,
      installDir: job.installDir || null,
      createdAt: job.createdAt, updatedAt: job.updatedAt,
      stages: Array.isArray(job.stages) ? job.stages : [],
      overrideApplied: job.overrideApplied === true,
      canonicalId: job.canonicalId || null,
      autoRegister: job.autoRegister !== false,
      autoRegisterResult: job.result?.autoRegister || null,
    };
  }

  async function runPluginInstallJob(job) {
    const now = () => new Date().toISOString();
    const pushStage = (stage, status, evidence, error) => {
      if (!Array.isArray(job.stages)) job.stages = [];
      job.stages.push({ stage, status, at: now(), evidence: evidence || null, ...(error ? { error: redactSecrets(String(error)) } : {}) });
      if (job.stages.length > 50) job.stages = job.stages.slice(-50);
    };
    const setStatus = (s, lifecycle) => {
      job.status = s; job.updatedAt = now(); if (lifecycle) job.lifecycle = lifecycle;
      try { logPluginJob(job, 'info', `Status: ${s}`); } catch {};
      const stageStatus = (s === 'failed' || s === 'error') ? 'failed' : (s === 'cancelled' ? 'cancelled' : (s === 'blocked' ? 'blocked' : 'ok'));
      pushStage(s, stageStatus, `status=${s}`);
    };
    job.txId = job.txId || `tx_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const txBase = () => ({ id: job.txId, action: 'install', packageName: job.packageName, canonicalId: job.canonicalId || null, jobId: job.id });
    let stagingDir = null;
    let finalDir = null;
    let promoted = false;

    const rollbackStaging = async (reason, extra = {}) => {
      let rollbackHash = null;
      if (stagingDir) {
        rollbackHash = await computeDirFingerprint(stagingDir).catch(() => null);
        await removePluginDirIfOwned(stagingDir, 'staging dir').catch((e) => {
          try { logPluginJob(job, 'warn', `Gagal hapus staging saat rollback: ${redactSecrets(e && e.message ? e.message : e)}`); } catch {}
        });
      }
      // defensive: if somehow a partial final dir exists but promotion not completed, remove only owned staging; never touch final unless we created it post-promote (not possible here)
      await writePluginTx({ ...txBase(), status: 'rolled_back', at: now(), stagingDir, finalDir, reason, rollbackHash, ...extra }).catch(() => {});
      job.stagingDir = null;
      return rollbackHash;
    };

    try {
      await withPluginMutationLock(`install:${job.packageName}`, async () => {
        if (job.cancelled) {
          setStatus('cancelled', 'CANCELLED');
          job.error = 'Dibatalkan oleh pengguna.';
          await writePluginTx({ ...txBase(), status: 'rolled_back', at: now(), reason: 'cancelled_before_start' }).catch(() => {});
          return;
        }
        await fsp.mkdir(PLUGIN_INSTALL_ROOT, { recursive: true, mode: 0o700 });
        await fsp.mkdir(PLUGIN_STAGING_DIR, { recursive: true, mode: 0o700 });
        const slug = String(job.packageName).replace(/[^a-z0-9_-]/gi, '-').toLowerCase();
        stagingDir = path.join(PLUGIN_STAGING_DIR, job.txId);
        finalDir = path.join(PLUGIN_INSTALL_ROOT, `${slug}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
        job.stagingDir = stagingDir;
        job.installDir = finalDir; // intended final location; only valid after promotion
        await writePluginTx({ ...txBase(), status: 'begin', at: now(), stagingDir, finalDir });
        setStatus('installing', 'INSTALLING');
        await fsp.mkdir(stagingDir, { recursive: true, mode: 0o700 });
        await writePluginTx({ ...txBase(), status: 'staged', at: now(), stagingDir, finalDir });
        logPluginJob(job, 'info', `Direktori staging: ${stagingDir}`);

        // npm install with --ignore-scripts (into staging, never final)
        const spec = job.inspection?.installSpec || job.source || job.packageName;
        const npmArgs = ['install', spec, '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', stagingDir];
        logPluginJob(job, 'info', `Menjalankan: npm ${npmArgs.join(' ')}`);
        const child = spawn(NODE_BIN, [NPM_CLI, ...npmArgs], { cwd: stagingDir, stdio: ['pipe', 'pipe', 'pipe'] });
        job.child = child;
        child.stdout.on('data', d => { try { logPluginJob(job, 'info', redactSecrets(d.toString().trim())); } catch {} });
        child.stderr.on('data', d => { try { logPluginJob(job, 'warn', redactSecrets(d.toString().trim())); } catch {} });
        const exitCode = await new Promise(resolve => child.on('close', resolve));
        job.child = null;
        if (job.cancelled) {
          await rollbackStaging('cancelled_after_install');
          setStatus('cancelled', 'CANCELLED');
          job.error = 'Dibatalkan oleh pengguna.';
          logPluginJob(job, 'warn', 'Job dibatalkan; staging di-rollback.');
          return;
        }
        if (exitCode !== 0) throw new Error(`npm install exit code ${exitCode}`);

        // Materialize local/file: installs: npm may create a symlink under node_modules pointing to source.
        // For deterministic, self-contained install, replace symlink with a real copy (no symlink escape).
        const pkgDir = path.join(stagingDir, 'node_modules', ...String(job.packageName).split('/'));
        try {
          const lst = await fsp.lstat(pkgDir);
          if (lst.isSymbolicLink()) {
            const linkTarget = await fsp.realpath(pkgDir);
            // safety: only materialize when source is a real directory and looks like the intended package.
            const stTarget = await fsp.stat(linkTarget).catch(() => null);
            if (!stTarget || !stTarget.isDirectory()) throw new Error('Symlink package target tidak valid.');
            const targetPkgPath = path.join(linkTarget, 'package.json');
            const targetPkgBuf = await fsp.readFile(targetPkgPath).catch(() => null);
            if (!targetPkgBuf) throw new Error('Symlink package target tidak memiliki package.json (ditolak).');
            let targetPkg = null;
            try { targetPkg = JSON.parse(targetPkgBuf.toString('utf8')); } catch { throw new Error('package.json target symlink tidak valid.'); }
            const targetName = String(targetPkg?.name || '').trim();
            if (normalizePluginPackageName(targetName) !== normalizePluginPackageName(job.packageName)) {
              throw new Error(`Symlink package target name mismatch (${redactSecrets(targetName)} != ${redactSecrets(job.packageName)}).`);
            }
            // containment: target must not be filesystem root and must not escape into unsafe system dirs
            const dangerousRoots = ['/', '/system', '/proc', '/dev', '/etc', '/data/data/com.termux/files/usr/bin'];
            if (dangerousRoots.includes(linkTarget)) throw new Error('Symlink package target berada di path sistem berbahaya.');
            const tmpCopy = `${pkgDir}.__materializing__`;
            await fsp.rm(tmpCopy, { recursive: true, force: true }).catch(() => {});
            await fsp.cp(linkTarget, tmpCopy, { recursive: true, dereference: true, force: true, errorOnExist: false, filter: (src) => {
              const base = path.basename(src);
              if (base === 'node_modules' || base === '.git') return false;
              return true;
            }});
            await fsp.rm(pkgDir, { recursive: true, force: true });
            await fsp.rename(tmpCopy, pkgDir);
            logPluginJob(job, 'info', 'Self-heal: symlink package lokal dimaterialisasi menjadi salinan nyata (deterministik, terverifikasi name match).');
          }
        } catch (e) {
          // If materialization fails, continue with original layout; later containment/entrypoint checks will fail safely.
          logPluginJob(job, 'warn', `Materialize local package warning: ${redactSecrets(e && e.message ? e.message : e)}`);
        }

        setStatus('verifying', 'VERIFYING');
        // Read package.json for fingerprint from staging
        const pkgJsonPath = path.join(stagingDir, 'node_modules', ...String(job.packageName).split('/'), 'package.json');
        let installedVersion = 'tidak diketahui';
        let stagingEntrypoint = null;
        const pkgBuf = await fsp.readFile(pkgJsonPath);
        const pkg = JSON.parse(pkgBuf.toString('utf8'));
        installedVersion = String(pkg.version || 'tidak diketahui');
        if (typeof pkg.main === 'string') stagingEntrypoint = path.join(stagingDir, 'node_modules', ...String(job.packageName).split('/'), pkg.main);
        else stagingEntrypoint = path.join(stagingDir, 'node_modules', ...String(job.packageName).split('/'), 'dist/index.js');

        // Fase 2: ensure executable .js entrypoint (auto-compile .ts during install only) in staging
        stagingEntrypoint = await ensureExecutableEntrypoint(stagingEntrypoint, stagingDir);
        // Fase 2: dynamic import load test — MUST NOT leave staging behind on failure
        const loadResult = await testEntrypointLoad(stagingEntrypoint, 15000);
        if (!loadResult || loadResult.success !== true) {
          throw new Error('Load test failed: ' + redactSecrets(String(loadResult?.error || 'unknown')));
        }

        // Prepare final entrypoint path (same relative location, final root)
        let finalEntrypoint = stagingEntrypoint.startsWith(stagingDir)
          ? path.join(finalDir, stagingEntrypoint.slice(stagingDir.length + 1))
          : stagingEntrypoint;
        // Self-healing (safe/deterministic): if mapped path is missing but entrypoint exists in staging,
        // resolve by real containment under staging then remap to final. Handles local/npm layout drift.
        const stagingEntryExists = await fsp.access(stagingEntrypoint).then(() => true).catch(() => false);
        if (!stagingEntryExists) {
          throw new Error(`Entrypoint staging tidak ditemukan sebelum promote: ${redactSecrets(String(stagingEntrypoint))}`);
        }
        const realStagingRoot = await fsp.realpath(stagingDir).catch(() => stagingDir);
        const realStagingEntry = await fsp.realpath(stagingEntrypoint).catch(() => null);
        if (!realStagingEntry || !(realStagingEntry === realStagingRoot || realStagingEntry.startsWith(realStagingRoot + path.sep))) {
          throw new Error('Entrypoint staging keluar dari stagingDir (containment gagal).');
        }
        const relEntry = path.relative(realStagingRoot, realStagingEntry);
        if (!relEntry || relEntry.startsWith('..') || path.isAbsolute(relEntry)) {
          throw new Error('Entrypoint staging relatif tidak aman.');
        }
        finalEntrypoint = path.join(finalDir, relEntry);
        // Extra safe self-heal for local/npm layouts: verify mapped candidate exists in staging by relative path.
        const stagingMapped = path.join(stagingDir, relEntry);
        if (!(await fsp.access(stagingMapped).then(()=>true).catch(()=>false))) {
          throw new Error(`Entrypoint staging (mapped) tidak ditemukan: ${redactSecrets(relEntry)}`);
        }

        const canonicalId = job.canonicalId || canonicalPluginId(job.sourceType, job.source, job.packageName);
        const metadata = {
          schema: 'oc-plugin-install/v1',
          package: job.packageName,
          canonicalId,
          version: installedVersion,
          latestVersion: job.inspection?.version || 'tidak diketahui',
          source: job.source,
          sourceType: job.sourceType,
          installDir: finalDir,
          entrypoint: finalEntrypoint,
          installedAt: now(),
          engine: 'node',
          os: process.platform,
          arch: process.arch,
          managedBy: 'oc-plugin-manager',
          ownership: { managed: true, proof: 'oc-plugin-install.json schema oc-plugin-install/v1' },
          provenance: { source: job.source, sourceType: job.sourceType, requestedSpec: job.source, fetchedAt: now(), installSpec: job.inspection?.installSpec || job.source },
          integrity: job.inspection?.metadataCompleteness?.hasIntegrity ? (job.inspection.integrity || 'unknown') : 'unknown',
          securityGate: job.inspection?.securityGate || null,
          tx: job.txId || null,
        };
        await fsp.writeFile(path.join(stagingDir, '.oc-plugin-install.json'), JSON.stringify(metadata, null, 2));
        await writePluginTx({ ...txBase(), status: 'verified', at: now(), stagingDir, finalDir, version: installedVersion, entrypoint: finalEntrypoint });

        if (job.cancelled) {
          await rollbackStaging('cancelled_before_promote');
          setStatus('cancelled', 'CANCELLED');
          job.error = 'Dibatalkan oleh pengguna.';
          logPluginJob(job, 'warn', 'Job dibatalkan sebelum promote; staging di-rollback.');
          return;
        }

        // Atomic promotion: staging -> final
        await fsp.rename(stagingDir, finalDir);
        promoted = true;
        job.stagingDir = null;
        job.installDir = finalDir;
        await writePluginTx({ ...txBase(), status: 'promoted', at: now(), stagingDir, finalDir, version: installedVersion, entrypoint: finalEntrypoint });

        // verify metadata read-back from final location
        const metaReadBack = JSON.parse(await fsp.readFile(path.join(finalDir, '.oc-plugin-install.json'), 'utf8'));
        if (metaReadBack.package !== job.packageName || metaReadBack.installDir !== finalDir) {
          // rollback promoted final (owned, metadata proves ownership) to avoid broken leftover
          await removePluginDirIfOwned(finalDir, 'post-promote metadata mismatch rollback').catch(() => {});
          promoted = false;
          job.installDir = null;
          await writePluginTx({ ...txBase(), status: 'rolled_back', at: now(), stagingDir, finalDir, reason: 'metadata_readback_mismatch', error: 'metadata mismatch' }).catch(() => {});
          throw new Error('Verifikasi metadata instalasi gagal (read-back mismatch setelah promote). Instalasi di-rollback otomatis.');
        }
        // verify final entrypoint exists (with deterministic self-heal: locate by relEntry under finalDir)
        let finalEntryExists = await fsp.access(finalEntrypoint).then(() => true).catch(() => false);
        if (!finalEntryExists) {
          const healed = path.join(finalDir, relEntry);
          const healedOk = await fsp.access(healed).then(() => true).catch(() => false);
          if (healedOk) {
            finalEntrypoint = healed;
            metaReadBack.entrypoint = healed;
            await fsp.writeFile(path.join(finalDir, '.oc-plugin-install.json'), JSON.stringify(metaReadBack, null, 2));
            finalEntryExists = true;
            logPluginJob(job, 'warn', `Self-heal: entrypoint final dipetakan ulang ke ${redactSecrets(relEntry)}`);
          }
        }
        if (!finalEntryExists) {
          // rollback promoted final automatically (owned install dir). No manual review for recoverable/known bad promote.
          await removePluginDirIfOwned(finalDir, 'post-promote missing entrypoint rollback').catch(() => {});
          promoted = false;
          job.installDir = null;
          await writePluginTx({ ...txBase(), status: 'rolled_back', at: now(), stagingDir, finalDir, reason: 'missing_final_entrypoint', error: 'entrypoint missing after promote', entrypoint: finalEntrypoint }).catch(() => {});
          throw new Error(`Entrypoint final tidak ditemukan setelah promote: ${redactSecrets(finalEntrypoint)}. Instalasi di-rollback otomatis (tanpa manual review).`);
        }

        // post-promote duplicate recheck (safety): if another active dir exists for same canonical package, fail.
        try {
          const metasAfter = await scanPluginInstallMetas();
          const normPkg = normalizePluginPackageName(job.packageName);
          const isBackupDirName = (dirName) => /\.bak(\.|$)/i.test(String(dirName || '')) || /\.migration-/i.test(String(dirName || ''));
          const activeOthers = metasAfter.filter(m => {
            if (isBackupDirName(m.dirName)) return false;
            const same = normalizePluginPackageName(m.meta?.package) === normPkg || normalizePluginPackageName(m.meta?.name) === normPkg;
            const sameDir = path.resolve(path.join(PLUGIN_INSTALL_ROOT, m.dirName)) === path.resolve(finalDir);
            return same && !sameDir;
          });
          if (activeOthers.length > 0) {
            // rollback promoted dir (owned by this job)
            await removePluginDirIfOwned(finalDir, 'post-promote duplicate rollback').catch(() => {});
            promoted = false;
            job.installDir = null;
            await writePluginTx({ ...txBase(), status: 'rolled_back', at: now(), stagingDir, finalDir, reason: 'post_promote_duplicate_detected', duplicates: activeOthers.map(m=>m.dirName) }).catch(() => {});
            throw new Error(`Duplikat terdeteksi setelah promote (${activeOthers.map(m=>m.dirName).join(', ')}). Instalasi di-rollback.`);
          }
        } catch (e) {
          if (String(e && e.message || '').includes('Duplikat terdeteksi setelah promote')) throw e;
          // non-fatal check error: log and continue
          try { logPluginJob(job, 'warn', `Post-promote duplicate recheck warning: ${redactSecrets(e && e.message ? e.message : e)}`); } catch {}
        }

        // Compute OpenCode-core loadable package directory (schema requires plugins[] entry string|{package:string,...};
        // package must be an absolute DIRECTORY target with resolvable server entrypoint, not a file).
        const loadablePackageDir = resolvePluginLoadableDir({ installDir: finalDir, packageName: job.packageName, entrypoint: finalEntrypoint });
        if (loadablePackageDir) {
          logPluginJob(job, 'info', `Loadable package dir (core schema target): ${redactSecrets(loadablePackageDir)}`);
        } else {
          logPluginJob(job, 'warn', 'Loadable package dir tidak dapat ditentukan; entry config akan ditulis tanpa field package (runtime supervisor mungkin tidak memuat).');
        }

        // Auto-register (default on, opt-out autoRegister:false). Safe/idempotent: config lock+backup+read-back.
        let autoRegisterResult = { attempted: false, ok: false, status: 'skipped', reason: 'autoRegister disabled' };
        if (job.autoRegister !== false) {
          setStatus('registering', 'AUTO_REGISTER');
          try {
            const doc = await getActiveConfigDoc();
            const targetPath = assertConfigPath(doc?.path);
            const ar = await withConfigLock(async () => {
              const config = await readConfigFile(targetPath);
              config.plugins = ensurePlugins(config);
              const name = String(job.packageName || '').trim();
              const norm = normalizePluginPackageName(name);
              const existingIdx = config.plugins.findIndex((p) => normalizePluginPackageName(p?.name) === norm);
              if (existingIdx >= 0) {
                // Entry sudah ada (idempotent). Config bookkeeping-only: tidak menambahkan/mengubah field package,
                // karena package menciptakan dual load path (config + filesystem-discovery shim) → duplikat.
                return { ok: true, status: 'already_registered', evidence: `Entry sudah ada (${name}), idempotent skip (bookkeeping-only, tanpa field package)` };
              }
              const dup = config.plugins.find((p) => normalizePluginPackageName(p?.name) === norm || (canonicalPluginId('npm', p?.name, p?.name) === canonicalId && canonicalId));
              if (dup) {
                // Duplikat nama terdeteksi. Config bookkeeping-only: tidak menambahkan field package,
                // idempotent skip (tidak menimpa entri berbeda).
                return { ok: true, status: 'already_registered', evidence: `Duplikat config terdeteksi (${dup.name}), idempotent skip (bookkeeping-only, tanpa field package)` };
              }
              const entry = { name, source: 'installer', enabled: true, options: {} };
              // Bookkeeping-only: tidak menulis field package ke config (shim ditulis dari install dir di bawah).
              config.plugins.push(entry);
              const backupPath = await backupConfig(targetPath);
              await writeConfigAtomic(targetPath, config);
              const verify = await readConfigFile(targetPath);
              const verifyArr = ensurePlugins(verify);
              const ok = verifyArr.some((p) => normalizePluginPackageName(p?.name) === norm);
              if (!ok) throw new Error('Verifikasi read-back config gagal setelah auto-register.');
              return { ok: true, status: 'registered', evidence: `Entry config ditambahkan (name=${name}, bookkeeping-only tanpa field package)`, backupPath: path.basename(backupPath || '') };
            });
            autoRegisterResult = { attempted: true, ...ar };
            logPluginJob(job, 'info', `Auto-register: ${ar.status} - ${ar.evidence}`);
          } catch (e) {
            autoRegisterResult = { attempted: true, ok: false, status: 'failed', reason: redactSecrets(String(e && e.message ? e.message : e)) };
            logPluginJob(job, 'warn', `Auto-register gagal (install tetap terpasang, config perlu review manual): ${autoRegisterResult.reason}`);
          }
        } else {
          logPluginJob(job, 'info', 'Auto-register dilewati (opt-out).');
        }
        // record stage
        try {
          job.stages = Array.isArray(job.stages) ? job.stages : [];
          job.stages.push({ stage: 'auto-register', status: autoRegisterResult.ok ? 'ok' : (autoRegisterResult.status === 'skipped' ? 'skipped' : 'warn'), at: new Date().toISOString(), evidence: autoRegisterResult.evidence || autoRegisterResult.reason || autoRegisterResult.status });
        } catch {}

        // Filesystem-discovery shim (owned). Discovery is proven via ~/.config/opencode/plugins/ecc-hooks.ts.
        let shimResult = { ok: false, status: 'skipped', reason: 'not_attempted', path: null };
        try {
          if (autoRegisterResult?.ok && loadablePackageDir) {
            // Skip shim for incompatible/DSH plugins — no shim, honest blocked/failed status instead.
            if (isKnownIncompatiblePluginShimEntry(job.packageName) || isDshNonNativePluginEntryTop(job.packageName, job, null)) {
              const skipReason = isKnownIncompatiblePluginShimEntry(job.packageName) ? 'known_incompatible_runtime_load' : 'dsh_non_native_blocked';
              shimResult = { ok: false, status: 'skipped', reason: skipReason, path: null };
              logPluginJob(job, 'info', 'Shim filesystem-discovery: dilewati (' + skipReason + ').');
            } else {
              // Prefer package-root index.js / server.js / index.mjs, then package.json main/exports, then dist/index.js, then finalEntrypoint.
              const shimTarget = resolvePluginShimTarget({ loadablePackageDir, entrypointCandidate: finalEntrypoint });
              if (shimTarget) {
                shimResult = await ensurePluginShim({ name: job.packageName, targetPath: shimTarget, reason: 'install_auto' });
                logPluginJob(job, shimResult.ok ? 'info' : 'warn', `Shim filesystem-discovery: ${shimResult.status}${shimResult.path ? ` (${shimResult.path})` : ''}${shimResult.reason ? ` - ${shimResult.reason}` : ''}`);
              } else {
                shimResult = { ok: false, status: 'skipped', reason: 'no_shim_target_found', path: null };
                logPluginJob(job, 'warn', 'Shim filesystem-discovery: dilewati (target entrypoint tidak ditemukan).');
              }
            }
          } else {
            shimResult = { ok: false, status: 'skipped', reason: autoRegisterResult?.ok ? 'no_loadable_package_dir' : 'auto_register_not_ok', path: null };
          }
        } catch (e) {
          shimResult = { ok: false, status: 'failed', reason: redactSecrets(String(e && e.message ? e.message : e)), path: null };
          logPluginJob(job, 'warn', `Shim filesystem-discovery gagal (non-fatal): ${shimResult.reason}`);
        }
        try { job.stages = Array.isArray(job.stages) ? job.stages : []; job.stages.push({ stage: 'filesystem-shim', status: shimResult.ok ? 'ok' : (shimResult.status === 'skipped' ? 'skipped' : 'warn'), at: new Date().toISOString(), evidence: shimResult.status, detail: shimResult.reason || null, path: shimResult.path || null }); } catch {}

        // Aktivasi langsung: registry plugin backend di-cache per proses; tanpa reload,
        // plugin baru tidak setup di location mana pun (terbukti force-indonesian 2026-12-20).
        // Graceful refresh 4096 (SIGTERM, password env dipertahankan) agar plugin langsung
        // jalan di session/directory berikutnya tanpa user restart manual.
        let runtimeRefresh = null;
        if (autoRegisterResult?.ok && shimResult?.ok) {
          try {
            runtimeRefresh = await refreshOpencodeAgentRuntime({ reason: 'plugin-install:' + job.packageName });
            logPluginJob(job, runtimeRefresh?.ok ? 'info' : 'warn', 'Runtime refresh setelah install: ' + (runtimeRefresh?.note || runtimeRefresh?.ok));
          } catch (e) {
            runtimeRefresh = { attempted: true, ok: false, note: redactSecrets(String(e && e.message ? e.message : e)) };
            logPluginJob(job, 'warn', 'Runtime refresh gagal: ' + runtimeRefresh.note);
          }
          try { job.stages.push({ stage: 'runtime-refresh', status: runtimeRefresh?.ok ? 'ok' : 'warn', at: new Date().toISOString(), evidence: runtimeRefresh?.note || String(runtimeRefresh?.ok) }); } catch {}
        }
        job.runtimeRefresh = runtimeRefresh;

        // Passive runtime activation recheck (read-only GET /api/plugin via existing backend proxy).
        let activationRecheck = null;
        if (autoRegisterResult?.ok) {
          try {
            const cfgDoc = await getActiveConfigDoc();
            const cfg = await readConfigFile(assertConfigPath(cfgDoc.path));
            const arr = ensurePlugins(cfg);
            const written = arr.find((p) => normalizePluginPackageName(p?.name) === norm || String(p?.name) === String(job.packageName));
            if (written) {
              activationRecheck = await recheckPluginRuntimeActivation(String(written.name || job.packageName), written, { delaysMs: [0, 1500, 3000, 5000], timeoutMs: 3500 });
              logPluginJob(job, activationRecheck.proven ? 'info' : 'warn', activationRecheck.proven
                ? `Runtime activation terbukti (E/F PASS) setelah ${activationRecheck.attempts} recheck.`
                : (activationRecheck.rootCause || 'Runtime activation belum terbukti (PENDING_ACTIVATION/UNPROVEN_RUNTIME).'));
            } else {
              activationRecheck = { proven: false, pending: true, rootCause: 'UNPROVEN_RUNTIME/PENDING_ACTIVATION: entry config tidak ditemukan saat recheck.', attempts: 0, last: null };
            }
          } catch (e) {
            activationRecheck = { proven: false, pending: true, rootCause: `UNPROVEN_RUNTIME/PENDING_ACTIVATION: recheck gagal: ${redactSecrets(String(e && e.message ? e.message : e))}`, attempts: 0, last: null };
            logPluginJob(job, 'warn', activationRecheck.rootCause);
          }
        } else {
          activationRecheck = { proven: false, pending: true, rootCause: 'UNPROVEN_RUNTIME/PENDING_ACTIVATION: auto-register belum PASS; runtime recheck diskip.', attempts: 0, last: null };
        }

        // Post-install gate summary (honest, derived from actual results). Runtime E/F require OpenCode runtime evidence.
        const aPass = !!(metaReadBack && metaReadBack.package && metaReadBack.version && metaReadBack.entrypoint && metaReadBack.installDir);
        const bPass = !!(finalEntryExists && (loadResult?.success === true));
        const dPass = !!(loadResult?.success === true);
        const cPass = autoRegisterResult?.ok ? 'PASS' : (autoRegisterResult?.status === 'skipped' ? 'UNKNOWN' : (autoRegisterResult?.attempted ? 'WARN' : 'UNKNOWN'));
        const gPass = (loadResult?.callable?.attempted ? (loadResult.callable.ok ? 'PASS_ISOLATED' : 'FAIL_ISOLATED') : 'UNKNOWN');
        const hPass = (loadResult?.functional?.attempted ? (loadResult.functional.ok ? 'PASS_ISOLATED' : 'FAIL_ISOLATED') : 'UNKNOWN');
        const ePass = activationRecheck?.proven && activationRecheck?.last?.E_runtime_loaded === 'yes' ? 'PASS' : ((activationRecheck?.last?.E_runtime_loaded === 'error') ? 'FAIL' : 'UNKNOWN');
        const fPass = activationRecheck?.proven && activationRecheck?.last?.F_healthy === 'yes' ? 'PASS' : ((activationRecheck?.last?.F_healthy === 'error') ? 'FAIL' : 'UNKNOWN');
        const overall = (aPass && bPass && dPass && cPass === 'PASS' && ePass === 'PASS' && fPass === 'PASS' && gPass === 'PASS_ISOLATED' ? false : null); // never auto-claim OPERATIONAL unless all A-H truly PASS runtime; G/H runtime still isolated-only here
        const overallGate = (ePass === 'PASS' && fPass === 'PASS' && gPass.startsWith('PASS') && hPass.startsWith('PASS') && aPass && bPass && dPass && cPass === 'PASS') ? 'PENDING_ACTIVATION' : ((aPass && bPass && dPass && cPass === 'PASS') ? 'PENDING_ACTIVATION' : 'FAILED');
        // Keep honest: even if E/F runtime PASS, G/H runtime remain isolated-only in this flow (no real runtime tool call evidence) => not OPERATIONAL.
        const overallFinal = (overallGate === 'FAILED') ? 'FAILED' : 'PENDING_ACTIVATION';
        const gateSummary = {
          A_metadata_valid: aPass ? 'PASS' : 'FAIL',
          B_entrypoint_valid: bPass ? 'PASS' : 'FAIL',
          C_registration: cPass,
          D_isolated_import: dPass ? 'PASS' : 'FAIL',
          E_runtime_loaded: ePass === 'PASS' ? 'PASS' : (ePass === 'FAIL' ? 'FAIL' : 'BLOCKED_PENDING_ACTIVATION'),
          F_healthy: fPass === 'PASS' ? 'PASS' : (fPass === 'FAIL' ? 'FAIL' : 'UNKNOWN'),
          G_callable: gPass,
          H_functional: hPass,
          overall: overallFinal,
          note: overallFinal === 'PENDING_ACTIVATION'
            ? (ePass === 'PASS' && fPass === 'PASS'
              ? 'E/F runtime terbukti via /api/plugin read-only. Namun G/H runtime masih isolated-only (belum ada bukti tool/hook runtime nyata), jadi BUKAN OPERATIONAL/SUCCESS.'
              : `Instalasi file+metadata+isolated import/config tercatat. Runtime OpenCode load/health BELUM terbukti penuh. ${activationRecheck?.rootCause || ''} BUKAN SUCCESS/OPERATIONAL.`)
            : 'Ada gate install-level gagal. BUKAN SUCCESS/OPERATIONAL.',
          activationRecheck: activationRecheck || null,
        };
        setStatus('completed', 'READY_FOR_PROMOTION');
        job.result = {
          installDir: finalDir, sourceType: job.sourceType, packageName: job.packageName,
          canonicalId,
          version: installedVersion, latestVersion: job.inspection?.version || 'tidak diketahui',
          suggestedName: job.packageName, source: job.source,
          config: {
            name: job.packageName,
            source: 'installer',
            enabled: true,
            // bookkeeping-only: jangan kirim field package ke frontend save (validator menolak; shim adalah load path)
            options: {},
          },
          metadata: metaReadBack,
          autoRegister: autoRegisterResult,
          activationRecheck,
          gateSummary,
          operational: false,
        };
        logPluginJob(job, 'info', `Instalasi file selesai (bukan operational runtime): ${job.packageName}@${installedVersion}. ${gateSummary.note}`);
        await writePluginTx({ ...txBase(), status: 'committed', at: now(), stagingDir, finalDir, version: installedVersion, promoted: true, gateSummary });
      });
    } catch (caught) {
      const msg = redactSecrets(String(caught && caught.message ? caught.message : caught));
      const wasCancelled = !!job.cancelled;
      setStatus(wasCancelled ? 'cancelled' : 'failed', wasCancelled ? 'CANCELLED' : 'REPAIR_FAILED');
      job.error = msg;
      job.errorClass = classifyInstallError(caught);
      logPluginJob(job, wasCancelled ? 'warn' : 'error', msg);

      let rollbackHash = null;
      if (!promoted) {
        rollbackHash = await rollbackStaging(wasCancelled ? 'cancelled' : 'failed', { error: msg, errorClass: job.errorClass }).catch(() => null);
      } else {
        // promoted but post-promote verification failed: rollback automatically when the final dir is owned/safe.
        let rolledBack = false;
        try {
          if (finalDir) {
            await removePluginDirIfOwned(finalDir, 'post-promote failure rollback');
            rolledBack = true;
            promoted = false;
            job.installDir = null;
          }
        } catch (e) {
          logPluginJob(job, 'error', `Rollback otomatis final gagal (akan ditandai review): ${redactSecrets(e && e.message ? e.message : e)}`);
        }
        try { await writePluginTx({ ...txBase(), status: rolledBack ? 'rolled_back' : 'failed', at: now(), stagingDir, finalDir, promoted: !rolledBack, error: msg, errorClass: job.errorClass, note: rolledBack ? 'Post-promote verification failed; owned final dir rolled back automatically.' : 'Post-promote verification failed; automatic rollback unavailable; manual review required.' }); } catch {}
        if (rolledBack) {
          logPluginJob(job, 'warn', 'Rollback otomatis: direktori final (owned) dibersihkan setelah kegagalan post-promote.');
        } else {
          logPluginJob(job, 'warn', 'Instalasi gagal setelah promote; rollback otomatis tidak tersedia, butuh review manual.');
        }
      }
      try {
        const repair = { errorClass: job.errorClass, action: promoted ? 'REVIEW_REQUIRED' : 'ROLLED_BACK', reason: msg, ok: false, finalDisposition: wasCancelled ? 'CANCELLED' : 'FAILED', attemptNumber: 1, modifiedPaths: [promoted ? finalDir : stagingDir].filter(Boolean), backupPaths: [], rollbackHash, promoted };
        job.repairActions.push(repair);
        if (!promoted) {
          logPluginJob(job, 'warn', `Instalasi dibatalkan/rollback. staging/final dibersihkan. Rollback hash: ${rollbackHash || 'N/A'}`);
        }
      } catch {}
    } finally {
      job.child = null;
      if (job.manualCleanupDir) {
        const cleanupRoot = path.resolve(path.join(PLUGIN_INSTALL_ROOT, '.manual-source'));
        const cleanupDir = path.resolve(job.manualCleanupDir);
        if (cleanupDir.startsWith(cleanupRoot + path.sep)) {
          await fsp.rm(cleanupDir, { recursive: true, force: true }).catch(() => {});
        }
        job.manualCleanupDir = null;
      }
    }
  }

  // Fase 2: ensure entrypoint is executable .js; auto-compile .ts via tsc during install
  async function ensureExecutableEntrypoint(entrypoint, installDir) {
    if (!entrypoint) return entrypoint;
    const entryDir = path.dirname(entrypoint);
    if (entrypoint.endsWith('.ts')) {
      const jsPath = entrypoint.replace(/\.ts$/, '.js');
      try {
        await fsp.access(jsPath);
        return jsPath;
      } catch {}
      // Compile via tsc (from main project) — run via node to avoid EACCES on Termux (node_modules bins not executable)
      const tscPath = '/data/data/com.termux/files/home/OC-NATIVE-RESTORE-STAGE/node_modules/typescript/bin/tsc';
      await new Promise((resolve, reject) => {
        // Use module/commonjs + moduleResolution=node for broad TS5 compatibility (node16 requires module=node16).
        const args = [tscPath, entrypoint, '--outDir', entryDir, '--module', 'commonjs', '--moduleResolution', 'node', '--target', 'es2020', '--skipLibCheck', '--esModuleInterop', '--resolveJsonModule', '--noEmitOnError', 'false'];
        const child = execFile(process.execPath, args, { encoding: 'utf8' }, async (err, stdout, stderr) => {
          if (err) {
            // Accept emitted JS when tsc exits non-zero due type errors (e.g. missing peer types) but output exists.
            try {
              await fsp.access(jsPath);
              console.warn('[plugin-install] tsc exited with error but JS emitted; accepting emitted output:', (stderr || stdout || String(err)).slice(0, 300));
              return resolve();
            } catch {
              return reject(new Error(stderr || stdout || String(err)));
            }
          }
          resolve();
        });
      });
      try { await fsp.access(jsPath); return jsPath; } catch {}
      // If compilation produced nothing, return original (verify will mark incompatible)
      return entrypoint;
    }
    return entrypoint;
  }

  // Fase 2: test entrypoint loadability via dynamic import in isolated child process.
  // Returns export-shape evidence for Gate B/D/G and optional isolated functional probe for Gate H.
  async function testEntrypointLoad(entrypoint, timeoutMs = 15000, opts = {}) {
    return new Promise((resolve) => {
      const fs = require('node:fs');
      const { execFile } = require('node:child_process');
      const NODE = process.execPath;
      const probeFunctional = opts && opts.probeFunctional === true;
      const probeArgsJson = JSON.stringify(Array.isArray(opts?.probeArgs) ? opts.probeArgs : [{}]).replace(/</g, '\\u003c');
      const testCode = `
(async () => {
  const out = { ok: false };
  try {
    const target = process.argv[2];
    const doProbe = process.argv[3] === 'probe';
    const probeArgs = (() => { try { return JSON.parse(process.argv[4] || '[{}]'); } catch { return [{}]; } })();
    const mod = await import(target);
    const keys = Object.keys(mod || {}).slice(0, 40);
    const def = mod && mod.default;
    const defType = def === null ? 'null' : Array.isArray(def) ? 'array' : typeof def;
    const isFunction = typeof def === 'function';
    const isObject = !!def && typeof def === 'object' && !Array.isArray(def);
    const namedFn = keys.find(k => typeof mod[k] === 'function') || null;
    const hookKeys = isObject ? Object.keys(def).filter(k => ['tool','tools','hooks','hook','config','event','auth','name'].includes(k)).slice(0, 20) : [];
    out.ok = true;
    const forkCompat = isObject && typeof def.id === 'string' && (typeof def.setup === 'function' || typeof def.effect === 'object' || typeof def.effect === 'function');
    const upstreamCompat = isFunction || (isObject && hookKeys.length > 0);
    out.exportShape = { keys, defaultType: defType, isFunction, isObject, hookKeys, namedFn, hasDefault: Object.prototype.hasOwnProperty.call(mod || {}, 'default'), hasId: isObject && typeof def.id === 'string', hasSetup: isObject && typeof def.setup === 'function', hasEffect: isObject && !!def.effect };
    // Gate B evidence: native plugin shape is plausible if default is function OR object with hook-like keys OR has named function export.
    out.shapePlausible = isFunction || hookKeys.length > 0 || (isObject && keys.includes('default')) || typeof namedFn === 'string';
    out.forkCompat = forkCompat;
    out.upstreamCompat = upstreamCompat;
    if (doProbe) {
      // Gate G/H isolated probe: only call safe callable export (default function or named function).
      const fn = isFunction ? def : (namedFn ? mod[namedFn] : null);
      if (typeof fn === 'function') {
        try {
          const arg = probeArgs && probeArgs.length ? probeArgs[0] : {};
          const result = await Promise.resolve(fn(arg));
          const rType = result === null ? 'null' : Array.isArray(result) ? 'array' : typeof result;
          const rKeys = (result && typeof result === 'object' && !Array.isArray(result)) ? Object.keys(result).slice(0, 30) : [];
          out.callable = { attempted: true, ok: true, target: isFunction ? 'default' : namedFn, resultType: rType, resultKeys: rKeys };
          out.functional = { attempted: true, ok: true, target: isFunction ? 'default' : namedFn, note: 'Callable executed in isolated subprocess and returned a value.' };
        } catch (e) {
          out.callable = { attempted: true, ok: false, target: isFunction ? 'default' : namedFn, error: String(e && e.message || e) };
          out.functional = { attempted: true, ok: false, target: isFunction ? 'default' : namedFn, error: String(e && e.message || e) };
        }
      } else {
        out.callable = { attempted: false, ok: false, error: 'No callable default/named function export found.' };
        out.functional = { attempted: false, ok: false, error: 'No callable export to execute for functional probe.' };
      }
    }
    console.log(JSON.stringify(out));
    process.exit(0);
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
    process.exit(1);
  }
})();
`;
      const tmp = `/data/data/com.termux/files/usr/tmp/opencode/test_load_${crypto.randomBytes(6).toString('hex')}.js`;
      try { fs.writeFileSync(tmp, testCode); } catch (e) {
        return resolve({ success: false, error: `Gagal menulis harness load-test: ${String(e?.message || e)}` });
      }
      const args = [tmp, entrypoint, probeFunctional ? 'probe' : 'noproble', probeArgsJson];
      const child = execFile(NODE, args, { encoding: 'utf8', timeout: timeoutMs }, (err, stdout, stderr) => {
        try { fs.unlinkSync(tmp); } catch {}
        let parsed = null;
        try { parsed = JSON.parse(String(stdout || '').trim()); } catch {}
        if (err && err.code === 'ETIMEDOUT') {
          return resolve({ success: false, error: 'Timeout after ' + timeoutMs + 'ms', exportShape: parsed?.exportShape || null, callable: parsed?.callable || null, functional: parsed?.functional || null });
        }
        if (err) {
          return resolve({ success: false, error: parsed?.error || String(err.message || err), exportShape: parsed?.exportShape || null, callable: parsed?.callable || null, functional: parsed?.functional || null });
        }
        if (!parsed || parsed.ok !== true) {
          return resolve({ success: false, error: parsed?.error || 'Load test gagal (output tidak valid).', exportShape: parsed?.exportShape || null, callable: parsed?.callable || null, functional: parsed?.functional || null });
        }
        return resolve({ success: true, exportShape: parsed.exportShape || null, shapePlausible: parsed.shapePlausible === true, callable: parsed.callable || null, functional: parsed.functional || null });
      });
    });
  }

  // Fase 2: harness disposable per-plugin — menjalankan hook/tool secara isolated (bukan OpenCode runtime)
  function harnessDisposable(pluginName, toolFunc) {
    // Label: HARNESS (bukan OpenCode plugin loader runtime)
    // Fungsi ini mengeksekusi toolFunc di scope terpisah, tanpa memuat plugin ke OpenCode runtime.
    // Contoh pemakaian:
    //   const run = harnessDisposable('@tarquinen/dcp', async (p) => ({ status: 'ok' }));
    //   const result = await run(p); // { success: true, result: {status:'ok'}, harness: true, runtime: 'disabled' }
    return async function(...args) {
      try {
        const result = await toolFunc(...args);
        return { success: true, result, harness: true, runtime: 'disabled', plugin: pluginName };
      } catch (e) {
        return { success: false, error: String(e.message || e), harness: true, runtime: 'disabled', plugin: pluginName };
      }
    };
  }

  async function cancelPluginInstall(id) {
    const job = pluginJobs.get(id);
    if (!job) throw new HttpError(404, 'Job instalasi plugin tidak ditemukan.');
    if (!['queued','inspecting','installing','verifying','configuring','initializing','repairing','blocked'].includes(job.status)) return publicPluginJob(job);
    job.cancelled = true;
    job.status = 'cancelled';
    job.lifecycle = 'CANCELLED';
    job.updatedAt = new Date().toISOString();
    logPluginJob(job, 'warn', 'Pembatalan diterima.');
    const child = job.child;
    if (child) { try { child.kill('SIGTERM'); } catch {} const t = setTimeout(() => { try { if (job.child === child) child.kill('SIGKILL'); } catch {} }, 5000); t.unref?.(); }
    return publicPluginJob(job);
  }

  async function cleanupPluginInstall(id) {
    const job = pluginJobs.get(id);
    if (!job) throw new HttpError(404, 'Job instalasi plugin tidak ditemukan.');
    if (['queued','installing','verifying','configuring','initializing','repairing','blocked'].includes(job.status)) {
      throw new HttpError(409, 'Job masih berjalan. Batalkan terlebih dahulu.');
    }
    const installDir = job.installDir;
    if (installDir) {
      const resolved = path.resolve(installDir);
      const root = path.resolve(PLUGIN_INSTALL_ROOT) + path.sep;
      if (!resolved.startsWith(root)) throw new HttpError(409, 'Direktori di luar root yang diizinkan.');
      try { await fsp.rm(resolved, { recursive: true, force: true }); } catch {}
      job.installDir = null;
    }
    pluginJobs.delete(id);
    return;
  }

  async function recordPluginInstallOperation(job, op) {
    // Best-effort operation record (no-op if backend ops not initialized)
    try { job.repairActions = job.repairActions || []; } catch {}
  }

  return { handle, refreshOpencodeAgentRuntime };
}

/* ============================================================
 * Subtask 2 — Config + Registry integration (staging/fixture only)
 *
 * registerStagingPromotion promotes a READY_FOR_PROMOTION staging
 * install into both opencode.json (mcp.servers) and mcp-registry.json
 * atomically, with duplicate-name validation, pre-write backup,
 * fingerprint recording in the registry entry, and coordinated rollback
 * on failure.
 *
 * FIXTURE MODE ONLY: refuses any path that resolves under the real
 * production config/registry/install roots. Production promotion requires
 * explicit per-transaction user authorization (see server-mcp-apply.cjs
 * runAuthorizedProductionApply / issueProductionApplyAuthorization).
 * ============================================================ */

function assertNoProdPath(label, p) {
  if (!p || typeof p !== 'string') return;
  const rp = path.resolve(p);
  const prod = [
    path.resolve(path.join(HOME, '.config/opencode/opencode.json')),
    path.resolve(path.join(HOME, '.local/share/opencode/mcp-registry.json')),
    path.resolve(path.join(HOME, '.local/share/opencode/mcp-servers')),
    path.resolve(path.join(HOME, '.local/share/opencode/mcp-data/memory.jsonl')),
  ];
  for (const x of prod) {
    if (rp === x || rp.startsWith(x + path.sep)) {
      throw new HttpError(403, 'PRODUCTION_PATH_REFUSED', `PRODUCTION_PATH_REFUSED:${label}:${rp}`);
    }
  }
}

async function fingerprintStagingInstall(installDir, packageName) {
  const rp = path.resolve(String(installDir || ''));
  const pkgDir = path.join(rp, 'node_modules', ...String(packageName || '').split('/'));
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  let pkgJsonSha256 = null;
  let entrypointSha256 = null;
  let version = null;
  let entrypoint = null;
  try {
    const pkgBuf = await fsp.readFile(pkgJsonPath);
    const pkg = JSON.parse(pkgBuf.toString('utf8'));
    pkgJsonSha256 = crypto.createHash('sha256').update(pkgBuf).digest('hex');
    version = String(pkg.version || '');
    if (typeof pkg.bin === 'string') entrypoint = path.join(pkgDir, pkg.bin);
    else if (pkg.bin && typeof pkg.bin === 'object') {
      const first = Object.values(pkg.bin)[0];
      if (typeof first === 'string') entrypoint = path.join(pkgDir, first);
    }
    if (!entrypoint && typeof pkg.main === 'string') entrypoint = path.join(pkgDir, pkg.main);
    if (!entrypoint) entrypoint = path.join(pkgDir, 'dist/index.js');
    try {
      const entryBuf = await fsp.readFile(entrypoint);
      entrypointSha256 = crypto.createHash('sha256').update(entryBuf).digest('hex');
    } catch {}
  } catch {
    // best-effort fingerprint; missing artifact is recorded as null hashes
  }
  return { pkgJsonSha256, entrypointSha256, version, entrypoint, installDir: rp };
}

// Module-level atomic config writer so registerStagingPromotion (module scope)
// can write config safely without depending on createMcpManager's inner scope.
async function writeConfigAtomic(configPath, config) {
  const directory = path.dirname(configPath);
  const stat = await fsp.stat(configPath);
  const temporary = path.join(directory, `.opencode.json.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fsp.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: stat.mode & 0o777 });
    await fsp.chmod(temporary, stat.mode & 0o777);
    const handle = await fsp.open(temporary, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(temporary, configPath);
    try {
      const directoryHandle = await fsp.open(directory, 'r');
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    } catch {}
  } catch (error) {
    try { await fsp.unlink(temporary); } catch {}
    throw error;
  }
}

async function registerStagingPromotion(options = {}) {
  const {
    configPath,
    registryPath,
    serverName,
    installResult,
    installationId,
    sourceType,
    packageName,
    version,
    targetEntrypoint,
    targetCommand,
    targetCwd,
    targetEnvPatch,
    runtime,
    transport = 'stdio',
    fixtureMode = false,
  } = options || {};

  if (fixtureMode !== true) {
    throw new HttpError(403, 'FIXTURE_MODE_REQUIRED', 'registerStagingPromotion requires fixtureMode=true. Production promotion requires explicit per-transaction user authorization.');
  }
  if (!serverName || typeof serverName !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'serverName required');
  if (!configPath || !registryPath) throw new HttpError(400, 'BAD_REQUEST', 'configPath and registryPath required');

  // Hard gate: never touch real production paths in fixture mode.
  assertNoProdPath('configPath', configPath);
  assertNoProdPath('registryPath', registryPath);
  if (targetCwd) assertNoProdPath('targetCwd', targetCwd);
  if (installResult && installResult.installDir) assertNoProdPath('installResult.installDir', installResult.installDir);

  validateServerName(serverName);

  const regMgr = createMcpRegistryManager({ registryPath, lockPath: `${registryPath}.lock` });

  // --- Read current state (config + registry) ---
  let config;
  let configRaw;
  try {
    configRaw = await fsp.readFile(configPath, 'utf8');
    config = JSON.parse(configRaw);
  } catch (e) {
    throw new HttpError(409, 'CONFIG_READ_FAILED', `Tidak dapat membaca/meng-parse config: ${e && e.message ? e.message : e}`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new HttpError(409, 'CONFIG_INVALID', 'Struktur config tidak valid.');
  }
  ensureMcpServers(config);

  let regData;
  try {
    const { data } = await regMgr.readRegistry();
    regData = data;
  } catch (e) {
    throw new HttpError(409, 'REGISTRY_READ_FAILED', `Tidak dapat membaca registry: ${e && e.message ? e.message : e}`);
  }

  // --- Duplicate-name validation across config AND registry ---
  const servers = config.mcp && config.mcp.servers ? config.mcp.servers : {};
  if (Object.prototype.hasOwnProperty.call(servers, serverName)) {
    throw new HttpError(409, 'DUPLICATE_SERVER_CONFIG', `MCP server "${serverName}" sudah ada di config mcp.servers. Gunakan nama lain atau hapus terlebih dahulu.`);
  }
  if (regData.servers && Object.prototype.hasOwnProperty.call(regData.servers, serverName)) {
    throw new HttpError(409, 'DUPLICATE_SERVER_REGISTRY', `MCP server "${serverName}" sudah terdaftar di registry. Gunakan nama lain atau hapus terlebih dahulu.`);
  }
  // Also guard against duplicate installationId / package+installDir across registry entries.
  let installId = installationId || (installResult && installResult.installationId) || `inst_${crypto.randomBytes(6).toString('hex')}`;
  if (regData.servers) {
    for (const [name, entry] of Object.entries(regData.servers)) {
      if (entry && entry.installationId === installId) {
        throw new HttpError(409, 'DUPLICATE_INSTALLATION_ID', `installationId sudah dipakai oleh registry server "${name}".`);
      }
    }
  }

  // --- Fingerprint from staging install result ---
  const fp = installResult && typeof installResult === 'object'
    ? await fingerprintStagingInstall(installResult.installDir || '', installResult.packageName || packageName || '')
    : await fingerprintStagingInstall('', packageName || '');

  // --- Backups BEFORE any write ---
  let configBackupPath = null;
  let registryBackupPath = null;
  try {
    await fsp.mkdir(path.dirname(configPath), { recursive: true });
    await fsp.mkdir(path.dirname(registryPath), { recursive: true });
    await fsp.mkdir(path.dirname(registryPath) + '/backups', { recursive: true });
  } catch {}
  try {
    const cfgStat = await fsp.stat(configPath);
    const cfgBak = path.join(path.dirname(configPath), `.opencode.json.bak.subtask2-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    await fsp.copyFile(configPath, cfgBak, fs.constants.COPYFILE_EXCL);
    await fsp.chmod(cfgBak, cfgStat.mode & 0o777);
    configBackupPath = cfgBak;
  } catch (e) {
    throw new HttpError(500, 'CONFIG_BACKUP_FAILED', `Gagal backup config sebelum menulis: ${e && e.message ? e.message : e}`);
  }
  try {
    const regBak = path.join(path.dirname(registryPath), `mcp-registry.bak.subtask2-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`);
    await fsp.copyFile(registryPath, regBak, fs.constants.COPYFILE_EXCL);
    registryBackupPath = regBak;
  } catch (e) {
    // rollback config backup already made; attempt restore not needed (config not yet written)
    throw new HttpError(500, 'REGISTRY_BACKUP_FAILED', `Gagal backup registry sebelum menulis: ${e && e.message ? e.message : e}`);
  }

  const now = new Date().toISOString();

  // --- Build config entry ---
  const configEntry = {
    type: 'local',
    command: Array.isArray(targetCommand) ? [...targetCommand] : (targetCommand ? [String(targetCommand)] : []),
    enabled: true,
  };
  if (typeof targetCwd === 'string' && targetCwd) configEntry.cwd = targetCwd;
  if (targetEnvPatch && typeof targetEnvPatch === 'object') configEntry.environment = { ...targetEnvPatch };

  // --- Apply writes (config first, then registry) ---
  let configWritten = false;
  let registryWritten = false;
  try {
    // Write config: add new server entry without touching existing entries.
    const nextConfig = deepClone(config);
    if (!nextConfig.mcp) nextConfig.mcp = {};
    if (!nextConfig.mcp.servers) nextConfig.mcp.servers = {};
    nextConfig.mcp.servers[serverName] = configEntry;
    await writeConfigAtomic(configPath, nextConfig);
    configWritten = true;

    // Verify config read-back: new entry present, existing entries unchanged.
    const readBack = await fsp.readFile(configPath, 'utf8');
    const readBackConfig = JSON.parse(readBack);
    const written = readBackConfig.mcp && readBackConfig.mcp.servers ? readBackConfig.mcp.servers[serverName] : undefined;
    if (!written || !sameJson(written, configEntry)) {
      throw new HttpError(500, 'CONFIG_VERIFY_FAILED', 'Verifikasi config gagal: entri baru tidak cocok setelah penulisan.');
    }
    // Ensure all pre-existing server entries are untouched.
    for (const [name, val] of Object.entries(servers)) {
      if (!Object.prototype.hasOwnProperty.call(readBackConfig.mcp.servers, name)) {
        throw new HttpError(500, 'CONFIG_VERIFY_FAILED', `Verifikasi config gagal: entri existing "${name}hilang setelah penulisan.`);
      }
      if (!sameJson(readBackConfig.mcp.servers[name], val)) {
        throw new HttpError(500, 'CONFIG_VERIFY_FAILED', `Verifikasi config gagal: entri existing "${name}" berubah setelah penulisan.`);
      }
    }

    // Write registry: register installation with fingerprint.
    const candidate = {
      installationId: installId,
      serverName,
      sourceType: sourceType || null,
      packageName: packageName || null,
      installedVersion: version || null,
      targetVersion: version || null,
      runtime: runtime || (Array.isArray(targetCommand) && String(targetCommand[0] || '').includes('python') ? 'python' : 'node'),
      transport,
      installDir: fp.installDir || (installResult && installResult.installDir) || '',
      entrypoint: fp.entrypoint || targetEntrypoint || null,
      command: Array.isArray(targetCommand) ? [...targetCommand] : (targetCommand ? [String(targetCommand)] : []),
      cwd: targetCwd || '',
      environment: (targetEnvPatch && typeof targetEnvPatch === 'object') ? { ...targetEnvPatch } : {},
      installedAt: now,
      lastUpdatedAt: now,
      lastCheckedAt: null,
      updateStatus: 'up_to_date',
      configReference: { configPath, configKey: `mcp.servers.${serverName}` },
      status: 'installed',
      managedByInstaller: true,
      needsReview: false,
      backupRefs: [
        { at: now, type: 'install-backup-manifest', path: configBackupPath, operationId: 'subtask2', transactionId: 'subtask2' },
        { at: now, type: 'install-backup-manifest', path: registryBackupPath, operationId: 'subtask2', transactionId: 'subtask2' },
      ],
      rollback: {
        available: true,
        manifestPath: registryBackupPath,
        previousVersion: null,
        previousInstallDir: null,
        previousEntrypoint: null,
      },
      history: [
        { at: now, action: 'first-install', result: 'completed', version: version || null, source: 'staging', message: 'subtask2 fixture promotion' },
      ],
      installationStatus: 'installed',
      runtimeEvidence: { status: 'unknown', checkedAt: null, source: null, detail: null },
      previousVersion: null,
      previousInstallDir: null,
      previousEntrypoint: null,
      // Fingerprint recorded in registry entry (Subtask 2 requirement).
      fingerprint: {
        packageJsonSha256: fp.pkgJsonSha256,
        entrypointSha256: fp.entrypointSha256,
        version: fp.version,
        entrypoint: fp.entrypoint,
        fingerprintedAt: now,
      },
    };

    // Use registry manager's registerInstallation-equivalent path (with lock + backup + verify).
    await regMgr.registerInstallation(serverName, { ...candidate, serverName }, { reason: 'subtask2-register' });
    registryWritten = true;

    // Verify registry read-back: entry present with fingerprint.
    const { data: regAfter } = await regMgr.readRegistry();
    const regEntry = regAfter.servers && regAfter.servers[serverName];
    if (!regEntry) throw new HttpError(500, 'REGISTRY_VERIFY_FAILED', 'Verifikasi registry gagal: entri tidak ditemukan setelah penulisan.');
    if (!regEntry.fingerprint) throw new HttpError(500, 'REGISTRY_VERIFY_FAILED', 'Verifikasi registry gagal: fingerprint tidak tercantum di entri.');

    return {
      ok: true,
      mode: 'fixture',
      serverName,
      installationId: installId,
      packageName: packageName || null,
      version: version || null,
      configPath,
      registryPath,
      configEntry,
      registryEntry: regEntry,
      fingerprint: regEntry.fingerprint,
      backups: { config: configBackupPath, registry: registryBackupPath },
      lifecycle: 'READY_FOR_PROMOTION',
      promotedAt: now,
      note: 'Fixture-mode promotion only. Production promotion requires explicit per-transaction user authorization.',
    };
  } catch (error) {
    // Coordinated rollback: restore config then registry from backups.
    if (configWritten && configBackupPath) {
      try {
        const bak = await fsp.readFile(configBackupPath, 'utf8');
        await writeConfigAtomic(configPath, JSON.parse(bak));
      } catch (rbErr) {
        console.error('[subtask2] Config rollback gagal:', redactSecrets(String(rbErr && rbErr.message || rbErr)));
      }
    }
    if (registryWritten && registryBackupPath) {
      try {
        await fsp.copyFile(registryBackupPath, registryPath);
      } catch (rbErr) {
        console.error('[subtask2] Registry rollback gagal:', redactSecrets(String(rbErr && rbErr.message || rbErr)));
      }
    }
    throw error;
  }
}

module.exports = { createMcpManager, registerStagingPromotion, deriveMcpStatus };
