// Narrow support report. Never forward raw status, endpoint, paths, tokens,
// PIDs, wallet/account identifiers or arbitrary upstream response text.
const PHASES = new Set([
  'uninitialized', 'stopped', 'ready', 'starting', 'stopping', 'owner-alive',
  'ports-busy', 'recovery-required', 'ready-to-recover', 'unknown',
]);
const validPort = value => Number.isInteger(value) && value >= 1024 && value <= 65535;
const cliVersion = value => typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value) ? value : null;

function healthEndpoint(status, phase) {
  if (phase !== 'ready' || status.running !== true || typeof status.baseURL !== 'string') return null;
  const match = /^http:\/\/127\.0\.0\.1:(\d{4,5})\/v1$/.exec(status.baseURL);
  const port = Number(match?.[1]);
  if (!validPort(port) || match[1] !== String(port)
    || status.gatewayPort !== undefined && status.gatewayPort !== port) return null;
  return { port, url: `http://127.0.0.1:${port}/healthz` };
}

export async function diagnoseManagedRuntime(options, { runtimeStatus, fetchImpl = globalThis.fetch } = {}) {
  const report = {
    schemaVersion: 1,
    mode: 'managed',
    phase: 'unknown',
    installed: null,
    initialized: null,
    expectedCliVersion: null,
    gateway: { port: null, health: 'not-checked' },
    buyer: { port: null, discovery: 'not-checked' },
    reason: 'state-read-failed',
    inferenceRequests: 0,
    paymentRequests: 0,
  };
  let status;
  try { status = await runtimeStatus(options); }
  catch (error) {
    options?.signal?.throwIfAborted();
    return report;
  }
  options?.signal?.throwIfAborted();
  if (!status || typeof status !== 'object') return report;
  // Older runtimes reported only running. False is ambiguous once initialized.
  const phase = PHASES.has(status.phase) ? status.phase
    : status.running === true ? 'ready' : status.initialized === false ? 'uninitialized' : 'unknown';
  report.phase = phase;
  report.installed = typeof status.installed === 'boolean' ? status.installed : null;
  report.initialized = typeof status.initialized === 'boolean' ? status.initialized : null;
  report.expectedCliVersion = cliVersion(status.cliVersion);
  report.gateway.port = validPort(status.gatewayPort) ? status.gatewayPort : null;
  report.buyer.port = validPort(status.buyerPort) ? status.buyerPort : null;
  report.reason = phase;

  const target = healthEndpoint(status, phase);
  if (!target) {
    if (phase === 'ready') report.reason = 'health-not-checked';
    return report;
  }
  report.gateway.port = target.port;
  const timeout = AbortSignal.timeout(1500);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const response = await fetchImpl(target.url, { method: 'GET', redirect: 'error', signal });
    // The endpoint's reported status is sufficient; never parse untrusted text.
    void response.body?.cancel().catch(() => {});
    report.gateway.health = response.ok ? 'responding' : 'unavailable';
  } catch (error) {
    options?.signal?.throwIfAborted();
    report.gateway.health = 'unavailable';
  }
  options?.signal?.throwIfAborted();
  report.reason = report.gateway.health === 'responding' ? 'gateway-responding' : 'gateway-unavailable';
  return report;
}

const ADVICE = {
  'state-read-failed': 'Could not read local runtime state. Check the selected profile and data directory before recovery.',
  'uninitialized': 'No initialized profile was found. Check the profile name; use Initialize local Gateway only if you intend to set up a wallet.',
  'stopped': 'This profile is not running. To use the existing wallet, select its original Magpie sign-in.',
  'starting': 'The gateway is starting. Allow it to finish; do not start a second copy.',
  'stopping': 'The gateway is stopping. Wait for the gateway and Buyer to exit before retrying.',
  'owner-alive': 'A recorded process is still alive. Verify its ownership and wait; do not stop an unknown process.',
  'ports-busy': 'A recorded port is busy. Identify its owner; do not stop an unknown process or bypass the port guard.',
  'recovery-required': 'Previous shutdown could not be verified. Confirm the old gateway and Buyer have both exited before manual recovery. Do not delete the wallet or credentials.',
  'ready-to-recover': 'The managed profile is a candidate for recovery. Its next request still checks ownership and ports before starting.',
  'gateway-responding': 'The local gateway health endpoint responded. Buyer discovery, model availability and pricing were not checked.',
  'gateway-unavailable': 'The runtime controller reported running, but the gateway health request failed. Check its local port and runtime before testing a model.',
  'health-not-checked': 'The runtime controller reported running, but no verified loopback health target was available.',
  'unknown': 'Local runtime state is uncertain. Check the original profile before making changes.',
};

export function formatRuntimeDiagnosis(report) {
  return [
    'Antseed managed runtime (read-only)',
    `State: ${report.phase}`,
    `Gateway: ${report.gateway.health}${report.gateway.port == null ? '' : ` (port ${report.gateway.port})`}`,
    `Buyer: discovery not checked${report.buyer.port == null ? '' : ` (port ${report.buyer.port})`}`,
    ADVICE[report.reason] ?? ADVICE.unknown,
    'No inference or payment requests were sent.',
  ].join('\n');
}
