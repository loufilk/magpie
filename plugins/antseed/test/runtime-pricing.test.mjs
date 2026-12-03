import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { runtimePaths, createRuntimeManager } from '../lib/runtime.mjs';
import { join } from 'node:path';

test('managed freeOnly refuses positive or undecodable Buyer overrides without startup or data changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'magpie-antseed-price-policy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let starts = 0;
  const runtime = createRuntimeManager({ prepareRuntime: async () => {
    starts++;
    throw new Error('runtime_prepare_sentinel');
  } });
  const options = { dataRoot: root, profile: 'pricing-guard', policy: { freeOnly: true } };
  const paths = runtimePaths(options);
  await mkdir(paths.dataDir, { recursive: true });
  for (const providers of [
    { p: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 0 } } },
    { p: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { s: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 1 } } } },
    { p: { defaults: { inputUsdPerMillion: '0', outputUsdPerMillion: 0 } } },
    [ { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 } } ],
  ]) {
    const raw = JSON.stringify({ buyer: { maxPricing: { providers } }, network: { bootstrapNodes: ['keep-existing-value'] } });
    await writeFile(paths.configPath, raw);
    await assert.rejects(runtime.ensureManagedGateway(options), { code: 'antseed_runtime_free_policy_conflict', status: 503, retryable: false });
    assert.equal(starts, 0);
    assert.equal(await readFile(paths.configPath, 'utf8'), raw);
  }
  const zero = JSON.stringify({ buyer: { maxPricing: { providers: { p: { defaults: { inputUsdPerMillion: 0, outputUsdPerMillion: 0 }, services: { s: { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 } } } } } } });
  await writeFile(paths.configPath, zero);
  await assert.rejects(runtime.ensureManagedGateway(options), /runtime_prepare_sentinel/);
  assert.equal(starts, 1);
  const positive = JSON.stringify({ buyer: { maxPricing: { providers: { p: { defaults: { inputUsdPerMillion: 1, outputUsdPerMillion: 0 } } } } } });
  await writeFile(paths.configPath, positive);
  await assert.rejects(runtime.ensureManagedGateway({ ...options, policy: { freeOnly: false } }), /runtime_prepare_sentinel/);
  assert.equal(starts, 2);
});
