import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../index.mjs';
import { createProviderPlugin } from '../lib/connection.mjs';

const A = 'a'.repeat(40), B = 'b'.repeat(40);
const baseURL = 'http://127.0.0.1:8379/v1';
const auth = { type: 'api', key: 'account-one', metadata: { mode: 'gateway', baseURL, label: 'Main' } };
function data(price = 1) { return [{ id: 'model', type: 'text', name: 'Model', peers: [A, B].map((peerId, i) => ({ peerId, serviceId: 'native-model', type: 'text', protocol: 'openai-chat-completions', inputUsdPerMillion: price + i, outputUsdPerMillion: price + i, capabilities: { contextWindow: 10000, maxOutputTokens: 2048, inputs: ['text'], outputs: ['text'], toolUse: true } })) }]; }
const keyInfo = { id: 'test-key', label: 'Main', balance: { available_usd: '12.345678', reserved_usd: '0', pending_usd: '0', stale: false }, usage: { requests: 1, spent_usd: '0.000001' }, limits: {} };
function mock(options = {}) {
  const seen = [];
  let models = data();
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), init });
    if (String(url).endsWith('/models?type=text')) return Response.json({ data: models });
    if (String(url).endsWith('/key')) return Response.json({ data: keyInfo });
    if (options.post) return options.post(url, init);
    return Response.json({ id: 'answer', choices: [{ message: { content: 'OK' } }] });
  };
  return { fetchImpl, seen, setModels: (v) => { models = v; }, posts: () => seen.filter((x) => x.init.method === 'POST') };
}

test('entry exports one plugin; unauthenticated registration starts no runtime', async () => {
  assert.equal(typeof plugin.server, 'function');
  const hooks = await createProviderPlugin({}, {}, { runtime: { ensureManagedGateway() { throw new Error('unexpected startup'); } } });
  const config = {};
  await hooks.config(config);
  assert.equal(config.provider.antseed.name, 'Antseed');
  assert.equal(hooks.auth.methods.length, 3);
  assert.deepEqual(await hooks.auth.loader(async () => null), {});
});

test('API login validates gateway key once and keeps credentials out of options/metadata', async () => {
  const upstream = mock();
  const hooks = await createProviderPlugin({}, {}, upstream);
  const result = await hooks.auth.methods[1].authorize({ mode: 'gateway', baseURL, key: 'account-one', label: 'Main' });
  assert.equal(result.type, 'success');
  assert.equal(result.key, 'account-one');
  assert.deepEqual(result.metadata, { mode: 'gateway', baseURL, label: 'Main' });
  assert.equal(upstream.seen.length, 1);
  assert.equal(upstream.seen[0].url, `${baseURL}/key`);
  assert.equal(upstream.posts().length, 0);
});

test('explicit bare Buyer login uses placeholder and does not fake a wallet balance', async () => {
  const upstream = mock();
  const hooks = await createProviderPlugin({}, {}, upstream);
  const result = await hooks.auth.methods[1].authorize({ mode: 'buyer', baseURL });
  assert.equal(result.key, 'antseed-local');
  const usage = await hooks.auth.usage(async () => ({ ...result, type: 'api' }));
  assert.deepEqual(usage.windows, []);
  assert.equal(Object.hasOwn(usage, 'balance'), false);
});

test('request rechecks current catalog, pins selected seller and forwards actual account key only', async () => {
  const upstream = mock();
  const hooks = await createProviderPlugin({}, { maxInputUsdPerMillion: 1.5, dispatchCatalogTtlMs: 0 }, upstream);
  await hooks.provider.models({ models: {} }, { auth });
  const loader = await hooks.auth.loader(async () => auth);
  let response = await loader.fetch(`${baseURL}/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer client-secret', 'x-api-key': 'other' }, body: JSON.stringify({ model: 'model', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(upstream.posts()[0].init.body).model, `${A}@native-model`);
  assert.equal(upstream.posts()[0].init.headers.get('authorization'), 'Bearer account-one');
  assert.equal(upstream.posts()[0].init.headers.has('x-api-key'), false);
  upstream.setModels(data(4));
  response = await loader.fetch(`${baseURL}/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'model', messages: [] }) });
  assert.equal(response.status, 403);
  assert.equal(upstream.posts().length, 1, 'changed price must be refused before a second paid dispatch');
});

