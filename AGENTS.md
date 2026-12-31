# AGENTS.md

Guidance for coding agents (Claude Code, GitHub Copilot and others) and reviewers
working in this repo. This is the one file of agent instructions: `CLAUDE.md` only
imports it. Add new guidance here.

## What this repo is

The upstream **Accord Project Agreement Protocol (APAP)** — protocol-of-record plus the Reference Implementation (RI). Two npm projects live here:

- **root (`./`)** — owns the protocol. `model/protocol.cto` (Concerto, the *single source of truth*) → `openapi.json` → `client/typescript/apap.ts` → docs site. There is no runtime here, only generation.
- **`server/`** — the RI. Express + Drizzle + Postgres, with experimental MCP support exposed on the same Express app.

The two are independent npm packages with separate `package.json`, `node_modules`, and tooling choices. Always `cd` into the right one.

## Scope

The RI exists to show how the protocol works, for local development, demos,
evaluation and conformance. In scope:

- protocol behaviour: the Concerto model, the REST contract, MCP and A2A semantics
- correctness bugs and `$class` round-trips, including races a single client can
  cause, such as an agent making parallel calls
- running the RI on the supported platforms: the Node versions and operating
  systems that CI tests (`.github/workflows/build.yml`)
- a deployment people can experiment with and keep up to date: database migrations
  between releases, `compose.yaml`, the basic authentication proxy in `proxy/`,
  and the Railway deployment, kept working

The RI isn't a production implementation and doesn't grow into one change by change.
A production service would need some modules redesigned or rewritten (for example
how template code runs, authentication, tenancy), not only extra layers around this
server. So these are non-goals for the RI (see "Won't fix" in
`server/docs/threat-model.md`):

- authentication and authorization, beyond what a protocol needs to work
- multiple tenants, and consistency under load from many users
- sandboxing template code, or limiting its time and memory
- rate limits and quotas
- production operations: readiness endpoints, metrics, hardening the sample
  deployments
- defences against inputs the threat model trusts: templates, REST and MCP callers

Some changes look non-functional but are functional, because without them a feature
doesn't work or is easy to misuse. These are in scope:

- authentication that a protocol needs to work, such as the A2A authentication
  adapters, or authorization that MCP or A2A clients expect
- performance fixes for problems that make realistic templates and agreements
  unusable, not only trivial examples
- guardrails against easy mistakes when configuring or running the RI, such as
  secrets put in settings that end up published or logged

These start from an issue a maintainer has labelled `maintainer-accepted`, and the
PR links it:

- any other non-functional change: security hardening, performance, resilience,
  configuration validation
- a feature the protocol doesn't define. New behaviour starts in
  `model/protocol.cto` or `specification.md`, and the RI then implements it
- a fix for a platform outside the supported list
- a refactor, or a change only to tests, that doesn't come with an in-scope fix

