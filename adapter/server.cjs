'use strict';

const http = require('node:http');
const https = require('node:https'); // lan-https
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const net = require('node:net');
const os = require('node:os');
const { findSSEFrameBoundary, parseSSEFrame } = require('./sse-parser.cjs');
const fsPolicy = require('./server-fs-policy.cjs');
const transcriptStore = require('./transcript-store.cjs');
const { createMcpManager } = require('./server-mcp-manager.cjs');
const { createProviderManager } = require('./server-provider-manager.cjs');
const { createPhantomManager } = require('./server-phantom-manager.cjs');
const { createMcpUpdateManager } = require('./server-mcp-updates.cjs');
const { createMcpOperationsManager } = require('./server-mcp-operations.cjs');
const { createMcpConfigIntegration } = require('./server-mcp-config-integration.cjs');

const HOST = '127.0.0.1';
// Bind semua interface agar HP kedua satu WiFi bisa membuka Web UI lewat IP LAN
// (mis. http://192.168.1.3:28571/). Host LAN tetap wajib login; hanya Host
// publik Funnel yang bypass. HOST tetap 127.0.0.1 untuk URL internal/probe.
const BIND_HOST = '0.0.0.0';
const PORT = 28571;
const DIST = path.join(__dirname, 'dist');
const PUBLIC = path.join(__dirname, 'public');

function staticRoot() {
  try {
    if (fs.existsSync(path.join(DIST, 'index.html'))) return DIST;
  } catch {}
  return PUBLIC;
}

function fail(message) {
  console.error('[WEBUI]', message);
  process.exit(1);
}

const UNIFIED_CREDENTIALS = path.join(process.env.HOME, '.config/opencode/unified-credentials');

function readUnifiedCredentialsStrict() {
  if (!fs.existsSync(UNIFIED_CREDENTIALS)) fail('Kredensial bersama tidak ditemukan.');
  let raw;
  try {
    raw = fs.readFileSync(UNIFIED_CREDENTIALS, 'utf8');
  } catch {
    fail('Kredensial bersama tidak dapat dibaca.');
  }
  const values = Object.create(null);
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    const index = line.indexOf('=');
    if (index <= 0) fail('Konfigurasi backend tidak valid: baris malformed.');
    const key = line.slice(0, index).trim();
    if (!key) fail('Konfigurasi backend tidak valid: key kosong.');
    if (Object.prototype.hasOwnProperty.call(values, key)) {
      fail('Konfigurasi backend tidak valid: key duplikat.');
    }
    values[key] = line.slice(index + 1).replace(/\r$/, '');
  }
  const hasHost = Object.prototype.hasOwnProperty.call(values, 'server_host') && values.server_host.trim() !== '';
  const hasPort = Object.prototype.hasOwnProperty.call(values, 'server_port') && values.server_port.trim() !== '';
  const hasPassword = Object.prototype.hasOwnProperty.call(values, 'password') && values.password !== '';
  if (!hasHost) fail('Konfigurasi backend tidak valid: server_host wajib ada.');
  if (!hasPort) fail('Konfigurasi backend tidak valid: server_port wajib ada.');
  if (!hasPassword) fail('Konfigurasi backend tidak valid: password wajib ada.');
  const serverHost = values.server_host.trim();
  const serverPortRaw = values.server_port.trim();
  if (!/^[0-9]+$/.test(serverPortRaw)) fail('Konfigurasi backend tidak valid: server_port harus numerik.');
  const serverPort = Number(serverPortRaw);
  if (serverHost !== '127.0.0.1' && serverHost !== 'localhost') {
    fail('Konfigurasi backend tidak valid: host harus localhost.');
  }
  if (serverPort !== 4096) {
    fail('Konfigurasi backend tidak valid: port harus 4096.');
  }
  return {
    username: (values.username || 'opencode').trim() || 'opencode',
    password: values.password,
    serverHost,
    serverPort,
  };
}

const unifiedBackend = readUnifiedCredentialsStrict();
const backend = new URL(`http://${unifiedBackend.serverHost}:${unifiedBackend.serverPort}`);
if (backend.protocol !== 'http:' || (backend.hostname !== '127.0.0.1' && backend.hostname !== 'localhost')) {
  fail('Backend harus menggunakan HTTP localhost.');
}
const CONNECTION_KEY_FILE = path.join(process.env.HOME, '.config/opencode/connections.key');

function readUnifiedCredential() {
  try {
    if (!fs.existsSync(UNIFIED_CREDENTIALS)) return null;
    const raw = fs.readFileSync(UNIFIED_CREDENTIALS, 'utf8');
    const values = Object.create(null);
    for (const line of raw.split('\n')) {
      const index = line.indexOf('=');
      if (index <= 0) continue;
      const key = line.slice(0, index).trim();
      if (!key) continue;
      values[key] = line.slice(index + 1).replace(/\r$/, '');
    }
    const password = values.password || '';
    if (!password) return null;
    return {
      username: values.username || 'opencode',
      password,
      serverHost: values.server_host || values.host || '127.0.0.1',
      serverPort: Number(values.server_port || values.port || 4096),
      webuiHost: values.webui_host || '127.0.0.1',
      webuiPort: Number(values.webui_port || 28571),
    };
  } catch {
    return null;
  }
}

function readUnifiedCredentialFresh() {
  // Re-read file on each call (password may have changed without restart)
  return readUnifiedCredential();
}

let adapterPassword;
if (fs.existsSync(UNIFIED_CREDENTIALS)) {
  const cred = readUnifiedCredential();
  if (!cred || !cred.password || cred.password.length < 8) {
    fail('Password adapter minimal 12 karakter (dari kredensial bersama). Jalankan oc-start untuk setup.');
  }
  adapterPassword = cred.password;
} else if (process.env.OPENCODE_WEBUI_PASSWORD) {
  adapterPassword = process.env.OPENCODE_WEBUI_PASSWORD;
  if (!adapterPassword || adapterPassword.length < 8) {
    fail('Password adapter minimal 8 karakter. Jalankan oc-start untuk setup password bersama.');
  }
} else {
  fail('Password adapter tidak tersedia. Jalankan oc-start untuk setup password bersama.');
}

const backendAuth = 'Basic ' + Buffer.from(
  'opencode:' + unifiedBackend.password
).toString('base64');

const sessions = new Map(); // token -> { credentialId, createdAt, lastSeenAt }
const connections = new Map();
const CONNECTION_STORE = path.join(process.env.HOME, '.local/state/opencode/webui-connections.json');
const COMPACT_SETTINGS_STORE = path.join(process.env.HOME, '.local/state/opencode/webui-compact-settings.json');
const SESSION_STORE_FILE = path.join(process.env.HOME, '.config', 'opencode', 'webui-sessions.json');
let sessionStoreDirty = false;

function persistSessionStore() {
  try {
    fs.mkdirSync(path.dirname(SESSION_STORE_FILE), { recursive: true, mode: 0o700 });
    const data = [...sessions.entries()].map(([token, sess]) => ({ token, ...sess }));
    const tmp = SESSION_STORE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), sessions: data }), { mode: 0o600 });
    fs.renameSync(tmp, SESSION_STORE_FILE);
    try { fs.chmodSync(SESSION_STORE_FILE, 0o600); } catch {}
    sessionStoreDirty = false;
  } catch (e) {
    console.error('[WEBUI] Gagal menyimpan session store:', e && e.message ? e.message : e);
  }
}

function loadSessionStore() {
  try {
    if (!fs.existsSync(SESSION_STORE_FILE)) return;
    const raw = fs.readFileSync(SESSION_STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const items = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    const now = Date.now();
    let loaded = 0;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const token = typeof item.token === 'string' ? item.token : '';
      const credentialId = typeof item.credentialId === 'string' ? item.credentialId : '';
      const createdAt = Number(item.createdAt);
      const lastSeenAt = Number(item.lastSeenAt);
      if (!token || token.length < 32 || !credentialId) continue;
      if (!Number.isFinite(createdAt) || !Number.isFinite(lastSeenAt)) continue;
      if (now - createdAt > SESSION_MAX_MS || now - lastSeenAt > SESSION_IDLE_MS) continue;
      sessions.set(token, { credentialId, createdAt, lastSeenAt });
      loaded++;
      if (sessions.size >= MAX_SESSIONS) break;
    }
    if (loaded > 0) console.log(`[WEBUI] Session store dipulihkan: ${loaded} sesi aktif.`);
  } catch (e) {
    console.error('[WEBUI] Gagal memuat session store:', e && e.message ? e.message : e);
  }
}
const STANDALONE_CREDENTIALS = UNIFIED_CREDENTIALS;
const AUTO_CONNECTION_ID = 'standalone-local';

