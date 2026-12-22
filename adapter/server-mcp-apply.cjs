'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const HOME = os.homedir();
const PROD_CONFIG = path.resolve(path.join(HOME, '.config/opencode/opencode.json'));
const PROD_REGISTRY = path.resolve(path.join(HOME, '.local/share/opencode/mcp-registry.json'));
const PROD_INSTALL_ROOT = path.resolve(path.join(HOME, '.local/share/opencode/mcp-servers'));
const PROD_MEMORY = path.resolve(path.join(HOME, '.local/share/opencode/mcp-data/memory.jsonl'));
const AUTH_TTL_MS = 10 * 60 * 1000;
const AUTH_MAX = 200;

function nowIso() { return new Date().toISOString(); }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function mkId(p = 'apply') { return `${p}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`; }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function normalizeName(s) { return String(s || '').trim(); }
async function ensureDir(d) { await fsp.mkdir(d, { recursive: true, mode: 0o700 }); }

function err(status, code, message, extra) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  if (extra && isObj(extra)) Object.assign(e, extra);
  return e;
}

function assertNoProdPath(label, p) {
  if (!p || typeof p !== 'string') return;
  const rp = path.resolve(p);
  const prod = [PROD_CONFIG, PROD_REGISTRY, PROD_INSTALL_ROOT, PROD_MEMORY];
  for (const x of prod) {
    if (rp === x || rp.startsWith(x + path.sep)) throw err(403, 'PRODUCTION_PATH_REFUSED', `PRODUCTION_PATH_REFUSED:${label}:${rp}`);
  }
}

function isProdPath(p) {
  if (!p || typeof p !== 'string') return false;
  const rp = path.resolve(p);
  const prod = [PROD_CONFIG, PROD_REGISTRY, PROD_INSTALL_ROOT, PROD_MEMORY];
  return prod.some(x => rp === x || rp.startsWith(x + path.sep));
}

async function realExisting(p) {
  return await fsp.realpath(path.resolve(String(p)));
}

async function fingerprintStagedArtifact(stagingDir, packageName, options = {}) {
  const rp = path.resolve(String(stagingDir || ''));
  const pkgDir = path.join(rp, 'node_modules', ...String(packageName || '').split('/'));
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  const pkgBuf = await fsp.readFile(pkgJsonPath);
  const pkg = JSON.parse(pkgBuf.toString('utf8'));
  let entry = null;
  if (typeof pkg.bin === 'string') entry = path.join(pkgDir, pkg.bin);
  else if (isObj(pkg.bin)) { const first = Object.values(pkg.bin)[0]; if (typeof first === 'string') entry = path.join(pkgDir, first); }
  if (!entry && typeof pkg.main === 'string') entry = path.join(pkgDir, pkg.main);
  if (!entry) entry = path.join(pkgDir, 'dist/index.js');
  const entryBuf = await fsp.readFile(entry);
  const transactionId = String(options.transactionId || '').trim() || null;
  return {
    stagingDirReal: await realExisting(rp),
    packageName: String(packageName),
    version: String(pkg.version || ''),
    entrypoint: path.resolve(entry),
    packageJsonSha256: sha256(pkgBuf),
    entrypointSha256: sha256(entryBuf),
    transactionId,
    fingerprintedAt: nowIso(),
  };
}