test('3 protocols stream untouched, including tool calls/signatures, without buffering', async () => {
  for (const path of ['/chat/completions', '/responses', '/messages']) {
    let controller;
    const stream = new ReadableStream({ start(c) { controller = c; c.enqueue(new TextEncoder().encode('event: tool_call\ndata: {"arguments":"{","signature":"opaque"}\n\n')); } });
    const original = new Response(stream, { headers: { 'content-type': 'text/event-stream', 'x-antseed-request-id': 'upstream-request' } });
    const upstream = mock({ post: async () => original });
    const hooks = await createProviderPlugin({}, {}, upstream);
    const loader = await hooks.auth.loader(async () => auth);
    const response = await loader.fetch(`${baseURL}${path}`, { method: 'POST', body: JSON.stringify({ model: 'model', messages: [], stream: true }) });
    assert.equal(response, original);
    const reader = response.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /opaque/);
    controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
    controller.close();
    assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: [DONE]\n\n');
    assert.equal((await reader.read()).done, true);
  }
});

test('a caller service cannot override the vetted model on Gateway or bare Buyer text requests', async () => {
  for (const mode of ['gateway', 'buyer']) {
    for (const path of ['/chat/completions', '/responses', '/messages']) {
      const upstream = mock();
      const account = { ...auth, metadata: { ...auth.metadata, mode } };
      const hooks = await createProviderPlugin({}, {}, upstream);
      const loader = await hooks.auth.loader(async () => account);
      const response = await loader.fetch(`${baseURL}${path}`, { body: JSON.stringify({ model: 'model', service: `${B}@unchecked-expensive-service`, messages: [] }) });
      assert.equal(response.status, 200);
      assert.equal(upstream.posts().length, 1);
      const sent = JSON.parse(upstream.posts()[0].init.body);
      assert.equal(sent.model, `${A}@native-model`);
      assert.equal(Object.hasOwn(sent, 'service'), false);
    }
  }
});

test('upstream 402 and server errors are preserved; one call never retries a paid POST', async () => {
  for (const status of [402, 429, 503]) {
    const upstream = mock({ post: async () => new Response('upstream-error', { status }) });
    const hooks = await createProviderPlugin({}, {}, upstream);
    const loader = await hooks.auth.loader(async () => auth);
    const response = await loader.fetch(`${baseURL}/messages`, { method: 'POST', body: JSON.stringify({ model: 'model', messages: [] }) });
    assert.equal(response.status, status);
    assert.equal(await response.text(), 'upstream-error');
    assert.equal(upstream.posts().length, 1);
  }
});

test('failed seller cools down only for later calls; a later alias can select next eligible seller', async () => {
  let n = 0;
  const upstream = mock({ post: async () => new Response('busy', { status: ++n === 1 ? 503 : 200 }) });
  const hooks = await createProviderPlugin({}, {}, upstream);
  const loader = await hooks.auth.loader(async () => auth);
  const init = { method: 'POST', body: JSON.stringify({ model: 'model', messages: [] }) };
  assert.equal((await loader.fetch(`${baseURL}/responses`, init)).status, 503);
  assert.equal(upstream.posts().length, 1);
  assert.equal((await loader.fetch(`${baseURL}/responses`, init)).status, 200);
  assert.deepEqual(upstream.posts().map((p) => JSON.parse(p.init.body).model), [`${A}@native-model`, `${B}@native-model`]);
});

