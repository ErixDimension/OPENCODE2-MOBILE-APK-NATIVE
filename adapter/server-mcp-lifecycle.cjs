'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const semver = require('semver');

const HOME = os.homedir();

function nowIso() { return new Date().toISOString(); }
function isObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

class LifecycleError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'LifecycleError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function redact(text) {
  return String(text)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***')
    .replace(/((?:token|secret|password|api[_-]?key|authorization|cookie|client_secret)\s*[:=]\s*)([^\s,;]+)/gi, '$1***');
}

async function fetchJson(url, { timeoutMs = 15000, headers = {} } = {}) {
  return await new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'opencode-mcp-lifecycle/1.0', ...headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; if (body.length > 5 * 1024 * 1024) { req.destroy(new Error('response too large')); } });
      res.on('end', () => {
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) {
          return reject(new LifecycleError('HTTP_ERROR', `HTTP ${status} for ${url}`, { status, url }));
        }
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new LifecycleError('INVALID_JSON', `Invalid JSON from ${url}`, { url })); }
      });
    });
    req.on('error', (e) => reject(new LifecycleError('NETWORK_ERROR', redact(e.message), { url })));
    req.setTimeout(timeoutMs, () => { req.destroy(new LifecycleError('TIMEOUT', `Timeout after ${timeoutMs}ms for ${url}`, { url })); });
  });
}

function normalizeNpmName(name) {
  if (typeof name !== 'string' || !name.trim()) throw new LifecycleError('INVALID_PACKAGE', 'npm package name missing');
  return name.trim();
}

function pickLatestNpmVersion(meta, options = {}) {
  const distTags = isObject(meta['dist-tags']) ? meta['dist-tags'] : {};
  const versions = isObject(meta.versions) ? Object.keys(meta.versions) : [];
  const includePrerelease = !!options.includePrerelease;
  if (typeof distTags.latest === 'string' && semver.valid(distTags.latest)) return distTags.latest;
  const valid = versions.filter(v => semver.valid(v) && (includePrerelease || !semver.prerelease(v)));
  valid.sort(semver.rcompare);
  if (valid[0]) return valid[0];
  return null;
}

async function collectLocalNpmEvidence(entry) {
  const evidence = { checked: false, installDir: entry?.installDir || null, entrypoint: entry?.entrypoint || null, entrypointExists: false, distExists: false, depsResolved: null, missingDeps: [], lockNativeIssues: [], lockInstallHookPackages: [] };
  try {
    const installDir = entry?.installDir;
    const pkgName = entry?.packageName;
    if (!installDir || !pkgName) return evidence;
    evidence.checked = true;
    const pkgDir = path.join(installDir, 'node_modules', ...String(pkgName).split('/'));
    const distIndex = path.join(pkgDir, 'dist', 'index.js');
    evidence.distExists = fs.existsSync(distIndex);
    // resolve entrypoint
    let ep = entry?.entrypoint || null;
    if (!ep) {
      try { const p = JSON.parse(await fsp.readFile(path.join(pkgDir, 'package.json'), 'utf8')); const bin = p && p.bin; if (typeof bin === 'string') ep = path.resolve(pkgDir, bin); else if (bin && typeof bin === 'object') { const v = Object.values(bin)[0]; if (typeof v === 'string') ep = path.resolve(pkgDir, v); } } catch {}
    }
    if (ep) { evidence.entrypoint = ep; evidence.entrypointExists = fs.existsSync(ep); }
    else { evidence.entrypointExists = evidence.distExists; evidence.entrypoint = evidence.distExists ? distIndex : null; }
    // deps
    try {
      const p = JSON.parse(await fsp.readFile(path.join(pkgDir, 'package.json'), 'utf8'));
      const deps = Object.keys((p && p.dependencies) || {});
      const missing = [];
      for (const d of deps) {
        const a = path.join(installDir, 'node_modules', ...String(d).split('/'), 'package.json');
        const b = path.join(pkgDir, 'node_modules', ...String(d).split('/'), 'package.json');
        if (!fs.existsSync(a) && !fs.existsSync(b)) missing.push(d);
      }
      evidence.depsResolved = missing.length === 0;
      evidence.missingDeps = missing;
    } catch (e) {
      evidence.depsResolved = null;
    }
    // lock native/install hooks
    try {
      const lock = JSON.parse(await fsp.readFile(path.join(installDir, 'package-lock.json'), 'utf8'));
      for (const [k, v] of Object.entries((lock && lock.packages) || {})) {
        if (!v || typeof v !== 'object') continue;
        const scripts = isObject(v.scripts) ? v.scripts : {};
        const installHooks = ['preinstall','install','postinstall'].filter(s => typeof scripts[s] === 'string' && scripts[s].trim());
        if (installHooks.length) evidence.lockInstallHookPackages.push({ package: k || '(root)', scripts: installHooks });
        if (v.gypfile || v.hasInstallScript || v.binary) evidence.lockNativeIssues.push({ package: k || '(root)', gypfile: !!v.gypfile, hasInstallScript: !!v.hasInstallScript, binary: !!v.binary });
      }
    } catch {}
  } catch {}
  return evidence;
}

