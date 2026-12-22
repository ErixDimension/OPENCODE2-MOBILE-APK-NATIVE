'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const hardened = require('./server-mcp-swap.hardened.cjs');
const { spawn } = require('node:child_process');
const apply = require('./server-mcp-apply.cjs');
const repairJournal = require('./server-mcp-repair-journal.cjs');

async function acquireExclusiveLockLocal(lockRoot, serverName, operationId, execMode) {
  if (!serverName || !operationId) throw new Error('serverName and operationId required');
  const root = execMode && execMode.mode === 'production' ? path.resolve(lockRoot) : await hardened.assertOutsideProduction('lockRoot', lockRoot);
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  await fsp.chmod(root, 0o700);
  const safeName = String(serverName).replace(/[^a-zA-Z0-9._-]/g, '-');
  const lockPath = path.join(root, `${safeName}.lock`);
  try {
    const handle = await fsp.open(lockPath, 'wx', 0o600);
    await handle.close();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const st = await fsp.lstat(lockPath);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('LOCK_PATH_UNSAFE: lock path is not a regular file');
  }
  const child = spawn('flock', ['-n','-o',lockPath,'sh','-c','printf "LOCK_READY\n"; IFS= read -r _ || :'], { stdio:['pipe','pipe','pipe'], detached:true });
  let stdout=''; let stderr=''; let exitInfo=null; let released=false;
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  child.once('exit', (code, signal) => { exitInfo = { code, signal }; });
  function waitForExit() { if (exitInfo) return Promise.resolve(exitInfo); return new Promise(resolve => { child.once('exit', (code, signal) => resolve({ code, signal })); }); }
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => { if (settled) return; settled=true; child.kill('SIGTERM'); reject(new Error('LOCK_ACQUIRE_TIMEOUT')); }, 5000);
      function finish(err){ if(settled) return; settled=true; clearTimeout(timer); if(err) reject(err); else resolve(); }
      child.stdout.on('data', chunk => { stdout += chunk.toString(); if (stdout.includes('LOCK_READY')) finish(); });
      child.once('error', err => finish(err));
      child.once('exit', code => {
        if (code === 1) { const err = new Error(`LOCKED: ${serverName}; another process owns the kernel lock`); err.code='LOCKED'; finish(err); }
        else { finish(new Error(`LOCK_PROCESS_EXITED: code=${code}; stderr=${stderr}`)); }
      });
    });
  } catch (err) { child.stdin.end(); if (!exitInfo) child.kill('SIGTERM'); throw err; }
  return { lockPath, pid: child.pid, async release(){ if(released) return {released:false,reason:'already_released'}; child.stdin.end(); const result = await waitForExit(); released=true; if(result.code!==0 && result.signal!=='SIGTERM'){ throw new Error(`LOCK_RELEASE_UNCONFIRMED: code=${result.code}; signal=${result.signal}`); } return {released:true,kernelLock:true}; } };
}
const original = require('./server-mcp-swap.cjs');
const operations = require('./server-mcp-operations.cjs');

const HOME = os.homedir();
const PROD_INSTALL_ROOT = path.resolve(
  path.join(HOME, '.local/share/opencode/mcp-servers')
);
const PROD_CONFIG = original.PROD_CONFIG;
const PROD_REGISTRY = original.PROD_REGISTRY;
const PROD_MEMORY = original.PROD_MEMORY;

function nowIso() {
  return new Date().toISOString();
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function assertNoSymlinkComponents(input, label = 'path') {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('INVALID_PATH: ' + label);
  }

  const resolved = path.resolve(input);
  const parsed = path.parse(resolved);
  const parts = resolved.slice(parsed.root.length)
    .split(path.sep).filter(Boolean);

  let current = parsed.root;

  for (const part of parts) {
    current = path.join(current, part);
    let stat;

    try {
      stat = await fsp.lstat(current);
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }

    if (stat.isSymbolicLink()) {
      throw new Error('SYMLINK_COMPONENT_REFUSED: ' + label + ': ' + current);
    }

    if (current !== resolved && !stat.isDirectory()) {
      throw new Error('NON_DIRECTORY_PATH_COMPONENT: ' + label + ': ' + current);
    }
  }

  return resolved;
}

async function readRegularFile(filePath, label = 'file') {
  await assertNoSymlinkComponents(filePath, label);

  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const handle = await fsp.open(
    filePath,
    fs.constants.O_RDONLY | noFollow
  );

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error('REGULAR_FILE_REQUIRED: ' + label);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function assertRegularFilePath(filePath, label) {
  await assertNoSymlinkComponents(filePath, label);
  const stat = await fsp.lstat(filePath);

  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('REGULAR_FILE_REQUIRED: ' + label);
  }

  return stat;
}


