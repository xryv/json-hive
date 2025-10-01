// lock.js — simple advisory file lock (single-writer)
// Creates <collection>/.lock exclusively; retries briefly if busy.
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';

export async function acquireLock(dir, retries = 40, delayMs = 25) {
  const path = join(dir, '.lock');
  for (let i = 0; i < retries; i++) {
    try {
      const fh = await open(path, 'wx'); // exclusive create
      await fh.writeFile(String(process.pid));
      await fh.sync();
      return async () => {
        try { await fh.close(); } catch {}
        try { await unlink(path); } catch {}
      };
    } catch (e) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw new Error(`lock: could not acquire ${path}`);
}
