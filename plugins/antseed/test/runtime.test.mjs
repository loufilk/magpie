import test from 'node:test';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, mkdir, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ANTSEED_CLI_VERSION, ANTSEED_ROUTER_VERSION, ANTSEED_VERIFIER_VERSION,
  buyerConfig, createRuntimeManager, isManagedRuntimeInstalled, normalizeRuntimePolicy, runtimePaths,
} from '../lib/runtime.mjs';

const fixture = fileURLToPath(new URL('./fixtures/runtime-cli.mjs', import.meta.url));
const fixtureBuyer = `
import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export class GatewayBuyer {
  constructor(options) { this.options = options; }
  start() {
    this.releaseFile = join(this.options.dataDir, 'release-fixture-buyer-' + process.pid);
    this.child = spawn(process.execPath, ['-e', [
      "const { existsSync } = require('node:fs');",
      "const timer = setInterval(() => { if (existsSync(process.argv[1])) process.exit(Number(process.argv[2])); }, 20);",
      "setTimeout(() => { clearInterval(timer); }, 12000);"
    ].join(' '), this.releaseFile, String(this.options.abnormalBuyerExit ? 19 : 0)], { stdio: 'ignore', detached: true });
    this._child = this.child;
    this.done = new Promise((resolve) => this.child.once('exit', () => { this._child = null; resolve(); }));
    this.child.unref();
    void this.options.save({ fixtureBuyerPid: this.child.pid, releaseFile: this.releaseFile });
  }
  async stop() {
    if (this.options.stopFails) throw new Error('fixture: interrupted Buyer shutdown');
    if (this.child) {
      this.child.ref();
      await writeFile(this.releaseFile, '');
      await this.done;
    }
  }
}
`;
const manager = (settings = {}) => createRuntimeManager({ prepareRuntime: async (options) => {
  const { runtimeDir } = runtimePaths(options);
  const cliPath = join(runtimeDir, 'dist', 'cli', 'index.mjs');
  const gatewayDir = join(runtimeDir, 'dist', 'gateway');
  await mkdir(join(runtimeDir, 'dist', 'cli'), { recursive: true });
  await mkdir(gatewayDir, { recursive: true });
  await copyFile(fixture, cliPath);
  await writeFile(join(runtimeDir, 'package.json'), '{"type":"module"}');
  await writeFile(join(gatewayDir, 'buyer-process.js'), fixtureBuyer);
  return { nodePath: process.execPath, cliPath, runtimeDir };
}, ...settings });
async function context(t, settings = {}) {
  const root = await mkdtemp(join(tmpdir(), 'magpie-antseed-runtime-'));
  const runtime = manager(settings);
  const options = { dataRoot: root, profile: 'testing', startupTimeoutMs: 10_000 };
  t.after(async () => { await runtime.stopManagedGateway('testing', options); await rm(root, { recursive: true, force: true }); });
  return { root, runtime, options, paths: runtimePaths(options) };
}

test('runtime paths reject traversal and never use a caller profile as a path', () => {
  for (const profile of ['..', '../wallet', 'x/y', '\\wallet', '', 'x'.repeat(49)]) assert.throws(() => runtimePaths({ profile }));
  assert.equal(runtimePaths({ dataRoot: '/tmp/antseed-test', profile: 'profile-1' }).dataDir, '/tmp/antseed-test/profiles/profile-1/antseed');
});

test('free-only has zero input, output and cache caps in the official buyer configuration', () => {
  const config = buyerConfig({ freeOnly: true, maxInputUsdPerMillion: 500, maxOutputUsdPerMillion: 800 }, 18888);
  assert.deepEqual(config.buyer.maxPricing.defaults, { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 });
  assert.equal(config.buyer.routingPreferences.maxInputUsdPerMillion, 0);
  assert.throws(() => normalizeRuntimePolicy({ maxInputUsdPerMillion: NaN }));
  assert.throws(() => normalizeRuntimePolicy({ maxOutputUsdPerMillion: -1 }));
  assert.throws(() => normalizeRuntimePolicy({ modelRoutes: {} }));
  assert.throws(() => normalizeRuntimePolicy({ allowedPeerIds: ['invalid'] }));
});

