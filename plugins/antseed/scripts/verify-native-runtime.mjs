import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  ANTSEED_CLI_VERSION, ANTSEED_ROUTER_VERSION, ANTSEED_VERIFIER_VERSION,
  buyerConfig, isManagedRuntimeInstalled, patchIsolatedPluginDirectory, prepareManagedRuntime,
} from '../lib/runtime.mjs';

// Deliberately opt-in. Installs locked npm artifacts into a throwaway HOME. The
// only other activity checks the CLI against a throwaway local configuration.
const root = await mkdtemp(join(tmpdir(), 'antseed-native-verification-'));
try {
  const home = join(root, 'home');
  const scratch = join(root, 'tmp');
  const npmrc = join(root, 'empty.npmrc');
  await mkdir(home, { mode: 0o700 });
  await mkdir(scratch, { mode: 0o700 });
  await writeFile(npmrc, '', { mode: 0o600 });
  for (const name of Object.keys(process.env)) {
    if (/^(?:ANTSEED_|MAGPIE_ANTSEED_|npm_config_)/i.test(name)) delete process.env[name];
  }
  delete process.env.NODE_OPTIONS;
  delete process.env.NODE_PATH;
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home,
    TMPDIR: scratch, TMP: scratch, TEMP: scratch, DO_NOT_TRACK: '1',
    ANTSEED_TELEMETRY: '0', ANTSEED_NO_UPDATE_CHECK: '1',
    npm_config_cache: join(root, 'npm-cache'), npm_config_userconfig: npmrc,
  });
  const options = { dataRoot: join(root, 'data'), nodePath: process.execPath, onProgress: console.log };
  assert.equal(await isManagedRuntimeInstalled(options), false);
  const runtime = await prepareManagedRuntime(options);
  const modules = join(runtime.runtimeDir, 'node_modules');
  const packages = {
    '@antseed/cli': ANTSEED_CLI_VERSION,
    '@antseed/router-local': ANTSEED_ROUTER_VERSION,
    '@antseed/antseed-verifier': ANTSEED_VERIFIER_VERSION,
  };
  for (const [name, version] of Object.entries(packages)) {
    const manifest = JSON.parse(await readFile(join(modules, name, 'package.json'), 'utf8'));
    assert.equal(manifest.version, version, name);
  }
  const exec = (args, opts = {}) => execFileSync(runtime.nodePath, args, {
    cwd: runtime.runtimeDir, timeout: 180_000, windowsHide: true, ...opts,
  });
  assert.equal(exec([runtime.cliPath, '--version'], { encoding: 'utf8' }).trim(), ANTSEED_CLI_VERSION);
  assert.equal(await isManagedRuntimeInstalled(options), true);
  const dist = join(modules, '@antseed', 'cli', 'dist');
  const manager = join(dist, 'plugins', 'manager.js');
  const isolated = await readFile(manager, 'utf8');
  assert.match(isolated, /process\.env\['MAGPIE_ANTSEED_PLUGIN_DIR'\]/);
  await patchIsolatedPluginDirectory(runtime.runtimeDir);
  assert.equal(await readFile(manager, 'utf8'), isolated, 'private manager patch is idempotent');
  await writeFile(manager, `${isolated}\n// unexpected modification\n`);
  assert.equal(await isManagedRuntimeInstalled(options), false);
  await assert.rejects(patchIsolatedPluginDirectory(runtime.runtimeDir), /refusing to patch or start/);
  await writeFile(manager, isolated);
  assert.equal(await isManagedRuntimeInstalled(options), true);

  const verifierProbe = `
    import { loadVerifierPlugin } from './node_modules/@antseed/cli/dist/plugins/loader.js';
    for (const options of [undefined, { install: false }]) {
      const verifier = await loadVerifierPlugin('antseed-verifier', options);
      if (typeof verifier?.verify !== 'function') throw new Error('Verifier was not loaded');
    }
  `;
  exec(['--input-type=module', '-e', verifierProbe], { env: {
    ...process.env, MAGPIE_ANTSEED_PLUGIN_DIR: runtime.runtimeDir,
    ANTSEED_SKIP_PLUGIN_UPDATE_CHECK: '1',
  } });
  const verifierEntry = join(modules, '@antseed', 'antseed-verifier', 'dist', 'index.js');
  const movedVerifierEntry = `${verifierEntry}.fixture-missing`;
  await rename(verifierEntry, movedVerifierEntry);
  try {
    await assert.rejects(prepareManagedRuntime(options), /Managed Antseed verifier .* could not be loaded/);
    assert.equal(await isManagedRuntimeInstalled(options), false, 'failed preload does not leave a ready marker');
  } finally {
    await rename(movedVerifierEntry, verifierEntry);
  }
  await prepareManagedRuntime(options);
  assert.equal(await isManagedRuntimeInstalled(options), true);

  // Exercise the exact management commands used by managed startup. They
  // must not send inference, even when the loopback Buyer is unavailable.
  const buyer = createServer((request, response) => {
    buyer.calls++;
    response.writeHead(404).end();
    request.resume();
  });
  buyer.calls = 0;
  await new Promise((resolve, reject) => {
    buyer.once('error', reject);
    buyer.listen(0, '127.0.0.1', resolve);
  });
  try {
    const data = join(root, 'synthetic-profile');
    const config = join(root, 'buyer-config.json');
    const policy = join(root, 'policy.json');
    const caps = { maxInputUsdPerMillion: 0, maxOutputUsdPerMillion: 0, maxCachedInputUsdPerMillion: 0 };
    await mkdir(data, { mode: 0o700 });
    await writeFile(config, JSON.stringify(buyerConfig({ freeOnly: true }, buyer.address().port)), { mode: 0o600 });
    await writeFile(policy, JSON.stringify(caps), { mode: 0o600 });
    const run = promisify(execFile);
    const cli = async (...args) => {
      try {
        return (await run(runtime.nodePath, [
          runtime.cliPath, '--data-dir', data, '--config', config, 'gateway', ...args,
        ], { cwd: root, timeout: 20_000, windowsHide: true, env: {
          ...process.env, MAGPIE_ANTSEED_PLUGIN_DIR: runtime.runtimeDir, ANTSEED_SKIP_PLUGIN_UPDATE_CHECK: '1',
        } })).stdout;
      } catch { throw new Error(`Synthetic Gateway management command ${args.slice(0, 2).join(' ')} failed`); }
    };
    assert.deepEqual(JSON.parse(await cli('key', 'list', '--json')), []);
    const key = JSON.parse(await cli('key', 'create', '--label', 'Native runtime fixture', '--json'));
    assert.ok(typeof key.id === 'string' && key.apiKey?.startsWith('antseed_'), 'synthetic key created');
    const admin = JSON.parse(await cli('admin-token', 'create', '--label', 'Native runtime fixture', '--scope', 'admin', '--no-expiry', '--json'));
    assert.ok(typeof admin.id === 'string' && admin.token?.startsWith('antseed_admin_'), 'synthetic admin token created');
    await cli('key', 'policy', 'set', key.id, '--file', policy, '--confirm-empty', '--accept-narrowed');
    const shown = JSON.parse(await cli('key', 'policy', 'show', key.id, '--json'));
    assert.deepEqual(shown.routingPolicy, caps);
    for (const [field, expected] of Object.entries(caps)) assert.equal(shown.effective[field], expected, field);
    assert.equal(buyer.calls, 0, 'management commands do not invoke the Buyer');
  } finally {
    buyer.closeAllConnections();
    await new Promise(resolve => buyer.close(resolve));
  }
  console.log(JSON.stringify({
    ...packages, node: process.version, abi: process.versions.modules,
    platform: process.platform, arch: process.arch, nativeReady: true, verifierPreloaded: true, failedPreloadNotReady: true, allThreeCapsZero: true,
    externalInferenceRequests: 0, realPaymentOperations: 0,
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}
