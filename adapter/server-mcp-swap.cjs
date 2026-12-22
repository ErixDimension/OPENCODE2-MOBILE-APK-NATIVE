'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { buildBackupManifest, verifyBackupManifest } = require('./server-mcp-operations.cjs');

const HOME = os.homedir();
const PROD_INSTALL_ROOT = path.resolve(path.join(HOME, '.local/share/opencode/mcp-servers'));
const PROD_CONFIG = path.resolve(path.join(HOME, '.config/opencode/opencode.json'));
const PROD_REGISTRY = path.resolve(path.join(HOME, '.local/share/opencode/mcp-registry.json'));
const PROD_MEMORY = path.resolve(path.join(HOME, '.local/share/opencode/mcp-data/memory.jsonl'));

function nowIso() { return new Date().toISOString(); }
function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function sha256(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
async function ensureDir(dir) { await fsp.mkdir(dir, { recursive: true, mode: 0o700 }); }

async function readJson(filePath) {
  const raw = await fsp.readFile(filePath, 'utf8');
  return { raw, data: JSON.parse(raw) };
}
async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const tmp = path.join(dir, `.tmp-${path.basename(filePath)}-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const raw = JSON.stringify(data, null, 2) + '\n';
  const fd = await fsp.open(tmp, 'w', 0o600);
  try { await fd.writeFile(raw, 'utf8'); await fd.sync(); } finally { await fd.close(); }
  await fsp.rename(tmp, filePath);
  return { raw, sha256: sha256(raw) };
}
async function copyFileAtomic(src, dest) {
  const dir = path.dirname(dest);
  await ensureDir(dir);
  const tmp = path.join(dir, `.tmp-${path.basename(dest)}-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  const buf = await fsp.readFile(src);
  const fd = await fsp.open(tmp, 'w', 0o600);
  try { await fd.writeFile(buf); await fd.sync(); } finally { await fd.close(); }
  await fsp.rename(tmp, dest);
  return { bytes: buf.length, sha256: sha256(buf) };
}

function assertNotProductionPath(label, p, prodPath) {
  if (!p) return;
  const rp = path.resolve(p);
  if (rp === prodPath) throw new Error(`Refusing to use production ${label}: ${rp}`);
}
function assertFixturePaths({ configPath, registryPath, backupRoot, transactionRoot }) {
  assertNotProductionPath('config', configPath, PROD_CONFIG);
  assertNotProductionPath('registry', registryPath, PROD_REGISTRY);
  // backupRoot/transactionRoot may be temp; just ensure not prod install root itself
  if (backupRoot) {
    const rb = path.resolve(backupRoot);
    if (rb === PROD_INSTALL_ROOT) throw new Error('Refusing production install root as backupRoot');
  }
  if (transactionRoot) {
    const rt = path.resolve(transactionRoot);
    if (rt === PROD_INSTALL_ROOT) throw new Error('Refusing production install root as transactionRoot');
  }
  return true;
}
function assertNotProductionMemory(p) {
  if (!p) return;
  if (path.resolve(p) === PROD_MEMORY) throw new Error('Refusing to touch production memory.jsonl');
}

function makeTxId() { return `tx_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`; }

async function createTransactionJournal(transactionRoot, tx) {
  await ensureDir(transactionRoot);
  const journalPath = path.join(transactionRoot, `${tx.transactionId}.json`);
  await writeJsonAtomic(journalPath, tx);
  return journalPath;
}
async function updateTransactionJournal(journalPath, patch) {
  const { data } = await readJson(journalPath);
  const next = { ...data, ...patch, updatedAt: nowIso() };
  await writeJsonAtomic(journalPath, next);
  return next;
}

function getServerConfigRef(config, serverName) {
  // supports { mcp: { servers: { name: {...} } } } shape
  if (isObject(config?.mcp?.servers) && isObject(config.mcp.servers[serverName])) {
    return { container: config.mcp.servers, key: serverName, value: config.mcp.servers[serverName] };
  }
  // fallback flat
  if (isObject(config?.mcp) && isObject(config.mcp[serverName])) {
    return { container: config.mcp, key: serverName, value: config.mcp[serverName] };
  }
  return null;
}

async function ensureBackupManifestFile(backupRoot, manifest) {
  await ensureDir(backupRoot);
  const name = `manifest-${manifest.serverName}-${manifest.installationId || 'unknown'}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.json`;
  const filePath = path.join(backupRoot, name);
  await writeJsonAtomic(filePath, manifest);
  return filePath;
}

async function copyDir(src, dest) {
  await ensureDir(path.dirname(dest));
  // Node fs.cp available in Node 24
  await fsp.cp(src, dest, { recursive: true, force: false, errorOnExist: true });
}

async function pathOnSameDevice(a, b) {
  try {
    const [sa, sb] = await Promise.all([fsp.stat(a), fsp.stat(path.dirname(b))]);
    return sa.dev === sb.dev;
  } catch {
    return false;
  }
}

async function safeReplaceDir({ fromDir, toDir }) {
  const parent = path.dirname(toDir);
  await ensureDir(parent);
  const same = await pathOnSameDevice(fromDir, toDir);
  if (same) {
    // atomic-ish: move staged into place (target must not exist)
    await fsp.rename(fromDir, toDir);
    return { method: 'rename' };
  }
  await copyDir(fromDir, toDir);
  return { method: 'copy' };
}

async function removeDirIfExists(dir) {
  try { await fsp.rm(dir, { recursive: true, force: true }); } catch {}
}

function buildUpdatedConfig(config, serverName, { newCommand, newCwd, newEnv, preserveExisting = true }) {
  const next = JSON.parse(JSON.stringify(config));
  const ref = getServerConfigRef(next, serverName);
  if (!ref) throw new Error(`Config reference not found for server: ${serverName}`);
  const old = ref.value;
  const updated = { ...old };
  if (Array.isArray(newCommand)) updated.command = [...newCommand];
  if (typeof newCwd === 'string') updated.cwd = newCwd;
  if (newEnv && isObject(newEnv)) {
    // preserve existing env, but only overwrite non-secret keys provided; never delete unspecified keys
    const existingEnv = isObject(old.environment) ? { ...old.environment } : {};
    updated.environment = { ...existingEnv, ...newEnv };
  } else if (preserveExisting && isObject(old.environment)) {
    updated.environment = { ...old.environment };
  }
  ref.container[ref.key] = updated;
  return { next, oldEntry: old, newEntry: updated };
}

function buildUpdatedRegistry(registry, serverName, { targetVersion, targetInstallDir, targetEntrypoint, targetCommand, targetCwd, operationId, backupManifestPath, transactionId }) {
  const next = JSON.parse(JSON.stringify(registry));
  if (!isObject(next.servers) || !isObject(next.servers[serverName])) throw new Error(`Registry server not found: ${serverName}`);
  const e = next.servers[serverName];
  const prev = JSON.parse(JSON.stringify(e));
  e.previousVersion = e.installedVersion || null;
  e.installedVersion = targetVersion || e.installedVersion || null;
  e.previousInstallDir = e.installDir || null;
  e.installDir = targetInstallDir;
  e.previousEntrypoint = e.entrypoint || null;
  e.entrypoint = targetEntrypoint;
  if (Array.isArray(targetCommand)) e.command = [...targetCommand];
  if (typeof targetCwd === 'string') e.cwd = targetCwd;
  e.lastUpdatedAt = nowIso();
  e.operationState = { status: 'completed', operation: 'swap', at: nowIso(), detail: `swap completed (${transactionId})` };
  e.backupRefs = Array.isArray(e.backupRefs) ? e.backupRefs : [];
  e.backupRefs.push({ at: nowIso(), type: 'install-backup-manifest', path: backupManifestPath, operationId, transactionId });
  e.rollback = { available: true, manifestPath: backupManifestPath, previousVersion: prev.installedVersion || null, previousInstallDir: prev.installDir || null, previousEntrypoint: prev.entrypoint || null };
  e.history = Array.isArray(e.history) ? e.history : [];
  e.history.push({ at: nowIso(), action: 'controlled-swap', result: 'completed', version: targetVersion || null, source: 'staging', message: `transaction ${transactionId}` });
  next.updatedAt = nowIso();
  return { next, prevEntry: prev, nextEntry: e };
}

async function controlledSwap(options = {}) {
  const {
    operationId = makeTxId(),
    serverName,
    configPath,
    registryPath,
    backupRoot,
    transactionRoot,
    stagingDir,
    targetInstallDir,
    targetVersion,
    targetEntrypoint,
    targetCommand,
    targetCwd,
    targetEnvPatch,
    healthCheck, // async ({serverName, config, registry, targetInstallDir}) => ({ok:true/false, detail})
    disconnectTarget, // async () => {}
    reconnectTarget, // async () => {}
  } = options;

  if (!serverName) throw new Error('serverName required');
  assertFixturePaths({ configPath, registryPath, backupRoot, transactionRoot });
  assertNotProductionMemory(options.persistentDataFile);
  if (!stagingDir || !fs.existsSync(stagingDir)) throw new Error('stagingDir missing');
  if (!targetInstallDir) throw new Error('targetInstallDir required');
  const targetInstallDirResolved = path.resolve(targetInstallDir);
  if (targetInstallDirResolved === PROD_INSTALL_ROOT || targetInstallDirResolved === path.resolve(path.dirname(PROD_INSTALL_ROOT))) {
    throw new Error('unsafe targetInstallDir');
  }

  const transactionId = makeTxId();
  const journalPath = path.join(transactionRoot, `${transactionId}.json`);
  let tx = {
    transactionId, operationId, serverName, status: 'started', stage: 'init', createdAt: nowIso(), updatedAt: nowIso(),
    configPath, registryPath, backupRoot, transactionRoot, stagingDir, targetInstallDir: targetInstallDirResolved, targetVersion: targetVersion || null,
    backupManifestPath: null, configBackupPath: null, registryBackupPath: null,
    oldInstallDir: null, oldEntrypoint: null, oldVersion: null,
    rollback: null, error: null,
  };
  await createTransactionJournal(transactionRoot, tx);

  const stage = async (name, patch={}) => { tx = await updateTransactionJournal(journalPath, { stage: name, ...patch }); return tx; };
  const fail = async (name, err, extra={}) => { tx = await updateTransactionJournal(journalPath, { status: 'failed', stage: name, error: { message: String(err && err.message || err), code: err?.code || null, stage: name }, ...extra }); return tx; };

  let configBackup = null;
  let registryBackup = null;
  let oldInstallBackupDir = null;
  let placedNewDir = false;
  let configWritten = false;
  let registryWritten = false;

  try {
    await stage('validate_lock_and_inputs');

    await stage('read_current_state');
    const configRead = await readJson(configPath);
    const registryRead = await readJson(registryPath);
    const config = configRead.data;
    const registry = registryRead.data;
    const regEntry = registry?.servers?.[serverName];
    const cfgRef = getServerConfigRef(config, serverName);
    if (!regEntry) throw new Error(`Registry entry not found: ${serverName}`);
    if (!cfgRef) throw new Error(`Config entry not found: ${serverName}`);
    tx.oldInstallDir = regEntry.installDir || null;
    tx.oldEntrypoint = regEntry.entrypoint || null;
    tx.oldVersion = regEntry.installedVersion || null;
    await stage('snapshot_old_state', { oldInstallDir: tx.oldInstallDir, oldEntrypoint: tx.oldEntrypoint, oldVersion: tx.oldVersion });

    // backup manifest
    await stage('backup_manifest');
    const manifest = await buildBackupManifest(regEntry, { operationId, targetVersion });
    const manifestPath = await ensureBackupManifestFile(backupRoot, manifest);
    const manifestVerify = await verifyBackupManifest(JSON.parse(await fsp.readFile(manifestPath,'utf8')), { verifyFiles: true });
    if (!manifestVerify.ok) throw new Error('Backup manifest verification failed: ' + manifestVerify.errors.join('; '));
    tx.backupManifestPath = manifestPath;
    await stage('backup_manifest_verified', { backupManifestPath: manifestPath });

    // snapshot config/registry files
    await stage('backup_config_registry');
    configBackup = path.join(backupRoot, `config-${serverName}-${transactionId}.json`);
    registryBackup = path.join(backupRoot, `registry-${serverName}-${transactionId}.json`);
    await copyFileAtomic(configPath, configBackup);
    await copyFileAtomic(registryPath, registryBackup);
    tx.configBackupPath = configBackup;
    tx.registryBackupPath = registryBackup;
    await stage('backup_config_registry_done', { configBackupPath: configBackup, registryBackupPath: registryBackup });

    // ensure old install exists
    await stage('verify_old_install_present');
    if (!tx.oldInstallDir || !fs.existsSync(tx.oldInstallDir)) throw new Error('Old installDir missing; refusing swap');
    if (tx.oldEntrypoint && !fs.existsSync(tx.oldEntrypoint)) throw new Error('Old entrypoint missing; refusing swap');

    // disconnect only target (simulation/hook)
    await stage('disconnect_target');
    if (typeof disconnectTarget === 'function') await disconnectTarget({ serverName, transactionId });

    // place new dir (staging -> target). Keep old dir as backup by moving it aside.
    await stage('stage_swap_files');
    if (fs.existsSync(targetInstallDirResolved)) throw new Error('targetInstallDir already exists');
    oldInstallBackupDir = path.join(backupRoot, `old-install-${sanitizeName(serverName)}-${transactionId}`);
    await copyDir(tx.oldInstallDir, oldInstallBackupDir); // preserve old install
    const place = await safeReplaceDir({ fromDir: stagingDir, toDir: targetInstallDirResolved });
    placedNewDir = true;
    await stage('staged_files_placed', { placeMethod: place.method, oldInstallBackupDir });

    // update config
    await stage('write_config');
    const { next: nextConfig } = buildUpdatedConfig(config, serverName, { newCommand: targetCommand, newCwd: targetCwd, newEnv: targetEnvPatch, preserveExisting: true });
    await writeJsonAtomic(configPath, nextConfig);
    configWritten = true;
    await stage('config_written');

    // update registry
    await stage('write_registry');
    const { next: nextRegistry } = buildUpdatedRegistry(registry, serverName, { targetVersion, targetInstallDir: targetInstallDirResolved, targetEntrypoint, targetCommand, targetCwd, operationId, backupManifestPath: manifestPath, transactionId });
    await writeJsonAtomic(registryPath, nextRegistry);
    registryWritten = true;
    await stage('registry_written');

    // health check
    await stage('health_check');
    if (typeof reconnectTarget === 'function') await reconnectTarget({ serverName, transactionId });
    const hc = typeof healthCheck === 'function'
      ? await healthCheck({ serverName, configPath, registryPath, targetInstallDir: targetInstallDirResolved, targetEntrypoint })
      : { ok: true, detail: 'no healthCheck provided (fixture default)' };
    if (!hc || hc.ok !== true) throw new Error('Health check failed: ' + (hc?.detail || hc?.error || 'unknown'));
    await stage('health_check_passed', { healthCheck: hc });

    await stage('completed', { status: 'completed', completedAt: nowIso() });
    tx = await updateTransactionJournal(journalPath, { status: 'completed', stage: 'completed', completedAt: nowIso() });
    return { ok: true, transaction: tx, journalPath, manifestPath, oldInstallBackupDir };
  } catch (err) {
    await fail('failed', err);
    // rollback
    const rollback = { attempted: true, startedAt: nowIso(), steps: [], ok: false, error: null };
    try {
      // rollback registry
      if (registryBackup) {
        await copyFileAtomic(registryBackup, registryPath);
        rollback.steps.push('registry_restored');
      }
      // rollback config
      if (configBackup) {
        await copyFileAtomic(configBackup, configPath);
        rollback.steps.push('config_restored');
      }
      // rollback files: remove new target, restore old
      if (placedNewDir && fs.existsSync(targetInstallDirResolved)) {
        await removeDirIfExists(targetInstallDirResolved);
        rollback.steps.push('new_target_removed');
      }
      if (oldInstallBackupDir && fs.existsSync(oldInstallBackupDir) && tx.oldInstallDir && !fs.existsSync(tx.oldInstallDir)) {
        await copyDir(oldInstallBackupDir, tx.oldInstallDir);
        rollback.steps.push('old_install_restored');
      } else if (tx.oldInstallDir && fs.existsSync(tx.oldInstallDir)) {
        rollback.steps.push('old_install_still_present');
      }
      // reconnect target best effort
      if (typeof reconnectTarget === 'function') {
        try { await reconnectTarget({ serverName, transactionId, rollback: true }); rollback.steps.push('reconnect_attempted'); } catch (e) { rollback.steps.push('reconnect_failed'); }
      }
      rollback.ok = true;
      rollback.finishedAt = nowIso();
    } catch (rbErr) {
      rollback.ok = false;
      rollback.error = String(rbErr && rbErr.message || rbErr);
      rollback.finishedAt = nowIso();
    }
    tx = await updateTransactionJournal(journalPath, { rollback, status: rollback.ok ? 'rolled_back' : 'needs_manual_recovery', stage: rollback.ok ? 'rolled_back' : 'manual_recovery_required' });
    return { ok: false, transaction: tx, journalPath, manifestPath: tx.backupManifestPath, oldInstallBackupDir, rollback };
  }
}

function sanitizeName(value) {
  return String(value || 'mcp').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'mcp';
}

module.exports = {
  controlledSwap,
  buildUpdatedConfig,
  buildUpdatedRegistry,
  createTransactionJournal,
  updateTransactionJournal,
  verifyBackupManifest,
  assertFixturePaths,
  PROD_CONFIG,
  PROD_REGISTRY,
  PROD_MEMORY,
  PROD_INSTALL_ROOT,
};
