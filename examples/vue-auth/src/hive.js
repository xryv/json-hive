// hive.js — minimal working json-hive core (ESM)
// Collections as folders; append-only JSONL journal; snapshot materialization; simple indexes.
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, writeFile, readFile, unlink } from 'node:fs/promises';
import { ensureDir, genId, appendJSONL, readJSON, writeJSONAtomic } from './utils.js';
import { applyQuery, matches } from './query.js';
import { acquireLock } from './lock.js';

function collectionPaths(root, name) {
  const base = join(root, name);
  return {
    base,
    journal: join(base, 'collection.jsonl'),
    snapshot: join(base, 'snapshot.json'),
    indexesDir: join(base, 'indexes')
  };
}

async function loadSnapshot(paths) {
  const snap = await readJSON(paths.snapshot, null);
  if (snap && typeof snap === 'object') return snap;
  // No snapshot — derive from journal
  const state = Object.create(null);
  if (existsSync(paths.journal)) {
    await readJSONL(paths.journal, (op) => {
      if (op._op === 'insert') state[op.id] = { ...op.doc };
      else if (op._op === 'update' && state[op.id]) Object.assign(state[op.id], op.patch);
      else if (op._op === 'remove') delete state[op.id];
    });
  }
  await ensureDir(paths.base);
  await writeJSONAtomic(paths.snapshot, state);
  return state;
}

async function updateIndexes(indexesDir, field, changeType, value, id) {
  if (!field) return;
  await ensureDir(indexesDir);
  const path = join(indexesDir, `${field}.index.json`);
  const map = (await readJSON(path, null)) || {};
  const key = String(value);
  if (changeType === 'add') {
    map[key] = map[key] || [];
    if (!map[key].includes(id)) map[key].push(id);
  } else if (changeType === 'remove') {
    if (map[key]) map[key] = map[key].filter((x) => x !== id);
  }
  await writeJSONAtomic(path, map);
}

async function rebuildIndex(paths, field, state) {
  const map = {};
  for (const [id, doc] of Object.entries(state)) {
    const val = doc[field];
    const key = String(val);
    if (!(key in map)) map[key] = [];
    map[key].push(id);
  }
  await ensureDir(paths.indexesDir);
  await writeJSONAtomic(join(paths.indexesDir, `${field}.index.json`), map);
}

async function readJSONL(file, onLine) {
  // Local light reader to avoid circular import concerns
  const { createReadStream } = await import('node:fs');
  const rlMod = await import('node:readline');
  try {
    const stream = createReadStream(file, { encoding: 'utf8' });
    const rl = rlMod.default.createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try { await onLine(JSON.parse(trimmed)); } catch {}
    }
  } catch { /* file may not exist */ }
}

export async function openHive(rootDir) {
  await mkdir(rootDir, { recursive: true });

  async function collection(name) {
    const paths = collectionPaths(rootDir, name);
    await mkdir(paths.base, { recursive: true });

    // in-memory snapshot cache
    let state = await loadSnapshot(paths);

    return {
      name,

      async ensureIndex(field) {
        await rebuildIndex(paths, field, state);
      },

      async insert(doc) {
        const id = doc.id || genId();
        const rec = { _op: 'insert', id, _ts: Date.now(), doc };
        const release = await acquireLock(paths.base);
        try {
          await appendJSONL(paths.journal, rec);
          state[id] = { ...doc, id };
          // update indexes for first-level fields present in doc
          for (const [k, v] of Object.entries(doc)) {
            await updateIndexes(paths.indexesDir, k, 'add', v, id);
          }
          await writeJSONAtomic(paths.snapshot, state);
        } finally {
          await release();
        }
        return { id };
      },

      async find(query = {}) {
        // simple index use: where: { field: { $eq: value } }
        const where = query.where || {};
        let candidates = Object.values(state);

        const keys = Object.keys(where || {});
        if (keys.length === 1 && where[keys[0]] && typeof where[keys[0]] === 'object' && '$eq' in where[keys[0]]) {
          // try index
          const field = keys[0];
          const val = where[field]['$eq'];
          const map = await readJSON(join(paths.indexesDir, `${field}.index.json`), null);
          if (map && map[String(val)]) {
            const ids = new Set(map[String(val)]);
            candidates = candidates.filter((d) => ids.has(d.id));
          }
        }

        return applyQuery(candidates, query);
      },

      async update(whereOrById, patch) {
        let ids = [];
        if (whereOrById && typeof whereOrById === 'object' && 'id' in whereOrById) {
          ids = [whereOrById.id];
        } else if (typeof whereOrById === 'string') {
          ids = [whereOrById];
        } else {
          const docs = await this.find({ where: whereOrById, select: ['id'] });
          ids = docs.map((d) => d.id);
        }
        if (!ids.length) return { updated: 0 };

        const release = await acquireLock(paths.base);
        try {
          for (const id of ids) {
            if (!state[id]) continue;
            // maintain indexes: remove old values, then add new
            const before = { ...state[id] };
            const rec = { _op: 'update', id, _ts: Date.now(), patch };
            await appendJSONL(paths.journal, rec);
            Object.assign(state[id], patch);
            for (const [k, oldV] of Object.entries(before)) {
              if (k in patch) await updateIndexes(paths.indexesDir, k, 'remove', oldV, id);
            }
            for (const [k, newV] of Object.entries(patch)) {
              await updateIndexes(paths.indexesDir, k, 'add', newV, id);
            }
          }
          await writeJSONAtomic(paths.snapshot, state);
        } finally {
          await release();
        }
        return { updated: ids.length };
      },

      async remove(whereOrById) {
        let ids = [];
        if (whereOrById && typeof whereOrById === 'object' && 'id' in whereOrById) {
          ids = [whereOrById.id];
        } else if (typeof whereOrById === 'string') {
          ids = [whereOrById];
        } else {
          const docs = await this.find({ where: whereOrById, select: ['id'] });
          ids = docs.map((d) => d.id);
        }
        if (!ids.length) return { removed: 0 };

        const release = await acquireLock(paths.base);
        try {
          for (const id of ids) {
            if (!state[id]) continue;
            const rec = { _op: 'remove', id, _ts: Date.now() };
            await appendJSONL(paths.journal, rec);
            // update indexes to remove current values
            for (const [k, v] of Object.entries(state[id])) {
              if (k === 'id') continue;
              await updateIndexes(paths.indexesDir, k, 'remove', v, id);
            }
            delete state[id];
          }
          await writeJSONAtomic(paths.snapshot, state);
        } finally {
          await release();
        }
        return { removed: ids.length };
      },

      async compact() {
        // Snapshot already reflects current state; still, rewrite to ensure consistency
        const release = await acquireLock(paths.base);
        try {
          await writeJSONAtomic(paths.snapshot, state);
        } finally {
          await release();
        }
        return { ok: true };
      }
    };
  }

  async function tx(work) {
    // Minimal single-writer wrapper: delegate to collections; lock will be per-collection on write.
    // For now, just run the callback; further journaling can be layered later.
    return work({ collection });
  }

  return { collection, tx };
}
