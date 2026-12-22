import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { WinixModelGroup } from 'winix-api';
import { Logger } from 'homebridge';
import path from 'node:path';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;

type LabelsByAttribute = Record<string, string>;

interface CatalogCache {
  fetchedAt: number;
  models: Record<string, LabelsByAttribute>;
}

/**
 * Winix's value labels per model, cached on disk. Labels only: the live status decides what a purifier supports.
 */
export class ModelCatalog {
  private cache?: CatalogCache;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly cachePath: string,
    private readonly fetchCatalog: () => Promise<WinixModelGroup[]>,
    private readonly log: Logger,
  ) {
  }

  async load(): Promise<void> {
    try {
      const cache: CatalogCache = JSON.parse(await readFile(this.cachePath, { encoding: 'utf8' }));
      if (typeof cache.fetchedAt === 'number' && cache.models) {
        this.cache = cache;
      }
    } catch {
      this.log.debug('No cached Winix model catalog');
    }
  }

  startRefreshing(): void {
    void this.refreshIfStale();
    this.timer = setInterval(() => void this.refreshIfStale(), CHECK_INTERVAL_MS);
  }

  stopRefreshing(): void {
    clearInterval(this.timer);
  }

  /**
   * The values a model can report for an attribute, lowest first. Undefined when the catalog doesn't list any.
   */
  values(modelId: string, attribute: string): string[] | undefined {
    const labels = this.cache?.models[modelId]?.[attribute];
    if (!labels) {
      return undefined;
    }
    return labels.split('/')
      .map(label => label.split(':')[0])
      .sort((a, b) => Number(a) - Number(b));
  }

  async refreshIfStale(): Promise<void> {
    if (this.cache && Date.now() - this.cache.fetchedAt < MAX_AGE_MS) {
      return;
    }

    try {
      this.cache = { fetchedAt: Date.now(), models: toModels(await this.fetchCatalog()) };
      await mkdir(path.dirname(this.cachePath), { recursive: true });
      await writeFile(this.cachePath, JSON.stringify(this.cache), { encoding: 'utf8' });
      this.log.debug('Refreshed the Winix model catalog');
    } catch (e: unknown) {
      this.log.debug('Could not refresh the Winix model catalog:', e instanceof Error ? e.message : String(e));
    }
  }
}

function toModels(groups: WinixModelGroup[]): Record<string, LabelsByAttribute> {
  const models: Record<string, LabelsByAttribute> = {};
  for (const model of groups.flatMap(g => g.modelInfoList ?? [])) {
    if (models[model.modelId]) {
      continue;
    }
    const labels: LabelsByAttribute = {};
    for (const attribute of [...model.controlInfoList ?? [], ...model.sensorInfoList ?? []]) {
      labels[attribute.attrId] = attribute.attrEval || attribute.attrVal || '';
    }
    models[model.modelId] = labels;
  }
  return models;
}