function loadConnectionKey() {
  try {
    const key = fs.readFileSync(CONNECTION_KEY_FILE, 'utf8').trim();
    if (key.length !== 64) throw new Error('invalid key length');
    return key;
  } catch {
    const key = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(CONNECTION_KEY_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(CONNECTION_KEY_FILE, key, { mode: 0o600 });
    return key;
  }
}
const CONNECTION_KEY = Buffer.from(loadConnectionKey(), 'hex');
const COOKIE = 'ocweb_session';

// Web UI bypass auth selektif berdasarkan Host (TUGAS BYPASS URL PUBLIK).
// Hanya request dengan Host publik Tailscale Funnel yang dilewati autentikasi.
// Lokal (127.0.0.1, localhost, IP lokal lain) tetap WAJIB login password.
// Tidak mengubah logika auth, backend, registry, config, atau MCP.
const PUBLIC_WEBUI_HOST = 'tailscale-termux-1.tail35fb63.ts.net';
function isPublicWebUIHost(req) {
  const host = (req.headers.host || '').split(':')[0].toLowerCase();
  const fwd = (req.headers['x-forwarded-host'] || '').split(':')[0].toLowerCase();
  return host === PUBLIC_WEBUI_HOST || fwd === PUBLIC_WEBUI_HOST;
}

const SESSION_IDLE_MS = Number(process.env.SESSION_IDLE_MS) || 30 * 24 * 60 * 60 * 1000; // 30d idle bergeser (login sekali saja)
const SESSION_MAX_MS = Number(process.env.SESSION_MAX_MS) || 90 * 24 * 60 * 60 * 1000; // 90d absolute
const MAX_SESSIONS = 32;

loadSessionStore();
const LOGIN_MAX_FAILURES = Number(process.env.OC_WEBUI_LOGIN_MAX_FAILURES) || 5;
const LOGIN_LOCK_MS = Number(process.env.OC_WEBUI_LOGIN_LOCK_MS) || 60 * 1000; // 60s lockout
const loginFailures = new Map(); // ip -> { count, windowStart, lockUntil }

setInterval(() => {
  const now = Date.now();
  let pruned = false;
  for (const [token, sess] of sessions.entries()) {
    if (now - sess.createdAt > SESSION_MAX_MS || now - sess.lastSeenAt > SESSION_IDLE_MS) {
      sessions.delete(token);
      pruned = true;
    }
  }
  if (sessions.size > MAX_SESSIONS) {
    const oldest = [...sessions.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
    if (oldest) { sessions.delete(oldest[0]); pruned = true; }
  }
  for (const [ip, info] of loginFailures.entries()) {
    if (info.lockUntil && now > info.lockUntil) {
      loginFailures.delete(ip);
    }
  }
  if (pruned || sessionStoreDirty) {
    persistSessionStore();
  }
}, 60 * 1000).unref();

function publicConnection(connection) {
  const { secret, ...safe } = connection;
  return { ...safe, hasCredentials: Boolean(secret) || connection.credentialSource === 'file' };
}

/**
 * Baca kredensial server lokal (file mode 600) di sisi adapter.
 * Nilai password tidak pernah dicetak, di-log, atau dikirim ke frontend.
 */
function readStandaloneCredential() {
  try {
    if (!fs.existsSync(STANDALONE_CREDENTIALS)) return null;
    const raw = fs.readFileSync(STANDALONE_CREDENTIALS, 'utf8');
    const values = Object.create(null);
    for (const line of raw.split('\n')) {
      const index = line.indexOf('=');
      if (index <= 0) continue;
      const key = line.slice(0, index).trim();
      if (!key) continue;
      values[key] = line.slice(index + 1).replace(/\r$/, '');
    }
    const password = values.password || '';
    if (!password) return null;
    const host = values.host || values.server_host || '127.0.0.1';
    const port = Number(values.port || values.server_port || 4096);
    // Kebijakan SSRF: server lokal hanya boleh loopback.
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) return null;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { authenticationType: 'basic', username: values.username || 'opencode', password, host, port };
  } catch {
    return null;
  }
}

function encryptSecret(secret) {
  if (!secret) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', CONNECTION_KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(secret), 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

function legacyDecryptSecret(payload) {
  if (!payload) return null;
  try {
    const fresh = readUnifiedCredentialFresh();
    const legacyPassword = (fresh && fresh.password) || adapterPassword;
    const legacyKey = crypto.scryptSync(legacyPassword, 'opencode-webui-connections-v1', 32);
    const iv = Buffer.from(payload.iv, 'base64');
    const tag = Buffer.from(payload.tag, 'base64');
    const ciphertext = Buffer.from(payload.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', legacyKey, iv);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
  } catch {
    return null;
  }
}

function decryptSecret(payload) {
  if (!payload) return null;
  try {
    const iv = Buffer.from(payload.iv, 'base64');
    const tag = Buffer.from(payload.tag, 'base64');
    const ciphertext = Buffer.from(payload.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', CONNECTION_KEY, iv);
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
  } catch (error) {
    // Fallback to legacy scrypt key for backward compat
    if (error.message.includes('ERR_OSSL_EVP_UNSUPPORTED') || error.message.includes('unsupported')) {
      return legacyDecryptSecret(payload);
    }
    // Try legacy decrypt as fallback (old password-derived key)
    const legacy = legacyDecryptSecret(payload);
    if (legacy !== null) return legacy;
    throw error;
  }
}

function persistConnections() {
  const stored = [...connections.values()].map(connection => ({ ...connection, secret: encryptSecret(connection.secret) }));
  fs.mkdirSync(path.dirname(CONNECTION_STORE), { recursive: true, mode: 0o700 });
  const temp = CONNECTION_STORE + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(stored), { mode: 0o600 });
  fs.renameSync(temp, CONNECTION_STORE);
}

function loadConnections() {
  if (!fs.existsSync(CONNECTION_STORE)) return;
  try {
    const stored = JSON.parse(fs.readFileSync(CONNECTION_STORE, 'utf8'));
    if (!Array.isArray(stored)) return;
    for (const connection of stored) {
      if (!connection || typeof connection.id !== 'string') continue;
      connections.set(connection.id, { ...connection, secret: decryptSecret(connection.secret) });
    }
  } catch {
    console.error('[WEBUI] Connection store tidak dapat dibaca.');
  }
}

loadConnections();

function jsonBody(value) {
  return JSON.stringify(value);
}

function connectionApiPath(pathname) {
  return pathname.match(/^\/api\/connections(?:\/([^/]+))?(?:\/(test|connect|disconnect))?$/);
}

function protocolEndpoint(serverUrl, pathname) {
  const base = new URL(serverUrl);
  base.pathname = pathname;
  base.search = '';
  base.hash = '';
  return base;
}

function isBlockedAddress(address) {
  if (net.isIP(address) === 6) {
    const value = address.toLowerCase();
    return value === '::1' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('fe80:');
  }
  const parts = address.split('.').map(Number);
  return parts.length === 4 && (parts[0] === 0 || parts[0] === 10 || parts[0] === 127 || parts[0] === 169 && parts[1] === 254 || parts[0] === 192 && parts[1] === 168 || parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31);
}

async function assertSafeTarget(serverUrl, mode) {
  const target = new URL(serverUrl);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) throw new Error('URL target tidak aman');
  if (mode === 'same-computer' || mode === 'standalone') {
    if (!['127.0.0.1', 'localhost', '::1'].includes(target.hostname)) throw new Error('Koneksi lokal hanya mengizinkan loopback');
    return;
  }
  const addresses = net.isIP(target.hostname) ? [target.hostname] : await dns.lookup(target.hostname, { all: true }).then(rows => rows.map(row => row.address));
  if (addresses.some(isBlockedAddress)) throw new Error('Target jaringan privat ditolak oleh kebijakan SSRF');
}

function capabilityResult({ reachable, authenticated, status, endpoint, apiCompatibility, capabilities, message }) {
  return {
    ok: apiCompatibility === 'compatible', reachable, authenticated,
    apiCompatibility, opencodeCompatible: apiCompatibility === 'compatible',
    status, message, endpoint, capabilities,
  };
}

function validForkConfig(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.some(item => item && typeof item === 'object' &&
    typeof item.type === 'string' && typeof item.path === 'string' &&
    item.info && typeof item.info === 'object');
}

function validCapabilityResponse(value) {
  return value && typeof value === 'object' &&
    (Array.isArray(value.data) || Array.isArray(value) || typeof value.data === 'object');
}

/**
 * Mode probe:
 * - 'network'        : target jaringan umum; SSRF policy memblokir alamat privat.
 * - 'same-computer'  : backend OpenCode yang dilayani adapter (kredensial bersama terverifikasi).
 * - 'standalone'     : server OpenCode native di loopback (kredensial file mode 600).
 */
async function probeConnection(serverUrl, secret, connectionType = 'network', options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const mode = options.mode || connectionType;
    await assertSafeTarget(serverUrl, mode);
    const headers = { Accept: 'application/json' };
    let endpoint;
    let base;
    if (mode === 'same-computer') {
      base = backend;
      endpoint = new URL('/api/config', base);
      headers.Authorization = backendAuth;
    } else if (mode === 'standalone') {
      base = new URL(serverUrl);
      endpoint = new URL('/api/config', base);
    } else {
      endpoint = protocolEndpoint(serverUrl, '/api/config');
    }
    if (secret?.authenticationType === 'basic') {
      headers.Authorization = 'Basic ' + Buffer.from(`${secret.username || ''}:${secret.password || ''}`).toString('base64');
    } else if (secret?.authenticationType === 'token') {
      headers.Authorization = 'Bearer ' + secret.token;
    }
    const configResponse = await fetch(endpoint, { headers, redirect: 'manual', signal: controller.signal });
    const authenticated = configResponse.status === 401 || configResponse.status === 403
      ? false : configResponse.status >= 200 && configResponse.status < 300 ? true : null;
    const configText = await configResponse.text();
    let config = null;
    try { config = JSON.parse(configText); } catch {}
    const capabilities = [];
    const configValid = configResponse.status >= 200 && configResponse.status < 300 && validForkConfig(config);
    if (configValid) capabilities.push('config');
    const additionalPaths = mode === 'network'
      ? ['/api/session', '/api/project']
      : ['/api/provider', '/api/mcp', '/api/agent', '/api/session', '/api/project'];
    for (const pathname of additionalPaths) {
      const target = base ? new URL(pathname, base) : protocolEndpoint(serverUrl, pathname);
      const response = await fetch(target, { headers, redirect: 'manual', signal: controller.signal });
      let value = null;
      try { value = await response.json(); } catch {}
      if (response.status >= 200 && response.status < 300 && validCapabilityResponse(value)) capabilities.push(pathname.slice(5));
    }
    const partial = configValid && capabilities.length >= 2;
    const full = configValid && capabilities.length >= 3;
    const apiCompatibility = full ? 'compatible' : partial ? 'partial' : 'incompatible';
    let message = 'Endpoint tidak membuktikan kompatibilitas OpenCode.';
    if (full) {
      message = 'OpenCode API terhubung penuh; config, session, dan project tersedia.';
    } else if (partial) {
      message = 'OpenCode API fork terdeteksi; capability inti tersedia, tetapi identitas/schema upstream tidak tersedia.';
    } else if (authenticated === false) {
      message = 'Autentikasi ditolak (HTTP 401/403). Kredensial tersimpan tidak cocok dengan server. Jalankan `oc-start restart` untuk menyinkronkan server dengan kredensial tersimpan.';
    } else if (!configValid && configResponse.status >= 200 && configResponse.status < 300) {
      message = 'Endpoint merespons, tetapi format /api/config tidak valid.';
    }
    return capabilityResult({ reachable: true, authenticated, status: configResponse.status,
      endpoint: endpoint.toString(), apiCompatibility, capabilities, message });
  } catch (error) {
    return {
      ok: false, reachable: false, authenticated: null, apiCompatibility: 'incompatible', opencodeCompatible: false,
      status: null, message: error instanceof Error ? error.message : 'Koneksi gagal', endpoint: null, capabilities: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

function lanWebUiUrls() {
  const urls = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const ip = entry.address;
      const m = ip.match(/^(\d+)\.(\d+)\./);
      if (!m) continue;
      const a = Number(m[1]); const b = Number(m[2]);
      const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
      if (!isPrivate) continue; // lewati Tailscale CGNAT 100.64/10 dan alamat publik
      urls.push(`http://${ip}:${PORT}/`);
    }
  }
  return [...new Set(urls)];
}

async function sameComputerConnections() {
  const result = await probeConnection(`http://${HOST}:${PORT}`, null, 'same-computer', { mode: 'same-computer' });
  return [{
    lanUrls: lanWebUiUrls(),
    url: `http://${HOST}:${PORT}`,
    label: 'OpenCode backend melalui adapter Termux',
    reachable: result.reachable,
    authenticated: result.authenticated === true,
    apiCompatibility: result.apiCompatibility,
    opencodeCompatible: result.opencodeCompatible,
    capabilities: result.capabilities,
    message: result.message,
  }];
}

async function autoConnectStandalone() {
  const credential = readStandaloneCredential();
  const existing = connections.get(AUTO_CONNECTION_ID);
  if (existing?.autoPaused) {
    // Pengguna menekan Disconnect: jangan probe ulang sampai ada Connect/Refresh eksplisit.
    return {
      data: publicConnection(existing),
      result: {
        ok: false, reachable: false, authenticated: null, apiCompatibility: 'incompatible',
        opencodeCompatible: false, status: null, endpoint: existing.serverUrl || null, capabilities: [],
        message: 'Koneksi otomatis dijeda oleh pengguna. Tekan Connect untuk meng probed ulang.',
      },
    };
  }
  if (!credential) {
    return {
      data: null,
      result: capabilityResult({
        reachable: false, authenticated: null, status: null,
        endpoint: 'http://127.0.0.1:4096',
        apiCompatibility: 'incompatible', capabilities: [],
        message: 'Kredensial server lokal tidak tersedia. Jalankan `oc-url` atau `oc-start` untuk membuat kredensial tersimpan.',
      }),
    };
  }
  const serverUrl = `http://${credential.host}:${credential.port}`;
  const secret = { authenticationType: 'basic', username: credential.username, password: credential.password };
  const result = await probeConnection(serverUrl, secret, 'network', { mode: 'standalone' });
  const healthy = result.apiCompatibility === 'compatible' || result.apiCompatibility === 'partial';
  const connection = {
    id: AUTO_CONNECTION_ID,
    name: existing?.name || 'OpenCode Server (local)',
    connectionType: 'network',
    serverUrl,
    scope: 'default',
    status: healthy ? 'connected' : 'error',
    createdAt: existing?.createdAt || new Date().toISOString(),
    lastConnectedAt: healthy ? new Date().toISOString() : (existing?.lastConnectedAt || null),
    authenticationType: 'basic',
    // Secret TIDAK disalin ke store: sumber tunggal tetap file kredensial mode 600.
    credentialSource: 'file',
    secret: null,
  };
  connections.set(connection.id, connection);
  persistConnections();
  return { data: publicConnection(connection), result };
}

/**
 * Secret untuk probe: koneksi otomatis membaca dari file kredensial,
 * koneksi manual memakai secret terenkripsi di store.
 */
function secretForConnection(connection) {
  if (connection.credentialSource === 'file') {
    const credential = readStandaloneCredential();
    if (!credential) return null;
    return { authenticationType: 'basic', username: credential.username, password: credential.password };
  }
  return connection.secret || null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function secHeaders(extra = {}) {
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    ...extra,
  };
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, secHeaders({ 'Content-Type': type }));
  res.end(body);
}

function cookies(req) {
  const raw = req.headers.cookie || '';
  return Object.fromEntries(raw.split(';').map(v => {
    const i = v.indexOf('=');
    return i < 0 ? ['', ''] : [
      v.slice(0, i).trim(),
      v.slice(i + 1).trim()
    ];
  }).filter(([k]) => k));
}

function authenticated(req) {
  const token = cookies(req)[COOKIE];
  if (!token || !sessions.has(token)) return false;
  const sess = sessions.get(token);
  const now = Date.now();
  if (now - sess.createdAt > SESSION_MAX_MS || now - sess.lastSeenAt > SESSION_IDLE_MS) {
    sessions.delete(token);
    persistSessionStore();
    return false;
  }
  // Pergantian password: sesi lama harus langsung invalid.
  const { password: currentPassword } = readUnifiedCredentialFresh() || {};
  if (!currentPassword) {
    sessions.delete(token);
    persistSessionStore();
    return false;
  }
  const currentId = crypto.createHash('sha256').update(currentPassword).digest('hex').slice(0, 8);
  if (sess.credentialId !== currentId) {
    sessions.delete(token);
    persistSessionStore();
    return false;
  }
  const prevSeen = sess.lastSeenAt;
  sess.lastSeenAt = now;
  // Persist lastSeenAt lazily (avoid disk write on every request).
  if (now - prevSeen > 5 * 60 * 1000) {
    sessionStoreDirty = true;
  }
  return true;
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      data += chunk;
      if (data.length > limit) {
        reject(new Error('Request terlalu besar'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}


const ATTACH_MAX_BYTES = 1000 * 1024 * 1024;
const ATTACH_CHUNK_MAX = 2 * 1024 * 1024;
const ATTACH_ROOT = path.join(process.env.HOME || '/data/data/com.termux/files/home', '.local', 'state', 'opencode', 'attachments');
const attachmentUploads = new Map(); // uploadId -> {sessionId,name,mime,total,received,hash,tmpPath,finalPath,createdAt,lastAt}

function safeSeg(v, fallback='x') {
  const s = String(v || '').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120);
  return s || fallback;
}
function ensureDir(p) { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); try { fs.chmodSync(p, 0o700); } catch {} }
function cleanupUpload(id) {
  const u = attachmentUploads.get(id);
  if (!u) return;
  try { if (u.tmpPath && fs.existsSync(u.tmpPath)) fs.unlinkSync(u.tmpPath); } catch {}
  attachmentUploads.delete(id);
}
function sweepUploads() {
  const now = Date.now();
  for (const [id,u] of attachmentUploads.entries()) {
    if (now - (u.lastAt || u.createdAt || now) > 30*60*1000) cleanupUpload(id);
  }
}
function readBodyBuffer(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;
    const finish = (fn, val) => { if (done) return; done = true; fn(val); };
    req.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > limit) { finish(reject, new Error('Request terlalu besar')); try { req.destroy(); } catch {} return; }
      chunks.push(chunk);
    });
    req.on('end', () => finish(resolve, Buffer.concat(chunks, total)));
    req.on('error', (e) => finish(reject, e));
    req.on('aborted', () => finish(reject, new Error('Request aborted')));
    req.on('close', () => { if (!done) finish(reject, new Error('Request closed')); });
  });
}
async function handleAttachmentUpload(req, res, url) {
  if (url.pathname === '/api/attachment/file' && req.method === 'GET') {
    const sessionId = safeSeg(url.searchParams.get('sessionId') || '', '');
    const uploadId = safeSeg(url.searchParams.get('uploadId') || '', '');
    if (!sessionId || !uploadId) return send(res, 400, jsonBody({ error: 'Parameter lampiran tidak valid' }));
    let upDir = path.join(ATTACH_ROOT, sessionId, uploadId);
    let manifestPath = path.join(upDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      // Fallback: attachment may belong to a forked parent/other session.
      // uploadId is random and safeSeg-validated; bounded scan of session dirs.
      try {
        const entries = fs.readdirSync(ATTACH_ROOT, { withFileTypes: true });
        for (const e of entries) {
          if (!e.isDirectory()) continue;
          const seg = safeSeg(e.name, '');
          if (!seg) continue;
          const cand = path.join(ATTACH_ROOT, seg, uploadId);
          const mp = path.join(cand, 'manifest.json');
          if (fs.existsSync(mp)) { upDir = cand; manifestPath = mp; break; }
        }
      } catch {}
    }
    if (!fs.existsSync(manifestPath)) return send(res, 404, jsonBody({ error: 'Lampiran tidak ditemukan' }));
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { return send(res, 500, jsonBody({ error: 'Manifest lampiran rusak' })); }
    const safeName = safeSeg(path.basename(String(manifest.safeName || manifest.name || 'attachment')), 'attachment');
    const filePath = path.join(upDir, safeName);
    if (!fs.existsSync(filePath)) return send(res, 404, jsonBody({ error: 'File lampiran tidak ditemukan' }));
    const stat = fs.statSync(filePath);
    const size = stat.size;
    const mime = String(manifest.mime || 'application/octet-stream').slice(0, 200);
    const range = req.headers.range;
    if (range && /^bytes=/.test(range)) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!m) return send(res, 416, jsonBody({ error: 'Range tidak valid' }));
      let start = m[1] === '' ? NaN : Number(m[1]);
      let end = m[2] === '' ? NaN : Number(m[2]);
      if (Number.isNaN(start)) { // suffix bytes
        const suffix = Number.isNaN(end) ? 0 : end;
        start = Math.max(0, size - suffix);
        end = size - 1;
      } else {
        if (Number.isNaN(end) || end >= size) end = size - 1;
      }
      if (start > end || start >= size) {
        res.writeHead(416, secHeaders({ 'Content-Range': `bytes */${size}` }));
        return res.end();
      }
      res.writeHead(206, secHeaders({
        'Content-Type': mime,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=60',
        'Content-Disposition': 'inline',
      }));
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return true;
    }
    res.writeHead(200, secHeaders({
      'Content-Type': mime,
      'Content-Length': String(size),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=60',
      'Content-Disposition': 'inline',
    }));
    fs.createReadStream(filePath).pipe(res);
    return true;
  }
  if (url.pathname === '/api/attachment/abort' && req.method === 'POST') {
    let body={}; try { body = JSON.parse(await readBody(req, 16384)); } catch { return send(res,400,jsonBody({error:'JSON tidak valid'})); }
    const id = String(body.uploadId || '');
    if (attachmentUploads.has(id)) cleanupUpload(id);
    return send(res,200,jsonBody({ok:true}));
  }
  if (url.pathname !== '/api/attachment/chunk' || req.method !== 'POST') return false;
  sweepUploads();
  const uploadId = safeSeg(url.searchParams.get('uploadId') || '', '');
  const sessionId = safeSeg(url.searchParams.get('sessionId') || 'no-session', 'no-session');
  const nameRaw = String(url.searchParams.get('name') || 'attachment');
  const mime = String(url.searchParams.get('mime') || 'application/octet-stream').slice(0, 200);
  const total = Number(url.searchParams.get('total') || '0');
  const offset = Number(url.searchParams.get('offset') || '0');
  const final = url.searchParams.get('final') === '1';
  const index = Number(url.searchParams.get('index') || '0');
  if (!uploadId) return send(res,400,jsonBody({error:'uploadId tidak valid'}));
  if (!Number.isFinite(total) || total < 0 || total > ATTACH_MAX_BYTES) return send(res,413,jsonBody({error:`Lampiran melebihi batas ${Math.floor(ATTACH_MAX_BYTES/1024/1024)} MB`}));
  if (!Number.isFinite(offset) || offset < 0) return send(res,400,jsonBody({error:'offset tidak valid'}));
  let buf;
  try {
    buf = await readBodyBuffer(req, ATTACH_CHUNK_MAX + 1024);
  } catch (e) {
    // client aborted mid-stream: cleanup partial temp
    try { cleanupUpload(uploadId); } catch {}
    return send(res, 400, jsonBody({ error: 'Upload terputus' }));
  }
  if (buf.length > ATTACH_CHUNK_MAX) return send(res,413,jsonBody({error:'Chunk terlalu besar'}));
  const sessionDir = path.join(ATTACH_ROOT, sessionId);
  const upDir = path.join(sessionDir, uploadId);
  ensureDir(upDir);
  let rec = attachmentUploads.get(uploadId);
  if (!rec || (offset === 0 && rec.received > 0)) {
    if (rec) { try { if (rec.tmpPath && fs.existsSync(rec.tmpPath)) fs.unlinkSync(rec.tmpPath); } catch {} }
    const tmpPath = path.join(upDir, 'upload.tmp');
    rec = { sessionId, name: nameRaw, mime, total, received: 0, hash: crypto.createHash('sha256'), tmpPath, finalPath: null, createdAt: Date.now(), lastAt: Date.now() };
    fs.writeFileSync(tmpPath, Buffer.alloc(0), { mode: 0o600 });
    try { fs.chmodSync(tmpPath, 0o600); } catch {}
    attachmentUploads.set(uploadId, rec);
  }
  if (offset !== rec.received) {
    return send(res,409,jsonBody({error:'Offset chunk tidak sesuai', expected: rec.received, got: offset}));
  }
  if (rec.received + buf.length > ATTACH_MAX_BYTES) { cleanupUpload(uploadId); return send(res,413,jsonBody({error:`Lampiran melebihi batas ${Math.floor(ATTACH_MAX_BYTES/1024/1024)} MB`})); }
  if (total && (rec.received + buf.length > total)) { cleanupUpload(uploadId); return send(res,400,jsonBody({error:'Ukuran chunk melebihi total'})); }
  fs.appendFileSync(rec.tmpPath, buf);
  rec.hash.update(buf);
  rec.received += buf.length;
  rec.lastAt = Date.now();
  if (!final) {
    return send(res,200,jsonBody({ok:true, uploadId, received: rec.received, total: rec.total || total }));
  }
  // finalize
  if (total && rec.received !== total) { cleanupUpload(uploadId); return send(res,400,jsonBody({error:'Ukuran final tidak sesuai total', received: rec.received, total})); }
  const digest = rec.hash.digest('hex');
  const safeName = safeSeg(path.basename(nameRaw).replace(/[^\w.\-()+ ]+/g,'_'), 'attachment');
  const finalPath = path.join(upDir, safeName);
  fs.renameSync(rec.tmpPath, finalPath);
  try { fs.chmodSync(finalPath, 0o600); } catch {}
  const manifest = { uploadId, sessionId, name: nameRaw, safeName, mime, size: rec.received, sha256: digest, path: finalPath, createdAt: new Date(rec.createdAt).toISOString(), finalizedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(upDir, 'manifest.json'), JSON.stringify(manifest,null,2), { mode: 0o600 });
  attachmentUploads.delete(uploadId);
  return send(res,200,jsonBody({ok:true, attachment: manifest}));
}

