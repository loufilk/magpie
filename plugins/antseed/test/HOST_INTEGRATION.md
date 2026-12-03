# Antseed host integration fixture

Run from `plugins/antseed` on Linux with Node 22/24, `bubblewrap` and
unmodified official Magpie host inputs. To reproduce the reference run use
Magpie [v0.1.4801](https://github.com/yetone/magpie/releases/tag/v0.1.4801),
its corresponding [source commit](https://github.com/yetone/magpie/tree/9cbf787cca8260e7ccc0d46b601b2c137ada1a5f),
and Bun 1.4.4.

```sh
MAGPIE_HOST_PATH=/path/to/magpie/internal/plugin/host.js \
MAGPIE_BUN=/path/to/bun \
MAGPIE_BINARY_PATH=/path/to/magpie-binary \
npm run test:magpie
```

The full 0.1.4801 Linux x86-64 binary SHA-256 in the reference run was
`7b0ed86228cece8b1f3cb455c2e4b35b54c3522d8fcd9fbb732a5c4f77afe6cb`.
The source tree path is required for `internal/agentenv/agentenv.go`, used
to remove external agents' environment overrides in the fixture. Omitting
`MAGPIE_BINARY_PATH` runs only the Bun checks; the Go cases are skipped.

- The Bun host exercises saved accounts and exact SSE bytes for Chat, Responses
  and Messages. Each native protocol has fixture text, fragmented tool
  arguments, usage, terminal event, EOF before the terminal, and cancellation.
- The Go binary exercises all 3×3 incoming/outbound protocol pairs with both
  text and a tool call. Each pair checks the actual outbound endpoint, one
  inference POST, delivered tool arguments/answer, final usage and terminal.
  In the OpenAI→Messages translation, `message_start` has zero input usage
  and terminal `message_delta` contains the real input count; early partial
  usage must not be mistaken for final usage. Go cancellation is exercised on
  all three native routes.
- The actual GUI `/api/provider/test` endpoint uses a seeded managed profile,
  with only fixture ports, credentials and ownership records. Its outer HTTP
  calls succeed with per-model 200→503→200 and actual inference POSTs 1→0→1.\n  The separate strict `@free:` model probe succeeds and reuses the same preset.
- The isolated retry probe sets the plugin seller cooldown to **zero**, not a
  recommended production setting. It reports actual inference POSTs. On
  Magpie 0.1.4801, one public streaming request receiving upstream 503 made
  seven inference POSTs and the client's HTTP 200 ended in a protocol error
  rather than a success terminal. The plugin's one-POST-per-fetch rule does
  not bound Magpie's own retry policy. The test allows a future host that
  reports the 503 with fewer attempts.

This is an offline fixture against real host binaries. It neither measures
seller availability nor proves that Antseed's live Buyer translates between
all protocol pairs. No live paid traffic, payment, wallet balance, model
verification or claim of exactly-once settlement is part of these tests.
