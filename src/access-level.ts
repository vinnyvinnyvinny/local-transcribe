import type { FastifyRequest } from 'fastify';
import { RequestError } from './errors.js';
import { isOpen, keyRefusal, readKey } from './key.js';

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

// A shared key only counts beside one of the same kind. readKeys() makes the shared main key the service's own
// if it has none. A read-only one is different: having none means that someone turned it off for this service.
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
  // Someone chose to leave this service open, so no key counts, not even a shared read-only one.
  if (isOpen(env['API_KEY'])) return { apiKey: null, readApiKey: null, sharedApiKey: null, sharedReadApiKey: null };
  const read = (name: string): string | null => readKey(name, env[name]);
  const sharedApiKey = isOpen(env['SHARED_API_KEY']) ? null : read('SHARED_API_KEY');
  // An empty main key is the same as none, so the shared one still counts: a blank line must not open the service.
  const keys = { apiKey: read('API_KEY') ?? sharedApiKey, readApiKey: read('READ_API_KEY'), sharedApiKey, sharedReadApiKey: read('SHARED_READ_API_KEY') };
  checkKeys(keys);
  return keys;
}

const ONLY_HERE = /^(127(\.\d+){3}|localhost|\[?::1\]?)$/i;

/**
 * What to say in the log if the service needs no key, or null if there is nothing to say. Throws if other
 * devices can reach it, and nobody chose that. In a container, only BIND_ADDRESS can say whether they can.
 */
export function noKeyWarning(env: NodeJS.ProcessEnv, keys: Keys, host: string, otherKeys = 0): string | null {
  if (mainKeys(keys).length + readOnlyKeys(keys).length + otherKeys > 0) return null;
  const address = env['BIND_ADDRESS'];
  if (ONLY_HERE.test(address || host)) return null;
  const chosen = isOpen(env['API_KEY']);
  if (address && !chosen) {
    throw new Error(`Other devices can connect, as the address is ${address}, but there is no key. Set API_KEY (LOCAL_AI_API_KEY in local-ai-kit), or set it to "open" to let anyone who can connect do everything`);
  }
  return `There is no key${chosen ? ', as API_KEY is "open"' : ''}. Anyone who can connect can do everything`;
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