function detectNpmRuntimeIssues(pkgVersionMeta, runtimeContext = {}) {
  const issues = [];
  const engines = isObject(pkgVersionMeta.engines) ? pkgVersionMeta.engines : {};
  if (typeof engines.node === 'string' && engines.node.trim()) {
    const required = engines.node.trim();
    const current = runtimeContext.nodeVersion || process.version;
    if (semver.valid(semver.coerce(current)) && semver.validRange(required)) {
      if (!semver.satisfies(semver.coerce(current), required, { includePrerelease: true })) {
        issues.push({ type: 'node_engine', message: `Node ${current} does not satisfy engines.node ${required}`, required, current });
      }
    } else {
      issues.push({ type: 'node_engine_unverifiable', message: `Cannot verify engines.node ${required} against ${current}`, required, current });
    }
  }
  if (typeof pkgVersionMeta.os === 'string' || Array.isArray(pkgVersionMeta.os)) {
    issues.push({ type: 'os_field_present', message: 'Package declares os field; compatibility requires review', value: pkgVersionMeta.os });
  }
  if (typeof pkgVersionMeta.cpu === 'string' || Array.isArray(pkgVersionMeta.cpu)) {
    issues.push({ type: 'cpu_field_present', message: 'Package declares cpu field; compatibility requires review', value: pkgVersionMeta.cpu });
  }
  if (pkgVersionMeta.deprecated) {
    issues.push({ type: 'deprecated', message: `Package version deprecated: ${String(pkgVersionMeta.deprecated).slice(0,200)}` });
  }
  const scripts = isObject(pkgVersionMeta.scripts) ? pkgVersionMeta.scripts : {};
  const installHooks = ['preinstall','install','postinstall'].filter(k => typeof scripts[k] === 'string' && scripts[k].trim());
  const buildScripts = ['prepare','prepublish','prepublishOnly','build'].filter(k => typeof scripts[k] === 'string' && scripts[k].trim());
  if (installHooks.length) {
    issues.push({ type: 'install_hooks', message: `Install lifecycle hooks present (may be skipped by --ignore-scripts policy): ${installHooks.join(', ')}`, scripts: installHooks });
  }
  if (buildScripts.length) {
    // Build-from-source scripts in package metadata do NOT by themselves mean runtime incompatibility.
    // Published npm packages commonly ship prebuilt dist; actual runtime/install evidence must decide.
    issues.push({ type: 'build_scripts_present', severity: 'info', message: `Build-from-source scripts present in metadata (not install hooks): ${buildScripts.join(', ')}`, scripts: buildScripts });
  }
  return issues;
}

function compareVersions(a, b) {
  const va = semver.valid(a);
  const vb = semver.valid(b);
  if (!va || !vb) return null;
  if (semver.eq(va, vb)) return 0;
  return semver.lt(va, vb) ? -1 : 1;
}

function makeCheckResult(base) {
  return {
    at: nowIso(),
    source: base.source || null,
    installedVersion: base.installedVersion || null,
    latestVersion: base.latestVersion || null,
    targetVersion: base.targetVersion || null,
    result: base.result || 'check_failed',
    updateStatus: base.updateStatus || 'check_failed',
    message: base.message || null,
    compatibility: base.compatibility || null,
    metadata: base.metadata || null,
  };
}