test('reading status and requesting console before initialization create no wallet', async (t) => {
  const { runtime, options, paths } = await context(t);
  const status = await runtime.runtimeStatus(options);
  assert.equal(status.initialized, false);
  assert.equal(status.running, false);
  await assert.rejects(runtime.consoleLink(options), /not been initialized/);
  await assert.rejects(stat(paths.profileDir), { code: 'ENOENT' });
  assert.equal(await isManagedRuntimeInstalled(options), false);
  await assert.rejects(stat(paths.profileDir), { code: 'ENOENT' });
});

test('package manifests without successful native validation are not installed', async (t) => {
  const { options, paths } = await context(t);
  for (const [name, version] of [['cli', ANTSEED_CLI_VERSION], ['router-local', ANTSEED_ROUTER_VERSION], ['antseed-verifier', ANTSEED_VERIFIER_VERSION]]) {
    const directory = join(paths.runtimeDir, 'node_modules', '@antseed', name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ version }));
  }
  assert.equal(await isManagedRuntimeInstalled(options), false);
});

test('concurrent setup spawns once, persists secrets privately, and reuses the same key after restart', async (t) => {
  const { runtime, options, paths } = await context(t);
  const connections = await Promise.all(Array.from({ length: 8 }, () => runtime.ensureManagedGateway(options)));
  assert.equal(new Set(connections.map((conn) => conn.apiKey)).size, 1);
  const fixtureState = () => readFile(join(paths.dataDir, 'fixture.json'), 'utf8').then(JSON.parse);
  assert.equal((await fixtureState()).starts, 1);
  assert.equal((await fixtureState()).creates, 1);
  assert.equal((await fixtureState()).parentProtocol.stdin, '1');
  assert.equal((await fixtureState()).parentProtocol.pid, String(process.pid));
  assert.equal((await fixtureState()).pluginDir, paths.runtimeDir);
  if (process.platform !== 'win32') {
    assert.equal((await stat(paths.credentialsPath)).mode & 0o777, 0o600);
    assert.equal((await stat(paths.profileDir)).mode & 0o777, 0o700);
  }
  const status = await runtime.runtimeStatus(options);
  assert.equal(status.running, true);
  assert.equal(JSON.stringify(status).includes('fixture_secret'), false);
  const state = JSON.parse(await readFile(paths.statePath, 'utf8'));
  assert.equal((await fetch(`http://127.0.0.1:${state.controlPort}/stop`, { method: 'POST' })).status, 401);
  assert.equal((await runtime.runtimeStatus(options)).running, true);
  assert.equal((await runtime.managementRequest('/status', {}, options)).status, 200);
  await runtime.stopManagedGateway('testing', options);
  assert.equal((await runtime.runtimeStatus(options)).phase, 'stopped');
  const receipt = JSON.parse(await readFile(receiptPath(paths, state), 'utf8'));
  assert.deepEqual(receipt, { version: 1, generation: state.generation, gatewayPid: state.childPid, buyerPid: (await fixtureState()).fixtureBuyerPid, phase: 'stopped' });
  const after = await runtime.ensureManagedGateway(options);
  assert.equal(after.apiKey, connections[0].apiKey);
  assert.equal((await fixtureState()).starts, 2);
  assert.equal((await fixtureState()).creates, 1);
});

test('a second runtime attaches via authenticated controller and can stop without signaling stored PIDs', async (t) => {
  const { runtime, options } = await context(t);
  const first = await runtime.ensureManagedGateway(options);
  const observer = manager();
  const second = await observer.ensureManagedGateway(options);
  assert.equal(first.baseURL, second.baseURL);
  assert.equal(first.keyId, second.keyId);
  assert.equal((await observer.stopManagedGateway('testing', options)).stopped, true);
  assert.equal((await runtime.runtimeStatus(options)).running, false);
});

