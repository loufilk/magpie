#!/usr/bin/env node
// Linux, Node 22/24. Read-only diagnostics; never sends inference or payment POSTs.
import { lookup } from 'node:dns/promises';
import { createSocket } from 'node:dgram';
import { randomBytes, createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { homedir, platform } from 'node:os';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';

const emit = (check, result) => console.log(JSON.stringify({ time: new Date().toISOString(), check, ...result }));
const errorCode = e => e?.code ?? e?.cause?.code ?? e?.name ?? 'ERROR';
const official = ['dht1.antseed.com', 'dht2.antseed.com'];
const fallback = ['router.bittorrent.com', 'router.utorrent.com', 'dht.transmissionbt.com'];
const load = async p => { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; } };
const exists = async p => { try { await stat(p); return true; } catch { return false; } };
const validPort = p => Number.isInteger(p) && p > 0 && p <= 65535;
const run = (command, args) => spawnSync(command, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 });
const zero = { inputUsdPerMillion: 0, outputUsdPerMillion: 0, cachedInputUsdPerMillion: 0 };
const priceFields = ['inputUsdPerMillion', 'outputUsdPerMillion', 'cachedInputUsdPerMillion'];

function discoveryCounts(status) {
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  // Current Buyer fields take precedence, including zero; retain legacy JSONL keys.
  return {
    dhtNodes: count(status?.dhtNodeCount ?? status?.dhtNodes),
    peers: count(status?.peerCount ?? status?.peers),
  };
}


const record = value => value && typeof value === 'object' && !Array.isArray(value);
const retryableStatus = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'TimeoutError', 'HTTP_502', 'HTTP_503', 'HTTP_504']);
const nonnegativeNumber = value => Number.isFinite(value) && value >= 0 ? value : null;
const integerAge = (stamp, now) => Number.isSafeInteger(stamp) && stamp > 0 && stamp <= now ? now - stamp : null;
const normalizePeerId = value => typeof value === 'string' && /^(?:0x)?[0-9a-f]{40}$/i.test(value) ? value.toLowerCase().replace(/^0x/, '') : null;
const modelName = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\s\x00-\x1f\x7f@]/.test(value);
const parseTarget = value => {
  if (value == null) return null;
  const at = value.indexOf('@');
  if (at < 0 && modelName(value)) return { model: value, peerId: null };
  const peerId = normalizePeerId(value.slice(0, at));
  if (at > 0 && peerId && modelName(value.slice(at + 1))) return { model: value.slice(at + 1), peerId };
  throw Error('--model must be a model ID or a full peer@service ID');
};

async function readDocument(path) {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'));
    return record(value) ? { value } : { error: 'invalid_schema' };
  } catch (e) {
    return e.code === 'ENOENT' ? { missing: true } : { error: 'invalid_or_unreadable' };
  }
}