test('off-origin requests cannot exfiltrate a saved API key', async () => {
  const upstream = mock();
  const hooks = await createProviderPlugin({}, {}, upstream);
  const loader = await hooks.auth.loader(async () => auth);
  const response = await loader.fetch('https://attacker.test/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'model', messages: [] }) });
  assert.equal(response.status, 400);
  assert.equal(upstream.seen.length, 0);
});

test('redirect dispatch has redirect:error and never sends another POST', async () => {
  const upstream = mock({ post: async (_url, init) => { assert.equal(init.redirect, 'error'); throw new TypeError('fetch failed'); } });
  const hooks = await createProviderPlugin({}, {}, upstream);
  const loader = await hooks.auth.loader(async () => auth);
  assert.equal((await loader.fetch(`${baseURL}/responses`, { body: JSON.stringify({ model: 'model', input: 'x' }) })).status, 502);
  assert.equal(upstream.posts().length, 1);
});

test('request abort signal reaches upstream and cancellation is not changed to a successful response', async () => {
  const abort = new AbortController();
  const upstream = mock({ post: async (_url, init) => {
    assert.equal(init.signal, abort.signal);
    abort.abort(new DOMException('User cancelled', 'AbortError'));
    throw abort.signal.reason;
  } });
  const hooks = await createProviderPlugin({}, {}, upstream);
  const loader = await hooks.auth.loader(async () => auth);
  await assert.rejects(loader.fetch(`${baseURL}/responses`, { signal: abort.signal, body: JSON.stringify({ model: 'model', input: 'x' }) }), { name: 'AbortError' });
  assert.equal(upstream.posts().length, 1);
});

test('catalog cache is isolated per account; second account cannot use first account model permissions', async () => {
  const upstream = mock();
  const other = { ...auth, key: 'account-two' };
  const original = upstream.fetchImpl;
  const hooks = await createProviderPlugin({}, {}, { fetchImpl: async (url, init) => {
    if (String(url).includes('/models') && init.headers.authorization === 'Bearer account-two') return Response.json({ data: [] });
    return original(url, init);
  } });
  const first = await hooks.auth.loader(async () => auth);
  const second = await hooks.auth.loader(async () => other);
  const init = { body: JSON.stringify({ model: 'model', messages: [] }) };
  assert.equal((await first.fetch(`${baseURL}/messages`, init)).status, 200);
  assert.equal((await second.fetch(`${baseURL}/messages`, init)).status, 403);
  assert.equal(upstream.posts().length, 1);
});

test('managed setup opens official console and re-opening an uninitialized profile does not create wallet', async () => {
  let ensured = 0, initialized = false;
  const runtime = {
    runtimeStatus: async () => ({ initialized }),
    ensureManagedGateway: async ({ profile }) => { ensured++; initialized = true; return { profile, apiKey: 'managed-key', baseURL }; },
    consoleLink: async () => ({ url: 'http://localhost:8379/console', setupLink: 'http://localhost:8379/console/setup#one-time', setupRequired: true }),
  };
  const hooks = await createProviderPlugin({}, {}, { runtime });
  assert.equal((await hooks.auth.methods[2].authorize({ profile: 'main' })).type, 'failed');
  assert.equal(ensured, 0);
  const flow = await hooks.auth.methods[0].authorize({ profile: 'main' });
  assert.equal(flow.method, 'auto');
  assert.equal(flow.url, 'http://localhost:8379/console/setup#one-time');
  const saved = await flow.callback();
  assert.equal(saved.metadata.profile, 'main');
  assert.equal(saved.key, 'managed-key');
  assert.equal(own(saved.metadata, 'privateKey'), false);
  assert.equal(JSON.stringify(saved).includes('one-time'), false, 'setup token must never be saved as an account field');
  assert.equal(ensured, 1);
});

test('official auth.cli installer prepares runtime outside one-minute OAuth authorize and creates no wallet', async () => {
  let ready = false, prepares = 0, walletStarts = 0;
  const controller = new AbortController();
  const runtime = {
    isManagedRuntimeInstalled: async () => ready,
    prepareManagedRuntime: async (settings) => { assert.equal(settings.signal, controller.signal); prepares++; ready = true; },
    ensureManagedGateway: async () => { walletStarts++; throw new Error('wallet startup belongs to explicit authorize'); },
  };
  const hooks = await plugin.server({}, {}, { runtime });
  assert.equal(hooks.auth.cli.name, 'Antseed runtime');
  assert.equal(await hooks.auth.cli.installed(), false);
  await hooks.auth.cli.install({ signal: controller.signal });
  assert.equal(await hooks.auth.cli.installed(), true);
  assert.equal(prepares, 1);
  assert.equal(walletStarts, 0);
});

test('external Gateway API login never checks or installs local runtime', async () => {
  const upstream = mock();
  const runtime = new Proxy({}, { get() { throw new Error('external account touched the local runtime'); } });
  const hooks = await plugin.server({}, {}, { ...upstream, runtime });
  const result = await hooks.auth.methods[1].authorize({ mode: 'gateway', baseURL, key: 'account-one' });
  assert.equal(result.type, 'success');
});

test('official runtime install receives cancellation and does not turn a cancelled install into success', async () => {
  const controller = new AbortController();
  const runtime = {
    prepareManagedRuntime: async ({ signal }) => {
      assert.equal(signal, controller.signal);
      controller.abort(new DOMException('Install cancelled', 'AbortError'));
      signal.throwIfAborted();
    },
  };
  const hooks = await plugin.server({}, {}, { runtime });
  await assert.rejects(hooks.auth.cli.install({ signal: controller.signal }), { name: 'AbortError' });
});

test('model-list and usage hook cancellation stop their pending GETs', async () => {
  for (const hook of ['models', 'usage']) {
    const controller = new AbortController();
    let entered;
    const started = new Promise((resolve) => { entered = resolve; });
    let cancelled = false;
    const hooks = await createProviderPlugin({}, {}, { fetchImpl: async (_url, { signal }) => {
      entered();
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); }, { once: true });
      });
    } });
    const pending = hook === 'models'
      ? hooks.provider.models({ models: {} }, { auth, signal: controller.signal })
      : hooks.auth.usage(async () => auth, {}, { signal: controller.signal });
    await started;
    controller.abort(new DOMException('List cancelled', 'AbortError'));
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(cancelled, true);
  }
});