test('simultaneous recovery of a stale setup lock starts only one gateway', async (t) => {
  const { runtime, options, paths } = await context(t);
  await mkdir(paths.profileDir, { recursive: true });
  await writeFile(join(paths.profileDir, '.setup.lock'), JSON.stringify({ pid: 2147483647, owner: 'dead-owner' }));
  const observer = manager();
  const [one, two] = await Promise.all([runtime.ensureManagedGateway(options), observer.ensureManagedGateway(options)]);
  assert.equal(one.baseURL, two.baseURL);
  const fixtureState = JSON.parse(await readFile(join(paths.dataDir, 'fixture.json'), 'utf8'));
  assert.equal(fixtureState.starts, 1);
  assert.equal(fixtureState.creates, 1);
});

test('policy updates restart the owned runtime and preserve its key', async (t) => {
  const { runtime, options, paths } = await context(t);
  const first = await runtime.ensureManagedGateway(options);
  const next = await runtime.ensureManagedGateway({ ...options, policy: { freeOnly: true } });
  assert.equal(next.keyId, first.keyId);
  const stored = JSON.parse(await readFile(join(paths.dataDir, 'fixture.json'), 'utf8'));
  assert.equal(stored.starts, 2);
  assert.equal(stored.policy.maxInputUsdPerMillion, 0);
  assert.equal(stored.policy.maxOutputUsdPerMillion, 0);
  assert.equal(stored.policy.maxCachedInputUsdPerMillion, 0);
});

test('managed config updates retain console-configured RPC and unrelated buyer settings', async (t) => {
  const { runtime, options, paths } = await context(t);
  await mkdir(paths.profileDir, { recursive: true });
  await writeFile(paths.configPath, JSON.stringify({ payments: { crypto: { rpcUrl: 'https://rpc.example.test' } }, buyer: { requestTimeoutMs: 43210, autoSweep: false } }));
  await runtime.ensureManagedGateway(options);
  const config = JSON.parse(await readFile(paths.configPath, 'utf8'));
  assert.equal(config.payments.crypto.rpcUrl, 'https://rpc.example.test');
  assert.equal(config.buyer.requestTimeoutMs, 43210);
  assert.equal(config.buyer.autoSweep, false);
});

test('startup cancellation closes the child and retains the initialized credential', async (t) => {
  const { runtime, options, paths } = await context(t);
  await mkdir(paths.dataDir, { recursive: true });
  await writeFile(join(paths.dataDir, 'fixture.json'), JSON.stringify({ creates: 0, starts: 0, keys: [], startDelay: 5000 }));
  const controller = new AbortController();
  const setup = runtime.ensureManagedGateway({ ...options, signal: controller.signal, onProgress: () => setTimeout(() => controller.abort(new Error('test cancelled')), 50) });
  await assert.rejects(setup, /test cancelled/);
  assert.equal((await runtime.runtimeStatus(options)).running, false);
  assert.equal((await runtime.runtimeStatus(options)).initialized, true);
});

test('cancelling one shared startup caller does not cancel the other caller', async (t) => {
  const { runtime, options, paths } = await context(t);
  await mkdir(paths.dataDir, { recursive: true });
  await writeFile(join(paths.dataDir, 'fixture.json'), JSON.stringify({ creates: 0, starts: 0, keys: [], startDelay: 300 }));
  const controller = new AbortController();
  const cancelled = runtime.ensureManagedGateway({ ...options, signal: controller.signal, onProgress: () => controller.abort(new Error('first caller cancelled')) });
  const remaining = runtime.ensureManagedGateway(options);
  await assert.rejects(cancelled, /first caller cancelled/);
  const result = await remaining;
  assert.equal(result.mode, 'managed');
  assert.equal((await runtime.runtimeStatus(options)).running, true);
  const stored = JSON.parse(await readFile(join(paths.dataDir, 'fixture.json'), 'utf8'));
  assert.equal(stored.starts, 1);
  assert.equal(stored.creates, 1);
});