function serveStatic(req, res, pathname) {
  const root = staticRoot();
  let rel = pathname;
  if (rel === '/' || rel === '') rel = '/index.html';
  const safe = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
  let file = path.join(root, safe);
  if (!file.startsWith(root)) return send(res, 403, '{"error":"Forbidden"}');

  // SPA fallback for non-file routes (no extension) when dist/index exists
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    const idx = path.join(root, 'index.html');
    if (fs.existsSync(idx) && !path.extname(pathname)) {
      file = idx;
    } else if (!fs.existsSync(file)) {
      return send(res, 404, '{"error":"Not found"}');
    }
  }

  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  try {
    const data = fs.readFileSync(file);
    res.writeHead(200, secHeaders({ 'Content-Type': type }));
    res.end(data);
  } catch {
    send(res, 404, '{"error":"Not found"}');
  }
}

const mcpManager = createMcpManager({
  backendOrigin: backend.origin,
  backendAuth,
  send,
  jsonBody,
  readBody,
});

const providerManager = createProviderManager({
  backendOrigin: backend.origin,
  backendAuth,
  send,
  jsonBody,
  readBody,
  refreshRuntime: (opts) => mcpManager.refreshOpencodeAgentRuntime(opts),
});

const phantomManager = createPhantomManager({ send, jsonBody, readBody });

const mcpUpdateManager = createMcpUpdateManager({
  send,
  jsonBody,
});

const mcpOperationsManager = createMcpOperationsManager({
  send,
  jsonBody,
  readBody,
});

const mcpConfigIntegration = createMcpConfigIntegration({
  workspaceRoot: __dirname,
  send,
  jsonBody,
});

// --- Session timer (global, server-authoritative per session) ---
// Persisted in /tmp/opencode (approved). Minimal shape per session:
// { turnId, startedAt, finishedAt, finalElapsedMs, updatedAt, status }
const SESSION_TIMER_FILE = path.join(process.env.HOME || '/data/data/com.termux/files/home', '..', 'usr', 'tmp', 'opencode', 'session-timers.json');
const SESSION_TIMER_FILE_RESOLVED = path.resolve(SESSION_TIMER_FILE);

