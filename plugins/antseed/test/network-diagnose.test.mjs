import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../bin/antseed-network-diagnose.mjs', import.meta.url));
const preload = new URL('./fixtures/diagnostic-preload.mjs', import.meta.url).href;
// Minimal projection of the status counts reported in the user's Core acceptance.
const coreStatus = JSON.parse(readFileSync(new URL('./fixtures/core-buyer-status-20261126.json', import.meta.url), 'utf8'));

function diagnose(status, { stdin = false, httpStatus = 200, models = { data: [] }, advertised = models, extra = [], tempRefusal = false, allowPublic = false, config, seconds = '0' } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'antseed-diagnostic-test-'));
  try {
    const configFile = join(home, 'buyer-config.json');
    if (config !== undefined) writeFileSync(configFile, typeof config === 'string' ? config : JSON.stringify(config));
    const entry = stdin ? ['--input-type=module', '-'] : [script];
    const result = spawnSync(process.execPath, ['--import', preload, ...entry, '--data-root', home, '--buyer-port', '28377', '--seconds', seconds, ...(config !== undefined ? ['--config', configFile] : []), ...extra], {
      cwd: fileURLToPath(new URL('../bin/', import.meta.url)),
      env: {
        HOME: home,
        XDG_DATA_HOME: home,
        MAGPIE_ANTSEED_RUNTIME_DIR: join(home, 'runtime'),
        ANTSEED_DIAGNOSTIC_TEST_STATUS: JSON.stringify(status),
        ANTSEED_DIAGNOSTIC_TEST_HTTP_STATUS: String(httpStatus),
        ANTSEED_DIAGNOSTIC_TEST_MODELS: JSON.stringify(models),
        ANTSEED_DIAGNOSTIC_TEST_ADVERTISED: JSON.stringify(advertised),
        ANTSEED_DIAGNOSTIC_TEST_TEMP_REFUSAL: String(tempRefusal),
        ANTSEED_DIAGNOSTIC_TEST_ALLOW_PUBLIC: String(allowPublic),
      },
      input: stdin ? readFileSync(script, 'utf8') : undefined,
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.stderr, '');
    const records = result.stdout.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(records.some(row => row.check === 'fatal'), false, result.stdout);
    const buyer = records.findLast(row => row.check === 'buyer');
    const summary = records.find(row => row.check === 'result');
    assert.ok(buyer, result.stdout);
    assert.ok(summary, result.stdout);
    assert.equal(summary.inferencePosts, 0);
    assert.equal(summary.paymentPosts, 0);
    return { exitCode: result.status, buyer, summary, records };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function expectDiscovery(status, counts, observed, options) {
  const result = diagnose(status, options);
  assert.equal(result.exitCode, observed ? 0 : 2);
  assert.deepEqual({ dhtNodes: result.buyer.dhtNodes, peers: result.buyer.peers }, counts);
  assert.equal(result.summary.discoveryObserved, observed);
  return result;
}

test('Core Buyer status with 99 DHT nodes and 105 peers exits successfully', () => {
  expectDiscovery(coreStatus, { dhtNodes: 99, peers: 105 }, true);
});

test('Core Buyer status also succeeds with the Docker stdin invocation', () => {
  expectDiscovery(coreStatus, { dhtNodes: 99, peers: 105 }, true, { stdin: true });
});

test('legacy Buyer status fields remain supported', () => {
  expectDiscovery({ dhtNodes: 12, peers: 8 }, { dhtNodes: 12, peers: 8 }, true);
});

test('each discovery count independently accepts its current or legacy field', () => {
  expectDiscovery({ dhtNodeCount: 99, peers: 105 }, { dhtNodes: 99, peers: 105 }, true);
  expectDiscovery({ dhtNodes: 99, peerCount: 105 }, { dhtNodes: 99, peers: 105 }, true);
});

test('current fields take precedence, including zero counts', () => {
  for (const [dhtNodeCount, peerCount] of [[99, 105], [0, 105], [99, 0], [0, 0]]) {
    expectDiscovery({ dhtNodeCount, peerCount, dhtNodes: 12, peers: 8 },
      { dhtNodes: dhtNodeCount, peers: peerCount }, dhtNodeCount > 0 && peerCount > 0);
  }
});

test('null current fields fall back to legacy counts', () => {
  expectDiscovery({ dhtNodeCount: null, peerCount: null, dhtNodes: 12, peers: 8 }, { dhtNodes: 12, peers: 8 }, true);
});

test('missing or invalid counts remain unknown and fail discovery', () => {
  expectDiscovery(null, { dhtNodes: null, peers: null }, false);
  expectDiscovery({}, { dhtNodes: null, peers: null }, false);
  for (const value of [undefined, null, '99', -1, 0.5, Number.MAX_SAFE_INTEGER + 1, true, [], {}]) {
    expectDiscovery({ dhtNodeCount: value, peerCount: 105 }, { dhtNodes: null, peers: 105 }, false);
    expectDiscovery({ dhtNodeCount: 99, peerCount: value }, { dhtNodes: 99, peers: null }, false);
  }
  for (const value of ['99', -1]) {
    expectDiscovery({ dhtNodeCount: value, peerCount: 105, dhtNodes: 12, peers: 8 }, { dhtNodes: null, peers: 105 }, false);
    expectDiscovery({ dhtNodes: 99, peers: value }, { dhtNodes: 99, peers: null }, false);
  }
});

test('unavailable Buyer status exits with discovery failure', () => {
  const result = expectDiscovery(coreStatus, { dhtNodes: null, peers: null }, false, { httpStatus: 503 });
  assert.equal(result.buyer.error, 'HTTP_503');
});


const pinned = '0123456789abcdef0123456789abcdef01234567';
const offer = fields => ({
  peerId: pinned, serviceId: 'flash', type: 'text',
  inputUsdPerMillion: 0, outputUsdPerMillion: 0,
  ...fields,
});
const catalog = (...peers) => ({ data: [{ id: 'model-family', type: 'text', peers }] });

test('a transient connection error is retried without inference; a nonretryable response stops', () => {
  const healthy = diagnose(coreStatus, { tempRefusal: true, seconds: '1' });
  assert.equal(healthy.exitCode, 0);
  assert.equal(healthy.records.filter(row => row.check === 'buyer')[0].reason, 'buyer_not_ready');
  assert.equal(healthy.buyer.reason, 'discovery_observed');
  assert.ok(healthy.summary.attempts > 1);
  const denied = diagnose(coreStatus, { httpStatus: 403, seconds: '10' });
  assert.equal(denied.exitCode, 2);
  assert.equal(denied.summary.attempts, 1);
  assert.equal(denied.summary.reason, 'buyer_status_error');
});

test('default and private scopes cannot touch any public probe', () => {
  assert.equal(diagnose(coreStatus).records.find(row => row.check === 'bootstrap_summary').skipped, 'public_probes_not_requested');
  const isolated = diagnose(coreStatus, { extra: ['--probe-public'], config: { network: { noOfficialBootstrap: true } } });
  assert.equal(isolated.exitCode, 0);
  assert.equal(isolated.records.find(row => row.check === 'public_marketplace').skipped, 'official_bootstrap_disabled');
  const malformed = diagnose(coreStatus, { extra: ['--probe-public'], config: 'not JSON' });
  assert.equal(malformed.exitCode, 0);
  assert.equal(malformed.records.find(row => row.check === 'public_marketplace').skipped, 'unknown_bootstrap_config');
});

test('opt-in public probes are identified separately from local discovery', () => {
  const result = diagnose(coreStatus, { extra: ['--probe-public'], allowPublic: true, config: { network: { noOfficialBootstrap: false } } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.summary.probeScope, 'local_and_opt_in_public');
  assert.equal(result.records.find(row => row.check === 'public_marketplace').source, 'cached_not_local_discovery');
  assert.equal(result.records.find(row => row.check === 'bootstrap_summary').fallbackProbed, 3);
});

test('distinguish cold DHT from a live DHT with no peers without triggering catalog refresh', () => {
  const extra = ['--model', `${pinned}@flash`];
  for (const [dhtNodeCount, reason] of [[0, 'no_dht_nodes'], [99, 'no_peers']]) {
    const r = diagnose({ dhtNodeCount, peerCount: 0 }, { extra });
    assert.equal(r.exitCode, 2);
    assert.equal(r.summary.reason, reason);
    assert.equal(r.buyer.catalogModels, null);
  }
});

test('eligible pinned catalog offer is never claimed to be inference-verified', () => {
  const r = diagnose(coreStatus, { extra: ['--model', `0x${pinned.toUpperCase()}@flash`, '--free-only'], models: catalog(offer()) });
  assert.equal(r.exitCode, 0);
  assert.equal(r.summary.reason, 'catalog_eligible_unverified');
  assert.equal(r.summary.funnel.eligibleRoutes, 1);
  assert.equal(r.summary.freshness, 'unknown');
  assert.equal(r.summary.inferenceVerified, false);
});

test('fixed peer absent and model absent are different from price filtering', () => {
  for (const [target, reason] of [[`${pinned}@different`, 'pinned_candidate_not_in_catalog'], ['different', 'no_candidates']]) {
    const r = diagnose(coreStatus, { extra: ['--model', target], models: catalog(offer()) });
    assert.equal(r.exitCode, 2);
    assert.equal(r.summary.reason, reason);
  }
  const r = diagnose(coreStatus, { extra: ['--model', `${pinned}@flash`, '--free-only'], models: catalog(offer(), offer({ inputUsdPerMillion: 0.1 })) });
  assert.equal(r.exitCode, 2);
  assert.equal(r.summary.reason, 'candidates_filtered');
  assert.deepEqual(r.summary.funnel, { advertisedRoutes: 1, eligibleRoutes: 0, conditionalRoutes: 0, excludedRoutes: 1, reasons: { not_proven_zero_price: 1 } });
});

test('freshness uses actual Buyer timestamp, never infers freshness from startup or health', () => {
  const extra = ['--model', 'model-family', '--max-age-ms', '1000'];
  const r = diagnose({ ...coreStatus, peersUpdatedAt: Date.now() - 60_000, startedAt: Date.now() }, { extra, models: catalog(offer({ health: { status: 'healthy', checkedAt: Date.now() } })) });
  assert.equal(r.exitCode, 2);
  assert.equal(r.summary.reason, 'catalog_snapshot_stale');
  assert.ok(r.summary.catalogAgeMs >= 60_000);
  const unknown = diagnose(coreStatus, { extra, models: catalog(offer()) });
  assert.equal(unknown.exitCode, 2);
  assert.equal(unknown.summary.reason, 'catalog_snapshot_age_unknown');
});

test('staking eligibility and unreadable price policy stay unverified', () => {
  const extra = ['--model', 'model-family', '--free-only'];
  const staked = diagnose(coreStatus, { extra, models: catalog(offer({ freeTier: { base: { stakersOnly: true } } })) });
  assert.equal(staked.exitCode, 2);
  assert.equal(staked.summary.reason, 'candidate_eligibility_unknown');
  assert.equal(staked.summary.funnel.reasons.stake_required_unverified, 1);
  const invalid = diagnose(coreStatus, { extra, models: catalog(offer()), config: 'not JSON' });
  assert.equal(invalid.summary.reason, 'candidate_eligibility_unknown');
  assert.equal(invalid.summary.funnel.reasons.unknown_policy, 1);
});

test('show otherwise advertised offers filtered by the Buyer, without conflating fixed and auto routes', () => {
  const advertised = catalog(offer());
  const auto = diagnose(coreStatus, { extra: ['--model', 'model-family'], advertised });
  assert.equal(auto.exitCode, 2);
  assert.equal(auto.summary.reason, 'candidates_filtered');
  assert.equal(auto.summary.funnel.reasons.buyer_catalog_filtered, 1);
  const pin = diagnose(coreStatus, { extra: ['--model', `${pinned}@flash`], advertised });
  assert.equal(pin.exitCode, 0);
  assert.equal(pin.summary.reason, 'catalog_eligible_unverified');
});

test('the pure discovery classifier can be imported from a stdin Node script without starting diagnostics', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-', '--help'], {
    input: `import { summarizeDiscovery } from ${JSON.stringify(new URL('../bin/antseed-network-diagnose.mjs', import.meta.url).href)};
console.log(typeof summarizeDiscovery);`,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'function');
});

test('malformed config metadata is not echoed to diagnostic output', () => {
  const secret = 'test-never-print-this-invalid-value';
  const r = diagnose(coreStatus, { config: { buyer: {
    metadataFetchTimeoutMs: { secret }, routingPreferences: { minTrustScore: secret },
  }}});
  assert.equal(r.exitCode, 0);
  assert.equal(r.records.find(row => row.check === 'profile_config').metadataTimeoutMs, null);
  assert.equal(r.records.find(row => row.check === 'profile_config').minTrustScore, null);
  assert.equal(JSON.stringify(r.records).includes(secret), false);
});