test('managed model rule is enforced by its preset even with a conflicting service field, with prompt unchanged', async () => {
  const upstream = mock();
  const management = [];
  const managed = { ...auth, key: 'managed-key', metadata: { mode: 'managed', profile: 'existing' } };
  const runtime = {
    ensureManagedGateway: async (settings) => {
      assert.equal(settings.profile, 'existing');
      return { mode: 'managed', profile: 'existing', baseURL, apiKey: 'managed-key', workspaceId: 'workspace-1' };
    },
    managementRequest: async (path, init) => {
      management.push({ path, init });
      return init.method === 'GET' ? Response.json([]) : Response.json(JSON.parse(init.body));
    },
  };
  const hooks = await createProviderPlugin({}, { profile: 'different', rules: { model: { maxInputUsdPerMillion: 1.5 } } }, { ...upstream, runtime });
  const loader = await hooks.auth.loader(async () => managed);
  const messages = [{ role: 'system', content: 'Preserve system instruction' }, { role: 'user', content: 'hi' }];
  const response = await loader.fetch(`${baseURL}/chat/completions`, { body: JSON.stringify({ model: 'model', service: `${B}@unchecked-expensive-service`, messages, max_tokens: 100 }) });
  assert.equal(response.status, 200);
  assert.equal(management.length, 2);
  const preset = JSON.parse(management[1].init.body);
  assert.equal(preset.routingPolicy.maxInputUsdPerMillion, 1.5);
  assert.equal(preset.model, `${A}@native-model`);
  assert.equal(preset.systemPrompt, null);
  const sent = JSON.parse(upstream.posts()[0].init.body);
  assert.match(sent.model, /^@preset\/magpie-[a-f0-9]{32}$/);
  assert.equal(Object.hasOwn(sent, 'service'), false);
  assert.deepEqual(sent.messages, messages);
  assert.equal(sent.max_tokens, 100);
  assert.equal(upstream.posts()[0].init.headers.get('authorization'), 'Bearer managed-key');
});