function makeTxId() {
  return `fixture_tx_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assertExecutionMode(options) {
  if (options.fixtureMode === true) return { mode: 'fixture' };
  const ok = options.productionAuthorized === true
    && options.confirmProduction === true
    && options.authorizationToken === 'I_AUTHORIZE_PRODUCTION_MCP_SWAP'
    && typeof options.approvedServerName === 'string' && options.approvedServerName.trim()
    && options.serverName === options.approvedServerName
    && typeof options.approvedTargetVersion === 'string' && options.approvedTargetVersion.trim();
  if (!ok) {
    throw new Error('FIXTURE_ONLY_OR_EXPLICIT_PRODUCTION_AUTH_REQUIRED');
  }
  return { mode: 'production' };
}


async function assertFixtureInputs(options, execMode = {mode:'fixture'}) {
  const fields = [
    'configPath', 'registryPath', 'backupRoot',
    'transactionRoot', 'targetInstallDir', 'lockRoot', 'stagingDir',
  ];

  for (const field of fields) {
    if (typeof options[field] !== 'string' || !options[field].trim()) {
      throw new Error('Missing required path: ' + field);
    }
  }

  const paths = {};

  for (const field of fields) {
    const checked = await assertNoSymlinkComponents(options[field], field);
    let canonical;
    if (execMode.mode === 'production') {
      canonical = path.resolve(checked);
      // explicit allowlist for production mode
      if (field === 'configPath' && canonical !== PROD_CONFIG) throw new Error('PROD_CONFIG_PATH_MISMATCH');
      if (field === 'registryPath' && canonical !== PROD_REGISTRY) throw new Error('PROD_REGISTRY_PATH_MISMATCH');
      if (field === 'targetInstallDir') {
        if (!(canonical === PROD_INSTALL_ROOT || canonical.startsWith(PROD_INSTALL_ROOT + path.sep))) {
          throw new Error('PROD_TARGET_OUTSIDE_INSTALL_ROOT');
        }
        if (canonical === PROD_INSTALL_ROOT) throw new Error('PROD_TARGET_IS_INSTALL_ROOT');
      }
      if (field === 'stagingDir') {
        if (canonical === PROD_INSTALL_ROOT || canonical.startsWith(PROD_INSTALL_ROOT + path.sep)) {
          throw new Error('PROD_STAGING_INSIDE_INSTALL_ROOT');
        }
        if (canonical === PROD_CONFIG || canonical === PROD_REGISTRY) throw new Error('PROD_STAGING_INVALID');
      }
      if (field === 'backupRoot' || field === 'transactionRoot' || field === 'lockRoot') {
        if (canonical === PROD_INSTALL_ROOT || canonical.startsWith(PROD_INSTALL_ROOT + path.sep)) {
          throw new Error('PROD_AUX_PATH_INSIDE_INSTALL_ROOT');
        }
        if (canonical === PROD_CONFIG || canonical.startsWith(path.dirname(PROD_CONFIG) + path.sep)) {
          // allow only explicit backup/tx/lock roots outside config file itself; config dir is ok? no, be strict
        }
        if (canonical === PROD_CONFIG || canonical === PROD_REGISTRY) throw new Error('PROD_AUX_PATH_INVALID');
      }
    } else {
      canonical = await hardened.assertOutsideProduction(field, checked);
    }

    if (canonical !== checked) {
      throw new Error('CANONICAL_PATH_MISMATCH: ' + field);
    }

    paths[field] = canonical;
  }

  if (options.persistentDataFile) {
    const checked = await assertNoSymlinkComponents(options.persistentDataFile, 'persistentDataFile');
    let canonical;
    if (execMode.mode === 'production') {
      canonical = path.resolve(checked);
      if (canonical === PROD_MEMORY) {
        // allow explicit prod memory path only as declared persistent data (not as target/write target)
      }
    } else {
      canonical = await hardened.assertOutsideProduction('persistentDataFile', checked);
    }
    if (canonical !== checked) throw new Error('CANONICAL_PATH_MISMATCH: persistentDataFile');
    paths.persistentDataFile = canonical;
  }

  const entries = Object.entries(paths);

  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const [nameA, a] = entries[i];
      const [nameB, b] = entries[j];

      if (
        a === b ||
        a.startsWith(b + path.sep) ||
        b.startsWith(a + path.sep)
      ) {
        throw new Error('PATH_OVERLAP: ' + nameA + ' / ' + nameB);
      }
    }
  }

  if (execMode.mode === 'production') {
    // extra hard checks
    if (options.serverName !== options.approvedServerName) throw new Error('PROD_SERVER_MISMATCH');
    if (String(options.targetVersion || '') !== String(options.approvedTargetVersion || '')) throw new Error('PROD_TARGET_VERSION_MISMATCH');
  }

  return paths;
}


async function readJson(filePath) {
  const buffer = await readRegularFile(filePath, 'JSON file');
  const raw = buffer.toString('utf8');
  return { raw, data: JSON.parse(raw) };
}


async function writeExclusive(filePath, data) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await assertNoSymlinkComponents(dir, 'exclusive-write parent');

  let handle = null;
  let created = false;
  let createdStat = null;

  try {
    handle = await fsp.open(filePath, 'wx', 0o600);
    created = true;

    try {
      createdStat = await handle.stat();
    } catch (statError) {
      const error = new Error(
        'EXCLUSIVE_FILE_IDENTITY_UNAVAILABLE; partial file retained: ' +
        String(statError?.message || statError)
      );
      error.cause = statError;
      error.code = 'EXCLUSIVE_IDENTITY_UNAVAILABLE';
      throw error;
    }

    if (!createdStat.isFile()) {
      throw new Error('EXCLUSIVE_TARGET_NOT_REGULAR_FILE');
    }

    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;

    return {
      path: filePath,
      bytes: Buffer.byteLength(data),
      sha256: sha256(data),
      verifiedIdentity: true,
    };
  } catch (error) {
    const cleanupErrors = [];

    if (handle) {
      try {
        await handle.close();
        handle = null;
      } catch (e) {
        cleanupErrors.push('close: ' + String(e.message || e));
      }
    }

    if (created) {
      if (!createdStat) {
        cleanupErrors.push(
          'partial file retained: inode identity could not be verified'
        );
      } else {
        try {
          const current = await fsp.lstat(filePath);

          if (
            current.isFile() &&
            !current.isSymbolicLink() &&
            current.dev === createdStat.dev &&
            current.ino === createdStat.ino
          ) {
            await fsp.unlink(filePath);
          } else {
            cleanupErrors.push(
              'partial file retained: path identity changed'
            );
          }
        } catch (e) {
          if (e.code !== 'ENOENT') {
            cleanupErrors.push('unlink: ' + String(e.message || e));
          }
        }
      }
    }

    if (cleanupErrors.length) {
      error.cleanupErrors = [
        ...(error.cleanupErrors || []),
        ...cleanupErrors,
      ];
    }

    throw error;
  }
}

async function writeAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await assertNoSymlinkComponents(dir, 'atomic-write parent');

  async function destinationIdentity() {
    try {
      const stat = await fsp.lstat(filePath);

      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('ATOMIC_DESTINATION_NOT_REGULAR_FILE');
      }

      return {
        dev: stat.dev,
        ino: stat.ino,
      };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  function sameIdentity(a, b) {
    if (a === null || b === null) return a === b;
    return a.dev === b.dev && a.ino === b.ino;
  }

  const initialIdentity = await destinationIdentity();

  const temp = path.join(
    dir,
    '.fixture-tmp-' + process.pid + '-' +
    crypto.randomBytes(8).toString('hex')
  );

  let handle = null;
  let tempCreated = false;
  let renameCommitted = false;

  try {
    handle = await fsp.open(temp, 'wx', 0o600);
    tempCreated = true;

    const tempStat = await handle.stat();
    if (!tempStat.isFile()) {
      throw new Error('ATOMIC_TEMP_NOT_REGULAR_FILE');
    }

    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;

    await assertNoSymlinkComponents(dir, 'atomic-write parent');

    const currentIdentity = await destinationIdentity();

    if (!sameIdentity(initialIdentity, currentIdentity)) {
      throw new Error('ATOMIC_DESTINATION_IDENTITY_CHANGED');
    }

    await fsp.rename(temp, filePath);
    tempCreated = false;
    renameCommitted = true;

    await assertRegularFilePath(filePath, 'atomic-write result');

    const actual = await readRegularFile(
      filePath,
      'atomic-write post-rename verification'
    );

    const expectedHash = sha256(data);
    const actualHash = sha256(actual);

    if (actualHash !== expectedHash) {
      const error = new Error('ATOMIC_POST_RENAME_HASH_MISMATCH');
      error.code = 'ATOMIC_COMMITTED_VERIFICATION_FAILED';
      error.committed = true;
      throw error;
    }

    let directoryHandle = null;

    try {
      directoryHandle = await fsp.open(dir, fs.constants.O_RDONLY);
      await directoryHandle.sync();
      await directoryHandle.close();
      directoryHandle = null;
    } catch (syncError) {
      if (directoryHandle) {
        try { await directoryHandle.close(); }
        catch (_) {}
      }

      const error = new Error(
        'ATOMIC_RENAME_COMMITTED_DURABILITY_UNCONFIRMED: ' +
        String(syncError?.message || syncError)
      );
      error.code = 'ATOMIC_COMMITTED_DURABILITY_UNCONFIRMED';
      error.committed = true;
      error.cause = syncError;
      throw error;
    }

    return {
      path: filePath,
      bytes: Buffer.byteLength(data),
      sha256: expectedHash,
      verified: true,
      directorySynced: true,
    };
  } catch (error) {
    const cleanupErrors = [];

    if (handle) {
      try {
        await handle.close();
        handle = null;
      } catch (e) {
        cleanupErrors.push('close: ' + String(e.message || e));
      }
    }

    if (tempCreated) {
      try {
        await fsp.unlink(temp);
      } catch (e) {
        if (e.code !== 'ENOENT') {
          cleanupErrors.push('unlink temp: ' + String(e.message || e));
        }
      }
    }

    if (renameCommitted) {
      error.committed = true;
      error.cleanupErrors = [
        ...(error.cleanupErrors || []),
        'rename already committed; destination must be inspected',
      ];
    }

    if (cleanupErrors.length) {
      error.cleanupErrors = [
        ...(error.cleanupErrors || []),
        ...cleanupErrors,
      ];
    }

    throw error;
  }
}

async function createTransactionJournal(transactionRoot, transaction) {
  const journalPath = path.join(
    transactionRoot,
    `${transaction.transactionId}.json`
  );

  await writeExclusive(
    journalPath,
    JSON.stringify(transaction, null, 2) + '\n'
  );

  return journalPath;
}

async function updateTransactionJournal(journalPath, patch) {
  const { data } = await readJson(journalPath);
  const next = {
    ...data,
    ...patch,
    updatedAt: nowIso(),
  };

  try {
    await writeAtomic(
      journalPath,
      JSON.stringify(next, null, 2) + '\n'
    );
  } catch (error) {
    if (error && error.committed === true) {
      error.journalPath = journalPath;
      error.journalCommitUncertain = true;
      error.recoveryRequired = true;
    }
    throw error;
  }

  return next;
}

async function backupFile(source, destination) {
  const data = await readRegularFile(source, 'backup source');
  const result = await writeExclusive(destination, data);
  const copied = await readRegularFile(destination, 'backup destination');

  if (sha256(data) !== sha256(copied)) {
    throw new Error('BACKUP_HASH_MISMATCH: ' + destination);
  }

  return {
    ...result,
    verified: true,
    originalSha256: sha256(data),
  };
}


async function restoreFile(backupPath, destination) {
  const backup = await readRegularFile(backupPath, 'restore backup');
  const expected = sha256(backup);

  await assertRegularFilePath(destination, 'restore destination');
  await writeAtomic(destination, backup);

  const restored = await readRegularFile(destination, 'restored destination');

  if (sha256(restored) !== expected) {
    throw new Error('RESTORE_HASH_MISMATCH: ' + destination);
  }

  return { restored: true, sha256: expected };
}

async function verifyDirectory(source, destination) {
  const expected = await hardened.inventoryTree(source);
  const actual = await hardened.inventoryTree(destination);

  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    throw new Error(`DIRECTORY_INVENTORY_MISMATCH: ${destination}`);
  }

  return {
    verified: true,
    fileCount: actual.filter(x => x.type === 'file').length,
    inventorySha256: sha256(JSON.stringify(actual)),
  };
}

async function controlledSwap(options = {}) {
  const execMode = assertExecutionMode(options);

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
    lockRoot,
    healthCheck,
    disconnectTarget,
    reconnectTarget,
  } = options;

  if (!serverName) throw new Error('serverName required');
  if (typeof healthCheck !== 'function') {
    throw new Error('HEALTH_CHECK_REQUIRED');
  }
  if (typeof disconnectTarget !== 'function') {
    throw new Error('DISCONNECT_CALLBACK_REQUIRED');
  }
  if (typeof reconnectTarget !== 'function') {
    throw new Error('RECONNECT_CALLBACK_REQUIRED');
  }

  const paths = await assertFixtureInputs(options, execMode);

  const config = paths.configPath;
  const registry = paths.registryPath;
  const backup = paths.backupRoot;
  const transactions = paths.transactionRoot;
  const staging = paths.stagingDir;
  const target = paths.targetInstallDir;
  const locks = paths.lockRoot;

  // Use the caller-provided operationId as the transactionId binding when present,
  // so fingerprint, manifest, repair journal, and saved manifest all share one
  // transactionId. Fall back to a generated id when the caller does not supply one.
  const txId = operationId || makeTxId();
  // Produce a complete fingerprint bound to this transaction (staging/fixture only; never production paths).
  const fp = await apply.fingerprintStagedArtifact(staging, options.packageName, { transactionId: txId });

  await assertNoSymlinkComponents(staging, 'stagingDir');
  const stagingLstat = await fsp.lstat(staging);
  if (stagingLstat.isSymbolicLink() || !stagingLstat.isDirectory()) {
    throw new Error('STAGING_NOT_REAL_DIRECTORY');
  }

  const stagingStat = await fsp.stat(staging);
  if (!stagingStat.isDirectory()) {
    throw new Error('STAGING_NOT_DIRECTORY');
  }

  const targetParent = path.dirname(target);
  const canonicalParent = execMode.mode === 'production'
    ? path.resolve(targetParent)
    : await hardened.assertOutsideProduction('targetParent', targetParent);

  if (canonicalParent !== targetParent) {
    throw new Error('TARGET_PARENT_CANONICAL_PATH_MISMATCH');
  }

  await fsp.mkdir(canonicalParent, { recursive: true, mode: 0o700 });

  const parentStat = await fsp.lstat(canonicalParent);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error('TARGET_PARENT_NOT_REAL_DIRECTORY');
  }

  try {
    await fsp.lstat(target);
    throw new Error('TARGET_ALREADY_EXISTS');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const journal = {
    transactionId: txId,
    operationId,
    serverName,
    status: 'started',
    stage: 'preflight',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    fixtureMode: execMode.mode !== 'production',
    productionAuthorized: execMode.mode === 'production',
    configPath: config,
    registryPath: registry,
    stagingDir: staging,
    targetInstallDir: target,
    fingerprint: fp,
    backups: {},
    rollback: null,
    error: null,
  };

  await fsp.mkdir(backup, { recursive: true, mode: 0o700 });
  await fsp.mkdir(transactions, { recursive: true, mode: 0o700 });

  const journalPath = await createTransactionJournal(
    transactions,
    journal
  );

  // Record the transaction attempt in the repair journal (fixture/staging root only; never production paths).
  const repair = repairJournal.createRepairJournal({ root: path.join(backup, 'repair-journal') });
  await repair.appendAttempt({
    transactionId: txId,
    server: serverName,
    packageName: options.packageName || null,
    errorClass: 'SWAP_STARTED',
    attemptNumber: 1,
    strategy: 'controlledSwap-v8',
    reason: 'Transaction started (fixture/staging mode)',
    evidenceBefore: { fingerprint: fp },
    modifiedPaths: [],
    validationResult: fp,
    finalDisposition: null,
  });

  let lock = null;
  let targetCreated = false;
  let configBackup = null;
  let registryBackup = null;
  let oldInstallBackup = null;
  let disconnectAttempted = false;

  const stage = async (name, patch = {}) => {
    Object.assign(journal, patch, {
      stage: name,
      updatedAt: nowIso(),
    });

    await updateTransactionJournal(journalPath, journal);
  };

  try {
    await stage('acquiring_kernel_lock');

    lock = await acquireExclusiveLockLocal(
      locks,
      serverName,
      operationId,
      execMode
    );

    await stage('lock_acquired', {
      lockPath: lock.lockPath,
      lockPid: lock.pid,
    });

    const configRead = await readJson(config);
    const registryRead = await readJson(registry);

    const isFirstInstall = options.firstInstall === true || String(options.applyMode || '').toUpperCase() === 'FIRST_INSTALL';
    const registryEntry = registryRead.data?.servers?.[serverName];
    if (!isObject(registryEntry) && !isFirstInstall) {
      throw new Error(`REGISTRY_ENTRY_NOT_FOUND: ${serverName}`);
    }
    if (isObject(registryEntry) && isFirstInstall) {
      throw new Error(`FIRST_INSTALL_CONFLICT: ${serverName} already exists in registry`);
    }

    if (!original.PROD_CONFIG || !original.PROD_REGISTRY) {
      throw new Error('ORIGINAL_CONTRACT_UNAVAILABLE');
    }

    let oldInstallDir = null;
    let oldStat = null;
    if (!isFirstInstall) {
      oldInstallDir = registryEntry.installDir;
      if (!oldInstallDir) throw new Error('OLD_INSTALL_DIR_MISSING');

      await assertNoSymlinkComponents(oldInstallDir, 'oldInstallDir');
      const oldInstallLstat = await fsp.lstat(oldInstallDir);
      if (oldInstallLstat.isSymbolicLink() || !oldInstallLstat.isDirectory()) {
        throw new Error('OLD_INSTALL_NOT_REAL_DIRECTORY');
      }

      oldInstallDir = execMode.mode === 'production'
        ? path.resolve(oldInstallDir)
        : await hardened.assertOutsideProduction('oldInstallDir', oldInstallDir);

      const oldInstallStat = await fsp.lstat(oldInstallDir);
      if (oldInstallStat.isSymbolicLink() || !oldInstallStat.isDirectory()) {
        throw new Error('OLD_INSTALL_NOT_REAL_DIRECTORY');
      }

      for (const [field, fixturePath] of Object.entries(paths)) {
        if (
          oldInstallDir === fixturePath ||
          oldInstallDir.startsWith(fixturePath + path.sep) ||
          fixturePath.startsWith(oldInstallDir + path.sep)
        ) {
          throw new Error(`OLD_INSTALL_PATH_OVERLAP: ${field}`);
        }
      }

      oldStat = await fsp.stat(oldInstallDir);
      if (!oldStat.isDirectory()) {
        throw new Error('OLD_INSTALL_NOT_DIRECTORY');
      }
    } else {
      // FIRST_INSTALL: ensure config entry also absent (no silent overwrite)
      const existingCfgRef = (isObject(configRead.data?.mcp?.servers) && isObject(configRead.data.mcp.servers[serverName]))
        ? { container: configRead.data.mcp.servers, key: serverName }
        : (isObject(configRead.data?.mcp) && isObject(configRead.data.mcp[serverName]) ? { container: configRead.data.mcp, key: serverName } : null);
      if (existingCfgRef) {
        throw new Error(`FIRST_INSTALL_CONFLICT: ${serverName} already exists in config`);
      }
    }

    let configRef;
    if (isFirstInstall) {
      const nextConfig = JSON.parse(JSON.stringify(configRead.data || {}));
      if (!isObject(nextConfig.mcp)) nextConfig.mcp = {};
      // prefer flat mcp.<name> shape used by this project
      const container = isObject(nextConfig.mcp.servers) ? nextConfig.mcp.servers : nextConfig.mcp;
      const newEntry = { type: 'local', command: Array.isArray(targetCommand) ? [...targetCommand] : targetCommand, enabled: true };
      if (typeof targetCwd === 'string' && targetCwd) newEntry.cwd = targetCwd;
      if (targetEnvPatch && isObject(targetEnvPatch)) newEntry.environment = { ...targetEnvPatch };
      container[serverName] = newEntry;
      configRef = { next: nextConfig, oldEntry: null, newEntry, firstInstall: true };
    } else {
      configRef = original.buildUpdatedConfig(
        configRead.data,
        serverName,
        {
          newCommand: targetCommand,
          newCwd: targetCwd,
          newEnv: targetEnvPatch,
          preserveExisting: true,
        }
      );
    }

    const manifest = isFirstInstall
      ? await operations.buildBackupManifest({
          installDir: staging,
          serverName,
          packageName: options.packageName || null,
          installationId: options.installationId || null,
          installedVersion: targetVersion || null,
          entrypoint: targetEntrypoint,
          command: Array.isArray(targetCommand) ? [...targetCommand] : targetCommand,
          cwd: targetCwd || staging,
          sourceType: options.sourceType || null,
          environment: (targetEnvPatch && isObject(targetEnvPatch)) ? targetEnvPatch : {},
        }, { operationId, targetVersion, transactionId: txId, fingerprint: fp })
      : await operations.buildBackupManifest(
          registryEntry,
          { operationId, targetVersion, transactionId: txId, fingerprint: fp }
        );

    const manifestPath = path.join(
      backup,
      `manifest-${txId}.json`
    );

    await writeExclusive(
      manifestPath,
      JSON.stringify(manifest, null, 2) + '\n'
    );

    if (!isFirstInstall) {
      const manifestCheck = await operations.verifyBackupManifest(
        JSON.parse(await fsp.readFile(manifestPath, 'utf8')),
        { verifyFiles: true, transactionId: txId, fingerprint: fp }
      );
      if (!manifestCheck.ok) {
        throw new Error(
          `MANIFEST_VERIFY_FAILED: ${manifestCheck.errors.join('; ')}`
        );
      }
    } else {
      // first-install manifest is now a full install-backup manifest; verify schema, hash, tx binding and fingerprint.
      const m = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
      if (!m || m.kind !== 'mcp-install-backup-manifest' || m.serverName !== serverName || String(m.transactionId || '') !== txId) {
        throw new Error('MANIFEST_VERIFY_FAILED: invalid first-install backup manifest');
      }
      const manifestCheck = await operations.verifyBackupManifest(m, { verifyFiles: true, transactionId: txId, fingerprint: fp });
      if (!manifestCheck.ok) {
        throw new Error(`MANIFEST_VERIFY_FAILED: ${manifestCheck.errors.join('; ')}`);
      }
    }

    await stage('manifest_verified', {
      manifestPath,
      oldInstallDir,
      oldVersion: isFirstInstall ? null : (registryEntry.installedVersion || null),
      firstInstall: isFirstInstall,
    });

    const configBackupPath = path.join(
      backup,
      `config-${txId}.json`
    );
    const registryBackupPath = path.join(
      backup,
      `registry-${txId}.json`
    );

    configBackup = await backupFile(config, configBackupPath);
    registryBackup = await backupFile(registry, registryBackupPath);

    let oldBackupPath = null;
    if (!isFirstInstall) {
      oldBackupPath = path.join(
        backup,
        `old-install-${txId}`
      );

      oldInstallBackup = await hardened.copyTreeVerified(
        oldInstallDir,
        oldBackupPath
      );
    }

    await stage('backups_verified', {
      configBackupPath,
      registryBackupPath,
      oldInstallBackupPath: oldBackupPath,
      oldInstallInventorySha256: oldInstallBackup ? oldInstallBackup.inventorySha256 : null,
      firstInstall: isFirstInstall,
    });

    // Reconnect is attempted even if disconnect partially succeeds.
    disconnectAttempted = true;
    await disconnectTarget({ serverName, transactionId: txId });

    await stage('target_disconnected');

    let targetCopy;
    try {
      targetCopy = await hardened.copyTreeVerified(
        staging,
        target
      );
      targetCreated = true;
      // Verify the copied target fingerprint matches the staged (preflight) fingerprint, bound to txId.
      const targetPkgJson = path.join(target, 'node_modules', ...String(options.packageName || serverName).split('/'), 'package.json');
      let targetFp = null;
      try {
        const targetPkgBuf = await fsp.readFile(targetPkgJson);
        const targetEntryBuf = await fsp.readFile(targetEntrypoint);
        targetFp = {
          packageJsonSha256: sha256(targetPkgBuf),
          entrypointSha256: sha256(targetEntryBuf),
          version: JSON.parse(targetPkgBuf.toString('utf8')).version || null,
          entrypoint: path.resolve(targetEntrypoint),
        };
      } catch (tfErr) {
        targetFp = { error: String(tfErr.message || tfErr) };
      }
      if (!targetFp || targetFp.error ||
          String(targetFp.packageJsonSha256 || '') !== String(fp.packageJsonSha256 || '') ||
          String(targetFp.entrypointSha256 || '') !== String(fp.entrypointSha256 || '')) {
        throw new Error('TARGET_FINGERPRINT_MISMATCH: copied target fingerprint does not match staged fingerprint bound to ' + txId);
      }
    } catch (copyError) {
      // The copier preserves partial output for forensic inspection.
      // Only authorize cleanup when it identifies this exact target.
      if (
        copyError &&
        typeof copyError.partialDestination === 'string' &&
        path.resolve(copyError.partialDestination) === path.resolve(target)
      ) {
        targetCreated = true;
      }
      throw copyError;
    }

    await stage('new_install_copied_verified', {
      targetInventorySha256: targetCopy.inventorySha256,
    });

    const targetReal = await fsp.realpath(target);
    const entrypointReal = await fsp.realpath(targetEntrypoint);

    if (
      entrypointReal !== targetReal &&
      !entrypointReal.startsWith(targetReal + path.sep)
    ) {
      throw new Error('TARGET_ENTRYPOINT_OUTSIDE_TARGET');
    }

    let nextRegistry;
    if (isFirstInstall) {
      const regNext = JSON.parse(JSON.stringify(registryRead.data || {}));
      if (!isObject(regNext.servers)) regNext.servers = {};
      regNext.servers[serverName] = {
        installationId: options.installationId || null,
        serverName,
        sourceType: options.sourceType || null,
        packageName: options.packageName || null,
        installedVersion: targetVersion || null,
        targetVersion: targetVersion || null,
        runtime: options.runtime || (String(targetCommand?.[0] || '').includes('python') ? 'python' : 'node'),
        transport: 'stdio',
        installDir: target,
        entrypoint: targetEntrypoint,
        command: Array.isArray(targetCommand) ? [...targetCommand] : targetCommand,
        cwd: targetCwd || target,
        environment: (targetEnvPatch && isObject(targetEnvPatch)) ? { ...targetEnvPatch } : {},
        installedAt: nowIso(),
        lastUpdatedAt: nowIso(),
        lastCheckedAt: null,
        updateStatus: 'up_to_date',
        configReference: { configPath: config, configKey: `mcp.${serverName}` },
        status: 'installed',
        managedByInstaller: true,
        needsReview: false,
        backupRefs: [{ at: nowIso(), type: 'install-backup-manifest', path: manifestPath, operationId, transactionId: txId }],
        rollback: { available: true, manifestPath, previousVersion: null, previousInstallDir: null, previousEntrypoint: null },
        history: [{ at: nowIso(), action: 'first-install', result: 'completed', version: targetVersion || null, source: 'staging', message: `transaction ${txId}` }],
        installationStatus: 'installed',
        runtimeEvidence: { status: 'unknown', checkedAt: null, source: null, detail: null },
        previousVersion: null,
        previousInstallDir: null,
        previousEntrypoint: null,
      };
      regNext.updatedAt = nowIso();
      nextRegistry = regNext;
    } else {
      nextRegistry = original.buildUpdatedRegistry(
        registryRead.data,
        serverName,
        {
          targetVersion,
          targetInstallDir: target,
          targetEntrypoint,
          targetCommand,
          targetCwd,
          operationId,
          backupManifestPath: manifestPath,
          transactionId: txId,
        }
      ).next;
    }

    await stage('writing_config');

    await writeAtomic(
      config,
      JSON.stringify(configRef.next, null, 2) + '\n'
    );

    await stage('config_written');

    await writeAtomic(
      registry,
      JSON.stringify(nextRegistry, null, 2) + '\n'
    );

    await stage('registry_written');

    await reconnectTarget({
      serverName,
      transactionId: txId,
      rollback: false,
    });

    const health = await healthCheck({
      serverName,
      configPath: config,
      registryPath: registry,
      targetInstallDir: target,
      targetEntrypoint,
      rollback: false,
    });

    if (!health || health.ok !== true) {
      throw new Error(
        `HEALTH_CHECK_FAILED: ${health?.detail || health?.error || 'unknown'}`
      );
    }

    await verifyDirectory(staging, target);

    await stage('completed', {
      status: 'completed',
      completedAt: nowIso(),
      healthCheck: health,
    });

    // Record successful completion in the repair journal.
    try {
      await repair.appendAttempt({
        transactionId: txId,
        server: serverName,
        packageName: options.packageName || null,
        errorClass: 'SWAP_COMPLETED',
        attemptNumber: (repair.getAttemptCount(txId, 'SWAP_STARTED') || 0) + 1,
        strategy: 'controlledSwap-v8',
        reason: 'Transaction completed successfully (fixture/staging mode)',
        evidenceBefore: { fingerprint: fp },
        evidenceAfter: { transaction: journal, manifestPath, targetCopy },
        modifiedPaths: [config, registry, target],
        validationResult: fp,
        finalDisposition: 'completed',
      });
    } catch (rjErr) {
      journal.repairJournalError = String(rjErr.message || rjErr);
    }

    return {
      ok: true,
      transaction: journal,
      journalPath,
      manifestPath,
      oldInstallBackupPath: oldBackupPath,
      targetCopy,
    };
  } catch (error) {
    journal.error = {
      message: String(error?.message || error),
      code: error?.code || null,
      at: nowIso(),
      committed: error?.committed === true,
      journalCommitUncertain: error?.journalCommitUncertain === true,
    };

    // Record the failure attempt in the repair journal (if repair journal was initialized).
    try {
      if (typeof repair !== 'undefined') {
        await repair.appendAttempt({
          transactionId: txId,
          server: serverName,
          packageName: options.packageName || null,
          errorClass: error?.code || 'SWAP_FAILED',
          attemptNumber: (repair.getAttemptCount(txId, error?.code || 'SWAP_FAILED') || 0) + 1,
          strategy: 'controlledSwap-v8',
          reason: String(error?.message || error),
          evidenceBefore: { fingerprint: fp },
          evidenceAfter: { error: journal.error },
          modifiedPaths: [],
          validationResult: fp,
          finalDisposition: error?.committed === true ? 'needs_manual_recovery' : 'failed',
        });
      }
    } catch (rjErr) {
      journal.repairJournalError = String(rjErr.message || rjErr);
    }

    /*
     * A committed error means the filesystem may already contain the
     * replacement. Automatic rollback is unsafe until an operator has
     * inspected the actual files and transaction journal.
     */
    if (error?.committed === true || error?.recoveryRequired === true) {
      const recovery = {
        required: true,
        automaticRollbackSkipped: true,
        reason: error?.code || 'COMMIT_STATE_UNCERTAIN',
        detectedAt: nowIso(),
        inspect: {
          configPath: config,
          registryPath: registry,
          targetInstallDir: target,
          transactionJournal: journalPath,
        },
        journalCommitUncertain: error?.journalCommitUncertain === true,
        committedPath: error?.journalPath || null,
      };

      journal.status = 'needs_manual_recovery';
      journal.stage = 'manual_recovery_required';
      journal.recovery = recovery;
      journal.rollback = {
        attempted: false,
        skipped: true,
        reason: 'COMMITTED_STATE_REQUIRES_MANUAL_INSPECTION',
        ok: false,
      };

      /*
       * Do not rewrite a journal whose own commit is uncertain.
       * For other committed writes, a best-effort journal update is allowed,
       * but failure itself must remain visible in the returned result.
       */
      if (error?.journalCommitUncertain !== true) {
        try {
          await updateTransactionJournal(journalPath, journal);
          journal.recoveryJournalPersisted = true;
        } catch (persistError) {
          journal.recoveryJournalPersisted = false;
          journal.recoveryJournalError =
            String(persistError?.message || persistError);
          journal.status = 'needs_manual_recovery';
          journal.stage = 'manual_recovery_required';
        }
      } else {
        journal.recoveryJournalPersisted = false;
        journal.recoveryJournalError =
          'Journal commit outcome is uncertain; no further journal write attempted';
      }

      return {
        ok: false,
        needsManualRecovery: true,
        automaticRollbackSkipped: true,
        transaction: journal,
        journalPath,
        recovery,
        originalError: journal.error,
      };
    }

    try {
      await stage('rollback_started', { status: 'rolling_back' });
    } catch (journalStageError) {
      journal.journalWriteErrors = journal.journalWriteErrors || [];
      journal.journalWriteErrors.push(
        'rollback_started: ' +
        String(journalStageError?.message || journalStageError)
      );

      // CRITICAL: if the rollback-start journal write is committed/uncertain,
      // automatic rollback could conflict with an unknown on-disk/journal state.
      if (
        journalStageError?.journalCommitUncertain === true ||
        journalStageError?.committed === true ||
        journalStageError?.recoveryRequired === true
      ) {
        const recovery = {
          required: true,
          automaticRollbackSkipped: true,
          reason: journalStageError?.code || 'ROLLBACK_JOURNAL_COMMIT_UNCERTAIN',
          detectedAt: nowIso(),
          inspect: {
            configPath: config,
            registryPath: registry,
            targetInstallDir: target,
            transactionJournal: journalPath,
          },
          journalCommitUncertain: journalStageError?.journalCommitUncertain === true,
          committedPath: journalStageError?.journalPath || journalPath,
          originalSwapError: journal.error,
          rollbackStartJournalError: {
            message: String(journalStageError?.message || journalStageError),
            code: journalStageError?.code || null,
            committed: journalStageError?.committed === true,
            journalCommitUncertain: journalStageError?.journalCommitUncertain === true,
          },
        };

        journal.status = 'needs_manual_recovery';
        journal.stage = 'manual_recovery_required';
        journal.recovery = recovery;
        journal.rollback = {
          attempted: false,
          skipped: true,
          reason: 'ROLLBACK_START_JOURNAL_COMMIT_UNCERTAIN',
          ok: false,
        };

        // Never rewrite a journal whose own commit outcome is uncertain.
        if (journalStageError?.journalCommitUncertain !== true) {
          try {
            await updateTransactionJournal(journalPath, journal);
            journal.recoveryJournalPersisted = true;
          } catch (persistError) {
            journal.recoveryJournalPersisted = false;
            journal.recoveryJournalError = String(persistError?.message || persistError);
            journal.status = 'needs_manual_recovery';
            journal.stage = 'manual_recovery_required';
          }
        } else {
          journal.recoveryJournalPersisted = false;
          journal.recoveryJournalError =
            'Journal commit outcome is uncertain; no further journal write attempted';
        }

        return {
          ok: false,
          needsManualRecovery: true,
          automaticRollbackSkipped: true,
          transaction: journal,
          journalPath,
          recovery,
          originalError: journal.error,
        };
      }
    }

    const rollback = {
      attempted: true,
      startedAt: nowIso(),
      steps: [],
      errors: [],
      ok: false,
      filesRestored: false,
      healthVerification: null,
    };

    try {
      if (registryBackup) {
        await restoreFile(
          registryBackup.path,
          registry
        );
        rollback.steps.push('registry_restored_verified');
      }

      if (configBackup) {
        await restoreFile(
          configBackup.path,
          config
        );
        rollback.steps.push('config_restored_verified');
      }

      if (targetCreated) {
        const targetStat = await fsp.lstat(target);
        if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
          throw new Error('ROLLBACK_TARGET_TYPE_UNSAFE');
        }

        await fsp.rm(target, { recursive: true, force: false });
        rollback.steps.push('new_target_removed');
      }

      if (oldInstallBackup) {
        await verifyDirectory(
          oldInstallBackup.source,
          oldInstallBackup.destination
        );
        rollback.steps.push('old_install_backup_still_verified');
      }

      // File restore completed (config/registry/target/old backup verification as applicable)
      rollback.filesRestored = true;

      if (disconnectAttempted) {
        await reconnectTarget({
          serverName,
          transactionId: txId,
          rollback: true,
        });
        rollback.steps.push('old_target_reconnected');

        try {
          const rollbackHealth = await healthCheck({
            serverName,
            configPath: config,
            registryPath: registry,
            targetInstallDir: null,
            rollback: true,
          });

          if (!rollbackHealth || rollbackHealth.ok !== true) {
            rollback.healthVerification = {
              ok: false,
              detail: String(rollbackHealth?.detail || rollbackHealth?.error || 'unknown'),
              checkedAt: nowIso(),
            };
            rollback.errors.push(`ROLLBACK_HEALTH_FAILED: ${rollback.healthVerification.detail}`);
          } else {
            rollback.healthVerification = { ok: true, detail: rollbackHealth?.detail || 'ok', checkedAt: nowIso() };
            rollback.steps.push('old_target_reconnected_and_verified');
          }
        } catch (healthErr) {
          rollback.healthVerification = { ok: false, detail: String(healthErr?.message || healthErr), checkedAt: nowIso() };
          rollback.errors.push(`ROLLBACK_HEALTH_FAILED: ${rollback.healthVerification.detail}`);
        }
      } else {
        // no disconnect/reconnect path; file restore is the authoritative baseline
        rollback.healthVerification = { ok: true, skipped: true, detail: 'no_disconnect_attempted', checkedAt: nowIso() };
      }

      // Rollback is considered successful when baseline files/state were restored.
      // Post-rollback health verification failure is reported separately (does not mean files were not restored).
      rollback.ok = rollback.filesRestored === true;
      rollback.finishedAt = nowIso();
    } catch (rollbackError) {
      rollback.errors.push(
        String(rollbackError?.message || rollbackError)
      );
      rollback.filesRestored = false;
      if (rollbackError?.committed === true || rollbackError?.journalCommitUncertain === true || rollbackError?.recoveryRequired === true) {
        rollback.commitUncertain = rollbackError?.journalCommitUncertain === true;
        rollback.committedError = rollbackError?.committed === true;
        rollback.recoveryRequired = true;
        rollback.errorCode = rollbackError?.code || null;
      }
      rollback.finishedAt = nowIso();
    }

    journal.rollback = rollback;
    // Distinguish: files restored but post-rollback health unverified vs actual rollback failure.
    if (rollback.ok && rollback.healthVerification && rollback.healthVerification.ok === false) {
      journal.status = 'rolled_back';
      journal.stage = 'rolled_back_health_unverified';
      journal.warning = 'ROLLBACK_FILES_RESTORED_BUT_HEALTH_UNVERIFIED';
    } else {
      journal.status = rollback.ok ? 'rolled_back' : 'needs_manual_recovery';
      journal.stage = rollback.ok ? 'rolled_back' : 'manual_recovery_required';
    }

    try {
      await updateTransactionJournal(journalPath, journal);
      journal.rollbackJournalPersisted = true;
    } catch (journalPersistError) {
      journal.rollbackJournalPersisted = false;
      journal.status = 'needs_manual_recovery';
      journal.stage = 'manual_recovery_required';

      rollback.ok = false;
      rollback.errors.push(
        'ROLLBACK_JOURNAL_PERSIST_FAILED: ' +
        String(journalPersistError?.message || journalPersistError)
      );

      journal.journalWriteErrors = journal.journalWriteErrors || [];
      journal.journalWriteErrors.push(
        'rollback_finalization: ' +
        String(journalPersistError?.message || journalPersistError)
      );
    }

    return {
      ok: false,
      needsManualRecovery: journal.status === 'needs_manual_recovery',
      transaction: journal,
      journalPath,
      rollback,
      originalError: journal.error,
    };
  } finally {
    if (lock) {
      try {
        await lock.release();
      } catch (lockError) {
        journal.lockReleaseError =
          String(lockError?.message || lockError);
        journal.status = 'needs_manual_recovery';
        journal.stage = 'manual_recovery_required';
        journal.updatedAt = nowIso();

        try {
          await updateTransactionJournal(journalPath, journal);
        } catch (journalError) {
          journal.lockReleaseJournalError =
            String(journalError?.message || journalError);
        }

        const releaseError = new Error(
          'LOCK_RELEASE_UNCONFIRMED: ' +
          String(lockError?.message || lockError)
        );
        releaseError.cause = lockError;
        releaseError.code = 'LOCK_RELEASE_UNCONFIRMED';
        releaseError.needsManualRecovery = true;
        releaseError.recoveryRequired = true;
        releaseError.journalPath = journalPath;
        throw releaseError;
      }
    }
  }
}

module.exports = {
  controlledSwap,
  buildUpdatedConfig: original.buildUpdatedConfig,
  buildUpdatedRegistry: original.buildUpdatedRegistry,
  createTransactionJournal,
  updateTransactionJournal,
  verifyBackupManifest: operations.verifyBackupManifest,
  assertFixtureInputs,
  PROD_CONFIG,
  PROD_REGISTRY,
  PROD_MEMORY,
  PROD_INSTALL_ROOT,
  fixtureOnly: true,
};