function createNpmAdapter(options = {}) {
  const fetch = options.fetchJson || fetchJson;
  const nodeVersion = options.nodeVersion || process.version;
  return {
    type: 'npm',
    async identifyInstallation(entry) {
      return {
        sourceType: 'npm',
        packageName: entry.packageName || null,
        installDir: entry.installDir || null,
        entrypoint: entry.entrypoint || null,
        installedVersion: entry.installedVersion || null,
        ok: !!entry.packageName,
      };
    },
    async getInstalledVersion(entry) {
      if (entry.installedVersion) return { version: entry.installedVersion, source: 'registry' };
      if (entry.installDir && entry.packageName) {
        const pkgPath = path.join(entry.installDir, 'node_modules', ...String(entry.packageName).split('/'), 'package.json');
        try {
          const pkg = JSON.parse(await fsp.readFile(pkgPath, 'utf8'));
          if (pkg && typeof pkg.version === 'string') return { version: pkg.version, source: 'package.json' };
        } catch {}
      }
      return { version: null, source: null };
    },
    async checkLatestVersion(entry, ctx = {}) {
      const name = normalizeNpmName(entry.packageName);
      const installed = (await this.getInstalledVersion(entry)).version || entry.installedVersion || null;
      const encoded = name.startsWith('@') ? `@${name.slice(1).replace('/', '%2F')}` : encodeURIComponent(name);
      const metaUrl = `https://registry.npmjs.org/${encoded}`;
      const meta = await fetch(metaUrl, { timeoutMs: ctx.timeoutMs || 15000 });
      const latest = pickLatestNpmVersion(meta, { includePrerelease: !!ctx.includePrerelease });
      const latestMeta = latest && isObject(meta.versions) ? meta.versions[latest] : null;
      const cmp = installed && latest ? compareVersions(installed, latest) : null;
      let result = 'check_failed';
      let updateStatus = 'check_failed';
      if (!latest) {
        result = 'check_failed'; updateStatus = 'check_failed';
      } else if (!installed || cmp === null) {
        result = 'needs_review'; updateStatus = 'needs_review';
      } else if (cmp >= 0) {
        result = 'up_to_date'; updateStatus = 'up_to_date';
      } else {
        result = 'update_available'; updateStatus = 'update_available';
      }
      return makeCheckResult({
        source: metaUrl,
        installedVersion: installed,
        latestVersion: latest,
        targetVersion: latest,
        result,
        updateStatus,
        message: result === 'needs_review' ? 'Installed version missing/invalid; cannot compare safely' : null,
        metadata: {
          distTags: isObject(meta['dist-tags']) ? meta['dist-tags'] : {},
          latestPublishedTime: isObject(meta.time) && latest ? meta.time[latest] || null : null,
          latestHasIntegrity: !!(latestMeta?.dist?.integrity || latestMeta?.dist?.shasum),
        },
      });
    },
    async inspectTarget(entry, targetVersion, ctx = {}) {
      const name = normalizeNpmName(entry.packageName);
      const encoded = name.startsWith('@') ? `@${name.slice(1).replace('/', '%2F')}` : encodeURIComponent(name);
      const metaUrl = `https://registry.npmjs.org/${encoded}`;
      const meta = await fetch(metaUrl, { timeoutMs: ctx.timeoutMs || 15000 });
      const version = targetVersion || pickLatestNpmVersion(meta);
      const verMeta = version && isObject(meta.versions) ? meta.versions[version] : null;
      if (!verMeta) throw new LifecycleError('VERSION_NOT_FOUND', `npm version not found: ${name}@${version || '(latest)'}`, { packageName: name, version });
      return {
        sourceType: 'npm',
        packageName: name,
        version,
        source: metaUrl,
        engines: verMeta.engines || null,
        deprecated: verMeta.deprecated || null,
        scripts: verMeta.scripts || null,
        hasDistIntegrity: !!(verMeta.dist?.integrity || verMeta.dist?.shasum),
        dist: verMeta.dist ? { tarball: verMeta.dist.tarball || null, integrity: verMeta.dist.integrity || null, shasum: verMeta.dist.shasum || null } : null,
        dependencies: verMeta.dependencies || {},
        peerDependencies: verMeta.peerDependencies || {},
      };
    },
    async validateCompatibility(entry, targetInfo, ctx = {}) {
      const issues = detectNpmRuntimeIssues(targetInfo, { nodeVersion });
      const local = ctx.localEvidence || null;
      // local evidence (read-only): if we can confirm installed artifact is runnable, do not force needs_review for metadata-only build scripts.
      if (local && local.checked) {
        if (local.entrypointExists === false) issues.push({ type: 'entrypoint_missing', message: `Installed entrypoint missing: ${local.entrypoint || '(unknown)'}` });
        if (local.distExists === false) issues.push({ type: 'dist_missing', message: 'Installed dist/index.js missing' });
        if (local.depsResolved === false) issues.push({ type: 'deps_missing', message: `Missing production dependencies: ${(local.missingDeps || []).join(', ')}` });
        if (Array.isArray(local.lockInstallHookPackages) && local.lockInstallHookPackages.length) issues.push({ type: 'install_hooks_lock', message: `Install hooks found in lock packages: ${local.lockInstallHookPackages.map(x=>x.package).join(', ')}`, packages: local.lockInstallHookPackages });
        if (Array.isArray(local.lockNativeIssues) && local.lockNativeIssues.length) issues.push({ type: 'native_build_risk', message: `Native/build indicators in lock packages: ${local.lockNativeIssues.map(x=>x.package).join(', ')}`, packages: local.lockNativeIssues });
      }
      let status = 'compatible';
      if (issues.some(i => i.type === 'node_engine' || i.type === 'python_version')) status = 'incompatible';
      else if (issues.some(i => ['entrypoint_missing','dist_missing','deps_missing','install_hooks','install_hooks_lock','native_build_risk'].includes(i.type))) status = 'needs_review';
      else if (issues.some(i => ['os_field_present','cpu_field_present','node_engine_unverifiable','deprecated'].includes(i.type))) status = 'needs_review';
      // build_scripts_present is informational only; does not force needs_review by itself.
      // If local evidence confirms entrypoint+deps and no hooks/native issues, keep compatible.
      if (local && local.checked && local.entrypointExists && local.depsResolved !== false && !issues.some(i => ['entrypoint_missing','dist_missing','deps_missing','node_engine','python_version','install_hooks','install_hooks_lock','native_build_risk','os_field_present','cpu_field_present','node_engine_unverifiable','deprecated'].includes(i.type))) {
        status = 'compatible';
      }
      const reason = status === 'compatible'
        ? (local && local.checked
            ? 'Compatible: entrypoint exists, production deps resolved, no install hooks/native build indicators in lock, node engine/platform checks passed. Build scripts (prepare/build) if present are source-build metadata only.'
            : 'Compatible by metadata checks (node engine/platform/hooks). Build scripts (prepare/build) if present are source-build metadata only.')
        : (issues.map(i => i.message).filter(Boolean).join('; ') || status);
      return { status, issues, reason, evidence: local ? { local } : undefined };
    },
  };
}

