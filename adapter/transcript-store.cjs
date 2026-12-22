'use strict';

/*
 * Phase 4P.90 — Automatic Session Transcript
 *
 * Menulis salinan transkrip user/assistant ke Working Directory sesi:
 *   <working-directory>/.opencode-sessions/<session-id>/transcript.md
 *   <working-directory>/.opencode-sessions/<session-id>/transcript.json
 *
 * Sumber data tetap Native OpenCode (/api/session/{id}/export). Modul ini
 * tidak membuka/mengubah database Native dan tidak menyimpan credential.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const fsPolicy = require('./server-fs-policy.cjs');

const TRANSCRIPT_VERSION = 1;
const MANAGED_BY = 'opencode-webui:transcript:v1';
const MD_MARKER = `<!-- managed-by: ${MANAGED_BY} -->`;
const JSON_MARKER = `"managedBy": "${MANAGED_BY}"`;
const SESSION_ID_RE = /^ses[A-Za-z0-9_-]{1,200}$/;
const MAX_WORKING_DIRECTORY = 4096;

class TranscriptError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = 'TranscriptError';
    this.code = code;
    this.status = status;
  }
}

/** Redaksi credential yang lazim muncul di teks percakapan. */
function redactSecrets(value) {
  let text = typeof value === 'string' ? value : String(value ?? '');

  text = text.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]',
  );
  text = text.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]');
  text = text.replace(/\b(?:rk|pk)-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]');
  text = text.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED_TOKEN]');
  text = text.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_TOKEN]');
  text = text.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]');
  text = text.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_SLACK_TOKEN]');
  text = text.replace(
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    '[REDACTED_JWT]',
  );
  text = text.replace(
    /\b(Authorization\s*:\s*Basic)\s+[A-Za-z0-9+/=]{8,}/gi,
    '$1 [REDACTED]',
  );
  text = text.replace(
    /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    '$1 [REDACTED]',
  );
  // key=value / key: value untuk nama yang jelas menandakan credential.
  text = text.replace(
    /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|secret|authorization)\b(\s*[:=]\s*)(["']?)([^\s"',;]{4,})\3/gi,
    (_match, key, separator) => `${key}${separator}[REDACTED]`,
  );
  return text;
}

function timestampIso(value) {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const millis = raw < 1e12 ? raw * 1000 : raw;
  const date = new Date(millis);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function messageText(message) {
  if (typeof message.text === 'string') return message.text;
  if (typeof message.payload?.text === 'string') return message.payload.text;
  return contentText(message.content);
}

function toolSummaries(message) {
  if (!Array.isArray(message.content)) return [];
  const tools = [];
  for (const part of message.content) {
    if (!part || part.type !== 'tool') continue;
    const name = typeof part.name === 'string' && part.name.trim()
      ? part.name.trim()
      : 'tool';
    const status = typeof part.state?.status === 'string'
      ? part.state.status
      : (typeof part.status === 'string' ? part.status : null);
    tools.push(status ? { name, status } : { name });
  }
  return tools;
}

function isCompleteAssistant(message) {
  if (message.finish === 'streaming') return false;
  if (message.time && Number(message.time.completed) > 0) return true;
  return typeof message.finish === 'string' && message.finish.trim().length > 0;
}

/**
 * Normalisasi pesan Native menjadi data transkrip deterministik.
 * Hanya user/assistant; assistant streaming tidak pernah ditulis permanen.
 */
function normalizeMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const seen = new Set();
  const result = [];

  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const type = message.type;
    if (type !== 'user' && type !== 'assistant') continue;

    const id = typeof message.id === 'string' ? message.id.trim() : '';
    if (!id || seen.has(id)) continue;

    if (type === 'assistant' && !isCompleteAssistant(message)) continue;

    const text = redactSecrets(messageText(message)).trim();
    const tools = type === 'assistant' ? toolSummaries(message) : [];
    if (!text && tools.length === 0) continue;
    seen.add(id);

    const item = {
      id,
      role: type,
      timestamp: timestampIso(
        message.time?.completed || message.time?.streamed || message.time?.created,
      ),
      text,
    };
    if (tools.length > 0) item.tools = tools;
    if (type === 'assistant') {
      if (typeof message.agent === 'string' && message.agent) item.agent = message.agent;
      if (message.model && typeof message.model === 'object') {
        item.model = {
          ...(typeof message.model.id === 'string' ? { id: message.model.id } : {}),
          ...(typeof message.model.providerID === 'string'
            ? { providerID: message.model.providerID }
            : {}),
        };
      }
      if (typeof message.finish === 'string' && message.finish) item.finish = message.finish;
    }
    result.push(item);
  }

  return result;
}

