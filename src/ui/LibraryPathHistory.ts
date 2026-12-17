import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SfxError } from '../sfx/models.js';

// Parse only. Never probe a mapped drive or UNC host for autocomplete.
function normalize(input: string) {
  const value = input.trim().replace(/^"(.*)"$/, '$1').replaceAll('/', '\\');
  if (!/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+)/i.test(value) || /[\x00-\x1f<>"|?*]/.test(value) || value.slice(2).includes(':')) {
    throw new SfxError('请填写完整的磁盘或共享目录路径');
  }
  const normalized = path.win32.normalize(value);
  return /^[a-z]:\\$/i.test(normalized) ? normalized : normalized.replace(/\\$/, '');
}

export class LibraryPathHistory {
  constructor(private readonly dir = path.join(process.env.SPIELKISTE_DATA_DIR ||
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'), 'Spielkiste'), 'library-history')) {}

  // Independent records allow desktop and web to update different folders concurrently.
  private file(value: string) {
    return path.join(this.dir, createHash('sha256').update(value.toLowerCase()).digest('hex') + '.json');
  }

  async update(input: string, forget = false) {
    const value = normalize(input);
    const file = this.file(value);
    if (forget) return fs.rm(file, { force: true });
    await fs.mkdir(this.dir, { recursive: true });
    const temp = file + '.' + randomUUID();
    try {
      await fs.writeFile(temp, JSON.stringify({ path: value, used: Date.now() }), { mode: 0o600 });
      await fs.rename(temp, file);
    } finally { await fs.rm(temp, { force: true }); }
  }

  async list() {
    const names = await fs.readdir(this.dir).catch(error => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    const records = await Promise.all(names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(async name => {
      try {
        const file = path.join(this.dir, name);
        const entry = JSON.parse(await fs.readFile(file, 'utf8'));
        if (Number.isFinite(entry.used) && this.file(normalize(entry.path)) === file) {
          return { path: String(entry.path), used: Number(entry.used) };
        }
      } catch { /* Ignore one damaged or concurrently removed record. */ }
    }));
    return records.filter(entry => entry !== undefined).sort((a,b) => b.used - a.used).map(entry => entry.path);
  }
}