test('free-tier rejection cools only that seller; the next new call may select another offer', async () => {
  let n = 0;
  const upstream = mock({ post: async () => new Response('free allowance exhausted', { status: ++n === 1 ? 402 : 200 }) });
  upstream.setModels(data(0));
  const hooks = await createProviderPlugin({}, {}, upstream);
  const loader = await hooks.auth.loader(async () => auth);
  const init = { body: JSON.stringify({ model: 'model', input: 'hi' }) };
  assert.equal((await loader.fetch(`${baseURL}/responses`, init)).status, 402);
  assert.equal(upstream.posts().length, 1);
  assert.equal((await loader.fetch(`${baseURL}/responses`, init)).status, 200);
  assert.equal(JSON.parse(upstream.posts()[1].init.body).model, `${B}@native-model`);
});
function own(o, k) { return Object.hasOwn(o, k); }

test('managed startup failure is a pre-dispatch 503 and the cached loader recovers without signing in again', async () => {
  const upstream = mock();
  let ready = false, starts = 0;
  const managed = { ...auth, metadata: { mode: 'managed', profile: 'existing', dataRoot: '/fixture/data' } };
  const runtime = { ensureManagedGateway: async () => {
    starts++;
    if (!ready) throw Object.assign(new Error('private diagnostic must not leak'), {
      code: 'antseed_runtime_ports_busy', status: 503, retryable: true,
      publicMessage: '本地 Antseed 端口仍被占用；未停止其他进程。',
    });
    return { mode: 'managed', profile: 'existing', baseURL, apiKey: 'managed-key' };
  } };
  const hooks = await createProviderPlugin({}, {}, { ...upstream, runtime });
  const loader = await hooks.auth.loader(async () => managed);
  const request = { body: JSON.stringify({ model: `${A}@native-model`, messages: [] }) };
  const response = await loader.fetch(`${loader.baseURL}/chat/completions`, request);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('x-antseed-dispatch-state'), 'not-submitted');
  const error = (await response.json()).error;
  assert.equal(error.code, 'antseed_runtime_ports_busy');
  assert.match(error.message, /尚未提交模型/);
  assert.doesNotMatch(error.message, /private diagnostic/);
  assert.equal(upstream.seen.length, 0, 'no catalog or inference during startup failure');
  assert.equal(starts, 1, 'first fetch must not repeat the startup budget already spent by its loader');
  ready = true;
  assert.equal((await loader.fetch(`${loader.baseURL}/chat/completions`, request)).status, 200);
  assert.equal(upstream.posts().length, 1);
  assert.equal(upstream.posts()[0].url, `${baseURL}/chat/completions`);
  assert.equal(JSON.parse(upstream.posts()[0].init.body).model, `${A}@native-model`);
  assert.equal(starts, 2, 'a later fetch checks readiness once, without a retry loop');
});

