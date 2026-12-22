'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const HOME = os.homedir();
const PROTECTED = [
  path.join(HOME, '.local/share/opencode/mcp-servers'),
  path.join(HOME, '.config/opencode/opencode.json'),
  path.join(HOME, '.local/share/opencode/mcp-registry.json'),
  path.join(HOME, '.local/share/opencode/mcp-data/memory.jsonl'),
].map(p => path.resolve(p));

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function overlaps(a, b) {
  const rel = path.relative(a, b);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

async function canonicalPath(input) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new Error('Path must be a non-empty string');
  }

  let current = path.resolve(input);
  const suffix = [];

  while (true) {
    try {
      const real = await fsp.realpath(current);
      return path.resolve(real, ...suffix.reverse());
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(current);
      if (parent === current) throw new Error(`Cannot resolve path: ${input}`);
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

async function assertOutsideProduction(label, input) {
  const candidate = await canonicalPath(input);

  for (const protectedPath of PROTECTED) {
    const protectedCanonical = await canonicalPath(protectedPath);
    if (overlaps(candidate, protectedCanonical) || overlaps(protectedCanonical, candidate)) {
      throw new Error(`PRODUCTION_PATH_REFUSED (${label}): ${candidate}`);
    }
  }

  return candidate;
}

async function assertSafeFixturePaths(options = {}) {
  const fields = [
    'configPath',
    'registryPath',
    'backupRoot',
    'transactionRoot',
    'targetInstallDir',
    'lockRoot',
  ];

  const resolved = {};
  for (const field of fields) {
    if (!options[field]) throw new Error(`Missing fixture path: ${field}`);
    resolved[field] = await assertOutsideProduction(field, options[field]);
  }

  if (overlaps(resolved.backupRoot, resolved.transactionRoot) ||
      overlaps(resolved.transactionRoot, resolved.backupRoot)) {
    throw new Error('backupRoot and transactionRoot must be separate');
  }

  return resolved;
}

async function inventoryTree(root) {
  const base = await fsp.realpath(root);
  const entries = [];

  async function walk(dir, rel) {
    const children = await fsp.readdir(dir, { withFileTypes: true });
    children.sort((a, b) => a.name.localeCompare(b.name));

    for (const child of children) {
      const abs = path.join(dir, child.name);
      const childRel = rel ? `${rel}/${child.name}` : child.name;
      const st = await fsp.lstat(abs);

      if (st.isSymbolicLink()) {
        // Allow npm .bin symlinks only (convenience binaries); they are not MCP entrypoints.
        const parts = childRel.split('/');
        const isBin = parts.length >= 3 && parts[parts.length-2] === '.bin' && parts.includes('node_modules');
        if (!isBin) throw new Error(`Symlink refused: ${childRel}`);
        // skip .bin symlink from inventory (not needed for runtime)
        continue;
      }

      if (st.isDirectory()) {
        entries.push({ path: childRel, type: 'directory', mode: st.mode & 0o777 });
        await walk(abs, childRel);
      } else if (st.isFile()) {
        const data = await fsp.readFile(abs);
        entries.push({
          path: childRel,
          type: 'file',
          size: data.length,
          mode: st.mode & 0o777,
          sha256: sha256(data),
        });
      } else {
        throw new Error(`Unsupported filesystem entry: ${childRel}`);
      }
    }
  }

  await walk(base, '');
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

async function copyTreeVerified(sourceDir, destinationDir) {
  const source = await fsp.realpath(sourceDir);
  const destination = path.resolve(destinationDir);

  if (overlaps(source, destination) || overlaps(destination, source)) {
    throw new Error('Source and destination must not overlap');
  }

  const sourceStat = await fsp.stat(source);
  if (!sourceStat.isDirectory()) throw new Error('Source is not a directory');

  try {
    await fsp.lstat(destination);
    throw new Error(`Destination already exists; refusing overwrite: ${destination}`);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  // Inventory includes per-file SHA-256, size, path and mode.
  const before = await inventoryTree(source);
  await fsp.mkdir(destination, { recursive: false, mode: 0o700 });

  try {
    async function copyEntries(src, dst) {
      const children = await fsp.readdir(src, { withFileTypes: true });
      children.sort((a, b) => a.name.localeCompare(b.name));

      for (const child of children) {
        const from = path.join(src, child.name);
        const to = path.join(dst, child.name);
        const st = await fsp.lstat(from);

        if (st.isSymbolicLink()) {
          const relParts = from.split(path.sep);
          const isBin = relParts.length >= 2 && relParts[relParts.length-2] === '.bin' && relParts.includes('node_modules');
          if (!isBin) throw new Error(`Symlink refused during copy: ${from}`);
          // skip npm .bin convenience symlink
          continue;
        }

        if (st.isDirectory()) {
          await fsp.mkdir(to, { mode: st.mode & 0o777 });
          await copyEntries(from, to);
          await fsp.chmod(to, st.mode & 0o777);
        } else if (st.isFile()) {
          await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
          await fsp.chmod(to, st.mode & 0o777);
        } else {
          throw new Error(`Unsupported filesystem entry: ${from}`);
        }
      }
    }

    await copyEntries(source, destination);

    // Re-inventory source after copy to detect concurrent changes.
    const after = await inventoryTree(source);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      throw new Error('SOURCE_CHANGED_DURING_COPY: source inventory changed');
    }

    const copied = await inventoryTree(destination);
    if (JSON.stringify(before) !== JSON.stringify(copied)) {
      throw new Error('BACKUP_VERIFICATION_FAILED: destination inventory mismatch');
    }

    return {
      ok: true,
      source,
      destination,
      fileCount: copied.filter(x => x.type === 'file').length,
      directoryCount: copied.filter(x => x.type === 'directory').length,
      inventorySha256: sha256(JSON.stringify(copied)),
      sourceStable: true,
      inventory: copied,
    };
  } catch (err) {
    // Preserve partial destination as forensic evidence.
    err.partialDestination = destination;
    throw err;
  }
}

async function acquireExclusiveLock(lockRoot, serverName, operationId) {
  if (!serverName || !operationId) {
    throw new Error('serverName and operationId required');
  }

  const root = await assertOutsideProduction('lockRoot', lockRoot);
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  await fsp.chmod(root, 0o700);

  const safeName = String(serverName).replace(/[^a-zA-Z0-9._-]/g, '-');
  const lockPath = path.join(root, `${safeName}.lock`);

  // Keep the lock inode permanently. Unlinking it can split contenders
  // across different inodes and invalidate the lock protocol.
  try {
    const handle = await fsp.open(lockPath, 'wx', 0o600);
    await handle.close();
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;

    const st = await fsp.lstat(lockPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error('LOCK_PATH_UNSAFE: lock path is not a regular file');
    }
  }

  const child = spawn(
    'flock',
    [
      '-n',
      '-o',
      lockPath,
      'sh',
      '-c',
      'printf "LOCK_READY\\n"; IFS= read -r _ || :',
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    }
  );

  let stdout = '';
  let stderr = '';
  let exitInfo = null;
  let released = false;

  child.stderr.on('data', chunk => {
    stderr += chunk.toString();
  });

  child.once('exit', (code, signal) => {
    exitInfo = { code, signal };
  });

  function waitForExit() {
    if (exitInfo) return Promise.resolve(exitInfo);
    return new Promise(resolve => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
  }

  try {
    await new Promise((resolve, reject) => {
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGTERM');
        reject(new Error('LOCK_ACQUIRE_TIMEOUT'));
      }, 5000);

      function finish(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      }

      child.stdout.on('data', chunk => {
        stdout += chunk.toString();
        if (stdout.includes('LOCK_READY')) finish();
      });

      child.once('error', err => finish(err));

      child.once('exit', code => {
        if (code === 1) {
          const err = new Error(
            `LOCKED: ${serverName}; another process owns the kernel lock`
          );
          err.code = 'LOCKED';
          finish(err);
        } else {
          finish(new Error(
            `LOCK_PROCESS_EXITED: code=${code}; stderr=${stderr}`
          ));
        }
      });
    });
  } catch (err) {
    child.stdin.end();
    if (!exitInfo) child.kill('SIGTERM');
    throw err;
  }

  return {
    lockPath,
    pid: child.pid,

    async release() {
      if (released) {
        return { released: false, reason: 'already_released' };
      }

      // Closing stdin makes the lock-holder shell exit. flock then exits
      // and the kernel releases the advisory lock.
      child.stdin.end();
      const result = await waitForExit();

      released = true;
      if (result.code !== 0 && result.signal !== 'SIGTERM') {
        throw new Error(
          `LOCK_RELEASE_UNCONFIRMED: code=${result.code}; signal=${result.signal}`
        );
      }

      return { released: true, kernelLock: true };
    },
  };
}

async function inspectTransactionJournal(journalPath) {
  const raw = await fsp.readFile(journalPath, 'utf8');
  const journal = JSON.parse(raw);
  const terminal = ['completed', 'rolled_back'].includes(journal.status);

  return {
    ok: true,
    transactionId: journal.transactionId || null,
    status: journal.status || 'unknown',
    stage: journal.stage || 'unknown',
    recoveryDecision: terminal ? 'terminal_no_action' : 'manual_review_required',
    automaticMutation: false,
  };
}

module.exports = {
  assertSafeFixturePaths,
  assertOutsideProduction,
  inventoryTree,
  copyTreeVerified,
  acquireExclusiveLock,
  inspectTransactionJournal,
};