function singleLine(value, fallback = '') {
  const text = typeof value === 'string' ? value : '';
  return (text || fallback).replace(/[\r\n]+/g, ' ').trim();
}

function buildMarkdown({ info, messages, generatedAt }) {
  const lines = [
    MD_MARKER,
    '',
    '# Session Transcript',
    '',
    `- Session ID: \`${info.id}\``,
    `- Judul: ${singleLine(info.title, '(tanpa judul)')}`,
    `- Working Directory: \`${info.workingDirectory}\``,
    `- Dibuat: ${info.createdAt || 'tidak tersedia'}`,
    `- Diperbarui: ${generatedAt}`,
    `- Jumlah pesan user/assistant: ${messages.length}`,
    `- Sumber: Native OpenCode \`/api/session/${info.id}/export\``,
    '',
  ];

  if (messages.length === 0) {
    lines.push('_Belum ada pesan user/assistant._', '');
  }

  messages.forEach((message, index) => {
    const role = message.role === 'user' ? 'User' : 'Assistant';
    lines.push(`## ${index + 1}. ${role} — ${message.timestamp || 'timestamp tidak tersedia'}`);
    lines.push('');
    if (message.text) lines.push(redactSecrets(message.text));
    else lines.push('_Tidak ada teks pesan._');
    if (Array.isArray(message.tools) && message.tools.length > 0) {
      lines.push('');
      for (const tool of message.tools) {
        lines.push(`- Tool: \`${tool.name}\`${tool.status ? ` (${tool.status})` : ''}`);
      }
    }
    lines.push('');
  });

  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`;
}

function buildTranscript({ info, rawMessages, now = new Date() }) {
  const session = {
    id: info.id,
    title: redactSecrets(singleLine(info.title, '(tanpa judul)')),
    workingDirectory: info.workingDirectory,
    createdAt: timestampIso(info.time?.created),
    updatedAt: timestampIso(info.time?.updated),
  };
  const messages = normalizeMessages(rawMessages);
  const generatedAt = (now instanceof Date ? now : new Date(now)).toISOString();

  const data = {
    managedBy: MANAGED_BY,
    version: TRANSCRIPT_VERSION,
    generatedAt,
    source: `native-openapi:/api/session/${session.id}/export`,
    session: {
      ...session,
      transcriptDirectory: `.opencode-sessions/${session.id}`,
    },
    messageCount: messages.length,
    messages,
  };

  const markdown = buildMarkdown({
    info: { ...session, id: session.id },
    messages,
    generatedAt,
  });
  const json = `${JSON.stringify(data, null, 2)}\n`;
  return { markdown, json, data };
}

async function ensureManagedDirectory(parent, name) {
  const target = path.join(parent, name);
  let stat = null;
  try {
    stat = await fsp.lstat(target);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new TranscriptError(
        'TRANSCRIPT_PATH_CONFLICT',
        `Path transkrip bukan direktori biasa: ${target}`,
        409,
      );
    }
    return target;
  }

  try {
    await fsp.mkdir(target, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const again = await fsp.lstat(target);
    if (again.isSymbolicLink() || !again.isDirectory()) {
      throw new TranscriptError(
        'TRANSCRIPT_PATH_CONFLICT',
        `Path transkrip bukan direktori biasa: ${target}`,
        409,
      );
    }
  }
  return target;
}

async function readManagedFile(file, marker) {
  let stat = null;
  try {
    stat = await fsp.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new TranscriptError(
      'TRANSCRIPT_FILE_CONFLICT',
      `File transkrip bukan file biasa dan tidak akan ditimpa: ${file}`,
      409,
    );
  }

  const content = await fsp.readFile(file, 'utf8');
  if (!content.includes(marker)) {
    throw new TranscriptError(
      'TRANSCRIPT_FILE_CONFLICT',
      `File sudah ada dan bukan transkrip yang dikelola fitur ini: ${file}`,
      409,
    );
  }
  return content;
}

async function writeTemp(file, content) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let handle = null;
  try {
    handle = await fsp.open(temp, 'wx', 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    return temp;
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fsp.unlink(temp).catch(() => {});
    throw error;
  }
}

function sameTranscriptContent(existing, next) {
  if (!existing || typeof existing !== 'object') return false;
  if (existing.managedBy !== MANAGED_BY || existing.version !== TRANSCRIPT_VERSION) {
    return false;
  }
  return JSON.stringify(existing.session) === JSON.stringify(next.session) &&
    existing.messageCount === next.messageCount &&
    JSON.stringify(existing.messages) === JSON.stringify(next.messages);
}

async function replaceIfChanged(file, content, marker) {
  const existing = await readManagedFile(file, marker);
  if (existing === content) return false;

  const temp = await writeTemp(file, content);
  try {
    await fsp.rename(temp, file);
  } catch (error) {
    await fsp.unlink(temp).catch(() => {});
    throw error;
  }
  return true;
}

function mapFilesystemError(error, context) {
  if (error instanceof TranscriptError) return error;
  const code = error?.code;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new TranscriptError(
      'WORKING_DIRECTORY_NOT_WRITABLE',
      `Working Directory tidak dapat ditulis (${context}): ${error.message}`,
      403,
    );
  }
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new TranscriptError(
      'WORKING_DIRECTORY_NOT_FOUND',
      `Working Directory tidak ditemukan (${context}): ${error.message}`,
      409,
    );
  }
  if (code === 'ENOSPC') {
    return new TranscriptError(
      'TRANSCRIPT_STORAGE_FULL',
      `Penyimpanan penuh saat menulis transkrip (${context}).`,
      507,
    );
  }
  return new TranscriptError(
    'TRANSCRIPT_WRITE_FAILED',
    `Gagal menulis transkrip (${context}): ${error?.message || 'unknown error'}`,
    500,
  );
}

async function fetchNativeExport({ backendOrigin, backendAuth, sessionID, fetchFn }) {
  const endpoint = new URL(
    `/api/session/${encodeURIComponent(sessionID)}/export`,
    backendOrigin,
  );
  const response = await fetchFn(endpoint, {
    headers: {
      Authorization: backendAuth,
      Accept: 'application/json',
    },
  });

  if (response.status === 404) {
    throw new TranscriptError(
      'SESSION_NOT_FOUND',
      'Sesi tidak ditemukan pada Native OpenCode.',
      404,
    );
  }
  if (!response.ok) {
    throw new TranscriptError(
      'UPSTREAM_ERROR',
      `Native OpenCode gagal mengekspor sesi (HTTP ${response.status}).`,
      502,
    );
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new TranscriptError(
      'UPSTREAM_INVALID',
      'Respons export Native OpenCode bukan JSON yang valid.',
      502,
    );
  }

  const data = payload?.data || payload;
  if (!data || typeof data !== 'object') {
    throw new TranscriptError(
      'UPSTREAM_INVALID',
      'Respons export Native OpenCode tidak memiliki data sesi.',
      502,
    );
  }
  return data;
}

function validateSessionID(sessionID) {
  if (typeof sessionID !== 'string' || !SESSION_ID_RE.test(sessionID)) {
    throw new TranscriptError(
      'INVALID_SESSION_ID',
      'Session ID tidak valid.',
      400,
    );
  }
}

/**
 * Sinkronisasi transkrip untuk satu sesi.
 * @param {object} options
 * @param {string} options.backendOrigin
 * @param {string} options.backendAuth
 * @param {string} options.sessionID
 * @param {Function} [options.fetchFn]
 * @param {Date|number} [options.now]
 */
async function syncSessionTranscript({
  backendOrigin,
  backendAuth,
  sessionID,
  fetchFn = globalThis.fetch,
  now = new Date(),
} = {}) {
  validateSessionID(sessionID);
  if (typeof fetchFn !== 'function') {
    throw new TranscriptError('FETCH_UNAVAILABLE', 'Fetch tidak tersedia.', 500);
  }

  const exported = await fetchNativeExport({
    backendOrigin,
    backendAuth,
    sessionID,
    fetchFn,
  });
  const info = exported.info;
  const rawMessages = exported.messages;

  if (!info || typeof info !== 'object' || info.id !== sessionID) {
    throw new TranscriptError(
      'UPSTREAM_INVALID',
      'Metadata sesi dari Native OpenCode tidak valid.',
      502,
    );
  }

  const storedDirectory = info.location?.directory;
  if (typeof storedDirectory !== 'string' || !storedDirectory.trim()) {
    throw new TranscriptError(
      'NO_WORKING_DIRECTORY',
      'Sesi belum memiliki Working Directory tersimpan; transkrip tidak dibuat.',
      409,
    );
  }
  if (
    storedDirectory.length > MAX_WORKING_DIRECTORY ||
    /[\u0000-\u001f\u007f]/.test(storedDirectory) ||
    !storedDirectory.startsWith('/')
  ) {
    throw new TranscriptError(
      'INVALID_WORKING_DIRECTORY',
      'Working Directory sesi bukan path absolut yang valid.',
      400,
    );
  }

  const policy = fsPolicy.evaluateFsPolicy(
    '/api/fs/list',
    new URLSearchParams({ 'location[directory]': storedDirectory }).toString(),
  );
  if (policy.blocked) {
    throw new TranscriptError(
      'WORKING_DIRECTORY_NOT_ALLOWED',
      `Working Directory tidak diizinkan untuk transkrip: ${policy.reason || 'ditolak kebijakan'}`,
      policy.status === 400 ? 409 : 403,
    );
  }

  const workingDirectory = policy.locationReal;
  if (!workingDirectory) {
    throw new TranscriptError(
      'WORKING_DIRECTORY_NOT_FOUND',
      'Working Directory tidak dapat dikanonisasikan.',
      409,
    );
  }

  let sessionsRoot;
  let sessionDirectory;
  try {
    sessionsRoot = await ensureManagedDirectory(workingDirectory, '.opencode-sessions');
    const rootReal = await fsp.realpath(sessionsRoot);
    if (rootReal !== path.join(workingDirectory, '.opencode-sessions')) {
      throw new TranscriptError(
        'TRANSCRIPT_PATH_CONFLICT',
        'Folder .opencode-sessions mengarah ke luar Working Directory.',
        409,
      );
    }
    sessionDirectory = await ensureManagedDirectory(sessionsRoot, sessionID);
    const sessionReal = await fsp.realpath(sessionDirectory);
    if (sessionReal !== path.join(rootReal, sessionID)) {
      throw new TranscriptError(
        'TRANSCRIPT_PATH_CONFLICT',
        'Folder transkrip sesi mengarah ke luar .opencode-sessions.',
        409,
      );
    }
  } catch (error) {
    throw mapFilesystemError(error, 'menyiapkan folder transkrip');
  }

  const built = buildTranscript({
    info: { ...info, workingDirectory },
    rawMessages,
    now,
  });
  const markdownPath = path.join(sessionDirectory, 'transcript.md');
  const jsonPath = path.join(sessionDirectory, 'transcript.json');

  let existingJson = null;
  let existingMarkdown = null;
  try {
    const existingJsonText = await readManagedFile(jsonPath, JSON_MARKER);
    existingMarkdown = await readManagedFile(markdownPath, MD_MARKER);
    if (existingJsonText) {
      try {
        existingJson = JSON.parse(existingJsonText);
      } catch {
        existingJson = null;
      }
    }
  } catch (error) {
    throw mapFilesystemError(error, 'memeriksa file transkrip');
  }

  if (
    existingJson &&
    existingMarkdown !== null &&
    sameTranscriptContent(existingJson, built.data)
  ) {
    return {
      sessionID,
      title: built.data.session.title,
      workingDirectory,
      storedDirectory,
      sessionDirectory,
      markdownPath,
      jsonPath,
      messageCount: built.data.messageCount,
      generatedAt: existingJson.generatedAt || built.data.generatedAt,
      changed: false,
    };
  }

  let markdownChanged = false;
  let jsonChanged = false;
  try {
    markdownChanged = await replaceIfChanged(markdownPath, built.markdown, MD_MARKER);
    jsonChanged = await replaceIfChanged(jsonPath, built.json, JSON_MARKER);
  } catch (error) {
    throw mapFilesystemError(error, 'menulis file transkrip');
  }

  return {
    sessionID,
    title: built.data.session.title,
    workingDirectory,
    storedDirectory,
    sessionDirectory,
    markdownPath,
    jsonPath,
    messageCount: built.data.messageCount,
    generatedAt: built.data.generatedAt,
    changed: markdownChanged || jsonChanged,
  };
}

// Lock per sesi agar request bersamaan tidak saling menimpa file.
const locks = new Map();

function syncSessionTranscriptLocked(options) {
  const sessionID = options?.sessionID;
  validateSessionID(sessionID);
  const previous = locks.get(sessionID) || Promise.resolve();
  const run = previous.catch(() => {}).then(() => syncSessionTranscript(options));
  locks.set(sessionID, run);
  return run.finally(() => {
    if (locks.get(sessionID) === run) locks.delete(sessionID);
  });
}

module.exports = {
  TRANSCRIPT_VERSION,
  MANAGED_BY,
  MD_MARKER,
  JSON_MARKER,
  TranscriptError,
  redactSecrets,
  normalizeMessages,
  buildTranscript,
  syncSessionTranscript,
  syncSessionTranscriptLocked,
};