test('cached managed loader follows the same profile after its owned port changes without replay', async () => {
  const upstream = mock();
  let runtimeBase = baseURL;
  const managed = { ...auth, metadata: { mode: 'managed', profile: 'existing', dataRoot: '/fixture/data' } };
  const runtime = { ensureManagedGateway: async () => ({ mode: 'managed', profile: 'existing', baseURL: runtimeBase, apiKey: 'managed-key' }) };
  const hooks = await createProviderPlugin({}, {}, { ...upstream, runtime });
  const loader = await hooks.auth.loader(async () => managed);
  runtimeBase = 'http://127.0.0.1:19283/v1';
  const request = { body: JSON.stringify({ model: `${A}@native-model`, messages: [] }) };
  assert.equal((await loader.fetch(`${loader.baseURL}/chat/completions`, request)).status, 200);
  assert.equal(upstream.posts().length, 1);
  assert.equal(upstream.posts()[0].url, `${runtimeBase}/chat/completions`);
  assert.equal(upstream.posts()[0].init.headers.get('authorization'), 'Bearer managed-key');
  // A new runtime address is never trusted when supplied by the caller.
  assert.equal((await loader.fetch(`${runtimeBase}/chat/completions`, request)).status, 400);
  assert.equal(upstream.posts().length, 1);
});

test('managed recovery cannot switch account, wallet profile or data root behind a cached loader', async () => {
  for (const change of [
    account => ({ ...account, key: 'different-account' }),
    account => ({ ...account, metadata: { ...account.metadata, profile: 'other-wallet' } }),
    account => ({ ...account, metadata: { ...account.metadata, dataRoot: '/other-wallet' } }),
    account => ({ ...account, metadata: { mode: 'gateway', baseURL } }),
  ]) {
    const upstream = mock();
    let account = { ...auth, metadata: { mode: 'managed', profile: 'existing', dataRoot: '/fixture/data' } };
    let starts = 0;
    const runtime = { ensureManagedGateway: async () => { starts++; return { mode: 'managed', profile: 'existing', baseURL, apiKey: 'managed-key' }; } };
    const hooks = await createProviderPlugin({}, {}, { ...upstream, runtime });
    const loader = await hooks.auth.loader(async () => account);
    account = change(account);
    const response = await loader.fetch(`${loader.baseURL}/chat/completions`, { body: JSON.stringify({ model: 'model', messages: [] }) });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'antseed_account_changed');
    assert.equal(starts, 1, 'wrong wallet must not even be started');
    assert.equal(upstream.seen.length, 0);
  }
});

test('pinned free route does not fall back to a paid seller on failure or disappearance', async () => {
  const upstream = mock({ post: async () => new Response('free allowance exhausted', { status: 402 }) });
  upstream.setModels(data(0)); // A is free; B has a positive input/output price.
  const hooks = await createProviderPlugin({}, { freeOnly: true, dispatchCatalogTtlMs: 0 }, upstream);
  const loader = await hooks.auth.loader(async () => auth);
  const request = { body: JSON.stringify({ model: `${A}@native-model`, messages: [] }) };
  assert.equal((await loader.fetch(`${baseURL}/chat/completions`, request)).status, 402);
  assert.equal(upstream.posts().length, 1, 'no automatic POST replay');
  assert.equal((await loader.fetch(`${baseURL}/chat/completions`, request)).status, 503);
  upstream.setModels(data(1));
  assert.equal((await loader.fetch(`${baseURL}/chat/completions`, request)).status, 403);
  assert.equal(upstream.posts().length, 1, 'no paid seller or newly paid pinned route is dispatched');
});

test('managed startup cancellation stays cancellation and starts no model request', async () => {
  const upstream = mock();
  const controller = new AbortController();
  const managed = { ...auth, metadata: { mode: 'managed', profile: 'existing' } };
  const runtime = { ensureManagedGateway: async ({ signal }) => {
    if (!signal) return { mode: 'managed', profile: 'existing', baseURL, apiKey: 'managed-key' };
    controller.abort(new DOMException('Test cancelled', 'AbortError'));
    signal.throwIfAborted();
  } };
  const hooks = await createProviderPlugin({}, {}, { ...upstream, runtime });
  const loader = await hooks.auth.loader(async () => managed);
  await assert.rejects(loader.fetch(`${baseURL}/chat/completions`, {
    signal: controller.signal, body: JSON.stringify({ model: 'model', messages: [] }),
  }), { name: 'AbortError' });
  assert.equal(upstream.seen.length, 0);
});