test('a waiting caller aborts promptly while another caller still owns startup', async (t) => {
  const { runtime, options, paths } = await context(t);
  await mkdir(paths.dataDir, { recursive: true });
  await writeFile(join(paths.dataDir, 'fixture.json'), JSON.stringify({ creates: 0, starts: 0, keys: [], startDelay: 300 }));
  const controller = new AbortController();
  let firstFinished = false;
  const first = runtime.ensureManagedGateway(options).then((value) => { firstFinished = true; return value; });
  const second = runtime.ensureManagedGateway({ ...options, signal: controller.signal });
  controller.abort(new Error('waiting caller cancelled'));
  await assert.rejects(second, /waiting caller cancelled/);
  assert.equal(firstFinished, false);
  await first;
  assert.equal((await runtime.runtimeStatus(options)).running, true);
});

test('a crash between spawn and PID persistence cannot reopen the same wallet', async (t) => {
  const { runtime, options, paths } = await context(t);
  await mkdir(paths.profileDir, { recursive: true });
  await writeFile(paths.statePath, JSON.stringify({ version: 1, phase: 'starting', ownerPid: 2147483647,
    controlPort: 61001, gatewayPort: 61002, buyerPort: 61003, token: 'a'.repeat(64), generation: 'b'.repeat(32) }));
  await assert.rejects(runtime.ensureManagedGateway(options), /interrupted before its child PID was recorded/);
  await assert.rejects(stat(paths.credentialsPath), { code: 'ENOENT' });
  assert.equal(JSON.parse(await readFile(paths.statePath, 'utf8')).phase, 'starting');
});

test('an unbound live gateway PID prevents wallet reopening even with free ports', async (t) => {
  const { runtime, options, paths } = await context(t);
  await mkdir(paths.profileDir, { recursive: true });
  // This process stands in for a live child. The manager may check it, never signal it.
  await writeFile(paths.statePath, JSON.stringify({ version: 1, phase: 'starting', ownerPid: 2147483647, childPid: process.pid,
    controlPort: 61004, gatewayPort: 61005, buyerPort: 61006, token: 'c'.repeat(64), generation: 'd'.repeat(32) }));
  await assert.rejects(runtime.ensureManagedGateway(options), /owner or gateway is still alive/);
  await assert.rejects(stat(paths.credentialsPath), { code: 'ENOENT' });
});


async function occupiedPort(t, requested = 0, handler = (_req, res) => res.end('fixture-owned listener')) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(requested, '127.0.0.1', resolve); });
  const port = server.address().port;
  const close = () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
  t.after(close);
  return { port, close };
}

async function staleDescriptor(paths, gatewayPort, buyerPort, { receipt = true, legacy = false } = {}) {
  await mkdir(paths.profileDir, { recursive: true });
  const state = { version: legacy ? 1 : 2, phase: 'ready', ownerPid: 2147483647, childPid: 2147483646,
    controlPort: gatewayPort, gatewayPort, buyerPort, token: 'e'.repeat(64), generation: 'f'.repeat(32) };
  await writeFile(paths.statePath, JSON.stringify(state));
  if (receipt) await writeFile(receiptPath(paths, state), JSON.stringify({ version: 1, generation: state.generation, gatewayPid: state.childPid, buyerPid: 2147483645, phase: 'stopped' }));
  return state;
}
const receiptPath = (paths, state) => join(paths.profileDir, `runtime-buyer-${state.generation}.json`);


test('stale occupied ports are retried until both release, preserving the existing wallet and key', async (t) => {
  const { runtime, options, paths } = await context(t);
  const original = await runtime.ensureManagedGateway(options);
  await runtime.stopManagedGateway('testing', options);
  const gateway = await occupiedPort(t, original.gatewayPort);
  const buyer = await occupiedPort(t, original.buyerPort);
  await staleDescriptor(paths, gateway.port, buyer.port);
  let waiting = 0;
  const restarted = await runtime.ensureManagedGateway({ ...options, onProgress: (message) => {
    if (!message.startsWith('Waiting for the previous')) return;
    waiting++;
    void Promise.all([gateway.close(), buyer.close()]);
  } });
  assert.equal(waiting, 1);
  assert.equal(restarted.apiKey, original.apiKey);
  assert.equal(restarted.keyId, original.keyId);
  const stored = JSON.parse(await readFile(join(paths.dataDir, 'fixture.json'), 'utf8'));
  assert.equal(stored.starts, 2);
  assert.equal(stored.creates, 1);
});

