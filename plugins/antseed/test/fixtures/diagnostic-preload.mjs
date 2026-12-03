// Isolate the real diagnostic CLI from sockets, Docker and external HTTP.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';

let unexpectedRequest = false;
const allowPublic = process.env.ANTSEED_DIAGNOSTIC_TEST_ALLOW_PUBLIC === 'true';
function expectRequest(expected, label) {
  if (!expected) unexpectedRequest = true;
  assert.ok(expected, label);
}
dns.lookup = async host => {
  expectRequest(allowPublic && ['dht1.antseed.com', 'dht2.antseed.com', 'router.bittorrent.com', 'router.utorrent.com', 'dht.transmissionbt.com'].includes(host), `Unexpected diagnostic DNS: ${host}`);
  return [];
};
dgram.createSocket = () => {
  const socket = new EventEmitter();
  socket.bind = () => queueMicrotask(() => socket.emit('error', Object.assign(new Error('Test socket disabled'), { code: 'EACCES' })));
  socket.close = () => {};
  return socket;
};
childProcess.spawnSync = () => ({ status: 1, stdout: '' });
syncBuiltinESMExports();

const status = JSON.parse(process.env.ANTSEED_DIAGNOSTIC_TEST_STATUS);
const httpStatus = Number(process.env.ANTSEED_DIAGNOSTIC_TEST_HTTP_STATUS ?? 200);
const models = JSON.parse(process.env.ANTSEED_DIAGNOSTIC_TEST_MODELS);
const advertised = JSON.parse(process.env.ANTSEED_DIAGNOSTIC_TEST_ADVERTISED);
let failed = false;
globalThis.fetch = async (url, init) => {
  expectRequest(init?.method === 'GET', 'Only GET is allowed');
  const base = 'http://127.0.0.1:28377';
  if (url === base + '/_antseed/status') {
    if (!failed && process.env.ANTSEED_DIAGNOSTIC_TEST_TEMP_REFUSAL === 'true') {
      failed = true;
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }
    return Response.json(status, { status: httpStatus });
  }
  if (url === base + '/v1/models?type=text' || url === base + '/v1/models?type=text&scope=network') {
    const peers = status?.peerCount ?? status?.peers;
    // Cold or invalid status must not request a catalog that can trigger Buyer work.
    expectRequest(httpStatus === 200 && Number.isSafeInteger(peers) && peers > 0, 'Catalog read on a cold Buyer');
    return Response.json(url.endsWith('scope=network') ? advertised : models);
  }
  if (allowPublic && url === 'https://antscan.co/api/marketplace?limit=1') return Response.json({});
  expectRequest(false, `Unexpected diagnostic request: ${url}`);
};
process.on('exit', () => { if (unexpectedRequest) process.exitCode = 1; });
