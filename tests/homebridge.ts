import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { API } from 'homebridge';

// Homebridge 2 exports only its entry file, so internals are loaded by path.
const homebridgeEntry = require.resolve('homebridge');
const hapEntry = createRequire(homebridgeEntry).resolve(
  homebridgeEntry.includes(`${path.sep}dist${path.sep}`) ? '@homebridge/hap-nodejs' : 'hap-nodejs',
);
const load = (entry: string, file: string) => import(pathToFileURL(path.join(path.dirname(entry), file)).href);

const { HomebridgeAPI } = await load(homebridgeEntry, 'api.js');
const { IdentifierCache } = await load(hapEntry, 'lib/model/IdentifierCache.js');

export const newApi = (): API => new HomebridgeAPI();
export const newIdentifierCache = (username: string): unknown => new IdentifierCache(username);
