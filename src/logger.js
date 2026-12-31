// Minimal structured logger that never emits secrets.
// Passwords are always stripped; emails/phones are masked unless LOG_PII=true.

import fs from 'node:fs';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEYS = /pass(word)?|secret|token|credential|temporarypassword/i;
const PII_KEYS = /email|phone|name|username|address|birthdate/i;

let currentLevel = LEVELS[process.env.LOG_LEVEL?.toLowerCase()] ?? LEVELS.info;
let auditStream = null;

export function setLogLevel(level) {
  if (LEVELS[level] !== undefined) currentLevel = LEVELS[level];
}

/** Append JSON lines (already redacted) to an audit file. */
export function setAuditFile(path) {
  auditStream = path ? fs.createWriteStream(path, { flags: 'a', mode: 0o600 }) : null;
}

export function maskEmail(email) {
  if (typeof email !== 'string' || !email.includes('@')) return '***';
  const [local, domain] = email.split('@');
  return `${local.slice(0, 2)}***@${domain}`;
}

function maskValue(key, value) {
  if (typeof value !== 'string') return value;
  if (/email/i.test(key) || value.includes('@')) return maskEmail(value);
  if (value.length <= 2) return '***';
  return `${value.slice(0, 2)}***`;
}

/** Deep-redact an object: drop secrets entirely, mask PII unless LOG_PII=true. */
export function redact(obj, keyHint = '') {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map((v) => redact(v, keyHint));
  if (typeof obj === 'object') {
    // Cognito attribute shape { Name, Value }
    if ('Name' in obj && 'Value' in obj && Object.keys(obj).length === 2) {
      return { Name: obj.Name, Value: redact(obj.Value, obj.Name) };
    }
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (SECRET_KEYS.test(k)) { out[k] = '[REDACTED]'; continue; }
      out[k] = redact(v, k);
    }
    return out;
  }
  if (SECRET_KEYS.test(keyHint)) return '[REDACTED]';
  if (process.env.LOG_PII !== 'true' && PII_KEYS.test(keyHint)) return maskValue(keyHint, obj);
  return obj;
}

function write(level, msg, meta) {
  const record = { ts: new Date().toISOString(), level, msg, ...(meta ? { meta: redact(meta) } : {}) };
  if (auditStream) auditStream.write(JSON.stringify(record) + '\n');
  if (LEVELS[level] < currentLevel) return;
  const line = meta ? `${msg} ${JSON.stringify(record.meta)}` : msg;
  // Logs go to stderr so stdout stays clean for results / --json output.
  process.stderr.write(`[${level.toUpperCase()}] ${line}\n`);
}

export const logger = {
  debug: (m, meta) => write('debug', m, meta),
  info: (m, meta) => write('info', m, meta),
  warn: (m, meta) => write('warn', m, meta),
  error: (m, meta) => write('error', m, meta),
};
