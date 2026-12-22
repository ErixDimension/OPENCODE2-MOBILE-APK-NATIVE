const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Buffer } = require('node:buffer');

/**
 * SSE Parser utilitas
 */
function findSSEFrameBoundary(buffer, start) {
  const lflf = buffer.indexOf(Buffer.from([10, 10]), start);
  const crlfcrlf = buffer.indexOf(Buffer.from([13, 10, 13, 10]), start);
  const crcr = buffer.indexOf(Buffer.from([13, 13]), start);

  const candidates = [lflf, crlfcrlf, crcr].filter(p => p !== -1);
  if (candidates.length === 0) return { boundary: -1, len: 0 };
  
  const boundary = Math.min(...candidates);
  let len = 2;
  if (boundary === crlfcrlf) len = 4;
  return { boundary, len };
}

function parseSSEFrame(frameBuffer) {
  const text = frameBuffer.toString('utf8');
  const lines = text.split(/\r?\n|\r/);
  let eventName = 'message';
  let data = '';
  let id = null;
  let retry = null;

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const idx = line.indexOf(':');
    if (idx === -1) {
      // Field with no colon: line is the key
      continue; 
    }
    const key = line.slice(0, idx);
    let value = line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1); // Remove only first space

    if (key === 'event') eventName = value;
    else if (key === 'data') data += (data ? '\n' : '') + value;
    else if (key === 'id') id = value;
    else if (key === 'retry') retry = value;
  }
  return { eventName, data, id, retry, raw: frameBuffer };
}

module.exports = { findSSEFrameBoundary, parseSSEFrame };
