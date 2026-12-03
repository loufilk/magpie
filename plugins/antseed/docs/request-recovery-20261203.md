# Managed request recovery (2026-12-03)

Base: `d0f433b3c71eecf221ef221bac58441f348ed198`.

The reported `previous Antseed process is still stopping` error is raised by
local runtime readiness before catalog selection or a model POST. It is not a
response from the seller or evidence that DeepSeek's OpenAI protocol is broken.
The Magpie host caches an auth loader per account (`internal/plugin/host.js`),
so recovering a managed runtime also has to preserve the cached request entry.

## Behavior

- A known managed lifecycle failure produces a protocol-shaped 503 with
  `x-antseed-dispatch-state: not-submitted`. Sign-in remains valid. The initial
  loader's wait is reported once, not immediately repeated by its first fetch.
- A later new request can recheck readiness without signing in again. The same
  managed wallet can use its newly assigned local port after a safe restart.
  Only the authenticated runtime's `http://127.0.0.1:<port>/v1` endpoint (exact
  `/v1` path) is trusted. Request origin/path validation still happens first;
  a caller cannot select a destination or send credentials elsewhere.
- A changed saved key, profile, or data root stops the cached loader before
  starting the other wallet or dispatching a model request. External Gateway
  and Buyer URLs remain fixed and do not inherit managed-port recovery.
- Cancellation stays cancellation. The plugin does not retry a dispatched
  inference POST, inspect/rewrite successful SSE, or kill a process.

## Free routing

A pinned `<peer>@<service>` route never changes seller. With `freeOnly: true`,
all accepted input/output/cache/unit prices must be zero. Its failure, a later
cooldown, disappearance or a changed paid price cannot fall back to a paid
route. A free allowance on a priced offer is **not** a zero-priced offer.

`preferFree: true` is a preference, not a spending prohibition. When
`freeOnly: false`, a later **new request** using an automatic model alias may
choose a priced eligible seller after the free seller cools down. This existing
policy is unchanged. To prohibit spend, enable `freeOnly` (global or model rule)
and keep the external Gateway/Buyer dispatch policy aligned.

## Verification

Run `node --test test/*.test.mjs` and `node scripts/check.mjs` in `plugins/antseed`.
New tests reproduce three baseline failures: loader throws before response,
changed managed port stays unavailable, and a cached loader may switch wallets.
Added checks cover no dispatch on local failure, recovery, exact seller pinning,
free-only price changes, cancellation, unknown failures and loopback scope.
These are injected-runtime/local fixtures, not a live seller success claim.
