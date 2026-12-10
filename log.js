/**
 * File logger for wx-hub. Every line goes to `~/.dsh-wx-hub/wx-hub.log`.
 *
 * Retention: entries older than `MAX_AGE_DAYS` are dropped automatically, and
 * the file never grows past `MAX_BYTES` (the newest lines win). No server, no
 * network — just a file you can read later.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = path.join(os.homedir(), '.dsh-wx-hub');
const FILE = path.join(DIR, 'wx-hub.log');
const MAX_AGE_DAYS = 7;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_LINES = 20_000;
const TRIM_EVERY = 200;

let writes = 0;

function trim() {
  try {
    const raw = fs.readFileSync(FILE, 'utf-8');
    const cutoff = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    const lines = [];
    for (const line of raw.split('\n')) {
      if (line === '') continue;
      const ts = Date.parse(line.slice(0, 24));
      if (!Number.isFinite(ts) || ts >= cutoff) lines.push(line);
    }
    const kept = lines.slice(-MAX_LINES);
    if (kept.length !== lines.length || kept.length * 120 < raw.length * 0.9) {
      fs.writeFileSync(FILE, kept.length > 0 ? `${kept.join('\n')}\n` : '', 'utf-8');
    }
  } catch { /* nothing to trim */ }
}

function detailText(detail) {
  if (detail === undefined) return '';
  if (typeof detail === 'string') return ` ${detail}`;
  try { return ` ${JSON.stringify(detail)}`; } catch { return ` ${String(detail)}`; }
}

export function log(scope, message, detail) {
  const line = `${new Date().toISOString()} [${scope}] ${message}${detailText(detail)}`.slice(0, 3000);
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.appendFileSync(FILE, `${line}\n`, 'utf-8');
    writes += 1;
    let size = 0;
    try { size = fs.statSync(FILE).size; } catch { /* first write */ }
    if (size > MAX_BYTES || writes % TRIM_EVERY === 0) trim();
  } catch { /* logging must never throw */ }
  try { console.log(`[wx-hub] ${line}`); } catch { /* no console */ }
}

export function logError(scope, message, error, extra) {
  const err = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const stack = error instanceof Error && error.stack ? error.stack.split('\n').slice(1, 4).join(' | ') : '';
  log(scope, `ERROR ${message}`, { ...(extra || {}), err, stack });
}

export function logFile() {
  return FILE;
}