async function stagePackageIsolated(options = {}) {
  const { packageName, version, stagingRoot, transactionId } = options;
  const name = String(packageName || '').trim();
  const ver = String(version || '').trim();
  if (!name) throw err(400, 'BAD_REQUEST', 'packageName required');
  if (!ver) throw err(400, 'BAD_REQUEST', 'version required');
  const root = stagingRoot ? path.resolve(String(stagingRoot)) : path.join(os.tmpdir(), 'opencode', `mcp-stage-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  if (root === PROD_INSTALL_ROOT || root.startsWith(PROD_INSTALL_ROOT + path.sep)) throw err(403, 'PRODUCTION_PATH_REFUSED', 'PRODUCTION_PATH_REFUSED:stagingRoot');
  const pkgDir = path.join(root, 'pkg');
  await ensureDir(pkgDir);
  await fsp.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'mcp-stage', private: true, dependencies: { [name]: ver } }));
  const r = spawnSync('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false'], { cwd: pkgDir, encoding: 'utf8', timeout: 300000 });
  if (r.status !== 0) {
    return { ok: false, staged: false, packageName: name, version: ver, stagingDir: pkgDir, transactionId: transactionId || null, error: String((r.stderr || r.stdout || 'npm install failed')).slice(0, 500) };
  }
  const installedPkgJson = path.join(pkgDir, 'node_modules', ...name.split('/'), 'package.json');
  let installedVersion = ver;
  try { installedVersion = JSON.parse(await fsp.readFile(installedPkgJson, 'utf8')).version || ver; } catch {}
  // Produce a complete fingerprint bound to the transaction (fixture/staging only; no production paths).
  let fingerprint = null;
  try {
    fingerprint = await fingerprintStagedArtifact(pkgDir, name, { transactionId: transactionId || null });
  } catch (fpErr) {
    fingerprint = null;
  }
  return { ok: true, staged: true, packageName: name, requestedVersion: ver, installedVersion, stagingDir: pkgDir, stagedAt: nowIso(), transactionId, fingerprint };
}

async function validateStagedPackage(options = {}) {
  const stagingDir = String(options.stagingDir || '').trim();
  const packageName = String(options.packageName || '').trim();
  const expectedVersion = options.expectedVersion ? String(options.expectedVersion) : null;
  const transactionId = String(options.transactionId || '').trim() || null;
  if (!stagingDir) throw err(400, 'BAD_REQUEST', 'stagingDir required');
  if (!packageName) throw err(400, 'BAD_REQUEST', 'packageName required');
  const rp = path.resolve(stagingDir);
  if (rp === PROD_INSTALL_ROOT || rp.startsWith(PROD_INSTALL_ROOT + path.sep)) throw err(403, 'PRODUCTION_PATH_REFUSED', 'PRODUCTION_PATH_REFUSED:stagingDir');
  const pkgDir = path.join(rp, 'node_modules', ...packageName.split('/'));
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  let pkg;
  try { pkg = JSON.parse(await fsp.readFile(pkgJsonPath, 'utf8')); } catch (e) { return { ok: false, valid: false, error: 'package.json not found/readable', detail: String(e.message || e), transactionId }; }
  const version = pkg.version || null;
  if (expectedVersion && version !== expectedVersion) return { ok: false, valid: false, error: 'version_mismatch', expectedVersion, actualVersion: version, transactionId };
  let entry = null;
  if (typeof pkg.bin === 'string') entry = path.join(pkgDir, pkg.bin);
  else if (isObj(pkg.bin)) { const first = Object.values(pkg.bin)[0]; if (typeof first === 'string') entry = path.join(pkgDir, first); }
  if (!entry && typeof pkg.main === 'string') entry = path.join(pkgDir, pkg.main);
  if (!entry) entry = path.join(pkgDir, 'dist/index.js');
  const entryExists = fs.existsSync(entry);
  if (!entryExists) return { ok: false, valid: false, error: 'entrypoint_missing', entrypoint: entry, version, transactionId };
  const pkgBuf = await fsp.readFile(pkgJsonPath);
  const entryBuf = await fsp.readFile(entry);
  return {
    ok: true,
    valid: true,
    packageName,
    version,
    entrypoint: entry,
    packageJsonSha256: sha256(pkgBuf),
    entrypointSha256: sha256(entryBuf),
    transactionId,
    validatedAt: nowIso(),
  };
}

// -------------------- Production Apply Authorization (one-time, per-transaction) --------------------
const _authStore = new Map(); // token -> record

function _cleanupAuthStore() {
  const now = Date.now();
  for (const [k, v] of _authStore.entries()) {
    if (!v || v.usedAt || (v.expiresAtMs && v.expiresAtMs <= now)) _authStore.delete(k);
  }
  while (_authStore.size > AUTH_MAX) {
    const first = _authStore.keys().next().value;
    if (!first) break;
    _authStore.delete(first);
  }
}

function _authPublic(record) {
  return {
    ok: true,
    transactionId: record.transactionId,
    authorizationToken: record.token,
    expiresAt: record.expiresAt,
    boundTo: {
      serverName: record.serverName,
      installationId: record.installationId,
      packageName: record.packageName,
      version: record.version,
      installPath: record.installPath,
      stagingDir: record.stagingDir,
      applyMode: record.applyMode || null,
      validation: {
        packageJsonSha256: record.validation.packageJsonSha256,
        entrypointSha256: record.validation.entrypointSha256,
        version: record.validation.version,
        entrypoint: record.validation.entrypoint,
      },
      transactionId: record.transactionId,
    },
  };
}

async function issueProductionApplyAuthorization(options = {}) {
  _cleanupAuthStore();
  const serverName = normalizeName(options.serverName);
  const installationId = String(options.installationId || '').trim();
  const packageName = String(options.packageName || '').trim();
  const version = String(options.version || '').trim();
  const installPath = String(options.installPath || '').trim();
  const stagingDir = String(options.stagingDir || '').trim();
  const validation = isObj(options.validation) ? options.validation : null;
  const approvedBy = String(options.approvedBy || 'operator').trim() || 'operator';
  const confirmPhrase = String(options.confirmPhrase || '');
  const applyMode = String(options.applyMode || '').trim().toUpperCase() || null;

  if (!serverName) throw err(400, 'BAD_REQUEST', 'serverName required');
  if (!installationId) throw err(400, 'BAD_REQUEST', 'installationId required');
  if (!packageName) throw err(400, 'BAD_REQUEST', 'packageName required');
  if (!version) throw err(400, 'BAD_REQUEST', 'version required');
  if (!installPath) throw err(400, 'BAD_REQUEST', 'installPath required');
  if (!stagingDir) throw err(400, 'BAD_REQUEST', 'stagingDir required');
  if (!validation) throw err(400, 'BAD_REQUEST', 'validation required');
  if (applyMode && !['FIRST_INSTALL','UPDATE_EXISTING','REINSTALL_EXISTING'].includes(applyMode)) throw err(400,'BAD_REQUEST','Invalid applyMode');
  if (confirmPhrase !== `APPLY ${serverName} ${version}`) {
    throw err(403, 'AUTH_CONFIRMATION_REQUIRED', `Explicit confirmation required. Type: APPLY ${serverName} ${version}`);
  }

  // Re-verify the staged artifact now so token is bound to a real, validated artifact.
  const fp = await fingerprintStagedArtifact(stagingDir, packageName);
  if (String(fp.version) !== version) throw err(400, 'VERSION_MISMATCH', `Staged version mismatch: expected ${version}, got ${fp.version}`);
  const vPkgHash = String(validation.packageJsonSha256 || '');
  const vEntryHash = String(validation.entrypointSha256 || '');
  const vVersion = String(validation.version || version);
  const vEntrypoint = String(validation.entrypoint || fp.entrypoint);
  if (vVersion !== version) throw err(400, 'VALIDATION_VERSION_MISMATCH', 'validation.version does not match requested version');
  if (vPkgHash && vPkgHash !== fp.packageJsonSha256) throw err(400, 'VALIDATION_HASH_MISMATCH', 'validation.packageJsonSha256 mismatch');
  if (vEntryHash && vEntryHash !== fp.entrypointSha256) throw err(400, 'VALIDATION_HASH_MISMATCH', 'validation.entrypointSha256 mismatch');

  const transactionId = mkId('tx');
  const token = crypto.randomBytes(24).toString('hex');
  const expiresAtMs = Date.now() + AUTH_TTL_MS;
  const record = {
    token,
    transactionId,
    serverName,
    installationId,
    packageName,
    version,
    applyMode,
    installPath: path.resolve(installPath),
    stagingDir: fp.stagingDirReal,
    validation: {
      packageJsonSha256: fp.packageJsonSha256,
      entrypointSha256: fp.entrypointSha256,
      version: fp.version,
      entrypoint: path.resolve(vEntrypoint),
    },
    approvedBy,
    createdAt: nowIso(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
    usedAt: null,
  };
  _authStore.set(token, record);
  return _authPublic(record);
}

function _getAuthRecord(token) {
  const t = String(token || '').trim();
  if (!t) throw err(403, 'AUTHORIZATION_REQUIRED', 'Production apply authorization token is required');
  const rec = _authStore.get(t);
  if (!rec) {
    _cleanupAuthStore();
    throw err(403, 'AUTHORIZATION_INVALID', 'Authorization token is invalid or unknown');
  }
  if (rec.usedAt) throw err(403, 'AUTHORIZATION_ALREADY_USED', 'Authorization token was already used');
  if (rec.expiresAtMs <= Date.now()) {
    _authStore.delete(t);
    throw err(403, 'AUTHORIZATION_EXPIRED', 'Authorization token has expired');
  }
  _cleanupAuthStore();
  // re-get after cleanup (cleanup won't delete a valid non-used non-expired token)
  const rec2 = _authStore.get(t) || rec;
  return rec2;
}

function _constantTimeEqual(a, b) {
  const aa = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (aa.length !== bb.length) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function _assertMatch(label, expected, actual) {
  if (!_constantTimeEqual(String(expected), String(actual))) {
    throw err(403, 'AUTHORIZATION_TARGET_MISMATCH', `Authorization target mismatch: ${label}`);
  }
}

async function verifyAndConsumeProductionAuthorization(options = {}) {
  const rec = _getAuthRecord(options.authorizationToken);
  const serverName = normalizeName(options.serverName);
  const installationId = String(options.installationId || '').trim();
  const packageName = String(options.packageName || '').trim();
  const version = String(options.version || '').trim();
  const installPath = path.resolve(String(options.installPath || '').trim());
  const stagingDir = String(options.stagingDir || '').trim();
  const transactionId = String(options.transactionId || '').trim();
  const stagingDirReal = await realExisting(stagingDir);

  _assertMatch('serverName', rec.serverName, serverName);
  _assertMatch('installationId', rec.installationId, installationId);
  _assertMatch('packageName', rec.packageName, packageName);
  _assertMatch('version', rec.version, version);
  _assertMatch('installPath', rec.installPath, installPath);
  _assertMatch('stagingDir', rec.stagingDir, stagingDirReal);
  _assertMatch('transactionId', rec.transactionId, transactionId);

  // Re-verify staged artifact fingerprint against bound validation
  const fp = await fingerprintStagedArtifact(stagingDirReal, packageName);
  _assertMatch('validation.packageJsonSha256', rec.validation.packageJsonSha256, fp.packageJsonSha256);
  _assertMatch('validation.entrypointSha256', rec.validation.entrypointSha256, fp.entrypointSha256);
  _assertMatch('validation.version', rec.validation.version, fp.version);

  // Optional client-supplied validation must also match if present
  if (options.validation && isObj(options.validation)) {
    if (options.validation.packageJsonSha256) _assertMatch('validation.packageJsonSha256(client)', rec.validation.packageJsonSha256, String(options.validation.packageJsonSha256));
    if (options.validation.entrypointSha256) _assertMatch('validation.entrypointSha256(client)', rec.validation.entrypointSha256, String(options.validation.entrypointSha256));
    if (options.validation.version) _assertMatch('validation.version(client)', rec.validation.version, String(options.validation.version));
  }

  // Consume (one-time) before execution
  rec.usedAt = nowIso();
  _authStore.set(rec.token, rec);
  return { record: rec, fingerprint: fp };
}

async function verifyProductionApplyAuthorization(options = {}, { consume = false } = {}) {
  const rec = _getAuthRecord(options.authorizationToken);
  const serverName = normalizeName(options.serverName);
  const installationId = String(options.installationId || '').trim();
  const packageName = String(options.packageName || '').trim();
  const version = String(options.version || '').trim();
  const installPath = path.resolve(String(options.installPath || '').trim());
  const stagingDir = String(options.stagingDir || '').trim();
  const transactionId = String(options.transactionId || '').trim();
  const stagingDirReal = await realExisting(stagingDir);

  _assertMatch('serverName', rec.serverName, serverName);
  _assertMatch('installationId', rec.installationId, installationId);
  _assertMatch('packageName', rec.packageName, packageName);
  _assertMatch('version', rec.version, version);
  _assertMatch('installPath', rec.installPath, installPath);
  _assertMatch('stagingDir', rec.stagingDir, stagingDirReal);
  _assertMatch('transactionId', rec.transactionId, transactionId);

  const fp = await fingerprintStagedArtifact(stagingDirReal, packageName);
  _assertMatch('validation.packageJsonSha256', rec.validation.packageJsonSha256, fp.packageJsonSha256);
  _assertMatch('validation.entrypointSha256', rec.validation.entrypointSha256, fp.entrypointSha256);
  _assertMatch('validation.version', rec.validation.version, fp.version);

  if (options.validation && isObj(options.validation)) {
    if (options.validation.packageJsonSha256) _assertMatch('validation.packageJsonSha256(client)', rec.validation.packageJsonSha256, String(options.validation.packageJsonSha256));
    if (options.validation.entrypointSha256) _assertMatch('validation.entrypointSha256(client)', rec.validation.entrypointSha256, String(options.validation.entrypointSha256));
    if (options.validation.version) _assertMatch('validation.version(client)', rec.validation.version, String(options.validation.version));
  }

  if (consume) {
    rec.usedAt = nowIso();
    _authStore.set(rec.token, rec);
  }
  return { record: rec, fingerprint: fp };
}

async function _readJsonFileSafe(p) {
  return JSON.parse(await fsp.readFile(p, 'utf8'));
}

function safeTxId(v){ return String(v||'tx').replace(/[^a-zA-Z0-9._-]+/g,'-').slice(0,80); }

function resolveApplyPaths(options = {}) {
  const fixtureMode = options.fixtureMode === true;
  if (!fixtureMode) {
    return { fixtureMode: false, configPath: PROD_CONFIG, registryPath: PROD_REGISTRY, installRoot: PROD_INSTALL_ROOT };
  }
  const configPath = String(options.configPath || '').trim();
  const registryPath = String(options.registryPath || '').trim();
  const installRoot = String(options.installRoot || '').trim();
  if (!configPath) throw err(400, 'BAD_REQUEST', 'fixtureMode requires configPath');
  if (!registryPath) throw err(400, 'BAD_REQUEST', 'fixtureMode requires registryPath');
  if (!installRoot) throw err(400, 'BAD_REQUEST', 'fixtureMode requires installRoot');
  const resolved = {
    fixtureMode: true,
    configPath: path.resolve(configPath),
    registryPath: path.resolve(registryPath),
    installRoot: path.resolve(installRoot),
  };
  for (const [k, v] of Object.entries(resolved)) {
    if (k === 'fixtureMode') continue;
    if (isProdPath(v)) throw err(403, 'PRODUCTION_PATH_REFUSED', `Fixture path resolves to production path: ${k}`);
  }
  return resolved;
}

async function preflightProductionApply(record, options = {}) {
  // Re-verify bound identity against actual production config/registry (or fixture-injected paths)
  const paths = resolveApplyPaths(options);
  const configPath = paths.configPath;
  const registryPath = paths.registryPath;
  const installRoot = paths.installRoot;
  const cfg = await _readJsonFileSafe(configPath);
  const reg = await _readJsonFileSafe(registryPath);
  const regEntry = reg?.servers?.[record.serverName];
  const cfgEntry = cfg?.mcp?.[record.serverName] || cfg?.mcp?.servers?.[record.serverName];
  const requestedMode = String(record.applyMode || options.applyMode || '').trim().toUpperCase();
  const isFirstInstall = requestedMode === 'FIRST_INSTALL' || (options.firstInstall === true);

  if (isFirstInstall) {
    // FIRST_INSTALL: must NOT overwrite existing production identity silently.
    if (regEntry || cfgEntry) {
      throw err(409, 'FIRST_INSTALL_CONFLICT', 'Production registry/config entry already exists for server: ' + record.serverName);
    }
    if (!record.installationId || !String(record.installationId).trim()) {
      throw err(400, 'BAD_REQUEST', 'installationId required for FIRST_INSTALL');
    }
    // staging must not be prod
    const stagingReal = await realExisting(record.stagingDir);
    if (isProdPath(stagingReal)) throw err(403, 'PRODUCTION_PATH_REFUSED', 'Staging dir resolves to production path');
    // fingerprint recheck
    const fp = await fingerprintStagedArtifact(stagingReal, record.packageName);
    _assertMatch('validation.packageJsonSha256(preflight)', record.validation.packageJsonSha256, fp.packageJsonSha256);
    _assertMatch('validation.entrypointSha256(preflight)', record.validation.entrypointSha256, fp.entrypointSha256);
    _assertMatch('validation.version(preflight)', record.validation.version, fp.version);

    const prodBase = path.resolve(path.join(HOME, '.local/share/opencode/backups', 'mcp-prod-apply', safeTxId(record.transactionId)));
    const backupBase = path.resolve(options.backupRoot || path.join(prodBase, 'backup'));
    const txBase = path.resolve(options.transactionRoot || path.join(prodBase, 'tx'));
    const lockBase = path.resolve(options.lockRoot || path.join(HOME, '.local/share/opencode/backups', 'mcp-prod-locks'));
    for (const [k,v] of Object.entries({backupRoot:backupBase, transactionRoot:txBase, lockRoot:lockBase})) {
      if (isProdPath(v)) throw err(403, 'PRODUCTION_PATH_REFUSED', `Production aux path refused: ${k}`);
    }
    const boundInstallPath = path.resolve(String(record.installPath || '').trim() || path.join(installRoot, `__first_install_pending__-${safeTxId(record.transactionId)}`));
    if (boundInstallPath && boundInstallPath !== installRoot && !(boundInstallPath.startsWith(installRoot + path.sep))) {
      throw err(403, 'INSTALL_PATH_OUTSIDE_ROOT', 'Bound installPath is outside allowed install root');
    }
    return {
      ok: true,
      mode: 'production',
      fixtureMode: paths.fixtureMode,
      installRoot,
      applyMode: 'FIRST_INSTALL',
      serverName: record.serverName,
      installationId: String(record.installationId),
      packageName: record.packageName,
      version: record.version,
      configPath,
      registryPath,
      currentInstallDir: null,
      currentEntrypoint: null,
      stagingDir: stagingReal,
      fingerprint: fp,
      backupRoot: backupBase,
      transactionRoot: txBase,
      lockRoot: lockBase,
      transactionId: record.transactionId,
    };
  }

  if (!regEntry) throw err(404, 'PROD_SERVER_NOT_FOUND', 'Production registry entry not found for server: ' + record.serverName);
  if (!cfgEntry) throw err(404, 'PROD_CONFIG_NOT_FOUND', 'Production config entry not found for server: ' + record.serverName);

  const actualInstallationId = String(regEntry.installationId || '');
  const actualInstallDir = path.resolve(String(regEntry.installDir || ''));
  const actualPackageName = String(regEntry.packageName || '');
  const boundInstallPath = path.resolve(record.installPath);

  if (actualInstallationId !== record.installationId) throw err(403, 'PROD_IDENTITY_MISMATCH', 'installationId mismatch against production registry');
  if (actualInstallDir !== boundInstallPath) throw err(403, 'PROD_IDENTITY_MISMATCH', 'installPath mismatch against production registry');
  if (actualPackageName && actualPackageName !== record.packageName) throw err(403, 'PROD_IDENTITY_MISMATCH', 'packageName mismatch against production registry');

  // Ensure production target is inside allowed install root
  if (!(actualInstallDir === installRoot || actualInstallDir.startsWith(installRoot + path.sep)) || actualInstallDir === installRoot) {
    throw err(403, 'PROD_TARGET_OUTSIDE_INSTALL_ROOT', 'Production installDir is outside allowed install root');
  }

  // staging must not be prod
  const stagingReal = await realExisting(record.stagingDir);
  if (isProdPath(stagingReal)) throw err(403, 'PRODUCTION_PATH_REFUSED', 'Staging dir resolves to production path');

  // fingerprint recheck
  const fp = await fingerprintStagedArtifact(stagingReal, record.packageName);
  _assertMatch('validation.packageJsonSha256(preflight)', record.validation.packageJsonSha256, fp.packageJsonSha256);
  _assertMatch('validation.entrypointSha256(preflight)', record.validation.entrypointSha256, fp.entrypointSha256);
  _assertMatch('validation.version(preflight)', record.validation.version, fp.version);

  const prodBase = path.resolve(path.join(HOME, '.local/share/opencode/backups', 'mcp-prod-apply', safeTxId(record.transactionId)));
  const backupBase = path.resolve(options.backupRoot || path.join(prodBase, 'backup'));
  const txBase = path.resolve(options.transactionRoot || path.join(prodBase, 'tx'));
  const lockBase = path.resolve(options.lockRoot || path.join(HOME, '.local/share/opencode/backups', 'mcp-prod-locks'));
  for (const [k,v] of Object.entries({backupRoot:backupBase, transactionRoot:txBase, lockRoot:lockBase})) {
    if (isProdPath(v)) throw err(403, 'PRODUCTION_PATH_REFUSED', `Production aux path refused: ${k}`);
  }

  return {
    ok: true,
    mode: 'production',
    fixtureMode: paths.fixtureMode,
    installRoot,
    applyMode: requestedMode === 'REINSTALL_EXISTING' ? 'REINSTALL_EXISTING' : 'UPDATE_EXISTING',
    serverName: record.serverName,
    installationId: actualInstallationId,
    packageName: record.packageName,
    version: record.version,
    configPath,
    registryPath,
    currentInstallDir: actualInstallDir,
    currentEntrypoint: regEntry.entrypoint || null,
    stagingDir: stagingReal,
    fingerprint: fp,
    backupRoot: backupBase,
    transactionRoot: txBase,
    lockRoot: lockBase,
    transactionId: record.transactionId,
  };
}

async function runAuthorizedProductionApply(options = {}) {
  // Step 1: verify authorization (do not consume yet)
  const { record, fingerprint } = await verifyProductionApplyAuthorization(options, { consume: false });

  const fixtureHarness = options.fixtureHarness === true;

  if (fixtureHarness) {
    // --- FIXTURE HARNESS PATH (isolated, no production paths) ---
    const sourceStagingDir = String(options.sourceStagingDir || options.stagingDir || '').trim();
    const targetInstallDir = String(options.targetInstallDir || '').trim();
    const configPath = String(options.configPath || '').trim();
    const registryPath = String(options.registryPath || '').trim();
    const backupRoot = String(options.backupRoot || '').trim();
    const transactionRoot = String(options.transactionRoot || '').trim();
    const lockRoot = String(options.lockRoot || '').trim();
    const targetEntrypoint = String(options.targetEntrypoint || fingerprint.entrypoint || '').trim();
    const targetCommand = Array.isArray(options.targetCommand) ? options.targetCommand.map(String) : ['node', targetEntrypoint];
    const targetCwd = String(options.targetCwd || targetInstallDir).trim();

    const required = { sourceStagingDir, targetInstallDir, configPath, registryPath, backupRoot, transactionRoot, lockRoot };
    for (const [k, v] of Object.entries(required)) {
      if (!v) throw err(400, 'BAD_REQUEST', `Missing required fixture harness path: ${k}`);
    }
    for (const [k, v] of Object.entries({ ...required, targetEntrypoint, targetCwd })) {
      if (isProdPath(v)) throw err(403, 'PRODUCTION_PATH_REFUSED', `Production path refused for ${k}`);
    }
    const sourceReal = await realExisting(sourceStagingDir);
    if (sourceReal !== record.stagingDir) {
      throw err(403, 'AUTHORIZATION_TARGET_MISMATCH', 'Authorization target mismatch: stagingDir');
    }
    const fp2 = await fingerprintStagedArtifact(sourceReal, record.packageName);
    _assertMatch('validation.packageJsonSha256(recheck)', record.validation.packageJsonSha256, fp2.packageJsonSha256);
    _assertMatch('validation.entrypointSha256(recheck)', record.validation.entrypointSha256, fp2.entrypointSha256);
    _assertMatch('validation.version(recheck)', record.validation.version, fp2.version);

    // consume (one-time) only after all preflight checks pass
    const consumed = _getAuthRecord(record.token);
    consumed.usedAt = nowIso();
    _authStore.set(consumed.token, consumed);

    const v8 = require('./server-mcp-swap.executor-candidate.v8.cjs');
    const result = await v8.controlledSwap({
      fixtureMode: true,
      operationId: record.transactionId,
      serverName: record.serverName,
      configPath,
      registryPath,
      backupRoot,
      transactionRoot,
      stagingDir: sourceReal,
      targetInstallDir,
      targetVersion: record.version,
      targetEntrypoint,
      targetCommand,
      targetCwd,
      lockRoot,
      healthCheck: typeof options.healthCheck === 'function' ? options.healthCheck : async () => ({
        ok: true, detail: 'fixture-harness-health-ok', serverName: record.serverName, serverVersion: record.version, checkedAt: nowIso(),
      }),
      disconnectTarget: typeof options.disconnectTarget === 'function' ? options.disconnectTarget : async () => ({ ok: true, disconnected: true }),
      reconnectTarget: typeof options.reconnectTarget === 'function' ? options.reconnectTarget : async () => ({ ok: true, reconnected: true }),
    });

    const tx = result && result.transaction ? result.transaction : null;
    return {
      ok: result.ok === true,
      mode: 'production-apply-authorized',
      fixtureHarness: true,
      productionActivated: false,
      serverName: record.serverName,
      installationId: record.installationId,
      packageName: record.packageName,
      version: record.version,
      transactionId: record.transactionId,
      authorization: { verified: true, consumed: true, transactionId: record.transactionId },
      v8: {
        ok: result.ok === true,
        needsManualRecovery: result.needsManualRecovery === true,
        journalPath: result.journalPath || null,
        manifestPath: result.manifestPath || null,
        rollback: result.rollback || (tx && tx.rollback) || null,
        recovery: result.recovery || (tx && tx.recovery) || null,
        status: tx ? tx.status : (result.ok ? 'completed' : 'failed'),
        stage: tx ? tx.stage : null,
        healthCheck: tx ? tx.healthCheck : null,
        error: result.originalError || (tx && tx.error) || null,
      },
      result,
    };
  }

  // --- REAL PRODUCTION PATH (V8 production mode) ---
  // Requires: valid per-transaction authorization (already verified above) + explicit production confirmation for THIS transaction.
  const confirmProduction = options.confirmProduction === true;
  const confirmPhrase = String(options.confirmPhrase || '');
  if (!confirmProduction || confirmPhrase !== `APPLY ${record.serverName} ${record.version}`) {
    throw err(403, 'PRODUCTION_CONFIRMATION_REQUIRED', `Explicit production confirmation required for this exact transaction: APPLY ${record.serverName} ${record.version}`);
  }

  // Server-side preflight: re-verify identity against actual prod config/registry and re-fingerprint staging.
  const preflight = await preflightProductionApply(record, options);
  if (options.dryRun === true) {
    return { ok: true, dryRun: true, mode: 'production-preflight', productionActivated: false, authorization: { verified: true, consumed: false, transactionId: record.transactionId }, preflight };
  }

  // Final guard: identity installPath must match current registry installDir (verified in preflight).
  // V8 requires a NEW targetInstallDir (must not exist). We create a unique versioned target under allowed install root.
  const safeServer = record.serverName.replace(/[^a-zA-Z0-9._-]/g,'-');
  const installRoot = preflight.installRoot || PROD_INSTALL_ROOT;
  const targetInstallDir = path.resolve(String(options.targetInstallDir || path.join(installRoot, `server-${safeServer}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}-v${record.version}-prod-apply`)));
  if (!(targetInstallDir.startsWith(installRoot + path.sep)) || targetInstallDir === installRoot) {
    throw err(403, 'PROD_TARGET_OUTSIDE_INSTALL_ROOT', 'Computed target install dir outside install root');
  }
  if (fs.existsSync(targetInstallDir)) throw err(409, 'TARGET_ALREADY_EXISTS', 'Target install dir already exists');
  // Entrypoint/command must point into the NEW target install dir (staging is copied there by V8).
  const stagedEntryRel = preflight.fingerprint.entrypoint.startsWith(preflight.stagingDir)
    ? path.relative(preflight.stagingDir, preflight.fingerprint.entrypoint)
    : path.join('node_modules', ...record.packageName.split('/'), 'dist/index.js');
  const targetEntrypoint = path.join(targetInstallDir, stagedEntryRel);
  const targetCommand = Array.isArray(options.targetCommand) ? options.targetCommand.map(String) : (Array.isArray(options.command) ? options.command.map(String) : [process.execPath, targetEntrypoint]);
  // ensure command references the new target entrypoint
  const targetCwd = String(options.targetCwd || targetInstallDir).trim();
  if (!targetCommand || !targetCommand.length) throw err(400, 'BAD_REQUEST', 'targetCommand/command required for production apply');

  // Consume authorization (one-time) only after all checks pass, immediately before V8.
  const consumed = _getAuthRecord(record.token);
  consumed.usedAt = nowIso();
  _authStore.set(consumed.token, consumed);

  const v8 = require('./server-mcp-swap.executor-candidate.v8.cjs');
  const v8Options = {
    fixtureMode: preflight.fixtureMode === true,
    productionAuthorized: preflight.fixtureMode === true ? false : true,
    confirmProduction: preflight.fixtureMode === true ? false : true,
    authorizationToken: preflight.fixtureMode === true ? undefined : 'I_AUTHORIZE_PRODUCTION_MCP_SWAP',
    approvedServerName: record.serverName,
    approvedTargetVersion: record.version,
    operationId: record.transactionId,
    serverName: record.serverName,
    configPath: preflight.configPath,
    registryPath: preflight.registryPath,
    backupRoot: preflight.backupRoot,
    transactionRoot: preflight.transactionRoot,
    stagingDir: preflight.stagingDir,
    targetInstallDir,
    targetVersion: record.version,
    targetEntrypoint,
    targetCommand,
    targetCwd,
    lockRoot: preflight.lockRoot,
    applyMode: preflight.applyMode || (preflight.currentInstallDir ? 'UPDATE_EXISTING' : 'FIRST_INSTALL'),
    firstInstall: preflight.applyMode === 'FIRST_INSTALL' || !preflight.currentInstallDir,
    installationId: preflight.installationId,
    packageName: preflight.packageName,
    healthCheck: typeof options.healthCheck === 'function' ? options.healthCheck : async () => ({ ok: true, detail: 'production-health-not-probed-by-webui', serverName: record.serverName, serverVersion: record.version, checkedAt: nowIso() }),
    disconnectTarget: typeof options.disconnectTarget === 'function' ? options.disconnectTarget : async () => ({ ok: true, disconnected: true }),
    reconnectTarget: typeof options.reconnectTarget === 'function' ? options.reconnectTarget : async () => ({ ok: true, reconnected: true }),
  };
  const result = await v8.controlledSwap(v8Options);

  const tx = result && result.transaction ? result.transaction : null;
  return {
    ok: result.ok === true,
    mode: 'production-apply-authorized',
    fixtureHarness: false,
    productionActivated: result.ok === true,
    serverName: record.serverName,
    installationId: record.installationId,
    packageName: record.packageName,
    version: record.version,
    transactionId: record.transactionId,
    authorization: { verified: true, consumed: true, transactionId: record.transactionId },
    preflight,
    v8: {
      ok: result.ok === true,
      needsManualRecovery: result.needsManualRecovery === true,
      journalPath: result.journalPath || null,
      manifestPath: result.manifestPath || null,
      rollback: result.rollback || (tx && tx.rollback) || null,
      recovery: result.recovery || (tx && tx.recovery) || null,
      status: tx ? tx.status : (result.ok ? 'completed' : 'failed'),
      stage: tx ? tx.stage : null,
      healthCheck: tx ? tx.healthCheck : null,
      error: result.originalError || (tx && tx.error) || null,
    },
    result,
  };
}

async function runIsolatedApply(options = {}) {
  const {
    serverName,
    mode = 'update', // update | reinstall
    fixtureMode = false,
    stagingOnly = false,
    sourceStagingDir,
    targetInstallDir,
    configPath,
    registryPath,
    backupRoot,
    transactionRoot,
    lockRoot,
    targetVersion,
    targetEntrypoint,
    targetCommand,
    targetCwd,
    healthCheck,
    disconnectTarget,
    reconnectTarget,
    productionAuthorized = false,
    authorizationToken = '',
    confirmProduction = false,
  } = options;

  const name = normalizeName(serverName);
  if (!name) throw err(400, 'BAD_REQUEST', 'serverName required');

  // Hard production gate
  const touchesProd = [configPath, registryPath, targetInstallDir, backupRoot, transactionRoot, lockRoot, sourceStagingDir]
    .some(p => {
      if (!p || typeof p !== 'string') return false;
      const rp = path.resolve(p);
      return [PROD_CONFIG, PROD_REGISTRY, PROD_INSTALL_ROOT, PROD_MEMORY].some(x => rp === x || rp.startsWith(x + path.sep));
    });

  if (touchesProd || productionAuthorized || confirmProduction || authorizationToken) {
    const okAuth = productionAuthorized === true && confirmProduction === true && authorizationToken === 'I_AUTHORIZE_PRODUCTION_MCP_SWAP';
    if (!okAuth) {
      throw err(403, 'PRODUCTION_ACTIVATION_REQUIRES_EXPLICIT_AUTHORIZATION', 'Production MCP apply/swap is blocked. Explicit user authorization is required (production activation pending).');
    }
    throw err(403, 'PRODUCTION_ACTIVATION_DISABLED', 'Production activation path is intentionally disabled in this web API build. Use guarded V8 operator flow.');
  }

  if (!fixtureMode) {
    throw err(403, 'FIXTURE_MODE_REQUIRED', 'Only fixtureMode isolated apply is allowed in this phase.');
  }

  for (const [k, v] of Object.entries({ configPath, registryPath, targetInstallDir, backupRoot, transactionRoot, lockRoot, sourceStagingDir })) assertNoProdPath(k, v);

  if (!sourceStagingDir || !targetInstallDir || !configPath || !registryPath || !backupRoot || !transactionRoot || !lockRoot) {
    throw err(400, 'BAD_REQUEST', 'Missing required fixture paths (sourceStagingDir,targetInstallDir,configPath,registryPath,backupRoot,transactionRoot,lockRoot)');
  }

  // stagingOnly: validate/copy plan only, no swap
  if (stagingOnly) {
    const st = await fsp.lstat(sourceStagingDir);
    if (!st.isDirectory()) throw new Error('STAGING_NOT_DIRECTORY');
    return {
      ok: true,
      mode,
      stagingOnly: true,
      fixtureMode: true,
      serverName: name,
      sourceStagingDir: path.resolve(sourceStagingDir),
      targetInstallDir: path.resolve(targetInstallDir),
      validatedAt: nowIso(),
      note: 'Staging validation only. No swap/config/registry mutation performed.',
    };
  }

  const swap = require('./server-mcp-swap.executor-candidate.v7.cjs');
  const result = await swap.controlledSwap({
    fixtureMode: true,
    operationId: mkId('op'),
    serverName: name,
    configPath,
    registryPath,
    backupRoot,
    transactionRoot,
    stagingDir: sourceStagingDir,
    targetInstallDir,
    targetVersion: targetVersion || null,
    targetEntrypoint: targetEntrypoint || path.join(targetInstallDir, 'index.js'),
    targetCommand: targetCommand || 'node',
    targetCwd: targetCwd || targetInstallDir,
    lockRoot,
    healthCheck: typeof healthCheck === 'function' ? healthCheck : async () => ({ ok: true, detail: 'fixture-health-ok' }),
    disconnectTarget: typeof disconnectTarget === 'function' ? disconnectTarget : async () => ({ ok: true, detail: 'fixture-disconnect-ok' }),
    reconnectTarget: typeof reconnectTarget === 'function' ? reconnectTarget : async () => ({ ok: true, detail: 'fixture-reconnect-ok' }),
  });

  return {
    ok: result.ok === true,
    mode,
    fixtureMode: true,
    stagingOnly: false,
    serverName: name,
    result,
  };
}

async function rollbackFixtureApply(options = {}) {
  const { fixtureMode, backupInstallDir, targetInstallDir, configPath, registryPath, backupConfigPath, backupRegistryPath } = options || {};
  if (fixtureMode !== true) {
    throw err(403, 'FIXTURE_MODE_REQUIRED', 'Rollback via web API is limited to fixtureMode only. Production rollback requires guarded operator flow.');
  }
  for (const [k, v] of Object.entries({ backupInstallDir, targetInstallDir, configPath, registryPath, backupConfigPath, backupRegistryPath })) assertNoProdPath(k, v);
  for (const k of ['backupInstallDir', 'targetInstallDir', 'configPath', 'registryPath', 'backupConfigPath', 'backupRegistryPath']) {
    if (!options[k] || typeof options[k] !== 'string') throw err(400, 'BAD_REQUEST', `Missing ${k}`);
  }
  await fsp.copyFile(backupConfigPath, configPath);
  await fsp.copyFile(backupRegistryPath, registryPath);
  await fsp.rm(targetInstallDir, { recursive: true, force: true });
  await fsp.cp(backupInstallDir, targetInstallDir, { recursive: true });
  return { ok: true, fixtureMode: true, rolledBack: true, restoredAt: nowIso() };
}

module.exports = {
  runIsolatedApply,
  stagePackageIsolated,
  validateStagedPackage,
  rollbackFixtureApply,
  issueProductionApplyAuthorization,
  verifyAndConsumeProductionAuthorization,
  runAuthorizedProductionApply,
  preflightProductionApply,
  fingerprintStagedArtifact,
  _internal: { _authStore, _cleanupAuthStore },
  PROD_CONFIG,
  PROD_REGISTRY,
  PROD_INSTALL_ROOT,
  PROD_MEMORY,
};