function pickLatestPypiVersion(meta) {
  const info = isObject(meta.info) ? meta.info : {};
  if (typeof info.version === 'string' && info.version.trim()) return info.version.trim();
  const releases = isObject(meta.releases) ? Object.keys(meta.releases) : [];
  const valid = releases.filter(v => semver.valid(semver.coerce(v)));
  valid.sort((a,b)=>semver.rcompare(semver.coerce(a), semver.coerce(b)));
  return valid[0] || releases[releases.length-1] || null;
}

function detectPypiCompatibility(meta, runtimeContext = {}) {
  const issues = [];
  const info = isObject(meta.info) ? meta.info : {};
  const requiresPython = typeof info.requires_python === 'string' ? info.requires_python : null;
  if (requiresPython) {
    // simple marker check: cannot fully evaluate PEP 440 markers with semver; mark needs_review if not obviously satisfiable
    const py = runtimeContext.pythonVersion || null;
    if (!py) {
      issues.push({ type: 'python_version_unverifiable', message: `requires_python ${requiresPython} but runtime Python version unknown`, required: requiresPython });
    } else {
      // best-effort: extract >=X.Y
      const m = requiresPython.match(/>=\s*(\d+)\.(\d+)/);
      if (m) {
        const req = [Number(m[1]), Number(m[2])];
        const cur = py.split('.').map(Number);
        if (cur[0] < req[0] || (cur[0] === req[0] && (cur[1]||0) < req[1])) {
          issues.push({ type: 'python_version', message: `Python ${py} does not satisfy requires_python ${requiresPython}`, required: requiresPython, current: py });
        }
      } else {
        issues.push({ type: 'python_version_unverifiable', message: `requires_python ${requiresPython} needs manual review`, required: requiresPython, current: py });
      }
    }
  }
  const urls = Array.isArray(meta.urls) ? meta.urls : [];
  const releases = isObject(meta.releases) ? meta.releases : {};
  const version = info.version;
  const files = urls.length ? urls : (version && Array.isArray(releases[version]) ? releases[version] : []);
  const wheels = files.filter(f => isObject(f) && typeof f.filename === 'string' && f.filename.endsWith('.whl'));
  const sdists = files.filter(f => isObject(f) && typeof f.filename === 'string' && (f.filename.endsWith('.tar.gz') || f.filename.endsWith('.zip')));
  if (files.length > 0 && wheels.length === 0 && sdists.length > 0) {
    issues.push({ type: 'no_wheel', message: 'No wheel found for target version; source build may be required (needs review on Termux)' });
  }
  if (files.length === 0) {
    issues.push({ type: 'no_files', message: 'No distribution files metadata found for target version' });
  }
  // Termux android heuristic: pure python wheels ok; manylinux/platform-specific may be incompatible
  const arch = runtimeContext.arch || process.arch;
  const platform = runtimeContext.platform || process.platform;
  if (wheels.length > 0) {
    const pure = wheels.some(f => /-py3-none-any\.whl$/.test(f.filename) || /-py2\.py3-none-any\.whl$/.test(f.filename));
    const platformSpecific = wheels.filter(f => !(/-none-any\.whl$/.test(f.filename)));
    if (!pure && platformSpecific.length > 0) {
      issues.push({ type: 'platform_wheel_review', message: `Only platform-specific wheels found (${platformSpecific.slice(0,3).map(f=>f.filename).join(', ')}); verify Termux/Android ${platform}/${arch} compatibility`, files: platformSpecific.slice(0,5).map(f=>f.filename) });
    }
  }
  let status = 'compatible';
  if (issues.some(i => i.type === 'python_version')) status = 'incompatible';
  else if (issues.length > 0) status = 'needs_review';
  return { status, issues, requiresPython, wheels: wheels.map(f=>f.filename).slice(0,10), sdists: sdists.map(f=>f.filename).slice(0,10) };
}