test('persistent unrelated port occupancy is a typed error, never killed or bypassed with another wallet', async (t) => {
  const { runtime, options, paths } = await context(t, { recoveryTimeoutMs: 0 });
  const gateway = await occupiedPort(t);
  const buyer = await occupiedPort(t);
  const oldState = await staleDescriptor(paths, gateway.port, buyer.port);
  await assert.rejects(runtime.ensureManagedGateway(options), (error) => {
    assert.equal(error.code, 'antseed_runtime_ports_busy');
    assert.equal(error.status, 503);
    assert.equal(error.retryable, true);
    assert.match(error.publicMessage, new RegExp(`gateway port ${gateway.port}`));
    assert.match(error.publicMessage, new RegExp(`buyer port ${buyer.port}`));
    assert.equal(error.publicMessage.includes(oldState.token), false);
    assert.equal(error.publicMessage.includes(paths.profileDir), false);
    return true;
  });
  assert.deepEqual(JSON.parse(await readFile(paths.statePath, 'utf8')), oldState);
  await assert.rejects(stat(paths.credentialsPath), { code: 'ENOENT' });
  for (const port of [gateway.port, buyer.port]) {
    assert.equal(await (await fetch(`http://127.0.0.1:${port}/still-alive`)).text(), 'fixture-owned listener');
  }
});

test('cancelling the port-release wait stops recovery without reopening a wallet', async (t) => {
  const { runtime, options, paths } = await context(t);
  const gateway = await occupiedPort(t);
  const buyer = await occupiedPort(t);
  const oldState = await staleDescriptor(paths, gateway.port, buyer.port);
  const controller = new AbortController();
  const reason = new Error('cancel during port recovery');
  await assert.rejects(runtime.ensureManagedGateway({ ...options, signal: controller.signal, onProgress: (message) => {
    if (message.startsWith('Waiting for the previous')) controller.abort(reason);
  } }), (error) => error === reason);
  assert.deepEqual(JSON.parse(await readFile(paths.statePath, 'utf8')), oldState);
  await assert.rejects(stat(paths.credentialsPath), { code: 'ENOENT' });
});

test('a generation change during port recovery is retained and cannot be overwritten', async (t) => {
  const { runtime, options, paths } = await context(t);
  const gateway = await occupiedPort(t);
  const buyer = await occupiedPort(t);
  const oldState = await staleDescriptor(paths, gateway.port, buyer.port);
  const nextState = { ...oldState, generation: 'a'.repeat(32) };
  let rewrite;
  await assert.rejects(runtime.ensureManagedGateway({ ...options, onProgress: (message) => {
    if (message.startsWith('Waiting for the previous')) rewrite = writeFile(paths.statePath, JSON.stringify(nextState));
  } }), { code: 'antseed_runtime_stopping' });
  await rewrite;
  assert.deepEqual(JSON.parse(await readFile(paths.statePath, 'utf8')), nextState);
  await assert.rejects(stat(paths.credentialsPath), { code: 'ENOENT' });
});


test('a recorded child becoming live during recovery blocks restart even before its ports bind', async (t) => {
  const { runtime, options, paths } = await context(t);
  const gateway = await occupiedPort(t);
  const buyer = await occupiedPort(t);
  const oldState = await staleDescriptor(paths, gateway.port, buyer.port);
  const nextState = { ...oldState, childPid: process.pid };
  let rewrite;
  await assert.rejects(runtime.ensureManagedGateway({ ...options, onProgress: (message) => {
    if (message.startsWith('Waiting for the previous')) rewrite = writeFile(paths.statePath, JSON.stringify(nextState));
  } }), { code: 'antseed_runtime_owner_alive' });
  await rewrite;
  assert.deepEqual(JSON.parse(await readFile(paths.statePath, 'utf8')), nextState);
  await assert.rejects(stat(paths.credentialsPath), { code: 'ENOENT' });
});


