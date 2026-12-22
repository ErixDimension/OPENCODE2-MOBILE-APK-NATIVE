'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const HOME = os.homedir();
const DEFAULT_OPERATIONS_PATH = path.join(HOME, '.local/share/opencode/mcp-operations.json');
const DEFAULT_BACKUP_ROOT = path.join(HOME, '.local/share/opencode/backups');
const DEFAULT_CONCURRENCY_LIMIT = 2;
const MAX_CONCURRENCY_LIMIT = 4;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'rolled_back', 'skipped']);
const ACTIVE_STATUSES = new Set(['queued', 'inspecting', 'staging', 'validating', 'backing_up', 'applying', 'verifying']);
const CRITICAL_STATUSES = new Set(['backing_up', 'applying', 'verifying']); // not safe to cancel blindly

function nowIso() { return new Date().toISOString(); }
function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function deepClone(v) { return JSON.parse(JSON.stringify(v)); }
function sha256(bufOrStr) { return crypto.createHash('sha256').update(bufOrStr).digest('hex'); }
function safeIdPart(v) { return String(v || '').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80) || 'unknown'; }

async function ensureDir(dir) { await fsp.mkdir(dir, { recursive: true, mode: 0o700 }); }

async function readJsonIfExists(filePath, fallback) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return { exists: true, raw, data: JSON.parse(raw) };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, raw: null, data: fallback };
    throw e;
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

function normalizeConcurrencyLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_CONCURRENCY_LIMIT;
  return Math.min(MAX_CONCURRENCY_LIMIT, Math.floor(n));
}