// Report what the local cached catalog and readable policy establish, never what a seller will answer.
export function summarizeDiscovery({ status, models, advertised, catalogModule, config, settings, policyReadError, target, freeOnly, maxAgeMs, now }) {
  const counts = discoveryCounts(status.data);
  const discoveryObserved = counts.dhtNodes > 0 && counts.peers > 0;
  const catalogAgeMs = integerAge(status.data?.peersUpdatedAt, now);
  const freshness = catalogAgeMs === null ? 'unknown'
    : maxAgeMs != null && catalogAgeMs > maxAgeMs ? 'stale' : 'observed';
  const result = (stage, reason, extra = {}) => ({
    stage, reason, ...counts, discoveryObserved, catalogAgeMs, freshness,
    inferenceVerified: false, ...extra,
  });
  if (status.data?.ok === false) return result('buyer', 'buyer_status_error');
  if (status.error) return result('buyer', retryableStatus.has(status.error) ? 'buyer_not_ready' : 'buyer_status_error');
  if (counts.dhtNodes === null || counts.peers === null) return result('discovery', 'unknown_discovery_counts');
  if (counts.dhtNodes === 0 && counts.peers === 0) return result('dht', 'no_dht_nodes');
  if (counts.peers === 0) return result('peers', 'no_peers');
  if (!target) return result('discovery', discoveryObserved ? 'discovery_observed' : 'no_dht_nodes_cached_peers');
  if (!Array.isArray(advertised?.data?.data)) return result('catalog', 'catalog_unavailable', { catalogError: advertised?.error ?? 'invalid_schema' });
  if (!catalogModule) return result('catalog', 'catalog_policy_module_unavailable');

  const buyer = config?.buyer;
  const runtimePolicy = settings?.policy;
  if ((buyer != null && !record(buyer)) || (runtimePolicy != null && !record(runtimePolicy))) return result('eligibility', 'unknown_policy');
  const rawCaps = buyer?.maxPricing?.defaults;
  const hasCustomCaps = record(buyer?.maxPricing?.providers) && Object.keys(buyer.maxPricing.providers).length > 0;
  const runtimeCaps = ['maxInputUsdPerMillion', 'maxOutputUsdPerMillion', 'maxCachedInputUsdPerMillion'];
  const tightest = (a, b) => a == null ? b : b == null ? a : Math.min(a, b);
  const union = (...sets) => [...new Set(sets.flat())];
  let options;
  try {
    const savedOptions = catalogModule.normalizeOptions({
      freeOnly: runtimePolicy?.freeOnly,
      allowedPeers: runtimePolicy?.allowedPeerIds,
      blockedPeers: runtimePolicy?.blockedPeerIds,
      ...Object.fromEntries(runtimeCaps.map(key => [key, runtimePolicy?.[key]])),
    });
    const buyerOptions = catalogModule.normalizeOptions({
      allowedPeers: target.peerId ? undefined : buyer?.routingPreferences?.allowedPeerIds,
      blockedPeers: buyer?.routingPreferences?.blockedPeerIds,
      ...Object.fromEntries(runtimeCaps.map((key, i) => [key, hasCustomCaps ? undefined : rawCaps?.[priceFields[i]]])),
    });
    options = {
      ...savedOptions,
      freeOnly: freeOnly || savedOptions.freeOnly,
      blockedPeers: union(savedOptions.blockedPeers, buyerOptions.blockedPeers),
      ...Object.fromEntries(runtimeCaps.map(key => [key, tightest(savedOptions[key], buyerOptions[key])])),
    };
    options.allowLists = [savedOptions.allowedPeers, buyerOptions.allowedPeers].filter(list => list.length);
  } catch {
    return result('eligibility', 'unknown_policy');
  }

  const funnel = { advertisedRoutes: 0, eligibleRoutes: 0, conditionalRoutes: 0, excludedRoutes: 0, reasons: {} };
  // In the pinned Buyer, the plain catalog already applies its own policy and health filters.
  // Compare it against scope=network, which exposes announced offers instead of only routable ones.
  const liveEntry = Array.isArray(models?.data?.data) ? models.data.data.find(entry => entry?.id === target.model) : null;
  const activePeers = new Set(Array.isArray(liveEntry?.peers) ? liveEntry.peers.map(offer => normalizePeerId(offer?.peerId)).filter(Boolean) : []);
  const entries = advertised.data.data;
  if (entries.length > 10000) return result('catalog', 'catalog_unavailable', { catalogError: 'catalog_too_large' });
  const minTrust = target.peerId ? runtimePolicy?.minTrustScore : buyer?.routingPreferences?.minTrustScore ?? runtimePolicy?.minTrustScore;
  const minReputation = buyer?.minPeerReputation;
  const rank = (value, limit, key, reasons, unknowns) => {
    if (limit == null || limit === 0) return;
    if (!Number.isFinite(limit) || limit < 0 || limit > 100 || !Number.isFinite(value) || value < 0 || value > 100) unknowns.add(`unknown_${key}`);
    else if (value < limit) reasons.add(`below_${key}`);
  };
  let malformedCandidates = false;
  for (const entry of entries) {
    if (entry?.type !== 'text' || (!target.peerId && entry.id !== target.model)) continue;
    if (!modelName(entry.id) || !Array.isArray(entry.peers) || entry.peers.length > 5000) { malformedCandidates = true; continue; }
    const groups = new Map();
    for (const offer of entry.peers) {
      if (target.peerId && offer?.serviceId !== target.model) continue;
      const peer = normalizePeerId(offer?.peerId);
      if (!peer || !modelName(offer?.serviceId)) { malformedCandidates = true; continue; }
      if (target.peerId && peer !== target.peerId) continue;
      const id = `${peer}@${offer.serviceId}`;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(offer);
    }
    for (const [id, offers] of groups) {
      funnel.advertisedRoutes++;
      const reasons = new Set(), unknowns = new Set();
      const peer = id.split('@', 1)[0];
      if (options.allowLists.some(list => !list.includes(peer))) reasons.add('not_allowlisted');
      if (options.blockedPeers.includes(peer)) reasons.add('blocked_peer');
      if (policyReadError || hasCustomCaps) unknowns.add('unknown_policy');
      if (!target.peerId) {
        if (!Array.isArray(models?.data?.data) || liveEntry && !Array.isArray(liveEntry.peers)) unknowns.add('unknown_buyer_catalog');
        else if (!activePeers.has(peer)) reasons.add('buyer_catalog_filtered');
      }
      for (const offer of offers) {
        if (offer.type && offer.type !== 'text') reasons.add('unsupported_offer_type');
        if (offer.health?.status === 'failing') reasons.add('seller_reports_failure');
        if (options.freeOnly && !catalogModule.isFreeOffer(offer)) reasons.add('not_proven_zero_price');
        // Drops from the plugin's shared price predicate, independently of gates already classified.
        if (!catalogModule.offerAllowed(entry, offer, { ...options, blockedPeers: [], freeOnly: false }) &&
          (!offer.type || offer.type === 'text') && offer.health?.status !== 'failing') reasons.add('price_cap_or_unknown_price');
        if (catalogModule.isFreeOffer(offer) &&
          (offer.freeTier?.base?.stakersOnly === true || offer.freeTier?.stakersOnly === true)) unknowns.add('stake_required_unverified');
        rank(offer.effectiveReputationScore, minTrust, 'trust', reasons, unknowns);
        rank(offer.reputationScore, minReputation, 'reputation', reasons, unknowns);
      }
      if (reasons.size) funnel.excludedRoutes++;
      else if (unknowns.size) funnel.conditionalRoutes++;
      else funnel.eligibleRoutes++;
      for (const key of [...reasons, ...unknowns]) funnel.reasons[key] = (funnel.reasons[key] ?? 0) + 1;
    }
  }
  const extra = { funnel, malformedCandidates, candidateScope: 'local_scope_network_and_readable_policy' };
  if (!funnel.advertisedRoutes) return result('catalog', malformedCandidates ? 'unknown_candidate_schema'
    : target.peerId ? 'pinned_candidate_not_in_catalog' : 'no_candidates', extra);
  if (freshness === 'stale') return result('catalog', 'catalog_snapshot_stale', extra);
  if (maxAgeMs != null && freshness === 'unknown') return result('catalog', 'catalog_snapshot_age_unknown', extra);
  if (funnel.eligibleRoutes) return result('eligibility', 'catalog_eligible_unverified', extra);
  if (funnel.conditionalRoutes || malformedCandidates) return result('eligibility', 'candidate_eligibility_unknown', extra);
  return result('eligibility', 'candidates_filtered', extra);
}

