import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refusalReason } from '../src/access.js';

const allowed: Array<[string, string | undefined, string[]?]> = [
  ['localhost:9876', undefined],
  ['127.0.0.1:9876', undefined],
  ['[::1]:9876', undefined],
  ['host.docker.internal:9876', undefined],
  ['host.containers.internal:9876', undefined],
  ['local-transcribe:8080', undefined],
  ['192.168.1.20:9876', undefined],
  ['localhost:9876', 'http://127.0.0.1:3000'],
  ['localhost:9876', 'http://localhost:9876'],
  ['localhost:4321', 'http://localhost:4321'], // the UI on a custom port
  ['192.168.1.20:9876', 'http://192.168.1.20:9876'],
  ['transcribe.lan:9876', 'http://transcribe.lan:9876', ['Transcribe.lan']],
  ['localhost:9876', 'https://app.example', ['app.example']],
];
const refused: Array<[string | undefined, string | undefined, string[]?]> = [
  [undefined, undefined],
  ['evil.example:9876', undefined], // DNS rebinding
  ['evil.example:9876', 'http://evil.example:9876'],
  ['localhost.evil.example', undefined],
  ['localhost:9876', 'https://evil.example'],
  ['localhost:9876', 'http://203.0.113.5:9876'], // any site can be served from an address
  ['localhost:9876', 'null'], // sandboxed frame or local file
  ['transcribe.lan', undefined, ['other.lan']],
];

for (const [host, origin, hosts] of allowed) {
  test(`allows host=${host} origin=${origin}`, () => assert.equal(refusalReason(host, origin, hosts), null));
}
for (const [host, origin, hosts] of refused) {
  test(`refuses host=${host} origin=${origin}`, () => assert.ok(refusalReason(host, origin, hosts)));
}
