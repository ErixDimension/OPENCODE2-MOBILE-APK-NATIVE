'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const { consumeAuditTransportDecisions } = require('./server-mcp-config-decision-consumer.cjs');

function safeJsonParse(s) {
  try { return JSON.parse(s); } catch { return null; }
}

function redactDeep(value, depth = 0) {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => redactDeep(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const lk = String(k).toLowerCase();
      if (lk.includes('password') || lk.includes('secret') || lk.includes('token') || lk.includes('apikey') || lk === 'authorization' || lk === 'cookie') {
        // Never expose values for secret-like keys
        if (typeof v === 'boolean' || v === null || v === undefined) out[k] = v;
        else if (typeof v === 'string') out[k] = v === '' ? '' : '[REDACTED]';
        else out[k] = '[REDACTED]';
        continue;
      }
      out[k] = redactDeep(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) return value.slice(0, 2000) + '...[TRUNCATED]';
  return value;
}

function createMcpConfigIntegration({ workspaceRoot, send, jsonBody }) {
  const ws = workspaceRoot || process.cwd();
  const script = path.join(ws, 'scripts', 'mcp-config-audit.mjs');

  async function runAudit() {
    return await new Promise((resolve) => {
      const child = spawn(process.execPath, [script], {
        cwd: ws,
        env: { ...process.env }, // read-only audit; presence checks only
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      const max = 1024 * 1024;
      child.stdout.on('data', (d) => { if (out.length < max) out += String(d).slice(0, max - out.length); });
      child.stderr.on('data', (d) => { if (err.length < max) err += String(d).slice(0, max - err.length); });
      const timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch {}
        resolve({ ok: false, error: 'config audit timeout', classification: 'UNKNOWN' });
      }, 120000);
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ ok: false, error: String(e?.message || e), code: String(e?.code || 'UNKNOWN'), classification: e?.code === 'EACCES' || e?.code === 'EPERM' ? 'INACCESSIBLE' : 'UNKNOWN' });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const parsed = safeJsonParse(out.trim());
        if (parsed && typeof parsed === 'object') {
          // Real downstream consumer: enforce safe transport decision consumption before returning.
          try {
            parsed.taskBDecisionConsumption = consumeAuditTransportDecisions(parsed);
          } catch (e) {
            parsed.taskBDecisionConsumption = { consumer:'taskBConfigDecisionConsumer', ok:false, error:String(e?.message||e), stagingOnly:true, frozenManagerUntouched:true };
          }
          resolve(redactDeep(parsed));
          return;
        }
        resolve({ ok: false, error: 'config audit returned invalid JSON', exitCode: code, stderr: (err || '').slice(0, 500), classification: 'UNKNOWN' });
      });
    });
  }

  async function handle(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== '/api/ecosystem/mcp/config-audit') return false;
    if (req.method !== 'GET') {
      send(res, 405, jsonBody({ ok: false, error: 'Method not allowed' }));
      return true;
    }
    try {
      const result = await runAudit();
      const status = result && result.ok === false && (result.classification === 'INACCESSIBLE') ? 200 : 200;
      // Always 200 with structured status (UNKNOWN/INACCESSIBLE carried in payload) for UI consumption
      send(res, status, jsonBody(result));
    } catch (e) {
      send(res, 200, jsonBody({ ok: false, error: String(e?.message || e), classification: 'UNKNOWN' }));
    }
    return true;
  }

  return { handle, runAudit };
}

module.exports = { createMcpConfigIntegration };
