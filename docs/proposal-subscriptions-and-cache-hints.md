# Proposal: Subscriptions and cache hints for APAP MCP

**Status:** Draft
**Author:** Jay Guwalani ([@JayDS22](https://github.com/JayDS22))
**Date:** 2026-12-20
**Reference implementation:** [`@jayds22/apap-mcp@0.3.0`](https://www.npmjs.com/package/@jayds22/apap-mcp) on `main` of [`JayDS22/apap-mcp-service-layer`](https://github.com/JayDS22/apap-mcp-service-layer). Local ADR: `docs/adr/0003-subscriptions-and-cache-hints.md` in that repo.

## Problem

APAP agents (Claude, ChatGPT, Perplexity, bespoke agent frameworks) talk to the RI over MCP in two hot patterns that the current protocol surface does not optimize:

1. **Repeated reads of the same resource inside a single conversation.** An agent that calls `getAgreement(1)` four times during a planning step pays four full round trips. There is no signal for how long a response stays valid, so client-side caching is either off (wasteful) or guesses a TTL (unsafe).
2. **Polling to detect contract-state changes.** An agent that wants to react to `triggerAgreement` output on a shared instance has to re-read `getAgreement(id)` on a timer. Native push is the correct shape for this.

Both have primitives in the MCP 2026-07-28 RC and both are implemented in the reference server. This proposal captures the design and asks whether the upstream APAP spec should adopt the tool-level cache-hint extension as a layer convention.

## What's already done upstream

Subscriptions landed through [`accordproject/apap#260`](https://github.com/accordproject/apap/pull/260), which wires SEP-2575 (`subscriptions/listen`) through the SDK's native `createMcpHandler` + `InMemoryServerEventBus`. Service-layer writes (`templateService.{create,update,delete}`, `agreementService.triggerAgreement`) emit `getNotifier().resourceUpdated(apap://.../{id})`. [`#261`](https://github.com/accordproject/apap/issues/261) tracks the open CRUD-path gap.

The RI therefore already satisfies problem (2) for service-layer mutations. v0.3.0 of the POC extends the same `subscriptions/listen` wiring to the memory-backed stdio lane (Claude Desktop default), so the subscribe/write/notify round trip works on every backend the POC ships.

## Proposal: tool-level cache hints and invalidation

SEP-2549 defines cache hints on `ReadResourceResult.contents[]` (`ttlMs`, `cacheScope`). The tool-call surface has no equivalent. Agents call tools far more than they read resources directly, and repeat-call patterns inside a conversation are the cache win.

### Wire shape (layer-local, no MCP spec change required)

Read tools return cache hints on `CallToolResult._meta`:

```json
{
  "content": [{ "type": "text", "text": "..." }],
  "_meta": {
    "cache_hint": {
      "ttl_s": 300,
      "etag": "100604fce1b4f356"
    }
  }
}
```

Write tools return invalidation targets on the same slot:

```json
{
  "content": [{ "type": "text", "text": "..." }],
  "_meta": {
    "invalidate": [
      "apap://agreements/1",
      "apap://agreements"
    ]
  }
}
```

- `ttl_s` is seconds, matching the units agents reason about. The resource surface keeps `ttlMs` to match SEP-2549.
- `etag` is a 16-hex-char SHA-256 prefix of the JSON payload. Deterministic. A client that sees two calls with the same etag can serve the second from cache.
- `invalidate[]` carries APAP resource URIs. Clients key their cache on `(tool, args)` and drop entries whose underlying URI is listed.
- `_meta` is the MCP-defined extension slot on `CallToolResult`. Clients that do not understand the key ignore it. No schema change. No protocol version bump.

### Defaults (per read tool)

| Tool              | ttl_s | Rationale                                       |
| ----------------- | ----- | ----------------------------------------------- |
| `getTemplate`     | 300   | Templates are versioned, rarely rewritten       |
| `listTemplates`   | 60    | Only churns on template create/delete           |
| `getAgreement`    | 10    | State mutates on every trigger                  |
| `listAgreements`  | 30    | Summaries aggregate volatile per-row state      |

Per-tool configurable at the server level; callers may override via a server config knob.

## Reference implementation notes

- Repository: [JayDS22/apap-mcp-service-layer](https://github.com/JayDS22/apap-mcp-service-layer)
- Release: [v0.3.0 on npm](https://www.npmjs.com/package/@jayds22/apap-mcp/v/0.3.0)
- ADR: `docs/adr/0003-subscriptions-and-cache-hints.md`
- Demos: `demo/subscriptions.ts`, `demo/cache-hints.ts` (`npx tsx demo/*.ts`)
- Tests: 106 passing, services coverage 98.93%. 18 new tests on top of the v0.2.1 baseline.

### Decisions worth highlighting

1. **No custom `apap_subscribe` / `apap_unsubscribe` tools.** The MCP SDK already dispatches `subscriptions/listen` natively. Wrapping it in a tool duplicates a stdlib primitive and forces agents to learn a server-specific name.
2. **No `DataSource.subscribe` / `DataSource.unsubscribe`.** Subscriptions are session-scoped; storage backends are not. The session registry sits above DataSource and routes notify calls from any backend into any live MCP session.
3. **Cache hints on resources AND tools.** SEP-2549 on resource contents. Layer-local `_meta.cache_hint` on tool results. Both surfaces are hot; agents hit the tool surface more often.

## Open questions for the maintainers

1. Does `_meta.cache_hint.{ttl_s, etag}` on tool results belong in the APAP spec itself, or should it stay a reference-server extension until an MCP SEP standardizes it?
2. If it stays layer-local, is the `_meta.invalidate: [uri]` shape acceptable, or should invalidation ride purely on `notifications/resources/updated` (requires the client to maintain a URI-to-cache-key map)?
3. Postgres `LISTEN/NOTIFY` for cross-process subscription fan-out: in or out of scope for the next milestone? The current single-process `InMemoryServerEventBus` caps horizontal scale.

## Non-goals in this PR

- No code changes to the RI in this PR. Implementation lives in the reference repo above and is ready to port once the design lands.
- No SQLite backend here. Memory + Postgres remain the shipping modes.
- No change to `notifications/resources/updated` semantics beyond what `#260` shipped.
