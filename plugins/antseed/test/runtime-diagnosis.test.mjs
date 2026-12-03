import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { diagnoseManagedRuntime, formatRuntimeDiagnosis } from '../lib/runtime-diagnosis.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/antseed-plugin.mjs', import.meta.url));

async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), 'magpie-antseed-diag-'));
  t.after(() => rm(root, { recursive: true, force:true }));
  return root;
}

async function listen(t, handler) {
  const server = createServer(handler);
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}

const ready = { phase:'ready', running:true, installed:true, initialized:true, cliVersion:'0.1.259', gatewayPort:18379,
  buyerPort:18377, baseURL:'http://127.0.0.1:18379/v1' };

test('diagnose masks raw configuration and does not probe malformed or nonlocal runtime targets', async () => {
  for (const baseURL of ['http://127.0.0.1:18378/v1', 'https://127.0.0.1:18379/v1', 'http://127.1:18379/v1',
    'http://127.0.0.1:18379/v1?secret=credential', 'http://user:secret@127.0.0.1:18379/v1', 'http://localhost:18379/v1']) {
    const report = await diagnoseManagedRuntime({}, {
      runtimeStatus: async () => ({ ...ready, baseURL, dataDir:'/home/private', apiKey:'private', token:'runtime-secret',
        policy:{ allow:'private-peer' }, ownerPid:4281, profile:'private-profile', cliVersion:'private-version' }),
      fetchImpl: () => assert.fail('unverified targets must never be fetched'),
    });
    assert.equal(report.reason, 'health-not-checked');
    assert.equal(report.expectedCliVersion, null);
    assert.equal(report.buyer.discovery, 'not-checked');
    assert.doesNotMatch(JSON.stringify(report), /private|secret|credential|4281/);
  }
});

test('diagnose preserves lifecycle uncertainty and redacts read errors without starting anything', async () => {
  for (const phase of ['stopped', 'starting', 'stopping', 'owner-alive', 'ports-busy', 'recovery-required', 'unknown']) {
    const report = await diagnoseManagedRuntime({}, {
      runtimeStatus: async () => ({ ...ready, phase, running:false }),
      fetchImpl: () => assert.fail('non-running states must never be fetched'),
    });
    assert.equal(report.reason, phase);
    assert.equal(report.gateway.health, 'not-checked');
    assert.equal(report.inferenceRequests, 0);
    assert.equal(report.paymentRequests, 0);
    if (phase === 'recovery-required') assert.match(formatRuntimeDiagnosis(report), /Do not delete the wallet or credentials/);
  }
  const readFailure = await diagnoseManagedRuntime({}, {
    runtimeStatus: async () => { throw new Error('Cannot read /private/unredacted/config: token-is-secret'); },
  });
  assert.equal(readFailure.reason, 'state-read-failed');
  assert.doesNotMatch(formatRuntimeDiagnosis(readFailure), /unredacted|secret/);
});

test('CLI diagnose in a cold profile does not initialize files or disclose its private path', async t => {
  const root = await sandbox(t);
  const { stdout, stderr } = await exec(process.execPath,
    [cli, 'diagnose', '--profile', 'neverinitialized', '--data-root', root, '--json']);
  const report = JSON.parse(stdout);
  assert.equal(report.phase, 'uninitialized');
  assert.equal(report.initialized, false);
  assert.equal(report.gateway.health, 'not-checked');
  assert.equal(report.buyer.discovery, 'not-checked');
  assert.equal(stderr, '');
  assert.ok(!stdout.includes(root));
  await assert.rejects(stat(join(root, 'profiles')), { code:'ENOENT' });
});

test('CLI diagnose distinguishes an authenticated ready controller from a failing gateway without mutating state', async t => {
  const root = await sandbox(t);
  const profile = join(root, 'profiles', 'diagnose');
  await mkdir(profile, { recursive:true });
  const generation = '1'.repeat(32);
  const token = '2'.repeat(64);
  const calls = [];
  const controlPort = await listen(t, (req, res) => {
    calls.push(['controller', req.method, req.url, req.headers.authorization]);
    if (req.headers.authorization !== `Bearer ${token}`) return res.writeHead(401).end();
    res.writeHead(200, { 'content-type':'application/json' }).end(JSON.stringify({ running:true, generation }));
  });
  let healthStatus = 503;
  const gatewayPort = await listen(t, (req, res) => {
    calls.push(['gateway', req.method, req.url, req.headers.authorization]);
    res.writeHead(healthStatus).end('private upstream body');
  });
  const buyer = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio:['pipe', 'ignore', 'ignore'] });
  const buyerExited = once(buyer, 'exit');
  t.after(async () => { buyer.stdin.end(); await buyerExited; });
  assert.ok(buyer.pid > 0);
  const runtimePath = join(profile, 'runtime.json');
  const saved = { phase:'ready', gatewayPort, buyerPort:18377, controlPort, token, generation, childPid:process.pid };
  await writeFile(runtimePath, JSON.stringify({ ...saved, version:1 }), { mode:0o600 });
  await writeFile(join(profile, 'credentials.json'), '{"apiKey":"private-fixture-key"}', { mode:0o600 });
  const args = [cli, 'diagnose', '--profile', 'diagnose', '--data-root', root, '--json'];
  const legacy = await exec(process.execPath, args);
  assert.equal(JSON.parse(legacy.stdout).reason, 'recovery-required', 'a legacy controller alone is not readiness');
  assert.equal(JSON.parse(legacy.stdout).gateway.health, 'not-checked');

  const before = JSON.stringify({ ...saved, version:2 });
  const receiptPath = join(profile, `runtime-buyer-${generation}.json`);
  const receipt = JSON.stringify({ version:1, generation, gatewayPid:saved.childPid, buyerPid:buyer.pid, phase:'owned' });
  await writeFile(runtimePath, before, { mode:0o600 });
  await writeFile(receiptPath, receipt, { mode:0o600 });
  const blocked = await exec(process.execPath, args);
  assert.equal(JSON.parse(blocked.stdout).reason, 'gateway-unavailable');
  healthStatus = 200;
  const passed = await exec(process.execPath, args);
  assert.equal(JSON.parse(passed.stdout).reason, 'gateway-responding');
  assert.ok(!passed.stdout.includes(root) && !passed.stdout.includes(token));
  assert.doesNotMatch(passed.stdout, /private upstream body|private-fixture-key/);
  assert.deepEqual(calls, [
    ['controller','GET','/status',`Bearer ${token}`], // legacy: stop before probing the gateway
    ['controller','GET','/status',`Bearer ${token}`], ['gateway','GET','/healthz',undefined],
    ['controller','GET','/status',`Bearer ${token}`], ['gateway','GET','/healthz',undefined],
  ]);
  assert.equal(await readFile(runtimePath, 'utf8'), before);
  assert.equal(await readFile(receiptPath, 'utf8'), receipt);
  assert.equal(await readFile(join(profile, 'credentials.json'), 'utf8'), '{"apiKey":"private-fixture-key"}');
  await assert.rejects(stat(join(profile,'settings.json')), { code:'ENOENT' });
});