function readSessionTimerStore() {
  try {
    if (!fs.existsSync(SESSION_TIMER_FILE_RESOLVED)) return {};
    const raw = fs.readFileSync(SESSION_TIMER_FILE_RESOLVED, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function writeSessionTimerStore(store) {
  try {
    fs.mkdirSync(path.dirname(SESSION_TIMER_FILE_RESOLVED), { recursive: true });
    const tmp = SESSION_TIMER_FILE_RESOLVED + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
    fs.renameSync(tmp, SESSION_TIMER_FILE_RESOLVED);
  } catch {
    // best-effort persistence
  }
}

function normalizeTimerState(v) {
  const turnId = typeof v?.turnId === 'string' ? v.turnId : null;
  const startedAtRaw = (v?.startedAt === null || v?.startedAt === undefined || v?.startedAt === '') ? NaN : Number(v.startedAt);
  const finishedAtRaw = (v?.finishedAt === null || v?.finishedAt === undefined || v?.finishedAt === '') ? NaN : Number(v.finishedAt);
  const finalRaw = (v?.finalElapsedMs === null || v?.finalElapsedMs === undefined || v?.finalElapsedMs === '') ? NaN : Number(v.finalElapsedMs);
  const startedAt = Number.isFinite(startedAtRaw) && startedAtRaw > 0 ? startedAtRaw : null;
  const finishedAt = Number.isFinite(finishedAtRaw) && finishedAtRaw > 0 ? finishedAtRaw : null;
  const finalElapsedMs = Number.isFinite(finalRaw) && finalRaw >= 0 ? Math.max(0, Math.floor(finalRaw)) : (startedAt && finishedAt ? Math.max(0, Math.floor(finishedAt - startedAt)) : null);
  const status = finishedAt ? 'completed' : (startedAt ? 'running' : 'idle');
  return { turnId, startedAt, finishedAt, finalElapsedMs, status, updatedAt: Date.now() };
}

function getSessionTimerState(sessionId) {
  const store = readSessionTimerStore();
  const raw = store[sessionId];
  if (!raw || typeof raw !== 'object') return { sessionId, turnId: null, startedAt: null, finishedAt: null, finalElapsedMs: null, status: 'idle', updatedAt: Date.now() };
  return { sessionId, ...normalizeTimerState(raw) };
}

function setSessionTimerState(sessionId, patch) {
  const store = readSessionTimerStore();
  const prev = (store[sessionId] && typeof store[sessionId] === 'object') ? store[sessionId] : {};
  const next = normalizeTimerState({ ...prev, ...patch });
  store[sessionId] = next;
  writeSessionTimerStore(store);
  return { sessionId, ...next };
}

async function reconcileSessionTimerWithBackend(sessionId) {
  // Best-effort: if timer is running but backend session is idle, finalize.
  // Uses real backend session detail shape (GET /session/:id -> {data:{time:{idle,updated},outcome,...}}).
  // Never guess giant values: prefer session idle/updated timestamp when it is after startedAt;
  // if session is idle but timestamps are before startedAt (stale running record), finalize as 0ms (unknown)
  // rather than running forever.
  try {
    const state = getSessionTimerState(sessionId);
    if (!state.startedAt || state.finishedAt) return state;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 1500);
    let session = null;
    try {
      const res = await fetch(`${backend.origin}/api/session/${encodeURIComponent(sessionId)}`, {
        headers: { 'Authorization': backendAuth, 'Accept': 'application/json' },
        signal: controller.signal,
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        session = (data && typeof data === 'object' && data.data && typeof data.data === 'object') ? data.data : data;
      }
    } finally {
      clearTimeout(t);
    }
    if (!session || typeof session !== 'object') return getSessionTimerState(sessionId);

    const idle = Number(session?.time?.idle);
    const updated = Number(session?.time?.updated);
    const hasIdle = Number.isFinite(idle) && idle > 0;
    const hasUpdated = Number.isFinite(updated) && updated > 0;
    const startedAt = Number(state.startedAt);

    // Completed/idle if backend reports an idle timestamp after this turn started.
    const idleAfterStart = hasIdle && idle >= startedAt;
    // Stale running record: backend shows no activity at/after start and record is old.
    // Guard with age window so a freshly-started turn isn't finalized before backend marks busy/idle.
    const ageMs = Date.now() - startedAt;
    const staleRunning = hasIdle && idle < startedAt && (!hasUpdated || updated <= startedAt) && ageMs > 120000;

    if (idleAfterStart || staleRunning) {
      let finishedAt;
      if (idleAfterStart) {
        finishedAt = idle;
      } else if (hasUpdated && updated > 0 && updated >= startedAt) {
        finishedAt = updated;
      } else {
        // Stale running record: backend already idle before our recorded start.
        // Finalize as 0ms (unknown duration) rather than fabricating a giant value.
        finishedAt = startedAt;
      }
      const finalElapsedMs = Math.max(0, Math.floor(finishedAt - startedAt));
      return setSessionTimerState(sessionId, { finishedAt, finalElapsedMs, status: 'completed' });
    }

    return getSessionTimerState(sessionId);
  } catch {
    return getSessionTimerState(sessionId);
  }
}

async function handleSessionTimerApi(req, res, url) {
  // Auth same as other /api/ routes (caller already enforces auth before dispatch in this server).
  const sessionId = String(url.searchParams.get('sessionId') || '').trim();
  if (url.pathname === '/api/session-timer' && req.method === 'GET') {
    if (!sessionId) return send(res, 400, jsonBody({ error: 'sessionId required' }));
    const state = await reconcileSessionTimerWithBackend(sessionId);
    return send(res, 200, jsonBody(state));
  }
  if (url.pathname === '/api/session-timer/start' && req.method === 'POST') {
    const body = await readBody(req).catch(() => Buffer.alloc(0));
    let payload = {};
    try { payload = JSON.parse(body.toString('utf8') || '{}'); } catch {}
    const sid = String(payload.sessionId || sessionId || '').trim();
    if (!sid) return send(res, 400, jsonBody({ error: 'sessionId required' }));
    const turnId = typeof payload.turnId === 'string' ? payload.turnId : null;
    const startedAt = Number.isFinite(Number(payload.startedAt)) ? Number(payload.startedAt) : Date.now();
    const prev = getSessionTimerState(sid);
    // New turn or restart: if turnId differs, reset. If same turn already running, keep original start.
    if (prev.turnId && turnId && prev.turnId === turnId && prev.startedAt && !prev.finishedAt) {
      return send(res, 200, jsonBody(getSessionTimerState(sid)));
    }
    const next = setSessionTimerState(sid, { turnId, startedAt, finishedAt: null, finalElapsedMs: null, status: 'running' });
    return send(res, 200, jsonBody(next));
  }
  if (url.pathname === '/api/session-timer/finish' && req.method === 'POST') {
    const body = await readBody(req).catch(() => Buffer.alloc(0));
    let payload = {};
    try { payload = JSON.parse(body.toString('utf8') || '{}'); } catch {}
    const sid = String(payload.sessionId || sessionId || '').trim();
    if (!sid) return send(res, 400, jsonBody({ error: 'sessionId required' }));
    const turnId = typeof payload.turnId === 'string' ? payload.turnId : null;
    const finishedAt = Number.isFinite(Number(payload.finishedAt)) ? Number(payload.finishedAt) : Date.now();
    const prev = getSessionTimerState(sid);
    if (!prev.startedAt) {
      // Unknown start - do not fabricate giant/invalid duration.
      return send(res, 200, jsonBody(setSessionTimerState(sid, { turnId: turnId || prev.turnId, finishedAt: null, finalElapsedMs: null, status: 'completed' })));
    }
    // Idempotent/stable: if same turn already completed with a known final, keep it (first final wins globally).
    if (prev.finishedAt && prev.status === 'completed') {
      const sameTurn = !turnId || !prev.turnId || turnId === prev.turnId;
      const prevKnown = typeof prev.finalElapsedMs === 'number' && prev.finalElapsedMs > 0;
      if (sameTurn && prevKnown) {
        return send(res, 200, jsonBody(prev));
      }
      // allow upgrade from unknown(0/null) to known final for same turn only
      if (sameTurn && !prevKnown) {
        const finalElapsedMs = Math.max(0, Math.floor(finishedAt - prev.startedAt));
        if (finalElapsedMs > 0) {
          const next = setSessionTimerState(sid, { turnId: turnId || prev.turnId, finishedAt, finalElapsedMs, status: 'completed' });
          return send(res, 200, jsonBody(next));
        }
        return send(res, 200, jsonBody(prev));
      }
      // different turn but previous completed - ignore stale finish
      if (!sameTurn) return send(res, 200, jsonBody(prev));
    }
    // If a different turn is running, do not finish it with this stale finish.
    if (turnId && prev.turnId && turnId !== prev.turnId && !prev.finishedAt) {
      return send(res, 200, jsonBody(prev));
    }
    const finalElapsedMs = Math.max(0, Math.floor(finishedAt - prev.startedAt));
    const next = setSessionTimerState(sid, { turnId: turnId || prev.turnId, finishedAt, finalElapsedMs, status: 'completed' });
    return send(res, 200, jsonBody(next));
  }
  return null;
}
// --- end session timer ---
// Layar login awal Konsep A: server terdeteksi otomatis dari alamat yang dibuka,
// tema + bahasa mengikuti pilihan tersimpan (oc-theme/oc-lang di localStorage),
// jadi setelah logout pun tampilannya tetap selaras. Logout hanya menghapus
// cookie sesi, bukan preferensi tema/bahasa.
function loginPageHtml() {
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenCode</title><style>
*{box-sizing:border-box;font-family:system-ui,sans-serif}body{margin:0;min-height:100dvh;display:flex;padding:0;color:var(--tx);background:radial-gradient(120% 60% at 50% 0%,var(--bg2) 0%,var(--bg) 60%)}
.phone{width:100%;min-height:100dvh;border-radius:0;padding:24px 20px;display:flex;flex-direction:column;justify-content:center}.phone>*{width:min(94vw,420px);margin-left:auto;margin-right:auto}background:linear-gradient(165deg,var(--card2),var(--card));border:1px solid var(--bd);box-shadow:inset 0 1px 0 #ffffff2a,0 18px 40px #000a}
.logo{width:52px;height:52px;margin:2px auto 10px;border-radius:16px;display:flex;align-items:center;justify-content:center;font-size:24px;color:#fff;background:linear-gradient(145deg,var(--ac2),var(--ac) 60%,var(--ac3));box-shadow:inset 0 2px 0 #ffffff55,inset 0 -6px 12px #0006,0 10px 22px #0007}
h1{text-align:center;font-size:20px;margin:0}.sub{text-align:center;font-size:12px;color:var(--mut);line-height:1.55;margin:6px 0 0}
.srv{margin-top:18px;border-radius:18px;padding:14px;background:linear-gradient(155deg,var(--card2),var(--card));border:1px solid var(--ac);box-shadow:inset 0 1px 0 #ffffff30}
.top{display:flex;justify-content:space-between;align-items:center}.name{font-weight:800;font-size:14px}
.pill{font-size:10px;font-weight:800;color:#052e16;background:linear-gradient(180deg,#4ade80,#22c55e);border-radius:999px;padding:3px 9px}
.mono{font-family:ui-monospace,monospace;color:var(--ac2);font-size:13px;margin-top:7px;word-break:break-all}
.meta{font-size:11px;color:var(--mut);margin-top:3px}label{display:block;font-size:11px;font-weight:700;margin:16px 2px 6px}
input{width:100%;border-radius:13px;padding:13px;background:var(--inp);border:1px solid var(--bd);color:var(--tx);font-size:14px}
button{width:100%;margin-top:14px;border:0;border-radius:14px;padding:14px;font-weight:850;font-size:15px;color:#fff;background:linear-gradient(180deg,#34d399,#059669);box-shadow:inset 0 1px 0 #ffffff55,0 10px 22px #05966955}
.once{text-align:center;font-size:11px;color:var(--mut);margin-top:10px;line-height:1.5}
.div{display:flex;align-items:center;gap:9px;color:var(--mut);font-size:10px;letter-spacing:.08em;margin:18px 0 10px}
.div:before,.div:after{content:"";flex:1;height:1px;background:var(--bd)}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.m{border-radius:13px;padding:11px;font-size:12px;font-weight:750;background:linear-gradient(155deg,var(--card2),var(--card));border:1px solid var(--bd);cursor:pointer;text-align:left;color:var(--tx);margin:0;box-shadow:inset 0 1px 0 #ffffff1f}
.m small{display:block;font-weight:400;color:var(--mut);font-size:10px;margin-top:2px}
#e{color:#f87171;font-size:12px;text-align:center;min-height:16px;margin-top:8px}
#note{color:var(--ac2);font-size:11px;text-align:center;line-height:1.5;margin-top:10px;min-height:16px}
</style></head><body><form class="phone" id="f"><div class="logo">◆</div><h1 id="t1"></h1><p class="sub" id="t2"></p>
<div class="srv"><div class="top"><span class="name" id="srvname"></span><span class="pill" id="pill"></span></div><div class="mono" id="srvaddr"></div><div class="meta" id="srvmeta"></div></div>
<label id="t3" for="p"></label><input id="p" type="password" required autocomplete="current-password">
<button id="t4" type="submit"></button><div class="once" id="t5"></div><p id="e"></p>
<div class="div" id="t6"></div><div class="grid" id="methods"></div><p id="note"></p></form>
<script>
var THEMES={default:{bg:'#0b0f14',bg2:'#24365e',card:'#101827',card2:'#26365a',bd:'#3b4c70',tx:'#e8edf5',mut:'#9fb0c9',inp:'#0a101d',ac:'#2563eb',ac2:'#38bdf8',ac3:'#1e3a8a'},
aurora:{bg:'#0a0a1f',bg2:'#2b1b4d',card:'#14122e',card2:'#2a2150',bd:'#4c3a7d',tx:'#ece9ff',mut:'#b3a8d9',inp:'#0d0b22',ac:'#7c3aed',ac2:'#22d3ee',ac3:'#3b1470'},
noir:{bg:'#0c0a08',bg2:'#2e2410',card:'#171310',card2:'#2b2113',bd:'#5c4a22',tx:'#f5efe6',mut:'#c9b896',inp:'#100d0a',ac:'#b8912f',ac2:'#d4af37',ac3:'#5c430f'},
ocean:{bg:'#04121f',bg2:'#07304d',card:'#072033',card2:'#0a3350',bd:'#155e75',tx:'#e6f6ff',mut:'#93c5d8',inp:'#041826',ac:'#0284c7',ac2:'#2dd4bf',ac3:'#0c3a5c'},
sakura:{bg:'#1a0f16',bg2:'#3d1630',card:'#251423',card2:'#3d1e38',bd:'#6d3358',tx:'#fff0f6',mut:'#d8a7c3',inp:'#1d101c',ac:'#db2777',ac2:'#fda4af',ac3:'#701a45'},
terang:{bg:'#e8edf2',bg2:'#cfe3d8',card:'#ffffff',card2:'#eef4f0',bd:'#b9c8c0',tx:'#16211c',mut:'#5b6f66',inp:'#f4f6f8',ac:'#059669',ac2:'#0284c7',ac3:'#065f46'}};
var theme='default',langPref='system';
try{theme=localStorage.getItem('oc-theme')||'default';langPref=localStorage.getItem('oc-lang')||'system'}catch(_){}
var pal=THEMES[theme]||THEMES.default;
for(var k in pal)document.documentElement.style.setProperty('--'+k,pal[k]);
var lang=langPref==='en'?'en':langPref==='id'?'id':((navigator.language||'id').toLowerCase().indexOf('id')===0?'id':'en');
document.documentElement.lang=lang;
var host=location.hostname;
var kind=(host==='127.0.0.1'||host==='localhost')?'same':/\.ts\.net$/.test(host)?'tailscale':/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)?'wifi':'network';
var T={id:{t1:'Masuk ke OpenCode',t2:'Server terdeteksi otomatis dari alamat yang kamu buka.',pill:'TERSEDIA',t3:'Password Web UI',t4:'Masuk',t5:'Login hanya sekali di perangkat ini. Berikutnya langsung masuk menu.',t6:'SERVER LAIN',wrong:'Password salah',note:'Masuk dulu ke server ini, lalu tambah server lain di Connections.',srv:{same:'Same Computer',wifi:'Server ini · WiFi',tailscale:'Server ini · Tailscale',network:'Server ini · Network'},meta:{same:'Perangkat ini · API compatible',wifi:'Satu jaringan · API compatible',tailscale:'Lewat tailnet · API compatible',network:'API compatible'},m:[['Network','URL server lain'],['Same Computer','Perangkat ini'],['Scan QR Code','Pindai dari HP utama'],['Tailscale','HP / PC di tailnet'],['Cloud Link','Soon']]},
en:{t1:'Sign in to OpenCode',t2:'The server is detected automatically from the address you opened.',pill:'AVAILABLE',t3:'Web UI password',t4:'Sign in',t5:'You only sign in once on this device. Next time you go straight to the menu.',t6:'OTHER SERVERS',wrong:'Wrong password',note:'Sign in to this server first, then add another server in Connections.',srv:{same:'Same Computer',wifi:'This server · WiFi',tailscale:'This server · Tailscale',network:'This server · Network'},meta:{same:'This device · API compatible',wifi:'Same network · API compatible',tailscale:'Via tailnet · API compatible',network:'API compatible'},m:[['Network','Another server URL'],['Same Computer','This device'],['Scan QR Code','Scan from the main phone'],['Tailscale','Phone / PC on the tailnet'],['Cloud Link','Soon']]}}[lang];
['t1','t2','pill','t3','t4','t5','t6'].forEach(function(id){document.getElementById(id).textContent=T[id]});
document.getElementById('srvname').textContent=T.srv[kind];
document.getElementById('srvaddr').textContent=location.host;
document.getElementById('srvmeta').textContent=T.meta[kind];
var grid=document.getElementById('methods');
T.m.forEach(function(m){var b=document.createElement('button');b.type='button';b.className='m';b.innerHTML=m[0]+'<small>'+m[1]+'</small>';b.onclick=function(){document.getElementById('note').textContent=T.note};grid.appendChild(b)});
document.getElementById('f').onsubmit=async function(ev){ev.preventDefault();var r=await fetch('/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:document.getElementById('p').value})});if(r.ok)location.href='/';else document.getElementById('e').textContent=T.wrong};
</script></body></html>`;
}



const requestHandler = async (req, res) => {
  try {
    const url = new URL(req.url, `http://${HOST}:${PORT}`);

    // Tolak request mutasi lintas-origin dari browser.
    // Izinkan origin publik Tailscale Funnel agar Periksa Sumber installer
    // bisa dipanggil dari browser cloud
    // (https://tailscale-termux-1.tail35fb63.ts.net). Lokal tetap diizinkan.
    // Origin lain tetap ditolak — tidak ada wildcard "*".
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const origin = req.headers.origin;
      const publicOrigin = `https://${PUBLIC_WEBUI_HOST}`;
      const localOrigin = `http://${HOST}:${PORT}`;
      // HP kedua satu WiFi membuka UI dari origin IP LAN-nya sendiri:
      // izinkan origin yang host-nya persis Host request ini (same-origin).
      let sameHostOrigin = false;
      try { sameHostOrigin = Boolean(origin) && new URL(origin).host === (req.headers.host || ''); } catch { sameHostOrigin = false; }
      if (origin && origin !== localOrigin && origin !== publicOrigin && !sameHostOrigin) {
        return send(res, 403, '{"error":"Cross-origin request ditolak"}');
      }
    }

    if (url.pathname === '/login' && req.method === 'GET') {
      res.writeHead(200, secHeaders({'Content-Type':'text/html; charset=utf-8'}));
      return res.end(loginPageHtml());
    }
    if (url.pathname === '/login' && req.method === 'POST') {
      const raw = await readBody(req, 4096);
      let body;
      try { body = JSON.parse(raw); }
      catch { return send(res, 400, '{"error":"JSON tidak valid"}'); }

      const ip = req.socket.remoteAddress;
      const now = Date.now();
      const info = loginFailures.get(ip) || {};
      if (info.lockUntil && now < info.lockUntil) {
        return send(res, 429, '{"error":"Terlalu banyak percobaan. Coba lagi nanti."}');
      }
      const supplied = String(body.password || '');
      const { password: filePassword } = readUnifiedCredentialFresh() || {};
      if (!filePassword) return send(res, 401, '{"error":"Kredensial tidak tersedia. Jalankan oc-start."}');
      const a = Buffer.from(supplied);
      const b = Buffer.from(filePassword);
      const valid = a.length === b.length && crypto.timingSafeEqual(a, b);
      if (!valid) {
        info.count = (info.count || 0) + 1;
        info.windowStart = info.windowStart || now;
        loginFailures.set(ip, info);
        if ((info.count || 0) >= LOGIN_MAX_FAILURES) {
          info.lockUntil = now + LOGIN_LOCK_MS;
        }
        return send(res, 401, '{"error":"Password salah."}');
      }
      loginFailures.delete(ip);
      const credentialId = crypto.createHash('sha256').update(filePassword).digest('hex').slice(0, 8);
      const token = crypto.randomBytes(32).toString('hex');
      const nowMs = Date.now();
      sessions.set(token, { credentialId, createdAt: nowMs, lastSeenAt: nowMs });
      persistSessionStore();
      const maxAgeSec = Math.floor(SESSION_MAX_MS / 1000);
      res.writeHead(200, secHeaders({
        'Content-Type': 'application/json',
        'Set-Cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`
      }));
      return res.end('{"ok":true}');
    }

    if (url.pathname === '/api/change-password' && req.method === 'POST') {
      if (!authenticated(req)) return send(res, 401, '{"error":"Belum login."}');
      const raw = await readBody(req, 4096);
      let body;
      try { body = JSON.parse(raw); }
      catch { return send(res, 400, '{"error":"JSON tidak valid"}'); }
      const current = String(body.current || '');
      const next = String(body.next || '');
      const { password: filePassword } = readUnifiedCredentialFresh() || {};
      const a = Buffer.from(current); const b = Buffer.from(filePassword || '');
      if (!filePassword || a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return send(res, 401, '{"error":"Password sekarang salah."}');
      }
      if (next.length < 8) return send(res, 400, '{"error":"Password baru minimal 8 karakter."}');
      if (next === filePassword) return send(res, 400, '{"error":"Password baru sama dengan password sekarang."}');
      // Tulis ulang unified-credentials atomik, field lain dipertahankan.
      const lines = fs.readFileSync(UNIFIED_CREDENTIALS, 'utf8').split('\n')
        .map((l) => l.startsWith('password=') ? 'password=' + next : l);
      const tmp = UNIFIED_CREDENTIALS + '.tmp';
      fs.writeFileSync(tmp, lines.join('\n'), { mode: 0o600 });
      fs.renameSync(tmp, UNIFIED_CREDENTIALS);
      try { fs.chmodSync(UNIFIED_CREDENTIALS, 0o600); } catch {}
      // Sesi semua perangkat invalid otomatis (credentialId berubah).
      // Backend 4096 di-restart oc-start agar password barunya sinkron.
      setTimeout(() => {
        try {
          const { spawn } = require('node:child_process');
          spawn('oc-start', [], { detached: true, stdio: 'ignore', env: process.env }).unref();
        } catch {}
      }, 800);
      return send(res, 200, '{"ok":true}');
    }

    if (url.pathname === '/logout' && req.method === 'POST') {
      const token = cookies(req)[COOKIE];
      if (token) {
        sessions.delete(token);
        persistSessionStore();
      }
      res.writeHead(200, secHeaders({
        'Content-Type': 'application/json',
        'Set-Cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
      }));
      return res.end('{"ok":true}');
    }

    if (url.pathname.startsWith('/api/')) {
      // URL publik via Tailscale Funnel: tanpa login (bypass selektif per Host).
      // Lokal dan host lain tetap memakai cookie ocweb_session seperti biasa.
      if (!isPublicWebUIHost(req) && !authenticated(req)) {
        return send(res, 401, '{"error":"Login adapter diperlukan"}');
      }

      if (await mcpOperationsManager.handle(req, res, url)) return;
      if (await mcpUpdateManager.handle(req, res, url)) return;
      if (await mcpConfigIntegration.handle(req, res, url)) return;
      if (await providerManager.handle(req, res, url)) return;
      if (await phantomManager.handle(req, res, url)) return;
      if (url.pathname === '/api/preview-file') {
      const fp = url.searchParams.get('path') || '';
      const home = process.env.HOME || '/data/data/com.termux/files/home';
      const resolved = path.resolve(fp);
      if (!resolved.startsWith(home + path.sep) || !/\.(jpe?g|png|webp|gif)$/i.test(resolved) || !fs.existsSync(resolved)) { res.writeHead(404, secHeaders()); return res.end('not found'); }
      const ext = path.extname(resolved).toLowerCase();
      const type = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
      res.writeHead(200, secHeaders({ 'Content-Type': type, 'Cache-Control': 'no-store' }));
      return res.end(fs.readFileSync(resolved));
    }
      if (await mcpManager.handle(req, res, url)) return;

      if (url.pathname === '/api/session-timer' || url.pathname === '/api/session-timer/start' || url.pathname === '/api/session-timer/finish') {
        await handleSessionTimerApi(req, res, url);
        return;
      }

      if (await handleAttachmentUpload(req, res, url)) return;


      // Terminal Termux asli: PTY bash lewat jembatan python3 pty.
      // Start/stream/input/close; sesi mati saat jendela ditutup.
      if (url.pathname.startsWith('/api/terminal/')) {
        if (!globalThis.__ocTerminalSessions) globalThis.__ocTerminalSessions = new Map();
        const sessions = globalThis.__ocTerminalSessions;
        if (url.pathname === '/api/terminal/start' && req.method === 'POST') {
          await readBody(req).catch(() => '');
          const { spawn } = await import('node:child_process');
          const bridge = [
            'import os,pty,select,signal,subprocess,sys',
            'm,s=pty.openpty()',
            'import fcntl,termios,struct',
            'fcntl.ioctl(s,termios.TIOCSWINSZ,struct.pack("HHHH",32,110,0,0))',
            'env=dict(os.environ);env["TERM"]="xterm-256color";env["OC_NATIVE_AUTO_CHECK_DONE"]="1";env["OC_WEB_TERMINAL"]="1"',
            'p=subprocess.Popen(["bash","-i"],stdin=s,stdout=s,stderr=s,env=env,cwd=os.path.expanduser("~"),close_fds=True,start_new_session=True)',
            'os.close(s)',
            'while True:',
            ' r,_,_=select.select([0,m],[],[],0.5)',
            ' if p.poll() is not None and m not in r: break',
            ' for fd in r:',
            '  try: data=os.read(fd,65536)',
            '  except OSError: data=b""',
            '  if not data:',
            '   if fd==0: p.terminate()',
            '   continue',
            '  if fd==0 and data.startswith(b"\\x1b]777;resize;"):',
            '   try:',
            '    _r,_c=data.decode().strip().split(";")[2:4]',
            '    fcntl.ioctl(m,termios.TIOCSWINSZ,struct.pack("HHHH",int(_r),int(_c),0,0))',
            '    os.killpg(p.pid,signal.SIGWINCH)',
            '   except Exception: pass',
            '   continue',
            '  os.write(m if fd==0 else 1,data)',
          ].join('\n');
          const child = spawn('python3', ['-u', '-c', bridge], { cwd: process.env.HOME, env: process.env });
          const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
          const session = { child, clients: new Set(), buffer: [] };
          sessions.set(id, session);
          child.stderr.on('data', (chunk) => {
            const line = `data: ${Buffer.from('[terminal-error] ' + chunk.toString()).toString('base64')}\n\n`;
            session.buffer.push(line);
            for (const client of session.clients) { try { client.write(line); } catch {} }
          });
          child.on('error', (err) => {
            const line = `data: ${Buffer.from('[terminal-spawn-error] ' + String(err && err.message || err)).toString('base64')}\n\n`;
            session.buffer.push(line);
          });
          child.stdout.on('data', (chunk) => {
            const line = `data: ${chunk.toString('base64')}\n\n`;
            session.buffer.push(line);
            if (session.buffer.length > 200) session.buffer.shift();
            for (const client of session.clients) { try { client.write(line); } catch {} }
          });
          child.on('exit', () => {
            for (const client of session.clients) { try { client.write('event: closed\ndata: {}\n\n'); client.end(); } catch {} }
            sessions.delete(id);
          });
          return send(res, 200, jsonBody({ id }));
        }
        if (url.pathname === '/api/terminal/stream' && req.method === 'GET') {
          const session = sessions.get(url.searchParams.get('id') || '');
          if (!session) return send(res, 404, '{"error":"Sesi terminal tidak ditemukan"}');
          res.writeHead(200, secHeaders({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' }));
          for (const line of session.buffer) res.write(line);
          session.clients.add(res);
          req.on('close', () => session.clients.delete(res));
          return;
        }
        if (url.pathname === '/api/terminal/input' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          const session = sessions.get(body.id || '');
          if (!session) return send(res, 404, '{"error":"Sesi terminal tidak ditemukan"}');
          if (typeof body.data === 'string' && body.data.length <= 8192) session.child.stdin.write(body.data);
          return send(res, 200, '{"ok":true}');
        }
        if (url.pathname === '/api/terminal/resize' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          const session = sessions.get(body.id || '');
          if (!session) return send(res, 404, '{"error":"Sesi terminal tidak ditemukan"}');
          const rows = Math.max(5, Math.min(200, Number(body.rows) || 32));
          const cols = Math.max(20, Math.min(400, Number(body.cols) || 110));
          session.child.stdin.write(`\x1b]777;resize;${rows};${cols}\n`);
          return send(res, 200, '{"ok":true}');
        }
        if (url.pathname === '/api/terminal/close' && req.method === 'POST') {
          const body = JSON.parse(await readBody(req) || '{}');
          const session = sessions.get(body.id || '');
          if (session) { try { session.child.kill('SIGTERM'); } catch {} sessions.delete(body.id); }
          return send(res, 200, '{"ok":true}');
        }
        return send(res, 404, '{"error":"Endpoint terminal tidak ditemukan"}');
      }

      if (url.pathname === '/api/connections/same-computer' && req.method === 'GET') {
        return send(res, 200, jsonBody({ data: await sameComputerConnections() }));
      }
      if (url.pathname === '/api/connections/auto' && (req.method === 'GET' || req.method === 'POST')) {
        const payload = await autoConnectStandalone();
        return send(res, 200, jsonBody(payload));
      }
      const connectionPath = connectionApiPath(url.pathname);
      if (connectionPath) {
        const id = connectionPath[1] ? decodeURIComponent(connectionPath[1]) : null;
        const action = connectionPath[2];
        if (!id && req.method === 'GET') {
          return send(res, 200, jsonBody({ data: [...connections.values()].map(publicConnection) }));
        }
        if (req.method === 'POST' && !id) {
          let body;
          try { body = JSON.parse(await readBody(req, 32768)); } catch { return send(res, 400, '{"error":"JSON tidak valid"}'); }
          if (!body.name || !body.serverUrl || !['same-computer', 'network', 'tailscale'].includes(body.connectionType)) return send(res, 400, '{"error":"Data koneksi tidak valid"}');
          let parsed;
          try { parsed = new URL(body.serverUrl); } catch { return send(res, 400, '{"error":"URL server tidak valid"}'); }
          if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return send(res, 400, '{"error":"URL server tidak aman"}');
          const connection = {
            id: crypto.randomUUID(), name: String(body.name).slice(0, 120), connectionType: body.connectionType,
            serverUrl: parsed.origin, scope: String(body.scope || 'default').slice(0, 120), status: 'disconnected',
            createdAt: new Date().toISOString(), lastConnectedAt: null,
            authenticationType: body.authenticationType || 'none', secret: body.secret || null,
          };
          connections.set(connection.id, connection);
          persistConnections();
          return send(res, 201, jsonBody({ data: publicConnection(connection) }));
        }
        const connection = id ? connections.get(id) : null;
        if (!connection) return send(res, 404, '{"error":"Koneksi tidak ditemukan"}');
        if (req.method === 'GET') return send(res, 200, jsonBody({ data: publicConnection(connection) }));
        if (req.method === 'PUT') {
          let body;
          try { body = JSON.parse(await readBody(req, 32768)); } catch { return send(res, 400, '{"error":"JSON tidak valid"}'); }
          if (body.name !== undefined) connection.name = String(body.name).slice(0, 120);
          if (body.serverUrl !== undefined) {
            let parsed;
            try { parsed = new URL(body.serverUrl); } catch { return send(res, 400, '{"error":"URL server tidak valid"}'); }
            if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return send(res, 400, '{"error":"URL server tidak aman"}');
            connection.serverUrl = parsed.origin;
          }
          if (body.scope !== undefined) connection.scope = String(body.scope).slice(0, 120);
          if (body.authenticationType !== undefined) connection.authenticationType = body.authenticationType;
          if (body.secret !== undefined) connection.secret = body.secret || null;
          persistConnections();
          return send(res, 200, jsonBody({ data: publicConnection(connection) }));
        }
        if (req.method === 'DELETE') {
          if (connection.id === AUTO_CONNECTION_ID) {
            return send(res, 409, '{"error":"Koneksi otomatis tidak dapat dihapus; putuskan lewat Disconnect"}');
          }
          connections.delete(id); persistConnections(); return send(res, 204, '');
        }
        if (req.method === 'POST' && action === 'disconnect') {
          connection.status = 'disconnected';
          if (connection.id === AUTO_CONNECTION_ID) connection.autoPaused = true;
          persistConnections();
          return send(res, 200, jsonBody({ data: publicConnection(connection) }));
        }
        if (req.method === 'POST' && (action === 'test' || action === 'connect')) {
          const secret = secretForConnection(connection);
          const mode = connection.credentialSource === 'file' ? 'standalone' : connection.connectionType;
          const result = await probeConnection(connection.serverUrl, secret, connection.connectionType, { mode });
          if (action === 'connect') {
            const healthy = result.apiCompatibility === 'compatible' || result.apiCompatibility === 'partial';
            connection.status = healthy ? 'connected' : 'error';
            if (connection.id === AUTO_CONNECTION_ID) connection.autoPaused = false;
            if (healthy) connection.lastConnectedAt = new Date().toISOString();
            persistConnections();
          }
          return send(res, result.ok || result.reachable ? 200 : 502, jsonBody({ data: action === 'test' ? result : publicConnection(connection), result }));
        }
        return send(res, 405, '{"error":"Method tidak didukung"}');
      }

      // Phase 4P.90: ekspor transkrip otomatis ke Working Directory sesi.
      // Ditulis oleh adapter (bukan browser) agar path absolut, atomic rename,
      // dan pengecekan izin filesystem dapat dilakukan dengan benar.
      if (url.pathname === '/api/transcript/sync') {
        if (req.method !== 'POST') {
          return send(res, 405, '{"error":"Method tidak didukung"}');
        }
        let body;
        try {
          body = JSON.parse(await readBody(req, 4096));
        } catch {
          return send(res, 400, '{"error":"JSON tidak valid","code":"INVALID_JSON"}');
        }
        try {
          const result = await transcriptStore.syncSessionTranscriptLocked({
            backendOrigin: backend.origin,
            backendAuth,
            sessionID: body?.sessionID,
          });
          return send(res, 200, jsonBody({ data: result }));
        } catch (error) {
          if (error instanceof transcriptStore.TranscriptError) {
            return send(res, error.status || 500, jsonBody({
              error: error.message,
              code: error.code,
            }));
          }
          console.error('[WEBUI] Transcript gagal:', error?.message || error);
          return send(res, 500, '{"error":"Gagal membuat transkrip","code":"TRANSCRIPT_FAILED"}');
        }
      }

      // Penemuan default Home root (Opsi A R5.5.2): endpoint khusus yang tidak
      // memerlukan location[directory]. Hanya mengembalikan root Home yang sah,
      // tidak menerima path bebas → tidak ada bypass untuk membaca direktori
      // arbitrer. Autentikasi sudah dipastikan oleh pemeriksaan /api/ di atas.
      if (url.pathname === '/api/webui/compact-settings' && req.method === 'GET') {
        const sessionID = String(url.searchParams.get('sessionID') || '').trim();
        if (!sessionID) return send(res, 400, jsonBody({ error: 'sessionID wajib' }));
        let store = { version: 1, sessions: {} };
        try {
          if (fs.existsSync(COMPACT_SETTINGS_STORE)) {
            const parsed = JSON.parse(fs.readFileSync(COMPACT_SETTINGS_STORE, 'utf8'));
            if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
              store = { version: 1, sessions: parsed.sessions };
            }
          }
        } catch {}
        const raw = store.sessions[sessionID];
        const autoEnabled = raw?.autoEnabled === true;
        const thresholdPct = Number.isFinite(Number(raw?.thresholdPct))
          ? Math.min(100, Math.max(35, Math.round(Number(raw.thresholdPct))))
          : 75;
        return send(res, 200, jsonBody({ sessionID, autoEnabled, thresholdPct, source: 'adapter-state-file' }));
      }

      if (url.pathname === '/api/webui/compact-settings' && req.method === 'PUT') {
        let body;
        try { body = JSON.parse(await readBody(req, 16384)); }
        catch { return send(res, 400, jsonBody({ error: 'JSON tidak valid' })); }
        const sessionID = String(body?.sessionID || '').trim();
        if (!sessionID) return send(res, 400, jsonBody({ error: 'sessionID wajib' }));
        const autoEnabled = body?.autoEnabled === true;
        const thresholdPct = Math.min(100, Math.max(35, Math.round(Number(body?.thresholdPct ?? 75))));
        let store = { version: 1, sessions: {} };
        try {
          if (fs.existsSync(COMPACT_SETTINGS_STORE)) {
            const parsed = JSON.parse(fs.readFileSync(COMPACT_SETTINGS_STORE, 'utf8'));
            if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
              store = { version: 1, sessions: parsed.sessions };
            }
          }
        } catch {}
        store.sessions[sessionID] = { autoEnabled, thresholdPct, updatedAt: Date.now() };
        try {
          fs.mkdirSync(path.dirname(COMPACT_SETTINGS_STORE), { recursive: true });
          const tmp = COMPACT_SETTINGS_STORE + '.tmp-' + process.pid + '-' + Date.now();
          fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
          fs.renameSync(tmp, COMPACT_SETTINGS_STORE);
        } catch (err) {
          return send(res, 500, jsonBody({ error: 'Gagal menyimpan compact settings: ' + (err?.message || 'unknown') }));
        }
        return send(res, 200, jsonBody({ sessionID, autoEnabled, thresholdPct, source: 'adapter-state-file' }));
      }

      if (url.pathname === '/api/fs/default-location' && req.method === 'GET') {
        let homeDir = process.env.HOME || '/data/data/com.termux/files/home';
        try {
          const upstream = await fetch(`${backend.origin}/api/fs/list`, {
            method: 'GET',
            headers: { 'Authorization': backendAuth, 'Accept': 'application/json' },
          });
          if (upstream.ok) {
            const body = await upstream.json();
            if (
              body &&
              body.location &&
              typeof body.location.directory === 'string' &&
              body.location.directory
            ) {
              homeDir = body.location.directory;
            }
          }
        } catch {}
        return send(res, 200, jsonBody({ location: { directory: homeDir }, data: [] }));
      }

      // Work Explorer: buat file kosong secara eksklusif.
      if (url.pathname === '/api/fs/create') {
        if (req.method !== 'POST') {
          return send(res, 405, jsonBody({ error: 'Method tidak didukung' }));
        }

        let body;
        try {
          body = JSON.parse(await readBody(req, 16384));
        } catch {
          return send(res, 400, jsonBody({ error: 'JSON tidak valid' }));
        }

        const sourcePath = body?.sourcePath;
        if (
          typeof sourcePath !== 'string' ||
          !path.isAbsolute(sourcePath) ||
          path.resolve(sourcePath) !== sourcePath ||
          /[\x00-\x1f\x7f]/.test(sourcePath)
        ) {
          return send(res, 400, jsonBody({ error: 'Path file tidak valid' }));
        }

        const fileName = path.basename(sourcePath);
        const parentInput = path.dirname(sourcePath);
        const lowerName = fileName.toLowerCase();
        const sensitiveNames = new Set([
          '.ssh', '.gnupg', '.aws', '.kube', '.config',
          '.netrc', '.npmrc', '.pypirc', '.docker',
          '.git-credentials', 'id_rsa', 'id_ed25519',
        ]);

        if (
          !fileName ||
          fileName === '.' ||
          fileName === '..' ||
          fileName.trim() !== fileName ||
          /[\/\\\x00-\x1f\x7f]/.test(fileName) ||
          sensitiveNames.has(lowerName) ||
          lowerName.startsWith('.env') ||
          lowerName.endsWith('.pem') ||
          lowerName.endsWith('.key') ||
          lowerName.endsWith('.p12') ||
          lowerName.endsWith('.pfx')
        ) {
          return send(res, 403, jsonBody({ error: 'Nama file tidak diizinkan' }));
        }

        // Tanpa parameter "path": policy memvalidasi direktori induk.
        const policyQuery = new URLSearchParams({
          'location[directory]': parentInput,
        });
        const policy = fsPolicy.evaluateFsPolicy(
          '/api/fs/create',
          `?${policyQuery.toString()}`
        );

        if (policy.blocked) {
          return send(res, policy.status || 403, jsonBody({
            error: 'Lokasi ditolak oleh filesystem policy',
            reason: policy.reason,
          }));
        }

        let handle = null;
        try {
          const canonicalParent = policy.locationReal;
          if (
            !canonicalParent ||
            path.dirname(path.join(canonicalParent, fileName)) !== canonicalParent ||
            await fs.promises.realpath(parentInput) !== canonicalParent
          ) {
            return send(res, 403, jsonBody({ error: 'Direktori tidak canonical' }));
          }

          const target = path.join(canonicalParent, fileName);

          // Pemeriksaan awal untuk pesan yang jelas; wx tetap menjadi
          // perlindungan atomik terhadap race dan symlink.
          try {
            await fs.promises.lstat(target);
            return send(res, 409, jsonBody({
              error: 'File sudah ada. Tidak ada file yang ditimpa.',
              code: 'FILE_EXISTS',
            }));
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }

          handle = await fs.promises.open(target, 'wx', 0o600);
          await handle.sync();
          await handle.close();
          handle = null;

          return send(res, 201, jsonBody({
            ok: true,
            path: target,
            bytes: 0,
          }));
        } catch (error) {
          if (handle) {
            try { await handle.close(); } catch {}
          }

          const code = error?.code;
          if (code === 'EEXIST') {
            return send(res, 409, jsonBody({
              error: 'File sudah ada. Tidak ada file yang ditimpa.',
              code: 'FILE_EXISTS',
            }));
          }
          if (code === 'ENOENT') {
            return send(res, 404, jsonBody({ error: 'Direktori tujuan tidak ditemukan' }));
          }
          if (code === 'EACCES' || code === 'EPERM') {
            return send(res, 403, jsonBody({ error: 'Izin filesystem ditolak' }));
          }

          console.error('[WORK-EXPLORER] Create gagal:', code || error?.message);
          return send(res, 500, jsonBody({ error: 'Pembuatan file gagal' }));
        }
      }

      // Work Explorer: simpan teks ke file yang sudah ada.
      // SHA-256 mencegah perubahan eksternal tertimpa tanpa konfirmasi.

      // Work Explorer: baca byte asli untuk HEX/XOR. Read-only.
      if (url.pathname === '/api/fs/bytes') {
        if (req.method !== 'POST') {
          return send(res, 405, jsonBody({ error: 'Method tidak didukung' }));
        }

        let body;
        try {
          body = JSON.parse(await readBody(req, 16384));
        } catch {
          return send(res, 400, jsonBody({ error: 'JSON tidak valid' }));
        }

        const sourcePath = body?.sourcePath;
        if (
          typeof sourcePath !== 'string' ||
          !path.isAbsolute(sourcePath) ||
          path.resolve(sourcePath) !== sourcePath ||
          /[\x00-\x1f\x7f]/.test(sourcePath)
        ) {
          return send(res, 400, jsonBody({ error: 'Path file tidak valid' }));
        }

        const fileName = path.basename(sourcePath);
        const parentInput = path.dirname(sourcePath);
        const lowerName = fileName.toLowerCase();
        const sensitiveNames = new Set([
          '.ssh', '.gnupg', '.aws', '.kube', '.config',
          '.netrc', '.npmrc', '.pypirc', '.docker',
          '.git-credentials', 'id_rsa', 'id_ed25519',
        ]);

        if (
          !fileName ||
          sensitiveNames.has(lowerName) ||
          lowerName.startsWith('.env') ||
          lowerName.endsWith('.pem') ||
          lowerName.endsWith('.key') ||
          lowerName.endsWith('.p12') ||
          lowerName.endsWith('.pfx')
        ) {
          return send(res, 403, jsonBody({ error: 'File termasuk kategori sensitif' }));
        }

        const policyQuery = new URLSearchParams({
          'location[directory]': parentInput,
          path: fileName,
        });
        const policy = fsPolicy.evaluateFsPolicy(
          '/api/fs/bytes',
          `?${policyQuery.toString()}`
        );

        if (policy.blocked) {
          return send(res, policy.status || 403, jsonBody({
            error: 'Path ditolak oleh filesystem policy',
            reason: policy.reason,
          }));
        }

        let handle = null;
        try {
          const canonicalParent = policy.locationReal;
          const target = path.join(canonicalParent || '', fileName);

          if (
            !canonicalParent ||
            path.dirname(target) !== canonicalParent ||
            policy.targetReal !== target ||
            await fs.promises.realpath(parentInput) !== canonicalParent
          ) {
            return send(res, 403, jsonBody({ error: 'Path tidak canonical' }));
          }

          const before = await fs.promises.lstat(target);
          if (
            before.isSymbolicLink() ||
            !before.isFile() ||
            await fs.promises.realpath(target) !== target
          ) {
            return send(res, 403, jsonBody({
              error: 'Hanya file reguler tanpa symlink yang dapat dibaca',
            }));
          }

          if (before.size > 20 * 1024 * 1024) {
            return send(res, 413, jsonBody({ error: 'File melebihi batas 20 MiB' }));
          }

          const noFollow = fs.constants.O_NOFOLLOW || 0;
          handle = await fs.promises.open(target, fs.constants.O_RDONLY | noFollow);

          const opened = await handle.stat();
          if (
            !opened.isFile() ||
            opened.dev !== before.dev ||
            opened.ino !== before.ino
          ) {
            return send(res, 409, jsonBody({
              error: 'Identitas file berubah saat dibuka',
            }));
          }

          if (opened.size > 20 * 1024 * 1024) {
            return send(res, 413, jsonBody({ error: 'File melebihi batas 20 MiB' }));
          }

          const bytes = await handle.readFile();
          if (bytes.byteLength > 20 * 1024 * 1024) {
            return send(res, 413, jsonBody({ error: 'File melebihi batas 20 MiB' }));
          }

          const after = await fs.promises.lstat(target);
          if (
            after.isSymbolicLink() ||
            after.dev !== opened.dev ||
            after.ino !== opened.ino
          ) {
            return send(res, 409, jsonBody({
              error: 'Identitas file berubah selama pembacaan',
            }));
          }

          await handle.close();
          handle = null;

          res.writeHead(200, secHeaders({
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(bytes.byteLength),
            'Cache-Control': 'no-store',
          }));
          return res.end(bytes);
        } catch (error) {
          const code = error?.code;
          if (code === 'ENOENT') {
            return send(res, 404, jsonBody({ error: 'File tidak ditemukan' }));
          }
          if (code === 'ELOOP') {
            return send(res, 403, jsonBody({ error: 'Symlink tidak diizinkan' }));
          }
          if (code === 'EACCES' || code === 'EPERM') {
            return send(res, 403, jsonBody({ error: 'Izin filesystem ditolak' }));
          }
          console.error('[WORK-EXPLORER] HEX read gagal:', code || error?.message);
          return send(res, 500, jsonBody({ error: 'Pembacaan byte gagal' }));
        } finally {
          if (handle) {
            try { await handle.close(); } catch {}
          }
        }
      }

      if (url.pathname === '/api/fs/write') {
        if (req.method !== 'POST') {
          return send(res, 405, jsonBody({ error: 'Method tidak didukung' }));
        }

        let body;
        try {
          body = JSON.parse(await readBody(req, 48 * 1024 * 1024));
        } catch {
          return send(res, 400, jsonBody({ error: 'JSON tidak valid atau request terlalu besar' }));
        }

        const sourcePath = body?.sourcePath;
        const content = body?.content;
        const expectedHash = body?.expectedHash;

        if (
          typeof sourcePath !== 'string' ||
          !path.isAbsolute(sourcePath) ||
          path.resolve(sourcePath) !== sourcePath ||
          /[\x00-\x1f\x7f]/.test(sourcePath) ||
          typeof content !== 'string' ||
          typeof expectedHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(expectedHash)
        ) {
          return send(res, 400, jsonBody({ error: 'Data penyimpanan tidak valid' }));
        }

        if (Buffer.byteLength(content, 'utf8') > 20 * 1024 * 1024) {
          return send(res, 413, jsonBody({ error: 'Ukuran teks melebihi batas 20 MiB' }));
        }

        const fileName = path.basename(sourcePath);
        const lowerName = fileName.toLowerCase();
        const sensitiveNames = new Set([
          '.ssh', '.gnupg', '.aws', '.kube', '.config',
          '.netrc', '.npmrc', '.pypirc', '.docker',
          '.git-credentials', 'id_rsa', 'id_ed25519',
        ]);

        if (
          sensitiveNames.has(lowerName) ||
          lowerName.startsWith('.env') ||
          lowerName.endsWith('.pem') ||
          lowerName.endsWith('.key') ||
          lowerName.endsWith('.p12') ||
          lowerName.endsWith('.pfx')
        ) {
          return send(res, 403, jsonBody({ error: 'File termasuk kategori sensitif' }));
        }

        const parentInput = path.dirname(sourcePath);
        const policyQuery = new URLSearchParams({
          'location[directory]': parentInput,
          path: fileName,
        });
        const policy = fsPolicy.evaluateFsPolicy(
          '/api/fs/write',
          `?${policyQuery.toString()}`
        );

        if (policy.blocked) {
          return send(res, policy.status || 403, jsonBody({
            error: 'Path ditolak oleh filesystem policy',
            reason: policy.reason,
          }));
        }

        let tempPath = null;
        let tempHandle = null;

        try {
          const canonicalParent = policy.locationReal;
          const target = path.join(canonicalParent, fileName);

          if (
            path.dirname(target) !== canonicalParent ||
            policy.targetReal !== target ||
            await fs.promises.realpath(parentInput) !== canonicalParent
          ) {
            return send(res, 403, jsonBody({ error: 'Path tidak canonical' }));
          }

          const sourceStat = await fs.promises.lstat(target);
          if (
            sourceStat.isSymbolicLink() ||
            !sourceStat.isFile() ||
            await fs.promises.realpath(target) !== target
          ) {
            return send(res, 403, jsonBody({
              error: 'Hanya file reguler tanpa symlink yang dapat disimpan',
            }));
          }

          const currentBytes = await fs.promises.readFile(target);
          const currentHash = crypto.createHash('sha256').update(currentBytes).digest('hex');

          if (currentHash !== expectedHash) {
            return send(res, 409, jsonBody({
              error: 'File berubah sejak dibuka. Muat ulang sebelum menyimpan.',
              code: 'FILE_CHANGED',
            }));
          }

          const newBytes = Buffer.from(content, 'utf8');
          const tempName = `.${fileName}.save-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
          tempPath = path.join(canonicalParent, tempName);

          // wx: file sementara harus benar-benar baru, tidak boleh menimpa.
          tempHandle = await fs.promises.open(tempPath, 'wx', sourceStat.mode & 0o777);
          await tempHandle.writeFile(newBytes);
          await tempHandle.sync();
          await tempHandle.close();
          tempHandle = null;

          // Periksa ulang identitas inode dan isi sumber sebelum penggantian.
          const latestStat = await fs.promises.lstat(target);
          if (
            latestStat.isSymbolicLink() ||
            !latestStat.isFile() ||
            latestStat.dev !== sourceStat.dev ||
            latestStat.ino !== sourceStat.ino
          ) {
            return send(res, 409, jsonBody({
              error: 'Identitas file berubah selama penyimpanan',
              code: 'FILE_CHANGED',
            }));
          }

          const latestBytes = await fs.promises.readFile(target);
          const latestHash = crypto.createHash('sha256').update(latestBytes).digest('hex');
          if (latestHash !== expectedHash) {
            return send(res, 409, jsonBody({
              error: 'Isi file berubah selama penyimpanan',
              code: 'FILE_CHANGED',
            }));
          }

          await fs.promises.rename(tempPath, target);
          tempPath = null;

          return send(res, 200, jsonBody({
            ok: true,
            bytes: newBytes.length,
          }));
        } catch (error) {
          const code = error?.code;
          if (code === 'ENOENT') {
            return send(res, 404, jsonBody({ error: 'File atau direktori tidak ditemukan' }));
          }
          if (code === 'EACCES' || code === 'EPERM') {
            return send(res, 403, jsonBody({ error: 'Izin filesystem ditolak' }));
          }
          console.error('[WORK-EXPLORER] Save gagal:', code || error?.message);
          return send(res, 500, jsonBody({ error: 'Penyimpanan file gagal' }));
        } finally {
          if (tempHandle) {
            try { await tempHandle.close(); } catch {}
          }
          if (tempPath) {
            try { await fs.promises.unlink(tempPath); } catch {}
          }
        }
      }

      // Work Explorer: rename lokal dengan root policy dan canonical parent.
      // Route ini ditangani adapter, tidak diteruskan ke backend OpenCode.
      if (url.pathname === '/api/fs/rename') {
        if (req.method !== 'POST') {
          return send(res, 405, jsonBody({ error: 'Method tidak didukung' }));
        }

        let body;
        try {
          body = JSON.parse(await readBody(req, 16384));
        } catch {
          return send(res, 400, jsonBody({ error: 'JSON tidak valid' }));
        }

        const sourcePath = body?.sourcePath;
        const newName = body?.newName;

        if (
          typeof sourcePath !== 'string' ||
          !path.isAbsolute(sourcePath) ||
          path.resolve(sourcePath) !== sourcePath ||
          /[\x00-\x1f\x7f]/.test(sourcePath)
        ) {
          return send(res, 400, jsonBody({ error: 'Path sumber tidak valid' }));
        }

        if (
          typeof newName !== 'string' ||
          !newName ||
          newName !== newName.trim() ||
          newName === '.' ||
          newName === '..' ||
          newName.includes('/') ||
          newName.includes('\\') ||
          /[\x00-\x1f\x7f]/.test(newName) ||
          Buffer.byteLength(newName, 'utf8') > 255
        ) {
          return send(res, 400, jsonBody({ error: 'Nama tujuan tidak valid' }));
        }

        // Proteksi nama sensitif pada sisi server, bukan hanya UI.
        const lowerName = newName.toLowerCase();
        const sensitiveNames = new Set([
          '.ssh', '.gnupg', '.aws', '.kube', '.config',
          '.netrc', '.npmrc', '.pypirc', '.docker',
          '.git-credentials', 'id_rsa', 'id_ed25519',
        ]);
        if (
          sensitiveNames.has(lowerName) ||
          lowerName.startsWith('.env') ||
          lowerName.endsWith('.pem') ||
          lowerName.endsWith('.key') ||
          lowerName.endsWith('.p12') ||
          lowerName.endsWith('.pfx')
        ) {
          return send(res, 403, jsonBody({ error: 'Nama tujuan termasuk kategori sensitif' }));
        }

        const parentInput = path.dirname(sourcePath);
        const oldName = path.basename(sourcePath);

        if (!oldName || oldName === '.' || oldName === path.sep) {
          return send(res, 400, jsonBody({ error: 'Sumber tidak boleh berupa root' }));
        }

        // Evaluasi policy menggunakan parent + basename, bukan path tujuan bebas.
        const policyQuery = new URLSearchParams({
          'location[directory]': parentInput,
          path: oldName,
        });

        const policy = fsPolicy.evaluateFsPolicy(
          '/api/fs/rename',
          `?${policyQuery.toString()}`
        );

        if (policy.blocked) {
          return send(res, policy.status || 403, jsonBody({
            error: 'Path sumber ditolak oleh filesystem policy',
            reason: policy.reason,
          }));
        }

        try {
          const canonicalParent = policy.locationReal;
          const source = path.join(canonicalParent, oldName);
          const destination = path.join(canonicalParent, newName);

          // Pastikan path yang divalidasi benar-benar objek yang akan di-rename.
          if (
            path.dirname(source) !== canonicalParent ||
            path.dirname(destination) !== canonicalParent ||
            policy.targetReal !== source
          ) {
            return send(res, 403, jsonBody({
              error: 'Path sumber tidak canonical atau merupakan symlink',
            }));
          }

          const parentStat = await fs.promises.stat(canonicalParent);
          if (!parentStat.isDirectory()) {
            return send(res, 400, jsonBody({ error: 'Parent bukan direktori' }));
          }

          const sourceStat = await fs.promises.lstat(source);
          if (
            sourceStat.isSymbolicLink() ||
            (!sourceStat.isFile() && !sourceStat.isDirectory())
          ) {
            return send(res, 403, jsonBody({
              error: 'Symlink atau tipe filesystem khusus tidak dapat di-rename',
            }));
          }

          if (oldName === newName) {
            return send(res, 200, jsonBody({ ok: true, name: newName, unchanged: true }));
          }

          // Collision check: jangan pernah sengaja mengganti entri yang sudah ada.
          try {
            await fs.promises.lstat(destination);
            return send(res, 409, jsonBody({
              error: 'Nama tujuan sudah digunakan',
              code: 'DESTINATION_EXISTS',
            }));
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }

          // Source dan destination berada dalam parent canonical yang sama.
          // GNU mv -T -n menggunakan no-clobber untuk mencegah
          // destination yang sudah ada tertimpa.
          const { execFile } = await import('node:child_process');
          const mvBin = '/data/data/com.termux/files/usr/bin/mv';

          let mvError = null;
          await new Promise((resolve) => {
            execFile(
              mvBin,
              ['-T', '-n', '--', source, destination],
              { encoding: 'utf8' },
              (error) => {
                mvError = error || null;
                resolve();
              }
            );
          });

          // Verifikasi hasil, bukan hanya exit code mv:
          // GNU mv -n dapat melewati operasi tanpa exit code gagal.
          let sourceAfter = null;
          try {
            sourceAfter = await fs.promises.lstat(source);
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }

          let destinationAfter = null;
          try {
            destinationAfter = await fs.promises.lstat(destination);
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }

          if (sourceAfter) {
            if (destinationAfter) {
              return send(res, 409, jsonBody({
                error: 'Nama tujuan sudah digunakan',
                code: 'DESTINATION_EXISTS',
              }));
            }
            if (mvError) throw mvError;
            throw Object.assign(new Error('Rename tidak terlaksana'), { code: 'EIO' });
          }

          // Pastikan tujuan benar-benar inode sumber yang diperiksa.
          if (
            !destinationAfter ||
            destinationAfter.dev !== sourceStat.dev ||
            destinationAfter.ino !== sourceStat.ino
          ) {
            throw Object.assign(new Error('Identitas hasil rename tidak cocok'), { code: 'EIO' });
          }


          return send(res, 200, jsonBody({
            ok: true,
            name: newName,
          }));
        } catch (error) {
          const code = error?.code;
          if (code === 'ENOENT') {
            return send(res, 404, jsonBody({ error: 'Sumber tidak ditemukan' }));
          }
          if (code === 'EEXIST' || code === 'ENOTEMPTY') {
            return send(res, 409, jsonBody({
              error: 'Nama tujuan sudah digunakan',
              code: 'DESTINATION_EXISTS',
            }));
          }
          if (code === 'EACCES' || code === 'EPERM') {
            return send(res, 403, jsonBody({ error: 'Izin filesystem ditolak' }));
          }
          console.error('[WORK-EXPLORER] Rename gagal:', code || error?.message);
          return send(res, 500, jsonBody({ error: 'Operasi rename gagal' }));
        }
      }


      // Work Explorer recursive copy route.

      // Work Explorer: Delete dengan validasi canonical path dan root policy.
      if (url.pathname === '/api/fs/delete') {
        if (req.method !== 'POST') {
          return send(res, 405, jsonBody({ error: 'Method tidak didukung' }));
        }

        let body;
        try {
          body = JSON.parse(await readBody(req, 16384));
        } catch {
          return send(res, 400, jsonBody({ error: 'JSON tidak valid' }));
        }

        const sourcePath = body?.sourcePath;
        if (
          typeof sourcePath !== 'string' ||
          !path.isAbsolute(sourcePath) ||
          path.resolve(sourcePath) !== sourcePath ||
          /[\x00-\x1f\x7f]/.test(sourcePath)
        ) {
          return send(res, 400, jsonBody({ error: 'Path sumber tidak valid' }));
        }

        const sourceName = path.basename(sourcePath);
        const parentInput = path.dirname(sourcePath);

        if (!sourceName || sourcePath === parentInput) {
          return send(res, 403, jsonBody({ error: 'Root tidak dapat dihapus' }));
        }

        // Proteksi tiga root sistem; session workspace root juga dilindungi
        // pada handler frontend sebelum request dikirim.
        const protectedRoots = new Set([
          '/data/data/com.termux/files/home',
          '/storage/emulated/0',
          '/data/data/com.termux/files/usr/var/lib/proot-distro/containers/ubuntu/rootfs',
        ].map((item) => path.resolve(item)));

        if (protectedRoots.has(sourcePath)) {
          return send(res, 403, jsonBody({ error: 'Root sistem tidak dapat dihapus' }));
        }

        const sensitiveName = (name) => {
          const n = String(name).toLowerCase();
          return [
            '.ssh', '.gnupg', '.aws', '.kube', '.config', '.netrc',
            '.npmrc', '.pypirc', '.docker', '.git-credentials',
            'id_rsa', 'id_ed25519',
          ].includes(n) ||
            n.startsWith('.env') ||
            ['.pem', '.key', '.p12', '.pfx'].some((suffix) => n.endsWith(suffix));
        };

        if (sensitiveName(sourceName)) {
          return send(res, 403, jsonBody({ error: 'Entri sumber termasuk kategori sensitif' }));
        }

        const policyQuery = new URLSearchParams({
          'location[directory]': parentInput,
          path: sourceName,
        });

        const policy = fsPolicy.evaluateFsPolicy(
          '/api/fs/delete',
          `?${policyQuery.toString()}`
        );

        if (
          policy.blocked ||
          !policy.root ||
          !policy.locationReal ||
          !policy.targetReal
        ) {
          return send(res, policy.status || 403, jsonBody({
            error: 'Path sumber ditolak filesystem policy',
            reason: policy.reason,
          }));
        }

        try {
          const parent = policy.locationReal;
          const source = path.join(parent, sourceName);

          if (
            path.dirname(source) !== parent ||
            policy.targetReal !== source ||
            protectedRoots.has(source)
          ) {
            return send(res, 403, jsonBody({
              error: 'Path tidak canonical, symlink, atau root dilindungi',
            }));
          }

          const parentStat = await fs.promises.stat(parent);
          if (!parentStat.isDirectory()) {
            return send(res, 400, jsonBody({ error: 'Parent bukan direktori' }));
          }

          const sourceStat = await fs.promises.lstat(source);
          if (
            sourceStat.isSymbolicLink() ||
            (!sourceStat.isFile() && !sourceStat.isDirectory())
          ) {
            return send(res, 403, jsonBody({
              error: 'Symlink atau objek filesystem khusus tidak dapat dihapus',
            }));
          }

          // Periksa isi folder sebelum recursive delete:
          // symlink, objek khusus, nama sensitif, dan struktur ekstrem ditolak.
          const inspect = async (target, depth, limits) => {
            if (depth > 64) {
              throw Object.assign(new Error('Struktur folder terlalu dalam'), { code: 'E2BIG' });
            }
            if (++limits.count > 20000) {
              throw Object.assign(new Error('Melebihi batas 20.000 item'), { code: 'E2BIG' });
            }

            const st = await fs.promises.lstat(target);
            if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
              throw Object.assign(new Error('Symlink atau objek khusus ditemukan'), { code: 'EACCES' });
            }

            if (st.isDirectory()) {
              for (const child of await fs.promises.readdir(target)) {
                if (sensitiveName(child)) {
                  throw Object.assign(new Error('Entri sensitif ditemukan: ' + child), { code: 'EACCES' });
                }
                await inspect(path.join(target, child), depth + 1, limits);
              }
            }
          };

          if (sourceStat.isDirectory()) {
            await inspect(source, 0, { count: 0 });
          }

          // Pemeriksaan ulang identitas objek tepat sebelum penghapusan.
          const beforeRemove = await fs.promises.lstat(source);
          if (
            beforeRemove.isSymbolicLink() ||
            beforeRemove.dev !== sourceStat.dev ||
            beforeRemove.ino !== sourceStat.ino ||
            beforeRemove.isDirectory() !== sourceStat.isDirectory() ||
            beforeRemove.isFile() !== sourceStat.isFile()
          ) {
            throw Object.assign(new Error('Identitas sumber berubah; Delete dibatalkan'), { code: 'ESTALE' });
          }

          await fs.promises.rm(source, {
            recursive: sourceStat.isDirectory(),
            force: false,
          });

          try {
            await fs.promises.lstat(source);
            throw Object.assign(new Error('Sumber masih ditemukan setelah Delete'), { code: 'EIO' });
          } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
          }

          return send(res, 200, jsonBody({ ok: true }));
        } catch (error) {
          const code = error?.code;

          if (code === 'ENOENT') {
            return send(res, 404, jsonBody({ error: 'Sumber tidak ditemukan' }));
          }
          if (code === 'EACCES' || code === 'EPERM') {
            return send(res, 403, jsonBody({ error: error.message || 'Izin filesystem ditolak' }));
          }
          if (code === 'E2BIG') {
            return send(res, 413, jsonBody({ error: error.message }));
          }
          if (code === 'ESTALE') {
            return send(res, 409, jsonBody({ error: error.message }));
          }

          console.error('[WORK-EXPLORER] Delete gagal:', code || error?.message);
          return send(res, 500, jsonBody({ error: 'Operasi Delete gagal' }));
        }
      }

      // Work Explorer: move atomik dalam filesystem yang sama.
      // Tidak menggunakan copy+delete; --no-copy menjaga sumber jika EXDEV.
      if (url.pathname === '/api/fs/move') {
        if (req.method !== 'POST') {
          return send(res, 405, jsonBody({ error: 'Method tidak didukung' }));
        }

        let body;
        try { body = JSON.parse(await readBody(req, 16384)); }
        catch { return send(res, 400, jsonBody({ error: 'JSON tidak valid' })); }

        const sourcePath = body?.sourcePath;
        const destinationDirectory = body?.destinationDirectory;
        const validAbsolute = (v) => typeof v === 'string' &&
          path.isAbsolute(v) && path.resolve(v) === v && !/[\x00-\x1f\x7f]/.test(v);

        if (!validAbsolute(sourcePath) || !validAbsolute(destinationDirectory)) {
          return send(res, 400, jsonBody({ error: 'Path sumber atau tujuan tidak valid' }));
        }

        const sourceName = path.basename(sourcePath);
        if (!sourceName || sourcePath === path.dirname(sourcePath)) {
          return send(res, 400, jsonBody({ error: 'Root tidak dapat dipindahkan' }));
        }

        const sensitiveName = (name) => {
          const n = String(name).toLowerCase();
          return ['.ssh','.gnupg','.aws','.kube','.config','.netrc','.npmrc',
            '.pypirc','.docker','.git-credentials','id_rsa','id_ed25519'].includes(n) ||
            n.startsWith('.env') || ['.pem','.key','.p12','.pfx'].some(s => n.endsWith(s));
        };
        if (sensitiveName(sourceName)) {
          return send(res, 403, jsonBody({ error: 'Entri sumber termasuk kategori sensitif' }));
        }

        const sq = new URLSearchParams({
          'location[directory]': path.dirname(sourcePath), path: sourceName
        });
        const dq = new URLSearchParams({ 'location[directory]': destinationDirectory });
        const sp = fsPolicy.evaluateFsPolicy('/api/fs/move', `?${sq}`);
        const dp = fsPolicy.evaluateFsPolicy('/api/fs/move', `?${dq}`);

        if (sp.blocked || dp.blocked || !sp.root || !dp.root ||
            !sp.locationReal || !sp.targetReal || !dp.locationReal) {
          return send(res, 403, jsonBody({
            error: `Move ditolak filesystem policy: SOURCE=${sp.reason || 'OK'}; DEST=${dp.reason || 'OK'}`,
            reason: sp.reason || dp.reason
          }));
        }

        const parent = sp.locationReal;
        const source = path.join(parent, sourceName);
        const destDir = dp.locationReal;
        const destination = path.join(destDir, sourceName);

        if (sp.targetReal !== source || path.dirname(source) !== parent ||
            path.resolve(destDir) !== destDir) {
          return send(res, 403, jsonBody({ error: 'Path tidak canonical atau symlink ditolak' }));
        }
        if (parent === destDir) {
          return send(res, 409, jsonBody({
            error: 'Move ke direktori yang sama tidak diizinkan',
            code: 'SAME_DIRECTORY'
          }));
        }

        try {
          const sourceStat = await fs.promises.lstat(source);
          const destStat = await fs.promises.stat(destDir);

          if (!destStat.isDirectory()) {
            return send(res, 400, jsonBody({ error: 'Tujuan bukan direktori' }));
          }
          if (sourceStat.isSymbolicLink() ||
              (!sourceStat.isFile() && !sourceStat.isDirectory())) {
            return send(res, 403, jsonBody({
              error: 'Symlink atau objek khusus tidak dapat dipindahkan'
            }));
          }

          if (sourceStat.isDirectory()) {
            const rel = path.relative(source, destDir);
            if (rel === '' ||
                (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) {
              return send(res, 400, jsonBody({
                error: 'Folder tidak dapat dipindahkan ke dirinya atau turunannya'
              }));
            }
          }

          const inspect = async (p, depth, limits) => {
            if (depth > 64) {
              throw Object.assign(new Error('Struktur folder terlalu dalam'), { code: 'E2BIG' });
            }
            if (++limits.count > 20000) {
              throw Object.assign(new Error('Melebihi batas 20.000 item'), { code: 'E2BIG' });
            }
            const st = await fs.promises.lstat(p);
            if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
              throw Object.assign(new Error('Symlink atau objek khusus ditemukan'), { code: 'EACCES' });
            }
            if (st.isDirectory()) {
              for (const n of await fs.promises.readdir(p)) {
                if (sensitiveName(n)) {
                  throw Object.assign(new Error('Entri sensitif ditemukan: ' + n), { code: 'EACCES' });
                }
                await inspect(path.join(p, n), depth + 1, limits);
              }
            }
          };

          await inspect(source, 0, { count: 0 });

          try {
            await fs.promises.lstat(destination);
            return send(res, 409, jsonBody({
              error: 'Nama tujuan sudah digunakan',
              code: 'DESTINATION_EXISTS'
            }));
          } catch (e) {
            if (e?.code !== 'ENOENT') throw e;
          }

          const { execFile } = await import('node:child_process');
          let mvError = null;
          await new Promise(resolve => execFile(
            '/data/data/com.termux/files/usr/bin/mv',
            ['-T', '-n', '--no-copy', '--', source, destination],
            { encoding: 'utf8' },
            error => { mvError = error || null; resolve(); }
          ));

          let sourceAfter = null;
          let destinationAfter = null;
          try { sourceAfter = await fs.promises.lstat(source); }
          catch (e) { if (e?.code !== 'ENOENT') throw e; }
          try { destinationAfter = await fs.promises.lstat(destination); }
          catch (e) { if (e?.code !== 'ENOENT') throw e; }

          // -n dapat berakhir tanpa error ketika target muncul bersamaan.
          // Keberhasilan hanya jika sumber hilang dan inode tujuan identik.
          if (sourceAfter) {
            if (destinationAfter) {
              return send(res, 409, jsonBody({
                error: 'Nama tujuan sudah digunakan; sumber tetap utuh',
                code: 'DESTINATION_EXISTS'
              }));
            }
            if (mvError) {
              const detail = String(mvError.message || '');
              if (/cross-device|inter-device|invalid cross-device link/i.test(detail)) {
                const temp = path.join(destDir, '.opencode-move-' + crypto.randomBytes(12).toString('hex'));
                let tempCreated = true;
                let quarantinePath = null;
                let sourceQuarantined = false;

                const runMv = (args) => new Promise(resolve => execFile(
                  '/data/data/com.termux/files/usr/bin/mv',
                  args,
                  { encoding: 'utf8' },
                  error => resolve(error || null)
                ));

                const hashFile = async (file) => {
                  const hash = crypto.createHash('sha256');
                  await new Promise((resolve, reject) => {
                    const stream = fs.createReadStream(file);
                    stream.on('data', chunk => hash.update(chunk));
                    stream.on('error', reject);
                    stream.on('end', resolve);
                  });
                  return hash.digest('hex');
                };

                const sameTree = async (a, b, depth = 0) => {
                  if (depth > 64) return false;
                  const [as, bs] = await Promise.all([
                    fs.promises.lstat(a), fs.promises.lstat(b)
                  ]);

                  if (as.isSymbolicLink() || bs.isSymbolicLink()) return false;
                  if (as.isFile() !== bs.isFile() ||
                      as.isDirectory() !== bs.isDirectory()) return false;

                  if (as.isFile()) {
                    if (as.size !== bs.size) return false;
                    return (await hashFile(a)) === (await hashFile(b));
                  }

                  if (!as.isDirectory()) return false;

                  const [an, bn] = await Promise.all([
                    fs.promises.readdir(a),
                    fs.promises.readdir(b)
                  ]);
                  an.sort();
                  bn.sort();

                  if (an.length !== bn.length ||
                      an.some((name, i) => name !== bn[i])) return false;

                  for (const name of an) {
                    if (!await sameTree(
                      path.join(a, name), path.join(b, name), depth + 1
                    )) return false;
                  }
                  return true;
                };

                try {
                  // Salin ke nama sementara; sumber belum disentuh.
                  await fs.promises.cp(source, temp, {
                    recursive: sourceStat.isDirectory(),
                    errorOnExist: true,
                    force: false,
                    dereference: false,
                    preserveTimestamps: true
                  });

                  await inspect(temp, 0, { count: 0 });

                  if (!await sameTree(source, temp)) {
                    throw new Error('Verifikasi salinan sementara tidak cocok');
                  }

                  const tempStat = await fs.promises.lstat(temp);

                  // Publikasikan tanpa overwrite.
                  const publishError = await runMv(['-T', '-n', '--', temp, destination]);

                  let tempAfter = null;
                  let destAfter = null;
                  try { tempAfter = await fs.promises.lstat(temp); }
                  catch (e) { if (e?.code !== 'ENOENT') throw e; }
                  try { destAfter = await fs.promises.lstat(destination); }
                  catch (e) { if (e?.code !== 'ENOENT') throw e; }

                  if (tempAfter || !destAfter ||
                      destAfter.dev !== tempStat.dev ||
                      destAfter.ino !== tempStat.ino) {
                    if (publishError) throw publishError;
                    throw Object.assign(
                      new Error('Tujuan sudah digunakan atau publikasi gagal'),
                      { code: 'EEXIST' }
                    );
                  }
                  tempCreated = false;

                  // Karantina sumber dengan rename atomik pada filesystem asal.
                  quarantinePath = path.join(
                    parent,
                    '.opencode-move-source-' + crypto.randomBytes(12).toString('hex')
                  );

                  const quarantineError = await runMv([
                    '-T', '-n', '--no-copy', '--', source, quarantinePath
                  ]);

                  let sourceAfter = null;
                  let quarantineStat = null;
                  try { sourceAfter = await fs.promises.lstat(source); }
                  catch (e) { if (e?.code !== 'ENOENT') throw e; }
                  try { quarantineStat = await fs.promises.lstat(quarantinePath); }
                  catch (e) { if (e?.code !== 'ENOENT') throw e; }

                  if (sourceAfter || !quarantineStat ||
                      quarantineStat.dev !== sourceStat.dev ||
                      quarantineStat.ino !== sourceStat.ino) {
                    if (quarantineError) throw quarantineError;
                    throw new Error('Sumber gagal diamankan ke karantina');
                  }
                  sourceQuarantined = true;

                  // Verifikasi ulang setelah sumber dikarantina.
                  if (!await sameTree(quarantinePath, destination)) {
                    throw new Error('Verifikasi akhir sumber dan tujuan tidak cocok');
                  }

                  // Hapus sumber lama hanya setelah semua verifikasi lolos.
                  await fs.promises.rm(quarantinePath, {
                    recursive: true,
                    force: false
                  });
                  sourceQuarantined = false;

                  return send(res, 200, jsonBody({
                    ok: true,
                    name: sourceName,
                    type: sourceStat.isDirectory() ? 'directory' : 'file',
                    crossDevice: true,
                    verified: true
                  }));
                } catch (fallbackError) {
                  // Jika sumber sudah dikarantina, coba kembalikan ke lokasi awal.
                  if (sourceQuarantined && quarantinePath) {
                    await runMv([
                      '-T', '-n', '--no-copy', '--', quarantinePath, source
                    ]);

                    try {
                      const restored = await fs.promises.lstat(source);
                      if (restored.dev === sourceStat.dev &&
                          restored.ino === sourceStat.ino) {
                        sourceQuarantined = false;
                      }
                    } catch {}
                  }

                  const recovery = sourceQuarantined
                    ? '; sumber berada di karantina: ' + quarantinePath
                    : '; sumber asli dipertahankan';

                  console.error(
                    '[WORK-EXPLORER] Cross-device Move gagal:',
                    fallbackError?.code || fallbackError?.message
                  );

                  return send(res, 500, jsonBody({
                    error: 'Move lintas-filesystem gagal: ' +
                      (fallbackError?.message || 'kesalahan tidak diketahui') +
                      recovery,
                    code: 'CROSS_DEVICE_MOVE_FAILED',
                    recoveryPath: sourceQuarantined ? quarantinePath : null
                  }));
                } finally {
                  if (tempCreated) {
                    await fs.promises.rm(temp, {
                      recursive: true,
                      force: true
                    }).catch(() => {});
                  }
                }
              }
              throw mvError;
            }
            throw Object.assign(new Error('Move tidak selesai; sumber tetap ada'), { code: 'EIO' });
          }

          if (!destinationAfter ||
              destinationAfter.dev !== sourceStat.dev ||
              destinationAfter.ino !== sourceStat.ino) {
            console.error('[WORK-EXPLORER] Move verification mismatch:', source, destination);
            return send(res, 500, jsonBody({
              error: 'Verifikasi Move gagal; periksa lokasi sumber dan tujuan'
            }));
          }

          return send(res, 200, jsonBody({
            ok: true,
            name: sourceName,
            type: sourceStat.isDirectory() ? 'directory' : 'file'
          }));
        } catch (e) {
          const c = e?.code;
          if (c === 'ENOENT') {
            return send(res, 404, jsonBody({ error: 'Sumber atau tujuan tidak ditemukan' }));
          }
          if (c === 'EEXIST' || c === 'ENOTEMPTY') {
            return send(res, 409, jsonBody({
              error: 'Nama tujuan sudah digunakan',
              code: 'DESTINATION_EXISTS'
            }));
          }
          if (c === 'EACCES' || c === 'EPERM') {
            return send(res, 403, jsonBody({ error: e.message || 'Izin filesystem ditolak' }));
          }
          if (c === 'E2BIG') {
            return send(res, 413, jsonBody({ error: e.message }));
          }
          console.error('[WORK-EXPLORER] Move gagal:', c || e?.message);
          return send(res, 500, jsonBody({ error: 'Operasi Move gagal; sumber tidak sengaja dihapus' }));
        }
      }

      if (url.pathname === '/api/fs/copy') {
        if (req.method !== 'POST') return send(res, 405, jsonBody({ error: 'Method tidak didukung' }));

        let body;
        try { body = JSON.parse(await readBody(req, 16384)); }
        catch { return send(res, 400, jsonBody({ error: 'JSON tidak valid' })); }

        const sourcePath = body?.sourcePath;
        const destinationDirectory = body?.destinationDirectory;
        const validAbsolute = (v) => typeof v === 'string' &&
          path.isAbsolute(v) && path.resolve(v) === v && !/[\x00-\x1f\x7f]/.test(v);

        if (!validAbsolute(sourcePath) || !validAbsolute(destinationDirectory)) {
          return send(res, 400, jsonBody({ error: 'Path sumber atau tujuan tidak valid' }));
        }

        const sourceName = path.basename(sourcePath);
        if (!sourceName || sourcePath === path.dirname(sourcePath)) {
          return send(res, 400, jsonBody({ error: 'Root tidak dapat disalin' }));
        }

        const sensitiveName = (name) => {
          const n = String(name).toLowerCase();
          return ['.ssh','.gnupg','.aws','.kube','.config','.netrc','.npmrc',
            '.pypirc','.docker','.git-credentials','id_rsa','id_ed25519'].includes(n) ||
            n.startsWith('.env') || ['.pem','.key','.p12','.pfx'].some(s => n.endsWith(s));
        };
        if (sensitiveName(sourceName)) {
          return send(res, 403, jsonBody({ error: 'Entri sumber termasuk kategori sensitif' }));
        }

        const sq = new URLSearchParams({
          'location[directory]': path.dirname(sourcePath), path: sourceName
        });
        const dq = new URLSearchParams({ 'location[directory]': destinationDirectory });
        const sp = fsPolicy.evaluateFsPolicy('/api/fs/copy', `?${sq}`);
        const dp = fsPolicy.evaluateFsPolicy('/api/fs/copy', `?${dq}`);

        if (sp.blocked || dp.blocked || !sp.root || !dp.root ||
            !sp.locationReal || !sp.targetReal || !dp.locationReal) {
          return send(res, 403, jsonBody({
            error: `Sumber atau tujuan ditolak filesystem policy: ${sp.reason || dp.reason || 'alasan tidak tersedia'}`,
            reason: sp.reason || dp.reason
          }));
        }

        const parent = sp.locationReal;
        const source = path.join(parent, sourceName);
        const destDir = dp.locationReal;
        const destination = path.join(destDir, sourceName);

        if (sp.targetReal !== source || path.dirname(source) !== parent ||
            path.resolve(destDir) !== destDir) {
          return send(res, 403, jsonBody({ error: 'Path tidak canonical atau symlink ditolak' }));
        }
        if (parent === destDir) {
          return send(res, 409, jsonBody({ error: 'Copy ke direktori yang sama tidak diizinkan', code: 'SAME_DIRECTORY' }));
        }

        try {
          const sourceStat = await fs.promises.lstat(source);
          const destStat = await fs.promises.stat(destDir);
          if (!destStat.isDirectory()) return send(res, 400, jsonBody({ error: 'Tujuan bukan direktori' }));
          if (sourceStat.isSymbolicLink() || (!sourceStat.isFile() && !sourceStat.isDirectory())) {
            return send(res, 403, jsonBody({ error: 'Symlink atau objek khusus tidak dapat disalin' }));
          }

          if (sourceStat.isDirectory()) {
            const rel = path.relative(source, destDir);
            if (rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) {
              return send(res, 400, jsonBody({ error: 'Folder tidak dapat disalin ke dirinya atau turunannya' }));
            }
          }

          const inspect = async (p, depth, limits) => {
            if (depth > 64) throw Object.assign(new Error('Struktur folder terlalu dalam'), { code: 'E2BIG' });
            if (++limits.count > 20000) throw Object.assign(new Error('Melebihi batas 20.000 item'), { code: 'E2BIG' });
            const st = await fs.promises.lstat(p);
            if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
              throw Object.assign(new Error('Symlink atau objek khusus ditemukan'), { code: 'EACCES' });
            }
            if (st.isDirectory()) {
              for (const n of await fs.promises.readdir(p)) {
                if (sensitiveName(n)) throw Object.assign(new Error('Entri sensitif ditemukan: ' + n), { code: 'EACCES' });
                await inspect(path.join(p, n), depth + 1, limits);
              }
            }
          };

          await inspect(source, 0, { count: 0 });

          try {
            await fs.promises.lstat(destination);
            return send(res, 409, jsonBody({ error: 'Nama tujuan sudah digunakan', code: 'DESTINATION_EXISTS' }));
          } catch (e) { if (e?.code !== 'ENOENT') throw e; }

          const temp = path.join(destDir, '.opencode-copy-' + crypto.randomBytes(12).toString('hex'));
          let tempCreated = false;
          try {
            await fs.promises.cp(source, temp, {
              recursive: sourceStat.isDirectory(),
              errorOnExist: true, force: false, dereference: false, preserveTimestamps: true
            });
            tempCreated = true;

            const tempStat = await fs.promises.lstat(temp);
            await inspect(temp, 0, { count: 0 });

            const { execFile } = await import('node:child_process');
            let mvError = null;
            await new Promise(resolve => execFile(
              '/data/data/com.termux/files/usr/bin/mv',
              ['-T', '-n', '--', temp, destination],
              { encoding: 'utf8' },
              error => { mvError = error || null; resolve(); }
            ));

            let tempAfter = null, destAfter = null;
            try { tempAfter = await fs.promises.lstat(temp); }
            catch (e) { if (e?.code !== 'ENOENT') throw e; }
            try { destAfter = await fs.promises.lstat(destination); }
            catch (e) { if (e?.code !== 'ENOENT') throw e; }

            if (tempAfter || !destAfter || destAfter.dev !== tempStat.dev || destAfter.ino !== tempStat.ino) {
              if (mvError) throw mvError;
              throw Object.assign(new Error('Tujuan berubah atau sudah digunakan'), { code: 'EEXIST' });
            }
            tempCreated = false;
            return send(res, 200, jsonBody({
              ok: true, name: sourceName,
              type: sourceStat.isDirectory() ? 'directory' : 'file'
            }));
          } finally {
            if (tempCreated) await fs.promises.rm(temp, { recursive: true, force: true }).catch(() => {});
          }
        } catch (e) {
          const c = e?.code;
          if (c === 'ENOENT') return send(res, 404, jsonBody({ error: 'Sumber atau tujuan tidak ditemukan' }));
          if (c === 'EEXIST' || c === 'ENOTEMPTY') return send(res, 409, jsonBody({ error: 'Nama tujuan sudah digunakan', code: 'DESTINATION_EXISTS' }));
          if (c === 'EACCES' || c === 'EPERM') return send(res, 403, jsonBody({ error: e.message || 'Izin filesystem ditolak' }));
          if (c === 'E2BIG') return send(res, 413, jsonBody({ error: e.message }));
          console.error('[WORK-EXPLORER] Copy gagal:', c || e?.message);
          return send(res, 500, jsonBody({ error: 'Operasi copy gagal' }));
        }
      }

      // Kebijakan isolasi root sistem berkas untuk Work Explorer (proxy enforcement).
      if (url.pathname.startsWith('/api/fs/') || url.pathname.startsWith('/api/find')) {
        const policy = fsPolicy.evaluateFsPolicy(url.pathname, url.search);
        if (policy.blocked) {
          return send(res, policy.status || 403, jsonBody({ error: 'Forbidden', reason: policy.reason }));
        }
      }

      const target = new URL(url.pathname + url.search, backend);
      const isEventRoute = target.pathname === '/api/event';
      const allowedSessionID = target.searchParams.get('sessionID');
      const headers = {
        'Authorization': backendAuth,
        'Accept': req.headers.accept || 'application/json'
      };

      if (req.headers['content-type']) {
        headers['Content-Type'] = req.headers['content-type'];
      }

      const isEventStream = target.pathname === '/api/event' ||
        String(req.headers.accept || '').includes('text/event-stream');

      // Saat browser menutup tab/koneksi, batalkan juga fetch ke daemon.
      // Tanpa ini, stream SSE upstream bisa terus hidup dan menumpuk.
      const abortController = new AbortController();
      const abortUpstream = () => abortController.abort();
      res.once('close', abortUpstream);
      req.once('aborted', abortUpstream);

      const options = {
        method: req.method,
        headers,
        signal: abortController.signal
      };

      if (isEventRoute) {
        if (!authenticated(req)) {
          res.removeListener('close', abortUpstream);
          req.removeListener('aborted', abortUpstream);
          return send(res, 401, '{"error":"Login adapter diperlukan"}');
        }
        try {
          const sessRes = await fetch(`${backend.origin}/api/session/${encodeURIComponent(allowedSessionID)}`, {
            headers: { 'Authorization': backendAuth }
          });
          if (sessRes.status !== 200) {
            res.removeListener('close', abortUpstream);
            req.removeListener('aborted', abortUpstream);
            return send(res, 404, '{"error":"Sesi tidak ditemukan"}');
          }
        } catch (e) {
          res.removeListener('close', abortUpstream);
          req.removeListener('aborted', abortUpstream);
          return send(res, 502, '{"error":"Backend gagal memvalidasi sesi"}');
        }
      }

      let upstream;
      try {
        upstream = await fetch(target, {
          ...options,
          body: ['GET', 'HEAD'].includes(req.method)
            ? undefined : await readBody(req)
        });
      } catch (error) {
        res.removeListener('close', abortUpstream);
        req.removeListener('aborted', abortUpstream);
        // AbortError = client disconnected, expected, jangan log sebagai error
        if (error instanceof Error && error.name === 'AbortError') {
          if (!res.headersSent) {
            res.writeHead(204, secHeaders());
            res.end();
          } else {
            res.destroy();
          }
          return;
        }
        throw error;
      }

      const resHeaders = {
        'Content-Type': upstream.headers.get('content-type') ||
          'application/octet-stream',
        'Cache-Control': isEventStream ? 'no-cache, no-transform' : 'no-store',
        'X-Content-Type-Options': 'nosniff'
      };

      if (isEventStream) {
        resHeaders.Connection = 'keep-alive';
        resHeaders['X-Accel-Buffering'] = 'no';
      }

      res.writeHead(upstream.status, resHeaders);
      if (isEventStream && typeof res.flushHeaders === 'function') res.flushHeaders();

      if (!upstream.body) {
        res.removeListener('close', abortUpstream);
        req.removeListener('aborted', abortUpstream);
        return res.end();
      }

      const reader = upstream.body.getReader();
      try {
        if (isEventRoute) {
          let buffer = Buffer.alloc(0);
          const MAX_BUFFER = 1024 * 1024; // 1MB
          while (true) {
            const { done, value } = await reader.read();
            if (done || res.destroyed) break;

            buffer = Buffer.concat([buffer, Buffer.from(value)]);
            if (buffer.length > MAX_BUFFER) {
              throw new Error('SSE buffer overflow > 1MB');
            }

            let start = 0;
            while (true) {
              const { boundary, len } = findSSEFrameBoundary(buffer, start);
              if (boundary === -1) break;

              const frame = buffer.slice(start, boundary + len);
              const parsed = parseSSEFrame(frame);
              let allow = true;

              if (['permission.request', 'permission.asked', 'message', 'tool', 'reasoning', 'session.tool.input.started', 'session.tool.called', 'session.tool.progress', 'session.tool.success', 'session.tool.failed'].includes(parsed.eventName)) {
                try {
                  const d = JSON.parse(parsed.data);
                  let sid = d.sessionID;
                  if (!sid && d.data && d.data.sessionID) sid = d.data.sessionID;

                  // Pengecualian isolasi: event session.tool.* untuk tool task/subagent
                  // (observabilitas subagent/orquestrasi) dilewatkan meski berasal dari
                  // child session (sessionID beda dari allowedSessionID). Hanya nama tool
                  // + status, bukan isi pesan dari sesi lain. Isolasi sesi tetap terjaga
                  // untuk semua event lain dan semua session.tool.* non-subagent.
                  const toolName = (d.name || (d.data && d.data.name) || '').toString().toLowerCase();
                  const isSubagentTool = toolName === 'task' || toolName === 'subagent';
                  if (isSubagentTool) {
                    allow = true;
                  } else if (!sid || sid !== allowedSessionID) {
                    allow = false;
                  }
                } catch { allow = false; }
              } else if (parsed.eventName === 'session.status') {
                // session.status may be global; if it carries a sessionID, enforce scope.
                try {
                  const d = JSON.parse(parsed.data);
                  const sid = d.sessionID || (d.data && d.data.sessionID) || (d.properties && d.properties.sessionID);
                  if (sid && sid !== allowedSessionID) allow = false;
                } catch { /* no session scope to validate; allow global status */ }
              } else if (parsed.eventName === 'session.compaction.started' || parsed.eventName === 'session.compaction.delta' || parsed.eventName === 'session.compaction.ended' || parsed.eventName === 'session.compaction.failed' || parsed.eventName === 'session.compaction.completed' || parsed.eventName === 'session.compacted') {
                // Compaction lifecycle: explicit allow-path, tetap fail-closed scope.
                try {
                  const d = JSON.parse(parsed.data);
                  const sid = d.sessionID || (d.data && d.data.sessionID) || (d.properties && d.properties.sessionID);
                  if (!sid || sid !== allowedSessionID) allow = false;
                } catch { allow = false; }
              } else {
                // Unknown event name: fail closed on missing/mismatched scope.
                try {
                  const d = JSON.parse(parsed.data);
                  const sid = d.sessionID || (d.data && d.data.sessionID) || (d.properties && d.properties.sessionID);
                  if (!sid || sid !== allowedSessionID) allow = false;
                } catch { allow = false; }
              }

              if (allow) {
                if (!res.write(frame)) {
                  await new Promise(resolve => res.once('drain', resolve));
                }
              }
              start = boundary + len;
            }
            buffer = buffer.slice(start);
          }
        } else {
          while (true) {
            const { done, value } = await reader.read();
            if (done || res.destroyed) break;

            if (!res.write(Buffer.from(value))) {
              await Promise.race([
                new Promise(resolve => res.once('drain', resolve)),
                new Promise(resolve => res.once('close', resolve))
              ]);
            }
          }
        }
      } catch (error) {
        // AbortError saat streaming = client disconnect, expected
        if (error instanceof Error && error.name === 'AbortError') {
          // biarkan finally handle cleanup
        } else {
          throw error;
        }
      } finally {
        res.removeListener('close', abortUpstream);
        req.removeListener('aborted', abortUpstream);
        if (res.destroyed) {
          await reader.cancel().catch(() => {});
        }
      }

      return res.end();
    }

    // URL publik via Tailscale Funnel: buat sesi otomatis + set cookie,
    // lalu layani SPA (index.html) langsung tanpa halaman login.
    // Hanya route tanpa ekstensi (SPA root / route), bukan asset (js/css/ico),
    // dan bukan /api / /login / /logout (sudah ditangani di atas).
    if (isPublicWebUIHost(req) && req.method === 'GET'
      && !url.pathname.startsWith('/api/')
      && !url.pathname.startsWith('/login')
      && !url.pathname.startsWith('/logout')
      && !path.extname(url.pathname)) {
      const token = crypto.randomBytes(32).toString('hex');
      const nowMs = Date.now();
      const { password: currentPassword } = readUnifiedCredentialFresh() || {};
      const credentialId = currentPassword
        ? crypto.createHash('sha256').update(currentPassword).digest('hex').slice(0, 8)
        : 'public';
      sessions.set(token, { credentialId, createdAt: nowMs, lastSeenAt: nowMs });
      const maxAgeSec = Math.floor(SESSION_IDLE_MS / 1000);
      res.writeHead(200, secHeaders({
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`
      }));
      const root = staticRoot();
      const idx = path.join(root, 'index.html');
      try {
        if (fs.existsSync(idx)) return res.end(fs.readFileSync(idx));
      } catch {}
      return res.end('<html><body>Web UI siap (mode publik, tanpa login).</body></html>');
    }

    return serveStatic(req, res, url.pathname);
  } catch (error) {
    // AbortError = client disconnected, expected, jangan log sebagai error
    if (error instanceof Error && error.name === 'AbortError') {
      if (!res.headersSent) {
        res.writeHead(204, secHeaders());
        res.end();
      } else {
        res.destroy();
      }
      return;
    }
    console.error('[WEBUI] Request gagal:', error.message);
    if (!res.headersSent) {
      send(res, 502, '{"error":"Backend atau adapter gagal"}');
    } else {
      res.destroy();
    }
  }
};

const server = http.createServer(requestHandler);
// HTTPS LAN (port 28572) agar HP kedua satu WiFi bisa voice/kamera:
// Chrome hanya mengizinkan mic di alamat aman. Sertifikat buatan sendiri,
// Chrome menampilkan peringatan sekali, pilih Lanjutan > Lanjutkan.
try {
  const lanHttps = https.createServer({
    cert: fs.readFileSync(path.join(__dirname, 'lan-cert.pem')),
    key: fs.readFileSync(path.join(__dirname, 'lan-key.pem')),
  }, requestHandler);
  lanHttps.listen(28572, BIND_HOST, () => console.log('HTTPS LAN aktif di port 28572'));
  lanHttps.on('error', (e) => console.error('HTTPS LAN gagal:', e.message));
} catch (e) { console.error('HTTPS LAN tidak aktif:', e.message); }

server.listen(PORT, BIND_HOST, () => {
  console.log('OpenCode Web UI adapter aktif.');
  console.log(`Alamat: http://${HOST}:${PORT}`);
  console.log('Backend: localhost (credential tidak dikirim ke browser)');
  console.log('Tekan Ctrl+C untuk berhenti.');
});