// Decode bounded BEP5 bencode; reject malformed/trailing data and duplicate keys.
function decode(buf) {
  let i = 0;
  function parse(depth = 0) {
    if (depth > 16 || i >= buf.length) throw Error('invalid bencode');
    const ch = buf[i++];
    if (ch === 100 || ch === 108) {
      const obj = ch === 100 ? Object.create(null) : [];
      while (buf[i] !== 101) {
        if (i >= buf.length) throw Error('unterminated bencode');
        if (Array.isArray(obj)) obj.push(parse(depth + 1));
        else { const k = parse(depth + 1); if (!Buffer.isBuffer(k) || Object.hasOwn(obj, String(k))) throw Error('invalid key'); obj[String(k)] = parse(depth + 1); }
      }
      i++; return obj;
    }
    if (ch === 105) { const j = buf.indexOf(101, i); if (j < 0 || !/^-?(0|[1-9]\d*)$/.test(buf.subarray(i,j).toString())) throw Error('invalid integer'); const n = Number(buf.subarray(i,j)); i = j+1; return n; }
    i--; const j = buf.indexOf(58, i); if (j < 0 || !/^(0|[1-9]\d*)$/.test(buf.subarray(i,j).toString())) throw Error('invalid string');
    const n = Number(buf.subarray(i,j)); i = j+1; if (!Number.isSafeInteger(n) || i+n > buf.length) throw Error('invalid length'); const value = buf.subarray(i,i+n); i += n; return value;
  }
  const value = parse(); if (i !== buf.length) throw Error('trailing bytes'); return value;
}
function query(kind, tx) {
  const id = randomBytes(20), topic = createHash('sha1').update('antseed:*').digest();
  const args = kind === 'ping' ? [Buffer.from('d2:id20:'), id, Buffer.from('e')] : [Buffer.from('d2:id20:'), id, Buffer.from('9:info_hash20:'), topic, Buffer.from('e')];
  return Buffer.concat([Buffer.from('d1:a'), ...args, Buffer.from(`1:q${kind.length}:${kind}1:t${tx.length}:`), tx, Buffer.from('1:y1:qe')]);
}
function krpc(address, port, kind, ms = 3500) {
  return new Promise(resolve => {
    const s = createSocket('udp4'), tx = randomBytes(4), start = Date.now(); let done = false;
    const timer = setTimeout(() => finish({ state: 'timeout' }), ms);
    function finish(result) { if (done) return; done = true; clearTimeout(timer); try { s.close(); } catch {} resolve({ ...result, ms: Date.now()-start }); }
    s.on('error', e => finish({ state: 'socket_error', error: errorCode(e) }));
    s.on('message', (msg, from) => {
      if (from.address !== address || from.port !== port || msg.length > 65507) return;
      try { const v = decode(msg); if (!Buffer.isBuffer(v.t) || !v.t.equals(tx)) return;
        if (String(v.y) === 'r' && Buffer.isBuffer(v.r?.id) && v.r.id.length === 20) finish({ state: 'reply', returnedNodes: Buffer.isBuffer(v.r.nodes) ? Math.floor(v.r.nodes.length/26) : 0, returnedValues: Array.isArray(v.r.values) ? v.r.values.length : 0 });
        else if (String(v.y) === 'e') finish({ state: 'krpc_error_reply' });
      } catch { /* malformed UDP is not a successful DHT reply */ }
    });
    s.bind(0, '0.0.0.0', () => s.send(query(kind,tx), port, address, e => { if (e) finish({ state: 'send_error', error: errorCode(e) }); }));
  });
}
async function loopback() {
  const s = createSocket('udp4');
  try {
    await new Promise((ok, bad) => { s.once('error',bad); s.bind(0,'127.0.0.1',ok); });
    s.on('message', (b,r) => { const q = decode(b); s.send(Buffer.concat([Buffer.from('d1:rd2:id20:'), Buffer.alloc(20,1), Buffer.from('e1:t4:'), q.t, Buffer.from('1:y1:re')]),r.port,r.address); });
    return await krpc('127.0.0.1',s.address().port,'ping',1000);
  } catch(e) { return {state:'socket_error',error:errorCode(e)}; } finally { try { s.close(); } catch {} }
}
async function probe(host, port = 6881) {
  let replied = false;
  try {
    const ips = [...new Set((await lookup(host,{family:4,all:true})).map(x=>x.address))];
    emit('bootstrap_dns',{host,ips});
    for (const address of ips.slice(0,4)) {
      const ping = await krpc(address,port,'ping');
      const getPeers = await krpc(address,port,'get_peers');
      emit('bootstrap_krpc',{host,address,port,ping,getPeers});
      replied ||= [ping,getPeers].some(p=>['reply','krpc_error_reply'].includes(p.state));
    }
  } catch(e) { emit('bootstrap_dns',{host,error:errorCode(e)}); }
  return replied;
}
async function get(base, path, timeoutMs = 8000) {
  try { const response = await fetch(base+path,{method:'GET',redirect:'error',signal:AbortSignal.timeout(timeoutMs)}); if (!response.ok) return {error:`HTTP_${response.status}`}; return {data:await response.json()}; }
  catch(e) { return {error:errorCode(e)}; }
}