A fix that belongs in a dependency such as template-engine or Concerto goes to that
project instead (#588).

## Generation pipeline (root)

```bash
npm run gen          # protocol.cto → openapi (concerto compile)
npm run merge        # merge openapi-extra-paths.json into openapi.json
npm run build        # gen → merge → widdershins docs → openapi-typescript client → reslate site
npm run lint         # IBM OpenAPI validator with .spectral.yaml (errors fail the PR check)
npm run serve        # serve the reslate docs site
```

`prebuild` runs `gen`, so `npm run build` regenerates everything from `protocol.cto`. The flow is **one-way**: edit `model/protocol.cto`, rerun `build`, commit the regenerated artifacts (`openapi.json`, `client/typescript/apap.ts`, `index.md`, `_site/`).

`openapi-extra-paths.json` exists because Concerto can express the data shapes but not the full set of REST paths/verbs (e.g. `/agreements/:id/trigger`, `/agreements/:id/convert/:format`). Add new non-CRUD endpoints there and re-run `npm run merge` (or just `build`).

## Reference Implementation (`server/`)

Node ≥22.12, TypeScript (CommonJS, `target: es2021`). Tooling that's *non-obvious* and easy to assume wrong:

- **Tests are Jest, not vitest.** Run with `node --experimental-vm-modules` (the flag is required, baked into `npm test`). Single file: `npx jest handlers/agreements.test.ts`; single name: `npx jest -t 'pattern name'`.
- **Lint is tslint** (deprecated upstream — `npm run lint` still runs against `tsconfig.json`).
- **DB driver is `postgres` (postgres-js), not `pg`.** Drizzle is configured with `casing: 'snake_case'` so TypeScript camelCase fields map to snake_case columns automatically — never hand-quote column names.
- **`postinstall` runs `npm run build`** (i.e. `tsc -p .`). A fresh `npm install` populates `dist/`. `npm start` runs `node dist/index.js`; `npm run dev` runs `tsc -w` + `nodemon` concurrently.

### Running the RI

```bash
docker compose up                  # canonical — Postgres + RI together, port 9000
npx drizzle-kit push               # bootstrap a fresh DB schema (host-side)
npm run dev                        # local watch mode (needs a Postgres reachable via env vars)
npm run db:studio                  # drizzle-studio on https://local.drizzle.studio
```

DB env vars: either `POSTGRES_URL` (single connection string) **or** all of `POSTGRES_{USER,PASSWORD,HOST,PORT,DATABASE}`. The check fails at startup, not first query (see `server/index.ts`).

### When the Concerto model changes

The Drizzle schema (`server/db/schema.ts`) is **generated** from `model/protocol.cto` via `scripts/drizzle-gen.ts`. Header says `// GENERATED CODE, DO NOT MODIFY`. After editing the model:

```bash
# from server/
npm run drizzle-gen     # regen db/schema.ts from ../model/protocol.cto
npx drizzle-kit push    # apply to the running Postgres
```

For migrations rather than push: `npm run db:generate` then `npm run db:migrate`. `npm run db:migrateprod` uses the same Drizzle config and `POSTGRES_URL` (or `POSTGRES_*`) environment variables for production.

## Architecture invariants the RI relies on

These are easy to break by accident, and breakage is silent:

- **CRUD is generated, not hand-written.** `handlers/crud.ts` exposes `buildCrudRouter({ table, typeName, validateBody })` that the per-resource routers (`templates.ts`, `agreements.ts`, `sharedmodels.ts`) compose. Custom routes go on the returned `crudRouter` *before* `router.use('/', crudRouter)` mounts it. Query string filtering supports operators inline (`?price=>=10`) parsed in `crud.ts:defaultWhereClause`.
- **Validation is two-stage.** First Zod (`*InsertSchema` from drizzle-zod), then Concerto (`concertoValidation('TypeName', body)`) which enforces the `$class` discriminators. A handler that bypasses Concerto validation will let malformed `$class` values into the DB and break round-trips.
- **`$class` discriminators round-trip through the DB.** Templates and Agreements carry Concerto class tags (`org.accordproject.protocol@1.0.0.{Template,Agreement,CtoFile,...}`). DB columns are `json`/`jsonb` — preserve the wrapper. `templatebuilder.ts` understands the wrapping when reconstituting `.cta` archives from rows.
- **MCP and REST share the service layer.** MCP handlers in `handlers/mcp.ts` call `services/templateService.ts` and `services/agreementService.ts` directly.
- **Template-fetching uses a scheme-dispatch retriever pattern.** `handlers/retrievers/ITemplateRetriever.ts` declares `getURISchemes()` + `fetch()`. `agreements.ts:50` (POST `/agreements`) iterates `availableRetrievers` and picks the first one whose scheme matches the agreement's `template` URI. The fetched `.cta` is hashed and cached by `Template.hash` (unique). To add a new scheme (e.g. `s3://`, `ipfs://`), implement `ITemplateRetriever` and push to `availableRetrievers`.
- **`Agreement.uri` (the DB row's resource URI) is not the MCP resource URI.** When emitting MCP `ReadResourceResult.contents[]`, only set `{ uri: 'apap://agreements/{id}', mimeType, text }`. Spreading the row (`...a`) is what caused issue #128 — the row's own `uri` field overwrote the MCP one. Same shape applies to templates.
- **Typed errors live in `services/errors.ts`; the rollout is partial.** The `ServiceError` hierarchy (`TemplateNotFoundError`, `AgreementNotFoundError`, `AgreementConversionError`, `InvalidPayloadError`, `ValidationError`) carries a code, HTTP status, and structured details, and serializes via `toJSON()`. Two handlers are wired so far — `handlers/agreements.ts` maps `ServiceError` to `res.status(err.statusCode).json(err.toJSON())`, and `handlers/mcp.ts` (post-#200) uses `serviceErrorToCallToolResult` for tool responses and `serviceErrorToResourceError` (returning an `McpError` with the typed payload on `data`) for resource reads. Other handlers still throw bare `Error('...')` strings; when you touch one, migrate it to the typed errors rather than adding more bare throws. Anything that is not a `ServiceError` is a real 500.

## Auth

`handlers/auth.ts` only serves `/.well-known/oauth-authorization-server` pointing to `accordproject.us.auth0.com`. Token validation middleware is commented out across handlers (see imports in `crud.ts`). Treat the RI as unauthenticated locally; production deployment is expected to terminate auth at the edge.

## MCP transport surface

`index.ts` mounts the MCP router at `/`. The router serves session-stateful
Streamable HTTP at `/mcp`. A POST initialization receives an `mcp-session-id`
header that clients use for subsequent requests.

### Typed-context surface

The MCP server advertises a Concerto typed-context to clients in two places (`handlers/mcp.ts`):

- `InitializeResult.instructions`: `SERVER_INSTRUCTIONS` string tells the client (and any LLM behind it) that responses are Concerto-serialized and `$class` discriminators identify type + inheritance.
- `apap://schema/protocol.cto`: a readable MCP resource that serves the raw Concerto model so clients can resolve `$class` values to definitions without an external lookup.

`PROTOCOL_CTO` (in `handlers/mcp.ts`) is the runtime source for the schema resource. It base64-decodes the `MODEL` constant that `scripts/drizzle-gen.ts` emits into `db/schema.ts` at build time — same origin that `handlers/concertovalidation` already consumes. No filesystem access at runtime and no separate copy step in the Dockerfile: the model rides along inside the compiled JS. When `model/protocol.cto` changes, `npm run drizzle-gen` refreshes both the Drizzle schema and the embedded `MODEL` in one shot.

## Reviewing

When reviewing a pull request here, human or agent, first check it against
"Scope" above. Close a PR whose subject is a non-goal, or a non-functional change
with no linked `maintainer-accepted` issue, with a link to "Scope", before
reviewing the code.

For a PR in scope, check in particular that it:

1. **Preserves `$class` round-trip through the DB.** Templates and Agreements
   carry Concerto class tags
   (`org.accordproject.protocol@1.0.0.{Template,Agreement,...}`). DB columns
   are `json`/`jsonb`. A row written without the wrapper, or stripped on
   read, breaks reconstitution. See `handlers/concertovalidation.ts` and
   issue #128 for the precedent that motivated this invariant.

2. **Validates with Concerto, not only Zod.** Handlers that accept a body
   run Zod (`*InsertSchema` from drizzle-zod) first and then
   `concertoValidation('TypeName', body)`. A route that skips the Concerto
   half will let malformed `$class` values into the DB and break clients
   that parse the response.

3. **Routes outbound fetches of user-supplied URLs through
   `assertAllowedUrl`.** The `handlers/retrievers/*Retriever.ts` family is
   the pattern: https-only, explicit host allowlist, port 443 only, no
   userinfo, `redirect: 'error'`, 10MB cap, 5s `AbortController` timeout.
   A new retriever or a new `fetch(userUri)` that doesn't go through the
   allowlist is an SSRF regression. A new URI scheme means a new
   `ITemplateRetriever` implementation and a push to `availableRetrievers`
   in `handlers/agreements.ts`. See PR #275 for the current shape.

4. **Extends the typed-error rollout, doesn't widen the bare-`Error` set.**
   `services/errors.ts` defines `ServiceError` subclasses with a code, HTTP
   status, and `toJSON()`. Rollout is partial: some service functions still
   `throw new Error('...')` strings. When a PR touches one of those sites,
   it should migrate to the typed errors, not add more bare throws.
   Anything not a `ServiceError` surfaces as a real 500.

5. **Separates the MCP resource URI from the row's own URI.** When emitting
   `ReadResourceResult.contents[]`, the entry's `uri` is `apap://...`, not
   the DB row's own `uri` column (which is the agreement's or template's
   identifier, not the MCP resource identifier). Spreading a row with
   `...row` into the content entry is what caused #128.

6. **Regenerates downstream artifacts when `model/protocol.cto` changes.**
   A `.cto` edit without the regenerated `openapi.json`,
   `client/typescript/apap.ts`, `index.md`, `_site/`, and
   `server/db/schema.ts` (via `npm run drizzle-gen`) is incomplete. The
   generator is one-way: edit `.cto`, rerun `npm run build` at root and
   `npm run drizzle-gen` in `server/`, commit the regenerated files in the
   same PR as the source change.

7. **Advertises MCP capabilities that match actual behavior.** The flags
   set on `InitializeResult.capabilities` (`resources`, `tools`, `prompts`,
   `subscriptions`, ...) must match what the server actually serves. A
   tool advertised but not registered, or registered but not advertised,
   is a capability-advertisement bug and breaks clients that filter by
   capability.

8. **Ships with tests.** A change under `server/handlers/` or
   `server/services/` comes with updated or new `*.test.ts` coverage,
   including the edge cases (empty, null, unusual input), not only the
   happy path from the issue. Tests are Jest with the
   `--experimental-vm-modules` flag baked into `npm test`; a PR that
   swaps the runner or disables the flag is an infrastructure change and
   needs maintainer escalation.

9. **Fixes the same gap everywhere it occurs.** Settings, URL checks and validators
   often come in pairs, for example `PUBLIC_BASE_URL` in `server/config.ts` and
   `APAP_PUBLIC_BASE_URL` in `server/services/lcpService.ts` (#397, then #425). A fix
   to one should fix the others, or name them for a follow-up issue.

10. **Doesn't rewrite what `assertAllowedUrl` already covers.** A change to a
    retriever that adds its own host or path checks on top of the allowlist adds code
    to keep in step and can reject valid input. Check whether `main` already blocks
    the problem before accepting a rewrite (#331).

11. **Leaves test-runner and CI settings alone** unless that is the PR's subject.
    Changes to Jest flags or workflows inside a feature or fix PR need a PR of their
    own (#317, #323).

## Commits and pull requests

- Commit messages and PR titles use the
  [Accord Project format](https://github.com/accordproject/techdocs/blob/master/DEVELOPERS.md#commit-message-format):
  `type(scope): description`. Types: `feat`, `fix`, `docs`, `style`,
  `refactor`, `perf`, `test`, `chore`.
- Breaking changes to the protocol (`model/protocol.cto`) or the REST
  contract (`openapi.json`) use `!` in the commit type (`feat!:`, `fix!:`)
  and a note in the PR body naming what breaks and how clients should
  adapt. There is no `MIGRATION.md` on apap today; if a change warrants
  one, propose it in the PR.
- Every commit needs a DCO sign-off (`git commit --signoff`) whose name
  and email match the commit author.
- New source files in `server/src/` start with the Apache 2.0 header used
  by the existing files.
- Keep each PR to one change. Regenerated artifacts that follow directly
  from a source change (for example `openapi.json` after a `.cto` edit,
  `server/db/schema.ts` after `npm run drizzle-gen`) belong in the same
  PR as the source change. Unrelated formatting, refactoring, or
  regenerated-only drift does not.
- If this is your first contribution, CI workflows wait for a maintainer
  to approve them. That is expected.
- Say in the PR if an AI tool helped, per the Accord Project AI usage
  policy in [techdocs](https://github.com/accordproject/techdocs).

## For reviewing agents specifically

1. Read "Scope" and "Architecture invariants the RI relies on" above before reviewing.
2. Check the layer the change lives in (handler, service, generator
   pipeline, retriever) before checking the diff. Many "improvements"
   that look fine in isolation break an invariant one layer up.
3. For any finding, cite the file and line that would change.
4. Don't ask a maintainer to approve a PR until the approach has been
   checked against the numbered items above.
5. Read the existing reviews first. A maintainer's request for changes that isn't
   addressed at the current head matters more than a new finding.
