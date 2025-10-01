// utils.js — filesystem helpers, id gen, JSON/JSONL IO (ESM, zero deps)
import { mkdir, readFile, writeFile, rename, open, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true });
}

export function nowTs() {
  return new Date().toISOString();
}

export function genId() {
  const ts = new Date().toISOString().replace(/[-:.]/g, '').replace('T', 'T').replace('Z', 'Z');
  const rand = Math.random().toString(36).slice(2, 8);
  return `${ts}-${rand}`;
}

export async function readJSON(file, fallback = null) {
  try {
    const buf = await readFile(file, 'utf8');
    return JSON.parse(buf);
  } catch {
    return fallback;
  }
}

export async function writeJSONAtomic(file, data) {
  await ensureDir(dirname(file));
  const tmp = `${file}.tmp-${Math.random().toString(36).slice(2)}`;
  await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await rename(tmp, file);
}

export async function appendJSONL(file, obj) {
  await ensureDir(dirname(file));
  const fh = await open(file, 'a');
  try {
    await fh.appendFile(JSON.stringify(obj) + '\n', 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
}

export async function readJSONL(file, onLine) {
  try {
    await stat(file);
  } catch {
    return;
  }
  const stream = createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      await onLine(obj);
    } catch {
      // ignore corrupt trailing lines
      continue;
    }
  }
}

export function __dirname(importMetaUrl) {
  const __filename = fileURLToPath(importMetaUrl);
  return dirname(__filename);
}

export function pick(obj, fields) {
  if (!fields) return obj;
  const out = {};
  for (const f of fields) out[f] = obj[f];
  return out;
}