function args() {
  const opt = { profile: 'default', seconds: 90 };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const key = flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (['--self-test', '--help', '--probe-public', '--free-only'].includes(flag)) opt[key] = true;
    else if (['--profile', '--data-root', '--buyer-port', '--seconds', '--config', '--model', '--max-age-ms'].includes(flag)
      && argv[i+1] && !argv[i+1].startsWith('--')) opt[key] = argv[++i];
    else throw Error('Unknown option or missing value. See --help.');
  }
  opt.seconds = Number(opt.seconds);
  if (!Number.isInteger(opt.seconds) || opt.seconds < 0 || opt.seconds > 600) throw Error('seconds must be 0..600');
  if (opt.buyerPort != null && !validPort(Number(opt.buyerPort))) throw Error('invalid buyer port');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(opt.profile)) throw Error('invalid profile');
  if (opt.maxAgeMs != null) {
    opt.maxAgeMs = Number(opt.maxAgeMs);
    if (!Number.isSafeInteger(opt.maxAgeMs) || opt.maxAgeMs < 1) throw Error('max-age-ms must be a positive integer');
  }
  opt.target = parseTarget(opt.model);
  return opt;
}

async function catalog(data, base) {
  if (!Array.isArray(data) || data.length > 10000) { emit('catalog',{error:'invalid_or_oversized_catalog'}); return; }
  let mod; try { mod=await import('../lib/catalog.mjs'); } catch(e) { emit('catalog',{models:data.length,error:'plugin_catalog_module_unavailable'}); return; }
  const free=mod.buildCatalog(data,base,{freeOnly:true,includeAutoRoutes:false});
  const rules=Object.fromEntries(data.filter(m=>m?.type==='text'&&typeof m.id==='string').map(m=>[m.id,{maxMultiplier:0.05}]));
  // The plugin permits unknown reference price when no rule exists; require it for every cheap candidate.
  const cheap=mod.buildCatalog(data,base,{rules,includeAutoRoutes:false});
  const collect=(c,strict)=>Array.from(c.routes.values()).flatMap(r=>r.candidates).flatMap(r=>{
    const ref=r.entry.reference_price; const p=r.cost;
    if (!p) return [];
    const refs=[ref?.input_usd_per_million,ref?.output_usd_per_million,ref?.cached_input_usd_per_million??ref?.input_usd_per_million];
    const rates=[p.input,p.output,p.cache.read];
    const multiplier=refs.every(n=>typeof n==='number'&&Number.isFinite(n)&&n>=0)&&refs.every((n,i)=>n>0||rates[i]===0)?Math.max(...rates.map((n,i)=>refs[i]===0?0:n/refs[i])):null;
    if(strict&&(r.free||multiplier===null||!(multiplier<0.05))) return [];
    return [{model:r.modelId,route:r.id,provider:r.offers.map(o=>o.displayName??o.provider),prices:rates,multiplier,trust:r.offers.map(o=>o.effectiveReputationScore??null),stakersOnly:r.offers.some(o=>o.freeTier?.base?.stakersOnly===true||o.freeTier?.stakersOnly===true),health:r.offers.map(o=>o.health?.status??'unknown')}];
  });
  emit('catalog',{models:data.length,free:collect(free,false),below005:collect(cheap,true),priceOrder:['input','output','cached'],source:'local_buyer_advertised_not_inference_tested'});
}

