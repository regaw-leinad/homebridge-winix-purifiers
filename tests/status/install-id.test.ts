import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadInstallId } from '../../src/status/install-id';

describe('loadInstallId', () => {
  let file: string;

  beforeEach(async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'winix-install-id-'));
    file = path.join(directory, 'winix-purifiers', 'install-id');
  });

  it('creates an id and saves it', async () => {
    const id = await loadInstallId(file);

    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await readFile(file, 'utf8')).toBe(id);
  });

  it('returns the same id on the next load', async () => {
    const id = await loadInstallId(file);

    expect(await loadInstallId(file)).toBe(id);
  });

  it('replaces an empty file', async () => {
    await loadInstallId(file);
    await writeFile(file, ' \n', 'utf8');

    expect(await loadInstallId(file)).toMatch(/^[0-9a-f-]{36}$/);
  });
});
