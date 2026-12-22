'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const hardened = require('./server-mcp-swap.hardened.cjs');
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

function assertFixtureMode(options) {
  if (options.fixtureMode !== true) {
    throw new Error(
      'FIXTURE_ONLY: production execution is disabled in this candidate'
    );
  }
}


async function assertFixtureInputs(options) {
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
    const canonical = await hardened.assertOutsideProduction(field, checked);

    if (canonical !== checked) {
      throw new Error('CANONICAL_PATH_MISMATCH: ' + field);
    }

    paths[field] = canonical;
  }

  if (options.persistentDataFile) {
    const checked = await assertNoSymlinkComponents(
      options.persistentDataFile, 'persistentDataFile'
    );
    const canonical = await hardened.assertOutsideProduction(
      'persistentDataFile', checked
    );

    if (canonical !== checked) {
      throw new Error('CANONICAL_PATH_MISMATCH: persistentDataFile');
    }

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
  assertFixtureMode(options);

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

  const paths = await assertFixtureInputs(options);

  const config = paths.configPath;
  const registry = paths.registryPath;
  const backup = paths.backupRoot;
  const transactions = paths.transactionRoot;
  const staging = paths.stagingDir;
  const target = paths.targetInstallDir;
  const locks = paths.lockRoot;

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
  const canonicalParent = await hardened.assertOutsideProduction(
    'targetParent',
    targetParent
  );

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

  const txId = makeTxId();
  const journal = {
    transactionId: txId,
    operationId,
    serverName,
    status: 'started',
    stage: 'preflight',
    createdAt: nowIso(),
    updatedAt: nowIso(),
    fixtureMode: true,
    configPath: config,
    registryPath: registry,
    stagingDir: staging,
    targetInstallDir: target,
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

    lock = await hardened.acquireExclusiveLock(
      locks,
      serverName,
      operationId
    );

    await stage('lock_acquired', {
      lockPath: lock.lockPath,
      lockPid: lock.pid,
    });

    const configRead = await readJson(config);
    const registryRead = await readJson(registry);

    const registryEntry = registryRead.data?.servers?.[serverName];
    if (!isObject(registryEntry)) {
      throw new Error(`REGISTRY_ENTRY_NOT_FOUND: ${serverName}`);
    }

    if (!original.PROD_CONFIG || !original.PROD_REGISTRY) {
      throw new Error('ORIGINAL_CONTRACT_UNAVAILABLE');
    }

    let oldInstallDir = registryEntry.installDir;
    if (!oldInstallDir) throw new Error('OLD_INSTALL_DIR_MISSING');

    await assertNoSymlinkComponents(oldInstallDir, 'oldInstallDir');
    const oldInstallLstat = await fsp.lstat(oldInstallDir);
    if (oldInstallLstat.isSymbolicLink() || !oldInstallLstat.isDirectory()) {
      throw new Error('OLD_INSTALL_NOT_REAL_DIRECTORY');
    }

    oldInstallDir = await hardened.assertOutsideProduction(
      'oldInstallDir',
      oldInstallDir
    );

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

    const oldStat = await fsp.stat(oldInstallDir);
    if (!oldStat.isDirectory()) {
      throw new Error('OLD_INSTALL_NOT_DIRECTORY');
    }

    const configRef = original.buildUpdatedConfig(
      configRead.data,
      serverName,
      {
        newCommand: targetCommand,
        newCwd: targetCwd,
        newEnv: targetEnvPatch,
        preserveExisting: true,
      }
    );

    const manifest = await operations.buildBackupManifest(
      registryEntry,
      { operationId, targetVersion }
    );

    const manifestPath = path.join(
      backup,
      `manifest-${txId}.json`
    );

    await writeExclusive(
      manifestPath,
      JSON.stringify(manifest, null, 2) + '\n'
    );

    const manifestCheck = await operations.verifyBackupManifest(
      JSON.parse(await fsp.readFile(manifestPath, 'utf8')),
      { verifyFiles: true }
    );

    if (!manifestCheck.ok) {
      throw new Error(
        `MANIFEST_VERIFY_FAILED: ${manifestCheck.errors.join('; ')}`
      );
    }

    await stage('manifest_verified', {
      manifestPath,
      oldInstallDir,
      oldVersion: registryEntry.installedVersion || null,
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

    const oldBackupPath = path.join(
      backup,
      `old-install-${txId}`
    );

    oldInstallBackup = await hardened.copyTreeVerified(
      oldInstallDir,
      oldBackupPath
    );

    await stage('backups_verified', {
      configBackupPath,
      registryBackupPath,
      oldInstallBackupPath: oldBackupPath,
      oldInstallInventorySha256: oldInstallBackup.inventorySha256,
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

    const nextRegistry = original.buildUpdatedRegistry(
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

      if (disconnectAttempted) {
        await reconnectTarget({
          serverName,
          transactionId: txId,
          rollback: true,
        });

        const rollbackHealth = await healthCheck({
          serverName,
          configPath: config,
          registryPath: registry,
          targetInstallDir: null,
          rollback: true,
        });

        if (!rollbackHealth || rollbackHealth.ok !== true) {
          throw new Error(
            `ROLLBACK_HEALTH_FAILED: ${rollbackHealth?.detail || 'unknown'}`
          );
        }

        rollback.steps.push('old_target_reconnected_and_verified');
      }

      rollback.ok = true;
      rollback.finishedAt = nowIso();
    } catch (rollbackError) {
      rollback.errors.push(
        String(rollbackError?.message || rollbackError)
      );
      if (rollbackError?.committed === true || rollbackError?.journalCommitUncertain === true || rollbackError?.recoveryRequired === true) {
        rollback.commitUncertain = rollbackError?.journalCommitUncertain === true;
        rollback.committedError = rollbackError?.committed === true;
        rollback.recoveryRequired = true;
        rollback.errorCode = rollbackError?.code || null;
      }
      rollback.finishedAt = nowIso();
    }

    journal.rollback = rollback;
    journal.status = rollback.ok
      ? 'rolled_back'
      : 'needs_manual_recovery';
    journal.stage = rollback.ok
      ? 'rolled_back'
      : 'manual_recovery_required';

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
