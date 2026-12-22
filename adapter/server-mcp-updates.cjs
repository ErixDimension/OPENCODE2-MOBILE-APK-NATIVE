'use strict';

const { createMcpRegistryManager } = require('./server-mcp-registry.cjs');
const { createLifecycleManager } = require('./server-mcp-lifecycle.cjs');

function nowIso() { return new Date().toISOString(); }

function json(res, send, jsonBody, status, payload) {
  send(res, status, jsonBody(payload));
}

function pickServerNameById(registry, id) {
  if (!id) return null;
  if (registry.servers && registry.servers[id]) return id;
  for (const [name, entry] of Object.entries(registry.servers || {})) {
    if (entry && entry.installationId === id) return name;
  }
  return null;
}

function toResponseItem(name, entry, check) {
  const last = check ? {
    at: check.at,
    source: check.source,
    installedVersion: check.installedVersion,
    latestVersion: check.latestVersion,
    targetVersion: check.targetVersion,
    result: check.result,
    message: check.message,
    updateStatus: check.updateStatus,
    compatibility: check.compatibility || null,
  } : (entry.lastCheck || null);
  const compat = (check && check.compatibility) ? check.compatibility : (last && last.compatibility ? last.compatibility : null);
  return {
    id: entry.installationId || name,
    serverName: name,
    packageName: entry.packageName || null,
    packageSource: entry.sourceType || null,
    installedVersion: (check && check.installedVersion) || entry.installedVersion || null,
    latestVersion: (check && check.latestVersion) || (last && last.latestVersion) || null,
    targetVersion: (check && check.targetVersion) || (last && last.targetVersion) || entry.targetVersion || null,
    checkedAt: (check && check.at) || (last && last.at) || entry.lastCheckedAt || null,
    result: (check && check.result) || (last && last.result) || 'unknown',
    updateStatus: (check && check.updateStatus) || entry.updateStatus || 'unknown',
    compatibility: compat ? { status: compat.status || 'unknown', issues: compat.issues || [] } : { status: 'unknown', issues: [] },
    message: (check && check.message) || (last && last.message) || null,
    warnings: compat && Array.isArray(compat.issues) ? compat.issues.map(i => i.message).filter(Boolean) : [],
    source: (check && check.source) || (last && last.source) || null,
  };
}

function makeNotRegisteredItem(name) {
  const now = nowIso();
  return {
    id: name,
    serverName: name,
    packageName: null,
    packageSource: null,
    installedVersion: null,
    latestVersion: null,
    targetVersion: null,
    checkedAt: now,
    result: 'check_failed',
    updateStatus: 'check_failed',
    message: `MCP "${name}" belum terdaftar di registry instalasi; metadata install kosong. Check update tidak tersedia sampai server terdaftar.`,
    compatibility: { status: 'unknown', issues: [] },
    warnings: [],
    source: null,
  };
}

function createMcpUpdateManager(options = {}) {
  const registryManager = options.registryManager || createMcpRegistryManager();
  const lifecycle = options.lifecycleManager || createLifecycleManager();

  async function checkOne(name, ctx = {}) {
    const { data } = await registryManager.readRegistry();
    const entry = data.servers?.[name];
    if (!entry) {
      return makeNotRegisteredItem(name);
    }
    const check = await lifecycle.checkAndRecord(name, registryManager, ctx);
    const after = (await registryManager.readRegistry()).data.servers[name];
    return toResponseItem(name, after || entry, check);
  }

  async function checkAll(ctx = {}) {
    const { data } = await registryManager.readRegistry();
    const names = Object.keys(data.servers || {});
    const settled = await Promise.allSettled(names.map(async (name) => {
      try {
        return await checkOne(name, ctx);
      } catch (e) {
        const entry = (data.servers || {})[name] || { installationId: name };
        return toResponseItem(name, entry, {
          at: nowIso(),
          source: null,
          installedVersion: entry.installedVersion || null,
          latestVersion: null,
          targetVersion: null,
          result: 'check_failed',
          updateStatus: 'check_failed',
          message: e && e.message ? String(e.message) : 'Check failed',
          compatibility: null,
        });
      }
    }));
    return settled.map((r, i) => {
      if (r.status === 'fulfilled') return r.value;
      const name = names[i];
      const entry = (data.servers || {})[name] || { installationId: name };
      return toResponseItem(name, entry, { at: nowIso(), result: 'check_failed', updateStatus: 'check_failed', message: 'Check failed' });
    });
  }

  async function handle(req, res, url) {
    const { send, jsonBody } = options;
    if (!url.pathname.startsWith('/api/ecosystem/mcp/updates')) return false;

    try {
      if (url.pathname === '/api/ecosystem/mcp/updates' && req.method === 'GET') {
        const items = await checkAll({ timeoutMs: 20000 });
        json(res, send, jsonBody, 200, { ok: true, checkedAt: nowIso(), count: items.length, items });
        return true;
      }

      const m = url.pathname.match(/^\/api\/ecosystem\/mcp\/updates\/([^/]+)\/check$/);
      if (m && req.method === 'POST') {
        const id = decodeURIComponent(m[1]);
        const { data } = await registryManager.readRegistry();
        const name = pickServerNameById(data, id);
        if (!name) {
          // id tidak ditemukan di registry (entri ada di config tapi metadata install kosong).
          // Jangan 404 "MCP not found"; kembalikan check_failed dengan message informatif
          // agar UI tidak menampilkan HTTP 404 dan fungsi tetap jujur (bukan palsu).
          const item = makeNotRegisteredItem(id);
          json(res, send, jsonBody, 200, { ok: true, item });
          return true;
        }
        const item = await checkOne(name, { timeoutMs: 20000 });
        json(res, send, jsonBody, 200, { ok: true, item });
        return true;
      }

      if (url.pathname.startsWith('/api/ecosystem/mcp/updates')) {
        json(res, send, jsonBody, 405, { ok: false, error: 'Method not allowed' });
        return true;
      }
    } catch (e) {
      const status = e && e.status ? e.status : 500;
      json(res, send, jsonBody, status, { ok: false, error: e && e.message ? String(e.message) : 'Internal error' });
      return true;
    }

    return false;
  }

  return { handle, checkOne, checkAll };
}

module.exports = { createMcpUpdateManager };