async function main() {
  const opt = args();
  if (opt.help) {
    console.log('node bin/antseed-network-diagnose.mjs [--profile default] [--data-root PATH] [--config FILE] [--buyer-port PORT] [--seconds 90] [--model ID|PEER@SERVICE] [--free-only] [--max-age-ms N] [--probe-public] [--self-test]');
    console.log('Default: local diagnostics only. --probe-public additionally contacts public DHT and Antscan unless public bootstrap is disabled.');
    return;
  }
  if (opt.selfTest) {
    assert.equal(String(decode(Buffer.from('d1:y1:re')).y), 'r');
    assert.throws(() => decode(Buffer.from('d1:y1:reX')));
    assert.equal(String(decode(query('get_peers', Buffer.alloc(4))).q), 'get_peers');
    assert.equal((await loopback()).state, 'reply');
    emit('self_test', { passed: 4 });
    return;
  }
  const runtimeModule = await import('../lib/runtime.mjs').catch(() => null);
  const paths = runtimeModule?.runtimePaths(opt);
  const root = paths?.root ?? opt.dataRoot ?? process.env.MAGPIE_ANTSEED_DATA_DIR
    ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'magpie-antseed');
  const profile = paths?.profileDir ?? join(root, 'profiles', opt.profile);
  const configPath = opt.config ?? join(profile, 'antseed-config.json');
  const configRead = await readDocument(configPath);
  const cfg = configRead.value;
  const manifest = paths ? null : await load(new URL('../runtime/package.json', import.meta.url));
  const manifestPin = manifest?.dependencies?.['@antseed/cli'];
  const runtime = paths?.runtimeDir ?? process.env.MAGPIE_ANTSEED_RUNTIME_DIR
    ?? (typeof manifestPin === 'string' && /^\d+\.\d+\.\d+$/.test(manifestPin) ? join(root, `runtime-${manifestPin}`) : null);
  const pkg = runtime ? await load(join(runtime, 'node_modules', '@antseed', 'cli', 'package.json')) : null;
  const docker = run('docker', ['--host', 'unix:///var/run/docker.sock', 'inspect', '--format', '{{.HostConfig.NetworkMode}}', 'magpie-antseed']);
  const readBuyer = async () => {
    const state = await readDocument(join(profile, 'runtime.json'));
    const settings = await readDocument(join(profile, 'settings.json'));
    return { settings, port: Number(opt.buyerPort ?? state.value?.buyerPort ?? settings.value?.buyerPort ?? cfg?.buyer?.proxyPort ?? 8377) };
  };
  const first = await readBuyer();
  if (!validPort(first.port)) throw Error('invalid resolved buyer port');
  emit('environment', {
    platform: platform(), node: process.version, containerMarker: await exists('/.dockerenv'),
    dockerNetwork: docker.status === 0 ? docker.stdout.trim() : 'unavailable', profile: opt.profile,
    buyerPort: first.port, cliVersion: pkg?.version ?? null,
    proxyEnvPresent: Object.keys(process.env).some(k => /^(http|https|all)_proxy$/i.test(k)),
  });
  const b = cfg?.buyer, n = cfg?.network, caps = b?.maxPricing?.defaults;
  const booleanSetting = n?.noOfficialBootstrap === true ? true : n?.noOfficialBootstrap === false || n?.noOfficialBootstrap == null ? false : null;
  const bootstrapUnknown = configRead.error || (opt.config && configRead.missing) || booleanSetting === null
    || (n != null && !record(n));
  emit('profile_config', {
    present: !!cfg, error: configRead.error ?? null, officialBootstrapDisabled: cfg && !bootstrapUnknown ? booleanSetting : null,
    extraBootstrapCount: cfg ? (Array.isArray(n?.bootstrapNodes) ? n.bootstrapNodes.length : 0) : null,
    dhtPort: validPort(n?.dhtPort) ? n.dhtPort : null, metadataTimeoutMs: nonnegativeNumber(b?.metadataFetchTimeoutMs),
    refreshMs: nonnegativeNumber(b?.peerRefreshIntervalMs), minTrustScore: nonnegativeNumber(b?.routingPreferences?.minTrustScore),
    minPeerReputation: nonnegativeNumber(b?.minPeerReputation),
    allowedPeerCount: Array.isArray(b?.routingPreferences?.allowedPeerIds) ? b.routingPreferences.allowedPeerIds.length : null,
    blockedPeerCount: Array.isArray(b?.routingPreferences?.blockedPeerIds) ? b.routingPreferences.blockedPeerIds.length : null,
    priceCaps: caps ? Object.fromEntries(priceFields.map(k => [k, nonnegativeNumber(caps[k])])) : null,
    allThreeCapsZero: priceFields.every(k => caps?.[k] === zero[k]), autoSweep: typeof b?.autoSweep === 'boolean' ? b.autoSweep : null,
  });
  emit('udp_loopback', await loopback());
  const publicSkip = !opt.probePublic ? 'public_probes_not_requested' : bootstrapUnknown ? 'unknown_bootstrap_config'
    : booleanSetting ? 'official_bootstrap_disabled' : null;
  const publicProbe = async () => {
    if (publicSkip) {
      emit('bootstrap_summary', { skipped: publicSkip });
      emit('public_marketplace', { skipped: publicSkip });
      return;
    }
    const officialReplies = await Promise.all(official.map(h => probe(h)));
    const fallbackReplies = officialReplies.some(Boolean) ? [] : await Promise.all(fallback.map(h => probe(h)));
    emit('bootstrap_summary', {
      officialResponded: officialReplies.filter(Boolean).length, fallbackResponded: fallbackReplies.filter(Boolean).length,
      fallbackProbed: fallbackReplies.length, probeIndependentOfBuyerConfig: true,
    });
    const cached = await get('https://antscan.co', '/api/marketplace?limit=1');
    emit('public_marketplace', {
      error: cached.error ?? null, collectorLastPoll: cached.data?.collector?.lastPollCompletedAt ?? null,
      returnedOffers: Array.isArray(cached.data?.offerings) ? cached.data.offerings.length : null, source: 'cached_not_local_discovery',
    });
  };
  await publicProbe();

  const catalogModule = await import('../lib/catalog.mjs').catch(() => null);
  const started = Date.now();
  const deadline = started + opt.seconds * 1000;
  const timeout = () => opt.seconds === 0 ? 8000 : Math.max(1, Math.min(8000, deadline - Date.now()));
  let summary, models, advertised, base;
  let attempt = 0;
  do {
    attempt++;
    const { port, settings } = await readBuyer();
    if (!validPort(port)) throw Error('invalid resolved buyer port');
    base = `http://127.0.0.1:${port}`;
    const status = await get(base, '/_antseed/status', timeout());
    const counts = discoveryCounts(status.data);
    // Pinned Buyer GETs can trigger discovery when its cache is empty. Do not
    // request them until the passive status actually reports cached peers.
    const canReadCatalog = counts.peers > 0 && !status.error && status.data?.ok !== false;
    [models, advertised] = canReadCatalog ? await Promise.all([
      get(base, '/v1/models?type=text', timeout()),
      opt.target ? get(base, '/v1/models?type=text&scope=network', timeout()) : null,
    ]) : [null, null];
    summary = summarizeDiscovery({
      status, models, advertised, catalogModule, config: cfg, settings: settings.value,
      policyReadError: configRead.error || settings.error || (opt.config && configRead.missing),
      target: opt.target, freeOnly: opt.freeOnly ?? false, maxAgeMs: opt.maxAgeMs, now: Date.now(),
    });
    emit('buyer', {
      error: status.error ?? null, ...counts, buyerPort: port, attempt, elapsedMs: Date.now() - started,
      stage: summary.stage, reason: summary.reason, discovering: typeof status.data?.discovering === 'boolean' ? status.data.discovering : null,
      catalogAgeMs: summary.catalogAgeMs, catalogModels: Array.isArray(models?.data?.data) ? models.data.data.length : null,
      catalogError: models?.error ?? null,
    });
    if (Date.now() >= deadline || status.error && !retryableStatus.has(status.error)
      || ['unknown_discovery_counts', 'buyer_status_error'].includes(summary.reason)
      || opt.target && summary.reason === 'catalog_eligible_unverified') break;
    const delay = status.error ? 250 : 10000;
    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
  } while (Date.now() < deadline);
  if (models?.data) await catalog(models.data.data, base);
  const acceptance = opt.target ? summary.reason === 'catalog_eligible_unverified' : summary.discoveryObserved;
  if (!acceptance) process.exitCode = 2;
  emit('result', {
    inferencePosts: 0, paymentPosts: 0, ...summary, attempts: attempt, elapsedMs: Date.now() - started,
    probeScope: publicSkip ? 'local' : 'local_and_opt_in_public', notes: 'No config changes, refresh commands, inference, funding, staking or settlement. Run in the Buyer network namespace.',
  });
}

const entry = process.argv[1];
const direct = import.meta.main ?? (entry === '-'
  ? import.meta.url === pathToFileURL(resolve('[eval1]')).href
  : entry && import.meta.url === pathToFileURL(resolve(entry)).href);
if (direct) {
  main().catch(e => { emit('fatal', { error: errorCode(e), message: e.message }); process.exitCode = 1; });
}
