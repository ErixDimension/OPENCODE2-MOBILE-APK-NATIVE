'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const DEFAULT_ROOT = path.join(os.homedir(), '.local', 'share', 'opencode', 'mcp-repair-journal');
const MAX_ATTEMPTS_PER_ERROR_CLASS = 3;

function nowIso(){ return new Date().toISOString(); }
function safe(v){ return String(v||'unknown').replace(/[^a-zA-Z0-9._-]+/g,'-').slice(0,100) || 'unknown'; }
async function ensureDir(d){ await fsp.mkdir(d,{recursive:true,mode:0o700}); }

function createRepairJournal(options={}){
  const root = path.resolve(String(options.root || DEFAULT_ROOT));
  const maxAttempts = Number(options.maxAttemptsPerErrorClass || MAX_ATTEMPTS_PER_ERROR_CLASS);
  async function txFile(transactionId){ return path.join(root, safe(transactionId) + '.json'); }
  async function readTx(transactionId){
    const p = await txFile(transactionId);
    try { return JSON.parse(await fsp.readFile(p,'utf8')); } catch(e){ if(e && e.code==='ENOENT') return { schemaVersion:1, transactionId, createdAt: nowIso(), updatedAt: nowIso(), attempts:{}, records:[] }; throw e; }
  }
  async function writeTx(transactionId, data){
    await ensureDir(root);
    const p = await txFile(transactionId);
    const tmp = p + '.tmp-' + process.pid + '-' + Date.now();
    const payload = JSON.stringify({ ...data, updatedAt: nowIso() }, null, 2) + '\n';
    await fsp.writeFile(tmp, payload, {mode:0o600});
    await fsp.rename(tmp, p);
    return p;
  }
  async function getAttemptCount(transactionId, errorClass){
    const tx = await readTx(transactionId);
    return Number(tx.attempts?.[errorClass] || 0);
  }
  async function listRecords(transactionId){
    const tx = await readTx(transactionId);
    return Array.isArray(tx.records)?tx.records:[];
  }
  async function appendAttempt(record){
    const transactionId = String(record.transactionId || '').trim();
    const errorClass = String(record.errorClass || 'UNKNOWN').trim();
    if(!transactionId) throw new Error('transactionId required');
    const tx = await readTx(transactionId);
    tx.attempts = tx.attempts && typeof tx.attempts === 'object' ? tx.attempts : {};
    tx.records = Array.isArray(tx.records) ? tx.records : [];
    const prev = Number(tx.attempts[errorClass] || 0);
    if (prev >= maxAttempts) {
      const entry = {
        transactionId,
        server: record.server || null,
        packageName: record.packageName || null,
        errorClass,
        attemptNumber: prev,
        strategy: record.strategy || null,
        reason: record.reason || null,
        evidenceBefore: record.evidenceBefore || null,
        evidenceAfter: record.evidenceAfter || null,
        modifiedPaths: Array.isArray(record.modifiedPaths) ? record.modifiedPaths : [],
        validationResult: record.validationResult || null,
        timestamp: nowIso(),
        finalDisposition: record.finalDisposition || 'BLOCKED_MAX_ATTEMPTS',
        blocked: true,
        maxAttemptsReached: true,
      };
      tx.records.push(entry);
      const p = await writeTx(transactionId, tx);
      return { entry, path: p, attempts: { ...tx.attempts }, blocked: true, maxAttemptsReached: true, reason: `Max repair attempts reached for ${errorClass} (${prev}/${maxAttempts})` };
    }
    const next = prev + 1;
    const entry = {
      transactionId,
      server: record.server || null,
      packageName: record.packageName || null,
      errorClass,
      attemptNumber: next,
      strategy: record.strategy || null,
      reason: record.reason || null,
      evidenceBefore: record.evidenceBefore || null,
      evidenceAfter: record.evidenceAfter || null,
      modifiedPaths: Array.isArray(record.modifiedPaths) ? record.modifiedPaths : [],
      validationResult: record.validationResult || null,
      timestamp: nowIso(),
      finalDisposition: record.finalDisposition || null,
    };
    tx.attempts[errorClass] = next;
    tx.records.push(entry);
    const p = await writeTx(transactionId, tx);
    return { entry, path: p, attempts: { ...tx.attempts } };
  }
  return { root, getAttemptCount, listRecords, appendAttempt, _readTx: readTx, maxAttemptsPerErrorClass: maxAttempts };
}

module.exports = { createRepairJournal, DEFAULT_ROOT, MAX_ATTEMPTS_PER_ERROR_CLASS };
