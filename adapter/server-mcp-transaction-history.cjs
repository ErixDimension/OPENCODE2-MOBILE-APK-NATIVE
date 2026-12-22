'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const HOME = os.homedir();
const DEFAULT_BACKUPS_ROOT = path.resolve(path.join(HOME, '.local/share/opencode/backups'));

function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function safeStr(v, max = 200) { return typeof v === 'string' ? v.slice(0, max) : null; }
function nowIso(){ return new Date().toISOString(); }
function makeTxId(p = 'tx') { return `${p}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`; }
function safeFileName(v) { return String(v||'unknown').replace(/[^a-zA-Z0-9._-]+/g,'-').slice(0,120) || 'unknown'; }

function withinRoot(root, target) {
  const r = path.resolve(root);
  const t = path.resolve(target);
  return t === r || t.startsWith(r + path.sep);
}

function classifyTx(j) {
  // Never infer from ID/filename alone.
  if (j.productionAuthorized === true && j.fixtureMode === false) return 'production';
  if (j.fixtureMode === true) return 'fixture';
  // conservative: if it touched prod-like paths but no explicit productionAuthorized, mark unknown
  return 'unknown';
}

function sanitizeTx(j, sourceFile) {
  const txId = safeStr(j.transactionId, 120);
  const serverName = safeStr(j.serverName, 80);
  const status = safeStr(j.status, 40);
  const stage = safeStr(j.stage, 60);
  if (!txId || !serverName || !status) return null;
  const type = classifyTx(j);
  // Only expose safe fields
  return {
    transactionId: txId,
    operationId: safeStr(j.operationId, 120),
    serverName,
    status,
    stage,
    type,
    dryRunOnly: false,
    fixtureMode: j.fixtureMode === true,
    productionAuthorized: j.productionAuthorized === true,
    oldVersion: safeStr(j.oldVersion, 40),
    targetVersion: safeStr(j.healthCheck?.serverVersion, 40) || null,
    rollbackAvailable: j.rollback === null ? null : (isObj(j.rollback) ? !!j.rollback.available : null),
    completedAt: safeStr(j.completedAt, 40),
    createdAt: safeStr(j.createdAt, 40),
    updatedAt: safeStr(j.updatedAt, 40),
    healthOk: typeof j.healthCheck?.ok === 'boolean' ? j.healthCheck.ok : null,
    healthDetail: safeStr(j.healthCheck?.detail, 80),
    // no paths, no env, no commands, no backups content, no manifest internals
    source: 'journal',
  };
}

async function listTransactionJournals(options = {}) {
  const root = path.resolve(options.backupsRoot || DEFAULT_BACKUPS_ROOT);
  const limit = Math.max(1, Math.min(50, Number(options.limit || 20)));
  const out = [];
  let entries = [];
  try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { return { ok: true, items: [], count: 0 }; }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    // look only in dirs that look like tx dirs to limit scan
    const dir = path.join(root, ent.name);
    let children = [];
    try { children = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    // support nested v8-tx dir
    const txDirs = [];
    for (const c of children) {
      if (c.isDirectory() && /(^|[-_])tx($|[-_])/i.test(c.name)) txDirs.push(path.join(dir, c.name));
    }
    // also allow files directly in a tx-named dir
    if (/(^|[-_])tx($|[-_])/i.test(ent.name)) txDirs.push(dir);
    const seenDirs = new Set();
    for (const td of txDirs) {
      const realTd = path.resolve(td);
      if (seenDirs.has(realTd)) continue; seenDirs.add(realTd);
      if (!withinRoot(root, realTd)) continue;
      let files = [];
      try { files = await fsp.readdir(realTd, { withFileTypes: true }); } catch { continue; }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith('.json')) continue;
        const fp = path.join(realTd, f.name);
        if (!withinRoot(root, fp)) continue;
        try {
          const raw = await fsp.readFile(fp, 'utf8');
          if (raw.length > 1024 * 1024) continue; // size cap
          const j = JSON.parse(raw);
          if (!isObj(j)) continue;
          // must look like a transaction journal
          if (typeof j.transactionId !== 'string' || typeof j.status !== 'string') continue;
          const item = sanitizeTx(j, fp);
          if (!item) continue;
          // include completed/failed/needs_manual_recovery/rolled_back
          if (!['completed','failed','needs_manual_recovery','rolled_back','planned','pending','running'].includes(item.status)) continue;
          out.push(item);
        } catch {
          // ignore malformed
        }
      }
    }
  }

  // dedupe by transactionId, keep latest updated/created
  const byId = new Map();
  for (const it of out) {
    const prev = byId.get(it.transactionId);
    if (!prev) { byId.set(it.transactionId, it); continue; }
    const a = Date.parse(prev.updatedAt || prev.completedAt || prev.createdAt || 0) || 0;
    const b = Date.parse(it.updatedAt || it.completedAt || it.createdAt || 0) || 0;
    if (b >= a) byId.set(it.transactionId, it);
  }
  const items = Array.from(byId.values()).sort((a,b)=>{
    const ta = Date.parse(a.updatedAt || a.completedAt || a.createdAt || 0) || 0;
    const tb = Date.parse(b.updatedAt || b.completedAt || b.createdAt || 0) || 0;
    return tb - ta;
  }).slice(0, limit);

  return { ok: true, count: items.length, items };
}

async function writeTransactionJournal(options = {}) {
  const root = path.resolve(options.backupsRoot || DEFAULT_BACKUPS_ROOT);
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  const transactionId = String(options.transactionId || makeTxId()).trim();
  if (!transactionId) throw new Error('transactionId is required');
  const txDir = path.join(root, safeFileName(transactionId));
  await fsp.mkdir(txDir, { recursive: true, mode: 0o700 });
  const journalFile = path.join(txDir, `journal-${safeFileName(transactionId)}.json`);
  const now = nowIso();
  const record = {
    schemaVersion: 1,
    transactionId,
    operationId: String(options.operationId || transactionId),
    serverName: safeStr(options.serverName, 80) || null,
    kind: String(options.kind || 'install'),
    status: String(options.status || 'running'),
    stage: safeStr(options.stage, 60) || null,
    step: safeStr(options.step, 60) || null,
    message: safeStr(options.message, 500) || null,
    lifecycle: safeStr(options.lifecycle, 60) || null,
    errorClass: safeStr(options.errorClass, 60) || null,
    error: safeStr(options.error, 500) || null,
    sourceType: safeStr(options.sourceType, 40) || null,
    packageName: safeStr(options.packageName, 100) || null,
    version: safeStr(options.version, 60) || null,
    createdAt: options.createdAt || now,
    updatedAt: now,
    finishedAt: options.finishedAt || null,
    result: isObj(options.result) ? options.result : null,
    repairActions: Array.isArray(options.repairActions) ? options.repairActions : [],
    fixtureMode: options.fixtureMode === true,
    productionAuthorized: options.productionAuthorized === true,
    dryRunOnly: options.dryRunOnly !== false,
  };
  const tmp = journalFile + '.tmp-' + process.pid + '-' + Date.now();
  await fsp.writeFile(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  await fsp.rename(tmp, journalFile);
  return { ok: true, transactionId, path: journalFile, record };
}

async function createTransactionJournal(options = {}) {
  return await writeTransactionJournal(options);
}

module.exports = { listTransactionJournals, writeTransactionJournal, createTransactionJournal, _internal: { classifyTx, sanitizeTx, withinRoot, makeTxId, nowIso } };