test('only the occupied buyer port is diagnosed while the gateway port is free', async (t) => {
  const { runtime, options, paths } = await context(t, { recoveryTimeoutMs: 0 });
  const gateway = await occupiedPort(t);
  const buyer = await occupiedPort(t);
  await gateway.close();
  await staleDescriptor(paths, gateway.port, buyer.port);
  await assert.rejects(runtime.ensureManagedGateway(options), (error) => {
    assert.equal(error.code, 'antseed_runtime_ports_busy');
    assert.match(error.publicMessage, new RegExp(`buyer port ${buyer.port}`));
    assert.equal(error.publicMessage.includes(`gateway port ${gateway.port}`), false);
    return true;
  });
  await assert.rejects(stat(paths.credentialsPath), { code: 'ENOENT' });
});

test('an authenticated controller reappearing during recovery prevents a second startup', async (t) => {
  const { runtime, options, paths } = await context(t);
  let responding = false;
  const gateway = await occupiedPort(t, 0, (req, res) => {
    if (responding && req.url === '/status' && req.headers.authorization === `Bearer ${'e'.repeat(64)}`) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ generation: 'f'.repeat(32), running: false, starting: true }));
    } else res.writeHead(401).end();
  });
  const buyer = await occupiedPort(t);
  const oldState = await staleDescriptor(paths, gateway.port, buyer.port);
  await assert.rejects(runtime.ensureManagedGateway({ ...options, onProgress: (message) => {
    if (message.startsWith('Waiting for the previous')) responding = true;
  } }), { code: 'antseed_runtime_stopping' });
  assert.deepEqual(JSON.parse(await readFile(paths.statePath, 'utf8')), oldState);
  await assert.rejects(stat(paths.credentialsPath), { code: 'ENOENT' });
});

async function availablePorts(t) {
  const gateway = await occupiedPort(t);
  const buyer = await occupiedPort(t);
  await Promise.all([gateway.close(), buyer.close()]);
  return [gateway.port, buyer.port];
}

test('legacy descriptor without Buyer exit proof remains fenced even when ports are free', async (t) => {
  const { runtime, options, paths } = await context(t);
  const [gatewayPort, buyerPort] = await availablePorts(t);
  const legacy = await staleDescriptor(paths, gatewayPort, buyerPort, { receipt: false, legacy: true });
  await assert.rejects(runtime.ensureManagedGateway(options), { code: 'antseed_runtime_recovery_required', retryable: false });
  assert.deepEqual(JSON.parse(await readFile(paths.statePath, 'utf8')), legacy);
  assert.equal((await runtime.runtimeStatus(options)).phase, 'recovery-required');
  await assert.rejects(stat(paths.credentialsPath), { code: 'ENOENT' });
});

test('a stale receipt from another PID or generation cannot unlock an old profile', async (t) => {
  const { runtime, options, paths } = await context(t);
  const [gatewayPort, buyerPort] = await availablePorts(t);
  const prior = await staleDescriptor(paths, gatewayPort, buyerPort, { receipt: false });
  for (const wrong of [{ gatewayPid: prior.childPid - 1 }, { generation: '9'.repeat(32) }]) {
    await writeFile(receiptPath(paths, prior), JSON.stringify({ version: 1, phase: 'stopped', gatewayPid: prior.childPid, buyerPid: 2147483645, generation: prior.generation, ...wrong }));
    await assert.rejects(runtime.ensureManagedGateway(options), { code: 'antseed_runtime_recovery_required' });
  }
  assert.deepEqual(JSON.parse(await readFile(paths.statePath, 'utf8')), prior);
});

async function waitForRecoveryRequired(runtime, options) {
  // A refused startup returns before its synthetic child and controller have
  // fully exited. Allow CI scheduling delay, but require the actual terminal
  // phase rather than treating the intermediate stopping state as success.
  const start = performance.now();
  const deadline = start + 8_000;
  let status;
  do {
    status = await runtime.runtimeStatus(options);
    if (status.phase === 'recovery-required') return;
    if (status.running) break;
    await sleep(25);
  } while (performance.now() < deadline);
  assert.fail(`Expected recovery-required after Gateway exit; last phase=${status.phase}, running=${status.running}, waitMs=${Math.round(performance.now() - start)}`);
}

