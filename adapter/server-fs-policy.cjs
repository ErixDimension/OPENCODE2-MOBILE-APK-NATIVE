'use strict';

/*
 * Kebijakan isolasi root sistem berkas untuk Work Explorer.
 * Ditapkan di lapisan proxy server.cjs (defense-in-depth) sebelum request
 * diteruskan ke backend opencode2. Mode strict hanya berlaku untuk klien
 * Web Explorer yang melalui proxy ini; OpenCode TUI/legacy yang langsung
 * mengecall backend tidak melalui berkas ini dan tidak diubah perilakunya.
 *
 * Root yang diizinkan (kanonical, fail-closed):
 *   - Termux Home
 *   - Shared Storage (/storage/emulated/0)
 *   - Ubuntu PRoot
 *
 * Alias Home storage/* (shared, downloads, dcim, dll.) disamarkan melalui
 * realpath ke root Shared. external-0 dan media-0 blokir. Android/data dan
 * Android/obb diblokir.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT_DEFS = [
  { id: 'home', path: '/data/data/com.termux/files/home' },
  { id: 'shared', path: '/storage/emulated/0' },
  {
    id: 'ubuntu-proot',
    path: '/data/data/com.termux/files/usr/var/lib/proot-distro/containers/ubuntu/rootfs',
  },
];

const HOME = process.env.HOME || '/data/data/com.termux/files/home';

let roots = null;

function canonRoot(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function ensureRoots() {
  if (roots) return roots;
  const out = [];
  for (const def of ROOT_DEFS) {
    const real = canonRoot(def.path);
    if (real) out.push({ id: def.id, path: def.path, real: real });
  }
  roots = out;
  return roots;
}

function containsRoot(rootReal, targetReal) {
  return targetReal === rootReal || targetReal.startsWith(rootReal + path.sep);
}

function findRoot(targetReal) {
  for (const r of ensureRoots()) {
    if (containsRoot(r.real, targetReal)) return r;
  }
  return null;
}

const BLOCKED_SHARED_PREFIXES = [
  '/storage/emulated/0/Android/data',
  '/storage/emulated/0/Android/obb',
  '/storage/emulated/0/Android/media',
]
  .map((p) => canonRoot(p) || p)
  .filter((p, i, arr) => arr.indexOf(p) === i);

function isBlockedShared(targetReal) {
  for (const b of BLOCKED_SHARED_PREFIXES) {
    if (targetReal === b || targetReal.startsWith(b + path.sep)) return true;
  }
  return false;
}

function hasBadChar(s) {
  return /[\u0000-\u001f\u007f]/.test(s);
}

function resolveAlias(raw) {
  let p = raw;
  const m = p.match(/^~\/storage\/(.*)$/);
  if (m) p = '/storage/emulated/0/' + m[1];
  if (p === '/sdcard' || p === '/mnt/sdcard' || p === '/storage/self/primary') {
    p = '/storage/emulated/0';
  }
  if (p.startsWith('/storage/self/primary/')) {
    p = '/storage/emulated/0/' + p.slice('/storage/self/primary/'.length);
  }
  return p;
}

function parseSingleParam(params, name) {
  const vals = params.getAll(name);
  if (vals.length === 0) return { ok: false, reason: `parameter ${name} wajib ada` };
  if (vals.length > 1) return { ok: false, reason: `parameter ${name} duplikat` };
  return { ok: true, value: vals[0] };
}

function validateTarget(locReal, root, pathArg) {
  if (pathArg == null || pathArg === '' || pathArg === '.') {
    return { ok: true, root, real: locReal };
  }
  if (hasBadChar(pathArg)) return { ok: false, reason: 'path mengandung karakter tidak valid' };
  if (pathArg.startsWith('/') || pathArg.includes('\\')) {
    return { ok: false, reason: 'path harus relatif dan tidak boleh mengandung backslash' };
  }
  const segments = pathArg.split('/').filter((seg) => seg !== '' && seg !== '.');
  if (segments.some((seg) => seg === '..')) {
    return { ok: false, reason: 'traversal .. tidak diizinkan' };
  }
  if (segments.some(hasBadChar)) {
    return { ok: false, reason: 'segment path tidak valid' };
  }
  const resolved = path.resolve(locReal, pathArg);
  let real;
  try {
    real = fs.realpathSync(resolved);
  } catch {
    return { ok: false, reason: 'target tidak dapat dikanonisasikan' };
  }
  const effRoot = findRoot(real);
  if (!effRoot) return { ok: false, reason: 'target berada di luar root yang diizinkan' };
  if (isBlockedShared(real)) return { ok: false, reason: 'target pada direktori aplikasi pribadi Android' };
  return { ok: true, root: effRoot, real: real };
}

function evaluateFsPolicy(pathname, search) {
  if (!pathname.startsWith('/api/fs/') && !pathname.startsWith('/api/find')) {
    return { blocked: false };
  }

  // Endpoint penemuan default Home root tidak memerlukan location[directory]:
  // hanya mengembalikan root Home yang dikonfigurasi, tidak menerima path bebas.
  if (pathname === '/api/fs/default-location') {
    return { blocked: false };
  }

  const params = new URLSearchParams(search || '');
  const loc = parseSingleParam(params, 'location[directory]');
  if (!loc.ok) return { blocked: true, reason: loc.reason, status: 400 };
  if (hasBadChar(loc.value)) return { blocked: true, reason: 'location[directory] tidak valid', status: 400 };

  const locationRaw = resolveAlias(loc.value);
  let locReal;
  try {
    locReal = fs.realpathSync(locationRaw);
  } catch {
    return { blocked: true, reason: 'location tidak ditemukan atau tidak dapat dikanonisasikan', status: 400 };
  }
  const locRoot = findRoot(locReal);
  if (!locRoot) {
    return { blocked: true, reason: 'location di luar root yang diizinkan', status: 403 };
  }
  if (isBlockedShared(locReal)) {
    return { blocked: true, reason: 'location pada direktori aplikasi pribadi Android', status: 403 };
  }

  let pathArg = null;
  if (pathname.startsWith('/api/fs/read/')) {
    pathArg = pathname.slice('/api/fs/read/'.length) || '.';
  } else {
    const pvals = params.getAll('path');
    if (pvals.length > 1) return { blocked: true, reason: 'path duplikat', status: 400 };
    pathArg = pvals.length === 1 ? pvals[0] : null;
  }

  const target = validateTarget(locReal, locRoot, pathArg);
  if (!target.ok) return { blocked: true, reason: target.reason, status: 403 };

  return {
    blocked: false,
    root: target.root.id,
    locationReal: locReal,
    targetReal: target.real,
  };
}

module.exports = { evaluateFsPolicy };