function makeOpId(prefix = 'op') {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function summarizeBulk(items) {
  const summary = { totalSelected: items.length, succeeded: 0, failed: 0, skipped: 0, cancelled: 0, rolledBack: 0, queued: 0, running: 0 };
  for (const item of items) {
    const s = item.status;
    if (s === 'completed') summary.succeeded++;
    else if (s === 'failed') summary.failed++;
    else if (s === 'skipped') summary.skipped++;
    else if (s === 'cancelled') summary.cancelled++;
    else if (s === 'rolled_back') summary.rolledBack++;
    else if (s === 'queued') summary.queued++;
    else if (ACTIVE_STATUSES.has(s)) summary.running++;
  }
  return summary;
}

function redactEnvForManifest(env) {
  const out = { declaredKeys: [], secretKeys: [], nonSecretValues: {} };
  if (!isObject(env)) return out;
  const declared = Array.isArray(env.declaredKeys) ? env.declaredKeys.filter(k => typeof k === 'string') : [];
  const secretKeys = Array.isArray(env.secretKeys) ? env.secretKeys.filter(k => typeof k === 'string') : [];
  const values = isObject(env.values) ? env.values : {};
  out.declaredKeys = [...new Set(declared)];
  out.secretKeys = [...new Set(secretKeys)];
  for (const [k, v] of Object.entries(values)) {
    if (out.secretKeys.includes(k)) continue;
    if (/(token|secret|password|api[_-]?key|authorization|cookie|private[_-]?key|client_secret)/i.test(k)) continue;
    if (typeof v === 'string') out.nonSecretValues[k] = v;
  }
  return out;
}

async function walkFiles(rootDir, options = {}) {
  const excludeAbsolute = new Set((options.excludeAbsolute || []).map(p => path.resolve(p)));
  const out = [];
  async function walk(current) {
    const resolved = path.resolve(current);
    if (excludeAbsolute.has(resolved)) return;
    let st;
    try { st = await fsp.lstat(resolved); } catch { return; }
    if (st.isSymbolicLink()) {
      out.push({ path: resolved, rel: path.relative(rootDir, resolved), type: 'symlink', size: 0 });
      return;
    }
    if (st.isDirectory()) {
      const entries = await fsp.readdir(resolved, { withFileTypes: true });
      entries.sort((a,b)=>a.name.localeCompare(b.name));
      for (const ent of entries) await walk(path.join(resolved, ent.name));
      return;
    }
    if (st.isFile()) {
      out.push({ path: resolved, rel: path.relative(rootDir, resolved), type: 'file', size: st.size, mode: st.mode & 0o777 });
    }
  }
  if (rootDir && fs.existsSync(rootDir)) await walk(rootDir);
  out.sort((a,b)=>a.rel.localeCompare(b.rel));
  return out;
}

async function hashFile(filePath) {
  const buf = await fsp.readFile(filePath);
  return sha256(buf);
}

async function buildBackupManifest(entry, options = {}) {
  if (!isObject(entry)) throw new Error('entry is required');
  const installDir = entry.installDir ? path.resolve(entry.installDir) : null;
  const exclude = [];
  // Never include persistent data files in install backup inventory/cleanup scope.
  for (const p of (Array.isArray(entry.persistentDataFiles) ? entry.persistentDataFiles : [])) {
    if (typeof p === 'string' && p.trim()) exclude.push(p);
  }
  if (typeof entry.persistentDataDir === 'string' && entry.persistentDataDir.trim()) {
    exclude.push(entry.persistentDataDir);
  }
  const files = installDir ? await walkFiles(installDir, { excludeAbsolute: exclude }) : [];
  const inventory = [];
  for (const f of files) {
    if (f.type === 'file') {
      inventory.push({ rel: f.rel, type: 'file', size: f.size, mode: f.mode, sha256: await hashFile(f.path) });
    } else {
      inventory.push({ rel: f.rel, type: f.type, size: f.size });
    }
  }
  const fingerprint = isObject(options.fingerprint) ? {
    packageJsonSha256: String(options.fingerprint.packageJsonSha256 || ''),
    entrypointSha256: String(options.fingerprint.entrypointSha256 || ''),
    version: String(options.fingerprint.version || ''),
    entrypoint: String(options.fingerprint.entrypoint || ''),
    boundAt: nowIso(),
  } : null;
  const manifest = {
    schemaVersion: 1,
    kind: 'mcp-install-backup-manifest',
    createdAt: nowIso(),
    operationId: options.operationId || null,
    transactionId: String(options.transactionId || '').trim() || null,
    installationId: entry.installationId || null,
    serverName: entry.serverName || null,
    packageName: entry.packageName || null,
    sourceType: entry.sourceType || null,
    installedVersion: entry.installedVersion || null,
    targetVersion: options.targetVersion || null,
    installDir,
    entrypoint: entry.entrypoint || null,
    command: Array.isArray(entry.command) ? [...entry.command] : null,
    cwd: entry.cwd || null,
    configReference: isObject(entry.configReference) ? deepClone(entry.configReference) : null,
    environment: redactEnvForManifest(entry.environment),
    persistentDataDir: entry.persistentDataDir || null,
    persistentDataFiles: Array.isArray(entry.persistentDataFiles) ? [...entry.persistentDataFiles] : [],
    fingerprint,
    files: inventory,
    notes: [
      'Manifest does not contain secret values.',
      'Persistent data files/dirs are excluded from install artifact inventory and must never be deleted by cleanup.',
      fingerprint ? 'Fingerprint bound to transactionId and staged artifact (packageJsonSha256/entrypointSha256/version/entrypoint).' : null,
    ].filter(Boolean),
  };
  manifest.manifestHash = sha256(JSON.stringify({ ...manifest, manifestHash: null }));
  return manifest;
}

async function verifyBackupManifest(manifest, options = {}) {
  const errors = [];
  if (!isObject(manifest)) return { ok: false, errors: ['Manifest is not an object'] };
  if (manifest.kind !== 'mcp-install-backup-manifest') errors.push('Invalid manifest kind');
  if (manifest.schemaVersion !== 1) errors.push('Unsupported manifest schemaVersion');
  // TransactionId binding (if required by caller).
  const requiredTxId = String(options.transactionId || '').trim();
  if (requiredTxId && String(manifest.transactionId || '') !== requiredTxId) {
    errors.push(`TransactionId mismatch: expected ${requiredTxId}, got ${manifest.transactionId || null}`);
  }
  // Fingerprint binding (if required by caller).
  const requiredFp = isObject(options.fingerprint) ? options.fingerprint : null;
  if (requiredFp && isObject(manifest.fingerprint)) {
    const fp = manifest.fingerprint;
    if (requiredFp.packageJsonSha256 && String(fp.packageJsonSha256 || '') !== String(requiredFp.packageJsonSha256)) {
      errors.push('Fingerprint packageJsonSha256 mismatch');
    }
    if (requiredFp.entrypointSha256 && String(fp.entrypointSha256 || '') !== String(requiredFp.entrypointSha256)) {
      errors.push('Fingerprint entrypointSha256 mismatch');
    }
    if (requiredFp.version && String(fp.version || '') !== String(requiredFp.version)) {
      errors.push('Fingerprint version mismatch');
    }
    if (requiredFp.entrypoint && String(fp.entrypoint || '') !== String(requiredFp.entrypoint)) {
      errors.push('Fingerprint entrypoint mismatch');
    }
  } else if (requiredFp && !manifest.fingerprint) {
    errors.push('Fingerprint missing from manifest (fingerprint required by caller)');
  }
  const copy = { ...manifest, manifestHash: null };
  const expected = sha256(JSON.stringify(copy));
  if (manifest.manifestHash !== expected) errors.push('Manifest hash mismatch');
  const installDir = manifest.installDir ? path.resolve(manifest.installDir) : null;
  if (options.verifyFiles && installDir) {
    for (const f of (Array.isArray(manifest.files) ? manifest.files : [])) {
      if (!f || f.type !== 'file') continue;
      const abs = path.resolve(installDir, f.rel || '');
      if (!abs.startsWith(installDir + path.sep) && abs !== installDir) {
        errors.push(`Invalid file path in manifest: ${f.rel}`);
        continue;
      }
      try {
        const st = await fsp.stat(abs);
        if (!st.isFile()) { errors.push(`Not a file: ${f.rel}`); continue; }
        const h = await hashFile(abs);
        if (h !== f.sha256) errors.push(`File hash mismatch: ${f.rel}`);
      } catch (e) {
        errors.push(`Missing/unreadable file: ${f.rel}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function defaultStore() {
  return { schemaVersion: 1, updatedAt: nowIso(), operations: {}, serverLocks: {}, bulkOperations: {} };
}

function createOperationStore(options = {}) {
  const operationsPath = options.operationsPath || DEFAULT_OPERATIONS_PATH;
  let mu = Promise.resolve();

  async function load() {
    const { data } = await readJsonIfExists(operationsPath, defaultStore());
    const store = isObject(data) ? data : defaultStore();
    if (!isObject(store.operations)) store.operations = {};
    if (!isObject(store.serverLocks)) store.serverLocks = {};
    if (!isObject(store.bulkOperations)) store.bulkOperations = {};
    if (!store.schemaVersion) store.schemaVersion = 1;
    return store;
  }

  async function save(store) {
    store.updatedAt = nowIso();
    await writeFileAtomic(operationsPath, JSON.stringify(store, null, 2) + '\n');
    return store;
  }

  function withMutex(fn) {
    const run = mu.then(fn, fn);
    mu = run.then(() => undefined, () => undefined);
    return run;
  }

  async function getOperation(operationId) {
    return withMutex(async () => {
      const store = await load();
      return store.operations[operationId] || null;
    });
  }

  async function getBulk(bulkId) {
    return withMutex(async () => {
      const store = await load();
      return store.bulkOperations[bulkId] || null;
    });
  }

  async function listOperations(filter = {}) {
    return withMutex(async () => {
      const store = await load();
      let items = Object.values(store.operations);
      if (filter.serverName) items = items.filter(op => op.serverName === filter.serverName);
      if (filter.bulkId) items = items.filter(op => op.bulkId === filter.bulkId);
      if (filter.status) items = items.filter(op => op.status === filter.status);
      items.sort((a,b)=>String(b.createdAt||'').localeCompare(String(a.createdAt||'')));
      return items;
    });
  }

  async function putOperation(op) {
    return withMutex(async () => {
      const store = await load();
      store.operations[op.operationId] = op;
      await save(store);
      return op;
    });
  }

  async function putBulk(bulk) {
    return withMutex(async () => {
      const store = await load();
      store.bulkOperations[bulk.bulkId] = bulk;
      await save(store);
      return bulk;
    });
  }

  async function acquireServerLock(serverName, operationId, meta = {}) {
    return withMutex(async () => {
      const store = await load();
      const existing = store.serverLocks[serverName];
      if (existing && existing.operationId && existing.operationId !== operationId) {
        const op = store.operations[existing.operationId];
        const opStatus = op?.status;
        if (opStatus && ACTIVE_STATUSES.has(opStatus)) {
          const err = new Error(`MCP '${serverName}' sedang terkunci oleh operasi ${existing.operationId} (${opStatus}).`);
          err.code = 'SERVER_LOCKED';
          err.status = 409;
          err.details = { serverName, lock: existing, operationStatus: opStatus };
          throw err;
        }
        // stale lock; will be replaced below
      }
      const lock = { serverName, operationId, lockedAt: nowIso(), reason: meta.reason || null };
      store.serverLocks[serverName] = lock;
      await save(store);
      return lock;
    });
  }

  async function releaseServerLock(serverName, operationId) {
    return withMutex(async () => {
      const store = await load();
      const existing = store.serverLocks[serverName];
      if (!existing) return { released: false, reason: 'not_locked' };
      if (operationId && existing.operationId !== operationId) return { released: false, reason: 'owned_by_other', lock: existing };
      delete store.serverLocks[serverName];
      await save(store);
      return { released: true };
    });
  }

  async function detectStaleOperations(staleAfterMs = 30 * 60 * 1000) {
    return withMutex(async () => {
      const store = await load();
      const now = Date.now();
      const stale = [];
      for (const op of Object.values(store.operations)) {
        if (!op || !ACTIVE_STATUSES.has(op.status)) continue;
        const ts = Date.parse(op.updatedAt || op.createdAt || '') || 0;
        if (ts && (now - ts) > staleAfterMs) {
          stale.push({
            operationId: op.operationId,
            serverName: op.serverName,
            status: op.status,
            updatedAt: op.updatedAt,
            ageMs: now - ts,
            reason: 'stale_active_operation',
            safeToMarkFailed: !CRITICAL_STATUSES.has(op.status),
          });
        }
      }
      return stale;
    });
  }

  async function markStaleOperations(staleAfterMs = 30 * 60 * 1000) {
    return withMutex(async () => {
      const store = await load();
      const now = Date.now();
      const changed = [];
      for (const op of Object.values(store.operations)) {
        if (!op || !ACTIVE_STATUSES.has(op.status)) continue;
        const ts = Date.parse(op.updatedAt || op.createdAt || '') || 0;
        if (!ts || (now - ts) <= staleAfterMs) continue;
        if (CRITICAL_STATUSES.has(op.status)) {
          op.staleDetectedAt = nowIso();
          op.staleReason = 'Operation in critical stage; manual review required (no auto-mutation).';
          op.updatedAt = nowIso();
          changed.push({ operationId: op.operationId, action: 'flagged_critical', status: op.status });
          continue;
        }
        op.status = 'failed';
        op.error = { code: 'STALE_OPERATION', message: 'Operation marked stale after restart/timeout (no mutation performed).' };
        op.updatedAt = nowIso();
        op.finishedAt = nowIso();
        const lock = store.serverLocks[op.serverName];
        if (lock && lock.operationId === op.operationId) delete store.serverLocks[op.serverName];
        changed.push({ operationId: op.operationId, action: 'marked_failed', status: op.status });
      }
      if (changed.length) await save(store);
      return changed;
    });
  }

  async function cancelOperation(operationId, reason = 'Cancelled by user') {
    return withMutex(async () => {
      const store = await load();
      const op = store.operations[operationId];
      if (!op) { const e = new Error('Operation not found'); e.status = 404; throw e; }
      if (TERMINAL_STATUSES.has(op.status)) return { ok: false, operation: op, reason: 'already_terminal' };
      if (CRITICAL_STATUSES.has(op.status)) {
        return { ok: false, operation: op, reason: 'critical_stage_not_safe_to_cancel', critical: true, status: op.status };
      }
      op.status = 'cancelled';
      op.cancelReason = reason;
      op.updatedAt = nowIso();
      op.finishedAt = nowIso();
      const lock = store.serverLocks[op.serverName];
      if (lock && lock.operationId === op.operationId) delete store.serverLocks[op.serverName];
      if (op.bulkId && store.bulkOperations[op.bulkId]) {
        const bulk = store.bulkOperations[op.bulkId];
        const item = (bulk.items || []).find(i => i.operationId === operationId || i.serverName === op.serverName);
        if (item) { item.status = 'cancelled'; item.message = reason; item.updatedAt = nowIso(); }
        bulk.summary = summarizeBulk(bulk.items || []);
        bulk.updatedAt = nowIso();
      }
      await save(store);
      return { ok: true, operation: op };
    });
  }

  return {
    operationsPath,
    load,
    save: (s) => withMutex(async () => save(s)),
    getOperation,
    getBulk,
    listOperations,
    putOperation,
    putBulk,
    acquireServerLock,
    releaseServerLock,
    detectStaleOperations,
    markStaleOperations,
    cancelOperation,
    withMutex,
  };
}

function normalizeServerName(name) {
  return typeof name === 'string' ? name.trim() : '';
}

function pickEntry(registry, name) {
  const servers = isObject(registry?.servers) ? registry.servers : {};
  const entry = servers[name];
  return isObject(entry) ? { name, entry } : null;
}

function computeEligibility({ entry, check, requestedTargetVersion = null, mode = 'update' }) {
  const reasons = [];
  const warnings = [];
  const installedVersion = entry.installedVersion || check?.installedVersion || null;
  const latestVersion = check?.latestVersion || null;
  const targetVersion = requestedTargetVersion || (mode === 'reinstall' ? installedVersion : (check?.targetVersion || latestVersion));
  const updateStatus = check?.updateStatus || entry.updateStatus || 'unknown';
  const compat = check?.compatibility?.status || entry?.compatibility?.status || entry?.lastCheck?.compatibility?.status || 'unknown';

  if (!entry.installationId) reasons.push('missing_installation_id');
  if (!entry.installDir) reasons.push('missing_install_dir');
  if (!entry.entrypoint && !(Array.isArray(entry.command) && entry.command.length)) reasons.push('missing_entrypoint');

  if (mode === 'update') {
    if (!targetVersion) reasons.push('missing_target_version');
    if (updateStatus === 'up_to_date') reasons.push('already_up_to_date');
    if (updateStatus === 'check_failed') reasons.push('update_check_failed');
    if (updateStatus === 'unsupported') reasons.push('unsupported_source');
    if (compat === 'incompatible') reasons.push('target_incompatible');
    if (compat === 'needs_review') reasons.push('compatibility_needs_review');
    if (compat === 'unknown' || compat === 'not_verified') reasons.push('compatibility_not_verified');
  } else if (mode === 'reinstall') {
    if (!targetVersion) reasons.push('missing_target_version');
    if (compat === 'incompatible') reasons.push('target_incompatible');
    // reinstall may proceed when compatible or needs_review? default safe: require compatible or explicit review flag outside scope.
    if (compat === 'needs_review') reasons.push('compatibility_needs_review');
    if (compat === 'unknown' || compat === 'not_verified') reasons.push('compatibility_not_verified');
  }

  const eligible = reasons.length === 0;
  return {
    eligible,
    reasons,
    warnings,
    mode,
    installedVersion,
    latestVersion,
    targetVersion,
    updateStatus,
    compatibility: compat,
  };
}

function createMcpOperationsManager(options = {}) {
  const store = options.store || createOperationStore({ operationsPath: options.operationsPath || DEFAULT_OPERATIONS_PATH });
  const getRegistryManager = () => options.registryManager || require('./server-mcp-registry.cjs').createMcpRegistryManager();
  const getLifecycleManager = () => options.lifecycleManager || require('./server-mcp-lifecycle.cjs').createLifecycleManager();
  const backupRoot = options.backupRoot || DEFAULT_BACKUP_ROOT;
  const defaultConcurrency = normalizeConcurrencyLimit(options.concurrencyLimit || DEFAULT_CONCURRENCY_LIMIT);

  async function readRegistry() {
    const rm = getRegistryManager();
    const { data } = await rm.readRegistry();
    return data;
  }

  async function checkEntry(entry, ctx = {}) {
    const lm = getLifecycleManager();
    // read-only: do NOT call checkAndRecord (it writes registry)
    return await lm.checkInstallation(entry, ctx);
  }

  function basePlan({ mode, serverName, entry, check, targetVersion, concurrencyLimit, bulkId = null }) {
    const eligibility = computeEligibility({ entry, check, requestedTargetVersion: targetVersion, mode });
    return {
      schemaVersion: 1,
      kind: 'dry_run_plan',
      dryRunOnly: true,
      mode,
      plannedAt: nowIso(),
      operationId: makeOpId('plan'),
      bulkId,
      serverName,
      installationId: entry.installationId || null,
      packageName: entry.packageName || null,
      sourceType: entry.sourceType || null,
      installedVersion: eligibility.installedVersion,
      latestVersion: eligibility.latestVersion,
      targetVersion: eligibility.targetVersion,
      updateStatus: eligibility.updateStatus,
      compatibility: check?.compatibility || entry?.compatibility || entry?.lastCheck?.compatibility || { status: 'unknown', issues: [] },
      eligibility,
      concurrencyLimit: normalizeConcurrencyLimit(concurrencyLimit || defaultConcurrency),
      steps: mode === 'reinstall'
        ? ['inspect_target', 'stage_install_isolated', 'validate_entrypoint_deps_compat', 'backup_active_install_manifest', 'controlled_swap', 'update_registry_and_config_refs', 'verify_mcp_target', 'rollback_on_failure']
        : ['check_latest', 'validate_target', 'stage_install_isolated', 'validate_entrypoint_deps_compat', 'backup_active_install_manifest', 'controlled_swap', 'update_registry_and_config_refs', 'verify_mcp_target', 'rollback_on_failure'],
      safety: {
        dryRunOnly: true,
        noProductionMutation: true,
        noLifecycleScripts: true,
        preserveConfigEnvSecrets: true,
        preservePersistentData: true,
        persistentDataFiles: Array.isArray(entry.persistentDataFiles) ? [...entry.persistentDataFiles] : [],
        persistentDataDir: entry.persistentDataDir || null,
      },
      backupPlan: {
        manifestKind: 'mcp-install-backup-manifest',
        exclusive: true,
        backupRoot,
        includes: ['installDir', 'entrypoint', 'command', 'cwd', 'configReference', 'environment-metadata-no-secret-values', 'file-inventory+sha256'],
        excludes: ['secret-values', 'persistent-data-files', 'persistent-data-dir'],
      },
      rollbackPlan: {
        automaticOnFailure: true,
        restore: ['config-reference', 'registry-record', 'previous-install-dir-entrypoint-command-cwd', 'runtime-connection-target-only'],
        keepPreviousInstallUntilVerified: true,
      },
    };
  }

  async function planIndividualUpdate(params = {}) {
    const serverName = normalizeServerName(params.serverName);
    if (!serverName) throw Object.assign(new Error('serverName is required'), { status: 400 });
    const registry = params.registry || await readRegistry();
    const found = pickEntry(registry, serverName);
    if (!found) throw Object.assign(new Error(`MCP not found: ${serverName}`), { status: 404 });
    const entry = found.entry;
    const check = params.check || await checkEntry(entry, params.ctx || {});
    return basePlan({ mode: 'update', serverName, entry, check, targetVersion: params.targetVersion || null, concurrencyLimit: params.concurrencyLimit });
  }

  async function planReinstall(params = {}) {
    const serverName = normalizeServerName(params.serverName);
    if (!serverName) throw Object.assign(new Error('serverName is required'), { status: 400 });
    const registry = params.registry || await readRegistry();
    const found = pickEntry(registry, serverName);
    if (!found) throw Object.assign(new Error(`MCP not found: ${serverName}`), { status: 404 });
    const entry = found.entry;
    const check = params.check || await checkEntry(entry, params.ctx || {});
    const targetVersion = params.targetVersion || entry.installedVersion || check?.installedVersion || null;
    const plan = basePlan({ mode: 'reinstall', serverName, entry, check, targetVersion, concurrencyLimit: params.concurrencyLimit });
    // reinstall-specific eligibility adjustment: allow same-version when compatible.
    if (plan.eligibility.reasons.includes('already_up_to_date')) {
      plan.eligibility.reasons = plan.eligibility.reasons.filter(r => r !== 'already_up_to_date');
      plan.eligibility.eligible = plan.eligibility.reasons.length === 0;
    }
    return plan;
  }

  async function planBulkUpdate(params = {}) {
    const registry = params.registry || await readRegistry();
    const servers = isObject(registry.servers) ? registry.servers : {};
    const selectedNames = Array.isArray(params.serverNames) && params.serverNames.length
      ? [...new Set(params.serverNames.map(normalizeServerName).filter(Boolean))]
      : (params.updateAllEligible ? Object.keys(servers) : []);
    const concurrencyLimit = normalizeConcurrencyLimit(params.concurrencyLimit || defaultConcurrency);
    const bulkId = makeOpId('bulk');
    const items = [];
    const checks = isObject(params.checksByServer) ? params.checksByServer : {};

    for (const serverName of selectedNames) {
      const found = pickEntry(registry, serverName);
      if (!found) {
        items.push({ serverName, installationId: null, status: 'skipped', mode: 'update', reason: 'not_found', message: 'MCP not found in registry', selected: true });
        continue;
      }
      const entry = found.entry;
      let check = checks[serverName] || null;
      let planError = null;
      if (!check) {
        try { check = await checkEntry(entry, params.ctx || {}); }
        catch (e) { planError = e && e.message ? String(e.message) : 'check_failed'; }
      }
      const plan = basePlan({ mode: 'update', serverName, entry, check: check || { installedVersion: entry.installedVersion, latestVersion: null, targetVersion: null, updateStatus: 'check_failed', result: 'check_failed', compatibility: { status: 'unknown', issues: [] } }, targetVersion: params.targetVersions?.[serverName] || null, concurrencyLimit, bulkId });
      if (planError) {
        plan.eligibility.eligible = false;
        plan.eligibility.reasons = [...new Set([...plan.eligibility.reasons, 'check_failed'])];
        plan.message = planError;
      }
      const eligible = plan.eligibility.eligible;
      const preflightSkipReasons = plan.eligibility.reasons;
      const willRun = params.updateAllEligible ? eligible : (eligible && selectedNames.includes(serverName));
      items.push({
        serverName,
        installationId: entry.installationId || null,
        packageName: entry.packageName || null,
        selected: true,
        mode: 'update',
        status: willRun ? 'queued' : 'skipped',
        installedVersion: plan.installedVersion,
        targetVersion: plan.targetVersion,
        latestVersion: plan.latestVersion,
        compatibility: plan.compatibility?.status || 'unknown',
        updateStatus: plan.updateStatus,
        eligible,
        skipReasons: willRun ? [] : preflightSkipReasons,
        message: willRun ? 'Eligible for update (dry-run plan only; not executed).' : `Skipped: ${preflightSkipReasons.join(', ') || 'not eligible'}`,
        operationId: null,
        plan,
      });
    }

    // mark items not selected? (updateAllEligible=false means selectedNames were explicit; all are selected)
    const summary = summarizeBulk(items);
    const runnable = items.filter(i => i.status === 'queued');
    return {
      schemaVersion: 1,
      kind: 'bulk_update_plan',
      dryRunOnly: true,
      noProductionMutation: true,
      bulkId,
      plannedAt: nowIso(),
      concurrencyLimit,
      selection: {
        mode: params.updateAllEligible ? 'update_all_eligible' : 'selected_servers',
        requestedServerNames: selectedNames,
        totalSelected: selectedNames.length,
      },
      summary,
      runnableCount: runnable.length,
      items,
      confirmationRequired: true,
      notes: [
        'Dry-run plan only. No package install, no swap, no config/registry/memory mutation performed.',
        'Bulk execution must use per-server locks and independent per-MCP results.',
        'Update All means all eligible MCPs; up-to-date/incompatible/needs-review items are skipped.',
      ],
    };
  }

  async function createPlannedOperation(plan, params = {}) {
    const op = {
      operationId: makeOpId('op'),
      bulkId: plan.bulkId || null,
      kind: plan.mode === 'reinstall' ? 'reinstall' : 'update',
      mode: 'dry_run_plan',
      serverName: plan.serverName,
      installationId: plan.installationId || null,
      packageName: plan.packageName || null,
      sourceType: plan.sourceType || null,
      fromVersion: plan.installedVersion || null,
      toVersion: plan.targetVersion || null,
      status: 'planned',
      dryRunOnly: true,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      finishedAt: nowIso(),
      plan,
      result: null,
      error: null,
      cancelReason: null,
    };
    // no per-server lock for dry-run plan records (they do not execute). Locking is enforced for real execution in Phase 5.3+.
    await store.putOperation(op);
    return op;
  }

  async function createBulkPlanRecord(bulkPlan) {
    const record = {
      ...bulkPlan,
      status: 'planned',
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    await store.putBulk(record);
    // also persist per-item planned operations for traceability
    for (const item of (record.items || [])) {
      if (!item || !item.plan) continue;
      const op = await createPlannedOperation(item.plan, { bulkId: record.bulkId });
      item.operationId = op.operationId;
    }
    record.summary = summarizeBulk(record.items || []);
    await store.putBulk(record);
    return record;
  }

  async function getOperationStatus(operationId) {
    const op = await store.getOperation(operationId);
    if (!op) {
      const err = new Error('Operation not found');
      err.status = 404;
      throw err;
    }
    return op;
  }

  async function upsertProgress(body = {}) {
    const operationId = String(body.operationId || body.transactionId || '').trim();
    if (!operationId) { const err = new Error('operationId/transactionId required'); err.status = 400; throw err; }
    const now = nowIso();
    const prev = await store.getOperation(operationId);
    const terminal = new Set(['success','failed','rolled_back','needs_manual_recovery','cancelled','completed']);
    const op = {
      schemaVersion: 1,
      ...(prev && typeof prev === 'object' ? prev : {}),
      operationId,
      transactionId: String(body.transactionId || prev?.transactionId || operationId),
      serverName: String(body.serverName || prev?.serverName || ''),
      kind: String(body.kind || prev?.kind || 'one_click_update'),
      status: String(body.status || prev?.status || 'running'),
      step: String(body.step || body.message || prev?.step || ''),
      message: String(body.message || body.step || prev?.message || ''),
      updatedAt: now,
      createdAt: prev?.createdAt || now,
    };
    if (body.error) op.error = String(body.error);
    if (body.result && typeof body.result === 'object') op.result = body.result;
    if (terminal.has(op.status)) op.finishedAt = op.finishedAt || now;
    return await store.putOperation(op);
  }

  async function getBulkSummary(bulkId) {
    const bulk = await store.getBulk(bulkId);
    if (!bulk) {
      const err = new Error('Bulk operation not found');
      err.status = 404;
      throw err;
    }
    const items = Array.isArray(bulk.items) ? bulk.items : [];
    return {
      ...bulk,
      summary: summarizeBulk(items),
      items,
    };
  }

  async function cancel(operationId, reason) {
    return await store.cancelOperation(operationId, reason);
  }

  async function staleReport(staleAfterMs) {
    return await store.detectStaleOperations(staleAfterMs);
  }

  async function listHistory(filter = {}) {
    return await store.listOperations(filter);
  }

  async function markStale(staleAfterMs) {
    return await store.markStaleOperations(staleAfterMs);
  }

  async function handle(req, res, url) {
    const { send, jsonBody, readBody } = options;
    if (
      !url.pathname.startsWith('/api/ecosystem/mcp/operations') &&
      !url.pathname.startsWith('/api/ecosystem/mcp/updates/') &&
      !url.pathname.startsWith('/api/ecosystem/mcp/servers/')
    ) return false;

    // only handle planning/status endpoints here (Phase 5.2). Existing check endpoints remain in mcp-updates handler.
    const pathname = url.pathname;
    const method = req.method || 'GET';

    async function readJson() {
      const raw = await readBody(req, 256 * 1024);
      if (!raw) return {};
      try { return JSON.parse(raw); } catch { const e = new Error('Invalid JSON body'); e.status = 400; throw e; }
    }

    try {
      // POST /api/ecosystem/mcp/updates/bulk/plan (must be before :id/plan)
      if (pathname === '/api/ecosystem/mcp/updates/bulk/plan' && method === 'POST') {
        const body = await readJson();
        const serverNames = Array.isArray(body?.serverNames) ? body.serverNames : [];
        const updateAllEligible = body?.updateAllEligible === true;
        if (!updateAllEligible && serverNames.length === 0) {
          send(res, 400, jsonBody({ ok: false, error: 'serverNames required (or set updateAllEligible=true)' })); return true;
        }
        const bulkPlan = await planBulkUpdate({ serverNames, updateAllEligible, concurrencyLimit: body?.concurrencyLimit, targetVersions: isObject(body?.targetVersions) ? body.targetVersions : {} });
        const record = body?.persist === true ? await createBulkPlanRecord(bulkPlan) : bulkPlan;
        send(res, 200, jsonBody({ ok: true, dryRunOnly: true, bulk: record })); return true;
      }

      // POST /api/ecosystem/mcp/updates/:id/plan  (dry-run individual update plan)
      let m = pathname.match(/^\/api\/ecosystem\/mcp\/updates\/([^/]+)\/plan$/);
      if (m && method === 'POST') {
        const id = decodeURIComponent(m[1]);
        const body = await readJson();
        const registry = await readRegistry();
        // resolve by installationId or serverName
        let serverName = null;
        if (registry.servers?.[id]) serverName = id;
        else {
          for (const [name, entry] of Object.entries(registry.servers || {})) {
            if (entry?.installationId === id) { serverName = name; break; }
          }
        }
        if (!serverName) { send(res, 404, jsonBody({ ok: false, error: 'MCP not found', id })); return true; }
        const plan = await planIndividualUpdate({ serverName, targetVersion: body?.targetVersion || null, concurrencyLimit: body?.concurrencyLimit, registry });
        const op = body?.persist === true ? await createPlannedOperation(plan) : null;
        send(res, 200, jsonBody({ ok: true, dryRunOnly: true, plan, operation: op })); return true;
      }

      // POST /api/ecosystem/mcp/servers/:name/reinstall/plan
      m = pathname.match(/^\/api\/ecosystem\/mcp\/servers\/([^/]+)\/reinstall\/plan$/);
      if (m && method === 'POST') {
        const serverName = decodeURIComponent(m[1]);
        const body = await readJson();
        const plan = await planReinstall({ serverName, targetVersion: body?.targetVersion || null, concurrencyLimit: body?.concurrencyLimit });
        const op = body?.persist === true ? await createPlannedOperation(plan) : null;
        send(res, 200, jsonBody({ ok: true, dryRunOnly: true, plan, operation: op })); return true;
      }

      // GET /api/ecosystem/mcp/operations/stale
      if (pathname === '/api/ecosystem/mcp/operations/stale' && method === 'GET') {
        const staleAfterMs = Number(url.searchParams.get('staleAfterMs') || 30 * 60 * 1000);
        const stale = await staleReport(staleAfterMs);
        send(res, 200, jsonBody({ ok: true, staleAfterMs, count: stale.length, items: stale })); return true;
      }

      // GET /api/ecosystem/mcp/operations (history list)
      if (pathname === '/api/ecosystem/mcp/operations' && method === 'GET') {
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get('limit') || 20)));
        const serverName = (url.searchParams.get('serverName') || '').trim() || undefined;
        const status = (url.searchParams.get('status') || '').trim() || undefined;
        const items = await listHistory({ serverName, status });
        let transactionHistory = { ok: true, count: 0, items: [] };
        try {
          const { listTransactionJournals } = require('./server-mcp-transaction-history.cjs');
          transactionHistory = await listTransactionJournals({ limit });
          // avoid duplicates if any operation already has same transactionId
          const opIds = new Set((items || []).map((x) => x && x.transactionId).filter(Boolean));
          transactionHistory.items = (transactionHistory.items || []).filter((x) => !opIds.has(x.transactionId));
          transactionHistory.count = transactionHistory.items.length;
        } catch {
          transactionHistory = { ok: false, count: 0, items: [], error: 'transaction_history_unavailable' };
        }
        send(res, 200, jsonBody({ ok: true, count: items.length, items: items.slice(0, limit), transactionHistory })); return true;
      }

      // POST /api/ecosystem/mcp/operations/progress (upsert live progress; used by one-click flow)
      if (pathname === '/api/ecosystem/mcp/operations/progress' && method === 'POST') {
        const body = await readJson();
        const op = await upsertProgress(isObject(body) ? body : {});
        send(res, 200, jsonBody({ ok: true, operation: op })); return true;
      }

      // POST /api/ecosystem/mcp/operations/:id/progress
      m = pathname.match(/^\/api\/ecosystem\/mcp\/operations\/([^/]+)\/progress$/);
      if (m && method === 'POST') {
        const body = await readJson();
        const op = await upsertProgress({ ...(isObject(body) ? body : {}), operationId: decodeURIComponent(m[1]) });
        send(res, 200, jsonBody({ ok: true, operation: op })); return true;
      }

      // GET /api/ecosystem/mcp/operations/:id
      m = pathname.match(/^\/api\/ecosystem\/mcp\/operations\/([^/]+)$/);
      if (m && method === 'GET') {
        const op = await getOperationStatus(decodeURIComponent(m[1]));
        send(res, 200, jsonBody({ ok: true, operation: op })); return true;
      }

      // POST /api/ecosystem/mcp/operations/:id/cancel
      m = pathname.match(/^\/api\/ecosystem\/mcp\/operations\/([^/]+)\/cancel$/);
      if (m && method === 'POST') {
        const body = await readJson();
        const result = await cancel(decodeURIComponent(m[1]), body?.reason || 'Cancelled by user');
        send(res, 200, jsonBody({ ok: true, ...result })); return true;
      }

      // GET /api/ecosystem/mcp/operations/bulk/:bulkId
      m = pathname.match(/^\/api\/ecosystem\/mcp\/operations\/bulk\/([^/]+)$/);
      if (m && method === 'GET') {
        const bulk = await getBulkSummary(decodeURIComponent(m[1]));
        send(res, 200, jsonBody({ ok: true, bulk })); return true;
      }

      // POST /api/ecosystem/mcp/operations/stage (isolated staging, no prod mutation)
      if (pathname === '/api/ecosystem/mcp/operations/stage' && method === 'POST') {
        const body = await readJson();
        const { stagePackageIsolated } = require('./server-mcp-apply.cjs');
        const result = await stagePackageIsolated(isObject(body) ? body : {});
        send(res, result?.ok ? 200 : 400, jsonBody({ ok: !!result?.ok, ...result }));
        return true;
      }

      // POST /api/ecosystem/mcp/operations/validate (isolated validation, no prod mutation)
      if (pathname === '/api/ecosystem/mcp/operations/validate' && method === 'POST') {
        const body = await readJson();
        const { validateStagedPackage } = require('./server-mcp-apply.cjs');
        const result = await validateStagedPackage(isObject(body) ? body : {});
        send(res, result?.ok ? 200 : 400, jsonBody(result));
        return true;
      }

      // POST /api/ecosystem/mcp/operations/rollback/fixture (fixture-only rollback)
      if (pathname === '/api/ecosystem/mcp/operations/rollback/fixture' && method === 'POST') {
        const body = await readJson();
        const { rollbackFixtureApply } = require('./server-mcp-apply.cjs');
        const result = await rollbackFixtureApply({ ...(isObject(body)?body:{}), fixtureMode: body?.fixtureMode === true });
        send(res, result?.ok ? 200 : 400, jsonBody({ ok: !!result?.ok, ...result }));
        return true;
      }

      // POST /api/ecosystem/mcp/servers/:name/apply/authorize (issue one-time per-transaction authorization)
      m = pathname.match(/^\/api\/ecosystem\/mcp\/servers\/([^/]+)\/apply\/authorize$/);
      if (m && method === 'POST') {
        const serverName = decodeURIComponent(m[1]);
        const body = await readJson();
        const { issueProductionApplyAuthorization } = require('./server-mcp-apply.cjs');
        const auth = await issueProductionApplyAuthorization({ ...(isObject(body) ? body : {}), serverName });
        send(res, 200, jsonBody(auth));
        return true;
      }

      // POST /api/ecosystem/mcp/servers/:name/apply/production (V8 production-apply path; requires valid one-time auth; fixture harness only in web build)
      m = pathname.match(/^\/api\/ecosystem\/mcp\/servers\/([^/]+)\/apply\/production$/);
      if (m && method === 'POST') {
        const serverName = decodeURIComponent(m[1]);
        const body = await readJson();
        const { runAuthorizedProductionApply } = require('./server-mcp-apply.cjs');
        const result = await runAuthorizedProductionApply({ ...(isObject(body) ? body : {}), serverName });
        send(res, result?.ok ? 200 : 500, jsonBody(result));
        return true;
      }

      // POST /api/ecosystem/mcp/operations/apply/fixture (isolated fixture-only apply; no prod activation)
      if (pathname === '/api/ecosystem/mcp/operations/apply/fixture' && method === 'POST') {
        const body = await readJson();
        const { runIsolatedApply } = require('./server-mcp-apply.cjs');
        const result = await runIsolatedApply({ ...(isObject(body) ? body : {}), fixtureMode: body?.fixtureMode === true, stagingOnly: body?.stagingOnly === true });
        send(res, result?.ok ? 200 : 500, jsonBody({ ok: !!result?.ok, fixtureOnly: true, productionActivation: 'blocked_pending_explicit_authorization', ...result }));
        return true;
      }

      // POST /api/ecosystem/mcp/servers/:name/update/apply (guarded)
      m = pathname.match(/^\/api\/ecosystem\/mcp\/servers\/([^/]+)\/update\/apply$/);
      if (m && method === 'POST') {
        const body = await readJson();
        const { runIsolatedApply } = require('./server-mcp-apply.cjs');
        const serverName = decodeURIComponent(m[1]);
        const result = await runIsolatedApply({ ...(isObject(body) ? body : {}), serverName, mode: 'update' });
        send(res, result?.ok ? 200 : 500, jsonBody({ ok: !!result?.ok, fixtureOnly: true, productionActivation: 'blocked_pending_explicit_authorization', ...result }));
        return true;
      }

      // POST /api/ecosystem/mcp/servers/:name/reinstall/apply (guarded)
      m = pathname.match(/^\/api\/ecosystem\/mcp\/servers\/([^/]+)\/reinstall\/apply$/);
      if (m && method === 'POST') {
        const body = await readJson();
        const { runIsolatedApply } = require('./server-mcp-apply.cjs');
        const serverName = decodeURIComponent(m[1]);
        const result = await runIsolatedApply({ ...(isObject(body) ? body : {}), serverName, mode: 'reinstall' });
        send(res, result?.ok ? 200 : 500, jsonBody({ ok: !!result?.ok, fixtureOnly: true, productionActivation: 'blocked_pending_explicit_authorization', ...result }));
        return true;
      }

      // POST /api/ecosystem/mcp/servers/:name/rollback (production guarded)
      m = pathname.match(/^\/api\/ecosystem\/mcp\/servers\/([^/]+)\/rollback$/);
      if (m && method === 'POST') {
        const body = await readJson();
        if (body?.fixtureMode === true) {
          const { rollbackFixtureApply } = require('./server-mcp-apply.cjs');
          const result = await rollbackFixtureApply({ ...(isObject(body)?body:{}), fixtureMode:true });
          send(res, result?.ok ? 200 : 400, jsonBody({ ok: !!result?.ok, ...result }));
          return true;
        }
        send(res, 403, jsonBody({ ok:false, code:'PRODUCTION_ACTIVATION_REQUIRES_EXPLICIT_AUTHORIZATION', error:'Production rollback requires explicit guarded operator flow. Not executed.' }));
        return true;
      }

      return false;
    } catch (e) {
      const status = e && e.status ? e.status : 500;
      send(res, status, jsonBody({ ok: false, error: e && e.message ? String(e.message) : 'Internal error', code: e?.code || null })); return true;
    }
  }

  return {
    store,
    backupRoot,
    defaultConcurrency,
    planIndividualUpdate,
    planReinstall,
    planBulkUpdate,
    createPlannedOperation,
    createBulkPlanRecord,
    getOperationStatus,
    getBulkSummary,
    cancel,
    staleReport,
    markStale,
    listHistory,
    acquireServerLock: (name, opId, meta) => store.acquireServerLock(name, opId, meta),
    releaseServerLock: (name, opId) => store.releaseServerLock(name, opId),
    handle,
    _internal: { buildBackupManifest, verifyBackupManifest, walkFiles, redactEnvForManifest, computeEligibility, summarizeBulk, normalizeConcurrencyLimit },
  };
}


const { spawn, execFile } = require('node:child_process');

const PROD_INSTALL_ROOT = path.join(HOME, '.local/share/opencode/mcp-servers');
const DEFAULT_STAGING_ROOT = path.join(HOME, '.local/share/opencode/mcp-staging');

function assertSafeStagingRoot(stagingRoot) {
  const resolved = path.resolve(String(stagingRoot || ''));
  const prod = path.resolve(PROD_INSTALL_ROOT) + path.sep;
  if (!resolved) throw new Error('stagingRoot is required');
  if (resolved === path.resolve(PROD_INSTALL_ROOT) || resolved.startsWith(prod)) {
    throw new Error('stagingRoot must not be inside production install root');
  }
  // must be under home or tmp for safety
  const home = path.resolve(HOME) + path.sep;
  const tmp = path.resolve(os.tmpdir()) + path.sep;
  if (!resolved.startsWith(home) && !resolved.startsWith(tmp)) {
    throw new Error('stagingRoot must be under HOME or tmp');
  }
  return resolved;
}

function sanitizeSlug(value) {
  return String(value || 'mcp').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'mcp';
}

function runCmd(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs || 10 * 60 * 1000,
      maxBuffer: 10 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        const msg = [error.message, String(stderr || '').slice(-800)].filter(Boolean).join(' | ');
        reject(new Error(msg));
      } else {
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    });
  });
}

async function createStagingDir(stagingRoot, serverName, operationId) {
  const root = assertSafeStagingRoot(stagingRoot);
  await ensureDir(root);
  const dir = path.join(root, `${sanitizeSlug(serverName)}-${sanitizeSlug(operationId)}-${crypto.randomBytes(3).toString('hex')}`);
  await fsp.mkdir(dir, { recursive: false, mode: 0o700 });
  return dir;
}

async function npmStageInstall({ packageName, version, stagingDir, timeoutMs = 10 * 60 * 1000, env = {} }) {
  const npmrc = path.join(stagingDir, '.npmrc');
  await fsp.writeFile(npmrc, 'ignore-scripts=true\nfund=false\naudit=false\n', { mode: 0o600 });
  const cache = path.join(HOME, '.local/share/opencode/.npm-cache');
  await ensureDir(cache);
  const spec = version ? `${packageName}@${version}` : packageName;
  const args = ['install', '--prefix', stagingDir, '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', '--registry', 'https://registry.npmjs.org/', spec];
  const npmCli = '/data/data/com.termux/files/usr/lib/node_modules/npm/bin/npm-cli.js';
  const result = await runCmd(process.execPath, [npmCli, ...args], {
    cwd: stagingDir,
    timeoutMs,
    env: {
      ...process.env,
      ...env,
      npm_config_userconfig: npmrc,
      npm_config_cache: cache,
      npm_config_ignore_scripts: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
      npm_config_registry: 'https://registry.npmjs.org/',
    },
  });
  return { spec, args, stdout: result.stdout.slice(0, 2000), stderr: result.stderr.slice(0, 2000) };
}

async function resolveStagedNpmEntrypoint(stagingDir, packageName) {
  const pkgDir = path.join(stagingDir, 'node_modules', ...String(packageName).split('/'));
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const pkg = JSON.parse(await fsp.readFile(pkgJsonPath, 'utf8'));
  const candidates = [];
  const add = (v) => { if (typeof v === 'string' && v && !candidates.includes(v)) candidates.push(v); };
  if (typeof pkg.bin === 'string') add(pkg.bin);
  else if (pkg.bin && typeof pkg.bin === 'object') {
    const keys = Object.keys(pkg.bin);
    const preferred = keys.find(k => /mcp/i.test(k)) || keys.find(k => k === packageName.split('/').pop()) || keys[0];
    if (preferred) add(pkg.bin[preferred]);
    for (const k of keys) add(pkg.bin[k]);
  }
  add(pkg.main);
  for (const rel of ['dist/index.js','dist/index.mjs','dist/index.cjs','index.js','index.mjs','index.cjs']) add(rel);
  for (const rel of candidates) {
    const abs = path.resolve(pkgDir, rel);
    if (!abs.startsWith(pkgDir + path.sep)) continue;
    try {
      const st = await fsp.stat(abs);
      if (!st.isFile()) continue;
      return { entrypoint: abs, packageDir: pkgDir, packageJson: pkg, relative: rel };
    } catch {}
  }
  throw new Error('Entrypoint not found in staged package');
}

async function validateStagedNpmInstall({ stagingDir, packageName, expectedVersion }) {
  const pkgDir = path.join(stagingDir, 'node_modules', ...String(packageName).split('/'));
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const pkg = JSON.parse(await fsp.readFile(pkgJsonPath, 'utf8'));
  const entry = await resolveStagedNpmEntrypoint(stagingDir, packageName);
  const deps = Object.keys((pkg.dependencies) || {});
  const missingDeps = [];
  for (const d of deps) {
    const a = path.join(stagingDir, 'node_modules', ...String(d).split('/'), 'package.json');
    const b = path.join(pkgDir, 'node_modules', ...String(d).split('/'), 'package.json');
    if (!fs.existsSync(a) && !fs.existsSync(b)) missingDeps.push(d);
  }
  const lockPath = path.join(stagingDir, 'package-lock.json');
  const lockExists = fs.existsSync(lockPath);
  let lock = null;
  if (lockExists) lock = JSON.parse(await fsp.readFile(lockPath, 'utf8'));
  const installHooks = [];
  const nativeIndicators = [];
  if (lock && lock.packages && typeof lock.packages === 'object') {
    for (const [k,v] of Object.entries(lock.packages)) {
      if (!v || typeof v !== 'object') continue;
      const scripts = (v.scripts && typeof v.scripts === 'object') ? v.scripts : {};
      const hooks = ['preinstall','install','postinstall'].filter(s => typeof scripts[s] === 'string' && scripts[s].trim());
      if (hooks.length) installHooks.push({ package:k, hooks });
      if (v.gypfile || v.hasInstallScript || v.binary) nativeIndicators.push({ package:k, gypfile:!!v.gypfile, hasInstallScript:!!v.hasInstallScript, binary:!!v.binary });
    }
  }
  const versionActual = pkg.version || null;
  const versionMatch = !expectedVersion || versionActual === expectedVersion;
  const issues = [];
  if (!versionMatch) issues.push(`version_mismatch: expected ${expectedVersion} got ${versionActual}`);
  if (missingDeps.length) issues.push(`missing_deps: ${missingDeps.join(',')}`);
  if (!entry.entrypoint || !fs.existsSync(entry.entrypoint)) issues.push('entrypoint_missing');
  if (installHooks.length) issues.push(`install_hooks_in_lock: ${installHooks.map(x=>x.package).join(',')}`);
  if (nativeIndicators.length) issues.push(`native_indicators: ${nativeIndicators.map(x=>x.package).join(',')}`);
  return {
    ok: issues.length === 0,
    issues,
    packageName,
    expectedVersion: expectedVersion || null,
    actualVersion: versionActual,
    entrypoint: entry.entrypoint,
    packageDir: pkgDir,
    depsCount: deps.length,
    missingDeps,
    lockExists,
    installHooks,
    nativeIndicators,
  };
}

async function runStdioSmokeTest({ command, args = [], cwd, env = {}, timeoutMs = 10000 }) {
  return await new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['pipe','pipe','pipe'] });
    let out = ''; let err = ''; let done = false;
    const finish = (result) => { if (done) return; done = true; try { child.kill('SIGTERM'); } catch {} setTimeout(()=>{ try{child.kill('SIGKILL');}catch{} }, 500).unref?.(); resolve(result); };
    const timer = setTimeout(() => finish({ ok:false, error:'timeout', stdout:out.slice(0,1000), stderr:err.slice(0,1000) }), timeoutMs);
    child.stdout.on('data', d => {
      out += d.toString('utf8');
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1 && msg.result) {
            const notif = JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized',params:{}});
            const list = JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/list',params:{}});
            child.stdin.write(notif + '\n' + list + '\n');
          }
          if (msg.id === 2 && msg.result) {
            clearTimeout(timer);
            const tools = (msg.result.tools || []).map(t => t.name);
            finish({ ok:true, toolsCount: tools.length, tools: tools.slice(0,10), stdout:out.slice(0,1000), stderr:err.slice(0,1000) });
          }
          if (msg.id === 2 && msg.error) {
            clearTimeout(timer);
            finish({ ok:false, error: msg.error, stdout:out.slice(0,1000), stderr:err.slice(0,1000) });
          }
        } catch {}
      }
    });
    child.stderr.on('data', d => { err += d.toString('utf8'); if (err.length > 4000) err = err.slice(-4000); });
    child.on('error', e => { clearTimeout(timer); finish({ ok:false, error:String(e), stdout:out.slice(0,1000), stderr:err.slice(0,1000) }); });
    child.on('close', (code, signal) => { if (!done) { clearTimeout(timer); finish({ ok:false, error:`closed code=${code} signal=${signal}`, stdout:out.slice(0,1000), stderr:err.slice(0,1000) }); } });
    const initMsg = {jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'oc-mcp-stage-audit','version':'1.0'}}};
    try { child.stdin.write(JSON.stringify(initMsg) + '\n'); } catch (e) { clearTimeout(timer); finish({ ok:false, error:String(e) }); }
  });
}

async function cleanupStagingDir(stagingDir, stagingRoot) {
  const root = assertSafeStagingRoot(stagingRoot);
  const resolved = path.resolve(stagingDir);
  if (!resolved.startsWith(root + path.sep)) throw new Error('Refusing to cleanup outside stagingRoot');
  await fsp.rm(resolved, { recursive: true, force: true });
  return { removed: true, path: resolved };
}

async function stageOneMcp({ serverName, packageName, targetVersion, stagingRoot, operationId, smokeEnv = {}, smokeArgs = [], timeoutMs = 10 * 60 * 1000, smokeTimeoutMs = 10000 }) {
  const root = assertSafeStagingRoot(stagingRoot);
  const stagingDir = await createStagingDir(root, serverName, operationId);
  const result = { serverName, packageName, targetVersion, operationId, stagingDir, status:'staging', install:null, validation:null, smoke:null, error:null, cleanedUp:false };
  try {
    result.install = await npmStageInstall({ packageName, version: targetVersion, stagingDir, timeoutMs });
    result.status = 'validating';
    result.validation = await validateStagedNpmInstall({ stagingDir, packageName, expectedVersion: targetVersion });
    if (!result.validation.ok) throw new Error('Validation failed: ' + result.validation.issues.join('; '));
    result.status = 'verifying';
    result.smoke = await runStdioSmokeTest({ command: process.execPath, args: [result.validation.entrypoint, ...smokeArgs], cwd: stagingDir, env: smokeEnv, timeoutMs: smokeTimeoutMs });
    if (!result.smoke.ok) throw new Error('Smoke test failed: ' + (typeof result.smoke.error === 'string' ? result.smoke.error : JSON.stringify(result.smoke.error)));
    result.status = 'completed';
    return result;
  } catch (e) {
    result.status = 'failed';
    result.error = String(e && e.message ? e.message : e);
    return result;
  }
}

async function runBulkStaging(items, { concurrency = 2 } = {}) {
  const limit = Math.max(1, Math.min(4, Math.floor(Number(concurrency) || 2)));
  const queue = items.slice();
  const out = [];
  let running = 0;
  await new Promise((resolve) => {
    const next = () => {
      while (running < limit && queue.length) {
        const item = queue.shift();
        running++;
        Promise.resolve().then(() => stageOneMcp(item))
          .then(r => { out.push(r); })
          .catch(e => { out.push({ ...(item||{}), status:'failed', error:String(e&&e.message||e) }); })
          .finally(() => { running--; if (out.length === items.length) resolve(); else next(); });
      }
      if (out.length === items.length && running === 0) resolve();
    };
    next();
  });
  return out;
}

module.exports = {
  createMcpOperationsManager,
  createOperationStore,
  buildBackupManifest,
  verifyBackupManifest,
  redactEnvForManifest,
  computeEligibility,
  summarizeBulk,
  normalizeConcurrencyLimit,
  ACTIVE_STATUSES,
  TERMINAL_STATUSES,
  CRITICAL_STATUSES,
  // Phase 5.3 staging (no production swap)
  assertSafeStagingRoot,
  createStagingDir,
  npmStageInstall,
  resolveStagedNpmEntrypoint,
  validateStagedNpmInstall,
  runStdioSmokeTest,
  cleanupStagingDir,
  stageOneMcp,
  runBulkStaging,
};

