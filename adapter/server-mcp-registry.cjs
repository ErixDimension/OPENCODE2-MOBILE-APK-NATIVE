'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const HOME = os.homedir();
const DEFAULT_REGISTRY_PATH = path.join(HOME, '.local/share/opencode/mcp-registry.json');
const DEFAULT_BACKUP_ROOT = path.join(HOME, '.local/share/opencode/backups');
const SCHEMA_VERSION = 2;
const SECRET_KEY_RE = /(token|secret|password|api[_-]?key|authorization|cookie|private[_-]?key|client_secret)/i;

class RegistryError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'RegistryError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function nowIso() {
  return new Date().toISOString();
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function assertSafeId(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new RegistryError('INVALID_ID', `${label} wajib diisi.`);
  if (value.length > 200) throw new RegistryError('INVALID_ID', `${label} terlalu panjang.`);
  if (value === '.' || value === '..' || /[\/\\\u0000-\u001f\u007f]/.test(value)) {
    throw new RegistryError('INVALID_ID', `${label} mengandung karakter tidak aman.`);
  }
  return value;
}

function normalizeString(value) {
  return typeof value === 'string' ? value : null;
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item === 'string').map(item => item);
}

function normalizeStatus(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function ensureDir(dir) {
  return fsp.mkdir(dir, { recursive: true, mode: 0o700 });
}

async function readJsonFile(filePath) {
  const raw = await fsp.readFile(filePath, 'utf8');
  try {
    return { raw, data: JSON.parse(raw) };
  } catch (error) {
    throw new RegistryError('INVALID_JSON', `JSON tidak valid: ${filePath}`, { cause: error.message });
  }
}

async function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const tmp = path.join(dir, `.tmp-${path.basename(filePath)}-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const fd = await fsp.open(tmp, 'w', 0o600);
  try {
    await fd.writeFile(content, 'utf8');
    await fd.sync();
  } finally {
    await fd.close();
  }
  await fsp.rename(tmp, filePath);
}

async function copyFileExclusive(src, dest) {
  await ensureDir(path.dirname(dest));
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const data = await fsp.readFile(src);
  const fd = await fsp.open(dest, flags, 0o600);
  try {
    await fd.writeFile(data);
    await fd.sync();
  } finally {
    await fd.close();
  }
  return dest;
}

function backupName(prefix) {
  const ts = nowIso().replace(/[:.]/g, '-');
  return `${prefix}.${ts}.${crypto.randomBytes(3).toString('hex')}.json`;
}

function redactForLog(text) {
  return String(text)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/((?:token|secret|password|api[_-]?key|authorization|cookie|client_secret)\s*[:=]\s*)([^\s,;]+)/gi, '$1***');
}

function classifyEnvKey(key) {
  return SECRET_KEY_RE.test(key) ? 'secret' : 'plain';
}

function normalizeEnvironment(input, existing) {
  const base = isObject(existing) ? existing : {};
  const out = {
    declaredKeys: normalizeStringArray(base.declaredKeys),
    values: isObject(base.values) ? { ...base.values } : {},
    secretKeys: normalizeStringArray(base.secretKeys),
    source: normalizeString(base.source) || 'config',
  };
  if (input === undefined) return out;
  if (!isObject(input)) throw new RegistryError('INVALID_SCHEMA', 'environment harus object.');
  if (input.source !== undefined) out.source = normalizeString(input.source) || out.source;

  // declaredKeys can be provided as full declaration.
  if (input.declaredKeys !== undefined) {
    out.declaredKeys = normalizeStringArray(input.declaredKeys);
  }

  // values: only accept non-secret keys; never store secret values.
  if (input.values !== undefined) {
    if (!isObject(input.values)) throw new RegistryError('INVALID_SCHEMA', 'environment.values harus object.');
    for (const [k, v] of Object.entries(input.values)) {
      assertSafeId(k, 'environment key');
      if (classifyEnvKey(k) === 'secret') {
        throw new RegistryError('SECRET_FORBIDDEN', `Nilai secret tidak boleh disimpan di registry: ${k}`);
      }
      if (typeof v !== 'string') throw new RegistryError('INVALID_SCHEMA', `environment.values.${k} harus string.`);
      out.values[k] = v;
      if (!out.declaredKeys.includes(k)) out.declaredKeys.push(k);
      out.secretKeys = out.secretKeys.filter(x => x !== k);
    }
  }

  if (input.secretKeys !== undefined) {
    const keys = normalizeStringArray(input.secretKeys);
    for (const k of keys) {
      assertSafeId(k, 'environment secret key');
      // never keep a value for secret key
      delete out.values[k];
      if (!out.secretKeys.includes(k)) out.secretKeys.push(k);
      if (!out.declaredKeys.includes(k)) out.declaredKeys.push(k);
    }
  }

  // If declaredKeys includes a secret-like key but no explicit classification, treat as secret.
  for (const k of out.declaredKeys) {
    if (classifyEnvKey(k) === 'secret') {
      delete out.values[k];
      if (!out.secretKeys.includes(k)) out.secretKeys.push(k);
    }
  }
  out.declaredKeys = [...new Set(out.declaredKeys)];
  out.secretKeys = [...new Set(out.secretKeys)];
  return out;
}

function normalizeRuntimeEvidence(input, existing) {
  const base = isObject(existing) ? existing : {};
  const out = {
    status: normalizeStatus(base.status, ['unknown', 'connected', 'disconnected', 'stopped', 'error'], 'unknown'),
    checkedAt: normalizeString(base.checkedAt),
    source: normalizeString(base.source),
    detail: normalizeString(base.detail),
  };
  if (input === undefined) return out;
  if (!isObject(input)) throw new RegistryError('INVALID_SCHEMA', 'runtimeEvidence harus object.');
  if (input.status !== undefined) out.status = normalizeStatus(input.status, ['unknown', 'connected', 'disconnected', 'stopped', 'error'], out.status);
  if (input.checkedAt !== undefined) out.checkedAt = normalizeString(input.checkedAt);
  if (input.source !== undefined) out.source = normalizeString(input.source);
  if (input.detail !== undefined) out.detail = normalizeString(input.detail);
  return out;
}

function normalizeCompatibility(input, existing) {
  const base = isObject(existing) ? existing : {};
  const out = {
    status: normalizeStatus(base.status, ['compatible', 'incompatible', 'needs_review', 'not_verified', 'unknown'], 'unknown'),
    checkedAt: normalizeString(base.checkedAt),
    reason: normalizeString(base.reason),
    issues: Array.isArray(base.issues) ? base.issues.filter(isObject).map(x => deepClone(x)) : [],
    evidence: isObject(base.evidence) ? deepClone(base.evidence) : null,
  };
  if (input === undefined) return out;
  if (!isObject(input)) throw new RegistryError('INVALID_SCHEMA', 'compatibility harus object.');
  if (input.status !== undefined) out.status = normalizeStatus(input.status, ['compatible', 'incompatible', 'needs_review', 'not_verified', 'unknown'], out.status);
  if (input.checkedAt !== undefined) out.checkedAt = normalizeString(input.checkedAt);
  if (input.reason !== undefined) out.reason = normalizeString(input.reason);
  if (input.issues !== undefined) out.issues = Array.isArray(input.issues) ? input.issues.filter(isObject).map(x => deepClone(x)) : [];
  if (input.evidence !== undefined) out.evidence = isObject(input.evidence) ? deepClone(input.evidence) : (input.evidence === null ? null : out.evidence);
  return out;
}

function normalizeLastCheck(input, existing) {
  const base = isObject(existing) ? existing : {};
  const out = {
    at: normalizeString(base.at),
    source: normalizeString(base.source),
    installedVersion: normalizeString(base.installedVersion),
    latestVersion: normalizeString(base.latestVersion),
    targetVersion: normalizeString(base.targetVersion),
    result: normalizeString(base.result),
    message: normalizeString(base.message),
    compatibility: normalizeCompatibility(base.compatibility, undefined),
  };
  if (input === undefined) return out;
  if (!isObject(input)) throw new RegistryError('INVALID_SCHEMA', 'lastCheck harus object.');
  for (const k of ['at','source','installedVersion','latestVersion','targetVersion','result','message']) {
    if (input[k] !== undefined) out[k] = normalizeString(input[k]);
  }
  if (input.compatibility !== undefined) out.compatibility = normalizeCompatibility(input.compatibility, out.compatibility);
  return out;
}

function normalizeOperationState(input, existing) {
  const base = isObject(existing) ? existing : {};
  const out = {
    status: normalizeStatus(base.status, ['idle', 'in_progress', 'failed', 'cancelled', 'completed'], 'idle'),
    operation: normalizeString(base.operation),
    at: normalizeString(base.at),
    detail: normalizeString(base.detail),
  };
  if (input === undefined) return out;
  if (!isObject(input)) throw new RegistryError('INVALID_SCHEMA', 'operationState harus object.');
  if (input.status !== undefined) out.status = normalizeStatus(input.status, ['idle', 'in_progress', 'failed', 'cancelled', 'completed'], out.status);
  if (input.operation !== undefined) out.operation = normalizeString(input.operation);
  if (input.at !== undefined) out.at = normalizeString(input.at);
  if (input.detail !== undefined) out.detail = normalizeString(input.detail);
  return out;
}

function normalizeHistoryItem(item) {
  if (!isObject(item)) throw new RegistryError('INVALID_SCHEMA', 'history item harus object.');
  return {
    at: normalizeString(item.at) || nowIso(),
    action: normalizeString(item.action) || 'unknown',
    result: normalizeString(item.result) || 'unknown',
    version: normalizeString(item.version),
    source: normalizeString(item.source),
    message: normalizeString(item.message),
  };
}

function normalizeRollback(input, existing) {
  const base = isObject(existing) ? existing : {};
  const out = {
    available: typeof base.available === 'boolean' ? base.available : false,
    manifestPath: normalizeString(base.manifestPath),
    previousVersion: normalizeString(base.previousVersion),
    previousInstallDir: normalizeString(base.previousInstallDir),
    previousEntrypoint: normalizeString(base.previousEntrypoint),
  };
  if (input === undefined) return out;
  if (!isObject(input)) throw new RegistryError('INVALID_SCHEMA', 'rollback harus object.');
  if (input.available !== undefined) out.available = !!input.available;
  for (const k of ['manifestPath', 'previousVersion', 'previousInstallDir', 'previousEntrypoint']) {
    if (input[k] !== undefined) out[k] = normalizeString(input[k]);
  }
  return out;
}

function normalizeConfigReference(input, existing, serverName) {
  const base = isObject(existing) ? existing : {};
  const out = {
    configPath: normalizeString(base.configPath) || path.join(HOME, '.config/opencode/opencode.json'),
    configKey: normalizeString(base.configKey) || `mcp.servers.${serverName}`,
  };
  if (input === undefined) return out;
  if (!isObject(input)) throw new RegistryError('INVALID_SCHEMA', 'configReference harus object.');
  if (input.configPath !== undefined) out.configPath = normalizeString(input.configPath) || out.configPath;
  if (input.configKey !== undefined) out.configKey = normalizeString(input.configKey) || out.configKey;
  return out;
}

function normalizeServerEntry(name, input, existing) {
  const base = isObject(existing) ? deepClone(existing) : {};
  const src = isObject(input) ? input : {};
  const serverName = assertSafeId(normalizeString(src.serverName) || normalizeString(base.serverName) || name, 'serverName');
  if (name !== serverName) throw new RegistryError('INVALID_SCHEMA', `Key server (${name}) tidak cocok dengan serverName (${serverName}).`);
  const installationId = normalizeString(src.installationId) || normalizeString(base.installationId);
  if (!installationId) throw new RegistryError('INVALID_SCHEMA', `installationId wajib untuk ${name}.`);
  assertSafeId(installationId, 'installationId');

  const out = {
    ...base,
    installationId,
    serverName,
    sourceType: normalizeString(src.sourceType) || normalizeString(base.sourceType) || 'unknown',
    packageName: normalizeString(src.packageName) || normalizeString(base.packageName),
    repositoryUrl: normalizeString(src.repositoryUrl) || normalizeString(base.repositoryUrl),
    installedVersion: normalizeString(src.installedVersion) || normalizeString(base.installedVersion),
    targetVersion: normalizeString(src.targetVersion) || normalizeString(base.targetVersion),
    runtime: normalizeString(src.runtime) || normalizeString(base.runtime) || 'node',
    transport: normalizeString(src.transport) || normalizeString(base.transport) || 'stdio',
    installDir: normalizeString(src.installDir) || normalizeString(base.installDir),
    entrypoint: normalizeString(src.entrypoint) || normalizeString(base.entrypoint),
    command: Array.isArray(src.command) ? normalizeStringArray(src.command) : (Array.isArray(base.command) ? normalizeStringArray(base.command) : null),
    cwd: normalizeString(src.cwd) || normalizeString(base.cwd),
    dependencyMetadata: isObject(src.dependencyMetadata) ? { ...(isObject(base.dependencyMetadata) ? base.dependencyMetadata : {}), ...src.dependencyMetadata } : (isObject(base.dependencyMetadata) ? base.dependencyMetadata : {}),
    installedAt: normalizeString(src.installedAt) || normalizeString(base.installedAt),
    lastUpdatedAt: normalizeString(src.lastUpdatedAt) || normalizeString(base.lastUpdatedAt),
    configReference: normalizeConfigReference(src.configReference, base.configReference, serverName),
    environment: normalizeEnvironment(src.environment, base.environment),
    persistentDataDir: normalizeString(src.persistentDataDir) || normalizeString(base.persistentDataDir),
    persistentDataFiles: Array.isArray(src.persistentDataFiles) ? normalizeStringArray(src.persistentDataFiles) : (Array.isArray(base.persistentDataFiles) ? normalizeStringArray(base.persistentDataFiles) : []),
    installationStatus: (() => {
      const raw = normalizeString(src.installationStatus) || normalizeString(base.installationStatus) || normalizeString(base.status);
      const mapped = raw === 'active' ? 'installed' : raw;
      return normalizeStatus(mapped, ['installed', 'needs_review', 'registration_failed', 'invalid'], 'installed');
    })(),
    runtimeEvidence: normalizeRuntimeEvidence(src.runtimeEvidence, base.runtimeEvidence),
    updateStatus: normalizeStatus(src.updateStatus || base.updateStatus, ['unknown', 'up_to_date', 'update_available', 'check_failed', 'unsupported', 'needs_review'], 'unknown'),
    lastCheck: normalizeLastCheck(src.lastCheck, base.lastCheck),
    compatibility: normalizeCompatibility(src.compatibility, base.compatibility || (base.lastCheck && base.lastCheck.compatibility)),
    operationState: normalizeOperationState(src.operationState, base.operationState),
    backupRefs: Array.isArray(src.backupRefs) ? src.backupRefs.filter(isObject).map(x => deepClone(x)) : (Array.isArray(base.backupRefs) ? base.backupRefs.filter(isObject).map(x => deepClone(x)) : []),
    rollback: normalizeRollback(src.rollback, base.rollback),
    history: Array.isArray(src.history) ? src.history.map(normalizeHistoryItem) : (Array.isArray(base.history) ? base.history.map(normalizeHistoryItem) : []),
    needsReview: typeof src.needsReview === 'boolean' ? src.needsReview : (typeof base.needsReview === 'boolean' ? base.needsReview : false),
    needsReviewReason: normalizeString(src.needsReviewReason) || normalizeString(base.needsReviewReason),
    managedByInstaller: typeof src.managedByInstaller === 'boolean' ? src.managedByInstaller : (typeof base.managedByInstaller === 'boolean' ? base.managedByInstaller : false),
  };

  // keep old unknown-safe top-level fields except normalized ones (from existing entry)
  for (const [k, v] of Object.entries(base)) {
    if (!(k in out)) out[k] = v;
  }
  // carry through unknown-safe top-level fields from input not already normalized
  for (const [k, v] of Object.entries(src)) {
    if (!(k in out) && !(k in base)) out[k] = deepClone(v);
  }
  // legacy mirror (kept for compatibility); source of truth is installationStatus/runtimeEvidence/updateStatus/operationState
  out.status = out.installationStatus;
  return out;
}

function validateRegistryShape(registry) {
  if (!isObject(registry)) throw new RegistryError('INVALID_SCHEMA', 'Registry harus object.');
  if (!isObject(registry.servers)) throw new RegistryError('INVALID_SCHEMA', 'registry.servers harus object.');
  const seenIds = new Set();
  const seenPkg = new Set();
  for (const [name, entry] of Object.entries(registry.servers)) {
    assertSafeId(name, 'server key');
    const normalized = normalizeServerEntry(name, entry, entry);
    if (seenIds.has(normalized.installationId)) throw new RegistryError('DUPLICATE_ID', `Duplicate installationId: ${normalized.installationId}`);
    seenIds.add(normalized.installationId);
    const pkgKey = `${normalized.sourceType || 'unknown'}::${normalized.packageName || ''}::${normalized.installDir || ''}`;
    if (normalized.packageName && seenPkg.has(pkgKey)) {
      // same package can exist? allow different installDir but flag duplicate package+dir only
      throw new RegistryError('DUPLICATE_PACKAGE', `Duplicate package registration: ${pkgKey}`);
    }
    if (normalized.packageName) seenPkg.add(pkgKey);
    // ensure no secret values leaked into values by key classification
    for (const k of Object.keys(normalized.environment?.values || {})) {
      if (classifyEnvKey(k) === 'secret') throw new RegistryError('SECRET_FORBIDDEN', `Secret value tersimpan untuk key ${k}`);
    }
  }
  return true;
}

function migrateRegistryData(input, options = {}) {
  if (!isObject(input)) throw new RegistryError('INVALID_SCHEMA', 'Registry harus object.');
  const src = deepClone(input);
  const serversSrc = isObject(src.servers) ? src.servers : {};
  const servers = {};
  for (const [name, entry] of Object.entries(serversSrc)) {
    const normalized = normalizeServerEntry(name, {}, entry); // normalize existing
    // enrich environment from active config reference if provided
    if (options.configServers && isObject(options.configServers[name])) {
      const cfg = options.configServers[name];
      const env = isObject(cfg.environment) ? cfg.environment : (isObject(cfg.env) ? cfg.env : {});
      const declaredKeys = Object.keys(env);
      const secretKeys = [];
      const values = { ...(normalized.environment.values || {}) };
      for (const k of declaredKeys) {
        if (classifyEnvKey(k) === 'secret') {
          secretKeys.push(k);
          delete values[k];
        } else {
          // preserve non-secret actual config value when present
          const v = env[k];
          if (typeof v === 'string') values[k] = v;
        }
      }
      normalized.environment = normalizeEnvironment({
        declaredKeys: [...new Set([...(normalized.environment.declaredKeys || []), ...declaredKeys])],
        values,
        secretKeys: [...new Set([...(normalized.environment.secretKeys || []), ...secretKeys])],
        source: 'config',
      }, normalized.environment);
    }
    // if memory has known persistent path from earlier migration, keep it (already in entry)
    if (name === 'memory' && !normalized.persistentDataDir && options.memoryPersistentDataDir) {
      normalized.persistentDataDir = options.memoryPersistentDataDir;
    }
    servers[name] = normalized;
  }
  const out = {
    ...src,
    schemaVersion: SCHEMA_VERSION,
    updatedAt: nowIso(),
    servers,
  };
  // preserve unknown root keys except normalized
  validateRegistryShape(out);
  return out;
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function createMcpRegistryManager(options = {}) {
  const registryPath = options.registryPath || DEFAULT_REGISTRY_PATH;
  const backupRoot = options.backupRoot || DEFAULT_BACKUP_ROOT;
  const lockPath = options.lockPath || `${registryPath}.lock`;
  const lockTimeoutMs = options.lockTimeoutMs || 10000;
  const lockStaleMs = options.lockStaleMs || 60000;

  async function acquireLock() {
    const start = Date.now();
    await ensureDir(path.dirname(lockPath));
    while (true) {
      try {
        const fd = await fsp.open(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        await fd.writeFile(JSON.stringify({ pid: process.pid, at: nowIso() }), 'utf8');
        await fd.close();
        return async function release() {
          try { await fsp.unlink(lockPath); } catch {}
        };
      } catch (error) {
        if (error.code !== 'EEXIST') throw new RegistryError('LOCK_ERROR', `Gagal mengambil lock: ${error.message}`);
        try {
          const st = await fsp.stat(lockPath);
          if (Date.now() - st.mtimeMs > lockStaleMs) {
            await fsp.unlink(lockPath);
            continue;
          }
        } catch {}
        if (Date.now() - start > lockTimeoutMs) {
          throw new RegistryError('LOCK_TIMEOUT', 'Registry lock timeout / concurrent write conflict.');
        }
        await sleep(100);
      }
    }
  }

  async function withLock(fn) {
    const release = await acquireLock();
    try { return await fn(); } finally { await release(); }
  }

  async function readRegistry() {
    const { raw, data } = await readJsonFile(registryPath);
    return { data, raw, hash: sha256(raw), path: registryPath };
  }

  async function validateRegistry(registry) {
    validateRegistryShape(registry);
    return { ok: true };
  }

  async function backupRegistryFile(reason = 'backup') {
    await ensureDir(backupRoot);
    const name = backupName(`mcp-registry.${reason}`);
    const dest = path.join(backupRoot, name);
    await copyFileExclusive(registryPath, dest);
    const { raw } = await readJsonFile(dest);
    return { path: dest, sha256: sha256(raw), bytes: Buffer.byteLength(raw, 'utf8') };
  }

  async function writeRegistry(nextRegistry, meta = {}) {
    validateRegistryShape(nextRegistry);
    const raw = JSON.stringify(nextRegistry, null, 2) + '\n';
    // verify round-trip parse before write
    JSON.parse(raw);
    const backup = fs.existsSync(registryPath) ? await backupRegistryFile(meta.reason || 'prewrite') : null;
    await writeFileAtomic(registryPath, raw);
    const verify = await readJsonFile(registryPath);
    validateRegistryShape(verify.data);
    const verifyRaw = JSON.stringify(verify.data, null, 2) + '\n';
    if (sha256(verifyRaw) !== sha256(raw)) {
      // attempt restore from backup
      if (backup) {
        await copyFileExclusive(backup.path, `${registryPath}.restore-failed-${Date.now()}.json`).catch(()=>{});
        const bak = await fsp.readFile(backup.path, 'utf8');
        await writeFileAtomic(registryPath, bak);
      }
      throw new RegistryError('POST_WRITE_VERIFY_FAILED', 'Verifikasi tulis registry gagal; restore dicoba.');
    }
    return { backup, hash: sha256(raw), path: registryPath };
  }

  async function migrateRegistry(options2 = {}) {
    return withLock(async () => {
      const { data } = await readRegistry();
      const migrated = migrateRegistryData(data, options2);
      const result = await writeRegistry(migrated, { reason: 'migrate' });
      return { registry: migrated, ...result };
    });
  }

  function getServer(registry, serverName) {
    if (!isObject(registry?.servers) || !isObject(registry.servers[serverName])) {
      throw new RegistryError('NOT_FOUND', `Server registry tidak ditemukan: ${serverName}`);
    }
    return registry.servers[serverName];
  }

  async function updateServer(serverName, mutator, meta = {}) {
    return withLock(async () => {
      const { data } = await readRegistry();
      validateRegistryShape(data);
      const existing = getServer(data, serverName);
      const nextEntry = await mutator(deepClone(existing), deepClone(data));
      const next = deepClone(data);
      next.servers[serverName] = normalizeServerEntry(serverName, nextEntry, nextEntry);
      next.updatedAt = nowIso();
      validateRegistryShape(next);
      const result = await writeRegistry(next, { reason: meta.reason || 'update' });
      return { registry: next, entry: next.servers[serverName], ...result };
    });
  }

  async function registerInstallation(serverName, input, meta = {}) {
    assertSafeId(serverName, 'serverName');
    return withLock(async () => {
      const { data } = await readRegistry();
      validateRegistryShape(data);
      if (data.servers[serverName]) throw new RegistryError('DUPLICATE_SERVER', `Server sudah terdaftar: ${serverName}`);
      const candidate = normalizeServerEntry(serverName, { ...input, serverName }, { serverName });
      for (const [name, entry] of Object.entries(data.servers)) {
        if (entry.installationId === candidate.installationId) throw new RegistryError('DUPLICATE_ID', `installationId sudah dipakai: ${candidate.installationId}`);
        if (candidate.packageName && entry.packageName === candidate.packageName && entry.installDir === candidate.installDir && entry.sourceType === candidate.sourceType) {
          throw new RegistryError('DUPLICATE_PACKAGE', `Package registration duplikat untuk ${name}`);
        }
      }
      const next = deepClone(data);
      next.servers[serverName] = candidate;
      next.updatedAt = nowIso();
      const result = await writeRegistry(next, { reason: meta.reason || 'register' });
      return { registry: next, entry: candidate, ...result };
    });
  }

  async function updateInstallationMetadata(serverName, patch, meta = {}) {
    return updateServer(serverName, async (existing) => {
      const merged = normalizeServerEntry(serverName, { ...existing, ...patch, serverName, installationId: existing.installationId }, existing);
      // never allow installationId change
      merged.installationId = existing.installationId;
      return merged;
    }, { reason: meta.reason || 'update-metadata' });
  }

  async function recordRuntimeEvidence(serverName, evidence, meta = {}) {
    if (!isObject(evidence)) throw new RegistryError('INVALID_SCHEMA', 'runtime evidence harus object.');
    if (!evidence.source || !evidence.checkedAt) {
      throw new RegistryError('INVALID_EVIDENCE', 'Runtime evidence wajib memiliki source dan checkedAt.');
    }
    return updateServer(serverName, async (existing) => {
      existing.runtimeEvidence = normalizeRuntimeEvidence(evidence, existing.runtimeEvidence);
      return existing;
    }, { reason: meta.reason || 'runtime-evidence' });
  }

  async function recordCheckResult(serverName, check, meta = {}) {
    if (!isObject(check)) throw new RegistryError('INVALID_SCHEMA', 'check result harus object.');
    return updateServer(serverName, async (existing) => {
      existing.lastCheck = normalizeLastCheck(check, existing.lastCheck);
      if (check.compatibility !== undefined) {
        existing.compatibility = normalizeCompatibility(check.compatibility, existing.compatibility);
        existing.lastCheck.compatibility = normalizeCompatibility(check.compatibility, existing.lastCheck.compatibility);
      }
      if (check.updateStatus) existing.updateStatus = normalizeStatus(check.updateStatus, ['unknown', 'up_to_date', 'update_available', 'check_failed', 'unsupported', 'needs_review'], existing.updateStatus);
      if (check.targetVersion !== undefined) existing.targetVersion = normalizeString(check.targetVersion);
      existing.lastCheckedAt = normalizeString(check.at) || existing.lastCheckedAt;
      return existing;
    }, { reason: meta.reason || 'check-result' });
  }

  async function recordOperation(serverName, operation, meta = {}) {
    if (!isObject(operation)) throw new RegistryError('INVALID_SCHEMA', 'operation harus object.');
    return updateServer(serverName, async (existing) => {
      existing.operationState = normalizeOperationState(operation, existing.operationState);
      existing.history = [...(existing.history || []), normalizeHistoryItem({
        at: operation.at || nowIso(),
        action: operation.operation || operation.action || 'operation',
        result: operation.status || operation.result || 'unknown',
        version: operation.version || null,
        source: operation.source || null,
        message: operation.detail || operation.message || null,
      })];
      return existing;
    }, { reason: meta.reason || 'operation' });
  }

  async function recordBackupReference(serverName, ref, meta = {}) {
    if (!isObject(ref)) throw new RegistryError('INVALID_SCHEMA', 'backup ref harus object.');
    return updateServer(serverName, async (existing) => {
      const item = {
        at: normalizeString(ref.at) || nowIso(),
        type: normalizeString(ref.type) || 'backup',
        path: normalizeString(ref.path),
        sha256: normalizeString(ref.sha256),
        manifestPath: normalizeString(ref.manifestPath),
        note: normalizeString(ref.note),
      };
      existing.backupRefs = [...(existing.backupRefs || []), item];
      return existing;
    }, { reason: meta.reason || 'backup-ref' });
  }

  async function recordRollbackReference(serverName, rollback, meta = {}) {
    if (!isObject(rollback)) throw new RegistryError('INVALID_SCHEMA', 'rollback harus object.');
    return updateServer(serverName, async (existing) => {
      existing.rollback = normalizeRollback(rollback, existing.rollback);
      return existing;
    }, { reason: meta.reason || 'rollback-ref' });
  }

  async function markNeedsReview(serverName, reason, meta = {}) {
    return updateServer(serverName, async (existing) => {
      existing.needsReview = true;
      existing.needsReviewReason = normalizeString(reason) || 'needs_review';
      existing.installationStatus = 'needs_review';
      existing.status = 'needs_review';
      return existing;
    }, { reason: meta.reason || 'needs-review' });
  }

  return {
    registryPath,
    backupRoot,
    lockPath,
    readRegistry,
    validateRegistry: async (registry) => { validateRegistryShape(registry || (await readRegistry()).data); return { ok: true }; },
    migrateRegistry,
    registerInstallation,
    updateInstallationMetadata,
    recordRuntimeEvidence,
    recordCheckResult,
    recordOperation,
    recordBackupReference,
    recordRollbackReference,
    markNeedsReview,
    _internal: { migrateRegistryData, normalizeServerEntry, validateRegistryShape, classifyEnvKey },
  };
}

module.exports = {
  createMcpRegistryManager,
  migrateRegistryData,
  validateRegistryShape,
  normalizeServerEntry,
  classifyEnvKey,
  RegistryError,
  SCHEMA_VERSION,
};
