import type { FastifyRequest } from 'fastify';
import { RequestError } from './errors.js';
import { keyRefusal, readKey } from './key.js';

// An optional key that can only read. This file is the same in every service of local-ai-kit.

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Whether the read-only key may use this route. Routes that don't say so are refused, so a new one is safe until someone decides. */
    reads?: boolean;
  }
}

/** For the options of a route that changes nothing. */
export const READS = { config: { reads: true } };

/** With only a read-only key, every request needs it, and nobody can make changes. With neither, everything is open. */
export interface Keys {
  apiKey: string | null;
  readApiKey: string | null;
  /** The keys that local-ai-kit shares between its services. Each works as well as the service's own of the same kind. */
  sharedApiKey?: string | null;
  sharedReadApiKey?: string | null;
}

// A shared key only counts beside one of the same kind. The kit passes on the shared one as the service's
// own, unless that was set, so having none means that someone turned it off for this service.
const both = (own: string | null, shared: string | null | undefined): string[] => (own == null ? [] : shared == null ? [own] : [own, shared]);
const mainKeys = ({ apiKey, sharedApiKey }: Keys): string[] => both(apiKey, sharedApiKey);
const readOnlyKeys = ({ readApiKey, sharedReadApiKey }: Keys): string[] => both(readApiKey, sharedReadApiKey);

/** Throws if a read-only key would allow everything. The message must not repeat it. */
export function checkKeys(keys: Keys): void {
  const main = mainKeys(keys);
  if (readOnlyKeys(keys).some(key => main.includes(key))) throw new Error('READ_API_KEY must be different from API_KEY. The same goes for keys shared with other services');
}

/** Reads the keys from the settings, and throws if they can't be used. */
export function readKeys(env: NodeJS.ProcessEnv): Required<Keys> {
  const read = (name: string): string | null => readKey(name, env[name]);
  const keys = { apiKey: read('API_KEY'), readApiKey: read('READ_API_KEY'), sharedApiKey: read('SHARED_API_KEY'), sharedReadApiKey: read('SHARED_READ_API_KEY') };
  // local-ai-kit says here which keys were set for this service alone. "main" without "read" means that
  // someone turned off its main key, and the read-only one is shared by all the services. It stays open then.
  if (keys.apiKey === null && env['OWN_KEYS'] === 'main') keys.readApiKey = null;
  checkKeys(keys);
  return keys;
}

const refusalFor = (key: string, { routeOptions, headers }: FastifyRequest): string | null => keyRefusal(key, routeOptions.url, headers.authorization);
const accepts = (keys: string[], request: FastifyRequest): boolean => keys.some(key => refusalFor(key, request) === null);

function isReader(keys: Keys, request: FastifyRequest): boolean {
  const readers = readOnlyKeys(keys);
  // Some addresses need no key at all.
  if (readers.length === 0 || keyRefusal(readers[0]!, request.routeOptions.url, undefined) === null) return false;
  return accepts(readers, request) && !accepts(mainKeys(keys), request);
}

/** Throws if the request's key, or lack of one, doesn't allow it. */
export function checkAccess(keys: Keys, request: FastifyRequest): void {
  const all = [...mainKeys(keys), ...readOnlyKeys(keys)];
  if (all.length === 0) return;
  if (!accepts(all, request)) throw new RequestError(401, 'invalid_api_key', refusalFor(all[0]!, request)!);
  // An address that doesn't exist has no route, and gets the usual 404.
  const { url, config } = request.routeOptions;
  if (!isReader(keys, request) || url === undefined || config.reads === true) return;
  throw new RequestError(403, 'read_only_key', keys.apiKey === null
    ? 'This service is read-only, as it has no main API key. To change anything, set one, and use that'
    : 'This API key can only read. To change anything, use the main one');
}

/** What the request's key allows. */
export const accessOf = (keys: Keys, request: FastifyRequest): 'read_only' | 'read_write' => (isReader(keys, request) ? 'read_only' : 'read_write');
