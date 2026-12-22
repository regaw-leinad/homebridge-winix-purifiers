import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WinixModelGroup } from 'winix-api';
import { ModelCatalog } from '../src/catalog';

const DAY_MS = 24 * 60 * 60 * 1000;
const log = { debug: vi.fn() } as never;

function group(modelId: string, aqiLabels: string): WinixModelGroup {
  const attribute = (attrId: string, labels: string) => ({
    attrId, attrNm: attrId, attrEnm: attrId, attrVal: labels, attrEval: labels, min: '', max: '', interval: '',
  });
  return {
    modelGroupId: modelId,
    modelId,
    modelGroupName: modelId,
    region: 'US',
    modelInfoList: [{
      modelGroupId: modelId,
      modelId,
      modelName: modelId,
      productGroup: 'Air01',
      productGroupName: 'Air Purifier (US)',
      controlInfoList: [attribute('A05', aqiLabels), attribute('A16', '100:100%/70:70%/30:30%/0:OFF'), attribute('A21', '')],
      sensorInfoList: [attribute('S03', '01:Good/02:Fair/03:Poor/04:Very Poor')],
    }],
  };
}

describe('ModelCatalog', () => {
  let cachePath: string;
  let fetchCatalog: ReturnType<typeof vi.fn<() => Promise<WinixModelGroup[]>>>;

  beforeEach(async () => {
    cachePath = path.join(await mkdtemp(path.join(tmpdir(), 'winix-catalog-')), 'nested', 'model-catalog.json');
    fetchCatalog = vi.fn(async () => [group('C710_US', '01:Good/02:Fair/03:Poor/04:Very Poor')]);
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const newCatalog = () => new ModelCatalog(cachePath, fetchCatalog, log);

  it('knows nothing before the first fetch', async () => {
    const catalog = newCatalog();
    await catalog.load();
    expect(catalog.values('C710_US', 'A05')).toBeUndefined();
  });

  it('lists a model\'s values lowest first, from controls and sensors', async () => {
    const catalog = newCatalog();
    await catalog.refreshIfStale();

    expect(catalog.values('C710_US', 'A05')).toEqual(['01', '02', '03', '04']);
    expect(catalog.values('C710_US', 'A16')).toEqual(['0', '30', '70', '100']);
    expect(catalog.values('C710_US', 'S03')).toEqual(['01', '02', '03', '04']);
  });

  it('has no values for an attribute without labels, or an unknown model or attribute', async () => {
    const catalog = newCatalog();
    await catalog.refreshIfStale();

    expect(catalog.values('C710_US', 'A21')).toBeUndefined();
    expect(catalog.values('C710_US', 'A99')).toBeUndefined();
    expect(catalog.values('NOPE', 'A05')).toBeUndefined();
  });

  it('reads the cache at the next start without asking Winix', async () => {
    await newCatalog().refreshIfStale();
    fetchCatalog.mockClear();

    const catalog = newCatalog();
    await catalog.load();
    await catalog.refreshIfStale();

    expect(fetchCatalog).not.toHaveBeenCalled();
    expect(catalog.values('C710_US', 'A05')).toEqual(['01', '02', '03', '04']);
  });

  it('asks Winix again once the cache is a day old', async () => {
    const catalog = newCatalog();
    await catalog.refreshIfStale();

    vi.setSystemTime(Date.now() + DAY_MS - 1000);
    await catalog.refreshIfStale();
    expect(fetchCatalog).toHaveBeenCalledTimes(1);

    fetchCatalog.mockResolvedValue([group('C710_US', '01:Good/02:Fair/03:Poor')]);
    vi.setSystemTime(Date.now() + 1000);
    await catalog.refreshIfStale();

    expect(fetchCatalog).toHaveBeenCalledTimes(2);
    expect(catalog.values('C710_US', 'A05')).toEqual(['01', '02', '03']);
  });

  it('keeps the cached copy when Winix fails, and tries again next time', async () => {
    const catalog = newCatalog();
    await catalog.refreshIfStale();
    const cached = await readFile(cachePath, 'utf8');

    vi.setSystemTime(Date.now() + DAY_MS);
    fetchCatalog.mockRejectedValue(new Error('MULTI LOGIN'));
    await catalog.refreshIfStale();
    await catalog.refreshIfStale();

    expect(fetchCatalog).toHaveBeenCalledTimes(3);
    expect(catalog.values('C710_US', 'A05')).toEqual(['01', '02', '03', '04']);
    expect(await readFile(cachePath, 'utf8')).toBe(cached);
  });

  it('ignores a cache file it cannot read', async () => {
    await newCatalog().refreshIfStale();
    await writeFile(cachePath, '{not json');

    const catalog = newCatalog();
    await catalog.load();

    expect(catalog.values('C710_US', 'A05')).toBeUndefined();
  });

  it('uses the first entry when Winix lists a model more than once', async () => {
    fetchCatalog.mockResolvedValue([
      group('C710_US', '01:Good/02:Fair/03:Poor/04:Very Poor'),
      group('C710_US', '01:Good/02:Fair/03:Poor'),
    ]);
    const catalog = newCatalog();
    await catalog.refreshIfStale();

    expect(catalog.values('C710_US', 'A05')).toHaveLength(4);
  });
});