test('unclassified loader failures are not converted into a retryable runtime endpoint', async () => {
  const managed = { ...auth, metadata: { mode: 'managed', profile: 'existing' } };
  const runtime = { ensureManagedGateway: async () => { throw new Error('invalid runtime state'); } };
  const hooks = await createProviderPlugin({}, {}, { runtime });
  await assert.rejects(hooks.auth.loader(async () => managed), /invalid runtime state/);
});

test('managed strict free text is enforced by the same Key, even if a stale quote changes at the buyer', async () => {
  const a = { ...auth, metadata: { mode: 'managed', profile: 'test-free' } };
  const presets = [];
  let buyerPrice = 0;
  let quotaReached = false;
  let sellerDispatches = 0;
  const statements = [];
  const upstream = mock({ post: (_url, init) => {
    const req = JSON.parse(init.body);
    const preset = presets.find((row) => `@preset/${row.slug}` === req.model);
    assert.equal(init.headers.get('authorization'), 'Bearer account-one');
    if (!preset) {
      assert.equal(req.model, `${B}@native-model`);
      statements.push(1);
      sellerDispatches++;
      return Response.json({ ok: true });
    }
    assert.equal(preset.model, 'native-model', 'a literal text model plus a peer header cannot address a paid ranking service');
    assert.equal(init.headers.get('x-antseed-pin-peer'), A);
    assert.equal(Object.hasOwn(req, 'service'), false);
    assert.equal(Object.hasOwn(req, 'routing'), false);
    const policy = preset.routingPolicy;
    assert.deepEqual(policy, { allowedPeerIds: [A], maxInputUsdPerMillion: 0, maxOutputUsdPerMillion: 0, maxCachedInputUsdPerMillion: 0 });
    if (buyerPrice > policy.maxCachedInputUsdPerMillion) return Response.json({ error: { code: 'peer_not_allowed' } }, { status: 403 });
    if (quotaReached) return Response.json({ error: { code: 'free_tier_exhausted' } }, { status: 429, headers: { 'retry-after': '20' } });
    statements.push(0);
    sellerDispatches++;
    return Response.json({ ok: true });
  } });
  upstream.setModels(data(0));
  const runtime = {
    ensureManagedGateway: async () => ({ mode: 'managed', baseURL, apiKey: 'account-one', workspaceId: 'workspace-test' }),
    managementRequest: async (_path, init) => {
      if (init.method === 'GET') return Response.json(presets);
      const row = JSON.parse(init.body);
      assert.equal(row.systemPrompt, null);
      assert.deepEqual(row.params, {});
      presets.push(row);
      return Response.json(row, { status: 201 });
    },
  };
  const hooks = await createProviderPlugin({}, { dispatchCatalogTtlMs: 0 }, { ...upstream, runtime });
  const models = await hooks.provider.models({ models: {} }, { auth: a });
  assert.equal(models['@free:model'].name, 'Model · 仅免费');
  const loader = await hooks.auth.loader(async () => a);
  const invoke = (id = '@free:model', path = '/chat/completions') => loader.fetch(`${baseURL}${path}`, {
    body: JSON.stringify({ model: id, service: `${B}@router`, routing: { prefer: 'paid' }, messages: [] }),
  });
  assert.equal((await invoke('@free:model', '/messages')).status, 403);
  assert.equal(upstream.posts().length, 0);
  assert.equal((await invoke()).status, 200);
  assert.deepEqual(statements, [0]);
  quotaReached = true;
  const freeError = await invoke();
  assert.equal(freeError.status, 429);
  assert.equal(freeError.headers.get('retry-after'), '20');
  assert.equal((await invoke()).status, 503, 'a free cap or exhausted quota cannot fall through to a priced seller');
  assert.equal(upstream.posts().length, 2);
  assert.equal(sellerDispatches, 1);
  assert.equal((await invoke('model')).status, 200, 'normal paid fallback semantics do not change');
  assert.deepEqual(statements, [0, 1]);

  const freshHooks = await createProviderPlugin({}, { dispatchCatalogTtlMs: 0 }, { ...upstream, runtime });
  const freshLoader = await freshHooks.auth.loader(async () => a);
  const req = { body: JSON.stringify({ model: '@free:model', messages: [] }) };
  buyerPrice = 0.02; // Still shown as free by /models, but current buyer checks the server-side preset.
  assert.equal((await freshLoader.fetch(`${baseURL}/chat/completions`, req)).status, 403);
  assert.equal(sellerDispatches, 2, 'current server policy refused before paid dispatch');
  assert.equal(upstream.posts().length, 4);
  upstream.setModels(data(2));
  assert.equal((await freshLoader.fetch(`${baseURL}/chat/completions`, req)).status, 403);
  assert.equal(upstream.posts().length, 4, 'refreshed catalog already rejects a no-longer-free route locally');
});