function createPypiAdapter(options = {}) {
  const fetch = options.fetchJson || fetchJson;
  return {
    type: 'pypi',
    async identifyInstallation(entry) {
      return { sourceType:'pypi', packageName: entry.packageName || null, installedVersion: entry.installedVersion || null, ok: !!entry.packageName };
    },
    async getInstalledVersion(entry) {
      return { version: entry.installedVersion || null, source: entry.installedVersion ? 'registry' : null };
    },
    async checkLatestVersion(entry, ctx = {}) {
      const name = entry.packageName;
      if (!name) throw new LifecycleError('INVALID_PACKAGE', 'PyPI package name missing');
      const url = `https://pypi.org/pypi/${encodeURIComponent(name)}/json`;
      const meta = await fetch(url, { timeoutMs: ctx.timeoutMs || 15000 });
      const latest = pickLatestPypiVersion(meta);
      const installed = entry.installedVersion || null;
      const cmp = (installed && latest && semver.valid(semver.coerce(installed)) && semver.valid(semver.coerce(latest))) ? compareVersions(semver.coerce(installed), semver.coerce(latest)) : null;
      let result='check_failed', updateStatus='check_failed', message=null;
      if (!latest) { result='check_failed'; updateStatus='check_failed'; message='Latest version not found'; }
      else if (!installed || cmp===null) { result='needs_review'; updateStatus='needs_review'; message='Installed version missing/invalid for semver compare'; }
      else if (cmp>=0) { result='up_to_date'; updateStatus='up_to_date'; }
      else { result='update_available'; updateStatus='update_available'; }
      return makeCheckResult({ source:url, installedVersion: installed, latestVersion: latest, targetVersion: latest, result, updateStatus, message, metadata:{ requiresPython: meta.info?.requires_python || null } });
    },
    async inspectTarget(entry, targetVersion, ctx = {}) {
      const name = entry.packageName;
      if (!name) throw new LifecycleError('INVALID_PACKAGE', 'PyPI package name missing');
      const version = targetVersion || (await this.checkLatestVersion(entry, ctx)).latestVersion;
      const url = `https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`;
      const meta = await fetch(url, { timeoutMs: ctx.timeoutMs || 15000 });
      return { sourceType:'pypi', packageName:name, version, source:url, info: meta.info || null, urls: meta.urls || [], requiresPython: meta.info?.requires_python || null };
    },
    async validateCompatibility(entry, targetInfo, ctx = {}) {
      // targetInfo may be inspectTarget result; build meta-like shape
      const meta = { info: { requires_python: targetInfo.requiresPython || targetInfo.info?.requires_python || null, version: targetInfo.version }, urls: targetInfo.urls || [] };
      return detectPypiCompatibility(meta, { pythonVersion: ctx.pythonVersion || options.pythonVersion || null, platform: ctx.platform || process.platform, arch: ctx.arch || process.arch });
    },
  };
}

