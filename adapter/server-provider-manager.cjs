'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const HOME = process.env.HOME || '/data/data/com.termux/files/home';
const CONFIG_PATH = path.join(HOME, '.config/opencode/opencode.json');
const STATE_PATH = path.join(HOME, '.local/state/opencode/provider-sync-state.json');
const BACKUP_ROOT = path.join(HOME, '.local/state/opencode/provider-backups');
const NINE_ROUTER_PORT = '20128';

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra || null; }
}
function canonical(v) { return JSON.stringify(v, Object.keys(v || {}).sort()); }
function deepCanonical(v) {
  if (Array.isArray(v)) return '[' + v.map(deepCanonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + deepCanonical(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
function nineRouterSnapshot(cfg) {
  return deepCanonical({ provider: cfg?.provider?.['9router'] ?? null, providers: cfg?.providers?.['9router'] ?? null });
}
function assertNotNineRouter(id, baseURL) {
  if (String(id || '').toLowerCase() === '9router') {
    throw new HttpError(409, '9Router dikelola oc-sync. Panel provider tidak boleh mengubahnya.', { code: 'NINE_ROUTER_LOCKED' });
  }
  if (baseURL) {
    let u;
    try { u = new URL(baseURL); } catch { throw new HttpError(400, 'Base URL tidak valid.'); }
    if (u.port === NINE_ROUTER_PORT) {
      throw new HttpError(409, 'Port 20128 adalah wilayah 9Router/oc-sync. Gunakan preset 9Router untuk statusnya.', { code: 'NINE_ROUTER_LOCKED' });
    }
  }
}
function validateInput(body, { requireModels = false } = {}) {
  const id = String(body?.id || '').trim().toLowerCase();
  const name = String(body?.name || '').trim();
  const presetId = String(body?.presetId || '').trim().toLowerCase();
  let baseURL = String(body?.baseURL || '').trim().replace(/\/+$/, '');
  const apiKey = typeof body?.apiKey === 'string' ? body.apiKey.trim() : '';
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) throw new HttpError(400, 'ID provider hanya huruf kecil, angka, dan strip.');
  if (!name) throw new HttpError(400, 'Nama provider wajib diisi.');
  if (presetId === '9router') assertNotNineRouter('9router', baseURL);
  assertNotNineRouter(id, baseURL);
  if (presetId === 'native' || id === 'opencode') throw new HttpError(409, 'Native OpenCode adalah provider bawaan dan sudah termuat.');
  if (!baseURL) throw new HttpError(400, 'Base URL wajib diisi.');
  let u;
  try { u = new URL(baseURL); } catch { throw new HttpError(400, 'Base URL tidak valid.'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new HttpError(400, 'Base URL harus http atau https.');
  if (u.username || u.password) throw new HttpError(400, 'Base URL tidak boleh berisi username/password. Pakai kolom API Key.');
  if (u.search || u.hash) throw new HttpError(400, 'Base URL tidak boleh berisi query/fragment.');
  const pkg = presetId === 'anthropic' ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible';
  const selected = Array.isArray(body?.selectedModels) ? body.selectedModels : null;
  if (requireModels && (!selected || selected.length === 0)) throw new HttpError(400, 'Pilih minimal satu model.');
  return { id, name, presetId, baseURL, apiKey, pkg, selected, replaceDuplicate: body?.replaceDuplicate === true, autoSync: body?.autoSync !== false };
}
async function readJson(file, fallback) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch (e) {
    if (fallback !== undefined && e.code === 'ENOENT') return fallback;
    throw e;
  }
}
async function writeAtomic(file, data, mode = 0o600) {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fsp.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
    await fsp.chmod(tmp, mode);
    const h = await fsp.open(tmp, 'r+'); try { await h.sync(); } finally { await h.close(); }
    await fsp.rename(tmp, file);
  } catch (e) { try { await fsp.unlink(tmp); } catch {} throw e; }
}
async function backupConfig() {
  await fsp.mkdir(BACKUP_ROOT, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(BACKUP_ROOT, `opencode.json.bak.provider-${stamp}-${crypto.randomBytes(3).toString('hex')}`);
  await fsp.copyFile(CONFIG_PATH, dest, fs.constants.COPYFILE_EXCL);
  await fsp.chmod(dest, 0o600);
  return dest;
}
function modelHeaders(input) {
  const headers = { Accept: 'application/json' };
  if (input.presetId === 'anthropic') {
    if (input.apiKey) headers['x-api-key'] = input.apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (input.apiKey) headers.Authorization = `Bearer ${input.apiKey}`;
  return headers;
}
async function probeModels(input) {
  const url = `${input.baseURL}/models`;
  let res;
  try {
    res = await fetch(url, { headers: modelHeaders(input), signal: AbortSignal.timeout(20000), redirect: 'follow' });
  } catch (e) {
    throw new HttpError(502, `Tidak bisa menghubungi server provider: ${e.name === 'TimeoutError' ? 'timeout 20 detik' : e.message}`);
  }
  const text = await res.text();
  let payload = null;
  try { payload = JSON.parse(text); } catch {}
  if (!res.ok) {
    const detail = payload?.error?.message || payload?.message || `HTTP ${res.status}`;
    throw new HttpError(res.status === 401 || res.status === 403 ? 401 : 502,
      res.status === 401 || res.status === 403 ? `API key ditolak server provider (${detail}).` : `Server provider menolak daftar model: ${detail}`);
  }
  const raw = Array.isArray(payload) ? payload : (payload?.data || payload?.models || []);
  if (!Array.isArray(raw)) throw new HttpError(502, 'Format daftar model provider tidak dikenali.');
  const seen = new Set(); const models = [];
  for (const item of raw) {
    const id = typeof item === 'string' ? item : String(item?.id || item?.model || item?.name || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: String(item?.name || item?.displayName || item?.display_name || id) });
    if (models.length >= 1000) break;
  }
  if (!models.length) throw new HttpError(502, 'Server terhubung tetapi daftar model kosong.');
  return models;
}
function existingEntry(cfg, id) {
  return cfg?.provider?.[id] || cfg?.providers?.[id] || null;
}
function storedInput(cfg, id) {
  const p = cfg?.provider?.[id] || {};
  const q = cfg?.providers?.[id] || {};
  const opts = p.options || q.settings || {};
  return {
    id, name: q.name || id, presetId: id, baseURL: String(opts.baseURL || '').replace(/\/+$/, ''),
    apiKey: typeof opts.apiKey === 'string' ? opts.apiKey : '',
    pkg: p.npm || String(q.package || '').replace(/^aisdk:/, '') || '@ai-sdk/openai-compatible',
  };
}
function applyProvider(cfg, input, models) {
  cfg.provider = cfg.provider && typeof cfg.provider === 'object' ? cfg.provider : {};
  cfg.providers = cfg.providers && typeof cfg.providers === 'object' ? cfg.providers : {};
  const modelMap = {};
  for (const m of models) modelMap[m.id] = { name: m.name || m.id, modelID: m.id };
  const oldP = cfg.provider[input.id] && typeof cfg.provider[input.id] === 'object' ? cfg.provider[input.id] : {};
  const oldQ = cfg.providers[input.id] && typeof cfg.providers[input.id] === 'object' ? cfg.providers[input.id] : {};
  const options = { ...(oldP.options || oldQ.settings || {}), baseURL: input.baseURL };
  if (input.apiKey) options.apiKey = input.apiKey;
  cfg.provider[input.id] = { ...oldP, npm: input.pkg, options, models: modelMap };
  cfg.providers[input.id] = { ...oldQ, name: input.name, package: `aisdk:${input.pkg}`, settings: { ...options }, models: JSON.parse(JSON.stringify(modelMap)) };
}
async function readState() { return readJson(STATE_PATH, { providers: {} }); }
async function writeState(state) { await writeAtomic(STATE_PATH, state, 0o600); }

async function nineRouterStatus(cfg) {
  const loaded = Boolean(cfg?.provider?.['9router'] && cfg?.providers?.['9router']);
  const modelCount = loaded ? Object.keys(cfg.provider['9router'].models || {}).length : 0;
  const result = { id: '9router', loaded, managedBy: 'oc-sync', modelCount, combos: [], catalogCount: null, missingMembers: [], checkOk: null, note: loaded ? 'Sudah termuat, dikelola oc-sync.' : 'Belum termuat di config.' };
  try {
    const dataDir = path.join(HOME, '.9router-native-isolated');
    const machine = (await fsp.readFile(path.join(dataDir, 'machine-id'), 'utf8')).trim();
    const secret = (await fsp.readFile(path.join(dataDir, 'auth/cli-secret'), 'utf8')).trim();
    const token = crypto.createHash('sha256').update(machine + '9r-cli-auth' + secret).digest('hex').slice(0, 16);
    const headers = { Accept: 'application/json', 'x-9r-cli-token': token, Authorization: `Bearer ${token}` };
    const [comboRes, modelRes] = await Promise.all([
      fetch('http://127.0.0.1:20128/api/combos', { headers, signal: AbortSignal.timeout(8000) }),
      fetch('http://127.0.0.1:20128/v1/models', { headers, signal: AbortSignal.timeout(8000) }),
    ]);
    if (!comboRes.ok || !modelRes.ok) throw new Error(`HTTP combo ${comboRes.status}, model ${modelRes.status}`);
    const combos = (await comboRes.json())?.combos || [];
    const catalog = new Set(((await modelRes.json())?.data || []).map(x => x.id));
    result.catalogCount = catalog.size;
    result.combos = combos.map(c => c.name).filter(Boolean);
    for (const combo of combos) {
      for (const member of combo.models || []) {
        const mid = typeof member === 'string' ? member : (member.id || member.model || member.modelId);
        if (mid && !catalog.has(mid)) result.missingMembers.push(mid);
      }
    }
    result.checkOk = result.missingMembers.length === 0;
    if (!result.checkOk) result.note = `oc-sync --check akan FAIL: ${result.missingMembers.length} member combo tidak ada di katalog 9Router. Config tidak diubah panel.`;
  } catch (e) {
    result.checkOk = false;
    result.note = `Status oc-sync tidak bisa dicek penuh: ${e.message}. Config 9Router tidak diubah panel.`;
  }
  return result;
}

function createProviderManager({ backendOrigin, backendAuth, send, jsonBody, readBody, refreshRuntime }) {
  let mutation = Promise.resolve();
  const withLock = fn => { const run = mutation.then(fn, fn); mutation = run.catch(() => {}); return run; };

  async function backendProviderIds() {
    const res = await fetch(`${backendOrigin}/api/provider`, { headers: { Authorization: backendAuth, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Backend /api/provider HTTP ${res.status}`);
    const payload = await res.json();
    const list = Array.isArray(payload) ? payload : (payload?.data || payload?.providers || []);
    const map = new Map();
    if (Array.isArray(list)) for (const p of list) if (p?.id) map.set(p.id, p);
    else if (list && typeof list === 'object') for (const [id, p] of Object.entries(list)) map.set(id, { id, ...p });
    return map;
  }
  async function commitConfig(mutator, reason) {
    return withLock(async () => {
      const cfg = await readJson(CONFIG_PATH);
      const before9 = nineRouterSnapshot(cfg);
      const backupPath = await backupConfig();
      const outcome = await mutator(cfg);
      if (nineRouterSnapshot(cfg) !== before9) {
        throw new HttpError(500, 'Guard gagal: config 9Router ikut berubah. Penulisan dibatalkan sebelum disimpan.');
      }
      await writeAtomic(CONFIG_PATH, cfg, 0o600);
      const readBack = await readJson(CONFIG_PATH);
      if (nineRouterSnapshot(readBack) !== before9) {
        await fsp.copyFile(backupPath, CONFIG_PATH);
        throw new HttpError(500, 'Guard gagal setelah tulis: config 9Router berubah, sudah di-rollback dari backup.');
      }
      let runtimeRefresh = null;
      try { runtimeRefresh = await refreshRuntime({ reason, maxWaitMs: 30000 }); }
      catch (e) { runtimeRefresh = { attempted: true, ok: false, note: e.message }; }
      return { ...outcome, backupPath, nineRouterUnchanged: true, runtimeRefresh };
    });
  }
  async function verifyLoaded(id, expectedModels) {
    // Runtime refresh health can return before provider catalog is rebuilt.
    let providers = new Map();
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try { providers = await backendProviderIds(); } catch { providers = new Map(); }
      if (providers.has(id)) break;
      await new Promise(r => setTimeout(r, 1000));
    }
    const p = providers.get(id);
    if (!p) return { ok: false, note: 'Provider belum tampil di backend setelah refresh.' };
    const liveModels = p.models && typeof p.models === 'object' ? Object.keys(p.models) : [];
    const missing = expectedModels.filter(m => liveModels.length && !liveModels.includes(m));
    return { ok: missing.length === 0, liveModelCount: liveModels.length, missing };
  }
  async function syncProvider(id, { auto = false } = {}) {
    assertNotNineRouter(id, null);
    const cfg = await readJson(CONFIG_PATH);
    if (!existingEntry(cfg, id)) throw new HttpError(404, 'Provider tidak ditemukan di config.');
    const input = storedInput(cfg, id);
    assertNotNineRouter(id, input.baseURL);
    const fetched = await probeModels(input);
    const state = await readState();
    const meta = state.providers?.[id] || {};
    const disabled = new Set(meta.disabledModels || []);
    const currentIds = Object.keys(cfg.provider?.[id]?.models || {});
    const selected = fetched.filter(m => !disabled.has(m.id));
    const unavailable = currentIds.filter(m => !fetched.some(f => f.id === m));
    const result = await commitConfig(async next => {
      applyProvider(next, input, selected);
      return { id, modelCount: selected.length, unavailable };
    }, `provider-sync:${id}`);
    const verify = await verifyLoaded(id, selected.map(m => m.id)).catch(e => ({ ok: false, note: e.message }));
    state.providers = state.providers || {};
    state.providers[id] = { ...meta, autoSync: meta.autoSync !== false, lastSync: new Date().toISOString(), modelCount: selected.length, unavailable, auto };
    await writeState(state);
    return { ok: verify.ok && result.runtimeRefresh?.ok !== false, ...result, verify, lastSync: state.providers[id].lastSync };
  }
  async function maybeAutoSync() {
    try {
      const state = await readState();
      for (const [id, meta] of Object.entries(state.providers || {})) {
        if (id === '9router' || meta.autoSync === false) continue;
        const last = Date.parse(meta.lastSync || 0);
        if (Date.now() - last > 6 * 60 * 60 * 1000) syncProvider(id, { auto: true }).catch(() => {});
      }
    } catch {}
  }
  const timer = setInterval(maybeAutoSync, 60 * 60 * 1000);
  if (timer.unref) timer.unref();


async function checkProvider(cfg, id) {
  const at = new Date().toISOString();
  if (id === 'opencode') return { id, state: 'connected', label: 'Provider bawaan aktif', detail: 'Native OpenCode termuat dari runtime.', at };
  if (id === '9router') {
    const st = await nineRouterStatus(cfg);
    return { id, state: st.checkOk ? 'connected' : 'warning', label: st.checkOk ? 'oc-sync sehat' : 'oc-sync perlu perhatian',
      detail: st.note || (st.missingMembers?.length ? `Member hilang: ${st.missingMembers.join(', ')}` : `${st.modelCount} model termuat.`), modelCount: st.modelCount, at };
  }
  const input = storedInput(cfg, id);
  if (!input.baseURL) return { id, state: 'no-key', label: 'Belum setup', detail: 'Base URL belum ada. Setup provider ini dulu.', at };
  let res;
  try {
    res = await fetch(`${input.baseURL}/models`, { headers: modelHeaders(input), signal: AbortSignal.timeout(15000), redirect: 'follow' });
  } catch (e) {
    return { id, state: 'unreachable', label: 'Tidak terjangkau', detail: e.name === 'TimeoutError' ? 'Timeout 15 detik menghubungi server.' : `Server tidak bisa dihubungi: ${e.message}`, at };
  }
  const text = await res.text().catch(() => '');
  let payload = null; try { payload = JSON.parse(text); } catch {}
  const detail = payload?.error?.message || payload?.message || '';
  if (res.status === 429 || /rate limit|quota|too many requests|limit exceeded/i.test(detail)) {
    return { id, state: 'limit', label: 'Limit / kuota', detail: detail || `Server membalas HTTP ${res.status} (rate limit).`, at };
  }
  if (res.status === 401 || res.status === 403) {
    return input.apiKey
      ? { id, state: 'key-rejected', label: 'API key ditolak', detail: detail || `Server membalas HTTP ${res.status}.`, at }
      : { id, state: 'no-key', label: 'Belum setup key', detail: 'Server butuh API key, tapi provider ini belum punya key tersimpan.', at };
  }
  if (!res.ok) return { id, state: 'error', label: `Error HTTP ${res.status}`, detail: detail || 'Server menolak daftar model.', at };
  const raw = Array.isArray(payload) ? payload : (payload?.data || payload?.models || []);
  const count = Array.isArray(raw) ? raw.length : 0;
  if (!count) return { id, state: 'warning', label: 'Terhubung, model kosong', detail: 'Server menjawab tapi daftar model kosong.', modelCount: 0, at };
  return { id, state: 'connected', label: 'Terhubung', detail: `${count} model tersedia di server.`, modelCount: count, at };
}


async function testModel(input, modelId) {
  const at = new Date().toISOString();
  const started = Date.now();
  let res;
  try {
    if (input.presetId === 'anthropic') {
      res = await fetch(`${input.baseURL}/messages`, { method: 'POST', headers: { ...modelHeaders(input), 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId, max_tokens: 16, stream: true,
          tools: [{ name: 'ping_tool', description: 'Ping tool', input_schema: { type: 'object', properties: {} } }],
          messages: [{ role: 'user', content: 'Balas singkat: ok' }] }),
        signal: AbortSignal.timeout(45000), redirect: 'follow' });
    } else {
      res = await fetch(`${input.baseURL}/chat/completions`, { method: 'POST', headers: { ...modelHeaders(input), 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelId, max_tokens: 16, stream: true,
          tools: [{ type: 'function', function: { name: 'ping_tool', description: 'Ping tool', parameters: { type: 'object', properties: {} } } }],
          tool_choice: 'auto',
          messages: [{ role: 'user', content: 'Balas singkat: ok' }] }),
        signal: AbortSignal.timeout(45000), redirect: 'follow' });
    }
  } catch (e) {
    return { model: modelId, state: 'unreachable', label: 'Tidak terjangkau', detail: e.name === 'TimeoutError' ? 'Timeout 45 detik menunggu streaming.' : e.message, ms: Date.now() - started, at };
  }
  const text = await res.text().catch(() => '');
  const ms = Date.now() - started;
  // Extract error detail from JSON or SSE error lines
  let detail = '';
  try { const j = JSON.parse(text); detail = j?.error?.message || j?.message || ''; } catch {}
  if (!detail) { const m = text.match(/"message"\s*:\s*"([^"]+)"/); if (m) detail = m[1]; }
  const noKey = /no provider key|add keys from more providers|none of your available models support tools|needs tool calling|no api key|api key.*not.*set/i.test(detail || text);
  if (!res.ok || noKey) {
    if (/rate limit|quota|too many requests|limit exceeded/i.test(detail) || res.status === 429)
      return { model: modelId, state: 'limit', label: 'Limit / kuota', detail: detail || `HTTP ${res.status}`, ms, at };
    if (noKey)
      return { model: modelId, state: 'no-key', label: 'Belum setup key', detail: detail || 'Tidak ada provider key untuk model ini. Tambah key di Keys.', ms, at };
    if (res.status === 401 || res.status === 403)
      return { model: modelId, state: input.apiKey ? 'key-rejected' : 'no-key', label: input.apiKey ? 'API key ditolak' : 'Belum setup key', detail: detail || `HTTP ${res.status}`, ms, at };
    if (res.status === 404 || /model.*not found|unknown model|no such model/i.test(detail))
      return { model: modelId, state: 'error', label: 'Model tidak ditemukan', detail: detail || `HTTP ${res.status}`, ms, at };
    return { model: modelId, state: 'error', label: `Gagal HTTP ${res.status}`, detail: detail || 'Model tidak menjawab.', ms, at };
  }
  // Connected only when streaming answer content actually arrives
  const hasContent = /"content"\s*:\s*"[^"]+"/.test(text)
    || /"reasoning_content"\s*:\s*"[^"]+"/.test(text)
    || /"tool_calls"/.test(text)
    || /text_delta/.test(text)
    || /"type"\s*:\s*"tool_use"/.test(text);
  if (!hasContent)
    return { model: modelId, state: 'warning', label: 'Streaming kosong', detail: 'Server menjawab tapi tidak ada isi jawaban streaming. Belum bisa diprompt.', ms, at };
  return { model: modelId, state: 'connected', label: 'Terhubung · bisa diprompt', detail: `Jawaban streaming diterima (${ms}ms).`, ms, at };
}

  async function handle(req, res, url) {
    if (!url.pathname.startsWith('/api/ecosystem/providers')) return false;
    try {
      const method = req.method || 'GET';
      const pathname = url.pathname;
      if (pathname === '/api/ecosystem/providers/status' && method === 'GET') {
        maybeAutoSync();
        const cfg = await readJson(CONFIG_PATH);
        const state = await readState();
        const providers = Object.keys({ ...(cfg.provider || {}), ...(cfg.providers || {}) }).map(id => {
          const input = storedInput(cfg, id);
          return { id, name: input.name, baseURL: input.baseURL, modelsCount: Object.keys(cfg.provider?.[id]?.models || cfg.providers?.[id]?.models || {}).length,
            managedBy: id === '9router' ? 'oc-sync' : 'provider-panel', autoSync: id === '9router' ? false : state.providers?.[id]?.autoSync !== false,
            lastSync: state.providers?.[id]?.lastSync || null, unavailable: state.providers?.[id]?.unavailable || [] };
        });
        send(res, 200, jsonBody({ data: { providers, nineRouter: await nineRouterStatus(cfg) } }));
        return true;
      }
      const body = method === 'GET' ? {} : JSON.parse((await readBody(req)) || '{}');
      if (pathname === '/api/ecosystem/providers/connect' && method === 'POST') {
        const input = validateInput(body);
        const cfg = await readJson(CONFIG_PATH);
        const duplicate = Boolean(existingEntry(cfg, input.id));
        const models = await probeModels(input);
        send(res, 200, jsonBody({ data: { ok: true, duplicate, models, modelCount: models.length,
          stages: ['validasi', 'server-terhubung', 'api-key-diterima', 'daftar-model'] } }));
        return true;
      }
      if (pathname === '/api/ecosystem/providers/register' && method === 'POST') {
        const input = validateInput(body, { requireModels: true });
        const cfg = await readJson(CONFIG_PATH);
        if (existingEntry(cfg, input.id) && !input.replaceDuplicate) {
          throw new HttpError(409, `Provider ${input.id} sudah ada. Setuju hapus lama ganti baru?`, { code: 'DUPLICATE', id: input.id });
        }
        const fetched = await probeModels(input);
        const selectedIds = new Set(input.selected.map(m => typeof m === 'string' ? m : m.id));
        const selected = fetched.filter(m => selectedIds.has(m.id));
        if (!selected.length) throw new HttpError(400, 'Model terpilih tidak ada di daftar server.');
        const result = await commitConfig(async next => {
          applyProvider(next, input, selected);
          return { id: input.id, name: input.name, modelCount: selected.length };
        }, `provider-register:${input.id}`);
        const verify = await verifyLoaded(input.id, selected.map(m => m.id)).catch(e => ({ ok: false, note: e.message }));
        const state = await readState();
        state.providers = state.providers || {};
        state.providers[input.id] = { autoSync: input.autoSync, lastSync: new Date().toISOString(), modelCount: selected.length,
          disabledModels: fetched.filter(m => !selectedIds.has(m.id)).map(m => m.id), unavailable: [] };
        await writeState(state);
        send(res, 200, jsonBody({ data: { ok: verify.ok && result.runtimeRefresh?.ok !== false, ...result, verify, lastSync: state.providers[input.id].lastSync } }));
        return true;
      }


      if (pathname === '/api/ecosystem/providers/test-model' && method === 'POST') {
        const input = validateInput(body);
        const modelId = String(body?.model || '').trim();
        if (!modelId) throw new HttpError(400, 'Model wajib diisi.');
        send(res, 200, jsonBody({ data: { result: await testModel(input, modelId) } }));
        return true;
      }
      if (pathname === '/api/ecosystem/providers/check' && method === 'POST') {
        const cfg = await readJson(CONFIG_PATH);
        const wanted = String(body?.id || '').trim().toLowerCase();
        const ids = wanted ? [wanted] : [...new Set(['opencode', ...Object.keys({ ...(cfg.provider || {}), ...(cfg.providers || {}) })])];
        const results = await Promise.all(ids.map(id => checkProvider(cfg, id).catch(e => ({ id, state: 'error', label: 'Cek gagal', detail: e.message, at: new Date().toISOString() }))));
        send(res, 200, jsonBody({ data: { results } }));
        return true;
      }
      if (pathname === '/api/ecosystem/providers/sync' && method === 'POST') {
        send(res, 200, jsonBody({ data: await syncProvider(String(body?.id || '').trim().toLowerCase()) }));
        return true;
      }
      if (pathname === '/api/ecosystem/providers/auto-sync' && method === 'POST') {
        const id = String(body?.id || '').trim().toLowerCase();
        assertNotNineRouter(id, null);
        const state = await readState();
        state.providers = state.providers || {};
        state.providers[id] = { ...(state.providers[id] || {}), autoSync: body?.enabled === true };
        await writeState(state);
        send(res, 200, jsonBody({ data: { ok: true, id, autoSync: state.providers[id].autoSync } }));
        return true;
      }
      const del = pathname.match(/^\/api\/ecosystem\/providers\/([^/]+)$/);
      if (del && method === 'DELETE') {
        const id = decodeURIComponent(del[1]).toLowerCase();
        assertNotNineRouter(id, null);
        if (id === 'opencode') throw new HttpError(409, 'Native OpenCode tidak bisa dihapus dari panel.');
        const result = await commitConfig(async cfg => {
          if (!existingEntry(cfg, id)) throw new HttpError(404, 'Provider tidak ditemukan.');
          if (cfg.provider) delete cfg.provider[id];
          if (cfg.providers) delete cfg.providers[id];
          return { id, deleted: true };
        }, `provider-delete:${id}`);
        const state = await readState();
        if (state.providers) delete state.providers[id];
        await writeState(state);
        let verify = { ok: false, note: "Katalog provider backend belum siap." };
        for (let attempt = 0; attempt < 30; attempt += 1) {
          try {
            const live = await backendProviderIds();
            if (!live.has(id) && live.has("9router")) { verify = { ok: true, liveProviders: [...live.keys()] }; break; }
          } catch {}
          await new Promise(r => setTimeout(r, 1000));
        }
        send(res, 200, jsonBody({ data: { ok: verify.ok, ...result, verify } }));
        return true;
      }
      send(res, 404, jsonBody({ error: 'Endpoint provider tidak ditemukan.' }));
      return true;
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      send(res, status, jsonBody({ error: String(e.message || e), ...(e.extra || {}) }));
      return true;
    }
  }
  return { handle, _test: { validateInput, assertNotNineRouter, nineRouterSnapshot, applyProvider } };
}
module.exports = { createProviderManager };
