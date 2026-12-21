import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export async function loadInstallId(file: string): Promise<string> {
  const saved = (await readFile(file, 'utf8').catch(() => '')).trim();
  if (saved) {
    return saved;
  }

  const id = randomUUID();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, id, 'utf8');
  return id;
}
