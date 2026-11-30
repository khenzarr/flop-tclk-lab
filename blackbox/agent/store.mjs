import { mkdir, open, readFile, rename, readdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const queues = new Map();
const fileQueues = new Map();

// Node readers on Windows can prevent replacing an open destination. Serialize
// this process's reads with its atomic replacement, including across store instances.
async function fileOperation(path, action) {
  const previous = fileQueues.get(path) ?? Promise.resolve();
  const operation = previous.catch(() => {}).then(action);
  fileQueues.set(path, operation);
  try { return await operation; }
  finally { if (fileQueues.get(path) === operation) fileQueues.delete(path); }
}

export class AgentStore {
  constructor(root) { this.root = resolve(root, 'agent'); }
  path(id) {
    if (!/^agent-[0-9a-f-]{36}$/.test(id)) throw new Error('RUN_NOT_FOUND');
    return resolve(this.root, `${id}.json`);
  }
  async read(id) {
    return fileOperation(this.path(id), async () => {
      try { return JSON.parse(await readFile(this.path(id), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') throw new Error('RUN_NOT_FOUND'); throw error; }
    });
  }
  async list() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const names = (await readdir(this.root)).filter(name => /^agent-[0-9a-f-]{36}\.json$/.test(name));
    if (names.length > 5000) throw new Error('HISTORY_LIMIT_REACHED');
    const runs = await Promise.all(names.map(name => this.read(name.slice(0, -5))));
    return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async save(run) {
    const path = this.path(run.id);
    return fileOperation(path, async () => {
      const temporary = `${path}.${randomUUID()}.tmp`;
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(`${JSON.stringify(run)}\n`); await file.sync(); } finally { await file.close(); }
      // Other Windows processes may briefly hold the destination without delete sharing.
      // Retry only this same atomic file replacement; never delete the old record or replay work.
      for (let attempt = 0; ; attempt++) {
        try { await rename(temporary, path); break; }
        catch (error) {
          if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
          await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
        }
      }
      try { const dir = await open(this.root, 'r'); try { await dir.sync(); } finally { await dir.close(); } } catch {}
      return structuredClone(run);
    });
  }
  async transaction(action) {
    const previous = queues.get(this.root) ?? Promise.resolve();
    let release; const pending = new Promise(resolveNext => { release = resolveNext; });
    const tail = previous.then(() => pending); queues.set(this.root, tail);
    await previous;
    let lock;
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      // A crash leaves a fail-closed lock. No stale lock is ever deleted automatically.
      try { lock = await open(resolve(this.root, 'transaction.lock'), 'wx', 0o600); }
      catch { throw new Error('LOCAL_STATE_BUSY'); }
      return await action();
    } finally {
      try { if (lock) { await lock.close(); await rm(resolve(this.root, 'transaction.lock')); } }
      finally { release(); if (queues.get(this.root) === tail) queues.delete(this.root); }
    }
  }
}
