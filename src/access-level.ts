import type { FastifyRequest } from 'fastify';
import { RequestError } from './errors.js';
import { keyRefusal } from './key.js';

// An optional second key that can only read. This file is the same in every service of local-ai-kit.

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Whether the read-only key may use this route. Routes that don't say so are refused, so a new one is safe until someone decides. */
    reads?: boolean;
  }
}

/** For the options of a route that changes nothing. */
export const READS = { config: { reads: true } };

export interface Keys {
  apiKey: string | null;
  readApiKey: string | null;
}

/** Throws if the two keys can't protect anything together. The messages must not repeat them. */
export function checkKeys({ apiKey, readApiKey }: Keys): void {
  if (readApiKey === null) return;
  if (apiKey === null) throw new Error('READ_API_KEY needs API_KEY to be set too. Without it, anyone can change everything');
  if (apiKey === readApiKey) throw new Error('READ_API_KEY must be different from API_KEY');
}

const isReader = ({ apiKey, readApiKey }: Keys, { routeOptions, headers }: FastifyRequest): boolean =>
  readApiKey !== null && keyRefusal(apiKey, routeOptions.url, headers.authorization) !== null && keyRefusal(readApiKey, routeOptions.url, headers.authorization) === null;

/** Throws if the request's key, or lack of one, doesn't allow it. */
export function checkAccess(keys: Keys, request: FastifyRequest): void {
  const { routeOptions, headers } = request;
  const refusal = keyRefusal(keys.apiKey, routeOptions.url, headers.authorization);
  if (refusal === null) return;
  if (!isReader(keys, request)) throw new RequestError(401, 'invalid_api_key', refusal);
  // An address that doesn't exist has no route, and gets the usual 404.
  if (routeOptions.url !== undefined && routeOptions.config.reads !== true) throw new RequestError(403, 'read_only_key', 'This API key can only read. To change anything, use the main one');
}

/** What the request's key allows. */
export const accessOf = (keys: Keys, request: FastifyRequest): 'read_only' | 'read_write' => (isReader(keys, request) ? 'read_only' : 'read_write');
