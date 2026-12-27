# A2A authentication and authorization

## Current posture

The A2A route authenticates every request through an open `AuthAdapter`
registry. The reference implementation includes:

- `none`: explicitly insecure development/test mode;
- `hs256`: an HS256 Bearer JWT demonstration adapter.

The JWT adapter verifies the signature, restricts `alg` to `HS256`, validates
`iss`, `aud`, `exp`, and `nbf` when present, allows 60 seconds of clock skew,
and requires `sub`. It never logs tokens or request payloads.

HS256 shares one secret between issuer and verifier, so compromise of the APAP
server's verification secret also permits token minting. Use an asymmetric
OIDC/JWKS or wallet/DID adapter for a real deployment. Starting APAP with the
built-in JWT adapter in production emits a warning, while starting production
with no adapter fails closed.

## Principal contract

Every adapter returns the same transport-independent shape:

```typescript
interface Principal {
  sub: string;
  orgId?: string;
  roles: readonly string[];
  scopes: readonly string[];
  raw: unknown;
}
```

The JWT adapter reads space-delimited scopes from `scope` (or an array from
`scopes`), roles from `roles`, and organization identity from `orgId`, `org_id`,
or `org`. The executor creates a `PolicyContext { db, principal }`, and every
shared template/agreement service authorizes an action and resource through the
central policy before accessing the database. Authenticated principals must
hold the exact scope listed in the agent card; token-supplied `*` or
`apap:templates:*` wildcards are not accepted.

Production has two independent locks on the unauthenticated path: `loadA2AConfig`
refuses `AUTH_ADAPTER=none` outside development and test, and the A2A transport
rejects any adapter's unauthenticated principal with HTTP 401 when
`NODE_ENV=production`. The second lock holds even if a custom adapter returns
one.

Existing unauthenticated REST callers receive a compatibility-only
`DevelopmentPrincipal`, which preserves their current behavior. `/a2a` and `/mcp`
both share the configured `AuthAdapter` instance. Replacing the remaining REST
compatibility principals with results from this same adapter instance is the
intended follow-up for unified protocol authentication.

The reference database does not currently implement organization row-level
security. Carrying `orgId` through the service boundary is an extension seam,
not a claim of tenant isolation. An enterprise adapter must pair org identity
with an authorization policy and database/RLS context that enforce it.

## Registering an adapter

Adapters accept transport-neutral request headers and return a `Principal`.
Register an adapter before the application resolves `AUTH_ADAPTER`:

```typescript
import { registerAdapter } from './auth/registry';

registerAdapter('oidc', (adapterConfig, env) => new OidcAdapter({
    issuer: process.env.OIDC_ISSUER,
    isProduction: env.isProduction,
}));
```

A factory receives only its own config slice and `env`, the cross-cutting
`{ isProduction, publicBaseUrl }`, never the whole `A2AConfig`: one adapter
must not be able to read another's secrets. Only the built-ins declare a
config slice today, so a third-party factory gets `undefined` for
`adapterConfig` and reads its own environment variables.

The agent card derives its security declaration from the active adapter. A
custom adapter should therefore implement both verification and
`describeScheme()` from the same configuration source.

The application creates the selected adapter once and passes that instance to
both the `/a2a` and `/mcp` transports. Future REST guards should reuse it rather
than resolve separate instances with potentially divergent configuration or caches.

## Surface asymmetry

`/a2a` and `/mcp` are both secured by the shared `AuthAdapter`. Existing REST auth
remains unchanged. Wiring the same adapter into REST routes is intentionally a
separate, potentially breaking deployment step because current unauthenticated
REST clients would begin receiving authentication failures.

The generic REST CRUD get/create/update/delete handlers still access
`res.locals.db` directly. Before PR 2 enables a shared auth guard, those paths
must move behind shared services and `authorize(context, action, resource)`;
mounting authentication middleware alone would not apply the policy to them.

`buildServerLegalContext` also queries the database directly for the optional
root LCP document. That path must move behind an explicit public-policy service
boundary during the same cleanup; LCP discovery and terms are public by
protocol contract and must not inherit an authenticated principal in PR 2.
