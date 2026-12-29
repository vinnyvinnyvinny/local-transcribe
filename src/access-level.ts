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
}

/** Throws if the read-only key would allow everything. The message must not repeat it. */
export function checkKeys({ apiKey, readApiKey }: Keys): void {
  if (apiKey !== null && apiKey === readApiKey) throw new Error('READ_API_KEY must be different from API_KEY');
}

/** Reads both keys from the settings, and throws if they can't be used. */
export function readKeys(env: NodeJS.ProcessEnv): Keys {
  const keys = { apiKey: readKey('API_KEY', env['API_KEY']), readApiKey: readKey('READ_API_KEY', env['READ_API_KEY']) };
  // local-ai-kit says here which keys were set for this service alone. "main" without "read" means that
  // someone turned off its main key, and the read-only one is shared by all the services. It stays open then.
  if (keys.apiKey === null && env['OWN_KEYS'] === 'main') keys.readApiKey = null;
  checkKeys(keys);
  return keys;
}

const refusalFor = (key: string | null, { routeOptions, headers }: FastifyRequest): string | null => keyRefusal(key, routeOptions.url, headers.authorization);

function isReader({ apiKey, readApiKey }: Keys, request: FastifyRequest): boolean {
  if (readApiKey === null || refusalFor(readApiKey, request) !== null) return false;
  // Without a main key, only the addresses that need no key at all are left.
  if (apiKey === null) return keyRefusal(readApiKey, request.routeOptions.url, undefined) !== null;
  return refusalFor(apiKey, request) !== null;
}

/** Throws if the request's key, or lack of one, doesn't allow it. */
export function checkAccess(keys: Keys, request: FastifyRequest): void {
  if (!isReader(keys, request)) {
    const refusal = refusalFor(keys.apiKey ?? keys.readApiKey, request);
    if (refusal !== null) throw new RequestError(401, 'invalid_api_key', refusal);
    return;
  }
  // An address that doesn't exist has no route, and gets the usual 404.
  const { url, config } = request.routeOptions;
  if (url === undefined || config.reads === true) return;
  throw new RequestError(403, 'read_only_key', keys.apiKey === null
    ? 'This service is read-only, as it has no main API key. To change anything, set one, and use that'
    : 'This API key can only read. To change anything, use the main one');
}

/** What the request's key allows. */
export const accessOf = (keys: Keys, request: FastifyRequest): 'read_only' | 'read_write' => (isReader(keys, request) ? 'read_only' : 'read_write');
