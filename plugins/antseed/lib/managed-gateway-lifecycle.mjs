// Trusted preload for the pinned Antseed CLI. The CLI shutdown handler logs
// callback failures but can still exit 0, so observe its Buyer supervisor
// directly. This preload is inherited by the CLI's Buyer child and does
// nothing there (or for other CLI commands).
import { randomBytes } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const [dataOption, , configOption, , group, command] = process.argv.slice(2);
if (dataOption === '--data-dir' && configOption === '--config' && group === 'gateway' && command === 'start') {
  const path = process.env.MAGPIE_ANTSEED_LIFECYCLE_PATH;
  const generation = process.env.MAGPIE_ANTSEED_LIFECYCLE_GENERATION;
  if (!path || !/^[0-9a-f]{32}$/.test(generation ?? '')) throw new Error('Managed Antseed lifecycle configuration is missing.');
  const { GatewayBuyer } = await import(new URL('../gateway/buyer-process.js', pathToFileURL(process.argv[1])).href);
  const start = GatewayBuyer?.prototype?.start;
  const stop = GatewayBuyer?.prototype?.stop;
  if (typeof start !== 'function' || typeof stop !== 'function') throw new Error('Unsupported Antseed Buyer lifecycle interface.');

  function writeLifecycle(phase, buyerPid) {
    const temp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, generation, gatewayPid: process.pid, buyerPid, phase }), { mode: 0o600, flag: 'wx' });
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }

  const owned = new WeakMap();
  GatewayBuyer.prototype.start = function (...args) {
    // Invalidate any prior receipt before a supervisor starts another Buyer.
    writeLifecycle('starting');
    const result = start.apply(this, args);
    const child = this._child;
    if (Number.isSafeInteger(child?.pid) && child.pid > 0) {
      owned.set(this, child);
      writeLifecycle('owned', child.pid);
    }
    return result;
  };
  GatewayBuyer.prototype.stop = async function (...args) {
    const child = owned.get(this);
    const ownsBuyer = child && (!this._child || this._child === child);
    const result = await stop.apply(this, args);
    // The pinned supervisor cancels its restart timer and waits for its
    // last child. Only that observed child exiting without error or signal
    // unlocks the wallet. An upstream shutdown timeout can kill a child;
    // do not treat that as a clean handoff or claim all funds settled.
    if (ownsBuyer && owned.get(this) === child && child.exitCode === 0 && child.signalCode === null) {
      writeLifecycle('stopped', child.pid);
    }
    return result;
  };
}