test('external connections cannot advertise or dispatch the strict free alias', async () => {
  const upstream = mock();
  upstream.setModels(data(0));
  const hooks = await createProviderPlugin({}, {}, upstream);
  for (const mode of ['gateway', 'buyer']) {
    const account = { ...auth, metadata: { ...auth.metadata, mode } };
    assert.equal(Object.hasOwn(await hooks.provider.models({ models: {} }, { auth: account }), '@free:model'), false);
    const loader = await hooks.auth.loader(async () => account);
    const response = await loader.fetch(`${baseURL}/chat/completions`, { body: JSON.stringify({ model: '@free:model', messages: [] }) });
    assert.equal(response.status, 403);
  }
  assert.equal(upstream.posts().length, 0);
});

test('explicit managed freeOnly preserves caller model IDs and peer choice but uses the guarded literal text target', async () => {
  for (const options of [{ freeOnly: true }, { rules: { model: { freeOnly: true } } }]) {
    const a = { ...auth, metadata: { mode: 'managed', profile: 'test-free' } };
    const presets = [];
    const upstream = mock();
    upstream.setModels(data(0).map((row) => ({
      ...row, peers: row.peers.map((offer) => ({ ...offer, protocols: ['openai-chat-completions','anthropic-messages'] })),
    })));
    const runtime = {
      ensureManagedGateway: async () => ({ mode: 'managed', baseURL, apiKey: 'account-one', workspaceId: 'workspace-test' }),
      managementRequest: async (_path, init) => {
        if (init.method === 'GET') return Response.json(presets);
        const row = JSON.parse(init.body);
        presets.push(row);
        return Response.json(row, { status: 201 });
      },
    };
    const hooks = await createProviderPlugin({}, options, { ...upstream, runtime });
    const loader = await hooks.auth.loader(async () => a);
    for (const [path, model] of [['/chat/completions', 'model'], ['/messages', `${A}@native-model`]]) {
      assert.equal((await loader.fetch(`${baseURL}${path}`, { body: JSON.stringify({ model, routing: { try: 'router' }, messages: [] }) })).status, 200);
    }
    assert.equal(presets.length, 1, 'both callers keep the same chosen literal service and seller');
    assert.equal(presets[0].model, 'native-model');
    assert.deepEqual(presets[0].routingPolicy, {
      allowedPeerIds: [A], maxInputUsdPerMillion: 0, maxOutputUsdPerMillion: 0, maxCachedInputUsdPerMillion: 0,
    });
    for (const post of upstream.posts()) {
      assert.equal(post.init.headers.get('x-antseed-pin-peer'), A);
      assert.equal(post.init.headers.get('authorization'), 'Bearer account-one');
      const body = JSON.parse(post.init.body);
      assert.equal(body.model, `@preset/${presets[0].slug}`);
      assert.equal(Object.hasOwn(body, 'routing'), false);
    }
  }
});