test('a zero-exit gateway with failed Buyer shutdown cannot restart an unbound Buyer wallet', async (t) => {
  const { runtime, options, paths } = await context(t);
  const wallet = join(paths.dataDir, 'fixture.json');
  let release;
  await mkdir(paths.dataDir, { recursive: true });
  await writeFile(wallet, JSON.stringify({ creates: 0, starts: 0, keys: [], stopFails: true }));
  t.after(() => release && writeFile(release, '').catch(() => {}));
  const conn = await runtime.ensureManagedGateway(options);
  const old = JSON.parse(await readFile(paths.statePath, 'utf8'));
  const stored = JSON.parse(await readFile(wallet, 'utf8'));
  const buyer = stored.fixtureBuyerPid;
  release = stored.releaseFile;
  assert.ok(Number.isSafeInteger(buyer));
  assert.doesNotThrow(() => process.kill(buyer, 0));
  const observer = manager();
  assert.deepEqual(await observer.stopManagedGateway('testing', { ...options, wait: false }), { profile: 'testing', stopped: false, stopping: true });
  await waitForRecoveryRequired(runtime, options);
  assert.equal(JSON.parse(await readFile(receiptPath(paths, old), 'utf8')).phase, 'owned');
  assert.doesNotThrow(() => process.kill(buyer, 0));
  assert.deepEqual(JSON.parse(await readFile(paths.statePath, 'utf8')), old);
  const buyerPort = await occupiedPort(t, conn.buyerPort);
  await buyerPort.close();
  await assert.rejects(runtime.ensureManagedGateway(options), { code: 'antseed_runtime_recovery_required' });
  assert.equal(JSON.parse(await readFile(wallet, 'utf8')).starts, 1);
  await writeFile(release, '');
});

test('an attach-only Gateway never becomes a managed ready route', async (t) => {
  const { runtime, options, paths } = await context(t);
  await mkdir(paths.dataDir, { recursive: true });
  const fixtureState = join(paths.dataDir, 'fixture.json');
  await writeFile(fixtureState, JSON.stringify({ creates: 0, starts: 0, keys: [], attachForeignBuyer: true }));
  await assert.rejects(runtime.ensureManagedGateway({ ...options, startupTimeoutMs: 600 }), { code: 'antseed_runtime_stopping' });
  assert.equal((await runtime.runtimeStatus(options)).running, false);
  await waitForRecoveryRequired(runtime, options);
  assert.equal(JSON.parse(await readFile(fixtureState, 'utf8')).starts, 1);
  const state = JSON.parse(await readFile(paths.statePath, 'utf8'));
  await assert.rejects(stat(receiptPath(paths, state)), { code: 'ENOENT' });
});

test('a confirmed nonzero Buyer exit does not authorize an automatic wallet restart', async (t) => {
  const { runtime, options, paths } = await context(t);
  await mkdir(paths.dataDir, { recursive: true });
  const wallet = join(paths.dataDir, 'fixture.json');
  await writeFile(wallet, JSON.stringify({ creates: 0, starts: 0, keys: [], abnormalBuyerExit: true }));
  await runtime.ensureManagedGateway(options);
  const before = JSON.parse(await readFile(paths.statePath, 'utf8'));
  await assert.rejects(runtime.stopManagedGateway('testing', options), { code: 'antseed_runtime_recovery_required' });
  assert.equal((await runtime.runtimeStatus(options)).phase, 'recovery-required');
  assert.deepEqual(JSON.parse(await readFile(paths.statePath, 'utf8')), before);
  await assert.rejects(runtime.ensureManagedGateway(options), { code: 'antseed_runtime_recovery_required' });
  assert.equal(JSON.parse(await readFile(wallet, 'utf8')).starts, 1);
});