async function readGitHead(repoDir) {
  try {
    const gitDir = path.join(repoDir, '.git');
    const head = await fsp.readFile(path.join(gitDir, 'HEAD'), 'utf8');
    const m = head.trim().match(/^ref:\s+(.+)$/);
    if (m) {
      const refPath = path.join(gitDir, m[1].trim());
      try {
        const sha = (await fsp.readFile(refPath, 'utf8')).trim();
        if (/^[0-9a-f]{40}$/i.test(sha)) return { ref: m[1].trim(), commit: sha };
      } catch {}
      // packed-refs
      try {
        const packed = await fsp.readFile(path.join(gitDir, 'packed-refs'), 'utf8');
        for (const line of packed.split('\n')) {
          const mm = line.match(/^([0-9a-f]{40})\s+(.+)$/);
          if (mm && mm[2].trim() === m[1].trim()) return { ref: m[1].trim(), commit: mm[1] };
        }
      } catch {}
      return { ref: m[1].trim(), commit: null };
    }
    if (/^[0-9a-f]{40}$/i.test(head.trim())) return { ref: null, commit: head.trim() };
  } catch {}
  return { ref: null, commit: null };
}

function parseGitHubRepo(repoUrl) {
  if (typeof repoUrl !== 'string') return null;
  const m = repoUrl.match(/github\.com[:\/]([^\/]+)\/([^\/#?]+?)(?:\.git)?$/i);
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

function parseGitLabRepo(repoUrl) {
  return typeof repoUrl === 'string' && /gitlab\.com[:\/]/i.test(repoUrl);
}

function createGitAdapter(options = {}) {
  const fetch = options.fetchJson || fetchJson;
  const gitBinaryUsable = options.gitBinaryUsable === true; // must be proven
  return {
    type: 'git',
    async identifyInstallation(entry) {
      return { sourceType:'git', repositoryUrl: entry.repositoryUrl || null, installDir: entry.installDir || null, ok: !!(entry.repositoryUrl || entry.installDir) };
    },
    async getInstalledVersion(entry) {
      // prefer explicit version/commit metadata
      if (entry.installedVersion) return { version: entry.installedVersion, source: 'registry' };
      if (entry.installDir) {
        const head = await readGitHead(entry.installDir);
        if (head.commit) return { version: head.commit, source: 'git-head', ref: head.ref };
      }
      return { version: null, source: null };
    },
    async checkLatestVersion(entry, ctx = {}) {
      const repoUrl = entry.repositoryUrl;
      const installed = await this.getInstalledVersion(entry);
      if (parseGitLabRepo(repoUrl)) {
        return makeCheckResult({ source: repoUrl, installedVersion: installed.version, result:'check_failed', updateStatus:'check_failed', message:'GitLab blocked: git binary permission issue not proven resolved; remote check not implemented' });
      }
      const gh = parseGitHubRepo(repoUrl);
      if (gh) {
        const base = `https://api.github.com/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}`;
        // try latest release first, then tags, then default branch commit
        try {
          const rel = await fetch(`${base}/releases/latest`, { timeoutMs: ctx.timeoutMs || 15000, headers: { 'Accept': 'application/vnd.github+json' } });
          const latest = rel?.tag_name || rel?.name || null;
          const targetCommit = rel?.target_commitish || null;
          let result='needs_review', updateStatus='needs_review', message='Release found but installed commit/tag comparison needs review';
          if (installed.version && latest) {
            if (installed.version === latest || installed.version === targetCommit) { result='up_to_date'; updateStatus='up_to_date'; message=null; }
            else { result='update_available'; updateStatus='update_available'; message=null; }
          }
          return makeCheckResult({ source: `${base}/releases/latest`, installedVersion: installed.version, latestVersion: latest, targetVersion: latest, result, updateStatus, message, metadata:{ type:'github-release', repo:`${gh.owner}/${gh.repo}` } });
        } catch (e) {
          // fallback to tags
          try {
            const tags = await fetch(`${base}/tags?per_page=1`, { timeoutMs: ctx.timeoutMs || 15000, headers: { 'Accept': 'application/vnd.github+json' } });
            const latest = Array.isArray(tags) && tags[0]?.name ? tags[0].name : null;
            const latestCommit = Array.isArray(tags) && tags[0]?.commit?.sha ? tags[0].commit.sha : null;
            if (!latest) throw new LifecycleError('NOT_FOUND','No tags/releases found');
            let result='needs_review', updateStatus='needs_review', message='Tag found but installed revision comparison may need review';
            if (installed.version && (installed.version === latest || installed.version === latestCommit)) { result='up_to_date'; updateStatus='up_to_date'; message=null; }
            else if (installed.version && latest) { result='update_available'; updateStatus='update_available'; message=null; }
            return makeCheckResult({ source:`${base}/tags?per_page=1`, installedVersion: installed.version, latestVersion: latest, targetVersion: latest, result, updateStatus, message, metadata:{ type:'github-tag', latestCommit, repo:`${gh.owner}/${gh.repo}` } });
          } catch (e2) {
            return makeCheckResult({ source: base, installedVersion: installed.version, result:'check_failed', updateStatus:'check_failed', message: redact(e2.message || e.message) });
          }
        }
      }
      if (!gitBinaryUsable) {
        return makeCheckResult({ source: repoUrl || entry.installDir || null, installedVersion: installed.version, result:'check_failed', updateStatus:'check_failed', message:'Git binary not proven usable and non-GitHub remote metadata check unsupported' });
      }
      return makeCheckResult({ source: repoUrl || null, installedVersion: installed.version, result:'check_failed', updateStatus:'check_failed', message:'Generic git check not implemented in this phase' });
    },
    async inspectTarget(entry, targetVersion, ctx = {}) {
      const repoUrl = entry.repositoryUrl;
      if (parseGitLabRepo(repoUrl)) throw new LifecycleError('BLOCKED', 'GitLab blocked by unresolved git permission');
      const gh = parseGitHubRepo(repoUrl);
      if (!gh) throw new LifecycleError('UNSUPPORTED', 'inspectTarget only supported for GitHub repos in Phase 4.3');
      const base = `https://api.github.com/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}`;
      const ref = targetVersion || 'HEAD';
      // try commit
      const commit = await fetch(`${base}/commits/${encodeURIComponent(ref)}`, { timeoutMs: ctx.timeoutMs || 15000, headers: { 'Accept': 'application/vnd.github+json' } });
      return { sourceType:'git', repositoryUrl: repoUrl, targetVersion: targetVersion || ref, commit: commit?.sha || null, source: `${base}/commits/${encodeURIComponent(ref)}` };
    },
    async validateCompatibility(entry, targetInfo, ctx = {}) {
      const issues = [];
      if (parseGitLabRepo(entry.repositoryUrl)) issues.push({ type:'blocked_gitlab', message:'GitLab blocked pending git binary permission proof' });
      if (!entry.repositoryUrl && !entry.installDir) issues.push({ type:'missing_source', message:'No repositoryUrl/installDir' });
      return { status: issues.length ? 'needs_review' : 'compatible', issues };
    },
  };
}

function createLifecycleManager(options = {}) {
  const npm = options.npmAdapter || createNpmAdapter(options);
  const pypi = options.pypiAdapter || createPypiAdapter(options);
  const git = options.gitAdapter || createGitAdapter(options);
  const adapters = { npm, pypi, git };

  function getAdapter(sourceType) {
    const a = adapters[sourceType];
    if (!a) throw new LifecycleError('UNSUPPORTED_SOURCE', `Unsupported sourceType: ${sourceType}`);
    return a;
  }

  async function checkInstallation(entry, ctx = {}) {
    const sourceType = entry?.sourceType;
    if (!sourceType || !adapters[sourceType]) {
      return makeCheckResult({ source: null, installedVersion: entry?.installedVersion || null, result:'needs_review', updateStatus:'needs_review', message:`No adapter for sourceType ${String(sourceType)}` });
    }
    const adapter = getAdapter(sourceType);
    try {
      const check = await adapter.checkLatestVersion(entry, ctx);
      // add compatibility for target when update available or up_to_date
      let compatibility = null;
      if (check.targetVersion && (check.result === 'update_available' || check.result === 'up_to_date')) {
        try {
          const targetInfo = await adapter.inspectTarget(entry, check.targetVersion, ctx);
          const localEvidence = (sourceType === 'npm') ? await collectLocalNpmEvidence(entry) : null;
          compatibility = await adapter.validateCompatibility(entry, targetInfo, { ...ctx, localEvidence });
          if (compatibility.status === 'incompatible') {
            check.result = 'incompatible';
            check.updateStatus = 'needs_review'; // keep updateStatus distinct; incompatible is result
            check.message = (check.message ? check.message + '; ' : '') + 'Target incompatible: ' + (compatibility.issues||[]).map(i=>i.message).join('; ');
          } else if (compatibility.status === 'needs_review' && check.result === 'update_available') {
            check.message = (check.message ? check.message + '; ' : '') + 'Compatibility needs review: ' + (compatibility.issues||[]).map(i=>i.message).join('; ');
          } else if (compatibility.status === 'needs_review' && check.result === 'up_to_date') {
            // keep up_to_date result, but expose review reason
            check.message = (check.message ? check.message + '; ' : '') + 'Compatibility needs review: ' + (compatibility.issues||[]).map(i=>i.message).join('; ');
          }
        } catch (e) {
          compatibility = { status:'needs_review', issues:[{ type:'inspect_failed', message: redact(e.message) }] };
          if (check.result === 'update_available') {
            check.message = (check.message ? check.message + '; ' : '') + 'Target inspect failed: ' + redact(e.message);
          }
        }
      }
      check.compatibility = compatibility;
      return check;
    } catch (e) {
      return makeCheckResult({
        source: e.details?.url || null,
        installedVersion: entry?.installedVersion || null,
        result: 'check_failed',
        updateStatus: 'check_failed',
        message: redact(e.message),
        metadata: { code: e.code || 'ERROR' },
      });
    }
  }

  async function checkAndRecord(serverName, registryManager, ctx = {}) {
    const { data } = await registryManager.readRegistry();
    const entry = data.servers?.[serverName];
    if (!entry) throw new LifecycleError('NOT_FOUND', `Registry entry not found: ${serverName}`);
    const check = await checkInstallation(entry, ctx);
    const compat = check.compatibility && typeof check.compatibility === 'object' ? {
      status: check.compatibility.status || 'unknown',
      checkedAt: check.at,
      reason: check.compatibility.reason || (check.compatibility.status === 'compatible'
        ? 'All required checks passed (entrypoint/deps/node/platform/hooks evidence).'
        : ((check.compatibility.issues || []).map(i => i.message).filter(Boolean).join('; ') || null)),
      issues: Array.isArray(check.compatibility.issues) ? check.compatibility.issues : [],
      evidence: check.compatibility.evidence || null,
    } : null;
    await registryManager.recordCheckResult(serverName, {
      at: check.at,
      source: check.source,
      installedVersion: check.installedVersion,
      latestVersion: check.latestVersion,
      targetVersion: check.targetVersion,
      result: check.result,
      message: check.message,
      updateStatus: check.updateStatus,
      compatibility: compat,
    }, { reason: 'check-update' });
    // return full check object for caller/tests.
    if (compat) check.compatibility = { ...check.compatibility, ...compat };
    return check;
  }

  return { adapters, getAdapter, checkInstallation, checkAndRecord };
}

module.exports = {
  createNpmAdapter,
  createPypiAdapter,
  createGitAdapter,
  createLifecycleManager,
  fetchJson,
  LifecycleError,
  _internal: { compareVersions, pickLatestNpmVersion, pickLatestPypiVersion, detectNpmRuntimeIssues, detectPypiCompatibility, parseGitHubRepo, readGitHead },
};
